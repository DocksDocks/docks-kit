import { Effect } from "effect";

import {
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
  type RepoTarget,
} from "./args";
import { argumentBytes } from "./bytes";
import { recordLines } from "./commentDoc";
import { refusal } from "./core";
import { passRecord, recordDifference } from "./dispositionRecords";
import { requireGit } from "./git";
import { pinRepository, type PinnedIssue } from "./github/pinnedRead";
import { printLine, writeOut } from "./output";
import { latestPlanPass, missingExport, storedBlob } from "./planPass";
import { contractVersion } from "./records";
import type { ReviewKind } from "./reviewVerdict";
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
import { goalClosures, strictPlan } from "./strictPlan";
import { attempt, fail, UnknownPostError } from "./types";

const PREFIX = "record: refused: ";
const USAGE = "record requires an issue, --repo, --phase, and --round";
export const RECORD_FLAGS: FlagRules = {
  "--repo": {},
  "--phase": {},
  "--round": {},
  "--file": {},
  "--print": { takesNoValue: true },
};

const refused = (reason: string) => refusal(reason, PREFIX);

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
  const options = parseOptions(flags, RECORD_FLAGS);
  const { values } = options;
  const repo = values.get("--repo");
  const phase = values.get("--phase");
  const round = values.get("--round");
  if (repo === undefined || phase === undefined || round === undefined) return fail(USAGE);
  if (phase !== "plan" && phase !== "code")
    return fail(`invalid --phase: ${phase} (use plan or code)`);
  if (!ROUND_NUMBER.test(round)) return fail(`invalid --round: ${round}`);
  return {
    number,
    target: parseRepoTarget(repo),
    phase,
    round: Number(round),
    file: valuesAt(options, bytes.slice(1)).values.get("--file"),
    print: options.switches.has("--print"),
  };
}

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
  const exportLabel = "the reviewed export";
  const plan = yield* attempt(() => strictPlan(bytes.toString("utf8"), exportLabel));
  const closures = goalClosures(
    plan.sections.get("Goal") ?? "",
    exportLabel,
    number,
    nameWithOwner,
  );
  if (closures.length === 0)
    return yield* refused(
      `plan #${number} closes no other issue in its reviewed Goal, so it takes no record comment`,
    );
  const built = yield* attempt(() =>
    passRecord(source, login, phase, round, { plan, blob: pass.blob, closures, nameWithOwner }),
  );
  if (options.file !== undefined) {
    const text = yield* readText(PREFIX, options.file, "the record file");
    const difference = recordDifference(recordLines(text), built.lines);
    if (difference !== undefined) return yield* refused(`the record file differs ${difference}`);
  }
  return { built, body: `${built.lines.join("\n")}\n` };
});

export const recordComment = Effect.fn("plan.record")(function* (args: ReadonlyArray<string>) {
  const run = Effect.gen(function* () {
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
    return yield* posted(
      yield* postRoundComment(PREFIX, pinned, read, number, body, window, closed, unknown),
    );
  });
  return yield* run.pipe(Effect.mapError(asRoundRefusal(PREFIX)));
});
