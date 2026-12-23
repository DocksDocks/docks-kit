import { Effect } from "effect";

import type { FlagRules } from "../args";
import { escapeControls } from "../core";
import { ghJsonRead, restRead } from "../ghClient";
import { requireGit } from "../git";
import { graphqlErrorMessage } from "../graphqlBatch";
import {
  landingLines,
  parseRecord,
  readLandingFile,
  removeLandingFile,
  writeLandingFile,
  type Landing,
} from "../landingRecord";
import { OBJECT_ID } from "../objectId";
import { printErrorLine, printLine, refuse } from "../output";
import { landingDirectory } from "../repository";
import { LANDING_READ_DEADLINE_MS, PlanFiles, PlanProcess } from "../services";
import { at, field, list, type PlanFailure } from "../types";
import { COUNT, landingFlags, reasonOf, stop, type GateStop, type Target } from "./shared";

export const LAND_CONFIRM_FLAGS: FlagRules = {
  "--pr": { format: COUNT, required: true },
  "--merge": { format: OBJECT_ID, required: true },
  "--base": { format: OBJECT_ID, required: true },
  "--head": { format: OBJECT_ID, required: true },
};

export const MERGED_EVENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { state mergeCommit { oid } timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }";

const DEVIATION = "report a landing deviation and run no later step";
const LAND_CONFIRM_USAGE =
  "usage: docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>";

const CONFIRM_NAMES = ["merged", "merged-event", "on-default", "parents"] as const;

const missingRecord = (landing: Landing) =>
  refuse(
    `land-confirm: no land-check record for pull request #${landing.pr} with head ${landing.head} and base ${landing.base}; ${DEVIATION}`,
  );

const readRecord = Effect.fn("plan.landing.readRecord")(function* (
  directory: string,
  landing: Landing,
) {
  const content = yield* readLandingFile(directory, landing.pr, "record").pipe(
    Effect.mapError(() => missingRecord(landing)),
  );
  const record = content === undefined ? undefined : parseRecord(content);
  if (
    record === undefined ||
    record.pr !== landing.pr ||
    record.head !== landing.head ||
    record.base !== landing.base
  )
    return yield* missingRecord(landing);
  return record;
});

const runCheck = <A, R>(number: number, body: Effect.Effect<A, GateStop | PlanFailure, R>) =>
  body.pipe(
    Effect.mapError((error: GateStop | PlanFailure) =>
      refuse(
        `land-confirm: check ${number} ${CONFIRM_NAMES[number - 1]} failed: ${escapeControls(reasonOf(error))}; ${DEVIATION}`,
      ),
    ),
    Effect.tap(() => printLine(`check ${number} ${CONFIRM_NAMES[number - 1]}: ok`)),
  );

const markDeviation = (directory: string, landing: Landing, refusal: string) =>
  Effect.gen(function* () {
    yield* (yield* PlanFiles).ensurePrivateDirectory(Buffer.from(directory, "latin1"));
    yield* writeLandingFile(directory, landing.pr, "deviation", [
      ...landingLines(landing),
      refusal,
    ]);
  }).pipe(
    Effect.catch((error) =>
      printErrorLine(
        `land-confirm: cannot write the deviation mark: ${escapeControls(error.message)}`,
      ),
    ),
  );

const confirmLanding = Effect.fn("plan.landing.confirmLanding")(function* (
  directory: string,
  landing: Landing,
) {
  const { pr, merge, base, head } = landing;
  const record = yield* readRecord(directory, landing);
  const target: Target = record;
  const pull = yield* runCheck(
    1,
    Effect.gen(function* () {
      const response = yield* ghJsonRead(
        [
          "api",
          "graphql",
          "--hostname",
          record.host,
          "-f",
          `owner=${record.owner}`,
          "-f",
          `repo=${record.name}`,
          "-F",
          `number=${pr}`,
          "-f",
          `query=${MERGED_EVENT_QUERY}`,
        ],
        `pull request ${pr}`,
      );
      const errors = field(response, "errors");
      if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0))
        return yield* stop(
          `gh api graphql returned errors: ${graphqlErrorMessage(field(errors, "0"))}`,
        );
      const prNode = at(response, "data", "repository", "pullRequest");
      const state = String(at(prNode, "state"));
      if (state !== "MERGED") return yield* stop(`pull request ${pr} is ${state}, not MERGED`);
      const oid = String(at(prNode, "mergeCommit", "oid"));
      if (oid !== merge)
        return yield* stop(`pull request ${pr} has merge commit ${oid}, not ${merge}`);
      return prNode;
    }),
  );
  yield* runCheck(
    2,
    Effect.gen(function* () {
      const event = list(at(pull, "timelineItems", "nodes"))[0];
      if (event === undefined) return yield* stop(`pull request ${pr} has no MergedEvent`);
      const ref = String(at(event, "mergeRefName"));
      if (ref !== record.defaultBranch)
        return yield* stop(`the MergedEvent names ${ref}, not ${record.defaultBranch}`);
      const oid = String(at(event, "commit", "oid"));
      if (oid !== merge) return yield* stop(`the MergedEvent names commit ${oid}, not ${merge}`);
      return undefined;
    }),
  );
  yield* runCheck(
    3,
    Effect.gen(function* () {
      const comparison = `${merge}...${record.defaultBranch}`;
      const status = String(at(yield* restRead(target, `compare/${comparison}`), "status"));
      if (status !== "identical" && status !== "ahead")
        return yield* stop(`compare ${comparison} reads ${status}`);
      return undefined;
    }),
  );
  yield* runCheck(
    4,
    Effect.gen(function* () {
      const parents = list(at(yield* restRead(target, `commits/${merge}`), "parents")).map(
        (parent) => String(at(parent, "sha")),
      );
      if (parents.join(" ") !== `${base} ${head}`)
        return yield* stop(`${merge} has parents ${parents.join(" ")}, not ${base} ${head}`);
      return undefined;
    }),
  );
  return record;
});

export const landConfirm = Effect.fn("plan.landConfirm")(function* (args: ReadonlyArray<string>) {
  yield* (yield* PlanProcess).setDeadline(LANDING_READ_DEADLINE_MS);
  const flags = landingFlags(args, LAND_CONFIRM_FLAGS);
  if (typeof flags === "string")
    return yield* refuse(`land-confirm: refused: ${escapeControls(flags)}; ${LAND_CONFIRM_USAGE}`);
  const { values } = flags;
  const landing: Landing = {
    pr: values.get("--pr") ?? "",
    merge: values.get("--merge") ?? "",
    base: values.get("--base") ?? "",
    head: values.get("--head") ?? "",
  };

  yield* requireGit(31, "land-confirm", "land-confirm: refused: ").pipe(
    Effect.mapError((error) => refuse(`${error.message}; ${DEVIATION}`)),
  );

  const directory = yield* landingDirectory().pipe(
    Effect.mapError((error) =>
      refuse(
        `land-confirm: refused: cannot find the landing folder: ${escapeControls(error.message)}; ${DEVIATION}`,
      ),
    ),
  );

  const record = yield* confirmLanding(directory, landing).pipe(
    Effect.tapError((refusal) => markDeviation(directory, landing, refusal.message)),
  );

  yield* Effect.gen(function* () {
    yield* removeLandingFile(directory, landing.pr, "deviation");
    yield* writeLandingFile(directory, landing.pr, "confirmed", landingLines(landing));
  }).pipe(
    Effect.mapError((error) =>
      refuse(
        `land-confirm: the landing holds, but the confirmation cannot be written: ${escapeControls(error.message)}; run land-confirm again before archive`,
      ),
    ),
  );
  yield* printLine(`land-confirm: the landing holds (${record.path} path)`);
  return undefined;
});
