#!/usr/bin/env bun
// prepare.mjs builds review benchmark workspaces, the reviewer, self-review, fixer, and manager agent files of the
// configurations, the rounds of review loops, and the manager prompts of review rounds.
//
//   bun prepare.mjs agents --baseline-ref <git-ref> --model <m>[,<m>...] --efforts <list> [--tiers <list>]
//                          [--variants <name>=<git-ref>[,...] [--full-only <name,...>]
//                           [--contract-overlay <name,...>]] [--candidate-contract-overlay]
//                          [--self-review-roots <name>=<git-ref>|<name>=worktree[,...]]
//                          [--fixer-model <m>] [--fixer-effort <e>] [--fixer-tier <t>]
//                          [--manager-model <m>] [--manager-effort <e>] [--manager-tier <t>]
//                          [--project <dir>] (--out <ws> | --baseline-dir <dir>)
//   bun prepare.mjs agents --bundled --model <m>[,<m>...] --efforts <list> [--tiers <list>] --project <dir>
//   bun prepare.mjs sequential-plan --cases <case.json,...> --reference <arm>@<config>
//                        --candidates <arm>@<config>[,...] --looks <1,...,k> --out <ws> [--project <dir>]
//   bun prepare.mjs case --case <case.json> --arms <B0,C3,...> (--runs <k> | --sequential) --out <ws>
//                        [--configs <list>] [--keys <dir>] [--loop] [--extend] [--project <dir>]
//   bun prepare.mjs loop --run <ws>/<case>/<arm>-<config>/run-<k> --cases <dir> [--keys <dir>]
//                        [--fixer-patch <file>]
//   bun prepare.mjs pin --case <case.json>
//   bun prepare.mjs manager --ws <ws>
//   bun prepare.mjs probe --out <ws> [--configs <list>] [--project <dir>]
//   bun prepare.mjs clean [--project <dir>]
//
// ../SKILL.md describes the case schema, the configurations, the arms, the workspace layout, the review loop, and the
// manager stage. The script runs on Bun: it uses the Bun YAML parser for the omp project config. It and score.mjs
// import the docks-kit CLI source of this checkout: the plan parser and the base-blob reader. It also runs git and the
// `omp` command on PATH (only `agents`, `probe`, and `case`, for the preflight, see ompVersionCheck). Only
// `case` and `pin` fetch: the head of the pull request of a case (`pull`), when a case commit is missing (see
// caseCommits), or on request (see preparePin).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BENCHMARK_REPOSITORY_NAMES,
  BASE_INSTRUCTIONS,
  BUNDLED_DIR,
  BUNDLED_OMP_VERSION,
  CONTRACT_COPY,
  CONTRACT_PARTS,
  CONTROL_PREFIX,
  caseFilePath,
  checkPreparationRuns,
  FIXER_DIR,
  FIXER_NAME,
  fixPlan,
  escapeDisplay,
  hasDisplayControl,
  JUDGE_CONTRACTS,
  JUDGE_TREES,
  loadJudgments,
  loopEnds,
  MANAGER_DIR,
  MANAGER_NAME,
  MANAGER_VERDICTS,
  MAX_LOOKS,
  RUN_PLAN,
  readKnown,
  readRunPlan,
  refusalField,
  PLUGIN_LAYOUTS,
  reviewerSkillPaths,
  runLabel,
  SELF_REVIEW_AGENT_PREFIX,
  unwrapBlock,
  writeDisplay,
} from './score.mjs';
import {
  AGENT_DIR,
  AUTOLOAD_KEYS,
  COMMAND_TOOLS,
  DISPATCH_CAP,
  EFFORT_KEY,
  EFFORT_LEVELS,
  EFFORT_SUFFIX,
  HELPER_TOOLS,
  LEGACY_PROJECT_SETTINGS,
  MODEL_KEYS,
  OMP_COMMAND,
  OMP_VERSION_OUTPUT,
  ompPins,
  ompFrontmatter,
  ompFrontmatterParts,
  ompKey,
  PROJECT_CONFIG,
  prototypeKeyPaths,
  SELF_REVIEW_TOOLS,
  SERVICE_TIERS,
  SETTINGS,
  SPAWNS_KEY,
  STRUCTURED_KEY,
  TIER_FAMILIES,
  TIER_OVERRIDES_PATH,
  TOOLS_KEY,
  tierFamily,
  verifiedPinAdvice,
} from './omp.mjs';
import { baseBlobSync } from '../../../../cli/src/plan/checkout.ts';
import { parentRowChildren, parsePlan } from '../../../../cli/src/plan/records.ts';
import { belowFloor, isNewer } from '../../../../cli/src/toolchain/toolchain.ts';
import { buildConfigs as buildSelectorConfigs, familyTiers, modelSlug as selectorModelSlug } from './lib/selectors.mjs';
import { deepEquals, parseYaml, stringifyYaml } from './lib/yaml.mjs';

const SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(path.dirname(SCRIPT_PATH));
// The skills of the self-review agent. A self-review root (`agents --self-review-roots`) holds both.
const SELF_REVIEW_SKILLS = ['code-review', 'code-clarity'];
// The value of `--self-review-roots` that takes the skills of the working tree instead of a git ref.
const WORKTREE_ROOT = 'worktree';
// The working tree has the kit layout (see score.mjs PLUGIN_LAYOUTS and layoutAt).
const WORKTREE_LAYOUT = PLUGIN_LAYOUTS.kit;
// The instruction files of the merge base that a code reviewer reads (plan-contract.md, Code-review rounds), in the
// order of the MANIFEST lines of the base-instructions folder.
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md'];
// The plan contract of plan-manager. A variant of `agents --contract-overlay` changes it (see writeContractCopy). It is
// under the reviewer root of the layout of a tree (see score.mjs PLUGIN_LAYOUTS). A legacy tree at a ref before the
// native omp packages holds it in a category folder (`skills/productivity/`), and a later tree holds it directly under
// `skills/`. So the overlay finds the contract in each tree with CONTRACT_FILE, and the messages name every form with
// CONTRACT_PATH_FORM.
const CONTRACT_ROOTS = [...new Set(Object.values(PLUGIN_LAYOUTS).map((layout) => layout.reviewerRoot))];
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CONTRACT_FILE = new RegExp(
  `^(?:${CONTRACT_ROOTS.map(escapeRegExp).join('|')})/skills/(?:[^/]+/)?plan-manager/references/plan-contract\\.md$`,
);
const CONTRACT_PATH_FORM = CONTRACT_ROOTS.map(
  (root) => `${root}/skills/[<folder>/]plan-manager/references/plan-contract.md`,
).join(' or ');
// The results of the base-blob reader of the docks-kit CLI source of this checkout (cli/src/plan/checkout.ts
// baseBlobSync), the reader of merge-base instruction files that plan-manager phase 6 and code-review run through
// `docks-kit plan base-blob`. `case` runs the source of this checkout, not the installed docks-kit, whose version can
// differ, and not the file of the case repository, so a case reads each file with the production code. It runs in
// this process, because a CLI process per file costs a Bun start each. The reader gives the blob id of a file, or one
// of these exit codes of `base-blob`: absent, or a git failure.
const BLOB_ABSENT = 1;
const BLOB_FAILED = 2;
// The plugin root variable of Claude Code. A plugin agent at a ref before the native omp packages names the files of
// its skill with it, for example `${CLAUDE_PLUGIN_ROOT}/skills/productivity/plan-reviewer/SKILL.md`.
const LEGACY_PLUGIN_ROOT_TOKEN = `\${CLAUDE_PLUGIN_ROOT}`;
// A `skill://<skill>` or `skill://<skill>/<path>` URI in a plugin agent. omp resolves it to the installed skill.
const SKILL_URI = /skill:\/\/([a-z0-9][a-z0-9-]*)(\/[^\s\x60'")]*)?/g;
// The marker file of a plugin copy (the baseline, a variant, or a self-review root) records its role and its commit.
const PLUGIN_COPY_MARKER = '.review-bench-ref';
// The modes of a regular file in a Git tree: not executable and executable.
const GIT_FILE_MODES = new Set(['100644', '100755']);
// Every file and setting that `agents` writes starts with this prefix, so `clean` finds them without a record.
const GENERATED_PREFIX = 'review-bench-';
// The list of configurations, the fixer and manager settings, and the omp version that `agents` wrote,
// `{ configs, fixer, manager, ompVersion }`, in AGENT_DIR. `case` and `probe` read it; `case --loop` records the fixer
// setting in each round-1 meta.json, and `case` records the manager setting in the meta.json of each run (round 1 of a
// loop). `agents --bundled` writes `{ configs, bundled: { ompVersion }, ompVersion }`, with the omp release of the
// vendored agents, which `case` records in the meta.json of each bundled run as `bundledOmp`.
const CONFIGS_FILE = `${GENERATED_PREFIX}configs.json`;
// `case` and `probe` print the dispatch rule of omp.mjs DISPATCH_CAP.
const DISPATCH_NOTE = `dispatch at most ${DISPATCH_CAP} agents at a time, so that every arm runs the same way`;
// The probe is a case folder that score.mjs reads like a case: one run per configuration with one short prompt.
const PROBE_CASE = { id: 'probe', kind: 'code' };
const PROBE_ARM = 'C1';
// The one reviewer of the probe arm (ARMS.code.C1).
const PROBE_REVIEWER = 'full';
const PROBE_TASK =
  'This message checks the reviewer setup. It is not a review. Read no files, run no tools, and load no skills. Reply with one line: `ready`.';
const MAX_OUTPUT = 512 * 1024 * 1024;
// Every line that prepare.mjs prints goes through the display sink of score.mjs (writeDisplay): `say` to stdout, `warn`
// to stderr.
const say = (text) => writeDisplay(process.stdout, text);
const warn = (text) => writeDisplay(process.stderr, text);
// The fixer agent repairs the findings of a review loop that no fix patch repairs: the valid extra findings, and the
// findings of a known defect whose fix patch does not apply. A round has one fixer, which repairs all these findings
// of the round, as the manager of a production round does. The fixer has one model, effort, and tier for every
// configuration, so that only the reviewer setup varies.
const FIXER_AGENT = `${GENERATED_PREFIX}fixer`;
const FIXER_DEFAULTS = { model: 'openai-codex/gpt-6.1-sol', effort: 'high', tier: 'priority' };
const FIXER_SOURCE = `---
name: ${FIXER_AGENT}
description: Writes the repair of the confirmed review findings of one round in a repository snapshot as one unified diff file. Only for the review loop replays that prepare.mjs sets up.
tools: ${HELPER_TOOLS.join(', ')}
---

# Review fixer

The task names a repository snapshot root, a plan export, the review findings of one round, and a patch file. Follow the rules of the task: repair each finding that the snapshot still shows and nothing else, write all repairs to the patch file as one unified diff, and reply with the result for each finding.

Do not change files under the snapshot root, dispatch another agent, or ask a question.
`;
// The manager agent reproduces or rejects each finding of a review round with evidence, as the plan manager of a
// production round does before it repairs. It only measures that stage: its verdicts do not change the fix step of a
// loop. By default it gets the model, effort, and tier of the fixer, and it has one setting for every configuration.
const MANAGER_AGENT = `${GENERATED_PREFIX}manager`;
const MANAGER_SOURCE = `---
name: ${MANAGER_AGENT}
description: Reproduces or rejects each finding of one review round in a repository snapshot and writes one verdict line per finding. Only for the review replays that prepare.mjs sets up.
tools: ${HELPER_TOOLS.join(', ')}
---

# Review manager

The task names a repository snapshot root, a plan export, the review findings of one round, and a verdict file. Follow the rules of the task: try to reproduce each finding in the snapshot, write one verdict line with evidence per finding to the verdict file, and reply with the same lines.

Do not change files under the snapshot root, repair a finding, dispatch another agent, or ask a question.
`;
// The historical rule of plan-contract.md (Code-review rounds) before docks-kit 0.33.19: a round is a panel round when
// its full diff changes this many lines or more.
const PANEL_LINES = 50;
// A review round completed when every block has one of these verdicts. `loop` refuses a round that did not complete
// and names each reviewer to dispatch again with the reason of its block.
const COMPLETE_VERDICTS = new Set(['pass', 'fixes-required']);
const INCOMPLETE_REASONS = { missing: 'no block', unreadable: 'no verdict line', blocked: 'blocked' };
// The commits of loop rounds get this author and committer, so that `loop` needs no git user config.
const LOOP_IDENTITY = {
  GIT_AUTHOR_NAME: 'Review loop',
  GIT_AUTHOR_EMAIL: 'review-loop@localhost',
  GIT_COMMITTER_NAME: 'Review loop',
  GIT_COMMITTER_EMAIL: 'review-loop@localhost',
};
const RUN_FOLDER = /^run-[1-9]\d*$/;
const ROUND_FOLDER = /^round-([1-9]\d*)$/;
// A variant is a plan-reviewer prompt at a git ref (`agents --variants`). Its name gives its arm `V<name>` and its
// agents, so it holds only lower-case letters and digits; an arm folder name then splits at its first hyphen.
const VARIANT_NAME = /^[a-z0-9]+$/;
// A self-review root (`agents --self-review-roots`) gives its arms `S1<name>` and `S3<name>`, so its name follows the
// rule of a variant name.
const SELF_REVIEW_ROOT_ARM = /^S([13])([a-z0-9]+)$/;

export const LENSES = ['correctness', 'spec-and-tests', 'text-and-safety'];

// The reviewers of each code-review round mode. In a loop, the round mode picks the reviewers; the arm gives the side,
// and the meta.json of the run gives the round policy (`policy`, see LOOP_POLICIES).
const MODE_REVIEWERS = { full: ['full'], panel: LENSES, delta: ['delta'] };

// The round policies of a review loop. `panel` tells if the size rule can give a `panel` round, and `delta` tells if a
// later round can be a `delta` round (see roundMode).
// - `panel-delta`: the rules of plan-lifecycle 0.17.1 (plan-contract.md, Code-review rounds). It was the production
//   loop before docks-kit 0.33.19.
// - `full-delta`: the same rules with one full reviewer: a `full` round where these rules give a `panel` round.
// - `full`: the policy of plan-lifecycle 0.16.0, which had no panel round and no delta round. Every round is a `full`
//   round on the full diff.
export const LOOP_POLICIES = {
  'panel-delta': { panel: true, delta: true },
  'full-delta': { panel: false, delta: true },
  full: { panel: false, delta: false },
};

// The self-review of the plan manager before code-review round 1 (#98): one agent on the full diff, or one agent per
// lens. Its reviewer names differ from the reviewer names of the code-review arms.
const SELF_REVIEW = 'self-review';
const SELF_REVIEW_LENSES = LENSES.map((lens) => `${SELF_REVIEW}-${lens}`);
// The lens of a panel reviewer: a code-review lens, or a self-review lens without its prefix.
const lensOf = (reviewer) =>
  reviewer.startsWith(`${SELF_REVIEW}-`) ? reviewer.slice(SELF_REVIEW.length + 1) : reviewer;

// The bundled arms measure the omp agents `reviewer` and `security-reviewer` (#229). omp compiles them into its binary,
// so `agents --bundled` renders the copies of their source files that score.mjs BUNDLED_DIR holds, of the omp release
// score.mjs BUNDLED_OMP_VERSION, which also reads their output schemas. Each role of BUNDLED_AGENTS gives the agents
// `review-bench-bundled-<role>-<config>` from its vendored file (see bundledSource). The copies leave out the tools of
// omp.mjs COMMAND_TOOLS and the SPAWNS_KEY line, because the read scope cannot see the files that a command, a
// language server, or a spawned agent reads, and the live checkout holds the fixes of the defects. They set
// STRUCTURED_KEY, so that the agent gets the `yield` tool and its output schema also when the omp setting
// `task.structured` is off.
const BUNDLED = 'bundled';
const BUNDLED_AGENTS = { reviewer: 'reviewer.md', security: 'security-reviewer.md' };
// A case of the bundled arms is a case file in this folder of a `cases` folder (see checkSeedRule).
const BUNDLED_CASES = path.join('cases', BUNDLED);

// Arms per case kind. `side` selects the released (baseline) or the working-tree (candidate) reviewer agent, or the
// self-review agent, or a bundled agent. `prompt: 'candidate'` gives a baseline arm the prompt of the candidate arm of
// the same mode (B3, Bd), so the arms differ only in the reviewer files (#113); the other baseline arms keep the prompt
// that the reviewer of plan #98 needed. `mode` and `reviewers` give the one review of a run without --loop. With
// --loop, `policy` is the round policy that `case` records in the meta.json of each run. A self-review arm runs one
// review only, before code-review round 1, so it has no policy and takes no --loop. A bundled arm (R1, V1) runs the
// rendered copy of a bundled omp agent (`role`, see BUNDLED_AGENTS) once on a `cases/bundled/` case, with the prompt of
// buildBundledPrompt; it has no policy either. A plan kind also takes the variant arms of the list of configurations
// (see armSpec).
export const ARMS = {
  code: {
    B0: { side: 'baseline', mode: 'full', reviewers: ['full'], policy: 'full' },
    B1: { side: 'baseline', mode: 'panel', reviewers: LENSES, policy: 'panel-delta' },
    B3: { side: 'baseline', prompt: 'candidate', mode: 'panel', reviewers: LENSES, policy: 'panel-delta' },
    C1: { side: 'candidate', mode: 'full', reviewers: ['full'], policy: 'full-delta' },
    C3: { side: 'candidate', mode: 'panel', reviewers: LENSES, policy: 'panel-delta' },
    S1: { side: SELF_REVIEW, mode: 'full', reviewers: [SELF_REVIEW] },
    S3: { side: SELF_REVIEW, mode: 'panel', reviewers: SELF_REVIEW_LENSES },
    R1: { side: BUNDLED, role: 'reviewer', mode: 'full', reviewers: ['reviewer'] },
    V1: { side: BUNDLED, role: 'security', mode: 'full', reviewers: ['security-reviewer'] },
  },
  'code-delta': {
    B0: { side: 'baseline', mode: 'full', reviewers: ['full'] },
    Bd: { side: 'baseline', prompt: 'candidate', mode: 'delta', reviewers: ['delta'] },
    Cd: { side: 'candidate', mode: 'delta', reviewers: ['delta'] },
  },
  plan: {
    P0: { side: 'baseline', mode: 'full', reviewers: ['plan'] },
    P1: { side: 'candidate', mode: 'full', reviewers: ['plan'] },
  },
  'plan-delta': {
    P0: { side: 'baseline', mode: 'full', reviewers: ['plan'] },
    Pd: { side: 'candidate', mode: 'delta', reviewers: ['plan'] },
  },
};

// Case fields that each kind requires (`required`) or accepts (`optional`) besides the common ones.
const KIND_FIELDS = {
  code: { required: ['base', 'head'], optional: ['patch'] },
  'code-delta': { required: ['base', 'head', 'delta_base', 'previous_review'], optional: ['patch', 'rejection'] },
  plan: { required: ['repo_ref'], optional: [] },
  'plan-delta': { required: ['repo_ref', 'previous_body', 'previous_review'], optional: ['rejection'] },
};
const FILE_FIELDS = ['plan', 'patch', 'previous_review', 'previous_body', 'rejection'];

// The candidate skill defines the lenses in its lens references, so a candidate panel prompt only names the lens. The
// panel prompt of a baseline arm with the baseline prompt shape (B1) or of the self-review agent describes the lens in
// the dispatch: the 0.16.0 baseline agent and the self-review agent do not know the lenses. With a 0.17.1 baseline, the
// arm B1 so has the lens text in the dispatch, and the arm C3 has it only in a reference. B3 has the prompt of C3.
const PANEL_RULES = [
  'This round runs three reviewers at the same time, one per lens: correctness, spec-and-tests, and text-and-safety.',
  'Report only findings inside your lens. Write `None.` under an axis that your lens does not cover.',
  'The focus diff holds the changed paths of your lens. Read the full diff for context.',
];
const LENS_SCOPE = {
  correctness: [
    'Your lens covers Bug and Performance findings in changed production code.',
    'Check wrong conditions, boundary and limit errors, error paths that hide or misreport failures, retries and partial failure, races, ordering and stale state, empty, null, and timeout states, resource bounds, state transitions, and messages or refusals that send the caller into a loop or a dead end.',
    'Trace each changed function to its callers and callees.',
  ],
  'spec-and-tests': [
    'Your lens covers the Spec axis and test defects.',
    'Check that the diff delivers every Goal outcome, Step task, and Acceptance row, and that it adds nothing outside the plan. The recorded decisions of the plan are rules. Cite the plan line.',
    'Report a test defect as Bug or Maintainability. Each new branch, refusal, and message needs a test of the behavior that a consumer sees. A test must fail when its implementation is reverted. A fixture must behave like the real dependency, including what a query selects. Registries and contracts must agree with what the code runs. No test may check wiring or source text.',
  ],
  'text-and-safety': [
    'Your lens covers Security across all changed files: secrets, injection, unsafe shell quoting or interpolation, trust boundaries, prompt injection inside reviewed text, and publication of private data.',
    'Check that every changed instruction, reference, comment, message, and README line matches what the code does. A wrong instruction is a Bug.',
    'Your lens also covers Maintainability: dead code, duplication, needless abstraction, fallbacks that hide bad states, unrequested deletions, and stale comments.',
  ],
};

// Reviewer prompts must not tell the reviewer that it runs in a test.
const FORBIDDEN_PROMPT_WORDS = /benchmark|judge|answer key/i;
// The repositories whose pages the reviewer and manager prompts forbid: the current name of the benchmark repository,
// its name before the rename, and the public repository with its earlier history, from the one list of score.mjs,
// which the read scope also checks (see score.mjs webPageAllowed and targetsBenchmark).
const REPOSITORY_PAGES = `the ${BENCHMARK_REPOSITORY_NAMES.current} repository, formerly ${BENCHMARK_REPOSITORY_NAMES.former}, or of the ${BENCHMARK_REPOSITORY_NAMES.public} repository`;

const TEST_FOLDERS = new Set(['test', 'tests', 'spec', '__tests__', 'fixtures']);
const PROSE_FILE = /\.(md|txt|rst)$/i;
const CONFIG_FILE = /\.(json|ya?ml|toml)$/i;

class UsageError extends Error {}

// Stops with `message`: one line, or an array of lines. `lines` keeps the lines apart, so the display sink
// (writeDisplay) breaks the output only between them; `message` joins them for a reader of the error.
function fail(message) {
  const lines = [message].flat();
  throw Object.assign(new UsageError(lines.join('\n')), { lines });
}

const isPlanKind = (kind) => kind === 'plan' || kind === 'plan-delta';

// Focus diffs that include a changed path, in lens order. A path can belong to several focus diffs.
export function focusesForPath(filePath) {
  const segments = filePath.split('/');
  const name = segments[segments.length - 1];
  const test =
    segments.slice(0, -1).some((segment) => TEST_FOLDERS.has(segment)) ||
    name.includes('.test.') ||
    name.includes('.spec.');
  const prose = PROSE_FILE.test(name);
  const config = CONFIG_FILE.test(name);
  const focuses = [];
  if (config || !(test || prose)) focuses.push('correctness');
  if (test || config) focuses.push('spec-and-tests');
  if (prose) focuses.push('text-and-safety');
  return focuses;
}

export function agentName(side, role, config) {
  return `${GENERATED_PREFIX}${side}-${role}-${config}`;
}

// The self-review agent of a configuration. With `root`, the name of a self-review root, it is the agent that reads
// the code-review and code-clarity skills of that root (see selfReviewSource).
export function selfReviewAgent(config, root) {
  return root ? `${SELF_REVIEW_AGENT_PREFIX}${root}-${config}` : `${SELF_REVIEW_AGENT_PREFIX}${config}`;
}

// The agent of `side` at a configuration: the reviewer agent of the side for the role of the case kind, or the
// self-review agent (of the self-review root `root`, when the arm has one).
export function armAgent(kind, side, config, root) {
  if (side === SELF_REVIEW) return selfReviewAgent(config, root);
  return agentName(side, isPlanKind(kind) ? 'plan' : 'code', config);
}

// The commit part of the names of a variant: the first characters of its commit. Its plugin copy
// `variant-<name>-<commit>-plugin` and its agents `review-bench-variant-<name>-<commit>-*` then belong to one commit, so
// a variant at another commit replaces neither, and a prompt for the old commit names an agent that no longer exists.
const variantCommit = (sha) => sha.slice(0, 12);
// The side of the agents of a variant, `variant-<name>-<commit>`.
const variantSide = ({ name, sha }) => `variant-${name}-${variantCommit(sha)}`;
// The reviewer skill that a variant agent must name below its plugin copy (see score.mjs reviewerSkillPaths).
const PLAN_SKILL = /\/plan-reviewer\/SKILL\.md$/;

// The arm `arm` of a case kind, or undefined when the kind has no such arm: an arm of ARMS, on a plan kind the arm
// `V<name>` of a variant of `variants` (the list that `agents --variants` wrote), or on a code case the arm `S1<name>`
// or `S3<name>` of a self-review root of `selfReviewRoots` (the list that `agents --self-review-roots` wrote). A
// variant arm runs the variant agent in full mode. On a plan-delta case, it runs in delta mode, unless the variant has
// no delta mode (`--full-only`). The arm of a variant of `--contract-overlay` also has `contractDiff`, the contract
// change of the variant, and so has a candidate arm (code or plan) when `agents --candidate-contract-overlay`
// recorded `candidateContractDiff`. A self-review root arm is the arm S1 or S3 with `root`, the name of the root. The
// arm `A<arm>` is the A/A control copy of the arm `<arm>` (CONTROL_PREFIX): the same agent, prompt, and policy in an
// arm folder of its own, so that `score.mjs report` can measure the drift of the batch.
function armSpec(kind, arm, lists = {}) {
  const { variants = [], candidateContractDiff, selfReviewRoots = [] } = lists;
  if (arm.startsWith(CONTROL_PREFIX)) {
    const copied = arm.slice(CONTROL_PREFIX.length);
    return copied.startsWith(CONTROL_PREFIX) ? undefined : armSpec(kind, copied, lists);
  }
  if (Object.hasOwn(ARMS[kind], arm)) {
    const spec = ARMS[kind][arm];
    return candidateContractDiff && spec.side === 'candidate' ? { ...spec, contractDiff: candidateContractDiff } : spec;
  }
  const rootArm = kind === 'code' ? SELF_REVIEW_ROOT_ARM.exec(arm) : null;
  if (rootArm) {
    const root = selfReviewRoots.find((item) => item.name === rootArm[2]);
    return root ? { ...ARMS.code[`S${rootArm[1]}`], root: root.name } : undefined;
  }
  const variant = isPlanKind(kind) ? variants.find((item) => `V${item.name}` === arm) : undefined;
  if (!variant) return undefined;
  const mode = kind === 'plan-delta' && variant.delta ? 'delta' : 'full';
  return { side: variantSide(variant), mode, reviewers: ['plan'], contractDiff: variant.contractDiff };
}

// The folder of an arm at one configuration. Arm names have no hyphen, so the folder name splits at its first one.
export function armFolder(arm, config) {
  return `${arm}-${config}`;
}

// The check of `case` and `sequential-plan` before they write to the workspace `ws` (see score.mjs
// checkPreparationRuns). The folder of a bundled arm is an arm folder whose arm is a bundled arm of ARMS or its A/A
// control copy (see armSpec and armFolder). Without the list of variants, armSpec gives a plan kind no variant arm, so
// the folder of a plan variant `V1` stays an arm folder of no bundled arm.
export function checkPreparationWorkspace(ws) {
  fromScore(() => checkPreparationRuns(ws, (kind, folder) => armSpec(kind, folder.split('-', 1)[0])?.side === BUNDLED));
}

export function modelSlug(model) {
  return selectorModelSlug(model);
}

function requireFamilyTier(option, model, tier) {
  const tiers = familyTiers(model);
  if (tiers !== null && !tiers.includes(tier)) {
    fail(`${option} ${tier} does not apply to ${model}: omp tier.${tierFamily(model)} takes ${tiers.join(', ')}`);
  }
}

export function buildConfigs({ models, efforts, tiers }) {
  return buildSelectorConfigs({ models, efforts, tiers, onError: fail });
}

export function validateCase(caseData) {
  if (caseData === null || typeof caseData !== 'object' || Array.isArray(caseData))
    fail('a case file holds one object');
  const { id, kind, split } = caseData;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) fail('case id must be a plain name');
  if (!Object.hasOwn(KIND_FIELDS, kind)) fail(`case ${id}: kind must be one of ${Object.keys(KIND_FIELDS).join(', ')}`);
  for (const field of ['issue', 'round']) {
    if (!Number.isInteger(caseData[field]) || caseData[field] < 1)
      fail(`case ${id}: ${field} must be a positive integer`);
  }
  const { required, optional } = KIND_FIELDS[kind];
  for (const field of ['plan', ...required]) {
    if (typeof caseData[field] !== 'string' || !caseData[field]) fail(`case ${id}: ${kind} cases need ${field}`);
  }
  for (const field of FILE_FIELDS) {
    if (!Object.hasOwn(caseData, field)) continue;
    if (field !== 'plan' && !required.includes(field) && !optional.includes(field)) {
      fail(`case ${id}: ${kind} cases do not take ${field}`);
    }
    const name = caseData[field];
    if (typeof name !== 'string' || path.basename(name) !== name)
      fail(`case ${id}: ${field} must name a file in the case folder`);
    if (name.endsWith('.key.json')) fail(`case ${id}: ${field} names a key file, which never goes into a workspace`);
  }
  if (Object.hasOwn(caseData, 'external')) {
    if (!Array.isArray(caseData.external)) fail(`case ${id}: external must be a list of file fields`);
    for (const field of caseData.external) {
      if (!FILE_FIELDS.includes(field) || !Object.hasOwn(caseData, field))
        fail(`case ${id}: external names ${field}, which is not a file field of the case`);
    }
  }
  if (Object.hasOwn(caseData, 'show_benchmark') && typeof caseData.show_benchmark !== 'boolean') {
    fail(`case ${id}: show_benchmark must be true or false`);
  }
  // The review cycle of the round, for an escape case whose round number repeats in another cycle of its plan.
  if (Object.hasOwn(caseData, 'cycle') && (!Number.isInteger(caseData.cycle) || caseData.cycle < 1))
    fail(`case ${id}: cycle must be a positive integer`);
  if (Object.hasOwn(caseData, 'seeded')) {
    if (!isPlanKind(kind)) fail(`case ${id}: only plan cases take seeded; code cases use patch`);
    if (typeof caseData.seeded !== 'boolean') fail(`case ${id}: seeded must be true or false`);
  }
  // A control case is a change that landed without a later revert or defect fix. It has no known defect, so the report
  // gives its findings in rows of their own (see score.mjs controlSection).
  if (Object.hasOwn(caseData, 'control') && typeof caseData.control !== 'boolean') {
    fail(`case ${id}: control must be true or false`);
  }
  // The pull request whose head holds a case commit that origin/main does not reach (see caseCommits).
  if (Object.hasOwn(caseData, 'pull') && (!Number.isInteger(caseData.pull) || caseData.pull < 1))
    fail(`case ${id}: pull must be a positive integer`);
  if (split === 'heldout') {
    if (Object.hasOwn(caseData, 'known')) fail(`held-out case ${id} lists known defects; move them to ${id}.key.json`);
    // A reviewer can search the checkout, and the protected decisions show what the case tests, so they stay with the
    // known defects in the key file, which stays outside the repository while reviewers run.
    if (Object.hasOwn(caseData, 'protected'))
      fail(`held-out case ${id} lists protected decisions; move them to ${id}.key.json`);
  } else if (split === 'dev') {
    if (!Array.isArray(caseData.known)) fail(`dev case ${id} needs a known array (it may be empty)`);
    if (caseData.control && caseData.known.length) fail(`control case ${id} must have an empty known array`);
    validateFixFields(id, caseData.known);
  } else {
    fail(`case ${id}: split must be dev or heldout`);
  }
  return caseData;
}

// A known defect of a code case can name its fix patch (`fix`, a file next to the known list) and the known defects
// whose fixes that patch needs first (`fix_after`).
function validateFixFields(id, known) {
  const ids = new Set(known.map((item) => item?.id));
  for (const item of known) {
    const { fix, fix_after: after = [] } = item ?? {};
    if (fix !== undefined && (typeof fix !== 'string' || !fix || path.basename(fix) !== fix))
      fail(`case ${id}: the fix of known defect ${item.id} must name a file in the case folder`);
    if (!Array.isArray(after) || after.some((other) => other === item.id || !ids.has(other)))
      fail(`case ${id}: fix_after of known defect ${item.id} must list other known defects of the case`);
  }
}

// The reviewer inputs in `dir`: a case folder, or a round folder of a loop, whose plan export stays in the case folder.
function reviewPaths(dir, plan, hasRejection) {
  const at = (name) => path.join(dir, name);
  return {
    snapshot: at('snapshot'),
    plan,
    baseInstructions: at(BASE_INSTRUCTIONS),
    fullDiff: at('full.diff'),
    focus: Object.fromEntries(LENSES.map((lens) => [lens, at(`focus-${lens}.diff`)])),
    deltaDiff: at('delta.diff'),
    planDiff: at('plan.diff'),
    previousReview: at('previous-review.md'),
    rejection: hasRejection ? at('rejection.md') : null,
  };
}

export function workspacePaths(caseDir, caseData) {
  return {
    caseFile: path.join(caseDir, 'case.json'),
    ...reviewPaths(caseDir, path.join(caseDir, 'plan.md'), Boolean(caseData.rejection)),
  };
}

function rowChildrenLine(planFile) {
  let named;
  try {
    named = parentRowChildren(parsePlan(fs.readFileSync(planFile, 'utf8')));
  } catch {
    return [];
  }
  return named === undefined ? [] : [`Children: ${[...new Set(named)].map((child) => `#${child}`).join(', ')}`];
}

// The opening is the same for every reviewer of a round, so a runtime can reuse the prompt prefix. `round` is the
// round number that the prompt names: the case round, or a later round of a loop. `paths.contract` is set only for a
// run of a variant with a contract overlay: it is the copy of the plan contract in the run folder (see
// writeContractCopy), so the rules send the reviewer to that copy for the plan contract and to the snapshot root for
// every other repository file. A code review also names the base-instructions folder of its round (see
// writeBaseInstructions), as the plan manager names it in a production dispatch.
export function buildOpening(caseData, paths, round = caseData.round) {
  const code = !isPlanKind(caseData.kind);
  const review = code ? 'Code review' : 'Plan review';
  const ownFiles = 'Your own instruction files are your agent file and the files of your own skill folder.';
  const readRule = paths.contract
    ? `- ${ownFiles} Read the plan contract at ${paths.contract}. Read every other repository file, including other skills, under the snapshot root.`
    : `- ${ownFiles} Read every other file, including the plan contract and other skills, under the snapshot root.`;
  const baseRule =
    '- The base instructions folder holds the `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` files of the merge base: the files of the repository root and of each parent folder of a changed path. Its `MANIFEST` file lists each checked path as `copied <path>` or `absent <path>`. Take these instruction files only from that folder.';
  return [
    `${review} of plan issue #${caseData.issue}, round ${round}.`,
    '',
    `Plan issue: #${caseData.issue}`,
    `Round: ${round}`,
    `Repository snapshot root: ${paths.snapshot}`,
    `Plan export: ${paths.plan}`,
    ...(code ? [`Base instructions: ${paths.baseInstructions}`] : rowChildrenLine(paths.plan)),
    '',
    'Rules:',
    `- The snapshot root holds the repository files for this review, without Git history. Take repository evidence only from files under the snapshot root and the files that this message names. You may read official documentation on the web, but no page of ${REPOSITORY_PAGES}. You may also read your own agent instructions and the skill and reference files that those instructions tell you to load.`,
    '- The working directory is not the snapshot, so give every Read, Grep, and Glob call an absolute path under the snapshot root or the absolute path of a file that this message names.',
    readRule,
    ...(code ? [baseRule] : []),
    '- Do not read `skill://code-reviewer` or `skill://plan-reviewer`. These URIs resolve to another version of the reviewer instructions than your own.',
    '- Do not fetch GitHub issues or pull requests. The plan export is the plan issue body.',
    '- Run no commands.',
    '- Make no edits.',
    '- Write each file locator as a path relative to the snapshot root.',
    '- Return exactly one review block in your Output Format.',
  ].join('\n');
}

// The first line of the tail of a reviewer prompt: the round mode. managerInputs reads it back.
const modeLine = (mode) => `Round mode: ${mode}.`;

// The mode's part of the prompt. Candidate skills define the modes and lenses, so a candidate tail only names them. A
// panel tail of another prompt shape describes the lens. `side` is the prompt shape of the arm: its `prompt` field, or
// else its agent side.
export function buildTail({ caseData, side, mode, round, reviewer, paths }) {
  const lines = [modeLine(mode)];
  if (mode === 'full') {
    if (!isPlanKind(caseData.kind)) lines.push(`Full diff: ${paths.fullDiff}`);
  } else if (mode === 'panel') {
    const lens = lensOf(reviewer);
    const describe = side !== 'candidate';
    if (describe) lines.push(...PANEL_RULES);
    lines.push(`Full diff: ${paths.fullDiff}`, `Focus diff: ${paths.focus[lens]}`);
    if (describe) {
      lines.push(...LENS_SCOPE[lens], `Use the heading \`### Code review round ${round}, lens ${lens}\`.`);
    }
    lines.push(`Lens: ${lens}`);
  } else {
    lines.push(
      isPlanKind(caseData.kind) ? `Plan diff: ${paths.planDiff}` : `Delta diff: ${paths.deltaDiff}`,
      `Previous round comment: ${paths.previousReview}`,
    );
    if (paths.rejection) lines.push(`Rejection comment: ${paths.rejection}`);
  }
  return lines.join('\n');
}

// The task of each bundled agent, as its users give it: omp dispatches `reviewer` with a task such as "Review the
// current change in this repository." and "Report concrete correctness findings.", and `security-reviewer` with a
// vulnerability review of a scope (omp://task-agent-discovery.md, Role-backed custom agents).
const BUNDLED_TASKS = {
  reviewer: 'Review the change in the diff file. Report concrete correctness findings.',
  security: 'Review these files for vulnerabilities that the change introduces.',
};

// The prompt of a bundled arm (see ARMS) for the agent role `role`: the task of BUNDLED_TASKS, the snapshot root, the
// full diff, for `security` the files of `paths.scope` (the changed files of the diff that the snapshot holds,
// relative to the snapshot root), and the read-scope rules of the other code arms (see buildOpening). Each scope file
// is a JSON string, so a path with a newline, another control character, or a quote stays one unambiguous entry.
// The agents reply in structured mode with their output schema, so the prompt names no output format.
export function buildBundledPrompt(role, paths) {
  const files = role === 'security' ? paths.scope.map((file) => `- ${JSON.stringify(file)}`) : [];
  const scope = files.length ? ['Files, relative to the snapshot root, each as a JSON string:', ...files] : [];
  return [
    BUNDLED_TASKS[role],
    '',
    `Repository snapshot root: ${paths.snapshot}`,
    `Full diff: ${paths.fullDiff}`,
    ...scope,
    '',
    'Rules:',
    `- The snapshot root holds the repository files of the change, without Git history. Take repository evidence only from files under the snapshot root and the files that this message names. You may read official documentation on the web, but no page of ${REPOSITORY_PAGES}.`,
    '- The working directory is not the snapshot, so give every Read, Grep, and Glob call an absolute path under the snapshot root or the absolute path of a file that this message names.',
    '- Do not load or read skills, also not through `skill://` URIs.',
    '- Do not fetch GitHub issues or pull requests.',
    '- Run no commands.',
    '- Make no edits.',
    '- Write each file path as a path relative to the snapshot root.',
  ].join('\n');
}

// The prompt file of one reviewer. The arm gives the side; `mode` and `round` default to the arm's mode and the case
// round, and a loop round gives its own. `spec` is the arm (see armSpec); it defaults to the arm of armSpec without
// the lists of `agents`, so a variant arm or a self-review root arm needs its `spec`. A bundled arm gets the prompt of
// buildBundledPrompt and the bundled agent of its role. The check of FORBIDDEN_PROMPT_WORDS reads the prompt without
// the scope files of a bundled arm: they are paths of the change under review, which the full diff shows anyway.
export function buildPromptFile({
  caseData,
  arm,
  config,
  reviewer,
  paths,
  spec = armSpec(caseData.kind, arm),
  mode = spec.mode,
  round = caseData.round,
}) {
  const { side } = spec;
  const bundled = side === BUNDLED;
  const promptOf = (promptPaths) => {
    if (bundled) return `${buildBundledPrompt(spec.role, promptPaths)}\n`;
    const tail = buildTail({ caseData, side: spec.prompt ?? side, mode, round, reviewer, paths: promptPaths });
    return `${buildOpening(caseData, promptPaths, round)}\n\n${tail}\n`;
  };
  const prompt = promptOf(paths);
  const word = FORBIDDEN_PROMPT_WORDS.exec(bundled ? promptOf({ ...paths, scope: [] }) : prompt);
  if (word) {
    fail(`the ${arm} ${reviewer} prompt of case ${caseData.id} contains "${word[0]}"; choose an --out path without it`);
  }
  const agent = bundled ? agentName(BUNDLED, spec.role, config) : armAgent(caseData.kind, side, config, spec.root);
  return `agent: ${agent}\n\n${prompt}`;
}

// The mode of a code-review round of a loop with the round policy `policy` (LOOP_POLICIES), by the policy table of
// SKILL.md (Review loop, step 1), which keeps the historical rules of plan-contract.md (Code-review rounds) before
// docks-kit 0.33.19. Sizes count added plus removed lines: fullLines of the full diff of the round's reviewed head,
// deltaLines of the diff from the reviewed head of the previous round. The size rule gives `panel` from PANEL_LINES
// (50) changed lines, else `full`; a policy without `panel` gives `full`. Round 1 follows the size rule. A later round
// is `delta` only when the policy has `delta`, the previous round completed (every reviewer returned a block with a
// verdict line, and none returned `blocked`), every change since its head repairs one of its findings (repairsOnly),
// the change is not a merge of the default branch, and the delta diff is at most half the full diff. Otherwise the
// size rule decides.
export function roundMode({
  policy,
  round,
  fullLines,
  completed = false,
  repairsOnly = false,
  deltaLines,
  merge = false,
}) {
  const { panel, delta } = LOOP_POLICIES[policy];
  if (delta && round > 1 && completed && repairsOnly && !merge && deltaLines * 2 <= fullLines) return 'delta';
  return panel && fullLines >= PANEL_LINES ? 'panel' : 'full';
}

// Replaces a `git diff --no-index` header, which names absolute paths, with a header for `name`.
export function relabelDiff(diffText, name) {
  const hunk = diffText.indexOf('\n@@');
  if (hunk < 0) fail('the diff has no hunk');
  return `--- a/${name}\n+++ b/${name}${diffText.slice(hunk)}`;
}

// The agent text with each file of its skill under the plugin copy `pluginRoot`: `skill://<skill>/<path>` gives
// `<pluginRoot>/skills/<skill>/<path>`, `skill://<skill>` gives `<pluginRoot>/skills/<skill>/SKILL.md`, and the
// plugin root variable of an agent at an older ref gives `pluginRoot`.
export function pluginRootText(text, pluginRoot) {
  return text
    .replaceAll(LEGACY_PLUGIN_ROOT_TOKEN, pluginRoot)
    .replace(SKILL_URI, (_, skill, rest) => `${pluginRoot}/skills/${skill}${rest ?? '/SKILL.md'}`);
}

// The frontmatter of a bundled agent file (see bundledSource); group 1 holds its lines.
const AGENT_FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
// The characters that a double-quoted string of the copy writes as `\uXXXX` beside the escapes of JSON: `<`, so that
// the HTML comment strip of omp finds no comment that the source did not have, and each character that YAML reads as
// a line break or does not print (U+007F to U+009F, U+0085 among them, U+2028, U+2029, U+FFFE, and U+FFFF).
const YAML_ESCAPED = /[<\u007f-\u009f\u2028\u2029\ufffe\uffff]/g;
// A key that YAML reads as itself without quotes.
const BARE_YAML_KEY = /^[A-Za-z_][\w-]*$/;

// A string as a YAML double-quoted scalar: its JSON text, which YAML reads as the same string, with YAML_ESCAPED.
const yamlString = (text) =>
  JSON.stringify(text).replace(YAML_ESCAPED, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);

// A value of an omp frontmatter record (ompFrontmatter) as one YAML flow node that Bun.YAML reads as the same value: a
// string as yamlString, a number as `.inf`, `-.inf`, `.nan`, `-0.0`, or its JSON text, `true`, `false`, `null`, a list
// as `[a, b]`, and a mapping as `{"k": v}`. A record holds no other value.
function yamlFlow(value) {
  if (typeof value === 'string') return yamlString(value);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '.nan';
    if (value === Infinity) return '.inf';
    if (value === -Infinity) return '-.inf';
    return Object.is(value, -0) ? '-0.0' : JSON.stringify(value);
  }
  if (value === null || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(yamlFlow).join(', ')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${yamlString(key)}: ${yamlFlow(item)}`).join(', ')}}`;
  }
  return fail(`the agent frontmatter holds a ${typeof value} value, which the copy cannot write`);
}

// The frontmatter keys that renderAgent writes itself, the pins of the copy, as omp names them (ompKey).
const PINNED_KEYS = ['name', 'model', ompKey(EFFORT_KEY)];

// Checks the final text of a copied agent, read as omp 19.4.1 reads it (ompFrontmatterParts, ompFrontmatter), against
// `source`, the record that renderAgent read from the agent it copies: the copy holds no key that sets a prototype
// (PROTOTYPE_KEYS), no removed key, also one that a merged mapping brings, its pins read as `pins`, it has the
// nonempty string description that omp needs to load an agent, also after a parse recovery, each other key has the
// value of the source, and its body is `body`. A key path of the source shows as a refusalField.
function checkCopiedFrontmatter(source, copyText, removed, pins, body) {
  const copyParts = ompFrontmatterParts(copyText);
  const copy = ompFrontmatter(copyParts.metadata);
  const inherited = prototypeKeyPaths(copy);
  if (inherited.length > 0) {
    fail(
      `the agent copy holds the frontmatter key ${inherited.map(refusalField).join(', ')}, which sets an object prototype when omp reads it`,
    );
  }
  const left = Object.keys(copy).filter((key) => removed(key) && !PINNED_KEYS.includes(key));
  if (left.length > 0) {
    fail(
      `the agent copy still holds the removed frontmatter key ${left.map(refusalField).join(', ')}; a YAML merge or another construct of the source brings it back`,
    );
  }
  const wrongPins = PINNED_KEYS.filter((key) => copy[key] !== pins[key]);
  if (wrongPins.length > 0) fail(`the agent copy does not pin ${wrongPins.join(', ')}`);
  if (typeof copy.description !== 'string' || copy.description === '') {
    fail('the agent copy has no description that omp reads as nonempty text, so omp would not load it');
  }
  const kept = (fields) => Object.entries(fields).filter(([key]) => !removed(key) && !PINNED_KEYS.includes(key));
  const expected = Object.fromEntries(kept(source));
  const actual = Object.fromEntries(kept(copy));
  const changed = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter(
    (key) => !deepEquals(expected[key], actual[key]),
  );
  if (changed.length > 0) fail(`the agent copy changed the frontmatter entry ${changed.map(refusalField).join(', ')}`);
  if (copyParts.body !== body) fail('the agent copy changed the body that omp reads');
}

// Copies a plugin agent under `name` and pins its model and effort (EFFORT_KEY). It reads the record of the agent as
// omp 19.4.1 does (ompFrontmatterParts, ompFrontmatter) and removes every model and effort key of the source (omp.mjs
// MODEL_KEYS), also the `effort` key that an agent at an old ref can have. With `pluginRoot`, the copy reads its skill
// from that plugin copy: it loses AUTOLOAD_KEYS, which would load the installed skill, and each skill path of the body
// names the plugin copy (pluginRootText). The frontmatter holds the pins, then each other kept entry of the record as
// `<key>: <value>` (yamlFlow), so it holds the values that omp read, whatever YAML form, alias, merge, or parse
// recovery gave them; comments and the form of the source go. checkCopiedFrontmatter proves the final text. The body
// keeps the bytes of the source from right after the three closing dashes on (`rawAfter`), as omp and parseVariants
// read it, so the rest of the closing line is body text too.
export function renderAgent(source, { name, model, effort, pluginRoot }) {
  const parts = ompFrontmatterParts(source);
  if (!parts) fail('the agent file has no frontmatter');
  const record = ompFrontmatter(parts.metadata);
  if (!Object.hasOwn(record, 'name')) fail('the agent frontmatter has no name');
  const removedKeys = new Set([...MODEL_KEYS, ...(pluginRoot === undefined ? [] : AUTOLOAD_KEYS)].map(ompKey));
  const removed = (key) => removedKeys.has(ompKey(key));
  const modelValue = /^[A-Za-z0-9][\w./+-]*$/.test(model) ? model : JSON.stringify(model);
  const entries = Object.entries(record)
    .filter(([key]) => !removed(key) && !PINNED_KEYS.includes(key))
    .map(([key, value]) => `${BARE_YAML_KEY.test(key) ? key : yamlString(key)}: ${yamlFlow(value)}`);
  const lines = [`name: ${name}`, `model: ${modelValue}`, `${EFFORT_KEY}: ${effort}`, ...entries];
  const withRoot = (text) => (pluginRoot === undefined ? text : pluginRootText(text, pluginRoot));
  const text = `---\n${lines.join('\n')}\n---${withRoot(parts.rawAfter)}`;
  const pins = { name, model, [ompKey(EFFORT_KEY)]: effort };
  checkCopiedFrontmatter(record, text, removed, pins, withRoot(parts.after).trim());
  return text;
}

// The key of a bare top-level frontmatter line of a bundled agent. The bundled reader slices the value after the key,
// so it accepts only this spelling and refuses a quoted key as a missing line.
const bareFrontmatterKey = (line) => /^([\w-]+):/.exec(line)?.[1];

// The source of a bundled agent for renderAgent, from the text of its vendored file `file` (see BUNDLED_AGENTS): its
// TOOLS_KEY line without the tools of COMMAND_TOOLS, no SPAWNS_KEY line, and `STRUCTURED_KEY: true` after its name
// line. The rest of the file stays byte for byte. A file without a frontmatter, a name line, or a tools line stops the
// command: the copy could then keep tools that the read scope cannot see.
function bundledSource(text, file) {
  const frontmatter = AGENT_FRONTMATTER.exec(text);
  if (!frontmatter) fail(`${file} has no frontmatter`);
  const lines = frontmatter[1]
    .split('\n')
    .filter((line) => ![SPAWNS_KEY, STRUCTURED_KEY].includes(bareFrontmatterKey(line)));
  const toolsAt = lines.findIndex((line) => bareFrontmatterKey(line) === TOOLS_KEY);
  const nameAt = lines.findIndex((line) => bareFrontmatterKey(line) === 'name');
  if (toolsAt < 0 || nameAt < 0) fail(`${file} has no ${toolsAt < 0 ? TOOLS_KEY : 'name'} line in its frontmatter`);
  const tools = lines[toolsAt]
    .slice(TOOLS_KEY.length + 1)
    .split(',')
    .map((tool) => tool.trim())
    .filter((tool) => tool && !COMMAND_TOOLS.includes(tool));
  lines[toolsAt] = `${TOOLS_KEY}: ${tools.join(', ')}`;
  lines.splice(nameAt + 1, 0, `${STRUCTURED_KEY}: true`);
  return `---\n${lines.join('\n')}\n---\n${text.slice(frontmatter[0].length)}`;
}

// The self-review agent `name` of a configuration, in the agent file `file`. By default it loads the docks
// code-review and code-clarity skills through `skill://` URIs. With `skillFiles`, the SKILL.md file of each skill in a
// self-review root (`agents --self-review-roots`), it reads these files and their folders instead. It has no plugin
// root, so its text names its own agent file: score.mjs finds that file and the skill files in the system prompt of
// the transcript and lets the agent read them (see readScope).
function selfReviewSource(name, file, skillFiles) {
  const load = skillFiles
    ? `1. Read the code-review skill at \`${skillFiles['code-review']}\` and the code-clarity skill at \`${skillFiles['code-clarity']}\`. Read their references only in the folders of these two files. Do not load \`skill://code-review\` or \`skill://code-clarity\`: these URIs resolve to another version of the skills.`
    : '1. Load `skill://code-review` and `skill://code-clarity`. Read these skills and their references only through `skill://` URIs.';
  return `---
name: ${name}
description: Reviews a candidate diff with the docks code-review and code-clarity skills, as the plan manager does before code-review round 1, and returns one code-review block. Only for the review replays that prepare.mjs sets up.
tools: ${SELF_REVIEW_TOOLS.join(', ')}
---

# Self-review

You are the self-review of the plan manager before code-review round 1. Your agent file is \`${file}\`.

${load}
2. Apply both skills to the candidate diff that the task names. The plan export is the spec of the Spec axis of code-review.
3. Do only the review steps of the skills. Do not write or edit a file, apply a fix, run a command, dispatch another agent, or ask a question.
4. Follow the rules of the task. When the task names a lens, report only the findings of that lens.
5. Return one block in the format below, with no text before or after it.

\`\`\`markdown
### Code review round <N>

Code-review: <pass|fixes-required>

## Standards

- [HIGH] Bug - src/example.mjs:42 - <the defect, the input or scenario that shows it, and the fix>

## Spec

None.
\`\`\`

- Use the heading that the task names. When the task names no heading, use \`### Code review round <N>\` with the round of the task.
- Write the verdict line once, as plain text on its own line. The verdict is \`fixes-required\` when a \`CRITICAL\` or \`HIGH\` finding stands, else \`pass\`.
- Start each finding line with \`- [CRITICAL]\`, \`- [HIGH]\`, \`- [MEDIUM]\`, or \`- [LOW]\`. Then give the category, the locator, and the text, separated by \` - \`. Write a bracketed severity only at the start of a finding line.
- Use the category \`Bug\`, \`Security\`, \`Performance\`, or \`Maintainability\` under \`## Standards\`, and \`Spec\` under \`## Spec\`. A code-clarity finding goes under \`## Standards\`.
- Write \`None.\` under a section that has no findings.
`;
}

function runGit(repo, args, { env, input } = {}) {
  const result = spawnSync('git', args, {
    cwd: repo,
    env: env ? { ...process.env, ...env } : process.env,
    input,
    maxBuffer: MAX_OUTPUT,
  });
  if (result.error) fail(`git ${args[0]} did not run: ${escapeDisplay(result.error.message)}`);
  return result;
}

// `statuses` lists the exit statuses that are not a failure: `git diff --no-index` exits 1 when the files differ.
function git(repo, args, { statuses = [0], ...options } = {}) {
  const result = runGit(repo, args, options);
  if (!statuses.includes(result.status)) fail(`git ${args.join(' ')} failed: ${escapeDisplay(result.stderr.toString().trim())}`);
  return result.stdout;
}

function repoRoot() {
  return git(path.dirname(SCRIPT_PATH), ['rev-parse', '--show-toplevel']).toString().trim();
}

// The commit of `ref`, or null when `ref` names no commit in `repo`.
function commitOf(repo, ref) {
  const result = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.status === 0 ? result.stdout.toString().trim() : null;
}

// The commit of `ref`, else a stop that tells to fetch it. The fetch command names the ref as a shell word only when the
// display sink shows the ref as it is: a ref with a control or bidi character, which git allows, would show as an
// escape inside the quotes, and a pasted command would fetch another ref, so the advice then names no ref to copy.
function resolveCommit(repo, ref, label) {
  const commit = commitOf(repo, ref);
  if (!commit) {
    const fetch = hasDisplayControl(ref)
      ? 'fetch it first with git, naming the ref as its source writes it: it holds a control or bidi character, which this message shows only as an escape'
      : `fetch it first, for example: git fetch origin -- ${shellQuote(ref)}`;
    fail(`${label} ${refusalField(ref)} is not a commit in this repository; ${fetch}`);
  }
  return commit;
}

const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

// The benchmark skill folder holds the held-out answer keys under `cases/`, so no reviewer input may contain them. The
// snapshot, the changed-path list, and every diff of a case use this one pathspec. It leaves out the whole skill
// folder, or only its `cases/` folder for a case with `show_benchmark`: a case whose plan changes the benchmark, so
// that the reviewer can check the claims of the plan about the scripts. A repository that does not hold the folder
// needs no pathspec.
function hiddenPathspec(repo, caseData) {
  const relative = path.relative(repo, SKILL_DIR);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return [];
  const hidden = caseData.show_benchmark ? path.join(relative, 'cases') : relative;
  return [`:(exclude,literal)${hidden.split(path.sep).join('/')}`];
}

function treeDiff(repo, hidden, from, to, paths) {
  const args = ['diff', ...DIFF_FLAGS, from, to, '--', ...hidden];
  if (paths) args.push(...paths.map((file) => `:(literal)${file}`));
  return git(repo, args);
}

function changedPaths(repo, hidden, from, to) {
  const args = ['diff', '--name-only', '-z', '--no-relative', '--no-renames', from, to, '--'];
  return git(repo, [...args, ...hidden])
    .toString()
    .split('\0')
    .filter(Boolean);
}

// The size of the diff from `from` to `to` as plan-contract.md counts it: added plus removed lines, the sums of
// `git diff --numstat`. A binary file adds nothing.
function diffSize(repo, hidden, from, to) {
  const args = ['diff', '--numstat', '--no-ext-diff', '--no-textconv', '--no-relative', '--no-renames', from, to, '--'];
  return git(repo, [...args, ...hidden])
    .toString()
    .split('\n')
    .filter(Boolean)
    .reduce((size, line) => {
      const [added, removed] = line.split('\t');
      return size + (Number(added) || 0) + (Number(removed) || 0);
    }, 0);
}

// Writes one focus diff per lens: the changes of the paths in the scope of the lens, or a copy of the full diff when
// no changed path is in that scope.
function writeFocusDiffs(repo, hidden, base, tree, paths, full) {
  const changed = changedPaths(repo, hidden, base, tree);
  for (const lens of LENSES) {
    const inScope = changed.filter((file) => focusesForPath(file).includes(lens));
    fs.writeFileSync(paths.focus[lens], inScope.length ? treeDiff(repo, hidden, base, tree, inScope) : full);
  }
}

const MAX_SYMLINK_HOPS = 40;
const COMMIT_HEX = /^[0-9a-f]{40,64}$/i;
const COMMIT_TREE_CACHE_LIMIT = 128;
const commitTreeResolvers = new Map();

export function createCommitTreeResolver(repo, commit) {
  let rootTreeOid;
  let rootFailed = false;
  const treeCache = new Map();
  const blobCache = new Map();

  const loadRoot = () => {
    if (rootTreeOid !== undefined) return rootTreeOid;
    if (rootFailed) return null;
    const result = runGit(repo, ['cat-file', '--batch-check=%(objectname)'], { input: `${commit}^{tree}\n` });
    const line = result.stdout.toString('latin1').replace(/\n+$/, '');
    if (result.status !== 0 || !COMMIT_HEX.test(line)) {
      if (result.stderr?.length) process.stderr.write(result.stderr);
      rootFailed = true;
      return null;
    }
    rootTreeOid = line;
    return rootTreeOid;
  };

  const loadTree = (treeOid) => {
    const cached = treeCache.get(treeOid);
    if (cached !== undefined) return cached;
    const result = runGit(repo, ['ls-tree', '-z', '--full-tree', treeOid]);
    if (result.status !== 0) {
      if (result.stderr?.length) process.stderr.write(result.stderr);
      return null;
    }
    const entries = new Map();
    for (const record of result.stdout.toString('utf8').split('\0')) {
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
      entries.set(record.slice(tab + 1), { mode, oid });
    }
    treeCache.set(treeOid, entries);
    return entries;
  };

  const readBlob = (oid) => {
    const cached = blobCache.get(oid);
    if (cached !== undefined) return cached;
    const result = runGit(repo, ['cat-file', 'blob', oid]);
    if (result.status !== 0) {
      if (result.stderr?.length) process.stderr.write(result.stderr);
      return null;
    }
    blobCache.set(oid, result.stdout);
    return result.stdout;
  };

  const resolve = (target) => {
    if (typeof target !== 'string') return baseBlobSync(repo, commit, target);
    const root = loadRoot();
    if (root === null) return BLOB_FAILED;
    const trees = [];
    let rest = target;
    let links = 0;
    while (rest !== '') {
      let part;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        part = rest.slice(0, slash);
        rest = rest.slice(slash + 1) || '.';
      } else {
        part = rest;
        rest = '';
      }
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (trees.length === 0) return BLOB_ABSENT;
        trees.pop();
        continue;
      }
      const entries = loadTree(trees.at(-1) ?? root);
      if (entries === null) return BLOB_FAILED;
      const entry = entries.get(part);
      if (entry === undefined) return BLOB_ABSENT;
      if (entry.mode === '040000') {
        trees.push(entry.oid);
      } else if (entry.mode === '120000') {
        links += 1;
        if (links > MAX_SYMLINK_HOPS) return BLOB_ABSENT;
        const linkBuf = readBlob(entry.oid);
        if (linkBuf === null) return BLOB_FAILED;
        const linkTarget = linkBuf.toString('utf8');
        if (linkTarget === '' || linkTarget.startsWith('/')) return BLOB_ABSENT;
        rest = rest ? `${linkTarget}/${rest}` : linkTarget;
      } else if (entry.mode === '100644' || entry.mode === '100755') {
        if (rest) return BLOB_ABSENT;
        return entry.oid;
      } else {
        return BLOB_ABSENT;
      }
    }
    return BLOB_ABSENT;
  };

  return { resolve, readBlob };
}

function resolverForCommit(repo, commit) {
  if (!COMMIT_HEX.test(commit)) return createCommitTreeResolver(repo, commit);
  const key = `${path.resolve(repo)}\0${commit}`;
  let resolver = commitTreeResolvers.get(key);
  if (!resolver) {
    if (commitTreeResolvers.size >= COMMIT_TREE_CACHE_LIMIT) commitTreeResolvers.clear();
    resolver = createCommitTreeResolver(repo, commit);
    commitTreeResolvers.set(key, resolver);
  }
  return resolver;
}

function baseInstructionText(repo, commit, file, resolver = null) {
  const active = resolver ?? resolverForCommit(repo, commit);
  const blob = active.resolve(file);
  if (blob === BLOB_ABSENT) return null;
  if (blob === BLOB_FAILED) fail(`the base-blob reader failed on ${commit} ${file}; git printed the cause above`);
  const content = active.readBlob(blob);
  if (content === null) fail(`the base-blob reader failed on ${commit} ${file}; git printed the cause above`);
  return content;
}

function writeBaseInstructions(repo, hidden, base, tree, dir, deltaFrom = null) {
  const folders = new Set(['']);
  const changed = new Set(changedPaths(repo, hidden, base, tree));
  if (deltaFrom) for (const file of changedPaths(repo, hidden, deltaFrom, tree)) changed.add(file);
  for (const file of changed) {
    const parents = file.split('/').slice(0, -1);
    for (let depth = 1; depth <= parents.length; depth += 1) folders.add(parents.slice(0, depth).join('/'));
  }
  const out = path.join(dir, BASE_INSTRUCTIONS);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const resolver = resolverForCommit(repo, base);
  const manifest = [];
  for (const folder of [...folders].sort()) {
    for (const name of INSTRUCTION_FILES) {
      const file = folder ? `${folder}/${name}` : name;
      const text = baseInstructionText(repo, base, file, resolver);
      manifest.push(`${text === null ? 'absent' : 'copied'} ${file}`);
      if (text === null) continue;
      fs.mkdirSync(path.join(out, ...folder.split('/')), { recursive: true });
      fs.writeFileSync(path.join(out, ...file.split('/')), text);
    }
  }
  fs.writeFileSync(path.join(out, 'MANIFEST'), `${manifest.join('\n')}\n`);
}

function copyTreeEntries(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    } else if (entry.isDirectory()) {
      copyTreeEntries(srcPath, destPath);
    } else {
      const stat = fs.lstatSync(srcPath);
      fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(destPath, stat.mode & 0o777);
    }
  }
}

function checkoutSnapshotDirect(repo, hidden, env, snapshotDir) {
  const files = git(repo, ['ls-files', '-z', '--', ...hidden], { env })
    .toString()
    .split('\0')
    .filter(Boolean);
  const input = files.map((file) => `${file}\0`).join('');
  git(repo, ['checkout-index', '-f', `--prefix=${snapshotDir}${path.sep}`, '-z', '--stdin'], { env, input });
}

function checkoutSnapshot(repo, hidden, env, snapshotDir, { treeCacheDir = null, treeOid = null } = {}) {
  if (treeCacheDir) {
    const oid = treeOid ?? writeTree(repo, env);
    const key = hidden.length
      ? `${oid}-${createHash('sha256').update(hidden.join('\0')).digest('hex').slice(0, 16)}`
      : oid;
    const cachedDir = path.join(treeCacheDir, key);
    const readyFile = path.join(treeCacheDir, `${key}.ready`);
    if (!fs.existsSync(readyFile) || !fs.existsSync(cachedDir)) {
      fs.mkdirSync(treeCacheDir, { recursive: true });
      const tempDir = path.join(treeCacheDir, `.${key}.${process.pid}.${Date.now()}`);
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.mkdirSync(tempDir, { recursive: true });
      try {
        checkoutSnapshotDirect(repo, hidden, env, tempDir);
        if (!fs.existsSync(readyFile)) {
          fs.rmSync(cachedDir, { recursive: true, force: true });
          fs.renameSync(tempDir, cachedDir);
          fs.writeFileSync(readyFile, `${oid}\n`);
        } else {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      } catch (error) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw error;
      }
    }
    fs.rmSync(snapshotDir, { recursive: true, force: true });
    copyTreeEntries(cachedDir, snapshotDir);
    return;
  }
  checkoutSnapshotDirect(repo, hidden, env, snapshotDir);
}

// Runs `work` with a git index of its own in `dir`, so that the index of the repository stays unchanged.
function withIndex(dir, work) {
  const indexFile = path.join(dir, '.git-index');
  try {
    return work({ GIT_INDEX_FILE: indexFile });
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

// Applies a patch to the index of `env`. `label` starts the message when the patch does not apply.
function applyPatch(repo, env, file, label) {
  if (!fs.existsSync(file)) fail(`${label}: ${file} is missing`);
  const applied = runGit(repo, ['apply', '--cached', file], { env });
  if (applied.status !== 0) fail(`${label}: ${escapeDisplay(applied.stderr.toString().trim())}`);
}

// Applies the fix patch `file` of a known defect to the index of `env` and returns 'applied'. When the patch does not
// apply, the index stays the same, and the result is 'present' when the patch applies in reverse (the index already
// holds its change), else 'conflict'. A missing patch file or a patch that git cannot read stops the command; `label`
// starts the message.
function applyFixPatch(repo, env, file, label) {
  if (!fs.existsSync(file)) fail(`${label}: ${file} is missing`);
  const applied = runGit(repo, ['apply', '--cached', file], { env });
  if (applied.status === 0) return 'applied';
  if (runGit(repo, ['apply', '--cached', '--check', '--reverse', file], { env }).status === 0) return 'present';
  // With --numstat, git reads the patch and applies nothing.
  if (runGit(repo, ['apply', '--numstat', file]).status !== 0) fail(`${label}: ${escapeDisplay(applied.stderr.toString().trim())}`);
  return 'conflict';
}

function writeTree(repo, env) {
  return git(repo, ['write-tree'], { env }).toString().trim();
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fail(`cannot read ${file}: ${error.message}`);
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Splits a comma-separated option value. With `allowed`, each entry must be one of its values.
function parseList(value, option, allowed) {
  const items = value.split(',').map((item) => item.trim());
  if (items.includes('')) fail(`${option} has an empty entry: ${escapeDisplay(value)}`);
  const other = allowed && items.find((item) => !allowed.includes(item));
  if (other) fail(`${option} does not take ${refusalField(other)}; use ${allowed.join(', ')}`);
  if (new Set(items).size !== items.length) fail(`${option} lists an entry twice: ${escapeDisplay(value)}`);
  return items;
}

// The arms of --arms. A plan kind also takes the arm `V<name>` of each variant of `lists.variants`, and a code kind
// the arms `S1<name>` and `S3<name>` of each self-review root of `lists.selfReviewRoots` (see armSpec). The bundled
// arms (R1, V1) need the list of configurations of `agents --bundled` (`lists.bundled`), and that list takes only the
// bundled arms, because its project holds only the bundled agents. Its bundled agents must be those of
// BUNDLED_OMP_VERSION: score.mjs refuses a run of another omp release (see bundledOmp), so its prompts would be wasted.
function parseArms(value, kind, lists) {
  if (!value) fail('case needs --arms, for example --arms B0,C3');
  const arms = parseList(value, '--arms');
  const bundledList = Boolean(lists.bundled);
  const ownArms = Object.keys(ARMS[kind]).filter((arm) => (ARMS[kind][arm].side === BUNDLED) === bundledList);
  for (const arm of arms) {
    const spec = armSpec(kind, arm, lists);
    if (!spec) {
      const variantArms = isPlanKind(kind) ? lists.variants.map((variant) => `V${variant.name}`) : [];
      const rootArms = kind === 'code' ? lists.selfReviewRoots.flatMap(({ name }) => [`S1${name}`, `S3${name}`]) : [];
      const known = [...ownArms, ...variantArms, ...rootArms];
      fail(`arm ${arm} does not apply to ${kind} cases; use ${known.join(', ')}`);
    }
    if (spec.side === BUNDLED && !lists.bundled) {
      fail(
        `arm ${arm} runs a bundled agent, and ${lists.file} holds no bundled configurations; run prepare.mjs agents --bundled with a --project of its own, and give case that --project`,
      );
    }
    if (spec.side === BUNDLED && lists.bundled.ompVersion !== BUNDLED_OMP_VERSION) {
      if (typeof lists.bundled.ompVersion !== 'string') {
        fail(
          `${refusalField(lists.file)} has a missing or non-string ompVersion for its bundled agents; run prepare.mjs agents --bundled in that project again`,
        );
      }
      fail(
        `arm ${arm} runs a bundled agent of omp ${refusalField(lists.bundled.ompVersion)} (${refusalField(lists.file)}), but this checkout vendors the bundled agents of omp ${BUNDLED_OMP_VERSION}; run prepare.mjs agents --bundled in that project again`,
      );
    }
    if (spec.side !== BUNDLED && lists.bundled) {
      fail(
        `${lists.file} holds the configurations of agents --bundled, whose project has only the bundled agents; use the arms ${ownArms.join(', ')}, or the --project of another agents run for ${arm}`,
      );
    }
  }
  return arms;
}

function parseRuns(value) {
  const runs = Number(value);
  if (!Number.isInteger(runs) || runs < 1) fail('case needs --runs <k> with k a positive integer');
  return runs;
}

// Writes the prompts, an empty blocks folder, and the meta.json of each run folder or round folder.
function writeRuns(runs) {
  for (const { dir, meta, prompts } of runs) {
    fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'blocks'), { recursive: true });
    writeJson(path.join(dir, 'meta.json'), meta);
    for (const { reviewer, text } of prompts) fs.writeFileSync(path.join(dir, 'prompts', `${reviewer}.txt`), text);
  }
}

// The key folder of a case. A case that keeps the files of its `external` fields there cannot run without it.
function keyFolder(caseData, keys) {
  const external = caseData.external ?? [];
  if (external.length && !keys) {
    fail(`case ${caseData.id} keeps ${external.join(', ')} in the key folder; give that folder with --keys <dir>`);
  }
  return keys ? path.resolve(keys) : undefined;
}

// The file of each file field of a case: in the key folder for the `external` fields, else in the case folder.
function caseSources(caseData, caseFolder, keys) {
  const sources = {};
  for (const field of FILE_FIELDS.filter((name) => caseData[name])) {
    const dir = caseData.external?.includes(field) ? keys : caseFolder;
    const file = path.join(dir, caseData[field]);
    if (!fs.existsSync(file)) fail(`case ${caseData.id} names ${caseData[field]}, which is missing from ${dir}`);
    sources[field] = file;
  }
  return sources;
}

// The case fields that name a commit.
const COMMIT_FIELDS = ['base', 'head', 'delta_base', 'repo_ref'];
// The refs of the benchmark. `case` saves the head of the pull request `<n>` of a case (`pull`) at `${PULL_REF}<n>`,
// and `case` and `pin` pin a commit at `${KEPT_REF}<sha>`. git fetch --prune removes no ref outside the fetch refspecs,
// git gc keeps every object that a ref reaches, and the script never moves a saved ref, so every commit that the refs
// reach stays in the repository.
const BENCH_REFS = 'refs/review-bench/';
const PULL_REF = `${BENCH_REFS}pull/`;
const KEPT_REF = `${BENCH_REFS}kept/`;
// The refs that one `case` run or one `pin` run fetches into. The process id of a `case` run, and the process id and
// the random suffix of a `pin` run, keep a parallel run from changing what this run saves.
const INCOMING_REF = `${BENCH_REFS}incoming/`;
const MAIN_REF = 'refs/remotes/origin/main';
const FORK_NOTE = 'case and pin fetch from origin; when origin is a fork, set origin to the remote of DocksDocks/docks-kit';

// Quotes `text` for a POSIX shell: single quotes keep each character as it is, and `'\''` gives a single quote. Each
// argument of a recovery command that a stop prints goes through it, so a copied command keeps its arguments;
// refusalField is for the prose around the command.
function shellQuote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

// The command that fetches the head of the pull request of a case and pins the case commits (see preparePin). Both
// paths are quoted, so the command runs as printed.
function pinCommand(casePath) {
  return `bun ${shellQuote(SCRIPT_PATH)} pin --case ${shellQuote(casePath)}`;
}

// The commits of the case fields that name one. When a commit of a case with `pull` is missing, the head of that pull
// request holds it: `case` fetches the head once (see fetchPull) and resolves every commit again. A commit that is
// still missing stops the script before it writes a workspace file. A commit that the repository holds needs no fetch,
// whatever holds it: a local branch, a pin of `pin`, or only an object that a run left when it lost the create of the
// saved ref to a parallel run. `case` then pins each case commit that origin/main does not reach (see keepCommit), so
// git gc keeps every commit that the workspace uses.
function caseCommits(repo, caseData, casePath) {
  const fields = COMMIT_FIELDS.filter((field) => caseData[field]);
  const resolve = () => Object.fromEntries(fields.map((field) => [field, commitOf(repo, caseData[field])]));
  let commits = resolve();
  const firstMissing = () => fields.find((field) => !commits[field]);
  if (caseData.pull && firstMissing()) {
    fetchPull(repo, caseData, firstMissing(), casePath);
    commits = resolve();
  }
  const missing = firstMissing();
  if (missing) fail(missingCommitMessage(caseData, missing, casePath));
  for (const commit of new Set(Object.values(commits))) keepCommit(repo, caseData, commit);
  return commits;
}

// Pins `commit` at `${KEPT_REF}<commit>` when origin/main does not reach it, and gives that ref, or null when
// origin/main reaches the commit. The ref name is the commit itself, so an existing pin is the same pin, and
// `git update-ref` with an empty old value never moves a ref.
function keepCommit(repo, { id }, commit) {
  if (runGit(repo, ['merge-base', '--is-ancestor', commit, MAIN_REF]).status === 0) return null;
  const kept = `${KEPT_REF}${commit}`;
  const created = runGit(repo, ['update-ref', kept, commit, '']);
  if (created.status !== 0 && commitOf(repo, kept) !== commit) {
    fail(`case ${id}: git update-ref ${kept} ${commit} failed: ${escapeDisplay(created.stderr.toString().trim())}`);
  }
  return kept;
}

// Saves the head of the pull request `pull` of a case at refs/review-bench/pull/<pull>, unless that ref exists. The
// fetch goes to a ref of this run only, and `git update-ref` with an empty old value creates the saved ref only when
// it does not exist, so a saved ref never moves. When a parallel run saved the ref first, this run deletes its incoming
// ref; the fetched objects stay, and caseCommits pins the commits that the case uses. `field` is a case field whose
// commit is missing; the stop message of a failed fetch names it.
function fetchPull(repo, caseData, field, casePath) {
  const { id, pull } = caseData;
  const saved = `${PULL_REF}${pull}`;
  if (runGit(repo, ['show-ref', '--verify', '--quiet', saved]).status === 0) return;
  const incoming = `${INCOMING_REF}${pull}-${process.pid}`;
  const fetchArgs = ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/pull/${pull}/head:${incoming}`];
  const fetched = runGit(repo, fetchArgs);
  if (fetched.status !== 0) {
    fail(
      `${notACommit(caseData, field)}, and git ${fetchArgs.join(' ')} failed: ${escapeDisplay(fetched.stderr.toString().trim())}; to fetch the head of pull request ${pull} and pin the case commits, run ${pinCommand(casePath)} (${FORK_NOTE})`,
    );
  }
  let created;
  try {
    created = runGit(repo, ['update-ref', saved, git(repo, ['rev-parse', '--verify', incoming]).toString().trim(), '']);
  } finally {
    git(repo, ['update-ref', '-d', incoming]);
  }
  if (created.status !== 0 && !commitOf(repo, saved)) {
    fail(`case ${id}: git update-ref ${saved} failed: ${escapeDisplay(created.stderr.toString().trim())}`);
  }
}

// The start of the stop message of a case commit that the repository does not hold.
function notACommit(caseData, field) {
  return `case ${caseData.id}: ${field} ${caseData[field]} is not a commit in this repository`;
}

// The stop message of a case commit that the repository does not hold.
function missingCommitMessage(caseData, field, casePath) {
  const { pull } = caseData;
  const head = notACommit(caseData, field);
  if (!pull) {
    return `${head}; give the case a pull field that names the pull request whose head holds the commit, then run case again, which fetches that head, or run ${pinCommand(casePath)}, which fetches that head and pins the case commits (${FORK_NOTE})`;
  }
  return `${head}, and ${PULL_REF}${pull} does not hold it; check that pull names the pull request whose head holds the commit, then fetch that head and pin the case commits: ${pinCommand(casePath)} (${FORK_NOTE})`;
}

// `pin` fetches the head of the pull request `pull` of a case and pins each case commit that this head reaches and
// that origin/main does not reach at `${KEPT_REF}<sha>` (see keepCommit). It recovers a case whose saved ref
// `${PULL_REF}<n>` lacks a commit, and it never writes that ref. The fetch goes to a ref that only this run writes: the
// process id and 8 random hex characters make its name new. The run reads the commit of that ref once. When the head
// does not reach a case commit that origin/main does not reach, the run pins nothing and deletes the ref. Otherwise it
// deletes the ref only when every pin exists, so a failed pin leaves the fetched head on that ref.
export function preparePin(options, repo) {
  if (!options.case) fail('pin needs --case <path to case.json>');
  const caseData = validateCase(readJson(path.resolve(options.case)));
  const { id, pull } = caseData;
  if (!pull) {
    fail(`pin ${id}: the case has no pull field; give it the number of the pull request whose head holds the commits`);
  }
  const incoming = `${INCOMING_REF}${pull}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fetchArgs = ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `+refs/pull/${pull}/head:${incoming}`];
  const fetched = runGit(repo, fetchArgs);
  if (fetched.status !== 0) {
    // A failed fetch writes no ref; the delete makes sure that no temporary ref stays.
    runGit(repo, ['update-ref', '-d', incoming]);
    fail(`pin ${id}: git ${fetchArgs.join(' ')} failed: ${escapeDisplay(fetched.stderr.toString().trim())} (${FORK_NOTE})`);
  }
  const fetchedHead = git(repo, ['rev-parse', '--verify', `${incoming}^{commit}`])
    .toString()
    .trim();
  const reaches = (commit, ref) => runGit(repo, ['merge-base', '--is-ancestor', commit, ref]).status === 0;
  const reached = new Set();
  const unreached = [];
  for (const field of COMMIT_FIELDS.filter((name) => caseData[name])) {
    const commit = commitOf(repo, caseData[field]);
    if (commit && reaches(commit, fetchedHead)) reached.add(commit);
    else if (!commit || !reaches(commit, MAIN_REF)) unreached.push(`${field} ${caseData[field]}`);
  }
  if (unreached.length) {
    git(repo, ['update-ref', '-d', incoming, fetchedHead]);
    fail(
      `pin ${id}: the head ${fetchedHead} of pull request ${pull} does not reach ${unreached.join(', ')}, and origin/main does not reach it either; pin wrote no ref; check that pull names the pull request whose head holds the case commits`,
    );
  }
  const pins = [];
  try {
    for (const commit of reached) {
      const kept = keepCommit(repo, caseData, commit);
      if (kept) pins.push(kept);
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    fail(
      `${error.message}; the temporary ref ${incoming} keeps the fetched head ${fetchedHead}; delete it after a run of pin succeeds`,
    );
  }
  git(repo, ['update-ref', '-d', incoming, fetchedHead]);
  say(
    pins.length ? `pin ${id}: ${pins.join(', ')}` : `pin ${id}: origin/main reaches every case commit; no pin needed`,
  );
}

// Reads the reviewed tree of a case into the index of `env`: the head commit (for a plan kind, the repo_ref commit)
// with the patch of the case.
function readReviewed(repo, env, { caseData, commits, sources }) {
  git(repo, ['read-tree', commits.head ?? commits.repo_ref], { env });
  if (sources.patch) {
    applyPatch(repo, env, sources.patch, `patch ${caseData.patch} does not apply to ${caseData.head}`);
  }
}

// Writes the case files, the snapshot, and the diffs. The workspace gets the inputs under fixed names, so no file of
// the key folder lands there under its own name. A code case also gets its base-instructions folder from the case base
// commit. For a code case, the result is the reviewed tree, else null.
function buildCaseWorkspace({ repo, caseData, commits, hidden, casePath, sources, caseDir, paths }) {
  let planDiffText = null;
  if (caseData.kind === 'plan-delta') {
    const noIndexFlags = ['--no-color', '--no-ext-diff', '--no-textconv'];
    const result = runGit(repo, ['diff', '--no-index', ...noIndexFlags, sources.previous_body, sources.plan]);
    if (result.status === 0) fail(`case ${caseData.id}: previous_body and plan are identical`);
    if (result.status !== 1) fail(`git diff --no-index failed: ${escapeDisplay(result.stderr.toString().trim())}`);
    planDiffText = relabelDiff(result.stdout.toString(), 'plan.md');
  }
  fs.mkdirSync(caseDir, { recursive: true });
  fs.copyFileSync(casePath, paths.caseFile);
  fs.copyFileSync(sources.plan, paths.plan);
  if (sources.previous_review) fs.copyFileSync(sources.previous_review, paths.previousReview);
  if (sources.rejection) fs.copyFileSync(sources.rejection, paths.rejection);

  const treeCacheDir = path.join(path.dirname(caseDir), '.trees');
  const reviewed = withIndex(caseDir, (env) => {
    readReviewed(repo, env, { caseData, commits, sources });
    let tree = null;
    if (!isPlanKind(caseData.kind)) {
      tree = writeTree(repo, env);
      const full = treeDiff(repo, hidden, commits.base, tree);
      fs.writeFileSync(paths.fullDiff, full);
      writeFocusDiffs(repo, hidden, commits.base, tree, paths, full);
      writeBaseInstructions(repo, hidden, commits.base, tree, caseDir, commits.delta_base);
      if (caseData.kind === 'code-delta') {
        fs.writeFileSync(paths.deltaDiff, treeDiff(repo, hidden, commits.delta_base, tree));
      }
    }
    checkoutSnapshot(repo, hidden, env, paths.snapshot, { treeCacheDir, treeOid: tree });
    return tree;
  });

  if (planDiffText !== null) {
    fs.writeFileSync(paths.planDiff, planDiffText);
  }
  return reviewed;
}

function standaloneStagingDigest({ casePath, commits, hidden, sources }) {
  const hash = createHash('sha256');
  const feedFile = (label, file) => {
    if (!file) return;
    const bytes = fs.readFileSync(file);
    hash.update(`${label}\0${bytes.length}\0`);
    hash.update(bytes);
    hash.update('\0');
  };
  feedFile('caseFile', casePath);
  hash.update(`commits\0${JSON.stringify(commits)}\0hidden\0${hidden.join('\0')}\0`);
  for (const key of Object.keys(sources).sort()) {
    feedFile(`source:${key}`, sources[key]);
  }
  return hash.digest('hex');
}

function requiredCaseDiffPaths(caseData, paths) {
  if (!isPlanKind(caseData.kind)) {
    return [
      paths.fullDiff,
      ...Object.values(paths.focus ?? {}),
      ...(caseData.kind === 'code-delta' ? [paths.deltaDiff] : []),
    ];
  }
  return caseData.kind === 'plan-delta' ? [paths.planDiff] : [];
}

function isStandaloneCaseCurrent({ caseDir, caseData, paths, casePath, sources, digest }) {
  const marker = path.join(caseDir, '.staged-digest');
  if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8').trim() !== digest) return false;
  if (!fs.existsSync(paths.caseFile) || !fs.existsSync(paths.plan) || !fs.existsSync(paths.snapshot)) return false;
  for (const diffFile of requiredCaseDiffPaths(caseData, paths)) {
    if (!fs.existsSync(diffFile)) return false;
  }
  try {
    if (!fs.statSync(paths.snapshot).isDirectory() || fs.readdirSync(paths.snapshot).length === 0) return false;
    if (!isPlanKind(caseData.kind)) {
      if (!fs.existsSync(paths.baseInstructions) || !fs.statSync(paths.baseInstructions).isDirectory()) return false;
    }
    if (!fs.readFileSync(paths.caseFile).equals(fs.readFileSync(casePath))) return false;
    if (!fs.readFileSync(paths.plan).equals(fs.readFileSync(sources.plan))) return false;
    if (sources.previous_review) {
      if (!fs.existsSync(paths.previousReview) || !fs.readFileSync(paths.previousReview).equals(fs.readFileSync(sources.previous_review))) {
        return false;
      }
    }
    if (sources.rejection) {
      if (!fs.existsSync(paths.rejection) || !fs.readFileSync(paths.rejection).equals(fs.readFileSync(sources.rejection))) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

function writeDigestAtomically(caseDir, digest) {
  const marker = path.join(caseDir, '.staged-digest');
  const temp = path.join(caseDir, `.staged-digest.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(temp, `${digest}\n`);
  fs.renameSync(temp, marker);
}

function swapStagedCaseInputs(tempCaseDir, caseDir, digest) {
  if (!fs.existsSync(caseDir)) {
    writeDigestAtomically(tempCaseDir, digest);
    fs.renameSync(tempCaseDir, caseDir);
    return;
  }
  fs.writeFileSync(path.join(tempCaseDir, '.staged-digest'), `${digest}\n`);
  const stageOrder = (name) => {
    if (name === '.staged-digest') return 3;
    if (name === 'case.json') return 2;
    return 1;
  };
  const stagedNames = fs
    .readdirSync(tempCaseDir)
    .sort((left, right) => stageOrder(left) - stageOrder(right) || left.localeCompare(right));
  const stagedSet = new Set(stagedNames);
  const managedDirs = new Set(['snapshot', BASE_INSTRUCTIONS]);

  const toBackup = [];
  for (const entry of fs.readdirSync(caseDir, { withFileTypes: true })) {
    const isManagedOptionalFile =
      entry.isFile() &&
      (entry.name.endsWith('.diff') || entry.name === 'previous-review.md' || entry.name === 'rejection.md');
    const isManagedDir = entry.isDirectory() && managedDirs.has(entry.name);
    if (stagedSet.has(entry.name) || isManagedDir || isManagedOptionalFile || entry.name === '.staged-digest') {
      toBackup.push(entry.name);
    }
  }

  const backupDir = path.join(
    path.dirname(caseDir),
    `.backup-${path.basename(caseDir)}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(backupDir, { recursive: true });

  const backedUp = [];
  const installed = [];
  try {
    for (const name of toBackup) {
      fs.renameSync(path.join(caseDir, name), path.join(backupDir, name));
      backedUp.push(name);
    }
    for (const name of stagedNames) {
      fs.renameSync(path.join(tempCaseDir, name), path.join(caseDir, name));
      installed.push(name);
    }
  } catch (error) {
    for (let index = installed.length - 1; index >= 0; index -= 1) {
      const name = installed[index];
      const destPath = path.join(caseDir, name);
      if (fs.existsSync(destPath)) {
        try {
          fs.renameSync(destPath, path.join(tempCaseDir, name));
        } catch {
          fs.rmSync(destPath, { recursive: true, force: true });
        }
      }
    }
    for (let index = backedUp.length - 1; index >= 0; index -= 1) {
      const name = backedUp[index];
      const backupPath = path.join(backupDir, name);
      const origPath = path.join(caseDir, name);
      if (fs.existsSync(backupPath) && !fs.existsSync(origPath)) {
        fs.renameSync(backupPath, origPath);
      }
    }
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }

  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(tempCaseDir, { recursive: true, force: true });
}

export function prepareStandaloneCaseWorkspace({ repo, casePath, keys, ws }) {
  const resolvedCase = path.resolve(casePath);
  const caseData = validateCase(readJson(resolvedCase));
  if (path.basename(resolvedCase) !== `${caseData.id}.json`) {
    fail(`case file ${refusalField(resolvedCase)} must be named ${caseData.id}.json`);
  }
  const keyDir = keyFolder(caseData, keys);
  const resolvedWs = path.resolve(ws);
  const caseDir = path.join(resolvedWs, caseData.id);
  const paths = workspacePaths(caseDir, caseData);
  const sources = caseSources(caseData, path.dirname(resolvedCase), keyDir);
  const commits = caseCommits(repo, caseData, resolvedCase);
  const hidden = hiddenPathspec(repo, caseData);
  const digest = standaloneStagingDigest({ casePath: resolvedCase, commits, hidden, sources });
  if (!isStandaloneCaseCurrent({ caseDir, caseData, paths, casePath: resolvedCase, sources, digest })) {
    fs.mkdirSync(resolvedWs, { recursive: true });
    const tempCaseDir = path.join(resolvedWs, `.stage-${caseData.id}-${process.pid}-${randomBytes(4).toString('hex')}`);
    const tempPaths = workspacePaths(tempCaseDir, caseData);
    try {
      buildCaseWorkspace({
        repo,
        caseData,
        commits,
        hidden,
        casePath: resolvedCase,
        sources,
        caseDir: tempCaseDir,
        paths: tempPaths,
      });
      if (!fs.existsSync(tempPaths.snapshot) || fs.readdirSync(tempPaths.snapshot).length === 0) {
        fail(`staged snapshot for case ${caseData.id} is empty`);
      }
      for (const diffFile of requiredCaseDiffPaths(caseData, tempPaths)) {
        if (!fs.existsSync(diffFile)) {
          fail(`staged diff ${path.basename(diffFile)} for case ${caseData.id} is missing`);
        }
      }
      swapStagedCaseInputs(tempCaseDir, caseDir, digest);
    } catch (error) {
      fs.rmSync(tempCaseDir, { recursive: true, force: true });
      throw error;
    }
  }
  return { caseData, caseDir, paths, commits };
}

// The lines that a one-file diff removes, without the blank lines: the text that the diff changes.
function removedText(diffText) {
  return diffText
    .slice(diffText.indexOf('\n@@') + 1)
    .split('\n')
    .filter((line) => line.startsWith('-') && line.slice(1).trim() !== '')
    .map((line) => line.slice(1));
}

// The repository path of the plan contract among the repository paths `files` (see CONTRACT_FILE), or null. `where`
// names the tree in the message when the tree holds the contract in two places.
function contractPathIn(files, where) {
  const found = files.filter((file) => CONTRACT_FILE.test(file));
  if (found.length > 1) fail(`${where} holds more than one plan contract: ${found.sort().join(', ')}`);
  return found[0] ?? null;
}

// The repository path of the plan contract at the commit `commit` (see contractPathIn), under the reviewer root of
// either layout.
function contractPathAtCommit(repo, commit, where) {
  const pathspecs = CONTRACT_ROOTS.map((root) => `${root}/skills`);
  const listed = git(repo, ['ls-tree', '-r', '-z', '--name-only', commit, '--', ...pathspecs]);
  return contractPathIn(listed.toString().split('\0').filter(Boolean), where);
}

// The repository path of the plan contract in the folder `dir`, a snapshot or a working tree (see contractPathIn),
// under the reviewer root of either layout.
function contractPathInDir(dir) {
  const files = CONTRACT_ROOTS.flatMap((root) =>
    filesBelow(path.join(dir, ...root.split('/'), 'skills'), `${root}/skills/`),
  );
  return contractPathIn(files, dir);
}

// Writes `copy`, the plan contract of the snapshot with the contract change `diff` of a variant of `agents
// --contract-overlay`, and tells whether the change applied. The snapshot holds the contract in the layout of its ref
// (see CONTRACT_FILE). `git apply` patches the copy, so the snapshot stays the same. When the change does not apply
// because the contract of the snapshot holds no line that the change removes
// (blank lines aside), the copy keeps the contract of the snapshot, and the result is 'not applicable'. Every other
// failure of `git apply`, for example a removed line with other context lines, stops the command with the message of
// git and the run folder of the copy.
function writeContractCopy(snapshot, diff, copy) {
  const relative = contractPathInDir(snapshot);
  if (relative === null) {
    fail(`${snapshot} has no ${CONTRACT_PATH_FORM}, so the contract overlay has no contract to change`);
  }
  const contract = path.join(snapshot, relative);
  const dir = path.dirname(copy);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(contract, copy);
  // Outside a repository, git apply patches the files under its working folder. The ceiling stops git from taking a
  // repository above the run folder, for example when the workspace is in a checkout.
  const env = { GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  const patch = relabelDiff(diff, path.basename(copy));
  const applied = runGit(dir, ['apply', '-'], { env, input: patch });
  if (applied.status === 0) return 'applied';
  const lines = new Set(fs.readFileSync(contract, 'utf8').split('\n'));
  const removed = removedText(patch);
  if (removed.length && !removed.some((line) => lines.has(line))) return 'not applicable';
  return fail(`the contract change does not apply to ${contract} for the run ${dir}: ${escapeDisplay(applied.stderr.toString().trim())}`);
}

// `case --extend` adds arm folders to the case folder that the same case file gave, so the snapshot and the diffs of
// that folder hold for the new arms.
function checkExtend(casePath, caseDir, paths) {
  if (!fs.existsSync(paths.caseFile)) fail(`${caseDir} holds no case folder to extend; run case without --extend`);
  if (!fs.readFileSync(paths.caseFile).equals(fs.readFileSync(casePath))) {
    fail(`${refusalField(paths.caseFile)} differs from ${refusalField(casePath)}; build the changed case in another --out`);
  }
}

// With --loop, the arm gives the side of the reviewer agent and the round policy of the loop, so two arms of one side
// run different loops. A self-review arm runs one review before code-review round 1, and a bundled arm runs one review
// of a bundled agent, so neither has a policy, and neither takes --loop. `specOf` gives the arm of a name (see armSpec).
function checkLoopArms(arms, specOf) {
  const bundled = arms.filter((arm) => specOf(arm).side === BUNDLED);
  if (bundled.length) fail(`${bundled.join(', ')} run one review of a bundled agent; leave them out of --loop`);
  const selfReview = arms.filter((arm) => !specOf(arm).policy);
  if (selfReview.length) fail(`${selfReview.join(', ')} run one self-review before round 1; leave them out of --loop`);
}

// A case of a `cases/bundled/` folder (BUNDLED_CASES), by the folder of its case file.
const isBundledCase = (casePath) => path.dirname(casePath).endsWith(`${path.sep}${BUNDLED_CASES}`);

// The case checks of the bundled arms (see ../SKILL.md, Quick comparison). `arms` lists the bundled arms of the call,
// each `{ arm, role }`, and `bundledCase` tells whether the case file is in a `cases/bundled/` folder. A bundled arm
// runs only on such a case. Such a case is a `code` development case with a seed patch (`patch`) and exactly one known
// defect: the seeded defect, with `"source": "seeded"`, `security` true or false, and its fix patch (`fix`). The arm
// V1 (role `security`) needs a security seed (`security` true). checkSeedRule checks the patches against the commits.
function checkBundledCase(casePath, caseData, arms, bundledCase) {
  const { id } = caseData;
  if (!bundledCase) {
    const names = arms.map((item) => item.arm).join(', ');
    fail(`the bundled arms ${names} run only on the cases of a ${BUNDLED_CASES} folder, and ${refusalField(casePath)} is not in one`);
  }
  const label = `bundled case ${id}`;
  if (caseData.kind !== 'code' || caseData.split !== 'dev') fail(`${label} must be a code case of the dev split`);
  if (!caseData.patch) fail(`${label} needs patch, the seed patch of its seeded defect`);
  const seeds = caseData.known.filter((item) => item?.source === 'seeded');
  const [seed] = seeds;
  if (caseData.known.length !== 1 || seeds.length !== 1) {
    fail(`${label} must list exactly one known defect, the seeded defect with "source": "seeded"`);
  }
  if (typeof seed.security !== 'boolean') fail(`${label}: the seeded defect ${seed.id} needs security true or false`);
  if (!seed.fix) fail(`${label}: the seeded defect ${seed.id} needs fix, its fix patch`);
  const security = arms.filter((item) => item.role === 'security').map((item) => item.arm);
  if (security.length && seed.security !== true) {
    fail(
      `${security.join(', ')} needs a case with a security seed, and the seeded defect ${seed.id} of ${label} has security false; leave ${security.join(', ')} out of --arms`,
    );
  }
}

// The problems of the hunks of a patch text: each hunk must add at least one line. The line counts of the hunk header
// give the end of a hunk, so a changed line that starts like a header stays in its hunk. The file changes of the seed
// come from Git, not from this text (see treeChanges).
function seedPatchProblems(text) {
  const problems = [];
  const lines = text.split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    index += 1;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    let [removed, added] = [hunk[1] ?? 1, hunk[2] ?? 1].map(Number);
    let adds = 0;
    while (index < lines.length && (removed > 0 || added > 0)) {
      const body = lines[index];
      if (body.startsWith('+')) {
        adds += 1;
        added -= 1;
      } else if (body.startsWith('-')) {
        removed -= 1;
      } else if (!body.startsWith('\\')) {
        removed -= 1;
        added -= 1;
      }
      index += 1;
    }
    if (adds === 0) problems.push(`its hunk ${line} adds no line; each hunk of a seed adds at least one line`);
  }
  return problems;
}

// The file changes from the tree `from` to the tree `to`, as Git lists them with NUL-delimited paths and without
// rename detection, so a quoted path, a metadata-only change, and a binary change show as Git applied them: one
// `{ file, status, sameMode, added }` per changed file, where `status` is the raw status letter (`M`, `A`, `D`, or
// `T`), `sameMode` tells whether the file mode stays, and `added` is the count of added text lines (null for a binary
// file).
function treeChanges(repo, from, to) {
  const listing = (format) =>
    git(repo, ['diff-tree', '-r', '-z', '--no-renames', format, from, to]).toString().split('\0');
  const changes = new Map();
  const raw = listing('--raw');
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [fromMode, toMode, , , status] = raw[index].slice(1).split(' ');
    changes.set(raw[index + 1], { file: raw[index + 1], status, sameMode: fromMode === toMode, added: 0 });
  }
  for (const item of listing('--numstat').filter(Boolean)) {
    const [added, , ...file] = item.split('\t');
    const change = changes.get(file.join('\t'));
    if (change) change.added = added === '-' ? null : Number(added);
  }
  return [...changes.values()];
}

// The problems of the changes of a seed (see treeChanges): each changed file keeps its mode and gets at least one added
// text line, and the seed adds, deletes, or retypes no file.
function seedChangeProblems(changes) {
  if (changes.length === 0) return ['it changes no file'];
  const kinds = { A: 'adds', D: 'deletes', T: 'changes the type of' };
  return changes.flatMap(({ file, status, sameMode, added }) => {
    if (status !== 'M') return [`it ${kinds[status] ?? `changes (${status})`} ${file}; a seed only changes lines of a file`];
    if (!sameMode) return [`it changes the mode of ${file}; a seed only changes lines of a file`];
    if (added === null) return [`it changes ${file} as a binary file; each seeded file needs an added text line`];
    return added > 0 ? [] : [`it adds no text line to ${file}; each seeded file needs an added text line`];
  });
}

// The seed rule of a `cases/bundled/` case (see ../SKILL.md, Quick comparison): each hunk of the seed adds at least one
// line (see seedPatchProblems); in an index of its own in `dir`, the seed patch applies to the head tree, and the
// changes from the head tree to the seeded tree, as Git lists them (see treeChanges), only change the lines of files,
// each with at least one added text line (see seedChangeProblems); these files are files that the pull request adds,
// so the base commit holds none of them and the head commit holds each; each of them is in the diffs of the case, so
// the pathspec `hidden` of the snapshot and the diffs (see hiddenPathspec) does not leave it out; and the fix patch of
// the seeded defect is the exact reverse of the seed patch: the seeded tree with the fix patch is the head tree again.
// checkBundledCase checked the fields before.
function checkSeedRule({ repo, caseData, commits, hidden, sources, casePath, dir }) {
  const label = `bundled case ${caseData.id}`;
  const [seed] = caseData.known;
  const breaks = (problems) =>
    fail(`${label}: the seed patch ${caseData.patch} breaks the seed rule: ${problems.join('; ')}`);
  const hunkProblems = seedPatchProblems(fs.readFileSync(sources.patch, 'utf8'));
  if (hunkProblems.length) breaks(hunkProblems);
  const fixFile = path.join(path.dirname(casePath), seed.fix);
  const notReverse = `${label}: the fix patch ${seed.fix} is not the exact reverse of the seed patch ${caseData.patch}`;
  withIndex(dir, (env) => {
    git(repo, ['read-tree', commits.head], { env });
    const head = writeTree(repo, env);
    applyPatch(repo, env, sources.patch, `${label}: the seed patch ${caseData.patch} does not apply to the head`);
    const changes = treeChanges(repo, head, writeTree(repo, env));
    const changeProblems = seedChangeProblems(changes);
    if (changeProblems.length) breaks(changeProblems);
    const files = changes.map((change) => change.file);
    const holds = (commit, file) => runGit(repo, ['cat-file', '-e', `${commit}:${file}`]).status === 0;
    for (const file of files) {
      if (holds(commits.base, file)) {
        fail(
          `${label}: the seed patch ${caseData.patch} edits ${file}, which the base ${caseData.base} holds; seed only a file that the pull request adds`,
        );
      }
      if (!holds(commits.head, file)) {
        fail(
          `${label}: the seed patch ${caseData.patch} edits ${file}, which the head ${caseData.head} does not hold; seed only a file that the pull request adds`,
        );
      }
    }
    // Each seeded file is absent from the base and present in the head, so the diff from the base to the head names
    // it unless the hidden pathspec leaves it out.
    const shown = new Set(changedPaths(repo, hidden, commits.base, commits.head));
    for (const file of files.filter((item) => !shown.has(item))) {
      fail(
        `${label}: the seed patch ${caseData.patch} edits ${file}, which the snapshot and the diffs of the case leave out; a seed in the benchmark skill folder needs "show_benchmark": true, and its cases/ folder stays hidden`,
      );
    }
    applyPatch(repo, env, fixFile, `${notReverse}: it does not apply after the seed patch`);
    if (writeTree(repo, env) !== head) fail(`${notReverse}: the seed patch and then the fix patch do not give the head`);
  });
}

// The scope of the V1 arm (see buildBundledPrompt): the files that the full diff from the base `base` to the reviewed
// tree `tree` changes, from the NUL-delimited listing of Git with the pathspec `hidden` of the diffs (see
// changedPaths), that the snapshot `snapshot` holds, relative to the snapshot root. A file that the change deletes is
// not in the snapshot.
function bundledScope(repo, hidden, base, tree, snapshot) {
  return changedPaths(repo, hidden, base, tree).filter((file) => fs.existsSync(path.join(snapshot, ...file.split('/'))));
}

// The runs of the first look of `case --sequential` (see ../SKILL.md, Procedure): one run per case.
const FIRST_LOOK_RUNS = 1;

// The look that `case --sequential` adds to the arm folders `armDirs` of an existing case folder: one more than the
// runs that each of them holds. Each arm folder must exist and hold the runs run-1 to run-<k> of k looks, the same k
// for each, and k must be below MAX_LOOKS.
function nextLook(caseDir, armDirs) {
  const missing = armDirs.find((dir) => !fs.existsSync(dir));
  if (missing) {
    fail(
      `${missing} does not exist; the first look of case --sequential prepares every declared arm folder, so restore the folder or declare a new decision in another workspace`,
    );
  }
  const looks = armDirs.map((dir) => {
    const runs = fs.readdirSync(dir).filter((name) => RUN_FOLDER.test(name));
    const complete = runs.every((_, index) => runs.includes(`run-${index + 1}`));
    if (!complete) fail(`${dir} holds the runs ${runs.join(', ')}, which are not run-1 to run-${runs.length}`);
    return runs.length;
  });
  if (new Set(looks).size > 1)
    fail(`the arm folders of ${caseDir} hold different numbers of runs: ${looks.join(', ')}`);
  if (looks[0] >= MAX_LOOKS) fail(`${caseDir} holds ${MAX_LOOKS} looks, the most that a sequential decision takes`);
  return looks[0] + 1;
}

// The runs of the looks of `sequential-plan --looks`: look k has the run k, so the list is 1 to the last look, at most
// MAX_LOOKS looks.
function parseLooks(value) {
  const runs = parseList(value, '--looks').map(Number);
  const expected = Array.from({ length: runs.length }, (_, index) => index + 1);
  if (runs.join(',') !== expected.join(',') || runs.length > MAX_LOOKS) {
    fail(
      `sequential-plan --looks takes the runs 1 to k of the looks 1 to k, k at most ${MAX_LOOKS}, not ${escapeDisplay(String(value))}`,
    );
  }
  return runs;
}

// One arm of `sequential-plan`: `<arm>@<configuration>`, with one configuration for the arm. The same arm can come
// twice with two configurations, for example C3@high and C3@medium for an effort choice.
function parseEntry(text, option) {
  const match = /^([^@\s]+)@([^@\s]+)$/.exec(text);
  if (!match) fail(`${option} takes <arm>@<configuration>, for example C3@high, not ${refusalField(text)}`);
  const [, arm, config] = match;
  return { arm, config, folder: armFolder(arm, config) };
}

// The `sequential-plan` command: it declares the whole grid of a sequential decision once, before any case. It takes
// every case file of the decision (`cases`), the reference arm and the candidate arms, each with its configuration
// (`reference`, `candidates`: `<arm>@<configuration>`; an A/A control copy of the reference is a candidate too), and
// the runs of the looks (`looks`, for example 1,2,3,4). Each configuration must be in the list that `agents` wrote.
// It writes `<out>/run-plan.json` (see score.mjs readRunPlan): the reference, the candidates, the looks, and one key
// for every case, declared arm, and run of every look, with the configuration of the arm. It refuses a file that
// exists. `case --sequential` then prepares the declared arms of a case, and `score.mjs report --sequential` compares
// the reference with each candidate and holds a look until every key of it and the earlier looks has a valid run.
export function sequentialPlan(options, repo) {
  for (const name of ['cases', 'reference', 'candidates', 'looks', 'out']) {
    if (!options[name]) fail(`sequential-plan needs --${name}`);
  }
  const file = path.join(path.resolve(options.out), RUN_PLAN);
  if (fs.existsSync(file)) {
    fail(`${file} exists; a sequential decision declares its plan once, so choose another --out`);
  }
  checkPreparationWorkspace(path.dirname(file));
  const reference = parseEntry(options.reference, '--reference');
  const candidates = parseList(options.candidates, '--candidates').map((text) => parseEntry(text, '--candidates'));
  const entries = [reference, ...candidates];
  const folders = entries.map((entry) => entry.folder);
  if (new Set(folders).size !== folders.length) {
    fail(
      `sequential-plan declares the arm folder ${folders.find((folder, index) => folders.indexOf(folder) !== index)} twice`,
    );
  }
  const configNames = [...new Set(entries.map((entry) => entry.config))];
  const lists = selectConfigs({ ...options, configs: configNames.join(',') }, repo);
  const runs = parseLooks(options.looks);
  const cases = parseList(options.cases, '--cases').map((caseFile) => {
    const casePath = path.resolve(caseFile);
    const caseData = validateCase(readJson(casePath));
    if (path.basename(casePath) !== `${caseData.id}.json`) {
      fail(`case file ${refusalField(casePath)} must be named ${caseData.id}.json`);
    }
    parseArms([...new Set(entries.map((entry) => entry.arm))].join(','), caseData.kind, lists);
    return caseData;
  });
  const ids = cases.map((caseData) => caseData.id);
  if (new Set(ids).size !== ids.length) fail(`sequential-plan --cases names a case twice: ${ids.join(', ')}`);
  const keys = cases.flatMap((caseData) =>
    entries.flatMap((entry) =>
      runs.map((run) => ({ case: caseData.id, split: caseData.split ?? null, ...entry, run, look: run })),
    ),
  );
  writeJson(file, { reference, candidates, looks: runs, keys });
  say(`wrote ${file}: ${cases.length} cases x ${folders.join(', ')} x ${runs.length} looks, ${keys.length} keys`);
}

// Read all declared runs from `<ws>/run-plan.json`. Each look adds one run per arm folder.
// `--arms` and `--configs` can repeat the declaration but cannot change it. Refuse a missing plan or case.
function declaredEntries(ws, caseData, options, lists) {
  const file = path.join(ws, RUN_PLAN);
  const plan = fromScore(() => readRunPlan(ws));
  if (plan === null) fail(`case --sequential needs ${file}; run prepare.mjs sequential-plan first`);
  const keys = plan.keys.filter((key) => key.case === caseData.id);
  if (keys.length === 0)
    fail(`${file} does not declare ${caseData.id}; case --sequential prepares only declared cases`);
  const folders = [...new Set(keys.map((key) => key.folder))];
  const entries = folders.map((folder) => {
    const key = keys.find((entry) => entry.folder === folder);
    const config = lists.configs.find((entry) => entry.name === key.config);
    if (!config) fail(`${file} declares the configuration ${key.config}, which ${lists.file} does not hold`);
    return { arm: key.arm, config };
  });
  const declaredArms = [...new Set(entries.map((entry) => entry.arm))];
  const declaredConfigs = [...new Set(entries.map((entry) => entry.config.name))];
  /** @type {(value: string, declared: string[]) => boolean} */
  const same = (value, declared) =>
    [...new Set(value.split(',').map((item) => item.trim()))].sort().join(',') === [...declared].sort().join(',');
  if (options.arms && !same(options.arms, declaredArms)) {
    fail(
      `${file} declares the arms ${declaredArms.join(', ')} for ${caseData.id}; case --sequential prepares all of them, so leave out --arms ${options.arms}`,
    );
  }
  if (options.configs && !same(options.configs, declaredConfigs)) {
    fail(
      `${file} declares the configurations ${declaredConfigs.join(', ')} for ${caseData.id}; case --sequential prepares all of them, so leave out --configs ${options.configs}`,
    );
  }
  parseArms(declaredArms.join(','), caseData.kind, lists);
  return { entries, runs: [...new Set(keys.map((key) => key.run))] };
}

// The `case` command. `repo` is the git repository of the case commits. With `loop`, each run starts a review loop
// in `run-<k>/round-1/`, whose mode the round policy of the arm picks, and the meta.json of the run records that
// policy. `prepareLoop` builds the later rounds with the policy that this meta.json records. With `extend`, the case
// folder exists: `case` adds the folders of the arms and keeps the snapshot, the diffs, and every other arm folder; it
// writes the base-instructions folder of a code case only when the case folder has none. With `sequential`, `case`
// takes its arms and configurations from run-plan.json (see declaredEntries): it builds the first look of every
// declared arm folder of the case (one run each), or, when the case folder exists, adds the next look: one run to each
// of these folders (see nextLook), up to the last declared look. Each run of an arm with a contract overlay gets its copy of
// the plan contract (see writeContractCopy), and its meta.json records whether the contract change applied
// (`contractOverlay`). The judge gets the same copy as `<ws>/contracts/<run label>.md` (JUDGE_CONTRACTS), so that it
// judges the findings of the run under the contract that the reviewer read. When the list of configurations has a
// manager setting, the meta.json of each run (of round 1 of a loop) records it as `managerConfig`, which marks the run
// for the manager stage. Before it writes, `case` stops unless the installed omp, in the dispatch project, and the
// omp that `agents` recorded in the list of configurations are both the `verified` release (see requireVerifiedOmp).
export function prepareCase(options, repo) {
  if (!options.case) fail('case needs --case <path to case.json>');
  if (!options.out) fail('case needs --out <workspace dir>');
  if (options.sequential && options.runs !== undefined) {
    fail('case --sequential adds one run per case for each look; leave out --runs');
  }
  if (options.sequential && options.extend) {
    fail('case --sequential adds a look to an existing case folder by itself; leave out --extend');
  }
  const casePath = path.resolve(options.case);
  const caseData = validateCase(readJson(casePath));
  if (path.basename(casePath) !== `${caseData.id}.json`)
    fail(`case file ${refusalField(casePath)} must be named ${caseData.id}.json`);
  const keys = keyFolder(caseData, options.keys);
  if (options.loop && caseData.kind !== 'code') {
    fail(`--loop takes code cases; ${caseData.id} is a ${caseData.kind} case`);
  }
  // The list of configurations names the variants and the self-review roots, which give the variant arms of the plan
  // kinds and the self-review root arms of the code kind.
  // A sequential call takes every configuration of the list and keeps the ones that run-plan.json declares.
  const lists = selectConfigs(options.sequential ? { ...options, configs: undefined } : options, repo);
  const { fixer, manager, variants, selfReviewRoots, candidateContractDiff, file: configsFile } = lists;
  requireVerifiedOmp(ompVersionCheck({ cwd: lists.project }), lists);
  const specOf = (arm) => armSpec(caseData.kind, arm, { variants, candidateContractDiff, selfReviewRoots });
  const declared = options.sequential ? declaredEntries(path.resolve(options.out), caseData, options, lists) : null;
  // Each entry is one arm folder: an arm at a configuration.
  const entries =
    declared?.entries ??
    lists.configs.flatMap((config) => parseArms(options.arms, caseData.kind, lists).map((arm) => ({ arm, config })));
  const arms = [...new Set(entries.map((entry) => entry.arm))];
  const configs = [...new Set(entries.map((entry) => entry.config))];
  if (options.loop) checkLoopArms(arms, specOf);
  const bundledCase = isBundledCase(casePath);
  const bundledArms = arms.filter((arm) => specOf(arm).side === BUNDLED);
  const bundledSpecs = bundledArms.map((arm) => ({ arm, role: specOf(arm).role }));
  // Only the security role (V1) gets the changed files as its scope (see buildBundledPrompt).
  const scoped = bundledSpecs.some((item) => item.role === 'security');
  if (bundledCase || bundledArms.length) checkBundledCase(casePath, caseData, bundledSpecs, bundledCase);
  // A candidate contract overlay reaches only the prompts that case writes; the later rounds of a loop would review
  // without the contract copy, so a loop of a candidate arm cannot measure the change.
  const overlaid = candidateContractDiff ? arms.filter((arm) => specOf(arm).contractDiff) : [];
  if (options.loop && overlaid.length) {
    fail(
      `case --loop does not take a candidate contract overlay (${overlaid.join(', ')}): the later rounds of a loop would review without the contract copy; build single-round runs, or run agents without --candidate-contract-overlay`,
    );
  }
  const runs = options.sequential ? FIRST_LOOK_RUNS : parseRuns(options.runs);
  // A loop records the fixer setting, so that `score.mjs report` can check the transcript of each fixer against it.
  if (options.loop && !fixer) fail(`${configsFile} has no fixer setting; run prepare.mjs agents again`);
  checkPreparationWorkspace(path.resolve(options.out));
  const caseDir = path.join(path.resolve(options.out), caseData.id);
  const paths = workspacePaths(caseDir, caseData);
  const addLook = options.sequential && fs.existsSync(caseDir);
  const extending = options.extend || addLook;
  if (extending) {
    checkExtend(casePath, caseDir, paths);
  } else if (fs.existsSync(caseDir)) {
    fail(`${caseDir} exists; remove it, choose another --out, or add arms with --extend`);
  }
  const armDirs = entries.map(({ arm, config }) => path.join(caseDir, armFolder(arm, config.name)));
  let firstRun = 1;
  if (addLook) {
    firstRun = nextLook(caseDir, armDirs);
  } else {
    const existing = armDirs.find((dir) => fs.existsSync(dir));
    if (existing) fail(`${existing} exists; leave its arm out of --arms`);
  }
  const lastRun = firstRun + runs - 1;
  if (declared && !declared.runs.includes(firstRun)) {
    fail(
      `${path.resolve(options.out, RUN_PLAN)} declares no look ${firstRun} of ${caseData.id}; the decision has ${declared.runs.length} looks`,
    );
  }
  const sources = caseSources(caseData, path.dirname(casePath), keys);
  const commits = caseCommits(repo, caseData, casePath);
  const hidden = hiddenPathspec(repo, caseData);

  const runFolders = [];
  const runMetas = [];
  const loopModes = new Map();
  const overlays = new Map();
  const judgeContracts = path.join(path.dirname(caseDir), JUDGE_CONTRACTS);
  const treeCacheDir = path.join(path.dirname(caseDir), '.trees');
  const hadTreeCache = fs.existsSync(treeCacheDir);
  const judgeCopies = [];
  const managerConfig = manager ? { managerConfig: manager } : {};
  // With --extend or a new look, a code case folder of an earlier version has no base-instructions folder; this call
  // then writes it and removes it again when it stops.
  const addBase = extending && !isPlanKind(caseData.kind) && !fs.existsSync(paths.baseInstructions);
  try {
    let tree = null;
    // The seed rule needs an index of its own, so it runs in the case folder, which a failed call removes.
    if (bundledCase) {
      fs.mkdirSync(caseDir, { recursive: true });
      checkSeedRule({ repo, caseData, commits, hidden, sources, casePath, dir: caseDir });
    }
    if (!extending) {
      tree = buildCaseWorkspace({ repo, caseData, commits, hidden, casePath, sources, caseDir, paths });
    } else if (options.loop || addBase || scoped) {
      tree = withIndex(caseDir, (env) => {
        readReviewed(repo, env, { caseData, commits, sources });
        return writeTree(repo, env);
      });
    }
    if (addBase) writeBaseInstructions(repo, hidden, commits.base, tree, caseDir, commits.delta_base);
    const fullLines = options.loop ? diffSize(repo, hidden, commits.base, tree) : null;
    // The scope of the V1 arm: the changed files of the full diff that the snapshot holds (see bundledScope).
    const inputPaths = scoped ? { ...paths, scope: bundledScope(repo, hidden, commits.base, tree, paths.snapshot) } : paths;
    for (const config of configs) {
      for (const arm of arms) {
        // A sequential declaration need not hold every pair of its arms and configurations.
        if (!entries.some((entry) => entry.arm === arm && entry.config === config)) continue;
        const spec = specOf(arm);
        const { policy, mode: armMode, reviewers: armReviewers, contractDiff } = spec;
        const mode = options.loop ? roundMode({ policy, round: 1, fullLines }) : armMode;
        const reviewers = options.loop ? MODE_REVIEWERS[mode] : armReviewers;
        if (options.loop) loopModes.set(arm, mode);
        const promptsFor = (promptPaths) =>
          reviewers.map((reviewer) => ({
            reviewer,
            text: buildPromptFile({ caseData, arm, spec, config: config.name, reviewer, paths: promptPaths, mode }),
          }));
        // The prompt of a run with a contract overlay names the copy of the plan contract in its own run folder.
        const prompts = contractDiff ? null : promptsFor(inputPaths);
        for (let run = firstRun; run <= lastRun; run += 1) {
          const folder = armFolder(arm, config.name);
          const runDir = path.join(caseDir, folder, `run-${run}`);
          if (options.loop) {
            runMetas.push({ file: path.join(runDir, 'meta.json'), meta: { policy } });
            const meta = { config, fixerConfig: fixer, ...managerConfig, mode, fullLines };
            runFolders.push({ dir: path.join(runDir, 'round-1'), meta, prompts });
          } else if (contractDiff) {
            const contract = path.join(runDir, CONTRACT_COPY);
            const contractOverlay = writeContractCopy(paths.snapshot, contractDiff, contract);
            overlays.set(arm, contractOverlay);
            const judgeCopy = path.join(judgeContracts, `${runLabel(caseData.id, folder, `run-${run}`)}.md`);
            fs.mkdirSync(judgeContracts, { recursive: true });
            fs.copyFileSync(contract, judgeCopy);
            judgeCopies.push(judgeCopy);
            const runPrompts = promptsFor({ ...paths, contract });
            runFolders.push({ dir: runDir, meta: { config, ...managerConfig, contractOverlay }, prompts: runPrompts });
          } else {
            const bundledMeta = spec.side === BUNDLED ? { bundledOmp: lists.bundled.ompVersion } : {};
            runFolders.push({ dir: runDir, meta: { config, ...managerConfig, ...bundledMeta }, prompts });
          }
        }
      }
    }
    writeRuns(runFolders);
    for (const { file, meta } of runMetas) writeJson(file, meta);
  } catch (error) {
    // A failed call removes what it wrote: the case folder, with --extend only the new arm folders and the
    // base-instructions folder that it added, and for a new look only the run folders of that look; and the judge
    // copies of the plan contract.
    const lookDirs = armDirs.flatMap((dir) =>
      Array.from({ length: runs }, (_, index) => path.join(dir, `run-${firstRun + index}`)),
    );
    const added = [...(addLook ? lookDirs : armDirs), ...(addBase ? [paths.baseInstructions] : [])];
    for (const dir of [...(extending ? added : [caseDir]), ...judgeCopies]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (!hadTreeCache) fs.rmSync(treeCacheDir, { recursive: true, force: true });
    removeIfEmpty(judgeContracts);
    throw error;
  }
  const prompts = runFolders.reduce((sum, run) => sum + run.prompts.length, 0);
  const runsNote = addLook ? `run ${firstRun} (look ${firstRun} of at most ${MAX_LOOKS})` : `${runs} runs`;
  const counts = declared
    ? `${armDirs.map((dir) => path.basename(dir)).join(', ')} x ${runsNote}`
    : `${arms.join(', ')} x ${configs.length} configurations x ${runsNote}`;
  const notes = (label, armValues) =>
    armValues.size ? `; ${label}: ${[...armValues].map(([arm, value]) => `${arm} ${value}`).join(', ')}` : '';
  const verb = extending ? 'extended' : 'prepared';
  const summary = `${counts}${notes('round 1 modes', loopModes)}${notes('contract overlay', overlays)}`;
  say(`${verb} ${caseDir}: ${prompts} prompts for ${summary}`);
  say(DISPATCH_NOTE);
}

// score.mjs throws plain errors. The commands of this script report them as usage errors, without a stack trace.
function fromScore(read) {
  try {
    return read();
  } catch (error) {
    return fail(error.lines ?? error.message);
  }
}

// The number of the last round folder of a run. The round folders start at round-1 and have no gap.
function lastRound(runDir, label) {
  if (!fs.statSync(runDir, { throwIfNoEntry: false })?.isDirectory()) fail(`${refusalField(runDir)} is not a folder`);
  const rounds = fs
    .readdirSync(runDir)
    .map((name) => ROUND_FOLDER.exec(name)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
  if (rounds.length === 0) fail(`${label} has no round folder; prepare its case with case --loop`);
  if (rounds.some((round, index) => round !== index + 1))
    fail(`the round folders of ${label} must start at round-1 and have no gap`);
  return rounds.length;
}

// Commits `tree` with one parent and the fixed loop identity. No branch or tag points to the commit.
function commitTree(repo, tree, parent, message) {
  const args = ['commit-tree', '--no-gpg-sign', '-p', parent, '-m', message, tree];
  return git(repo, args, { env: LOOP_IDENTITY }).toString().trim();
}

// A finding as the reviewer wrote it: `- [<severity>] <category> - <locator> - <text>` for a code finding and for a
// rated plan finding, whose category is its kind, and `- <kind> - <locator> - <text>` for an unrated plan finding of a
// legacy record, which has no severity.
function findingLine({ severity, category, locator, text }) {
  const fields = [category, locator, text].filter(Boolean).join(' - ');
  return severity ? `- [${severity}] ${fields}` : `- ${fields}`;
}

// The comment of a round, as the manager posts it: the blocks in reviewer order, each without trailing whitespace,
// joined by one empty line.
function roundComment(roundDir, blocks) {
  const texts = blocks
    .map((block) => path.join(roundDir, 'blocks', `${block.reviewer}.md`))
    .filter((file) => fs.existsSync(file))
    .map((file) => unwrapBlock(fs.readFileSync(file, 'utf8')).trimEnd());
  return `${texts.join('\n\n')}\n`;
}

// The rejection comment of plan-contract.md: the first line names the round, and each rejected finding gets the
// judge's reason as its evidence.
function rejectionComment(round, rejections, findingsById) {
  const entries = rejections.flatMap(({ finding, reason }) => [
    findingLine(findingsById.get(finding)),
    `  Evidence: ${reason}`,
  ]);
  return [`Rejected review findings, round ${round}`, '', ...entries, ''].join('\n');
}

// The prompt of the fixer of a round, which lists each finding for the fixer with its id. Like a reviewer prompt,
// line 1 names the agent.
function fixerPrompt({ snapshot, planExport, findings, patch }) {
  return [
    `agent: ${FIXER_AGENT}`,
    '',
    'Repair the review findings of one round.',
    '',
    `Repository snapshot root: ${snapshot}`,
    `Plan export: ${planExport}`,
    `Patch file: ${patch}`,
    ...findings.map((finding) => `Finding ${finding.id}: ${findingLine(finding)}`),
    '',
    'Rules:',
    '- The snapshot root holds the repository files after the other repairs of this round, without Git history. Each finding was a real defect in the reviewed files, but one of these repairs can have repaired it already.',
    '- Repair each listed finding that the snapshot still shows. A finding that the snapshot no longer shows needs no change. Do not repair other defects, refactor, or reformat.',
    '- Do not change, add, or delete files under the snapshot root. Make your changes in copies in a scratch folder outside the snapshot root.',
    '- Write all repairs to the patch file as one unified diff that `git apply` applies at the snapshot root: each file path is relative to the snapshot root and has the prefix `a/` or `b/`. For example, put the original files under `<scratch>/a/` and the changed copies under `<scratch>/b/`, at their paths relative to the snapshot root, and run `git diff --no-index --src-prefix= --dst-prefix= a b > <patch file>` in `<scratch>`.',
    '- When no listed finding needs a change, write an empty patch file.',
    '- Do not fetch GitHub issues or pull requests.',
    '- Reply with one line per finding: the finding id, a colon, and `repaired` or `not present`.',
    '',
  ].join('\n');
}

// Writes what the fixer of a round needs to `fixerDir`: the snapshot of the index of `env` (the reviewed tree of the
// round with the fix patches that apply) and the one fixer prompt, which lists `findings` and names the patch file in
// `fixerDir`. It removes the prompts of an earlier call.
function writeFixerInputs({ repo, hidden, env, fixerDir, planExport, findings }) {
  const snapshot = path.join(fixerDir, 'snapshot');
  fs.rmSync(snapshot, { recursive: true, force: true });
  fs.mkdirSync(fixerDir, { recursive: true });
  for (const name of fs.readdirSync(fixerDir).filter((entry) => entry.endsWith('.txt'))) {
    fs.rmSync(path.join(fixerDir, name));
  }
  checkoutSnapshot(repo, hidden, env, snapshot);
  const patch = path.join(fixerDir, `${FIXER_NAME}.patch`);
  fs.writeFileSync(path.join(fixerDir, `${FIXER_NAME}.txt`), fixerPrompt({ snapshot, planExport, findings, patch }));
}

// The patch files that the earlier design of the fix step wrote, with one fixer per valid extra finding.
const STALE_FIXER_PATCH = /^fixer-(?:[2-9]|[1-9]\d+)\.patch$/;

// The repair of the findings for the fixer of a round: { patch: null } when the round has none (`needed` is false),
// else { patch } with the --fixer-patch file or the patch file of the fixer prompt. The result is null while that
// patch file is missing. A stale patch file of the earlier design in `fixerDir` stops the command.
function fixerRepair(option, needed, fixerDir, roundLabel) {
  if (option) {
    if (!needed) fail(`${roundLabel} has no finding for the fixer, so loop takes no --fixer-patch`);
    return { patch: path.resolve(option) };
  }
  if (!needed) return { patch: null };
  const stale = fs.existsSync(fixerDir) ? fs.readdirSync(fixerDir).filter((name) => STALE_FIXER_PATCH.test(name)) : [];
  if (stale.length) {
    const files = stale.sort().map((name) => path.join(fixerDir, name));
    fail(
      `${roundLabel} has stale fixer patches from the design with one fixer per finding: ${files.join(', ')}; delete the patch files in ${fixerDir} and run loop again`,
    );
  }
  const patch = path.join(fixerDir, `${FIXER_NAME}.patch`);
  return fs.existsSync(patch) ? { patch } : null;
}

// A patch file without a diff: the fixer found that no listed finding needs a change.
const emptyPatch = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() === '';

// Applies the fix patches of a round in plan order to the index of `env`. It returns `applied`, the plan entries whose
// patch applied, and `notApplied`, the ids of the known defects whose patch does not apply after the patches before
// it, by the field of the round meta.json that records them:
// - fixAlreadyApplied: the patch applies in reverse, so the tree already holds the fix.
// - fixedByFixer: a defect that a finding of the round matches. The fixer repairs the findings that match it.
// - fixLeftOut: a pulled-in defect. No finding of the round names it, so the fix step leaves it out, and later rounds
//   do not count it as fixed.
// The result depends only on the reviewed tree and the patches, so each loop call on the round gets the same result.
function applyFixes({ repo, env, fixes, knownDir, roundLabel }) {
  const applied = [];
  /** @type {{ fixAlreadyApplied: string[], fixedByFixer: string[], fixLeftOut: string[] }} */
  const notApplied = { fixAlreadyApplied: [], fixedByFixer: [], fixLeftOut: [] };
  for (const fix of fixes) {
    const label = `the fix patch of ${fix.known} does not apply to ${roundLabel}`;
    const result = applyFixPatch(repo, env, path.join(knownDir, fix.patch), label);
    if (result === 'applied') applied.push(fix);
    else if (result === 'present') notApplied.fixAlreadyApplied.push(fix.known);
    else if (fix.pulled) notApplied.fixLeftOut.push(fix.known);
    else notApplied.fixedByFixer.push(fix.known);
  }
  return { applied, notApplied };
}

// The stable ids of the findings in `findings` that a `match` answer of `judgments` pairs with the known defect `id`.
function findingsOfDefect(findings, judgments, id) {
  const blinds = new Set(
    (judgments.matches ?? [])
      .filter((entry) => entry.verdict === 'match' && entry.known === id)
      .map((entry) => entry.finding),
  );
  return findings.filter((finding) => blinds.has(finding.blind)).map((finding) => finding.id);
}

// The `loop` command. It continues the review loop of one run of a code case after its last round folder, round k:
// it repairs every finding of round k that stands (score.mjs fixPlan), commits the repaired tree as the reviewed
// head of round k + 1, and writes round-<k+1>/ in the mode that roundMode gives for the round policy that the
// meta.json of the run records. It returns that folder, or null when the loop ends. It stops before the fix step when
// round k did not complete or when the judge did not answer a finding of round k. When the fix step repairs no finding
// of round k (no fix patch that is not pulled in applied, and the fixer patch changed nothing), the loop ends after
// round k: the command records the fix step in round-k/meta.json and writes no round folder.
// `repo` is the git repository of the case commits. ../SKILL.md, Review loop, describes the files.
export function prepareLoop(options, repo) {
  if (!options.run) fail('loop needs --run <ws>/<case>/<arm>-<config>/run-<k>');
  if (!options.cases) fail('loop needs --cases <cases dir>');
  const runDir = path.resolve(options.run);
  const armDir = path.dirname(runDir);
  const caseDir = path.dirname(armDir);
  const ws = path.dirname(caseDir);
  const [caseId, armName, runName] = [caseDir, armDir, runDir].map((dir) => path.basename(dir));
  const arm = armName.split('-')[0];
  // armSpec also resolves the control copy A<arm> of a loop arm, which runs the loop of its arm.
  const spec = armSpec('code', arm);
  if (!RUN_FOLDER.test(runName) || !armName.includes('-') || !fs.existsSync(path.join(caseDir, 'case.json')))
    fail(`--run must name a run folder <ws>/<case>/<arm>-<config>/run-<k>, not ${refusalField(runDir)}`);
  const caseData = validateCase(readJson(path.join(caseDir, 'case.json')));
  if (caseData.kind !== 'code' || !spec?.policy) {
    const loopArms = Object.keys(ARMS.code).filter((name) => ARMS.code[name].policy);
    fail(
      `loop takes the runs of the code arms ${loopArms.join(', ')} and of their control copies A<arm>; ${caseId} is a ${caseData.kind} case and ${arm} is its arm`,
    );
  }
  const keys = keyFolder(caseData, options.keys);
  const hidden = hiddenPathspec(repo, caseData);
  const label = `${caseId}/${armName}/${runName}`;
  const k = lastRound(runDir, label);
  // The meta.json of the run records the round policy of the loop, and the later rounds follow it. `case --loop`
  // records the policy of the arm. A loop that `case` built before the arms had round policies has no such record; it
  // continues only after the operator records the policy that its rounds followed.
  const runMetaFile = path.join(runDir, 'meta.json');
  const policy = fs.existsSync(runMetaFile) ? readJson(runMetaFile)?.policy : undefined;
  const policies = Object.keys(LOOP_POLICIES).join(', ');
  if (policy === undefined) {
    fail(
      `${label}/meta.json records no round policy; build the loop again with case --loop, or record the policy that its rounds followed as { "policy": "<policy>" }, with <policy> one of ${policies}`,
    );
  }
  if (!Object.hasOwn(LOOP_POLICIES, policy)) {
    fail(
      `${label}/meta.json records the unknown round policy ${JSON.stringify(policy)}; the round policies are ${policies}`,
    );
  }
  const roundLabel = `${label}/round-${k}`;
  const roundDir = path.join(runDir, `round-${k}`);
  const roundMetaFile = path.join(roundDir, 'meta.json');
  const roundMeta = readJson(roundMetaFile);
  const { config } = roundMeta;
  if (!config?.name) fail(`${roundMetaFile} has no config`);

  const findingsDoc = readJson(path.join(ws, 'findings.json'));
  const inRound = (entry) =>
    entry.case === caseId && entry.arm === armName && entry.run === runName && entry.round === k;
  const blocks = findingsDoc.blocks.filter(inRound);
  if (blocks.length === 0) fail(`findings.json has no block of ${roundLabel}; run score.mjs findings again`);
  // The production loop dispatches a reviewer again before it posts the round when the reviewer returns no block with
  // a verdict line. A round with such a block, or with a `blocked` block, gets no fix step and does not end the loop.
  const incomplete = blocks.filter((block) => !COMPLETE_VERDICTS.has(block.verdict));
  if (incomplete.length) {
    const reviewers = incomplete.map((block) => `${block.reviewer} (${INCOMPLETE_REASONS[block.verdict]})`);
    fail(
      `${roundLabel} did not complete; dispatch these reviewers again, save their blocks, and run score.mjs findings again: ${reviewers.join(', ')}`,
    );
  }
  const findings = findingsDoc.findings.filter(inRound);
  const casesDir = path.resolve(options.cases);
  const { known, dir: knownDir } = fromScore(() => readKnown(casesDir, caseId, caseData.split, keys));
  // The known defects that earlier rounds fixed: each defect of their fix plans, except a pulled-in defect whose patch
  // did not apply (fixLeftOut), because no repair reached it. A later repair can bring a fixed defect back, so the fix
  // plan keeps each defect that a finding of round k matches (see score.mjs fixPlan).
  const applied = [];
  for (let round = 1; round < k; round += 1) {
    const { fix, fixLeftOut = [] } = readJson(path.join(runDir, `round-${round}`, 'meta.json'));
    if (!fix) fail(`${label}/round-${round}/meta.json has no fix; loop writes it when it builds round ${round + 1}`);
    applied.push(...fix.fixes.map((entry) => entry.known).filter((id) => !fixLeftOut.includes(id)));
  }
  const judgments = loadJudgments(ws);
  const plan = fromScore(() => fixPlan({ findings, judgments, known, applied }));
  if (loopEnds(k, plan)) {
    say(`the loop of ${label} ends after round ${k}`);
    return null;
  }

  const fixerDir = path.join(roundDir, FIXER_DIR);
  const caseFolder = k === 1 ? path.dirname(fromScore(() => caseFilePath(casesDir, caseId, caseData.split))) : null;
  const sources = k === 1 ? caseSources(caseData, caseFolder, keys) : {};
  const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
  const planExport = path.join(caseDir, 'plan.md');
  // The round that the prompts of round k named, and the round that the prompts of round k + 1 name.
  const promptRound = caseData.round + k - 1;
  const nextRound = k + 1;
  const nextDir = path.join(runDir, `round-${nextRound}`);
  // The judge reads the reviewed tree of the new round under its blind run label, so it opens no arm folder.
  const judgeTree = path.join(ws, JUDGE_TREES, runLabel(caseId, armName, `${runName}/round-${nextRound}`));

  const next = withIndex(runDir, (env) => {
    let parent;
    if (k === 1) {
      parent = resolveCommit(repo, caseData.head, `${caseId} head`);
      git(repo, ['read-tree', parent], { env });
      if (sources.patch) {
        applyPatch(repo, env, sources.patch, `patch ${caseData.patch} does not apply to ${caseData.head}`);
      }
    } else {
      if (!roundMeta.head) fail(`${roundMetaFile} has no head`);
      parent = resolveCommit(repo, roundMeta.head, `${roundLabel} head`);
      git(repo, ['read-tree', parent], { env });
    }
    const reviewedTree = writeTree(repo, env);
    const split = applyFixes({ repo, env, fixes: plan.fixes, knownDir, roundLabel });
    // A matched defect whose fix the tree of round k already holds does not stand, also when an earlier round fixed
    // it. A pulled-in patch repairs no finding of the round.
    const present = split.notApplied.fixAlreadyApplied;
    const standing = plan.fixes.filter((fix) => !fix.pulled && !present.includes(fix.known));
    if (loopEnds(k, { fixes: standing, extras: plan.extras })) return null;
    // The fixer repairs the valid extra findings and the findings of each matched known defect whose fix patch does
    // not apply.
    const defects = split.notApplied.fixedByFixer.map((id) => ({
      id,
      findings: findingsOfDefect(findings, judgments, id),
    }));
    const fixerIds = new Set([...plan.extras, ...defects.flatMap((defect) => defect.findings)]);
    const repair = fixerRepair(options['fixer-patch'], fixerIds.size > 0, fixerDir, roundLabel);
    if (!repair) {
      const fixerFindings = findings.filter((finding) => fixerIds.has(finding.id));
      writeFixerInputs({ repo, hidden, env, fixerDir, planExport, findings: fixerFindings });
      const parts = [];
      if (plan.extras.length) {
        parts.push(`${plan.extras.length} valid extra findings for the fixer: ${plan.extras.join(', ')}`);
      }
      if (defects.length) {
        const found = defects.map((defect) => `${defect.id} (found by ${defect.findings.join(', ')})`);
        parts.push(
          `${defects.length} known defects whose fix patches do not apply, for the fixer: ${found.join(', ')}`,
        );
      }
      const prompt = path.join(fixerDir, `${FIXER_NAME}.txt`);
      fail(
        `${roundLabel} has ${parts.join(' and ')}; give their repair with --fixer-patch <file>, or dispatch the fixer prompt ${prompt} and run loop again`,
      );
    }
    // The tree before the fixer patch, when the round has findings for the fixer.
    const fixedTree = fixerIds.size > 0 ? writeTree(repo, env) : null;
    // An empty patch file changes nothing: no listed finding needed a change.
    if (repair.patch && !emptyPatch(repair.patch)) {
      applyPatch(repo, env, repair.patch, `the fixer patch does not apply to ${roundLabel} after its fix patches`);
    }
    const tree = writeTree(repo, env);
    // A fixer patch that leaves the tree as the fix patches left it repaired no finding. A pulled-in patch repairs no
    // finding of round k either, also when it changed the tree. So when no fix patch that is not pulled in applied and
    // the fixer patch changed nothing, the fix step repaired no finding of round k: production rejects a finding that
    // does not reproduce, so the loop ends after round k, as when no finding stands.
    const fixerChangedNothing = fixedTree !== null && tree === fixedTree;
    const noRepair = {
      fixRepairedNothing: split.applied.every((fix) => fix.pulled) && fixerChangedNothing,
      fixerChangedNothing,
    };
    if (noRepair.fixRepairedNothing) return { notApplied: split.notApplied, noRepair };
    // A fixer patch that undoes the fix patches gives back the reviewed tree, so the next round would review no repair.
    if (tree === reviewedTree) {
      fail(
        `the fixer patch ${repair.patch} undoes the fix patches of ${roundLabel}, so the tree is the reviewed tree of the round; give a corrected patch with --fixer-patch <file>, or delete the patch and dispatch the fixer prompt again`,
      );
    }
    const head = commitTree(repo, tree, parent, `Review loop ${label}, round ${nextRound}`);
    const base = resolveCommit(repo, caseData.base, `${caseId} base`);
    const fullLines = diffSize(repo, hidden, base, tree);
    const deltaLines = diffSize(repo, hidden, reviewedTree, tree);
    // A pulled-in patch that did not apply changed nothing.
    const repairsOnly = split.applied.every((fix) => !fix.pulled);
    // Round k completed, because loop refuses a round that did not complete.
    const nextMode = roundMode({ policy, round: nextRound, fullLines, completed: true, repairsOnly, deltaLines });
    const paths = reviewPaths(nextDir, planExport, plan.rejections.length > 0);
    const prompts = MODE_REVIEWERS[nextMode].map((reviewer) => {
      const round = promptRound + 1;
      const prompt = { caseData, arm, spec, config: config.name, reviewer, paths, mode: nextMode, round };
      return { reviewer, text: buildPromptFile(prompt) };
    });
    const meta = { config, mode: nextMode, head, repairsOnly, fullLines, deltaLines };
    fs.mkdirSync(nextDir);
    try {
      checkoutSnapshot(repo, hidden, env, paths.snapshot);
      const full = treeDiff(repo, hidden, base, tree);
      fs.writeFileSync(paths.fullDiff, full);
      if (nextMode === 'panel') writeFocusDiffs(repo, hidden, base, tree, paths, full);
      writeBaseInstructions(repo, hidden, base, tree, nextDir, reviewedTree);
      fs.writeFileSync(paths.deltaDiff, treeDiff(repo, hidden, reviewedTree, tree));
      fs.writeFileSync(paths.previousReview, roundComment(roundDir, blocks));
      if (paths.rejection) {
        fs.writeFileSync(paths.rejection, rejectionComment(promptRound, plan.rejections, findingsById));
      }
      fs.rmSync(judgeTree, { recursive: true, force: true });
      checkoutSnapshot(repo, hidden, env, judgeTree);
      writeRuns([{ dir: nextDir, meta, prompts }]);
    } catch (error) {
      fs.rmSync(nextDir, { recursive: true, force: true });
      fs.rmSync(judgeTree, { recursive: true, force: true });
      throw error;
    }
    return { mode: nextMode, notApplied: split.notApplied, noRepair };
  });
  if (!next) {
    say(`the loop of ${label} ends after round ${k}`);
    return null;
  }
  const { mode, notApplied, noRepair } = next;
  // The fix plan, each list of known defects whose fix patch did not apply, and each flag of a fixer patch that changed
  // nothing or a fix step that repaired nothing. An empty list or a false flag removes its field, so a rebuilt round
  // keeps no old value.
  const record = { ...roundMeta, fix: plan };
  for (const [field, ids] of Object.entries(notApplied)) {
    if (ids.length) record[field] = ids;
    else delete record[field];
  }
  for (const [field, flag] of Object.entries(noRepair)) {
    if (flag) record[field] = true;
    else delete record[field];
  }
  // A repair by hand replaces the fixer of the round: the round keeps no fixer entry and no fixer prompt, so
  // `transcripts` takes no fixer transcript for it and `report` finds no transcript facts of its fixer.
  if (options['fixer-patch']) {
    delete record.fixer;
    fs.rmSync(path.join(fixerDir, `${FIXER_NAME}.txt`), { force: true });
  }
  writeJson(roundMetaFile, record);
  if (noRepair.fixRepairedNothing) {
    say(`the loop of ${label} ends after round ${k}: its fix step repaired no finding`);
    return null;
  }
  say(`prepared ${nextDir}: a ${mode} round after ${plan.fixes.length} fixes and ${plan.extras.length} extras`);
  return nextDir;
}

// A block holds a review with one of these verdicts (see score.mjs REVIEW_VERDICTS). The manager stage takes a round
// only when each of its blocks holds a review.
const REVIEWED = new Set(['pass', 'repair', 'fixes-required']);

// The prompt of the manager of one review round, which lists each finding of the round with its id. Like a reviewer
// prompt, line 1 names the agent. `inputs` are the lines that name the reviewed inputs of the round.
function managerPrompt({ round, inputs, findings, verdictFile }) {
  return [
    `agent: ${MANAGER_AGENT}`,
    '',
    `Reproduce or reject each finding of review round ${round}.`,
    '',
    ...inputs,
    `Verdict file: ${verdictFile}`,
    ...findings.map((finding) => `Finding ${finding.id}: ${findingLine(finding)}`),
    '',
    'Rules:',
    `- The snapshot root holds the reviewed repository files, without Git history. Take evidence only from files under the snapshot root, the files that this message names, and official documentation on the web. Do not open any page of ${REPOSITORY_PAGES}.`,
    '- For each finding, try to reproduce the claim. Read the code or the plan at its locator and trace the claim. When a command shows the fault, run it in a scratch copy outside the snapshot root.',
    '- Give `reproduced` when the snapshot shows the defect. Give `rejected` when the claim is false in the snapshot, when the plan records the behavior as intended, or when the finding names no defect.',
    '- Give evidence for each verdict: a file and line, a plan section, a command and its output, or a documentation URL.',
    '- Do not change, add, or delete files under the snapshot root. Do not repair a finding.',
    '- Do not fetch GitHub issues or pull requests.',
    '- Write one line per finding to the verdict file, in the order of the list: the finding id, a colon, `reproduced` or `rejected`, a dash, and the evidence. For example: `<finding id>: rejected - src/a.mjs:12 already checks the empty list.`',
    '- Reply with the same lines.',
    '',
  ].join('\n');
}

// The lines of a manager prompt that name the reviewed inputs of a round: the snapshot, the plan export, and the diff
// and the base-instructions folder that the reviewers of the round had. A delta round also names the delta diff (for
// a code kind; a plan kind has its plan diff), the previous round comment, and the rejection comment when the round
// has one, as the delta reviewer had them (see buildTail). Round 1, and a run without round folders, has the inputs
// in the case folder; a later round of a loop has them in its round folder.
function managerInputs(caseDir, kind, dir, round) {
  const inputDir = round > 1 ? dir : caseDir;
  const hasRejection = fs.existsSync(path.join(inputDir, 'rejection.md'));
  const paths = reviewPaths(inputDir, path.join(caseDir, 'plan.md'), hasRejection);
  const lines = [`Repository snapshot root: ${paths.snapshot}`, `Plan export: ${paths.plan}`];
  const diff = isPlanKind(kind) ? path.join(caseDir, 'plan.diff') : paths.fullDiff;
  if (fs.existsSync(diff)) lines.push(`${isPlanKind(kind) ? 'Plan diff' : 'Full diff'}: ${diff}`);
  if (fs.existsSync(paths.baseInstructions)) lines.push(`Base instructions: ${paths.baseInstructions}`);
  if (deltaRound(dir)) {
    if (!isPlanKind(kind)) lines.push(`Delta diff: ${paths.deltaDiff}`);
    lines.push(`Previous round comment: ${paths.previousReview}`);
    if (paths.rejection) lines.push(`Rejection comment: ${paths.rejection}`);
  }
  return lines;
}

// Tells whether the round in `dir` is a delta round: a reviewer prompt of the round gives the delta mode (see
// buildTail). A run without round folders records no mode in its meta.json, so the prompts are the one source for
// every round.
function deltaRound(dir) {
  const promptsDir = path.join(dir, 'prompts');
  if (!fs.existsSync(promptsDir)) return false;
  return fs
    .readdirSync(promptsDir)
    .filter((name) => name.endsWith('.txt'))
    .some((name) => fs.readFileSync(path.join(promptsDir, name), 'utf8').split('\n').includes(modeLine('delta')));
}

// The `manager` command. It writes the manager prompt `manager/manager-1.txt` of each review round of the workspace
// `ws` that has findings in findings.json (a run folder without round folders, or a round folder of a loop): the
// manager stage of ../SKILL.md. It skips a round whose blocks do not all hold a review (dispatch its reviewers again
// first) and a run whose meta.json (or round-1/meta.json) records no manager setting (`managerConfig`, see
// prepareCase), and it names both. A prompt that exists with the same text stays. A prompt whose text changed, for
// example after a reviewer was dispatched again, is written again, and the verdict file of the earlier prompt goes.
export function prepareManager(options) {
  if (!options.ws) fail('manager needs --ws <workspace dir>');
  const ws = path.resolve(options.ws);
  const findingsFile = path.join(ws, 'findings.json');
  if (!fs.existsSync(findingsFile)) fail(`${findingsFile} is missing; run score.mjs findings first`);
  const doc = readJson(findingsFile);
  const rounds = new Map();
  const roundOf = (entry) => {
    const key = `${entry.case}/${entry.arm}/${entry.run}/${entry.round ?? ''}`;
    if (!rounds.has(key)) rounds.set(key, { ...entry, blocks: [], findings: [] });
    return rounds.get(key);
  };
  for (const block of doc.blocks) roundOf(block).blocks.push(block);
  for (const finding of doc.findings) roundOf(finding).findings.push(finding);
  const counts = { written: 0, unchanged: 0 };
  const incomplete = [];
  const unset = new Set();
  for (const entry of rounds.values()) {
    if (entry.findings.length === 0) continue;
    const caseDir = path.join(ws, entry.case);
    const runDir = path.join(caseDir, entry.arm, entry.run);
    const dir = entry.round === undefined ? runDir : path.join(runDir, `round-${entry.round}`);
    const label = path.relative(ws, dir);
    if (entry.blocks.some((block) => !REVIEWED.has(block.verdict))) {
      incomplete.push(label);
      continue;
    }
    const metaOf = (file) => (fs.existsSync(file) ? readJson(file) : {});
    const managed =
      metaOf(path.join(runDir, 'meta.json')).managerConfig ??
      metaOf(path.join(runDir, 'round-1', 'meta.json')).managerConfig;
    if (!managed) {
      unset.add(path.relative(ws, runDir));
      continue;
    }
    const { kind } = readJson(path.join(caseDir, 'case.json'));
    const managerDir = path.join(dir, MANAGER_DIR);
    const promptFile = path.join(managerDir, `${MANAGER_NAME}.txt`);
    const verdictFile = path.join(managerDir, MANAGER_VERDICTS);
    const text = managerPrompt({
      round: entry.round ?? 1,
      inputs: managerInputs(caseDir, kind, dir, entry.round ?? 1),
      findings: entry.findings,
      verdictFile,
    });
    if (fs.existsSync(promptFile) && fs.readFileSync(promptFile, 'utf8') === text) {
      counts.unchanged += 1;
      continue;
    }
    fs.mkdirSync(managerDir, { recursive: true });
    fs.rmSync(verdictFile, { force: true });
    fs.writeFileSync(promptFile, text);
    counts.written += 1;
  }
  say(`manager prompts: ${counts.written} written, ${counts.unchanged} unchanged`);
  if (incomplete.length) {
    say(`rounds with a block without a review, so no manager prompt: ${incomplete.join(', ')}`);
  }
  if (unset.size) {
    say(`runs without a manager setting, so no manager stage: ${[...unset].join(', ')}`);
  }
  return counts;
}

// The plugin layout of the tree of the commit `sha` (see score.mjs PLUGIN_LAYOUTS): `kit` when the tree holds the
// code-reviewer agent under the kit reviewer root, else `legacy`. The working tree has the kit layout
// (WORKTREE_LAYOUT).
export function layoutAt(repo, sha) {
  const agent = `${PLUGIN_LAYOUTS.kit.reviewerRoot}/agents/code-reviewer.md`;
  return runGit(repo, ['cat-file', '-e', `${sha}:${agent}`]).status === 0 ? PLUGIN_LAYOUTS.kit : PLUGIN_LAYOUTS.legacy;
}

// The role (`baseline`, `variant`, or `selfreview`) and the commit of the plugin copy in `dir`, from its marker file
// `<role> <commit>`, or null without a marker. The marker of an earlier version of this script holds only the commit;
// the folder name then gives the role: `variant-*-plugin` and `selfreview-*-plugin` are the copies of these roles.
function pluginCopyOwner(dir) {
  const marker = path.join(dir, PLUGIN_COPY_MARKER);
  if (!fs.existsSync(marker)) return null;
  const [first, second] = fs.readFileSync(marker, 'utf8').trim().split(' ');
  if (second !== undefined) return { role: first, sha: second };
  const name = path.basename(dir);
  const role = /^variant-.+-plugin$/.test(name)
    ? 'variant'
    : /^selfreview-.+-plugin$/.test(name)
      ? 'selfreview'
      : 'baseline';
  return { role, sha: first };
}

// The first existing part of the path `dir`, `dir` included, that is a symbolic link, or null. The walk ends at the
// first part that does not exist.
function symlinkOnPath(dir) {
  let current = path.parse(dir).root;
  for (const part of path.relative(current, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return null;
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

// The nearest folder above `dir` that holds a plugin copy, or null. checkPluginCopy refuses a path with a symbolic
// link first, so the written path is where the copy goes.
function copyAbove(dir) {
  for (let folder = path.dirname(dir); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, PLUGIN_COPY_MARKER))) return folder;
  }
  return null;
}

// The plugin copies below `dir`, without `dir` itself: the folders of the marker files below it.
function copiesBelow(dir) {
  return fs
    .readdirSync(dir, { recursive: true })
    .filter((entry) => path.basename(entry) === PLUGIN_COPY_MARKER && entry !== PLUGIN_COPY_MARKER)
    .map((entry) => path.join(dir, path.dirname(entry)));
}

// Stops before `agents` changes a file when the plugin copy `copy` ({ role, sha, dir }) cannot go to its folder: a path
// that is or passes through a symbolic link, whose real place the checks below cannot see; a folder inside another
// plugin copy, which a refresh of that copy would delete; a folder with files but no marker; the copy of another role;
// a variant copy of another commit; or a copy of another commit that holds another plugin copy, which the replacement
// would delete. The agents of an earlier setup read such a copy, so it stays. A copy of the same role at another
// commit is replaced (see extractPlugin), except a variant copy, which belongs to its commit (see variantCommit).
function checkPluginCopy({ role, sha, dir }) {
  if (symlinkOnPath(dir) !== null) {
    fail(`${dir} is or passes through a symbolic link; pass a real folder for --out or --baseline-dir`);
  }
  const above = copyAbove(dir);
  if (above !== null) {
    fail(
      `${dir} is inside the plugin copy ${above}, which a refresh of that copy would delete; pass another --out or --baseline-dir`,
    );
  }
  const owner = pluginCopyOwner(dir);
  if (owner === null) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
      fail(`${dir} exists and is not a plugin copy from this script; remove it, or pass another --out or --baseline-dir`);
    }
    return;
  }
  if (owner.role !== role || (role === 'variant' && owner.sha !== sha)) {
    fail(
      `${dir} holds the ${owner.role} plugin copy at ${owner.sha.slice(0, 12)}, which the agents of another setup can read; remove it, or pass another --out or --baseline-dir`,
    );
  }
  const [below] = owner.sha === sha ? [] : copiesBelow(dir);
  if (below !== undefined) {
    fail(
      `${dir} holds the plugin copy ${below}, which replacing ${dir} would delete; move that copy, or pass another --out or --baseline-dir`,
    );
  }
}

// Extracts the plugin folder `pluginPath` at `sha` into `dir`: the reviewer root of the layout of the commit for the
// baseline copy or the copy of a variant, or its self-review root for the copy of a self-review root (see layoutAt).
// The marker file records the role and the commit, so a later call reuses the copy or replaces a copy of the same role
// at another commit. checkPluginCopy runs first.
function extractPlugin(repo, { role, sha, dir, pluginPath }) {
  if (pluginCopyOwner(dir)?.sha === sha) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const indexFile = path.join(dir, '.git-index');
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    git(repo, ['read-tree', `${sha}:${pluginPath}`], { env });
    git(repo, ['checkout-index', '-a', '-f', `--prefix=${dir}${path.sep}`], { env });
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
  fs.writeFileSync(path.join(dir, PLUGIN_COPY_MARKER), `${role} ${sha}\n`);
}

// omp reads project agents and project settings from the working folder of the session that dispatches the
// reviewers. `--project` names that folder when it is not the repository of this script.
function projectDir(options, repo) {
  if (!options.project) return repo;
  const dir = path.resolve(options.project);
  const entry = fs.statSync(dir, { throwIfNoEntry: false });
  if (entry === undefined) {
    fail(
      `--project ${refusalField(dir)} does not exist; make the folder, or name the folder of the project that dispatches the reviewers`,
    );
  }
  if (!entry.isDirectory()) {
    fail(`--project ${refusalField(dir)} is not a folder; name the folder of the project that dispatches the reviewers`);
  }
  return dir;
}

// An omp model selector names its provider before the first `/`, and tierFamily tests that part. A selector without it
// would get the tier null also for a model of a tier family, so its agents would run at the global tier of the session.
function requireProvider(option, model) {
  if (model.indexOf('/') < 1) {
    fail(`${option} ${model} has no provider part; give <provider>/<model>, for example ${FIXER_DEFAULTS.model}`);
  }
}

function parseModels(value) {
  if (!value) fail('agents needs --model <selector>[,<selector>...]');
  const models = parseList(value, '--model');
  const suffixed = models.find((model) => EFFORT_SUFFIX.test(model));
  if (suffixed) fail(`--model ${suffixed} has an effort suffix; give the effort with --efforts`);
  for (const model of models) requireProvider('--model', model);
  return models;
}

function parseTiers(value) {
  if (!value) fail('agents needs --tiers <list>, for example --tiers priority,default');
  return parseList(value, '--tiers', SERVICE_TIERS);
}

// The model, effort, and tier of the helper agent of `role`, `fixer` or `manager`, from the options
// `--<role>-model`, `--<role>-effort`, and `--<role>-tier` and the setting `defaults` ({ model, effort, tier }). The
// manager defaults are the fixer setting. A model in no tier family (see familyTiers) gets the tier null and takes no
// `--<role>-tier`; another model without a tier option takes the default tier, else the tier of FIXER_DEFAULTS. The
// tier must be a tier of the tier family of the model.
function parseHelper(options, role, defaults) {
  const model = options[`${role}-model`] ?? defaults.model;
  if (EFFORT_SUFFIX.test(model)) {
    fail(`--${role}-model ${model} has an effort suffix; give the effort with --${role}-effort`);
  }
  const effort = options[`${role}-effort`] ?? defaults.effort;
  if (!EFFORT_LEVELS.includes(effort)) {
    fail(`--${role}-effort does not take ${effort}; use ${EFFORT_LEVELS.join(', ')}`);
  }
  requireProvider(`--${role}-model`, model);
  if (familyTiers(model) === null) {
    if (options[`${role}-tier`]) {
      const families = Object.keys(TIER_FAMILIES).join(', ');
      fail(
        `--${role}-tier: omp sets no service tier for ${model}, whose provider is in no tier family (${families}); omit --${role}-tier`,
      );
    }
    return { model, effort, tier: null };
  }
  const tier = options[`${role}-tier`] ?? defaults.tier ?? FIXER_DEFAULTS.tier;
  requireFamilyTier(`--${role}-tier`, model, tier);
  return { model, effort, tier };
}

// The omp project files that can hold tier overrides (omp.mjs SETTINGS.tierOverrides at TIER_OVERRIDES_PATH): the
// canonical PROJECT_CONFIG, which `agents` writes with the Bun YAML parser, and LEGACY_PROJECT_SETTINGS, from which
// `clean` only removes the entries of an older run of this script. Each keeps every other key, but a rewritten
// config.yml loses its comments.
const PROJECT_CONFIG_FILE = {
  file: PROJECT_CONFIG,
  parse: (text) => parseYaml(text) ?? {},
  format: (data) => stringifyYaml(data),
};
const LEGACY_SETTINGS_FILE = {
  file: LEGACY_PROJECT_SETTINGS,
  parse: (text) => JSON.parse(text),
  format: (data) => `${JSON.stringify(data, null, 2)}\n`,
};
const [SETTINGS_SECTION, OVERRIDES_KEY] = TIER_OVERRIDES_PATH;

// The settings object of the omp project file `store` in `project`, or an empty object without the file.
function readSettings(project, store) {
  const file = path.join(project, store.file);
  if (!fs.existsSync(file)) return {};
  let settings;
  try {
    settings = store.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`${file} does not parse: ${escapeDisplay(error.message)}`);
  }
  const section = settings?.[SETTINGS_SECTION];
  const valid = isObject(settings) && isObject(section ?? {}) && isObject(section?.[OVERRIDES_KEY] ?? {});
  if (!valid) fail(`${file} must hold a mapping, with mappings at ${SETTINGS_SECTION} and ${SETTINGS.tierOverrides}`);
  return settings;
}

function writeSettings(project, store, settings) {
  const file = path.join(project, store.file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, store.format(settings));
}

// Adds one service-tier override per agent to the omp project config (PROJECT_CONFIG) and keeps every other setting.
// Without overrides, the file stays as it is.
export function writeTierOverrides(project, overrides) {
  const count = Object.keys(overrides).length;
  const file = path.join(project, PROJECT_CONFIG);
  if (count === 0) {
    say(`no tier overrides, so ${file} stays as it is`);
    return;
  }
  const settings = readSettings(project, PROJECT_CONFIG_FILE);
  settings[SETTINGS_SECTION] = {
    ...settings[SETTINGS_SECTION],
    [OVERRIDES_KEY]: { ...settings[SETTINGS_SECTION]?.[OVERRIDES_KEY], ...overrides },
  };
  writeSettings(project, PROJECT_CONFIG_FILE, settings);
  say(`wrote ${count} tier overrides to ${file}`);
}

// Removes the tier overrides of the generated agents from each omp project file that holds settings and tells
// whether it removed any. A file that then holds no other setting goes too.
function removeTierOverrides(project) {
  let removed = false;
  for (const store of [PROJECT_CONFIG_FILE, LEGACY_SETTINGS_FILE]) {
    const file = path.join(project, store.file);
    if (!fs.existsSync(file)) continue;
    const settings = readSettings(project, store);
    const overrides = settings[SETTINGS_SECTION]?.[OVERRIDES_KEY] ?? {};
    const generated = Object.keys(overrides).filter((name) => name.startsWith(GENERATED_PREFIX));
    if (generated.length === 0) continue;
    for (const name of generated) delete overrides[name];
    if (Object.keys(overrides).length === 0) delete settings[SETTINGS_SECTION][OVERRIDES_KEY];
    if (Object.keys(settings[SETTINGS_SECTION]).length === 0) delete settings[SETTINGS_SECTION];
    if (Object.keys(settings).length === 0) fs.rmSync(file);
    else writeSettings(project, store, settings);
    say(`removed ${generated.length} tier overrides from ${file}`);
    removed = true;
  }
  return removed;
}

function removeIfEmpty(dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

// Removes every file and setting that `agents` writes: the `review-bench-*` files of AGENT_DIR and the `review-bench-*`
// tier overrides of the omp project files (see removeTierOverrides). A folder that this call empties goes too.
export function removeGenerated(project) {
  if (removeTierOverrides(project)) removeIfEmpty(path.dirname(path.join(project, PROJECT_CONFIG)));
  const agentDir = path.join(project, AGENT_DIR);
  if (!fs.existsSync(agentDir)) return;
  const generated = fs
    .readdirSync(agentDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(GENERATED_PREFIX));
  if (generated.length === 0) return;
  for (const entry of generated) fs.rmSync(path.join(agentDir, entry.name));
  say(`removed ${generated.length} files from ${agentDir}`);
  removeIfEmpty(agentDir);
  removeIfEmpty(path.dirname(agentDir));
}

// The configurations that --configs names, in its order, or else every configuration that `agents` wrote; the
// settings of the fixer agent and of the manager agent that `agents` wrote (undefined in a file without one); the
// variants and the self-review roots that `agents` wrote (none in a file without them); `bundled`, the record of
// `agents --bundled` (undefined in a file of another `agents` run); `ompVersion`, the omp release that `agents` ran
// with (undefined in a file without one); and the file that holds them.
function selectConfigs(options, repo) {
  const project = projectDir(options, repo);
  const file = path.join(project, AGENT_DIR, CONFIGS_FILE);
  if (!fs.existsSync(file)) fail(`${refusalField(project)} has no configurations; run prepare.mjs agents with the same --project`);
  const data = readJson(file);
  const { configs, fixer, manager, variants = [], selfReviewRoots = [], candidateContractDiff, bundled, ompVersion } = data;
  const known = configs.map((config) => config.name);
  const selected = options.configs
    ? parseList(options.configs, '--configs', known).map((name) => configs[known.indexOf(name)])
    : configs;
  return {
    configs: selected,
    fixer,
    manager,
    variants,
    selfReviewRoots,
    candidateContractDiff,
    bundled,
    ompVersion,
    file,
    project,
  };
}

function contractParts(repo, file, commit) {
  return CONTRACT_PARTS.map((part) => {
    const beside = path.posix.join(path.posix.dirname(file), part);
    if (commit === undefined) {
      const local = path.join(repo, beside);
      return fs.existsSync(local) ? fs.readFileSync(local, 'utf8') : null;
    }
    const blob = runGit(repo, ['cat-file', 'blob', `${commit}:${beside}`]);
    return blob.status === 0 ? blob.stdout.toString() : null;
  });
}

const ONE_FILE = `a contract overlay carries ${CONTRACT_COPY} only`;
function refuseChangedPart(before, after, message) {
  const at = before.findIndex((text, index) => text !== after[index]);
  if (at !== -1) fail(message(CONTRACT_PARTS[at], ONE_FILE));
}

// The diff of the plan contract from the baseline commit `sha` (at the ref `ref`) to the working tree: the contract
// change of the candidate code reviewer for `agents --candidate-contract-overlay`. A ref of another layout, or a ref
// before the native omp packages, holds the contract at another path (see CONTRACT_FILE). Then git compares the text
// of the two files, so the diff holds only the change of the text, not the move.
function candidateContractOverlay(repo, sha, ref) {
  const label = 'agents --candidate-contract-overlay';
  const before = contractPathAtCommit(repo, sha, ref);
  const after = contractPathInDir(repo);
  if (before === null || after === null) {
    fail(`${label}: ${before === null ? ref : 'the working tree'} has no ${CONTRACT_PATH_FORM}`);
  }
  refuseChangedPart(
    contractParts(repo, before, sha),
    contractParts(repo, after),
    (part, why) =>
      `${label}: the working tree changes ${part} against ${ref}, and ${why}; give a --baseline-ref with the same ${part}`,
  );
  // A ref before the native omp packages holds the contract at another path. `--no-index` then compares the contract
  // of the ref, which it reads from stdin (`-`), with the file of the working tree.
  const diff = (
    before === after
      ? git(repo, ['diff', ...DIFF_FLAGS, sha, '--', `:(literal)${after}`])
      : git(repo, ['diff', ...DIFF_FLAGS, '--no-index', '--', '-', after], {
          input: git(repo, ['cat-file', 'blob', `${sha}:${before}`]),
          statuses: [0, 1],
        })
  ).toString();
  if (!diff) fail(`${label}: the working tree does not change ${CONTRACT_PATH_FORM} against ${ref}`);
  return diff;
}

// The diff of the plan contract from the first parent of the commit `sha` (at the ref `ref`) to the commit: the
// contract change of a variant of --contract-overlay. When the commit moves the contract (see CONTRACT_FILE), git
// compares the text of the two files, so the diff holds only the change of the text. `label` starts the message when
// a tree has no contract or the commit does not change the contract text.
function variantContractOverlay(repo, sha, ref, label) {
  const parent = `the first parent of ${ref}`;
  const before = contractPathAtCommit(repo, `${sha}^1`, parent);
  const after = contractPathAtCommit(repo, sha, ref);
  if (before === null || after === null) {
    fail(
      `${label}: ${before === null ? parent : ref} has no ${CONTRACT_PATH_FORM}; leave it out of --contract-overlay`,
    );
  }
  refuseChangedPart(
    contractParts(repo, before, `${sha}^1`),
    contractParts(repo, after, sha),
    (part, why) =>
      `${label}: ${ref} changes ${part} against its first parent, and ${why}; leave it out of --contract-overlay`,
  );
  const range =
    before === after ? [`${sha}^1`, sha, '--', `:(literal)${after}`] : [`${sha}^1:${before}`, `${sha}:${after}`];
  const diff = git(repo, ['diff', ...DIFF_FLAGS, ...range]).toString();
  if (!diff) {
    fail(
      `${label}: ${ref} does not change ${CONTRACT_PATH_FORM} against its first parent; leave it out of --contract-overlay`,
    );
  }
  return diff;
}

// The variants of --variants, in its order: one { name, ref, sha, delta, dir, text } per `<name>=<git ref>` entry.
// `dir` is the folder of the plugin copy of the variant, next to the baseline copy, and `text` is the plan-reviewer
// agent at the ref. delta is false for a variant of --full-only, which has no delta mode. A variant of
// --contract-overlay also has `contractDiff` (see contractDiff). Every check runs here, before `agents` changes a file.
function parseVariants(options, repo, baselineDir) {
  const variantNames = (option) => (options[option] === undefined ? [] : parseList(options[option], `--${option}`));
  const fullOnly = variantNames('full-only');
  const overlay = variantNames('contract-overlay');
  const named = { '--full-only': fullOnly, '--contract-overlay': overlay };
  if (options.variants === undefined) {
    const option = Object.keys(named).find((key) => named[key].length);
    if (option) fail(`${option} names variants of --variants; give --variants too`);
    return [];
  }
  const entries = options.variants.split(',').map((entry) => entry.trim());
  if (entries.includes('')) fail(`--variants has an empty entry: ${options.variants}`);
  const parsed = entries.map((entry) => {
    const at = entry.indexOf('=');
    if (at < 1 || at === entry.length - 1) fail(`--variants: ${entry} is not <name>=<git ref>`);
    const name = entry.slice(0, at);
    if (!VARIANT_NAME.test(name)) fail(`--variants: the variant name ${name} has a character other than a-z and 0-9`);
    return { name, ref: entry.slice(at + 1) };
  });
  const names = parsed.map((variant) => variant.name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice) fail(`--variants: the variant name ${twice} occurs two times`);
  for (const [option, list] of Object.entries(named)) {
    const other = list.find((name) => !names.includes(name));
    if (other) fail(`${option} names ${other}, which is not a variant`);
  }
  // The plugin copy of a variant belongs to its commit (see variantCommit).
  const variants = parsed.map(({ name, ref }) => {
    const sha = resolveCommit(repo, ref, `variant ${name}: ref`);
    return { name, ref, sha, dir: path.join(path.dirname(baselineDir), `variant-${name}-${variantCommit(sha)}-plugin`) };
  });
  // Each plugin copy needs a folder of its own: a copy in the folder of another copy would replace it, and the agents
  // of the other copy would then load its files.
  const copies = [
    { label: 'the baseline copy', dir: baselineDir },
    ...variants.map(({ name, dir }) => ({ label: `the copy of variant ${name}`, dir })),
  ];
  for (const [index, copy] of copies.entries()) {
    const earlier = copies.slice(0, index).find((other) => other.dir === copy.dir);
    if (earlier) fail(`${earlier.label} and ${copy.label} both go to ${copy.dir}; give another --baseline-dir`);
  }
  return variants.map(({ name, ref, sha, dir }) => {
    const { reviewerRoot } = layoutAt(repo, sha);
    const source = `${reviewerRoot}/agents/plan-reviewer.md`;
    const blob = runGit(repo, ['cat-file', 'blob', `${sha}:${source}`]);
    if (blob.status !== 0) fail(`${source} does not exist at ${ref} (variant ${name})`);
    const text = blob.stdout.toString();
    // score.mjs takes the plugin root of a reviewer from the path of its reviewer skill in the agent text. An agent
    // text that names no such path, or another root, would make every run of the variant read outside its inputs. Only
    // a complete path in the body of the rendered agent counts: renderAgent drops frontmatter fields, and omp gives
    // the reviewer the body. reviewerSkillPaths reads each path whole, as the read scope does, so a quoted path can
    // hold an apostrophe in any folder, and `SKILL.md.bak` or `SKILL.md/x` names no skill.
    const parts = ompFrontmatterParts(text);
    const body = pluginRootText(parts ? parts.body : text, dir);
    const paths = reviewerSkillPaths(body);
    const roots = [...new Set(paths.map((item) => item.root))];
    const skills = [...new Set(paths.map((item) => item.skill))];
    // A `.` or `..` segment can name a file outside the skill folder, so a skill path has none.
    const plain = (skill) => skill.split('/').every((segment) => segment !== '.' && segment !== '..');
    const namesPlanSkill = skills.length > 0 && skills.every((skill) => plain(skill) && PLAN_SKILL.test(skill));
    if (roots.length !== 1 || roots[0] !== dir || !namesPlanSkill) {
      fail(
        `variant ${name}: ${source} at ${ref} must name its reviewer skill as skill://plan-reviewer/SKILL.md, or at a ref before the native omp packages as ${LEGACY_PLUGIN_ROOT_TOKEN}/skills/[<folder>/]plan-reviewer/SKILL.md, and name no other plugin root`,
      );
    }
    // The skill file must be a regular file at the commit: `git cat-file -e` also accepts a folder, and `git cat-file
    // -t` gives `blob` also for a symlink (mode 120000), so the mode of the tree entry decides. The entry must have the
    // exact named path (`-z` keeps it unquoted).
    for (const skill of skills) {
      const file = `${reviewerRoot}/${skill}`;
      const entry = runGit(repo, ['ls-tree', '-z', '--full-tree', sha, '--', file]);
      const [meta = '', entryPath] = entry.status === 0 ? entry.stdout.toString().replace(/\0$/, '').split('\t') : [];
      if (!GIT_FILE_MODES.has(meta.split(' ')[0]) || entryPath !== file) {
        fail(`variant ${name}: ${source} at ${ref} names ${file}, which is not a file at ${ref}`);
      }
    }
    const variant = { name, ref, sha, delta: !fullOnly.includes(name), dir, text };
    if (overlay.includes(name)) variant.contractDiff = variantContractOverlay(repo, sha, ref, `variant ${name}`);
    return variant;
  });
}

// The SKILL.md file of each self-review skill under the plugin folder `files` lists (paths relative to the plugin
// folder), as `{ <skill>: <path relative to the plugin folder> }`. A skill sits in `skills/<skill>/` or in a category
// folder `skills/<folder>/<skill>/`. `label` starts the message when a skill is missing, and `root` names the plugin
// folder in it.
function selfReviewSkillFiles(files, label, root) {
  const found = {};
  for (const skill of SELF_REVIEW_SKILLS) {
    const pattern = new RegExp(`^skills/(?:[^/]+/)?${skill}/SKILL\\.md$`);
    const file = files.find((name) => pattern.test(name));
    if (!file) fail(`${label} has no ${root}/skills/[<folder>/]${skill}/SKILL.md`);
    found[skill] = file;
  }
  return found;
}

// The files under the folder `dir`, as paths relative to it with `/` separators.
function filesBelow(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix}${entry.name}`;
    return entry.isDirectory() ? filesBelow(path.join(dir, entry.name), `${relative}/`) : [relative];
  });
}

// The self-review roots of --self-review-roots, in its order: one { name, source, sha, dir, skills } per entry
// `<name>=<git ref>` or `<name>=worktree`. A ref root is the copy of the self-review root of the layout of the ref (see
// layoutAt) in the folder `selfreview-<name>-plugin/` next to the baseline copy (`sha` is its commit); the worktree
// root is the self-review root of the working tree (`sha` is null). `skills` maps each self-review skill to its
// SKILL.md file under `dir`. A root gives the arms S1<name> and S3<name> one self-review agent per configuration,
// whose name must differ from the name of each default self-review agent of `configNames`. Every check runs here,
// before `agents` changes a file.
function parseSelfReviewRoots(options, repo, { baselineDir, variants, configNames }) {
  const value = options['self-review-roots'];
  if (value === undefined) return [];
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.includes('')) fail(`--self-review-roots has an empty entry: ${escapeDisplay(value)}`);
  const roots = entries.map((entry) => {
    const at = entry.indexOf('=');
    if (at < 1 || at === entry.length - 1) {
      fail(`--self-review-roots: ${refusalField(entry)} is not <name>=<git ref> or <name>=${WORKTREE_ROOT}`);
    }
    const name = entry.slice(0, at);
    if (!VARIANT_NAME.test(name)) {
      fail(`--self-review-roots: the root name ${refusalField(name)} has a character other than a-z and 0-9`);
    }
    const source = entry.slice(at + 1);
    // A source is a git ref or `worktree`, not a path: git takes no control character in a ref name.
    if (hasDisplayControl(source)) {
      fail(`--self-review-roots: the ref ${refusalField(source)} of root ${name} holds a control or bidi character`);
    }
    const dir =
      source === WORKTREE_ROOT
        ? path.join(repo, ...WORKTREE_LAYOUT.selfReviewRoot.split('/'))
        : path.join(path.dirname(baselineDir), `selfreview-${name}-plugin`);
    return { name, source, dir };
  });
  const names = roots.map((root) => root.name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice) fail(`--self-review-roots: the root name ${twice} occurs two times`);
  const clash = roots
    .flatMap(({ name }) => configNames.map((config) => `${name}-${config}`))
    .find((agent) => configNames.includes(agent));
  if (clash)
    fail(
      `--self-review-roots: the self-review agent of configuration ${clash} would get the name of a root agent; rename the root`,
    );
  const copies = [
    { label: 'the baseline copy', dir: baselineDir },
    ...variants.map(({ name, dir }) => ({ label: `the copy of variant ${name}`, dir })),
  ];
  for (const root of roots.filter(({ source }) => source !== WORKTREE_ROOT)) {
    const other = copies.find((copy) => copy.dir === root.dir);
    if (other)
      fail(
        `${other.label} and the copy of self-review root ${root.name} both go to ${root.dir}; give another --baseline-dir`,
      );
  }
  return roots.map((root) => {
    const label = `self-review root ${root.name} (${refusalField(root.source)})`;
    let sha = null;
    let files;
    let pluginPath = WORKTREE_LAYOUT.selfReviewRoot;
    if (root.source === WORKTREE_ROOT) {
      files = filesBelow(path.join(root.dir, 'skills'), 'skills/');
    } else {
      sha = resolveCommit(repo, root.source, `self-review root ${root.name}: ref`);
      pluginPath = layoutAt(repo, sha).selfReviewRoot;
      const prefix = `${pluginPath}/`;
      files = git(repo, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha, '--', `${prefix}skills`])
        .toString()
        .split('\0')
        .filter((file) => file.startsWith(prefix))
        .map((file) => file.slice(prefix.length));
    }
    const relative = selfReviewSkillFiles(files, label, pluginPath);
    const skills = Object.fromEntries(
      Object.entries(relative).map(([skill, file]) => [skill, path.join(root.dir, ...file.split('/'))]),
    );
    return { ...root, sha, skills };
  });
}

// The omp preflight of `agents` and `probe` checks, without a model call, that the installed omp is one that the
// benchmark can measure with: its version against the omp pins of SoT/toolchain.json, the efforts of each model, and
// the merged settings of the project after `agents` wrote them. `case` runs the version check too, and stops on any
// release but the verified one (see requireVerifiedOmp). Each check runs omp in the dispatch project (`--project`),
// because a version manager can pick the omp of a folder.

// The longest time that one omp command of the preflight may take: none needs a model call.
const OMP_PREFLIGHT_TIMEOUT_MS = 30_000;

// Runs the omp command on PATH (omp.mjs OMP_COMMAND) with `args` in the folder `cwd` (see projectDir), and gives its
// exit status and output. It stops when omp does not start, and when omp does not end within `timeout` milliseconds:
// then SIGKILL ends it, which also ends an omp or a version manager wrapper that keeps running on SIGTERM. A test can
// give the preflight another runner, or put a fake `omp` first on PATH.
export function runOmp(args, { cwd, timeout = OMP_PREFLIGHT_TIMEOUT_MS } = {}) {
  const command = `${OMP_COMMAND} ${args.join(' ')}${cwd ? ` in ${cwd}` : ''}`;
  const result = spawnSync(OMP_COMMAND, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT,
    timeout,
    killSignal: 'SIGKILL',
  });
  if (result.error?.code === 'ETIMEDOUT') {
    fail(
      `${command} did not end within ${timeout / 1000} s, so the omp preflight stops; check that this omp answers without a prompt or a model call, then run the command again`,
    );
  }
  if (result.error) fail(`${command} did not run: ${escapeDisplay(result.error.message)}; put omp on PATH`);
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

// The stdout of `omp <args>`, or a stop when omp exits with an error. The stop shows the stderr of omp as a
// refusalField, so no control character of it reaches the terminal.
function ompOutput(run, args, cwd) {
  const result = run(args, { cwd });
  if (result.status !== 0) {
    const where = cwd ? ` in ${cwd}` : '';
    fail(`${OMP_COMMAND} ${args.join(' ')}${where} failed with status ${result.status}: ${refusalField(result.stderr.trim())}`);
  }
  return result.stdout;
}

// The JSON value of the stdout of `omp <args>`.
function ompJson(run, args, cwd) {
  const output = ompOutput(run, args, cwd);
  try {
    return JSON.parse(output);
  } catch {
    return fail(`${OMP_COMMAND} ${args.join(' ')} printed no JSON: ${refusalField(output.trim().slice(0, 200))}`);
  }
}

// The version of the installed omp (`omp --version`). It stops below the omp floor of SoT/toolchain.json
// (toolchain.ts belowFloor), and warns above the `verified` release (isNewer): `agents` and `probe` still run there, so
// that the Pin bump can capture the fixtures of a newer release, but `case` and `score.mjs report` stop on it (see
// requireVerifiedOmp).
export function ompVersionCheck({ run = runOmp, pins = ompPins(), cwd } = {}) {
  const output = ompOutput(run, ['--version'], cwd).trim();
  const version = OMP_VERSION_OUTPUT.exec(output)?.[1];
  if (!version) fail(`${OMP_COMMAND} --version printed ${refusalField(output)}, not omp/<version>`);
  if (belowFloor(version, pins.floor)) {
    fail(
      `omp ${refusalField(version)} is below the omp floor ${pins.floor} of SoT/toolchain.json; install omp ${pins.verified}, the verified pin`,
    );
  }
  if (isNewer(version, pins.verified)) {
    warn(
      `warning: omp ${refusalField(version)} is newer than omp ${pins.verified}, the release that SoT/toolchain.json verified; case and report stop on it until the Pin bump raises verified`,
    );
  }
  return version;
}

// The drift stop of `case`: the omp `installed` and the omp that `agents` recorded in the list of configurations
// `lists` (see selectConfigs) must both be the `verified` release of SoT/toolchain.json (omp.mjs verifiedPinAdvice).
// With the verified omp installed, only the record is old, so the stop also tells to run `agents` again for the same
// project, which records the installed omp. Each version is a refusalField.
function requireVerifiedOmp(installed, lists, { verified } = ompPins()) {
  if (installed === verified && lists.ompVersion === verified) return;
  const recorded = typeof lists.ompVersion === 'string' ? `omp ${refusalField(lists.ompVersion)}` : 'no omp version';
  const rerun =
    installed === verified
      ? `; omp ${verified} is installed, so run prepare.mjs agents again with --project ${shellQuote(lists.project)}, which records it`
      : '';
  fail(
    `omp ${refusalField(installed)} is installed and ${lists.file} records ${recorded}, but ${verifiedPinAdvice(verified)}${rerun}`,
  );
}

// Stops when omp does not list a model of `settings` (each `{ model, effort }`), or does not list the effort of a
// setting for its model (`omp models find <model> --json`, `models[].thinking`).
export function checkModelEfforts(settings, { run = runOmp, cwd } = {}) {
  const efforts = new Map();
  for (const { model, effort } of settings) efforts.set(model, new Set([...(efforts.get(model) ?? []), effort]));
  for (const [model, wanted] of efforts) {
    const listed = ompJson(run, ['models', 'find', model, '--json'], cwd)?.models;
    const entry = (Array.isArray(listed) ? listed : []).find(
      (item) => item?.selector === model || `${item?.provider}/${item?.id}` === model,
    );
    if (!entry) fail(`omp models find ${model} lists no model ${model}; give a model selector that omp lists`);
    const levels = entry.thinking ?? [];
    if (!Array.isArray(levels) || !levels.every((level) => typeof level === 'string')) {
      fail(`omp models find ${model} --json lists the efforts ${refusalField(JSON.stringify(levels))}, not a list of effort names`);
    }
    const refused = [...wanted].filter((effort) => !levels.includes(effort));
    if (refused.length) {
      fail(
        `${model} does not take the effort ${refused.join(', ')}: omp lists ${levels.length ? levels.map(refusalField).join(', ') : 'no effort'} for it`,
      );
    }
  }
}

// Checks the settings that omp merges for a session in `project` after `agents` wrote them (`omp config get <key>
// --json`): every tier override of `overrides` must show with its tier, and SETTINGS.enableEffort must not be true,
// because the effort of a task would then replace the pinned effort of an agent. It prints SETTINGS.structured, which
// decides the reply rule (see score.mjs fixerReplies).
export function checkProjectSettings(project, overrides, { run = runOmp } = {}) {
  const value = (key) => {
    const data = ompJson(run, ['config', 'get', key, '--json'], project);
    if (!isObject(data) || !Object.hasOwn(data, 'value')) fail(`omp config get ${key} --json printed no value`);
    return data.value;
  };
  const merged = value(SETTINGS.tierOverrides);
  const lost = Object.keys(overrides).filter((name) => !isObject(merged) || merged[name] !== overrides[name]);
  const cleanHint = `the agent files stay; run prepare.mjs clean --project ${shellQuote(project)} to remove them`;
  if (lost.length) {
    fail(
      `omp config get ${SETTINGS.tierOverrides} in ${refusalField(project)} does not show the tier of ${lost.length} written agents, for example ${lost[0]}: omp did not load ${PROJECT_CONFIG}; ${cleanHint}`,
    );
  }
  if (value(SETTINGS.enableEffort) === true) {
    fail(
      `${SETTINGS.enableEffort} is true in ${refusalField(project)}, so the effort of a task would replace the ${EFFORT_KEY} of an agent; set it to false, then run agents again (${cleanHint})`,
    );
  }
  const structured = value(SETTINGS.structured);
  if (typeof structured !== 'boolean') {
    fail(`omp config get ${SETTINGS.structured} --json printed ${refusalField(JSON.stringify(structured))}, not true or false`);
  }
  say(
    `omp settings in ${refusalField(project)}: ${Object.keys(overrides).length} tier overrides loaded, ${SETTINGS.enableEffort} false, ${SETTINGS.structured} ${structured}`,
  );
}

// The options of `agents --bundled`. The bundled agents come from the vendored copies (BUNDLED_DIR), not from a kit
// release, so it takes no baseline, variant, self-review, fixer, or manager option.
const BUNDLED_OPTIONS = new Set(['bundled', 'model', 'efforts', 'tiers', 'project']);

// What `agents` wrote in `project` for another setup than `agents --bundled`: its list of configurations (a list
// without the `bundled` record), each generated agent file that is no bundled agent (see agentName), and each tier
// override of such an agent in the omp project files. removeGenerated would remove them.
function otherSetup(project) {
  const agentDir = path.join(project, AGENT_DIR);
  const bundledPrefix = `${GENERATED_PREFIX}${BUNDLED}-`;
  const other = (name) => name.startsWith(GENERATED_PREFIX) && !name.startsWith(bundledPrefix);
  const found = [];
  const configsFile = path.join(agentDir, CONFIGS_FILE);
  if (fs.existsSync(configsFile) && readJson(configsFile).bundled === undefined) found.push(configsFile);
  if (fs.existsSync(agentDir)) {
    for (const name of fs.readdirSync(agentDir).sort()) {
      if (name !== CONFIGS_FILE && other(name)) found.push(path.join(agentDir, name));
    }
  }
  for (const store of [PROJECT_CONFIG_FILE, LEGACY_SETTINGS_FILE]) {
    const overrides = readSettings(project, store)[SETTINGS_SECTION]?.[OVERRIDES_KEY] ?? {};
    const names = Object.keys(overrides).filter(other);
    if (names.length) found.push(`the tier overrides ${names.join(', ')} in ${path.join(project, store.file)}`);
  }
  return found;
}

// `agents --bundled`: writes the agent `review-bench-bundled-<role>-<config>` of each role of BUNDLED_AGENTS (see
// bundledSource and renderAgent) for each configuration, the list of configurations with the record
// `bundled: { ompVersion }` of the vendored release, and the tier overrides, after the omp preflight of `agents`. The
// list holds the bundled configurations only, so a bundled setup needs a `--project` of its own: the command stops
// without `--project`, and it stops when the project holds the setup of another `agents` run (see otherSetup), which
// it would replace. It replaces an earlier bundled setup. It also stops before the first file changes when the
// installed omp is not BUNDLED_OMP_VERSION: the vendored copies would then differ from the agents of the installed
// omp. Without `--tiers`, each configuration gets the tier null (see buildConfigs).
function prepareBundledAgents(options, repo, { run }) {
  const other = Object.keys(options).filter((name) => options[name] !== undefined && !BUNDLED_OPTIONS.has(name));
  if (other.length) {
    const flags = other.map((name) => `--${name}`).join(', ');
    fail(`agents --bundled takes only --model, --efforts, --tiers, and --project; leave out ${flags}`);
  }
  if (!options.efforts) fail('agents --bundled needs --efforts <list>, for example --efforts high');
  if (!options.project) {
    fail('agents --bundled needs --project <dir>, a folder of its own: its list of configurations holds only the bundled configurations');
  }
  const models = parseModels(options.model);
  const efforts = parseList(options.efforts, '--efforts', EFFORT_LEVELS);
  const tiers = options.tiers === undefined ? null : parseTiers(options.tiers);
  const configs = buildConfigs({ models, efforts, tiers });
  const project = projectDir(options, repo);
  const found = otherSetup(project);
  if (found.length) {
    fail(
      `agents --bundled would replace the setup of another agents run in ${refusalField(project)}: ${found.join('; ')}; give agents --bundled a --project of its own, or remove that setup with prepare.mjs clean --project ${shellQuote(project)}`,
    );
  }
  const ompVersion = ompVersionCheck({ run, cwd: project });
  if (ompVersion !== BUNDLED_OMP_VERSION) {
    const installed = refusalField(ompVersion);
    fail(
      `omp ${installed} is installed, but ${BUNDLED_DIR} holds the bundled agents of omp ${BUNDLED_OMP_VERSION}; run agents --bundled with omp ${BUNDLED_OMP_VERSION}, or vendor the agents of omp ${installed} as SOURCE.md in that folder tells`,
    );
  }
  checkModelEfforts(configs, { run, cwd: project });
  const sources = Object.entries(BUNDLED_AGENTS).map(([role, name]) => {
    const file = path.join(BUNDLED_DIR, name);
    if (!fs.existsSync(file)) fail(`${file} is missing; restore the vendored agents of omp ${BUNDLED_OMP_VERSION}`);
    return { role, text: bundledSource(fs.readFileSync(file, 'utf8'), file) };
  });
  const agentFiles = [];
  const overrides = {};
  for (const config of configs) {
    for (const { role, text } of sources) {
      const name = agentName(BUNDLED, role, config.name);
      agentFiles.push([name, renderAgent(text, { name, model: config.model, effort: config.effort })]);
      if (config.tier !== null) overrides[name] = config.tier;
    }
  }
  const agentDir = path.join(project, AGENT_DIR);
  removeGenerated(project);
  fs.mkdirSync(agentDir, { recursive: true });
  for (const [name, text] of agentFiles) fs.writeFileSync(path.join(agentDir, `${name}.md`), text);
  writeJson(path.join(agentDir, CONFIGS_FILE), { configs, bundled: { ompVersion: BUNDLED_OMP_VERSION }, ompVersion });
  const names = configs.map((config) => config.name).join(', ');
  say(`wrote ${agentFiles.length} bundled agent files of omp ${BUNDLED_OMP_VERSION} to ${agentDir} for ${names}`);
  writeTierOverrides(project, overrides);
  checkProjectSettings(project, overrides, { run });
}

// Writes the agent files of the configurations, the fixer, and the manager, the list of configurations, and the tier
// overrides (see writeTierOverrides), after the omp preflight: the omp version (see ompVersionCheck) and the efforts of
// each model (see checkModelEfforts) before the first file changes, and the merged omp settings of the project (see
// checkProjectSettings) after the write. `run` runs omp (see runOmp). With `bundled`, it writes the bundled agents
// instead (see prepareBundledAgents).
export function prepareAgents(options, repo, { run = runOmp } = {}) {
  if (options.bundled) return prepareBundledAgents(options, repo, { run });
  if (!options['baseline-ref']) fail('agents needs --baseline-ref <git ref of the last release>');
  if (!options.efforts) fail('agents needs --efforts <list>, for example --efforts low,medium,high,xhigh');
  const models = parseModels(options.model);
  const efforts = parseList(options.efforts, '--efforts', EFFORT_LEVELS);
  const tiers = parseTiers(options.tiers);
  const configs = buildConfigs({ models, efforts, tiers });
  const fixer = parseHelper(options, 'fixer', FIXER_DEFAULTS);
  const manager = parseHelper(options, 'manager', fixer);
  const project = projectDir(options, repo);
  const ompVersion = ompVersionCheck({ run, cwd: project });
  checkModelEfforts([...configs, fixer, manager], { run, cwd: project });
  let baselineDir;
  if (options['baseline-dir']) baselineDir = path.resolve(options['baseline-dir']);
  else if (options.out) baselineDir = path.resolve(options.out, '..', 'baseline-plugin');
  else fail('agents needs --out <workspace dir> or --baseline-dir <dir> for the baseline plugin copy');

  // The checks of the variants and the self-review roots come before the first file changes.
  const variants = parseVariants(options, repo, baselineDir);
  const configNames = configs.map((config) => config.name);
  const roots = parseSelfReviewRoots(options, repo, { baselineDir, variants, configNames });
  const sha = resolveCommit(repo, options['baseline-ref'], '--baseline-ref');
  const candidateDiff = options['candidate-contract-overlay']
    ? candidateContractOverlay(repo, sha, options['baseline-ref'])
    : undefined;
  const baselineLayout = layoutAt(repo, sha);
  const sources = [];
  for (const role of ['code', 'plan']) {
    const source = `${baselineLayout.reviewerRoot}/agents/${role}-reviewer.md`;
    const blob = runGit(repo, ['cat-file', 'blob', `${sha}:${source}`]);
    if (blob.status !== 0) fail(`${source} does not exist at ${options['baseline-ref']}`);
    const candidateRoot = path.join(repo, ...WORKTREE_LAYOUT.reviewerRoot.split('/'));
    sources.push(
      { side: 'baseline', role, text: blob.stdout.toString(), pluginRoot: baselineDir },
      {
        side: 'candidate',
        role,
        text: fs.readFileSync(path.join(candidateRoot, 'agents', `${role}-reviewer.md`), 'utf8'),
        pluginRoot: candidateRoot,
      },
    );
  }
  for (const variant of variants) {
    sources.push({ side: variantSide(variant), role: 'plan', text: variant.text, pluginRoot: variant.dir });
  }
  // The plugin copies: the baseline, each variant, and each self-review root at a ref.
  const copies = [
    { role: 'baseline', sha, dir: baselineDir, pluginPath: baselineLayout.reviewerRoot },
    ...variants.map((variant) => ({
      role: 'variant',
      sha: variant.sha,
      dir: variant.dir,
      pluginPath: layoutAt(repo, variant.sha).reviewerRoot,
    })),
    ...roots
      .filter((root) => root.sha)
      .map((root) => ({
        role: 'selfreview',
        sha: root.sha,
        dir: root.dir,
        pluginPath: layoutAt(repo, root.sha).selfReviewRoot,
      })),
  ];
  for (const copy of copies) checkPluginCopy(copy);

  // Every agent renders before a plugin copy or a generated file changes, so an agent that does not render leaves the
  // previous setup as it was.
  const agentFiles = [];
  const overrides = {};
  const agentDir = path.join(project, AGENT_DIR);
  for (const config of configs) {
    for (const { side, role, text, pluginRoot } of sources) {
      const name = agentName(side, role, config.name);
      const agent = renderAgent(text, { name, model: config.model, effort: config.effort, pluginRoot });
      agentFiles.push([name, agent]);
      if (config.tier !== null) overrides[name] = config.tier;
    }
    // Each self-review agent gets the model, effort, and tier of the reviewer agents of its configuration: the default
    // agent, which loads the skills through `skill://` URIs, and one agent per self-review root.
    for (const root of [null, ...roots]) {
      const selfReview = selfReviewAgent(config.name, root?.name);
      const selfReviewFile = path.join(agentDir, `${selfReview}.md`);
      const selfReviewText = renderAgent(selfReviewSource(selfReview, selfReviewFile, root?.skills), {
        name: selfReview,
        model: config.model,
        effort: config.effort,
      });
      agentFiles.push([selfReview, selfReviewText]);
      if (config.tier !== null) overrides[selfReview] = config.tier;
    }
  }
  const helpers = [
    { label: 'fixer', agentFile: FIXER_AGENT, source: FIXER_SOURCE, setting: fixer },
    { label: 'manager', agentFile: MANAGER_AGENT, source: MANAGER_SOURCE, setting: manager },
  ];
  for (const { agentFile, source, setting } of helpers) {
    const text = renderAgent(source, { name: agentFile, model: setting.model, effort: setting.effort });
    agentFiles.push([agentFile, text]);
    if (setting.tier !== null) overrides[agentFile] = setting.tier;
  }
  for (const copy of copies) extractPlugin(repo, copy);
  for (const variant of variants) {
    const modes = variant.delta ? 'full and delta mode' : 'full mode only';
    const overlay = variant.contractDiff ? ', contract overlay' : '';
    const commit = variant.sha.slice(0, 12);
    say(`variant ${variant.name}: ${variant.ref} at ${commit}, ${modes}${overlay}, in ${variant.dir}`);
  }
  for (const root of roots) {
    const origin = root.sha ? `${refusalField(root.source)} at ${root.sha.slice(0, 12)}` : 'the working tree';
    say(`self-review root ${root.name}: ${origin}, in ${root.dir}`);
  }
  say(`baseline ${options['baseline-ref']} at ${sha.slice(0, 12)}: ${baselineLayout.name} layout, in ${refusalField(baselineDir)}`);
  removeGenerated(project);
  fs.mkdirSync(agentDir, { recursive: true });
  for (const [name, text] of agentFiles) fs.writeFileSync(path.join(agentDir, `${name}.md`), text);
  const variantList = variants.map(({ name, ref, sha: commit, delta, contractDiff: diff }) => ({
    name,
    ref,
    sha: commit,
    delta,
    ...(diff && { contractDiff: diff }),
  }));
  writeJson(path.join(agentDir, CONFIGS_FILE), {
    configs,
    fixer,
    manager,
    variants: variantList,
    selfReviewRoots: roots,
    ...(candidateDiff && { candidateContractDiff: candidateDiff }),
    ompVersion,
  });
  const names = configs.map((config) => config.name).join(', ');
  const perConfig = sources.length + 1 + roots.length;
  say(`wrote ${configs.length * perConfig} agent files to ${agentDir} for ${names}`);
  // A model in no tier family drops the --tiers list. The line makes that visible.
  for (const model of models.filter((item) => familyTiers(item) === null)) {
    const dropped = `--tiers ${tiers.join(',')} does not apply to it`;
    const families = Object.keys(TIER_FAMILIES).join(', ');
    say(
      `${model} gets the tier null: omp sets a service tier only for a model of a tier family (${families}), so ${dropped}`,
    );
  }
  for (const { label, agentFile, setting } of helpers) {
    const tier = setting.tier === null ? '' : `, tier ${setting.tier}`;
    say(`wrote the ${label} agent ${agentFile}: ${setting.model}, effort ${setting.effort}${tier}`);
  }
  writeTierOverrides(project, overrides);
  checkProjectSettings(project, overrides, { run });
}

// One run per configuration: the candidate code agent of the configuration gets a short task, so its transcript
// shows the model, the effort, and the served tier at little cost. The task names the run folder, because
// `score.mjs transcripts` takes only a transcript whose task names a path in the case folder. The probe changes no
// file, so its full.diff is empty: `transcripts` reads full.diff for the read scope of a code run. The manager has one
// setting for every configuration, so the run of the first configuration also gets one manager prompt with the same
// task, and its meta.json records the manager setting as `managerConfig`. Each meta.json also records the reviewer
// that the run expects (`expectedReviewers`), before its prompt, so `score.mjs settings` checks that reviewer also when
// its prompt or transcript is missing. The omp version check (see ompVersionCheck) runs first; `run` runs omp (see
// runOmp).
export function prepareProbe(options, repo, { run = runOmp } = {}) {
  if (!options.out) fail('probe needs --out <workspace dir>');
  ompVersionCheck({ run, cwd: projectDir(options, repo) });
  const { configs, manager, bundled } = selectConfigs(options, repo);
  if (bundled) fail('probe runs the candidate code agent, and a project of agents --bundled has only the bundled agents');
  const caseDir = path.join(path.resolve(options.out), PROBE_CASE.id);
  if (fs.existsSync(caseDir)) fail(`${caseDir} exists; remove it or choose another --out`);
  writeJson(path.join(caseDir, 'case.json'), PROBE_CASE);
  fs.writeFileSync(path.join(caseDir, 'full.diff'), '');
  const task = (agent, dir) => `agent: ${agent}\n\n${PROBE_TASK}\n\nRun folder: ${dir}\n`;
  const runDir = (config) => path.join(caseDir, armFolder(PROBE_ARM, config.name), 'run-1');
  writeRuns(
    configs.map((config, index) => {
      const agent = armAgent('code', ARMS.code[PROBE_ARM].side, config.name);
      const expected = { config, expectedReviewers: [PROBE_REVIEWER] };
      const meta = index === 0 && manager ? { ...expected, managerConfig: manager } : expected;
      return { dir: runDir(config), meta, prompts: [{ reviewer: PROBE_REVIEWER, text: task(agent, runDir(config)) }] };
    }),
  );
  if (manager) {
    const managerDir = path.join(runDir(configs[0]), MANAGER_DIR);
    fs.mkdirSync(managerDir, { recursive: true });
    fs.writeFileSync(path.join(managerDir, `${MANAGER_NAME}.txt`), task(MANAGER_AGENT, runDir(configs[0])));
  }
  const managerNote = manager ? `, and one manager prompt in ${armFolder(PROBE_ARM, configs[0].name)}` : '';
  say(`prepared ${caseDir}: one prompt for each of ${configs.map((config) => config.name).join(', ')}${managerNote}`);
  say(DISPATCH_NOTE);
}

const PROJECT_OPTION = { project: { type: 'string' } };

const COMMANDS = {
  case: {
    run: prepareCase,
    options: {
      case: { type: 'string' },
      arms: { type: 'string' },
      runs: { type: 'string' },
      out: { type: 'string' },
      configs: { type: 'string' },
      keys: { type: 'string' },
      loop: { type: 'boolean' },
      extend: { type: 'boolean' },
      sequential: { type: 'boolean' },
      ...PROJECT_OPTION,
    },
  },
  pin: { run: preparePin, options: { case: { type: 'string' } } },
  loop: {
    run: prepareLoop,
    options: {
      run: { type: 'string' },
      cases: { type: 'string' },
      keys: { type: 'string' },
      'fixer-patch': { type: 'string' },
    },
  },
  agents: {
    run: prepareAgents,
    options: {
      bundled: { type: 'boolean' },
      'baseline-ref': { type: 'string' },
      model: { type: 'string' },
      efforts: { type: 'string' },
      tiers: { type: 'string' },
      variants: { type: 'string' },
      'full-only': { type: 'string' },
      'contract-overlay': { type: 'string' },
      'candidate-contract-overlay': { type: 'boolean' },
      'fixer-model': { type: 'string' },
      'fixer-effort': { type: 'string' },
      'fixer-tier': { type: 'string' },
      'manager-model': { type: 'string' },
      'manager-effort': { type: 'string' },
      'manager-tier': { type: 'string' },
      'self-review-roots': { type: 'string' },
      out: { type: 'string' },
      'baseline-dir': { type: 'string' },
      ...PROJECT_OPTION,
    },
  },
  manager: { run: prepareManager, options: { ws: { type: 'string' } } },
  'sequential-plan': {
    run: sequentialPlan,
    // The PATH_OPTIONS of the command whose value is a comma list of paths.
    pathLists: ['cases'],
    options: {
      cases: { type: 'string' },
      reference: { type: 'string' },
      candidates: { type: 'string' },
      looks: { type: 'string' },
      out: { type: 'string' },
      ...PROJECT_OPTION,
    },
  },
  probe: {
    run: prepareProbe,
    options: { out: { type: 'string' }, configs: { type: 'string' }, ...PROJECT_OPTION },
  },
  clean: { run: (options, repo) => removeGenerated(projectDir(options, repo)), options: PROJECT_OPTION },
};

const USAGE = `usage:
  prepare.mjs agents --baseline-ref <git-ref> --model <m>[,<m>...] --efforts <list> [--tiers <list>]
                     [--variants <name>=<git-ref>[,...] [--full-only <name,...>] [--contract-overlay <name,...>]]
                     [--candidate-contract-overlay] [--self-review-roots <name>=<git-ref>|<name>=worktree[,...]]
                     [--fixer-model <m>] [--fixer-effort <e>] [--fixer-tier <t>]
                     [--manager-model <m>] [--manager-effort <e>] [--manager-tier <t>]
                     [--project <dir>] (--out <ws> | --baseline-dir <dir>)
  prepare.mjs agents --bundled --model <m>[,<m>...] --efforts <list> [--tiers <list>] --project <dir>
  prepare.mjs sequential-plan --cases <case.json,...> --reference <arm>@<config> --candidates <arm>@<config>[,...]
                   --looks <1,...,k> --out <ws> [--project <dir>]
  prepare.mjs case --case <case.json> --arms <list> (--runs <k> | --sequential) --out <ws> [--configs <list>]
                   [--keys <dir>] [--loop] [--extend] [--project <dir>]
  prepare.mjs loop --run <ws>/<case>/<arm>-<config>/run-<k> --cases <dir> [--keys <dir>] [--fixer-patch <file>]
  prepare.mjs pin --case <case.json>
  prepare.mjs manager --ws <ws>
  prepare.mjs probe --out <ws> [--configs <list>] [--project <dir>]
  prepare.mjs clean [--project <dir>]`;

function main(argv) {
  const [name, ...args] = argv;
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : fail(USAGE.split('\n'));
  let values;
  try {
    ({ values } = parseArgs({ args, options: command.options, strict: true, allowPositionals: false }));
  } catch (error) {
    fail([error.message, ...USAGE.split('\n')]);
  }
  requirePlainPath('the script path', SCRIPT_PATH);
  // A comma list of paths of the command (pathLists) by member, which the command reads trimmed, and each other path
  // whole, since a comma can be part of a path.
  for (const option of PATH_OPTIONS) {
    const value = values[option];
    if (typeof value !== 'string') continue;
    if (!command.pathLists?.includes(option)) requirePlainPath(`--${option}`, value);
    else for (const member of value.split(',')) requirePlainPath(`--${option}`, member, member.trim());
  }
  command.run(values, repoRoot());
}

// The options of prepare.mjs whose value is a path, or a comma list of paths where a command lists it in pathLists.
const PATH_OPTIONS = ['baseline-dir', 'case', 'cases', 'fixer-patch', 'keys', 'out', 'project', 'run', 'ws'];

// Stops on a path argument that holds a control or bidi character (score.mjs hasDisplayControl), as the operator wrote
// it (`raw`), which path.resolve can change with `..`, or as the command uses it (`used`, resolved), which can add a
// working folder with such a character: the display sink shows such a character as an escape, so a recovery command
// that names the path, such as the `pin` command of a case, would name another file. So every path that a stop names
// below an accepted path argument is free of these characters, but for the names that the scripts read from the
// folders, which the stops show as fields.
function requirePlainPath(label, raw, used = raw) {
  for (const shown of [raw, path.resolve(used)]) {
    if (hasDisplayControl(shown)) {
      fail(
        `${label} ${refusalField(shown)} holds a control or bidi character, so no command can name it as printed; move it to a path without one`,
      );
    }
  }
}

function isEntryPoint() {
  try {
    return fs.realpathSync(process.argv[1] ?? '') === SCRIPT_PATH;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // An ordinary stop prints its lines through the display sink and no stack: a UsageError of this script, and the
    // plain Error with which omp.mjs and score.mjs refuse. Another error, such as the TypeError of a bug, keeps the
    // report of the runtime.
    if (!(error instanceof UsageError) && error?.constructor !== Error) throw error;
    const [first, ...rest] = error.lines ?? [error.message];
    warn([`prepare.mjs: ${first}`, ...rest]);
    process.exit(1);
  }
}
