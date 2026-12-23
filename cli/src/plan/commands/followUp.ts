import { Effect } from "effect";

import {
  parseIssueNumber,
  parseOptions,
  parseRepoTarget,
  ROUND_NUMBER,
  valuesAt,
  type FlagRules,
} from "../args";
import { argumentBytes, asBytes } from "../bytes";
import { gateReason, isCalendarTime } from "../core";
import { planRoundReceipt } from "../dispositionRecords";
import { GH_MISSING } from "../ghClient";
import { gitCommand } from "../git";
import { githubTime, lockFiling, ownerIssuesSince, unlockFiling } from "../github/filingLock";
import { pinRepository, readFollowUpIssue } from "../github/pinnedRead";
import { OBJECT_ID } from "../objectId";
import { printLine, refuse } from "../output";
import { boundReceipt } from "../receipts";
import { contractVersion } from "../records";
import {
  decidingRecord,
  filingReceipts,
  followUpUrl,
  holdsFilingLock,
  isIssueUrl,
  pendingResponseMismatch,
  receiptsByPending,
} from "../reviews";
import { PlanFiles, PlanProcess } from "../services";
import { readTimelineTrust } from "../timelineTrust";
import { attempt, GhError, GitError, PlanRefusal, sameName, UnknownCreateError } from "../types";

export const FOLLOW_UP_FLAGS: FlagRules = {
  "--repo": {},
  "--pending": {},
  "--phase": {},
  "--round": {},
  "--title": {},
  "--body-file": {},
  "--reviewed-blob": {},
  "--locked": { takesNoValue: true },
  "--reuse-only": { takesNoValue: true },
  "--confirmed-at": {},
};

const FILING_WINDOW_MS = 10 * 60 * 1000;
const BODY_FILE_LIMIT = 262_144;

const secondsIso = (time: number): string => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

const bodyBlobId = Effect.fn("plan.bodyBlobId")(function* (body: string) {
  const result = yield* gitCommand(
    ["--no-replace-objects", "hash-object", "--no-filters", "--stdin"],
    "hash-object",
    { input: body },
  );
  const oid = result.stdout.trim();
  if (!OBJECT_ID.test(oid))
    return yield* new GitError({ message: "git hash-object printed no blob ID" });
  return oid;
});

const createFollowUp = Effect.fn("plan.createFollowUp")(function* (
  argv: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  body: string,
) {
  const unknown = (detail: string) =>
    new UnknownCreateError({
      message: `gh issue create ${detail}: the create result is unknown; run this follow-up once more with --reuse-only: it only reuses an issue that holds the marker`,
    });
  const processes = yield* PlanProcess;
  const result = yield* processes
    .run("gh", argv, { env, input: body })
    .pipe(Effect.mapError((error) => unknown(`failed: ${error.message}`)));
  if (result.error?.code === "ENOENT") return yield* new GhError({ message: GH_MISSING });
  if (result.error) return yield* unknown(`failed: ${result.error.message}`);
  if (result.status !== 0)
    return yield* unknown(`failed: ${result.stderr.trim() || `exit ${result.status}`}`);
  const url = result.stdout.trim();
  if (!isIssueUrl(url)) return yield* unknown("printed no issue URL");
  return url;
});

export const fileFollowUp = Effect.fn("plan.follow-up")(function* (args: ReadonlyArray<string>) {
  const [value, ...flags] = args;
  const number = yield* attempt(() => parseIssueNumber(value));
  const parsed = yield* attempt(() => parseOptions(flags, FOLLOW_UP_FLAGS));
  const options = parsed.values;
  const repo = options.get("--repo");
  const pending = options.get("--pending");
  const phase = options.get("--phase");
  const roundValue = options.get("--round");
  const title = options.get("--title");
  const bodyFile = options.get("--body-file");
  const reviewedBlob = options.get("--reviewed-blob");
  const confirmedAt = options.get("--confirmed-at");
  const reuseOnly = parsed.switches.has("--reuse-only") || confirmedAt !== undefined;
  if (
    !repo ||
    !pending ||
    !phase ||
    roundValue === undefined ||
    !title?.trim() ||
    !bodyFile ||
    reviewedBlob === undefined ||
    !parsed.switches.has("--locked")
  )
    return yield* refuse(
      "follow-up requires --repo, --pending, --phase, --round, --title, --body-file, --reviewed-blob, and --locked",
    );
  if (confirmedAt !== undefined && confirmedAt !== "now" && !isCalendarTime(confirmedAt))
    return yield* refuse(
      `invalid --confirmed-at: ${confirmedAt} (use now or a time such as 2026-12-16T12:00:00Z)`,
    );
  const target = yield* attempt(() => parseRepoTarget(repo));
  if (!/^[1-9]\d*$/.test(pending)) return yield* refuse(`invalid --pending: ${pending}`);
  if (phase !== "plan" && phase !== "code")
    return yield* refuse(`invalid --phase: ${phase} (use plan or code)`);
  if (!ROUND_NUMBER.test(roundValue)) return yield* refuse(`invalid --round: ${roundValue}`);

  if (phase === "plan" && Number(roundValue) < 3)
    return yield* refuse(`invalid --round: ${roundValue} (a plan filing pass is round 3 or later)`);
  const round = roundValue;
  if (phase === "plan" && !OBJECT_ID.test(reviewedBlob))
    return yield* refuse(`--phase plan requires --reviewed-blob <oid>, not ${reviewedBlob}`);
  if (phase === "code" && reviewedBlob !== "-")
    return yield* refuse(`--phase code requires --reviewed-blob -, not ${reviewedBlob}`);
  const flagBytes = yield* argumentBytes(flags);
  if (!flagBytes.ok) return yield* refuse(`${flagBytes.cause}; no issue created`);
  const bodyFileBytes = Buffer.from(
    valuesAt(parsed, flagBytes.value).values.get("--body-file") ?? asBytes(bodyFile),
    "latin1",
  );
  const noIssueCreated = <A, E, R>(
    effect: Effect.Effect<A, E | PlanRefusal, R>,
  ): Effect.Effect<A, E | PlanRefusal, R> =>
    Effect.mapError(effect, (error) =>
      error instanceof PlanRefusal ? refuse(`${error.message}; no issue created`) : error,
    );
  const pinned = yield* pinRepository(target, (reason) => refuse(`${reason}; no issue created`));
  const read = yield* noIssueCreated(readFollowUpIssue(pinned, number, pending));
  if (!contractVersion(read.body)) return yield* refuse(`unreadable plan contract: #${number}`);
  const { login, actors, actorCount, comment } = read;
  if (actorCount !== 1 || actors.length !== 1 || actors[0] !== login)
    return yield* refuse(
      `plan #${number} is not owned by ${login} alone (assigned: ${actors.join(", ") || "none"}; count ${actorCount}); no issue created`,
    );
  const author = comment.author?.login;
  if (author !== login)
    return yield* refuse(
      `comment ${pending} is by ${author ?? "a deleted account"}, not ${login}; no issue created`,
    );
  if (comment.lastEditedAt !== null)
    return yield* refuse(`comment ${pending} was edited; no issue created`);
  const mismatch = pendingResponseMismatch(comment.body, phase, round);
  if (mismatch?.kind === "header")
    return yield* refuse(
      `comment ${pending} does not start with the pending header of ${phase} round ${round} (line ${mismatch.line}); no issue created`,
    );
  if (mismatch?.kind === "extra")
    return yield* refuse(
      `comment ${pending} holds another pass or pending line (line ${mismatch.line}); no issue created`,
    );
  const asFilingRefusal = <A>(thunk: () => A) =>
    attempt(thunk).pipe(
      Effect.mapError((error) => refuse(`${gateReason(error.message)}; no issue created`)),
    );
  const trust = yield* readTimelineTrust(pinned, number, "the filing read", {
    env: pinned.env,
    strict: true,
  });
  if (trust.kind === "untrusted") return yield* refuse(`${trust.message}; no issue created`);
  const deciding = decidingRecord(
    { assignees: [{ login: trust.owner }], comments: trust.trusted },
    phase,
  );
  if (deciding === undefined)
    return yield* refuse(`plan #${number} has no ${phase} review; no issue created`);
  if (deciding.round !== Number(round))
    return yield* refuse(
      `the latest ${phase} review is round ${deciding.round ?? "unknown"}, not round ${round}; no issue created`,
    );
  if (deciding.verdict !== "pass")
    return yield* refuse(
      `the ${phase} review of round ${round} reads ${deciding.verdict}, not pass; no issue created`,
    );
  const response = deciding.window.find((entry) => entry.fullDatabaseId === pending);
  if (response === undefined)
    return yield* refuse(
      `comment ${pending} does not follow the ${phase} review of round ${round}; no issue created`,
    );
  const locked = holdsFilingLock(comment.body);
  if (phase === "plan")
    yield* asFilingRefusal(() =>
      planRoundReceipt(deciding.review.body, Number(round), reviewedBlob),
    );
  const windowReceipts = filingReceipts(deciding, response, undefined);
  const laterReceipts = receiptsByPending(trust.trusted)(pending).filter(
    (later) =>
      !windowReceipts.some(
        (candidate) => candidate.comment.fullDatabaseId === later.comment.fullDatabaseId,
      ),
  );
  const receipt = yield* asFilingRefusal(() =>
    boundReceipt([...windowReceipts, ...laterReceipts], pending),
  );
  if (receipt !== undefined)
    return yield* printLine(
      `resolved: ${followUpUrl(receipt.lines[0]) ?? ""} by receipt ${receipt.comment.fullDatabaseId}`,
    );

  const marker = `Pending response: ${trust.url}#issuecomment-${pending}`;
  const issuesUrl = trust.url.slice(0, trust.url.lastIndexOf("/") + 1);
  const filingTitle = `Follow-up review findings (#${number}, ${phase} pass round ${round})`;
  const pendingAt = Date.parse(response.createdAt);
  const since = response.createdAt;
  const listedSince = secondsIso(pendingAt - 1000);
  const matching = Effect.fn("plan.follow-up.matching")(function* (
    release: Effect.Effect<string | undefined, never, PlanProcess>,
  ) {
    const issues = yield* noIssueCreated(ownerIssuesSince(pinned, login, listedSince)).pipe(
      Effect.catch((error) =>
        Effect.flatMap(release, (kept) =>
          Effect.fail(kept === undefined ? error : refuse(`${kept}; ${error.message}`)),
        ),
      ),
    );
    const found = issues.filter(
      (issue) =>
        issue.createdAt >= Math.floor(pendingAt / 1000) * 1000 &&
        (issue.body.split(/\r?\n/).some((line) => sameName(line, marker)) ||
          (!locked && issue.title === filingTitle)),
    );
    if (found.length > 1)
      return yield* refuse(
        `issues ${found.map((issue) => `#${issue.number}`).join(", ")} that ${login} created since ${since} match comment ${pending}; no issue created`,
      );
    const [match] = found;
    if (match === undefined) return undefined;
    const canonical = `${issuesUrl}${match.number}`;
    if (!isIssueUrl(match.url) || !sameName(match.url, canonical))
      return yield* refuse(
        `issue #${match.number} matches comment ${pending}, but GitHub lists it as ${match.url}, not ${canonical}; no issue created`,
      );
    return match;
  });

  const readBody = Effect.fn("plan.follow-up.readBody")(function* () {
    const bounded = yield* (yield* PlanFiles)
      .readBounded(bodyFileBytes, BODY_FILE_LIMIT)
      .pipe(
        Effect.mapError((error) =>
          refuse(`cannot read ${bodyFile}: ${error.message}; no issue created`),
        ),
      );
    if (bounded.kind === "not-file")
      return yield* refuse(`${bodyFile} is not a regular file; no issue created`);
    if (bounded.kind === "too-large")
      return yield* refuse(
        bounded.size === undefined
          ? `${bodyFile} holds more than ${BODY_FILE_LIMIT} bytes; no issue created`
          : `${bodyFile} holds ${bounded.size} bytes, more than ${BODY_FILE_LIMIT}; no issue created`,
      );
    return bounded.bytes.toString("utf8");
  });
  const body = locked ? yield* readBody() : "";
  const current =
    phase === "plan" && locked && !reuseOnly ? yield* bodyBlobId(read.body) : reviewedBlob;
  const lock = locked ? yield* noIssueCreated(lockFiling(pinned, pending, login)) : undefined;
  const creating = lock?.acquiredNow === true && !reuseOnly ? lock : undefined;
  const found = yield* matching(
    creating === undefined ? Effect.undefined : unlockFiling(pinned, pending, creating),
  );
  if (found !== undefined) return yield* printLine(`reused: ${found.url}`);
  if (creating !== undefined) {
    if (current !== reviewedBlob) {
      const kept = yield* unlockFiling(pinned, pending, creating);
      return yield* refuse(
        `plan #${number} body is blob ${current}, not the reviewed export ${reviewedBlob}${kept === undefined ? "" : `; ${kept}`}; no issue created`,
      );
    }
    const content = `${body}${body.endsWith("\n") ? "" : "\n"}\n${marker}\n`;
    const argv = ["issue", "create", "--title", title, "--body-file", "-", "--repo", repo];
    return yield* printLine(yield* createFollowUp(argv, pinned.env, content));
  }

  if (confirmedAt === undefined)
    return yield* refuse(
      `comment ${pending}: no issue that ${login} created since ${since} holds its marker; ask the user to confirm that the earlier session stopped and that no other session works on the plan, then run follow-up with --confirmed-at now; no issue created`,
    );
  const attemptAt = lock?.createdAt ?? pendingAt;
  const now = yield* noIssueCreated(githubTime(pinned));
  if (confirmedAt === "now") {
    const confirmed = secondsIso(now);
    return yield* refuse(
      `confirmation time ${confirmed}; run follow-up again with --confirmed-at ${confirmed} after ${secondsIso(Math.max(now, attemptAt) + FILING_WINDOW_MS)}; no issue created`,
    );
  }
  const until = Math.max(Date.parse(confirmedAt), attemptAt) + FILING_WINDOW_MS;
  if (now < until)
    return yield* refuse(
      `comment ${pending}: run follow-up again with --confirmed-at ${confirmedAt} after ${secondsIso(until)}, ${Math.ceil((until - now) / 1000)} s from now; no issue created`,
    );
  const late = yield* matching(Effect.undefined);
  if (late !== undefined) return yield* printLine(`reused: ${late.url}`);
  return yield* refuse(
    `no issue matches comment ${pending} at ${secondsIso(now)}; file the issue by hand as ${login} with the line ${marker} now, then run follow-up again with --reuse-only; no issue created`,
  );
});
