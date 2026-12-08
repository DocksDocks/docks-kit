import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  PLAN_CLI_HOST_SUPPORTED,
  type PlanCliContext,
  expectSuccess,
  planCliContext,
  refuse,
} from "../../lib/plan/harness";
import { SPAWN_TIMEOUT_MS } from "../../lib/spawnTimeout";

const HEAD = "a1".repeat(20);
const BASE = "b2".repeat(20);
const MERGE = "d4".repeat(20);
const OTHER = "e5".repeat(20);

// The landing files of pull request `pr` that a case writes into the landing folder, the `docks-review` folder of the
// common git folder: the land-check record of `path`, a land-confirm confirmation of `head`, and a deviation mark.
interface LandingFiles {
  readonly path?: "question" | "unattended";
  readonly confirmedHead?: string;
  readonly deviation?: boolean;
}

function writeLanding(context: PlanCliContext, pr: number, files: LandingFiles): void {
  const folder = join(context.scratch, ".git", "docks-review");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const write = (suffix: string, lines: ReadonlyArray<string>): void =>
    writeFileSync(join(folder, `land-${pr}.${suffix}`), `${lines.join("\n")}\n`, { mode: 0o600 });
  if (files.path !== undefined)
    write("record", [
      "host github.com",
      "repository DocksDocks/fixture",
      "default main",
      `pull request ${pr}`,
      `head ${HEAD}`,
      `base ${BASE}`,
      `path ${files.path}`,
    ]);
  const landing = (head: string) => [
    `pull request ${pr}`,
    `merge ${MERGE}`,
    `head ${head}`,
    `base ${BASE}`,
  ];
  if (files.confirmedHead !== undefined) write("confirmed", landing(files.confirmedHead));
  if (files.deviation === true)
    write("deviation", [
      ...landing(HEAD),
      `land-confirm: check 4 parents failed: ${MERGE} has parents ${HEAD} ${BASE}, not ${BASE} ${HEAD}; report a landing deviation and run no later step`,
    ]);
}

// A plan whose pull request merged through its own merge commit `MERGE` with `parents` parents, and the landing files
// `files`.
function landedWith(context: PlanCliContext, parents: number, files: LandingFiles) {
  const plan = context.landedPlan("landing files");
  context.updateState((state) => {
    const entry = state.prs.find((candidate) => candidate.number === plan.pr);
    if (entry) entry.mergeCommit = { oid: MERGE, associatedPullRequests: [plan.pr], parents };
  });
  writeLanding(context, plan.pr, files);
  return plan;
}

// GitHub marks a pull request merged when its head commit reaches the base branch another way (an indirect merge). The
// landing proof is a merge commit that the pull request's own merge made (#213, R1).
describe.skipIf(!PLAN_CLI_HOST_SUPPORTED)("plan archive landing proof", () => {
  it.each([
    [
      "its head commit pushed straight to main",
      (pr: number) => ({ oid: `head${pr}`, associatedPullRequests: [pr] }),
    ],
    [
      "a merge commit of another pull request",
      () => ({ oid: "merge999", associatedPullRequests: [999] }),
    ],
    ["no merge commit", () => null],
  ])(
    "archive refuses a pull request merged indirectly through %s and writes nothing",
    (_label, mergeCommit) => {
      const { run, issue, updateState, landedPlan, writes } = planCliContext();
      const { number, pr } = landedPlan("indirect merge");
      updateState((state) => {
        const entry = state.prs.find((candidate) => candidate.number === pr);
        if (entry) entry.mergeCommit = mergeCommit(pr);
        // The pull request whose merge commit brought the head commit in.
        state.prs.push({
          number: 999,
          state: "MERGED",
          mergedAt: "2026-08-20T19:00:00Z",
          baseRefName: "main",
          repository: "DocksDocks/fixture",
        });
      });
      refuse(
        run("archive", String(number), "--pr", String(pr)),
        `pull request #${pr} did not land by its own merge: its merge commit is missing, is its head commit, or belongs to another pull request`,
      );
      expect(issue(number).state).toBe("OPEN");
      expect(issue(number).labels).toStrictEqual(["plan", "plan:ongoing"]);
      expect(writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A two-parent merge commit is a landing that land-confirm can prove, so its record needs a matching confirmation; a
  // deviation mark of land-confirm stops the archive on any merge commit.
  const UNCONFIRMED = (pr: number): string =>
    `archive refused: the land-check record of pull request #${pr} has no matching land-confirm confirmation`;
  it.each([
    {
      label: "an unconfirmed unattended record",
      parents: 2,
      files: { path: "unattended" },
      message: UNCONFIRMED,
    },
    {
      label: "a confirmation of another head",
      parents: 2,
      files: { path: "unattended", confirmedHead: OTHER },
      message: UNCONFIRMED,
    },
    {
      label: "a landing deviation",
      parents: 1,
      files: { path: "question", confirmedHead: HEAD, deviation: true },
      message: (pr: number): string =>
        `archive refused: land-confirm reported a landing deviation for pull request #${pr}`,
    },
    {
      label: "an unconfirmed question record",
      parents: 2,
      files: { path: "question" },
      message: UNCONFIRMED,
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly parents: number;
    readonly files: LandingFiles;
    readonly message: (pr: number) => string;
  }>)(
    "archive refuses $label",
    ({ parents, files, message }) => {
      const context = planCliContext();
      const { number, pr } = landedWith(context, parents, files);
      refuse(context.runSkippingWaits("archive", String(number), "--pr", String(pr)), message(pr));
      expect(context.issue(number).state).toBe("OPEN");
      expect(context.writes()).toStrictEqual([]);
    },
    SPAWN_TIMEOUT_MS,
  );

  // A confirmed landing archives, and so does a one-parent squash or rebase landing, which land-confirm cannot prove.
  it.each([
    {
      label: "a confirmed landing",
      parents: 2,
      files: { path: "unattended", confirmedHead: HEAD },
    },
    { label: "a squash of an unattended record", parents: 1, files: { path: "unattended" } },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly parents: number;
    readonly files: LandingFiles;
  }>)(
    "archive archives $label",
    ({ parents, files }) => {
      const context = planCliContext();
      const plan = landedWith(context, parents, files);
      const result = context.runSkippingWaits(
        "archive",
        String(plan.number),
        "--pr",
        String(plan.pr),
      );
      expectSuccess(result, "archive");
      expect(result.stdout).toBe(`plan #${plan.number} finished (closed by ${plan.closer.url})\n`);
      expect(context.issue(plan.number).state).toBe("CLOSED");
    },
    SPAWN_TIMEOUT_MS,
  );
});
