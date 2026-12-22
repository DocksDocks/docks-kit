import * as childProcess from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { VERSION_PROBE_LIMIT_MS } from "../../../src/engine-native/deps";
import { requireGit, runGit } from "../../../src/plan/gateGit";
import { MERGED_EVENT_QUERY } from "../../../src/plan/landing";
import { LANDING_READ_DEADLINE_MS, PlanProcess } from "../../../src/plan/services";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  planCliContext,
} from "../../lib/plan/harness";
import {
  type ConfirmedLanding,
  type LandConfirmReplies,
  landConfirmReads,
  landedReplies,
  loggingGit,
  olderGit,
  recordedReads,
} from "../../lib/plan/landConfirm";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof childProcess>();
  return { ...original, spawnSync: vi.fn(original.spawnSync) };
});

// `docks-kit plan land-confirm` (ultra-yolo runs.md, the checks after a 200 merge). Each case confirms the
// landing of pull request 7 against the record that land-check wrote, with recorded GitHub responses.

const HOST = "github.com";
const NWO = "DocksDocks/fixture";
const DEFAULT = "main";
const PR = 7;
const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const MERGE = "d4".repeat(20);
const OTHER = "e5".repeat(20);
const DEVIATION = "report a landing deviation and run no later step";
const NO_RECORD = `land-confirm: no land-check record for pull request #${PR} with head ${HEAD} and base ${BASE}; ${DEVIATION}\n`;
const USAGE =
  "usage: docks-kit plan land-confirm --pr <pr> --merge <merge-commit> --base <reviewed-base> --head <reviewed-head>";
const LANDING_ARGS = ["--pr", String(PR), "--merge", MERGE, "--base", BASE, "--head", HEAD];

const LANDING: ConfirmedLanding = {
  host: HOST,
  owner: "DocksDocks",
  name: "fixture",
  defaultBranch: DEFAULT,
  pr: PR,
  merge: MERGE,
  base: BASE,
  head: HEAD,
};
const BASE_READS = landConfirmReads(LANDING);
const MERGED_QUERY_READ = [
  "api",
  "graphql",
  "--hostname",
  HOST,
  "-f",
  `owner=${LANDING.owner}`,
  "-f",
  `repo=${LANDING.name}`,
  "-F",
  `number=${PR}`,
  "-f",
  `query=${MERGED_EVENT_QUERY}`,
];
const READS = [MERGED_QUERY_READ, ...BASE_READS.slice(2)];

const CHECK_LINES = [
  "check 1 merged: ok",
  "check 2 merged-event: ok",
  "check 3 on-default: ok",
  "check 4 parents: ok",
];

type Responses = LandConfirmReplies;
const landedResponses = (): Responses => landedReplies(LANDING);

// The record that land-check writes: after gate 1 with the path `question`, after gate 8 with `unattended`.
function recordText(base = BASE, path: "question" | "unattended" = "unattended"): string {
  return [
    `host ${HOST}`,
    `repository ${NWO}`,
    `default ${DEFAULT}`,
    `pull request ${PR}`,
    `head ${HEAD}`,
    `base ${base}`,
    `path ${path}`,
    "",
  ].join("\n");
}

// The landing folder of the scratch repository: the `docks-review` folder of its common git folder.
const landingFolder = (context: PlanCliContext): string =>
  join(context.scratch, ".git", "docks-review");

function writeRecord(context: PlanCliContext, text: string): void {
  const folder = landingFolder(context);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, `land-${PR}.record`), text, { mode: 0o600 });
}

// The text of the landing file `land-<pr>.<suffix>`, or undefined when it does not exist.
function landingFile(
  context: PlanCliContext,
  suffix: "confirmed" | "deviation",
): string | undefined {
  const file = join(landingFolder(context), `land-${PR}.${suffix}`);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

// The four lines of a confirmation, which a deviation mark also starts with.
const LANDING_LINES = [`pull request ${PR}`, `merge ${MERGE}`, `head ${HEAD}`, `base ${BASE}`];
const CONFIRMATION = `${LANDING_LINES.join("\n")}\n`;

// A refusal of land-confirm: no confirmation, and a deviation mark of the four lines and the refusal line.
function expectMark(context: PlanCliContext, result: PlanResult): void {
  expect(landingFile(context, "confirmed"), "no confirmation").toBeUndefined();
  expect(landingFile(context, "deviation")).toBe(`${LANDING_LINES.join("\n")}\n${result.stderr}`);
}

function landConfirm(
  context: PlanCliContext,
  responses: Responses,
  cwd: string = context.scratch,
  env: NodeJS.ProcessEnv = {},
): PlanResult {
  const base = recordedReads(LANDING, responses);
  const toRecord = (value: unknown): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(new Map<string, unknown>(Object.entries(value)));
  };
  const mergedRaw: unknown = JSON.parse(base[0]?.stdout ?? "{}");
  const eventRaw: unknown = JSON.parse(base[1]?.stdout ?? "{}");
  const merged = toRecord(mergedRaw);
  const eventPr = toRecord(toRecord(toRecord(eventRaw)["data"])["repository"])["pullRequest"];
  context.updateState((state) => {
    state.recorded = [
      {
        args: MERGED_QUERY_READ,
        stdout: `${JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                ...merged,
                ...toRecord(eventPr),
              },
            },
          },
        })}\n`,
      },
      ...base.slice(2),
    ];
  });
  // As land-check: Git finds the scratch repository, never a repository that the caller's environment names.
  return context.runWithEnv({ cwd, env }, "land-confirm", ...LANDING_ARGS);
}

function expectNoMerge(context: PlanCliContext): void {
  const merges = context
    .loadState()
    .calls.filter(
      (call) =>
        call.some((argument) => argument.includes(`pulls/${PR}/merge`)) ||
        (call[0] === "pr" && call[1] === "merge"),
    );
  expect(merges).toStrictEqual([]);
}

// The check lines before `check` and the one failure line.
function expectFailure(result: PlanResult, check: number, name: string, reason: string): void {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe(
    CHECK_LINES.slice(0, check - 1)
      .map((line) => `${line}\n`)
      .join(""),
  );
  expect(result.stderr).toBe(
    `land-confirm: check ${check} ${name} failed: ${reason}; ${DEVIATION}\n`,
  );
}

it("plan Git version reads have a deadline outside publication windows", async () => {
  const spawn = vi.mocked(childProcess.spawnSync).mockClear();
  const shortDeadline = 125;
  try {
    spawn
      .mockImplementation((_command, args) => {
        const stdout = args?.at(-1) === "--version" ? "git version 2.45.0\n" : `${HEAD}\n`;
        return { pid: 1, status: 0, signal: null, stdout, stderr: "", output: [null, stdout, ""] };
      })
      .mockReturnValueOnce({
        pid: 1,
        status: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
        output: [null, "", ""],
        error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
      });
    const refusal = await Effect.runPromise(
      Effect.gen(function* () {
        const processes = yield* PlanProcess;
        const version = requireGit(31, "land-confirm", "land-confirm: refused: ");
        const head = runGit(["rev-parse", "HEAD"]);
        const error = yield* Effect.flip(version);
        yield* head;
        yield* processes.setDeadline(shortDeadline);
        yield* version;
        yield* processes.setDeadline(LANDING_READ_DEADLINE_MS);
        yield* version;
        yield* head;
        return error;
      }).pipe(Effect.provide(PlanProcess.layer)),
    );
    expect(refusal._tag).toBe("PlanRefusal");
    expect(refusal.message).toBe(
      "land-confirm: refused: git --version failed: spawnSync git ETIMEDOUT",
    );
    expect(
      spawn.mock.calls.map(([command, args, options]) => [command, args?.at(-1), options?.timeout]),
    ).toStrictEqual([
      ["git", "--version", VERSION_PROBE_LIMIT_MS],
      ["git", "HEAD", undefined],
      ["git", "--version", shortDeadline],
      ["git", "--version", VERSION_PROBE_LIMIT_MS],
      ["git", "HEAD", LANDING_READ_DEADLINE_MS],
    ]);
  } finally {
    spawn.mockReset();
  }
});

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("land-confirm", () => {
  it.each(["unattended", "question"] as const)(
    "passes the four checks of the %s path without a repository read",
    (path) => {
      const context = planCliContext();
      writeRecord(context, recordText(BASE, path));
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [...CHECK_LINES, `land-confirm: the landing holds (${path} path)`, ""].join("\n"),
      );
      expect(context.loadState().calls).toStrictEqual(READS);
      expect(landingFile(context, "confirmed")).toBe(CONFIRMATION);
      expect(statSync(join(landingFolder(context), `land-${PR}.confirmed`)).mode & 0o777).toBe(
        0o600,
      );
      expect(landingFile(context, "deviation"), "no deviation mark").toBeUndefined();
    },
    SPAWN_TIMEOUT_MS,
  );

  // A refusal that a rerun does not repeat, such as a read before GitHub showed the merge, leaves a mark that would
  // stop archive; the run that holds removes it.
  it(
    "removes the deviation mark of an earlier refused run",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const refused = landedResponses();
      refused.merged = { state: "OPEN", mergeCommit: null };
      expectMark(context, landConfirm(context, refused));
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(0);
      expect(landingFile(context, "deviation"), "no deviation mark").toBeUndefined();
      expect(landingFile(context, "confirmed")).toBe(CONFIRMATION);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A local write failure is no landing deviation: no mark, and a rerun writes the confirmation.
  it(
    "writes no mark when the confirmation cannot be written",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      mkdirSync(join(landingFolder(context), `land-${PR}.confirmed`));
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe(CHECK_LINES.map((line) => `${line}\n`).join(""));
      expect(result.stderr).toMatch(
        /^land-confirm: the landing holds, but the confirmation cannot be written: .+; run land-confirm again before archive\n$/,
      );
      expect(landingFile(context, "deviation"), "no deviation mark").toBeUndefined();
    },
    SPAWN_TIMEOUT_MS,
  );

  // A holding run whose earlier mark stays would print `the landing holds` while archive still refuses on the mark.
  it(
    "writes no confirmation when the deviation mark cannot be removed",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      mkdirSync(join(landingFolder(context), `land-${PR}.deviation`, "kept"), { recursive: true });
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe(CHECK_LINES.map((line) => `${line}\n`).join(""));
      expect(result.stderr).toMatch(
        /^land-confirm: the landing holds, but the confirmation cannot be written: .+; run land-confirm again before archive\n$/,
      );
      expect(landingFile(context, "confirmed"), "no confirmation").toBeUndefined();
    },
    SPAWN_TIMEOUT_MS,
  );

  // Git 2.31 finds the common git folder; an older Git refuses before any read and leaves no mark.
  it(
    "refuses Git older than 2.31 without a mark",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const result = landConfirm(
        context,
        landedResponses(),
        context.scratch,
        olderGit(join(context.scratch, ".git", "old-git")),
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(
        `land-confirm: refused: land-confirm needs Git 2.31 or later, and git reports git version 2.30.0; ${DEVIATION}\n`,
      );
      expect(context.loadState().calls).toStrictEqual([]);
      expect(landingFile(context, "deviation"), "no deviation mark").toBeUndefined();
    },
    SPAWN_TIMEOUT_MS,
  );

  // Outside a repository there is no landing folder: one refusal names the failed lookup, and no mark is written.
  it(
    "refuses outside a repository without a mark",
    () => {
      const context = planCliContext();
      const outside = mkdtempSync(join(tmpdir(), "land-confirm-outside-"));
      try {
        const result = landConfirm(context, landedResponses(), outside);
        expect(result.status, result.stderr).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(
          /^land-confirm: refused: cannot find the landing folder: [^\n]+; report a landing deviation and run no later step\n$/,
        );
        expect(context.loadState().calls).toStrictEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "reports a deviation mark that cannot be written before the refusal",
    () => {
      const context = planCliContext();
      mkdirSync(join(landingFolder(context), `land-${PR}.deviation`), { recursive: true });
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      const [mark, refusal, end] = result.stderr.split("\n");
      expect(mark).toMatch(/^land-confirm: cannot write the deviation mark: .+$/);
      expect(`${refusal}\n${end}`).toBe(NO_RECORD);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "finds the record from a linked worktree",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      // Another checkout of the same repository: its own git folder, the common folder of the scratch repository.
      const linked = join(context.scratch, "linked");
      context.git("worktree", "add", "--quiet", "--detach", linked);
      const result = landConfirm(context, landedResponses(), linked);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(
        [...CHECK_LINES, "land-confirm: the landing holds (unattended path)", ""].join("\n"),
      );
      expect(landingFile(context, "confirmed")).toBe(CONFIRMATION);
    },
    SPAWN_TIMEOUT_MS,
  );

  const checkCases: ReadonlyArray<
    readonly [number, string, string, (responses: Responses) => string]
  > = [
    [
      1,
      "the pull request is open",
      "merged",
      (responses) => {
        responses.merged = { state: "OPEN", mergeCommit: null };
        return `pull request ${PR} is OPEN, not MERGED`;
      },
    ],
    [
      2,
      "the merge went into release",
      "merged-event",
      (responses) => {
        responses.mergedEvent = {
          data: {
            repository: {
              pullRequest: {
                timelineItems: { nodes: [{ mergeRefName: "release", commit: { oid: MERGE } }] },
              },
            },
          },
        };
        return `the MergedEvent names release, not ${DEFAULT}`;
      },
    ],
    [
      2,
      "the event names another commit",
      "merged-event",
      (responses) => {
        responses.mergedEvent = {
          data: {
            repository: {
              pullRequest: {
                timelineItems: { nodes: [{ mergeRefName: DEFAULT, commit: { oid: OTHER } }] },
              },
            },
          },
        };
        return `the MergedEvent names commit ${OTHER}, not ${MERGE}`;
      },
    ],
    [
      3,
      "the default branch diverged",
      "on-default",
      (responses) => {
        responses.compare = { status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 1 };
        return `compare ${MERGE}...${DEFAULT} reads diverged`;
      },
    ],
    [
      4,
      "the parents are swapped",
      "parents",
      (responses) => {
        responses.commit = { sha: MERGE, parents: [{ sha: HEAD }, { sha: BASE }] };
        return `${MERGE} has parents ${HEAD} ${BASE}, not ${BASE} ${HEAD}`;
      },
    ],
  ];
  it.each(checkCases)(
    "fails check %i: %s",
    (check, _title, name, arrange) => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const responses = landedResponses();
      const reason = arrange(responses);
      const result = landConfirm(context, responses);
      expectFailure(result, check, name, reason);
      expectMark(context, result);
      expectNoMerge(context);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "fails check 1 on another merge commit",
    () => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const responses = landedResponses();
      responses.merged = { state: "MERGED", mergeCommit: { oid: OTHER } };
      expectFailure(
        landConfirm(context, responses),
        1,
        "merged",
        `pull request ${PR} has merge commit ${OTHER}, not ${MERGE}`,
      );
      expectNoMerge(context);
    },
    SPAWN_TIMEOUT_MS,
  );

  // No record of the pull request, head, and base: the record is missing, names another base, or has the six lines of
  // docks-kit 0.33.33. Each refuses before any read and leaves the mark.
  it.each([
    { label: "without a land-check record", record: undefined },
    { label: "a record for another base", record: recordText(OTHER) },
    { label: "a six-line record", record: recordText().replace("path unattended\n", "") },
  ])(
    "refuses $label",
    ({ record }) => {
      const context = planCliContext();
      if (record !== undefined) writeRecord(context, record);
      const result = landConfirm(context, landedResponses());
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(NO_RECORD);
      expect(context.loadState().calls).toStrictEqual([]);
      expectMark(context, result);
    },
    SPAWN_TIMEOUT_MS,
  );

  it.each([
    {
      label: "a plan number before the flags",
      args: [String(PR), ...LANDING_ARGS],
      reason: `${PR} is no flag of this command`,
    },
    {
      label: "a missing flag",
      args: ["--pr", String(PR), "--merge", MERGE, "--base", BASE],
      reason: "--head is missing",
    },
    {
      label: "a flag without a value",
      args: ["--pr", String(PR), "--merge", "--base", BASE, "--head", HEAD],
      reason: "--merge has no value",
    },
    {
      label: "a malformed merge commit",
      args: ["--pr", String(PR), "--merge", MERGE.toUpperCase(), "--base", BASE, "--head", HEAD],
      reason: "--merge is malformed",
    },
    {
      label: "a flag given twice",
      args: ["--pr", String(PR), ...LANDING_ARGS],
      reason: "--pr is given twice",
    },
  ])(
    "refuses $label with the usage line and reads nothing",
    ({ args, reason }) => {
      const context = planCliContext();
      writeRecord(context, recordText());
      const git = loggingGit(join(context.scratch, ".git", "logging-git"));
      const result = context.runWithEnv({ env: git.env }, "land-confirm", ...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`land-confirm: refused: ${reason}; ${USAGE}\n`);
      expect(existsSync(git.log), "no git call").toBe(false);
      expect(context.loadState().calls).toStrictEqual([]);
      expect(landingFile(context, "deviation"), "no deviation mark").toBeUndefined();
      expect(landingFile(context, "confirmed"), "no confirmation").toBeUndefined();
      expect(readFileSync(join(landingFolder(context), `land-${PR}.record`), "utf8")).toBe(
        recordText(),
      );
    },
    SPAWN_TIMEOUT_MS,
  );

  // The live process service with a deadline that a loaded runner meets: the child prints `ready` once it ignores
  // SIGTERM, and it still ends at the deadline (SIGKILL), so the read returns a timeout long before the child's sleep.
  it(
    "ends a timed child that ignores SIGTERM",
    async () => {
      const started = Date.now();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const processes = yield* PlanProcess;
          yield* processes.setDeadline(5_000);
          return yield* processes.run("sh", ["-c", "trap '' TERM; echo ready; exec sleep 60"], {
            env: { PATH: process.env["PATH"] },
          });
        }).pipe(Effect.provide(PlanProcess.layer)),
      );
      expect(result.error?.code).toBe("ETIMEDOUT");
      expect(result.stdout).toBe("ready\n");
      expect(Date.now() - started).toBeLessThan(30_000);
    },
    SPAWN_TIMEOUT_MS,
  );
});
