import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { BUN_RUNTIME, GH_STUB_ENTRY_ENV } from "../../lib/cliEntry";
import { createCachedGitTemplate } from "../../lib/gitSandbox";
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
});
