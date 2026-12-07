/**
 * `docks-kit plan record` (contract, Disposition gate): the record comment of a pass of a gated plan. It reads the plan
 * with the pinned credential, takes the reviewed export of the latest plan pass from the object store, builds the
 * record with the readers of the disposition gate (`passRecord`), and posts it once as `round-comment` posts. It
 * prints refused (exit 1), the record (`--print`), posted (exit 0), or unknown (exit 3).
 */
import { Effect } from "effect";

import { argumentBytes } from "./bytes";
import { goalClosures, passRecord, recordDifference, strictPlan } from "./dispositions";
import { refusal, requireGit } from "./gateGit";
import { pinRepository, type PinnedIssue } from "./github";
import { printLine, writeOut } from "./output";
import { latestPlanPass, missingExport, storedBlob } from "./planPass";
import {
  contractVersion,
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  type RepoTarget,
} from "./records";
import type { ReviewKind } from "./reviews";
import { readText } from "./roundBlocks";
import { asRoundRefusal } from "./roundGit";
import {
  commentSource,
  postRoundComment,
  readAuthorizingRoundIssue,
  readRoundIssue,
} from "./roundPost";
import {
  PlanProcess,
  roundChildDeadline,
  roundPublicationWindow,
  type PublicationWindow,
} from "./services";
import { attempt, fail, UnknownPostError } from "./types";

const PREFIX = "record: refused: ";
const USAGE = "record requires an issue, --repo, --phase, and --round";
const OPTIONS: ReadonlySet<string> = new Set(["--repo", "--phase", "--round", "--file"]);
const PRINT = "--print";
const ROUND = /^[1-9][0-9]{0,5}$/;

const refused = (reason: string) => refusal(reason, PREFIX);

/** The parsed arguments of `record`; the record file is bytes, one character per byte. */
interface RecordArguments {
  readonly number: number;
  readonly target: RepoTarget;
  readonly phase: ReviewKind;
  readonly round: number;
  readonly file: string | undefined;
  readonly print: boolean;
}

function recordArguments(
  args: ReadonlyArray<string>,
  bytes: ReadonlyArray<string>,
): RecordArguments {
  const [issue, ...flags] = args;
  const number = parseIssueNumber(issue);
  // `--print` is the one bare flag; the other options are pairs, read with their bytes at the same positions.
  const kept = flags.flatMap((flag, index) => (flag === PRINT ? [] : [index]));
  const prints = flags.length - kept.length;
  if (prints > 1) return fail(`invalid option: ${PRINT}`);
  const { values } = parseOptions(
    kept.map((index) => flags[index]),
    OPTIONS,
  );
  const raw = parseOptions(
    kept.map((index) => bytes[index + 1]),
    OPTIONS,
  );
  const repo = values.get("--repo");
  const phase = values.get("--phase");
  const round = values.get("--round");
  if (repo === undefined || phase === undefined || round === undefined) return fail(USAGE);
  if (phase !== "plan" && phase !== "code")
    return fail(`invalid --phase: ${phase} (use plan or code)`);
  if (!ROUND.test(round)) return fail(`invalid --round: ${round}`);
  return {
    number,
    target: parseRepoTarget(repo),
    phase,
    round: Number(round),
    file: raw.values.get("--file"),
    print: prints === 1,
  };
}

// The record lines of a record file: its lines without blank ones, as the gate reads a record comment.
const fileLines = (text: string): Array<string> =>
  text.split(/\r?\n/).filter((line) => line.trim() !== "");

/**
 * The record of the pass of `options` on the pinned read `read`: the sole-assignee check, the reviewed export of the
 * latest plan pass from the object store, the gated Goal, the record that `passRecord` builds, and the check of the
 * record file. Returns the record and its comment body.
 */
const buildRecord = Effect.fn("plan.record.buildRecord")(function* (
  options: RecordArguments,
  read: PinnedIssue,
) {
  const { number, phase, round, target } = options;
  if (!contractVersion(read.facts.body))
    return yield* refused(`unreadable plan contract: #${number}`);
  const { login, actors, actorCount } = read.facts;
  if (actorCount !== 1 || actors.length !== 1 || actors[0] !== login)
    return yield* refused(
      actors.length === 0
        ? `plan #${number} has no sole assignee`
        : `plan #${number} is owned by ${actors.join(", ")}`,
    );
  const source = commentSource(read);
  const pass = yield* attempt(() => latestPlanPass(source));
  if (pass === undefined) return yield* refused(`plan #${number} has no plan pass`);
  const bytes = yield* storedBlob(PREFIX, pass.blob);
  if (bytes === undefined) return yield* refused(missingExport(pass));
  const nameWithOwner = `${target.owner}/${target.name}`;
  const plan = yield* attempt(() => strictPlan(bytes.toString("utf8"), "the reviewed export"));
  const closures = goalClosures(plan.sections.get("Goal") ?? "", number, nameWithOwner);
  if (closures.length === 0)
    return yield* refused(
      `plan #${number} closes no other issue in its reviewed Goal, so it takes no record comment`,
    );
  const built = yield* attempt(() =>
    passRecord(source, login, phase, round, { plan, blob: pass.blob, closures, nameWithOwner }),
  );
  if (options.file !== undefined) {
    const text = yield* readText(PREFIX, options.file, "the record file");
    const difference = recordDifference(fileLines(text), built.lines);
    if (difference !== undefined) return yield* refused(`the record file differs ${difference}`);
  }
  return { built, body: `${built.lines.join("\n")}\n` };
});

/**
 * `record <n> --repo <host>/<owner>/<repo> --phase <plan|code> --round <k> [--file <record>] [--print]`: build the record
 * of the pass of round `<k>`, refuse a record file or a posted record that differs from it, and print it (`--print`) or
 * post it once. Prints `record: posted ...`, a refusal, or exits 3 with `record: unknown: ...`.
 */
export const recordComment = Effect.fn("plan.record")(function* (args: ReadonlyArray<string>) {
  const run = Effect.gen(function* () {
    // Every child, each GitHub read and the post included, ends at the deadline.
    yield* (yield* PlanProcess).setDeadline(yield* roundChildDeadline);
    const recovered = yield* argumentBytes(args);
    if (!recovered.ok) return yield* refused(recovered.cause);
    const options = yield* attempt(() => recordArguments(args, recovered.value));
    const { number, phase, round } = options;
    yield* requireGit(45, "record", PREFIX);
    const pinned = yield* pinRepository(options.target, refused);
    if (options.print) {
      const { body } = yield* buildRecord(
        options,
        yield* readRoundIssue(pinned, number, PREFIX, false),
      );
      return yield* writeOut(body);
    }
    // The publication window opens at the end of the authorizing read, as for `round-comment`.
    const { read, ended } = yield* readAuthorizingRoundIssue(pinned, number, PREFIX, false);
    const { built, body } = yield* buildRecord(options, read);
    const posted = (id: string) =>
      printLine(
        `record: posted the record of ${phase} round ${round} of plan #${number} as comment ${id}`,
      );
    if (built.posted !== undefined) return yield* posted(built.posted.fullDatabaseId);
    const window: PublicationWindow = { start: ended, milliseconds: yield* roundPublicationWindow };
    const closed = refused(
      `the checks after the authorizing read passed the publication window of ${window.milliseconds} ms; nothing was posted`,
    );
    const unknown = new UnknownPostError({
      message: `record: unknown: the record of ${phase} round ${round} may have posted on plan #${number}; reconcile with its comments before any retry`,
    });
    yield* posted(
      yield* postRoundComment(PREFIX, pinned, read, number, body, window, closed, unknown),
    );
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
