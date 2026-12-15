import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { StubState } from "../../fixtures/gh-stub/state.ts";
import { GH_STUB_DIR, shellQuote } from "./harness";

// The four GitHub reads of `docks-kit plan land-confirm` (runs.md, Merge without the question, the checks after a
// merge) and the replies of a landing that holds, for the cases that run land-confirm against the fake gh.

/** The contract's MergedEvent query of check 2. */
const MERGED_EVENT_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { timelineItems(itemTypes: MERGED_EVENT, first: 1) { nodes { ... on MergedEvent { mergeRefName commit { oid } } } } } } }";

/** A landing that a case confirms: the repository and default branch of its record, and its pull request and commits. */
export interface ConfirmedLanding {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly pr: number;
  readonly merge: string;
  readonly base: string;
  readonly head: string;
}

/** The four reads of land-confirm, in order: they pin the host, the repository, and the default branch of the record. */
export function landConfirmReads(landing: ConfirmedLanding): Array<Array<string>> {
  const nwo = `${landing.owner}/${landing.name}`;
  return [
    [
      "pr",
      "view",
      `https://${landing.host}/${nwo}/pull/${landing.pr}`,
      "--json",
      "state,mergeCommit",
    ],
    [
      "api",
      "graphql",
      "--hostname",
      landing.host,
      "-f",
      `owner=${landing.owner}`,
      "-f",
      `repo=${landing.name}`,
      "-F",
      `number=${landing.pr}`,
      "-f",
      `query=${MERGED_EVENT_QUERY}`,
    ],
    [
      "api",
      "--hostname",
      landing.host,
      `repos/${nwo}/compare/${landing.merge}...${landing.defaultBranch}`,
    ],
    ["api", "--hostname", landing.host, `repos/${nwo}/commits/${landing.merge}`],
  ];
}

/** The replies of the four reads; a case changes one. */
export interface LandConfirmReplies {
  merged: unknown;
  mergedEvent: unknown;
  compare: unknown;
  commit: unknown;
}

/** The replies of a landing that holds: merged by its own merge commit into the default branch, base then head. */
export function landedReplies(landing: ConfirmedLanding): LandConfirmReplies {
  return {
    merged: { state: "MERGED", mergeCommit: { oid: landing.merge } },
    mergedEvent: {
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              nodes: [{ mergeRefName: landing.defaultBranch, commit: { oid: landing.merge } }],
            },
          },
        },
      },
    },
    compare: { status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0 },
    commit: { sha: landing.merge, parents: [{ sha: landing.base }, { sha: landing.head }] },
  };
}

/** The recorded responses of the fake gh that answer the four reads with `replies`, once each. */
export function recordedReads(
  landing: ConfirmedLanding,
  replies: LandConfirmReplies,
): NonNullable<StubState["recorded"]> {
  const ordered = [replies.merged, replies.mergedEvent, replies.compare, replies.commit];
  return landConfirmReads(landing).map((args, index) => ({
    args,
    stdout: `${JSON.stringify(ordered[index])}\n`,
  }));
}

/**
 * The environment of a run whose `git`, written into `folder`, reports version 2.30.0, older than the 2.31 of the landing
 * folder, and passes every other call to the git of `PATH`.
 */
export function olderGit(folder: string): NodeJS.ProcessEnv {
  mkdirSync(folder, { recursive: true });
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(folder, "git"),
    `#!/bin/sh\ncase " $* " in *" --version "*) echo 'git version 2.30.0' ;; *) exec '${git}' "$@" ;; esac\n`,
    { mode: 0o755 },
  );
  return { PATH: `${folder}${delimiter}${GH_STUB_DIR}${delimiter}${process.env["PATH"] ?? ""}` };
}

export function loggingGit(folder: string): {
  readonly env: NodeJS.ProcessEnv;
  readonly log: string;
} {
  mkdirSync(folder, { recursive: true });
  const log = join(folder, "git.log");
  writeFileSync(
    join(folder, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(log)}\nexit 1\n`,
    {
      mode: 0o755,
    },
  );
  return {
    env: { PATH: `${folder}${delimiter}${GH_STUB_DIR}${delimiter}${process.env["PATH"] ?? ""}` },
    log,
  };
}
