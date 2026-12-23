/**
 * The plan suites' harness, ported from DocksDocks/docks
 * `scripts/tests/plan-cli/harness.mjs`.
 *
 * Each case gets its own scratch git repository, fake gh state, and
 * XDG_STATE_HOME, so cases share no issue numbers, labels, or exports and
 * Vitest can run the suites in parallel. `run` spawns `docks-kit plan`
 * through the CLI test entry.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { expect, onTestFinished } from "vitest";

import {
  type StubChange,
  type StubComment,
  type StubEvent,
  type StubIssue,
  type StubReference,
  type StubState,
  parseStubState,
} from "../../fixtures/gh-stub/state.ts";
import { BUN_RUNTIME, GH_STUB_ENTRY_ENV, GH_STUB_SOURCE, cliEntry } from "../cliEntry";
import { shellQuote } from "../cliHarness";
import { gitEnv as fixtureGitEnv, git as runGit } from "../gitFixture";
import { createCachedGitTemplate } from "../gitSandbox";
import { temporaryDirIn } from "../goldenResources";

/**
 * `docks-kit plan` skips its waits when this variable is `1`, and appends each
 * skipped timeout in milliseconds to the file that `PLAN_CLI_WAIT_LOG` names.
 */
const SKIP_WAITS_ENV = "PLAN_CLI_SKIP_WAITS";

const FIXTURE_GH_STUB_DIR = resolve(import.meta.dirname, "..", "..", "fixtures", "gh-stub");

/**
 * The fake gh is a script with a `#!/usr/bin/env bun` line, and
 * `docks-kit plan` starts `gh` without a shell. Windows does not start such a
 * script, so the suites that spawn a plan command run on Linux and macOS only.
 */
export const PLAN_CLI_HOST_SUPPORTED = process.platform !== "win32";

export { shellQuote };

function safeStubTempBase(preferredBase: string): string {
  const candidates =
    process.platform === "win32" ? [preferredBase] : [preferredBase, "/var/tmp", "/tmp"];
  for (const candidate of candidates) {
    if (candidate === "" || candidate.includes(delimiter)) continue;
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(
    `cannot place gh stub directory without PATH delimiter "${delimiter}" (checked ${candidates.join(", ")})`,
  );
}

export function resolveGhStubDir(
  named: string | undefined = process.env[GH_STUB_ENTRY_ENV],
  preferredTempBase = tmpdir(),
): string {
  if (!PLAN_CLI_HOST_SUPPORTED) return FIXTURE_GH_STUB_DIR;
  const resolved = named === undefined || named === "" ? GH_STUB_SOURCE : resolve(named);
  if (!existsSync(resolved)) {
    throw new Error(`${GH_STUB_ENTRY_ENV} names '${String(named)}', which does not exist`);
  }
  if (resolved === GH_STUB_SOURCE && !FIXTURE_GH_STUB_DIR.includes(delimiter)) {
    return FIXTURE_GH_STUB_DIR;
  }
  const base = safeStubTempBase(preferredTempBase);
  const dir = temporaryDirIn(base, "golden-fixture-");
  if (dir.includes(delimiter)) {
    throw new Error(`gh stub directory '${dir}' contains PATH delimiter '${delimiter}'`);
  }
  const shim = join(dir, "gh");
  const executable =
    (statSync(resolved).mode & 0o111) !== 0 && readFileSync(resolved, "utf8").startsWith("#!");
  if (executable) {
    symlinkSync(resolved, shim);
  } else {
    writeFileSync(
      shim,
      `#!/bin/sh\nexec ${shellQuote(BUN_RUNTIME)} ${shellQuote(resolved)} "$@"\n`,
    );
    chmodSync(shim, 0o755);
  }
  return dir;
}

export function assertGhResolvesToStub(
  pathEnv: string,
  expectedStub: string,
  cwd: string = process.cwd(),
): void {
  if (pathEnv === "") {
    throw new Error(`PATH does not resolve gh to stub '${expectedStub}'`);
  }
  const expectedReal = realpathSync(expectedStub);
  for (const segment of pathEnv.split(delimiter)) {
    const dir = segment === "" ? cwd : isAbsolute(segment) ? segment : resolve(cwd, segment);
    const candidate = join(dir, "gh");
    let executable = false;
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        executable = true;
      }
    } catch {
      executable = false;
    }
    if (executable) {
      if (realpathSync(candidate) !== expectedReal) {
        throw new Error(`PATH resolves gh to '${candidate}' instead of stub '${expectedStub}'`);
      }
      return;
    }
    if (segment === "" || !isAbsolute(segment)) {
      throw new Error(
        `PATH contains non-absolute segment '${segment}' ahead of stub '${expectedStub}'`,
      );
    }
  }
  throw new Error(`PATH does not resolve gh to stub '${expectedStub}'`);
}

export const GH_STUB_DIR = resolveGhStubDir();
export const GH_STUB = join(GH_STUB_DIR, "gh");

/**
 * Whether a path of this host is bytes that need not be UTF-8, which the runtime decodes with U+FFFD in place of a
 * byte that is not UTF-8. macOS paths and Windows arguments are Unicode, so their runtime strings are exact.
 */
export const PATHS_ARE_BYTES = process.platform !== "darwin" && process.platform !== "win32";
export const UNICODE_PATHS_SKIP =
  "the paths of this host are Unicode, so no byte of a path is lost";

export type PlanResult = SpawnSyncReturns<string>;

/**
 * Run `docks-kit plan <args>` through the CLI test entry. With `deadlineMs`, a child that still runs at the deadline
 * gets SIGKILL, which also ends a process blocked in a system call.
 */
export function runPlanCommand(
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly deadlineMs?: number;
  } = {},
): PlanResult {
  const { deadlineMs, ...spawnOptions } = options;
  return spawnSync(BUN_RUNTIME, [cliEntry(), "plan", ...args], {
    encoding: "utf8",
    ...spawnOptions,
    ...(deadlineMs === undefined ? {} : { timeout: deadlineMs, killSignal: "SIGKILL" as const }),
  });
}

/**
 * PATH with a folder that holds a `docks-kit` shim first, for the shell
 * snippets of the skills. The shim runs the CLI test entry; `root` is a
 * scratch folder of the case.
 */
export function docksKitShimEnv(root: string): Readonly<Record<string, string>> {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "docks-kit");
  writeFileSync(
    shim,
    `#!/bin/sh\nexec ${shellQuote(BUN_RUNTIME)} ${shellQuote(cliEntry())} "$@"\n`,
  );
  chmodSync(shim, 0o755);
  return { PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` };
}

// The state a repository reaches after its first `new`: every plan label exists as the fake gh
// `label create` stores it. A case that depends on label metadata replaces this map itself.
const PLAN_LABELS = ["plan", "plan:drafting", "plan:planned", "plan:ongoing", "plan:blocked"];
// A partial pull request merges at MERGED_AT, and GitHub records its close 2 s later, as it did for #89.
const MERGED_AT = "2026-08-21T00:00:00Z";
const CLOSED_AT = "2026-08-21T00:00:02Z";

export type PlanResultLike = Pick<PlanResult, "status" | "stdout" | "stderr">;

export function expectSuccess(result: Pick<PlanResult, "status" | "stderr">, label: string): void {
  expect(result.status, `${label}: ${result.stderr}`).toBe(0);
}

export function refuse(result: Pick<PlanResult, "status" | "stderr">, message: string): void {
  expect(result.status, message).toBe(1);
  expect(result.stderr).toBe(`${message}\n`);
}

// A plan body as the helper writes it. A new plan is v5; a case that covers the v4 partial-pull-request flow passes 4.
export function body(status = "planned", version = 5): string {
  return [
    `<!-- plan-contract: v${version} -->`,
    "",
    "## Goal",
    "",
    "Fix the parser.",
    "",
    "Mode: plan-and-implement",
    "",
    "## Research",
    "",
    "The parser loses mixed-case records.",
    "",
    "## Steps",
    "",
    "| # | Id | Task | Files | Depends | Effect | Status | Done when |",
    "|---:|---|---|---|---|---|---|---|",
    `| 1 | fix_parser | Fix parser | src/parser.mjs | - | local | ${status} | Records round-trip |`,
    "",
    "## Acceptance",
    "",
    "| ID | Command | Expected |",
    "|---|---|---|",
    "| A1 | node smoke.mjs | Exit 0 |",
    "",
    "## Do not touch",
    "",
    "Release tooling.",
    "",
    "## Open questions",
    "",
    "None.",
    "",
    "## Verification Results",
    "",
    "Not run.",
    "",
  ].join("\n");
}

// The change GitHub makes when `closer` closes a plan as completed, for a scheduled change of the fake gh.
export function closedBy(closer: StubReference | null, createdAt = CLOSED_AT): StubChange {
  return { state: "CLOSED", stateReason: "COMPLETED", closedEvent: { closer, createdAt } };
}

type PullRequestOptions = {
  readonly merged?: boolean;
  readonly closes?: boolean;
  readonly base?: string;
  readonly description?: string | null;
};

// Pull request 100 + `number` as the fake gh stores it in state.prs. Like a pull request from the plan's linked branch,
// it lists the plan in closingIssuesReferences unless `closes` is false. It merged into `base` unless `merged` is false,
// through its own squash merge: a merge commit other than its head commit that GitHub associates with it.
function pullRequestEntry(
  number: number,
  { merged = true, closes = true, base = "main", description }: PullRequestOptions = {},
): StubState["prs"][number] & { url: string } {
  const pr = 100 + number;
  return {
    number: pr,
    url: `https://github.com/DocksDocks/fixture/pull/${pr}`,
    state: merged ? "MERGED" : "OPEN",
    mergedAt: merged ? MERGED_AT : null,
    baseRefName: base,
    // JSON drops an undefined description, as the docks harness stored it.
    ...(description !== undefined && { body: description }),
    repository: "DocksDocks/fixture",
    closingIssuesReferences: closes ? [number] : [],
    headRefOid: `head${pr}`,
    // An object ID, as GitHub reads it: the SHA-1 of `merge<pr>`.
    mergeCommit: merged
      ? {
          oid: createHash("sha1").update(`merge${pr}`).digest("hex"),
          associatedPullRequests: [pr],
        }
      : null,
  };
}

// The global configuration comes from the home folder `home`, not `GIT_CONFIG_GLOBAL`, which the disposition gate
// refuses. The land-check cases compare commit IDs, which hold this identity.
const isolatedGitEnv = (base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv =>
  fixtureGitEnv(
    {
      GIT_CONFIG_GLOBAL: undefined,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_AUTHOR_NAME: "Plan CLI test",
      GIT_AUTHOR_EMAIL: "plan-cli@example.invalid",
      GIT_COMMITTER_NAME: "Plan CLI test",
      GIT_COMMITTER_EMAIL: "plan-cli@example.invalid",
    },
    base,
  );

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv): string =>
  runGit(cwd, args, env).trim();

type StubPlanOptions = {
  readonly labels?: ReadonlyArray<string>;
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly assignees?: ReadonlyArray<string>;
  readonly comments?: ReadonlyArray<StubComment>;
  readonly events?: ReadonlyArray<StubEvent>;
};

export type LandedPlanOptions = {
  readonly status?: string;
  readonly base?: string;
  readonly prBody?: string | null;
  readonly merged?: boolean;
};

export type PartialMergeOptions = {
  readonly assignees?: Array<string>;
  readonly merged?: boolean;
  readonly closes?: boolean;
  readonly version?: number;
};

export type LandedPlan = {
  readonly number: number;
  readonly pr: number;
  readonly closer: StubReference & { __typename: "PullRequest"; number: number; url: string };
};

export type PartialMerge = {
  readonly number: number;
  readonly pr: number;
  readonly closer: StubReference & { __typename: "PullRequest"; number: number };
};

/** The scratch repository of one case and the commands that read and change it. */
export type PlanCliContext = {
  /** The scratch repository, the working directory of every plan command. */
  readonly scratch: string;
  /**
   * The environment of `runWithEnv`: the plan command environment with git isolated from the host as for `git`. A
   * case passes it to its own git or shell call, so that no inherited `GIT_` variable names another repository.
   */
  readonly env: NodeJS.ProcessEnv;
  readonly run: (...args: ReadonlyArray<string>) => PlanResult;
  /**
   * `run` with git isolated from the host configuration as for `git`, then the explicit `env` of the case added, so a
   * case can set a `GIT_*` variable; `cwd` is the working folder, the scratch repository by default; `deadlineMs` is
   * the child deadline of `runPlanCommand`.
   */
  readonly runWithEnv: (
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly cwd?: string;
      readonly deadlineMs?: number;
      readonly expectedGh?: string;
    },
    ...args: ReadonlyArray<string>
  ) => PlanResult;
  /** Run git in the scratch repository, isolated from the host configuration, and return its trimmed stdout. */
  readonly git: (...args: ReadonlyArray<string>) => string;
  /** `git` with `date` as the author and committer date of the commits that it writes, such as `@<seconds>`. */
  readonly gitAt: (date: string, ...args: ReadonlyArray<string>) => string;
  readonly runSkippingWaits: (...args: ReadonlyArray<string>) => PlanResult;
  readonly waits: () => Array<number>;
  readonly writes: () => Array<Array<string>>;
  readonly schedule: (number: number, ...changes: Array<StubChange>) => void;
  readonly loadState: () => StubState;
  readonly updateState: (update: (state: StubState) => void) => void;
  readonly issue: (number: number) => StubIssue;
  readonly updateIssue: (number: number, update: (entry: StubIssue) => void) => void;
  readonly addIssueComment: (number: number, text: string, author?: string) => void;
  readonly createPlan: (name: string, text?: string) => number;
  /**
   * A plan issue that the fake gh stores directly, without a `new` run: open, labelled `plan` and `plan:planned`, and
   * assigned to the viewer, with the body `text`.
   */
  readonly stubPlan: (text?: string, title?: string, overrides?: StubPlanOptions) => number;
  readonly createChild: (
    name: string,
    parent: number,
  ) => { readonly number: number; readonly result: PlanResult };
  readonly exported: (number: number) => string;
  readonly edit: (number: number, transform?: (text: string) => string) => PlanResult;
  readonly landedPlan: (name: string, options?: LandedPlanOptions) => LandedPlan;
  readonly closedPlan: (name: string, options?: LandedPlanOptions) => LandedPlan;
  readonly partialMerge: (name: string, options?: PartialMergeOptions) => PartialMerge;
};

const copyPlanScratchRepo = createCachedGitTemplate((dir) => {
  const gitHome = join(dir, ".plan-git-home");
  mkdirSync(gitHome);
  writeFileSync(join(gitHome, ".gitconfig"), "");
  const env = isolatedGitEnv(process.env, gitHome);
  git(dir, ["init", "--quiet"], env);
  git(dir, ["commit", "--quiet", "--allow-empty", "-m", "fixture"], env);
  rmSync(gitHome, { recursive: true, force: true });
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "exclude"), "gh-state.json\nwaits.log\n", {
    flag: "a",
  });
});

/**
 * A scratch repository, fake gh state, and state home for one case. Call it
 * inside the case: the folders go away when the case finishes.
 */
export function planCliContext(): PlanCliContext {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "plan-cli-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "plan-cli-state-")));
  onTestFinished(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });
  const statePath = join(scratch, "gh-state.json");
  const waitLog = join(scratch, "waits.log");
  const gitHome = join(stateHome, "git-home");
  mkdirSync(gitHome);
  writeFileSync(join(gitHome, ".gitconfig"), "");
  const gitEnv = isolatedGitEnv(process.env, gitHome);
  copyPlanScratchRepo(scratch);
  const initial: StubState = {
    repo: {
      nameWithOwner: "DocksDocks/fixture",
      visibility: "PRIVATE",
      defaultBranchRef: { name: "main" },
    },
    repositoryDefaults: { "DocksDocks/fixture": "main" },
    viewerLogin: "plan-agent",
    labels: Object.fromEntries(PLAN_LABELS.map((name) => [name, { color: "ededed" }])),
    issues: [],
    prs: [],
    nextIssue: 1,
    nextComment: 1,
    clock: 0,
    calls: [],
  };
  writeFileSync(statePath, `${JSON.stringify(initial, null, 2)}\n`);
  // The files of the fake gh are no changes of the checkout.
  const childEnv = {
    ...process.env,
    PATH: `${GH_STUB_DIR}${delimiter}${process.env["PATH"] ?? ""}`,
    GH_STUB_STATE: statePath,
    XDG_STATE_HOME: stateHome,
    PLAN_CLI_WAIT_LOG: waitLog,
  };
  if (PLAN_CLI_HOST_SUPPORTED) assertGhResolvesToStub(childEnv.PATH, GH_STUB, scratch);
  const isolatedEnv = isolatedGitEnv(childEnv, gitHome);

  function spawnPlan(args: ReadonlyArray<string>, skipWaits: boolean): PlanResult {
    const env = skipWaits ? { ...childEnv, [SKIP_WAITS_ENV]: "1" } : childEnv;
    if (PLAN_CLI_HOST_SUPPORTED) assertGhResolvesToStub(env.PATH ?? "", GH_STUB, scratch);
    return runPlanCommand(args, { cwd: scratch, env });
  }

  function run(...args: ReadonlyArray<string>): PlanResult {
    return spawnPlan(args, false);
  }

  function runWithEnv(
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly cwd?: string;
      readonly deadlineMs?: number;
      readonly expectedGh?: string;
    },
    ...args: ReadonlyArray<string>
  ): PlanResult {
    const childCwd = options.cwd ?? scratch;
    const env = { ...isolatedEnv, ...options.env };
    if (PLAN_CLI_HOST_SUPPORTED) {
      assertGhResolvesToStub(env["PATH"] ?? "", options.expectedGh ?? GH_STUB, childCwd);
    }
    return runPlanCommand(args, {
      cwd: childCwd,
      env,
      deadlineMs: options.deadlineMs,
    });
  }

  function scratchGit(...args: ReadonlyArray<string>): string {
    return git(scratch, args, gitEnv);
  }

  function scratchGitAt(date: string, ...args: ReadonlyArray<string>): string {
    return git(scratch, args, { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }

  // The waits of `reopen` and `archive` return at once, and `waits()` lists their timeouts.
  function runSkippingWaits(...args: ReadonlyArray<string>): PlanResult {
    return spawnPlan(args, true);
  }

  // The timeouts that the skipped waits received, in call order.
  function waits(): Array<number> {
    if (!existsSync(waitLog)) return [];
    return readFileSync(waitLog, "utf8").split("\n").filter(Boolean).map(Number);
  }

  function loadState(): StubState {
    return parseStubState(readFileSync(statePath, "utf8"));
  }

  function updateState(update: (state: StubState) => void): void {
    const state = loadState();
    update(state);
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  function findIssue(state: StubState, number: number): StubIssue {
    const entry = state.issues.find((candidate) => candidate.number === number);
    if (entry === undefined) throw new Error(`the fake gh state has no issue #${number}`);
    return entry;
  }

  function issue(number: number): StubIssue {
    return findIssue(loadState(), number);
  }

  function updateIssue(number: number, update: (entry: StubIssue) => void): void {
    updateState((state) => update(findIssue(state, number)));
  }

  // The gh calls that write: GraphQL mutations, as a `query=` field or as an `--input` request body, and every non-api
  // command other than `view` and `list`.
  function writes(): Array<Array<string>> {
    return loadState().calls.filter(([group, command, ...rest]) => {
      if (group !== "api") return !["view", "list"].includes(command ?? "");
      return (
        command === "graphql" &&
        (rest.includes("--input") || rest.some((argument) => /^query=\s*mutation\b/.test(argument)))
      );
    });
  }

  // Each change lands once the fake gh has served `afterReads` GraphQL reads of the issue.
  function schedule(number: number, ...changes: Array<StubChange>): void {
    updateIssue(number, (entry) => {
      entry.pendingChanges = [...(entry.pendingChanges ?? []), ...changes];
    });
  }

  function addIssueComment(number: number, text: string, author = "plan-agent"): void {
    updateState((state) => {
      const entry = findIssue(state, number);
      state.nextComment ??= 1;
      const id = state.nextComment++;
      entry.comments ??= [];
      entry.comments.push({
        id,
        body: text,
        author,
        createdAt: new Date(Date.parse("2026-08-20T20:00:00Z") + id * 1000).toISOString(),
      });
    });
  }

  function createdNumber(stdout: string, label: string): number {
    const match = /^plan created: #(\d+) (https:\/\/\S+)$/m.exec(stdout);
    expect(match, `${label} prints the issue identity`).not.toBeNull();
    return Number(match?.[1]);
  }

  function createPlan(name: string, text = body()): number {
    const result = run("new", "--title", name, "--goal", "Preserve plan records");
    expectSuccess(result, `new ${name}`);
    const number = createdNumber(result.stdout, "new");
    updateIssue(number, (entry) => {
      entry.body = text;
    });
    return number;
  }

  function stubPlan(text = body(), title?: string, overrides: StubPlanOptions = {}): number {
    let number = 0;
    updateState((state) => {
      number = state.nextIssue++;
      const now = "2026-08-20T20:00:00.000Z";
      state.issues.push({
        number,
        title: title ?? `plan ${number}`,
        body: text,
        state: overrides.state ?? "OPEN",
        stateReason: overrides.stateReason ?? null,
        labels: overrides.labels ? [...overrides.labels] : ["plan", "plan:planned"],
        assignees: overrides.assignees
          ? [...overrides.assignees]
          : [state.viewerLogin ?? "plan-agent"],
        url: `https://github.com/${state.repo.nameWithOwner}/issues/${number}`,
        createdAt: now,
        updatedAt: now,
        comments: overrides.comments ? [...overrides.comments] : [],
        events: overrides.events ? [...overrides.events] : [],
      });
    });
    return number;
  }

  function exported(number: number): string {
    const result = run("export", String(number));
    expectSuccess(result, "export");
    const file = result.stdout.trim();
    expect(isAbsolute(file), "export returns an absolute file path").toBe(true);
    return file;
  }

  function edit(number: number, transform: (text: string) => string = (text) => text): PlanResult {
    const file = exported(number);
    writeFileSync(file, transform(readFileSync(file, "utf8")));
    return run("edit", String(number), "--file", file);
  }

  // A plan whose work landed: every step has `status`, the plan carries `plan:ongoing` and a trusted
  // `code-review: pass`, and its pull request 100 + number merged into `base` (or is still open when `merged` is
  // false) with the description `prBody`, where ISSUE stands for the plan number. The plan still reads OPEN, as
  // when GitHub has not closed it for the merge. The call log then holds only what the case itself runs.
  function landedPlan(
    name: string,
    {
      status = "done",
      base = "main",
      prBody = "Closes #ISSUE",
      merged = true,
    }: LandedPlanOptions = {},
  ): LandedPlan {
    const number = stubPlan(body(status), name);
    const description = prBody?.replaceAll("ISSUE", String(number)) ?? null;
    const pullRequest = pullRequestEntry(number, { merged, base, description });
    addIssueComment(number, "### Code review (round 2)\n\ncode-review: pass");
    updateState((state) => {
      findIssue(state, number).labels = ["plan", "plan:ongoing"];
      state.prs.push(pullRequest);
      state.calls = [];
    });
    const { number: pr, url } = pullRequest;
    return { number, pr, closer: { __typename: "PullRequest", number: pr, url } };
  }

  // A landed plan that its pull request closed as completed.
  function closedPlan(name: string, options?: LandedPlanOptions): LandedPlan {
    const plan = landedPlan(name, options);
    updateIssue(plan.number, (entry) => {
      entry.state = "CLOSED";
      entry.stateReason = "COMPLETED";
      entry.timelineItems = [{ __typename: "ClosedEvent", closer: plan.closer }];
    });
    return plan;
  }

  // An ongoing plan after the merge of a partial pull request that lists it in closingIssuesReferences.
  // The plan still reads OPEN: a case schedules the close that GitHub records a while after the merge. Only a v4 plan
  // has this flow, so the plan is v4 unless `version` says otherwise.
  function partialMerge(
    name: string,
    { assignees = [], merged = true, closes = true, version = 4 }: PartialMergeOptions = {},
  ): PartialMerge {
    const number = stubPlan(body("in-flight", version), name);
    const pr = 100 + number;
    updateState((state) => {
      const entry = findIssue(state, number);
      entry.labels = ["plan", "plan:ongoing"];
      entry.assignees = assignees;
      state.prs.push(pullRequestEntry(number, { merged, closes }));
      // The call log then holds only what the case itself runs.
      state.calls = [];
    });
    return { number, pr, closer: { __typename: "PullRequest", number: pr } };
  }

  // A child plan that `new --parent` creates under `parent`, with the result of that command.
  function createChild(name: string, parent: number): { number: number; result: PlanResult } {
    const result = run(
      "new",
      "--title",
      name,
      "--goal",
      "Land one pull request",
      "--parent",
      String(parent),
    );
    expectSuccess(result, `new --parent ${parent}`);
    return { number: createdNumber(result.stdout, "new --parent"), result };
  }

  return {
    scratch,
    env: isolatedEnv,
    run,
    runWithEnv,
    git: scratchGit,
    gitAt: scratchGitAt,
    runSkippingWaits,
    waits,
    writes,
    schedule,
    loadState,
    updateState,
    issue,
    updateIssue,
    addIssueComment,
    createPlan,
    stubPlan,
    createChild,
    exported,
    edit,
    landedPlan,
    closedPlan,
    partialMerge,
  };
}

// The review rounds of `review-inputs` and `round-comment`: the plan target of the fake gh, the lens order, and the
// commits, folders, and runs that their cases share.
export const REVIEW_TARGET = "github.com/DocksDocks/fixture";
export const LENSES = ["correctness", "spec-and-tests", "text-and-safety"] as const;

export const sha256 = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The `docks-review` folder of the scratch repository. */
export const reviewFolder = (context: PlanCliContext): string =>
  join(context.scratch, ".git", "docks-review");

/** Write `files` (a null value removes the file) into the checkout, commit every change, and return the commit. */
export function commitFiles(
  context: PlanCliContext,
  files: Readonly<Record<string, string | Uint8Array | null>>,
  message: string,
): string {
  for (const [name, content] of Object.entries(files)) {
    const file = join(context.scratch, name);
    if (content === null) rmSync(file, { force: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  context.git("add", "-A");
  context.git("commit", "--quiet", "--allow-empty", "-m", message);
  return context.git("rev-parse", "HEAD");
}

/**
 * A code-review candidate: the base commit with `baseFiles` on the first branch, which `origin/main` names, then the
 * branch `work` with `headFiles` committed on it as the head.
 */
export function codeCandidate(
  context: PlanCliContext,
  baseFiles: Readonly<Record<string, string | Uint8Array | null>>,
  headFiles: Readonly<Record<string, string | Uint8Array | null>>,
): { readonly base: string; readonly head: string } {
  const base = commitFiles(context, baseFiles, "base");
  context.git("update-ref", "refs/remotes/origin/main", base);
  context.git("checkout", "--quiet", "-b", "work");
  return { base, head: commitFiles(context, headFiles, "candidate") };
}

/** A base-instructions folder of round `round` in the review folder, as the phase 6 block builds it. */
export function baseInstructions(
  context: PlanCliContext,
  number: number,
  round: number,
  files: Readonly<Record<string, string>> = {
    MANIFEST: "AGENTS.md\n",
    "AGENTS.md": "# Rules\n",
  },
  suffix = "Ab12Cd",
): string {
  const folder = join(
    reviewFolder(context),
    `code-review-${number}-round-${round}-base-instructions.${suffix}`,
  );
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
  return folder;
}

/** Run `review-inputs` for plan `number` on the fake gh target, with git isolated from the host. */
export function reviewInputs(
  context: PlanCliContext,
  number: number,
  kind: "plan" | "code",
  round: number,
  ...extra: ReadonlyArray<string>
): PlanResult {
  return context.runWithEnv(
    {},
    "review-inputs",
    String(number),
    "--repo",
    REVIEW_TARGET,
    "--kind",
    kind,
    "--round",
    String(round),
    ...extra,
  );
}

/** The inputs folder that a successful `review-inputs` run printed. */
export function inputsFolder(result: PlanResult): string {
  expectSuccess(result, "review-inputs");
  const folder = /^inputs (.+)$/m.exec(result.stdout)?.[1];
  expect(folder, result.stdout).toBeDefined();
  return folder ?? "";
}

/** The Git blob ID of `bytes`, as `git hash-object --no-filters --stdin` prints it in the scratch repository. */
export function blobId(context: PlanCliContext, bytes: string | Uint8Array): string {
  const result = spawnSync("git", ["hash-object", "--no-filters", "--stdin"], {
    cwd: context.scratch,
    env: context.env,
    input: bytes,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

/** `text` with its Verification Results edited, an edit that needs no plan-review round. */
export const resultsEdit = (text: string): string => text.replace("Not run.", "Rows pass.");

/**
 * A plan pass of round 1 on the export `body()` of plan `number`, stored in the object store by a plan round of
 * `review-inputs` unless `store` is false, and then the live body `edited`, so that a code round gets the plan diff
 * from that export. Returns the blob of the export.
 */
export function storedPlanPass(
  context: PlanCliContext,
  number: number,
  edited: string,
  store = true,
): string {
  if (store) inputsFolder(reviewInputs(context, number, "plan", 1));
  const blob = blobId(context, body());
  context.addIssueComment(
    number,
    `### Plan review round 1\n\nplan-review: pass\n\nReviewed export: plan-review round 1 blob ${blob}\n`,
  );
  context.updateIssue(number, (entry) => {
    entry.body = edited;
  });
  return blob;
}
