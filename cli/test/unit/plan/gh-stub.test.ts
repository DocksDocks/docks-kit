import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CHECKOUT_GIT_ENV, GIT_ENV } from "../../../src/plan/git";
import { invokeGhStub } from "../../fixtures/gh-stub/ghStub.ts";
import { parseStubState, type StubState } from "../../fixtures/gh-stub/state.ts";
import { BUN_RUNTIME, GH_STUB_ENTRY_ENV } from "../../lib/cliEntry";
import { createCachedGitTemplate } from "../../lib/gitSandbox";
import { removeTree } from "../../lib/goldenResources";
import {
  GH_STUB,
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  type PlanResult,
  assertGhResolvesToStub,
  planCliContext,
  resolveGhStubDir,
  shellQuote,
} from "../../lib/plan/harness";
import { mergeInProcessGitEnv, runPlanInProcess } from "../../lib/plan/inProcess";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

/**
 * These cases call the fake gh directly. A fixture field that the query does
 * not select must not reach the helper, or a plan CLI test passes for a query
 * that GitHub would answer without that field.
 */
const REPO = "DocksDocks/fixture";
const PR = 7;
const PR_URL = `https://github.com/DocksDocks/fixture/pull/${PR}`;
const MERGED_AT = "2026-08-21T00:00:00Z";
const OID = "c0ffee0000000000000000000000000000000007";

// Run the fake gh with the state file that `planCliContext` keeps in its scratch folder.
function gh({ scratch }: PlanCliContext, args: ReadonlyArray<string>): PlanResult {
  return spawnSync(GH_STUB, args, {
    cwd: scratch,
    encoding: "utf8",
    env: { ...process.env, GH_STUB_STATE: join(scratch, "gh-state.json") },
  });
}

// Run `gh api graphql` on the fake gh. A number variable goes with -F, as the helper sends it, and a string variable
// with -f.
function graphql(
  context: PlanCliContext,
  query: string,
  variables: Readonly<Record<string, string | number>> = {},
): PlanResult {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    "owner=DocksDocks",
    "-f",
    "name=fixture",
  ];
  for (const [key, value] of Object.entries(variables)) {
    args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
  }
  return gh(context, args);
}

/** The value at `keys` of parsed JSON, or undefined where a key is missing. */
function at(value: unknown, ...keys: ReadonlyArray<string>): unknown {
  let current = value;
  for (const key of keys) {
    current =
      typeof current === "object" && current !== null && key in current
        ? Reflect.get(current, key)
        : undefined;
  }
  return current;
}

// The `repository` object of a successful GraphQL response.
function responseRepository(result: PlanResult): unknown {
  expect(result.status, result.stderr).toBe(0);
  return at(JSON.parse(result.stdout), "data", "repository");
}

// A merged pull request that stores every field that the fake gh can return.
function seedPullRequest({ updateState }: PlanCliContext): void {
  updateState((state) => {
    state.prs.push({
      number: PR,
      url: PR_URL,
      state: "MERGED",
      mergedAt: MERGED_AT,
      baseRefName: "main",
      body: "Closes #1",
      repository: "DocksDocks/fixture",
      closingIssuesReferences: [1],
    });
  });
}

function pullRequest(context: PlanCliContext, fields: string): PlanResult {
  const query = `query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){${fields}}}}`;
  return graphql(context, query, { pr: PR });
}

// Repository.object for a commit that is associated with the seeded pull request, as the helper reads the pull
// requests of a commit closer. `fields` is the selection set of the associatedPullRequests connection.
function associatedPullRequests(context: PlanCliContext, fields: string): PlanResult {
  context.updateState((state) => {
    state.commits = [{ oid: OID, associatedPullRequests: [{ number: PR }] }];
  });
  const query = `query($owner:String!,$name:String!,$oid:String!){repository(owner:$owner,name:$name){commit:object(expression:$oid){... on Commit{associatedPullRequests(first:100){${fields}}}}}}`;
  return graphql(context, query, { oid: OID });
}

const ISSUE = 1;
const ISSUE_TITLE = "Selected fields";
const ISSUE_AT = "2026-08-20T20:00:00Z";

// An open plan issue that stores every field that the fake gh can return: a label, an assignee, a comment, and a
// labeled event.
function seedIssue({ updateState }: PlanCliContext): void {
  updateState((state) => {
    state.issues.push({
      number: ISSUE,
      title: ISSUE_TITLE,
      body: "Plan body",
      state: "OPEN",
      stateReason: null,
      labels: ["plan"],
      assignees: ["plan-agent"],
      url: `https://github.com/${REPO}/issues/${ISSUE}`,
      createdAt: ISSUE_AT,
      updatedAt: ISSUE_AT,
      comments: [{ id: 1, body: "A comment", author: "plan-agent", createdAt: ISSUE_AT }],
      events: [{ event: "labeled", label: { name: "plan" } }],
    });
    state.nextIssue = ISSUE + 1;
  });
}

// Repository.issue for the seeded issue with the selection set `fields`.
function issueFields(context: PlanCliContext, fields: string): PlanResult {
  const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){${fields}}}}`;
  return graphql(context, query, { number: ISSUE });
}

// A GraphQL mutation on the seeded issue, with its node id in `$issue` and the comment text in `$body`.
function mutation(context: PlanCliContext, fields: string): PlanResult {
  return gh(context, [
    "api",
    "graphql",
    "-f",
    `query=mutation($issue:ID!,$body:String!){${fields}}`,
    "-f",
    `issue=I_${ISSUE}`,
    "-f",
    "body=Noted.",
  ]);
}

// The `data` object of a successful GraphQL response.
function responseData(result: PlanResult): unknown {
  expect(result.status, result.stderr).toBe(0);
  return at(JSON.parse(result.stdout), "data");
}

describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("the fake gh", () => {
  it(
    "returns only the selected fields of Repository.pullRequest",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(pullRequest(context, "number url"));
      expect(at(repository, "pullRequest")).toStrictEqual({ number: PR, url: PR_URL });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of a pull request closer",
    () => {
      const context = planCliContext();
      // The stored closer has a URL, a state, a merge time, a base branch, a body, and a repository.
      const { number, closer } = context.closedPlan("closer fields");
      for (const [closerFields, expected] of [
        [
          "__typename ... on PullRequest{number} ... on Commit{oid}",
          { __typename: "PullRequest", number: closer.number },
        ],
        ["... on PullRequest{number}", { number: closer.number }],
      ] as const) {
        const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{closer{${closerFields}}}}}}}}`;
        const repository = responseRepository(graphql(context, query, { number }));
        expect(at(repository, "issue", "timelineItems"), closerFields).toStrictEqual({
          nodes: [{ closer: expected }],
        });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of a closer for each aliased timeline connection",
    () => {
      const context = planCliContext();
      const { number, closer } = context.closedPlan("aliased closers");
      // Each connection selects other fields of the same close, and GitHub answers each with its own selection.
      const closures = (fields: string): string =>
        `timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{${fields}}}}`;
      const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){updatedAt a:${closures("closer{... on PullRequest{number}}")} b:${closures("createdAt closer{... on PullRequest{url}}")}}}}`;
      const issue = at(responseRepository(graphql(context, query, { number })), "issue");
      expect(at(issue, "a")).toStrictEqual({ nodes: [{ closer: { number: closer.number } }] });
      // The stored close has no time, so the fake gh stamps it with the issue's last update.
      expect(at(issue, "b")).toStrictEqual({
        nodes: [{ createdAt: at(issue, "updatedAt"), closer: { url: closer.url } }],
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of the pull requests associated with a commit",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(associatedPullRequests(context, "nodes{number}"));
      expect(at(repository, "commit")).toStrictEqual({
        associatedPullRequests: { nodes: [{ number: PR }] },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "merges the repeated node selections of a connection",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(
        associatedPullRequests(context, "nodes{number} nodes{url}"),
      );
      expect(at(repository, "commit")).toStrictEqual({
        associatedPullRequests: { nodes: [{ number: PR, url: PR_URL }] },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "gives the repository of a pull request its type",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(
        pullRequest(context, "repository{__typename ... on Repository{nameWithOwner}}"),
      );
      expect(at(repository, "pullRequest")).toStrictEqual({
        repository: { __typename: "Repository", nameWithOwner: "DocksDocks/fixture" },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "merges the repeated selections of an object field",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const names = { a: "DocksDocks/fixture", b: "DocksDocks/fixture" };
      const repository = responseRepository(
        pullRequest(context, "repository{a:nameWithOwner} repository{b:nameWithOwner}"),
      );
      expect(at(repository, "pullRequest")).toStrictEqual({ repository: names });
      // The selections also merge when two selections of the parent field hold them.
      const nested = responseRepository(
        associatedPullRequests(
          context,
          "nodes{repository{a:nameWithOwner}} nodes{repository{b:nameWithOwner}}",
        ),
      );
      expect(at(nested, "commit")).toStrictEqual({
        associatedPullRequests: { nodes: [{ repository: names }] },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses an object field without subfields",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      // The bare field is in the selection set of the pull request, and also in the second of two `nodes` selections.
      for (const result of [
        pullRequest(context, "number repository"),
        associatedPullRequests(context, "nodes{number} nodes{repository}"),
      ]) {
        expect(result.status).toBe(1);
        expect(result.stderr).toBe(
          "Field must have selections (field 'repository' has no selections. Did you mean 'repository { ... }'?)\n",
        );
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns an aliased pull request field only under its alias",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      // GitHub returns `landed` with the merge time and no `mergedAt`, also for an alias in a nested selection.
      const repository = responseRepository(
        pullRequest(context, "landed: mergedAt number repo: repository{fullName: nameWithOwner}"),
      );
      expect(at(repository, "pullRequest")).toStrictEqual({
        landed: MERGED_AT,
        number: PR,
        repo: { fullName: "DocksDocks/fixture" },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns the value of the selected field for an alias that names another field",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(pullRequest(context, "mergedAt: url"));
      expect(at(repository, "pullRequest")).toStrictEqual({ mergedAt: PR_URL });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "refuses a response key that names two different fields",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const result = pullRequest(context, "number: url number");
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("Field 'number' has a field conflict: url or number?\n");
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of an issue, its repository, and the viewer",
    () => {
      const context = planCliContext();
      seedIssue(context);
      // The issue selects neither `body` nor its other scalars, the repository no scalar, and the viewer no `id`.
      const query = `query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$number){number title}}}`;
      expect(responseData(graphql(context, query, { number: ISSUE }))).toStrictEqual({
        viewer: { login: "plan-agent" },
        repository: { issue: { number: ISSUE, title: ISSUE_TITLE } },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of each issue connection",
    () => {
      const context = planCliContext();
      seedIssue(context);
      // Each connection selects one field of its nodes and no pageInfo; two more select only pageInfo or totalCount.
      const fields = [
        "labels(first:100){nodes{name}}",
        "assignedActors(first:100){nodes{... on Actor{login}}}",
        "comments(first:100){nodes{body}}",
        "history:timelineItems(first:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{label{name}}}}",
        "pages:labels(first:100){pageInfo{hasNextPage}}",
        "count:comments(first:100){totalCount}",
      ].join(" ");
      expect(at(responseRepository(issueFields(context, fields)), "issue")).toStrictEqual({
        labels: { nodes: [{ name: "plan" }] },
        assignedActors: { nodes: [{ login: "plan-agent" }] },
        comments: { nodes: [{ body: "A comment" }] },
        history: { nodes: [{ label: { name: "plan" } }] },
        pages: { pageInfo: { hasNextPage: false } },
        count: { totalCount: 1 },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of a plan list row and its labels",
    () => {
      const context = planCliContext();
      seedIssue(context);
      const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(first:100,labels:["plan"],states:[OPEN]){nodes{number labels(first:100){nodes{name}}}}}}`;
      expect(responseRepository(graphql(context, query))).toStrictEqual({
        issues: { nodes: [{ number: ISSUE, labels: { nodes: [{ name: "plan" }] } }] },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of a repository label",
    () => {
      const context = planCliContext();
      const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){label(name:"plan"){name}}}`;
      expect(responseRepository(graphql(context, query))).toStrictEqual({
        label: { name: "plan" },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of the issues that a pull request closes",
    () => {
      const context = planCliContext();
      seedPullRequest(context);
      const repository = responseRepository(
        pullRequest(context, "closingIssuesReferences(first:100){nodes{number}}"),
      );
      expect(at(repository, "pullRequest")).toStrictEqual({
        closingIssuesReferences: { nodes: [{ number: 1 }] },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the selected fields of a mutation payload",
    () => {
      const context = planCliContext();
      seedIssue(context);
      // The comment `body` inside the issue's connection does not select the issue's own `body`, and no field selects
      // `clientMutationId`.
      const fields = [
        "updateIssue(input:{id:$issue}){issue{comments(first:100){nodes{body}}}}",
        "addComment(input:{subjectId:$issue,body:$body}){commentEdge{node{body}}}",
        'addLabelsToLabelable(input:{labelableId:$issue,labelIds:["LA_cGxhbg"]}){labelable{... on Issue{labels(first:100){nodes{name}}}}}',
      ].join(" ");
      expect(responseData(mutation(context, fields))).toStrictEqual({
        updateIssue: { issue: { comments: { nodes: [{ body: "A comment" }] } } },
        addComment: { commentEdge: { node: { body: "Noted." } } },
        addLabelsToLabelable: { labelable: { labels: { nodes: [{ name: "plan" }] } } },
      });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "returns only the comment fields that `gh issue view --json comments` prints",
    () => {
      const context = planCliContext();
      seedIssue(context);
      const result = gh(context, ["issue", "view", String(ISSUE), "--json", "comments"]);
      expect(result.status, result.stderr).toBe(0);
      const comments = at(JSON.parse(result.stdout), "comments");
      expect(Array.isArray(comments) ? comments.map(Object.keys) : comments).toStrictEqual([
        ["id", "body", "author", "createdAt", "url"],
      ]);
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "posts the `issue close` comment as the viewer, closes without a closer, and skips a closed issue",
    () => {
      const context = planCliContext();
      const number = context.createPlan("closed through gh issue close");
      const close = (comment: string): PlanResult =>
        gh(context, [
          "issue",
          "close",
          String(number),
          "--reason",
          "completed",
          "--comment",
          comment,
          "--repo",
          REPO,
        ]);
      const closed = close("Closed by hand.");
      expect(closed.status, closed.stderr).toBe(0);
      // gh reports an issue that is already closed and posts no comment on it.
      const again = close("Closed twice.");
      expect(again.status, again.stderr).toBe(0);
      expect(again.stderr).toBe(
        `! Issue ${REPO}#${number} (closed through gh issue close) is already closed\n`,
      );
      const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){comments(first:100){nodes{author{login} body}} timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{closer{__typename}}}}}}}`;
      const issue = at(responseRepository(graphql(context, query, { number })), "issue");
      const nodes = at(issue, "comments", "nodes");
      expect(Array.isArray(nodes), "the comments connection has nodes").toBe(true);
      const comments = Array.isArray(nodes) ? nodes : [];
      expect(
        comments.map((node: unknown) => ({ author: at(node, "author"), body: at(node, "body") })),
      ).toStrictEqual([{ author: { login: "plan-agent" }, body: "Closed by hand." }]);
      expect(at(issue, "timelineItems")).toStrictEqual({ nodes: [{ closer: null }] });
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "wraps a preconfigured non-executable JS gh stub cleanly at import time and places the shim outside a colon TMPDIR",
    () => {
      const root = mkdtempSync(join(tmpdir(), "gh-stub-wrapper-"));
      try {
        const jsStub = join(root, "fake-gh.js");
        writeFileSync(jsStub, 'console.log("wrapped-gh:" + process.argv.slice(2).join(","));\n');
        chmodSync(jsStub, 0o644);
        const colonTemp = join(root, "tmp:with:colon");
        mkdirSync(colonTemp);

        const stubDir = resolveGhStubDir(jsStub, colonTemp);
        expect(stubDir.includes(delimiter)).toBe(false);
        const wrappedGh = join(stubDir, "gh");
        assertGhResolvesToStub(`${stubDir}${delimiter}${process.env["PATH"] ?? ""}`, wrappedGh);
        const direct = spawnSync(wrappedGh, ["ping", "pong"], { encoding: "utf8" });
        expect(direct.status, direct.stderr).toBe(0);
        expect(direct.stdout.trim()).toBe("wrapped-gh:ping,pong");

        const harnessPath = resolve(import.meta.dirname, "../../lib/plan/harness.ts");
        const importCheck = spawnSync(
          BUN_RUNTIME,
          [
            "-e",
            `import { GH_STUB_DIR, GH_STUB, assertGhResolvesToStub } from ${JSON.stringify(harnessPath)};
import { spawnSync } from "node:child_process";
import { delimiter } from "node:path";
assertGhResolvesToStub(GH_STUB_DIR + delimiter + (process.env.PATH ?? ""), GH_STUB);
const r = spawnSync(GH_STUB, ["ok"], { encoding: "utf8" });
console.log(JSON.stringify({ dir: GH_STUB_DIR, status: r.status, out: r.stdout.trim() }));`,
          ],
          {
            encoding: "utf8",
            env: { ...process.env, [GH_STUB_ENTRY_ENV]: jsStub, TMPDIR: colonTemp },
          },
        );
        expect(importCheck.status, importCheck.stderr).toBe(0);
        const imported: { dir: string; status: number; out: string } = JSON.parse(
          importCheck.stdout,
        );
        expect(imported.dir.includes(delimiter)).toBe(false);
        expect(imported.status).toBe(0);
        expect(imported.out).toBe("wrapped-gh:ok");

        const wrongBin = join(root, "wrong-bin");
        mkdirSync(wrongBin);
        const wrongGh = join(wrongBin, "gh");
        writeFileSync(wrongGh, "#!/bin/sh\nexit 0\n");
        chmodSync(wrongGh, 0o755);
        expect(() =>
          assertGhResolvesToStub(`${wrongBin}${delimiter}${stubDir}`, wrappedGh),
        ).toThrow(/PATH resolves gh to/);
        expect(() => assertGhResolvesToStub(join(root, "empty-bin"), wrappedGh)).toThrow(
          /PATH does not resolve gh/,
        );

        const context = planCliContext();
        const rogueMarker = join(root, "rogue-gh-invoked");
        writeFileSync(wrongGh, `#!/bin/sh\necho ran > ${JSON.stringify(rogueMarker)}\nexit 0\n`);
        chmodSync(wrongGh, 0o755);
        expect(() =>
          context.runWithEnv(
            { env: { PATH: `${wrongBin}${delimiter}${context.env["PATH"] ?? ""}` } },
            "list",
          ),
        ).toThrow(/PATH resolves gh to/);
        expect(() =>
          context.runWithEnv({ env: { PATH: join(root, "empty-bin") } }, "list"),
        ).toThrow(/PATH does not resolve gh/);
        expect(existsSync(rogueMarker)).toBe(false);

        const childCwd = join(root, "child-cwd");
        const relativeBin = join(childCwd, "bin");
        mkdirSync(relativeBin, { recursive: true });
        const relativeGh = join(relativeBin, "gh");
        writeFileSync(relativeGh, `#!/bin/sh\necho ran > ${JSON.stringify(rogueMarker)}\nexit 0\n`);
        chmodSync(relativeGh, 0o755);
        expect(() =>
          assertGhResolvesToStub(`bin${delimiter}${stubDir}`, wrappedGh, childCwd),
        ).toThrow(/PATH resolves gh to/);
        expect(() =>
          assertGhResolvesToStub(`missing-rel${delimiter}${stubDir}`, wrappedGh, childCwd),
        ).toThrow(/PATH contains non-absolute segment/);
        expect(() => assertGhResolvesToStub(`${delimiter}${stubDir}`, wrappedGh, childCwd)).toThrow(
          /PATH contains non-absolute segment/,
        );
        expect(() =>
          context.runWithEnv(
            {
              cwd: childCwd,
              env: { PATH: `bin${delimiter}${context.env["PATH"] ?? ""}` },
            },
            "list",
          ),
        ).toThrow(/PATH resolves gh to/);

        const wrapperBin = join(root, "wrapper-bin");
        mkdirSync(wrapperBin);
        const wrapperGh = join(wrapperBin, "gh");
        writeFileSync(wrapperGh, `#!/bin/sh\nexec ${shellQuote(GH_STUB)} "$@"\n`);
        chmodSync(wrapperGh, 0o755);
        assertGhResolvesToStub(
          `${wrapperBin}${delimiter}${context.env["PATH"] ?? ""}`,
          wrapperGh,
          childCwd,
        );
        const wrappedResult = context.runWithEnv(
          {
            expectedGh: wrapperGh,
            env: { PATH: `${wrapperBin}${delimiter}${context.env["PATH"] ?? ""}` },
          },
          "list",
        );
        expect(wrappedResult.status, wrappedResult.stderr).toBe(0);
        expect(() =>
          context.runWithEnv(
            {
              expectedGh: wrapperGh,
              env: {
                PATH: `${wrongBin}${delimiter}${wrapperBin}${delimiter}${context.env["PATH"] ?? ""}`,
              },
            },
            "list",
          ),
        ).toThrow(/PATH resolves gh to/);
        expect(() =>
          assertGhResolvesToStub(`missing-rel${delimiter}${wrapperBin}`, wrapperGh, childCwd),
        ).toThrow(/PATH contains non-absolute segment/);
        expect(() =>
          context.runWithEnv(
            {
              cwd: childCwd,
              expectedGh: wrapperGh,
              env: {
                PATH: `missing-rel${delimiter}${wrapperBin}${delimiter}${context.env["PATH"] ?? ""}`,
              },
            },
            "list",
          ),
        ).toThrow(/PATH contains non-absolute segment/);
        expect(existsSync(rogueMarker)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("publishes cached git templates atomically only after setup succeeds", () => {
    const root = mkdtempSync(join(tmpdir(), "atomic-template-"));
    try {
      let attempts = 0;
      const copyTemplate = createCachedGitTemplate((dir) => {
        attempts += 1;
        writeFileSync(join(dir, "partial.txt"), "incomplete");
        if (attempts === 1) throw new Error("setup failed");
        writeFileSync(join(dir, "complete.txt"), "ok");
      });

      const firstDest = join(root, "first");
      mkdirSync(firstDest);
      expect(() => copyTemplate(firstDest)).toThrow("setup failed");
      expect(existsSync(join(firstDest, "partial.txt"))).toBe(false);

      const secondDest = join(root, "second");
      mkdirSync(secondDest);
      copyTemplate(secondDest);
      expect(attempts).toBe(2);
      expect(readFileSync(join(secondDest, "complete.txt"), "utf8")).toBe("ok");

      const thirdDest = join(root, "third");
      mkdirSync(thirdDest);
      copyTemplate(thirdDest);
      expect(attempts).toBe(2);
      expect(readFileSync(join(thirdDest, "complete.txt"), "utf8")).toBe("ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function gitBlobSha1(content: string): string {
    const bytes = Buffer.from(content, "utf8");
    return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  }

  function findExecutableOnPath(pathValue: string, name: string): string {
    for (const segment of pathValue.split(delimiter)) {
      if (!segment) continue;
      const candidate = join(segment, name);
      try {
        if (statSync(candidate).isFile()) {
          accessSync(candidate, constants.X_OK);
          return candidate;
        }
      } catch {
        continue;
      }
    }
    throw new Error(`cannot locate ${name} on PATH`);
  }

  function setupDispositionsPlan(
    context: PlanCliContext,
    repoDir: string,
    head: string,
  ): { readonly number: number; readonly args: ReadonlyArray<string> } {
    const number = context.stubPlan("placeholder", "Gated plan");
    const gateCmd = `(: "\${R:?reviewed head}" "\${S:?export blob}" "\${K:?code round}"; D=$(git rev-parse --git-path docks-review) && docks-kit plan dispositions ${number} --export "$D/plan-${number}-reviewed.md" --head "$R" --export-blob "$S" --round "$K" --results "$D/dispositions-${number}-results.txt")`;
    const bodyText = [
      "<!-- plan-contract: v5 -->",
      "",
      "## Goal",
      "",
      "Fix the parser, and close #41.",
      "",
      "Mode: plan-and-implement",
      "",
      "## Research",
      "",
      "The parser loses mixed-case records.",
      "",
      "### Finding inventory",
      "",
      "- `#41-1` Keep record case.",
      "",
      "### Dispositions",
      "",
      "- `#41-1` fixed: pass_a",
      "",
      "## Steps",
      "",
      "| # | Id | Task | Files | Depends | Effect | Status | Done when |",
      "|---:|---|---|---|---|---|---|---|",
      "| 1 | fix_parser | Fix parser | src/parser.mjs | - | local | planned | `pass_a` passes |",
      "",
      "## Acceptance",
      "",
      "| ID | Command | Expected |",
      "|---|---|---|",
      "| pass_a | `true` | Exit 0 |",
      `| gate | \`${gateCmd}\` | Exit 0 |`,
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
    const blob = gitBlobSha1(bodyText);
    context.updateIssue(number, (entry) => {
      entry.body = bodyText;
    });
    for (const comment of [
      `### Plan review round 1\n\nPlan-review: pass\n\nNone.\n\nReviewed export: plan-review round 1 blob ${blob}`,
      "#### Manager response to round 1\n\nPlan pass: item 1, round 1",
      "Plan pass: item 1, round 1",
      `### Code review round 1\n\nCode-review: pass\n\nNone.\n\nReviewed head: ${head} base tip ${head}`,
      `#### Manager response to round 1\n\nLanding: Code pass item 1, reviewed head ${head}`,
      `Landing: Code pass item 1, reviewed head ${head}\nReviewed plan: blob ${blob}`,
    ]) {
      context.addIssueComment(number, comment);
    }
    const reviewDir = join(repoDir, ".git", "docks-review");
    mkdirSync(reviewDir, { recursive: true });
    writeFileSync(join(reviewDir, `plan-${number}-reviewed.md`), bodyText);
    return {
      number,
      args: [
        "dispositions",
        String(number),
        "--export",
        `.git/docks-review/plan-${number}-reviewed.md`,
        "--head",
        head,
        "--export-blob",
        blob,
        "--round",
        "1",
        "--list",
      ],
    };
  }

  it("resolves relative paths against options.cwd, avoids host stdin on '-', and returns exit code 1 on unexpected errors", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-stub-direct-"));
    try {
      const workDir = join(root, "work");
      mkdirSync(join(workDir, "sub"), { recursive: true });
      mkdirSync(join(workDir, "notes"), { recursive: true });
      const stateFile = join(workDir, "sub", "gh-state.json");
      const initial: StubState = {
        repo: {
          nameWithOwner: REPO,
          visibility: "PRIVATE",
          defaultBranchRef: { name: "main" },
        },
        repositoryDefaults: { [REPO]: "main" },
        viewerLogin: "plan-agent",
        labels: { plan: { color: "ededed" } },
        issues: [],
        prs: [],
        nextIssue: 1,
        nextComment: 1,
        clock: 0,
        calls: [],
      };
      writeFileSync(stateFile, `${JSON.stringify(initial, null, 2)}\n`);
      writeFileSync(join(workDir, "notes", "plan.md"), "Body from relative file\n");

      const relCreate = invokeGhStub(
        ["issue", "create", "--title", "Rel", "--body-file", "notes/plan.md"],
        { GH_STUB_STATE: "sub/gh-state.json" },
        { cwd: workDir },
      );
      expect(relCreate.exitCode, relCreate.stderr).toBe(0);
      expect(relCreate.stderr).toBe("");
      const afterRel = parseStubState(readFileSync(stateFile, "utf8"));
      expect(afterRel.issues).toHaveLength(1);
      expect(afterRel.issues[0]?.body).toBe("Body from relative file\n");
      expect(afterRel.calls).toHaveLength(1);

      const emptyStdin = invokeGhStub(
        ["issue", "create", "--title", "EmptyStdin", "--body-file", "-"],
        { GH_STUB_STATE: "sub/gh-state.json" },
        { cwd: workDir },
      );
      expect(emptyStdin.exitCode, emptyStdin.stderr).toBe(0);
      const afterEmpty = parseStubState(readFileSync(stateFile, "utf8"));
      expect(afterEmpty.issues[1]?.body).toBe("");

      const withInput = invokeGhStub(
        ["issue", "create", "--title", "WithInput", "--body-file", "-"],
        { GH_STUB_STATE: "sub/gh-state.json" },
        { cwd: workDir, input: "from explicit input" },
      );
      expect(withInput.exitCode, withInput.stderr).toBe(0);
      const afterInput = parseStubState(readFileSync(stateFile, "utf8"));
      expect(afterInput.issues[2]?.body).toBe("from explicit input");

      writeFileSync(join(workDir, "bad-state.json"), "{not valid json");
      const badJson = invokeGhStub(
        ["issue", "list"],
        { GH_STUB_STATE: "bad-state.json" },
        { cwd: workDir },
      );
      expect(badJson.exitCode).toBe(1);
      expect(badJson.stderr.trim().length).toBeGreaterThan(0);

      const missingBody = invokeGhStub(
        ["issue", "create", "--title", "Missing", "--body-file", "notes/missing.md"],
        { GH_STUB_STATE: "sub/gh-state.json" },
        { cwd: workDir },
      );
      expect(missingBody.exitCode).toBe(1);
      expect(missingBody.stderr).toMatch(/ENOENT|missing\.md/);
    } finally {
      removeTree(root);
    }
  });

  it(
    "isolates host GIT_* vars during concurrent runPlanInProcess calls and restores them afterwards",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "plan-inproc-gitenv-"));
      const keys = ["GIT_CONFIG_GLOBAL", "GIT_DIR", "GIT_INDEX_FILE"] as const;
      const original = new Map<string, string | undefined>(
        keys.map((key) => [key, process.env[key]]),
      );
      const injected = {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_DIR: join(root, "bogus-git-dir"),
        GIT_INDEX_FILE: join(root, "bogus-index"),
      } as const;
      try {
        const ctx1 = planCliContext();
        const ctx2 = planCliContext();
        writeFileSync(join(ctx1.scratch, "tracked.txt"), "one\n");
        ctx1.git("add", "tracked.txt");
        ctx1.git("commit", "--quiet", "-m", "tracked one");
        writeFileSync(join(ctx2.scratch, "tracked.txt"), "two\n");
        ctx2.git("add", "tracked.txt");
        ctx2.git("commit", "--quiet", "-m", "tracked two");
        const setup1 = setupDispositionsPlan(ctx1, ctx1.scratch, ctx1.git("rev-parse", "HEAD"));
        const setup2 = setupDispositionsPlan(ctx2, ctx2.scratch, ctx2.git("rev-parse", "HEAD"));

        for (const [key, value] of Object.entries(injected)) {
          process.env[key] = value;
        }
        const [first, second] = await Promise.all([
          runPlanInProcess(ctx1, setup1.args),
          runPlanInProcess(ctx2, setup2.args),
        ]);
        expect(first.status, first.stderr).toBe(0);
        expect(second.status, second.stderr).toBe(0);
        for (const [key, value] of Object.entries(injected)) {
          expect(process.env[key]).toBe(value);
        }
      } finally {
        for (const [key, value] of original) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        removeTree(root);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "preserves production GIT_INDEX_FILE overrides passed to git during runPlanInProcess",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "plan-inproc-index-probe-"));
      try {
        const ctx = planCliContext();
        writeFileSync(join(ctx.scratch, "tracked.txt"), "probe\n");
        ctx.git("add", "tracked.txt");
        ctx.git("commit", "--quiet", "-m", "tracked probe");
        const setup = setupDispositionsPlan(ctx, ctx.scratch, ctx.git("rev-parse", "HEAD"));

        const realGit = findExecutableOnPath(ctx.env["PATH"] ?? "", "git");
        const probeBin = join(root, "bin");
        mkdirSync(probeBin, { recursive: true });
        const probeLog = join(root, "index-file.log");
        const repoIndex = join(ctx.scratch, ".git", "index");
        const gitShim = join(probeBin, "git");
        writeFileSync(
          gitShim,
          [
            "#!/bin/sh",
            'for arg in "$@"; do',
            '  if [ "$arg" = "--others" ]; then',
            `    printf '%s\\n' "\${GIT_INDEX_FILE:-}" > ${shellQuote(probeLog)}`,
            `    printf 'CORRUPT' > ${shellQuote(repoIndex)}`,
            "    break",
            "  fi",
            "done",
            `exec ${shellQuote(realGit)} "$@"`,
            "",
          ].join("\n"),
        );
        chmodSync(gitShim, 0o755);

        const result = await runPlanInProcess(ctx, setup.args, {
          env: { PATH: `${probeBin}${delimiter}${ctx.env["PATH"] ?? ""}` },
        });
        expect(result.status, result.stderr).toBe(0);
        const loggedIndex = readFileSync(probeLog, "utf8").trim();
        expect(loggedIndex).not.toBe("");
        expect(loggedIndex).not.toBe(repoIndex);
        expect(basename(loggedIndex)).toBe("index");
      } finally {
        removeTree(root);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it(
    "succeeds cleanly with a non-ASCII UTF-8 cwd leaving no stray directories",
    async () => {
      const utf8Root = realpathSync(mkdtempSync(join(tmpdir(), "plan-inproc-utf8-")));
      try {
        const utf8Cwd = join(utf8Root, "t-é");
        const utf8State = join(utf8Root, "state-é");
        mkdirSync(utf8Cwd, { recursive: true });
        mkdirSync(utf8State, { recursive: true });

        const ctx = planCliContext();
        const runGitIn = (...args: ReadonlyArray<string>): string => {
          const r = spawnSync("git", args, { cwd: utf8Cwd, env: ctx.env, encoding: "utf8" });
          expect(r.status, r.stderr).toBe(0);
          return r.stdout.trim();
        };
        runGitIn("init", "--quiet");
        writeFileSync(join(utf8Cwd, "tracked.txt"), "utf8\n");
        runGitIn("add", "tracked.txt");
        runGitIn("commit", "--quiet", "-m", "utf8 init");
        const head = runGitIn("rev-parse", "HEAD");
        const setup = setupDispositionsPlan(ctx, utf8Cwd, head);

        const listResult = await runPlanInProcess(ctx, setup.args, {
          cwd: utf8Cwd,
          env: { XDG_STATE_HOME: utf8State },
        });
        expect(listResult.status, listResult.stderr).toBe(0);

        const exportResult = await runPlanInProcess(ctx, ["export", String(setup.number)], {
          cwd: utf8Cwd,
          env: { XDG_STATE_HOME: utf8State },
        });
        expect(exportResult.status, exportResult.stderr).toBe(0);

        expect(readdirSync(utf8Root).sort()).toStrictEqual(["state-é", "t-é"]);
      } finally {
        removeTree(utf8Root);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("removes undefined override keys in mergeInProcessGitEnv even when absent from process.env", () => {
    const hadXdg = Object.hasOwn(process.env, "XDG_CONFIG_HOME");
    const savedXdg = process.env["XDG_CONFIG_HOME"];
    try {
      delete process.env["XDG_CONFIG_HOME"];
      const merged = mergeInProcessGitEnv(
        { XDG_CONFIG_HOME: "/fixture/cfg", PATH: "/bin" },
        { XDG_CONFIG_HOME: undefined },
      );
      expect(Object.hasOwn(merged, "XDG_CONFIG_HOME")).toBe(false);
      expect(merged["XDG_CONFIG_HOME"]).toBeUndefined();
      expect(merged["PATH"]).toBe("/bin");
    } finally {
      if (hadXdg && savedXdg !== undefined) process.env["XDG_CONFIG_HOME"] = savedXdg;
      else delete process.env["XDG_CONFIG_HOME"];
    }
  });

  it(
    "strips ambient GIT_INDEX_FILE from GIT_ENV, CHECKOUT_GIT_ENV, and process.env during runPlanInProcess while preserving explicit overrides",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "plan-inproc-ambient-gitenv-"));
      const sameStartupValue = join(root, "ambient-startup-index");
      const savedProcessIndex = process.env["GIT_INDEX_FILE"];
      const savedGitEnvIndex = GIT_ENV["GIT_INDEX_FILE"];
      const savedCheckoutGitEnvIndex = CHECKOUT_GIT_ENV["GIT_INDEX_FILE"];
      try {
        writeFileSync(sameStartupValue, "CORRUPT");
        const ctx = planCliContext();
        writeFileSync(join(ctx.scratch, "tracked.txt"), "ambient\n");
        ctx.git("add", "tracked.txt");
        ctx.git("commit", "--quiet", "-m", "tracked ambient");
        const setup = setupDispositionsPlan(ctx, ctx.scratch, ctx.git("rev-parse", "HEAD"));

        process.env["GIT_INDEX_FILE"] = sameStartupValue;
        GIT_ENV["GIT_INDEX_FILE"] = sameStartupValue;
        CHECKOUT_GIT_ENV["GIT_INDEX_FILE"] = sameStartupValue;

        const pending = runPlanInProcess(ctx, setup.args);

        expect(Object.hasOwn(process.env, "GIT_INDEX_FILE")).toBe(false);
        expect(Object.hasOwn(GIT_ENV, "GIT_INDEX_FILE")).toBe(false);
        expect(Object.hasOwn(CHECKOUT_GIT_ENV, "GIT_INDEX_FILE")).toBe(false);
        expect(GIT_ENV["GIT_NO_REPLACE_OBJECTS"]).toBe("1");
        expect(CHECKOUT_GIT_ENV["GIT_OPTIONAL_LOCKS"]).toBe("0");

        const mergedUnmodified = mergeInProcessGitEnv(ctx.env, GIT_ENV);
        expect(mergedUnmodified["GIT_INDEX_FILE"]).toBeUndefined();
        const mergedCheckout = mergeInProcessGitEnv(ctx.env, CHECKOUT_GIT_ENV);
        expect(mergedCheckout["GIT_INDEX_FILE"]).toBeUndefined();

        const mergedOverride = mergeInProcessGitEnv(ctx.env, {
          ...GIT_ENV,
          GIT_INDEX_FILE: sameStartupValue,
        });
        expect(mergedOverride["GIT_INDEX_FILE"]).toBe(sameStartupValue);

        GIT_ENV["GIT_TEST_AMBIENT_STRAY"] = "stray";
        CHECKOUT_GIT_ENV["GIT_TEST_AMBIENT_STRAY"] = "stray";

        const result = await pending;
        expect(result.status, result.stderr).toBe(0);

        expect(process.env["GIT_INDEX_FILE"]).toBe(sameStartupValue);
        expect(GIT_ENV["GIT_INDEX_FILE"]).toBe(sameStartupValue);
        expect(CHECKOUT_GIT_ENV["GIT_INDEX_FILE"]).toBe(sameStartupValue);
        expect(Object.hasOwn(GIT_ENV, "GIT_TEST_AMBIENT_STRAY")).toBe(false);
        expect(Object.hasOwn(CHECKOUT_GIT_ENV, "GIT_TEST_AMBIENT_STRAY")).toBe(false);
      } finally {
        delete GIT_ENV["GIT_TEST_AMBIENT_STRAY"];
        delete CHECKOUT_GIT_ENV["GIT_TEST_AMBIENT_STRAY"];
        if (savedProcessIndex === undefined) delete process.env["GIT_INDEX_FILE"];
        else process.env["GIT_INDEX_FILE"] = savedProcessIndex;
        if (savedGitEnvIndex === undefined) delete GIT_ENV["GIT_INDEX_FILE"];
        else GIT_ENV["GIT_INDEX_FILE"] = savedGitEnvIndex;
        if (savedCheckoutGitEnvIndex === undefined) delete CHECKOUT_GIT_ENV["GIT_INDEX_FILE"];
        else CHECKOUT_GIT_ENV["GIT_INDEX_FILE"] = savedCheckoutGitEnvIndex;
        removeTree(root);
      }
    },
    SPAWN_TIMEOUT_MS,
  );

  it("preserves explicit GIT_INDEX_FILE override matching a pre-import startup value", async () => {
    const original = process.env["GIT_INDEX_FILE"];
    const startupIndex = join(tmpdir(), "plan-inproc-preimport-index");
    try {
      process.env["GIT_INDEX_FILE"] = startupIndex;
      vi.resetModules();
      const fresh = await import("../../lib/plan/inProcess");
      expect(
        fresh.mergeInProcessGitEnv({}, { GIT_INDEX_FILE: startupIndex })["GIT_INDEX_FILE"],
      ).toBe(startupIndex);
    } finally {
      if (original === undefined) delete process.env["GIT_INDEX_FILE"];
      else process.env["GIT_INDEX_FILE"] = original;
      vi.resetModules();
    }
  });
});
