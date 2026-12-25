#!/usr/bin/env bun
// Scores review benchmark runs. `findings` parses the returned review blocks and removes the judge answers of each
// finding whose text changed or that is gone, `pairs` builds the judge input, `report` turns the judgments, the run
// metadata, and the manager verdicts into recall, cost, configuration or arm tables, the exact tests of the wrong and
// unknown findings, the batch drift, the sequential looks, the stage and control tables, and the self-review lead,
// `power` gives the noise of an A/A workspace, the neutral-data limit, the corpus cases per reviewer, and a simulated
// sample size of a decision, `corpus` gives the cases with known defects of a corpus per reviewer and split without a
// workspace, `sample` picks the answers of the second judge,
// `transcripts` fills the run metadata, the read scope, and the read coverage of each reviewer from omp subagent
// transcripts, and `names` prints the dispatch name of every prompt that the operator still dispatches (a fixer prompt
// only until its patch exists, a manager prompt only until its verdict file exists). `loadJudgments`, `fixPlan`, and
// `loopEnds` give the judge's answers and the fix step of a review loop to `prepare.mjs loop`.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePlan } from '../../../../cli/src/plan/records.ts';
import { parseReviewComment, ratedPlanFinding } from '../../../../cli/src/plan/reviews.ts';
import { extractFrontmatter, parseFrontmatter } from '../../../../cli/src/skills/frontmatter.ts';
import {
  ABORTED_STOP_REASON,
  EXCLUSION_PREFIX,
  EXCLUSION_TOOLS,
  GREP_TOOL,
  INSTALLED_SKILL_ROOTS,
  OMP_DOCS_SCHEME,
  ompPins,
  PATH_LIST_TOOLS,
  READ_TOOL,
  REPLY_TOOL,
  RUNTIME_VERSION_PATH,
  SEARCH_TOOLS,
  SKILL_SCHEME,
  SPILL_SCHEMES,
  TOKEN_FIELDS,
  TRANSCRIPT_RECORDS,
  URL_SEARCH_DIR,
  verifiedPinAdvice,
  WEB_SEARCH_TOOL,
  tierFamily,
} from './omp.mjs';
import { codeFindingFields, codeFindingLine, normalizeFile, parseLocator, splitFields } from './locator.mjs';

export { parseLocator };

const USAGE =
  'usage: score.mjs findings <ws> | pairs <ws> --cases <cases-dir> [--keys <keys-dir>] | report <ws> [--keys <keys-dir>] [--configs <name,...> | --arms <folder,...>] [--reference <column>] [--margin <per 50 known>] [--sequential] [--lead <folder,...> --lead-ref <folder>] [--out <file>] | power <ws> [--keys <keys-dir>] [--arms <folder>,<folder>] [--margins <per 50 known,...>] [--cases <cases-dir>] [--reviewer <code-reviewer|plan-reviewer>] [--split <dev|heldout>] | corpus --cases <cases-dir> [--keys <keys-dir>] | sample <ws> [--seed <n>] | transcripts <ws> --omp-sessions <dir> | settings <ws> | names <ws>';
const CASE_KINDS = new Set(['code', 'code-delta', 'plan', 'plan-delta']);
const REVIEWER_ORDER = ['full', 'correctness', 'spec-and-tests', 'text-and-safety', 'delta', 'plan'];
const RUN_DIR = /^run-(\d+)$/;
const ROUND_DIR = /^round-([1-9]\d*)$/;
const PLAN_FINDING = /^\s*[-*+]\s+(?:\*\*|`)?(goal_fit|research_gap|security_risk)(?:\*\*|`)?(?=[\s:]|$)\s*:?\s*(.*)$/i;
const MATCH_VERDICTS = new Set(['match', 'no', 'unknown']);
const RATINGS = new Set(['valid', 'wrong', 'unknown']);
const QUALITIES = new Set(['defect', 'plausible', 'nit']);
// A round is as bad as its worst block, the rule that the plan helper applies to a comment with several blocks.
const VERDICT_RANK = { pass: 0, repair: 1, 'fixes-required': 1, blocked: 2 };
// The verdicts of a block that holds a review. A block without one of them (`missing`, `unreadable`, or `blocked`)
// holds no review, so its run is invalid (see invalidReasons).
const REVIEW_VERDICTS = new Set(['pass', 'repair', 'fixes-required']);
// The base-instructions folder of a code review (`prepare.mjs` writeBaseInstructions): the instruction files of the
// merge base and their MANIFEST, in the case folder and in each later round folder of a loop.
export const BASE_INSTRUCTIONS = 'base-instructions';
// The input folders of a case folder, which hold no arm.
const CASE_INPUTS = new Set(['snapshot', BASE_INSTRUCTIONS]);
// Read scope (see readScope). In each input folder of a run, a reviewer may read these folders and files and the
// `*.diff` files.
const INPUT_FOLDERS = ['snapshot', 'prompts', BASE_INSTRUCTIONS];
const INPUT_FILES = new Set(['plan.md', 'previous-review.md', 'rejection.md']);
// The prompt of a bundled reviewer (prepare.mjs buildBundledPrompt) names only the snapshot root and the full diff of
// the case folder, and forbids every skill read, so these are its only inputs.
const BUNDLED_INPUT_FOLDERS = ['snapshot'];
const BUNDLED_INPUT_FILES = new Set(['full.diff']);
// The copy of the plan contract in the run folder of a variant with a contract overlay (`prepare.mjs case`). The prompt
// of the run names it as the plan contract, so it is an input of that run and of no other run.
export const CONTRACT_COPY = 'plan-contract.md';
export const CONTRACT_PARTS = ['contract-landing.md', 'contract-grants.md'];
// The own skill folder of a reviewer of a plugin root has one of these names.
const REVIEWER_SKILLS = new Set(['code-reviewer', 'plan-reviewer']);
// A reviewer may read these skills through a `skill://` URI or in an installed plugin copy as optional instructions.
// Both resolve to the installed version of the skill. For a reviewer skill, that version can be another version than
// the one of the arm, so the reviewer skills are not in the list. The self-review agent loads these skills as its own
// instructions.
const ALLOWED_SKILLS = new Set(['code-review', 'code-clarity']);
// The keys of the plan contract files, and such a file of a plugin root under its `skills/` folder.
const contractFileKey = (file) => `plan-manager/references/${file}`;
const CONTRACT_KEYS = [CONTRACT_COPY, ...CONTRACT_PARTS].map(contractFileKey);
const PLAN_CONTRACT = new RegExp(`^(?:[^/]+/)?(${CONTRACT_KEYS.join('|').replaceAll('.', '\\.')})$`);
// A path under the folder of a skill in an installed plugin copy (see omp.mjs INSTALLED_SKILL_ROOTS), with its path
// from the skill folder name on. An allowed skill can sit in a category folder of an old plugin cache copy. A
// `skill://` URI can resolve to this copy.
const INSTALLED_ROOT = `(?:${INSTALLED_SKILL_ROOTS.join('|')})`;
const INSTALLED_ALLOWED_SKILL = new RegExp(
  `${INSTALLED_ROOT}(?:[^/]+/)??((?:${[...ALLOWED_SKILLS].join('|')})(?:/.*)?)$`,
);
const INSTALLED_SKILL = new RegExp(`${INSTALLED_ROOT}([^/]+(?:/.*)?)$`);
// The live folder of this benchmark skill, as this module finds it and after its symbolic links resolve, and its skill
// name. It holds the answer keys of the cases (`cases/`), so the read scope refuses every read in it and every
// `skill://` read of the skill (see localPathAllowed and skillReadAllowed).
const BENCHMARK_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BENCHMARK_DIRS = [...new Set([BENCHMARK_DIR, fs.realpathSync(BENCHMARK_DIR)])];
const BENCHMARK_SKILL = path.basename(BENCHMARK_DIR);
// The plugin layouts of the reviewer agents, the self-review skills, and the plan contract in a tree of this
// repository. `kit` is the layout of docks-kit, with one plugin root for all of them; `legacy` is the layout of the old
// docks tree, whose refs (`plan-lifecycle--v*`, `docks--v*`) hold the variant patches and the recorded baselines. The
// working tree has the `kit` layout, and prepare.mjs layoutAt picks the layout of a commit. `changedRoot` gives the
// segments of a plugin root in a changed path for the case-change rule (see changedPathKeys); `*` stands for any one
// segment.
export const PLUGIN_LAYOUTS = {
  kit: {
    name: 'kit',
    reviewerRoot: 'SoT/.omp/plugin',
    selfReviewRoot: 'SoT/.omp/plugin',
    changedRoot: ['SoT', '.omp', 'plugin'],
  },
  legacy: {
    name: 'legacy',
    reviewerRoot: 'plugins/plan-lifecycle',
    selfReviewRoot: 'plugins/docks',
    changedRoot: ['plugins', '*'],
  },
};
// The lines of a diff header that name a changed path: `diff --git a/<path> b/<path>` and `+++ b/<path>`.
const DIFF_GIT = 'diff --git ';
const DIFF_NEW = '+++ b/';
const CHANGED_FILES_HINT = '; the read scope compares the reads of the reviewer with the files that the case changes';
// When no file or folder has a path, omp can read the path as a list of paths (omp://tools/read.md, Flow step 7; the
// recovery of a delimited path list in packages/coding-agent/src/tools/path-utils.ts of omp 18.12). It splits the path
// between delimiters outside `{}` and not after a backslash, and takes the first of these splits that it can: on `;`;
// on `,` when some part exists; on white space when each part exists; on all three delimiters when each part exists.
// A part exists when the folder before its first glob segment exists, or when the part is an internal URI. An http,
// https, or internal URI is a list only on `;`, and only when each part is a URI. See readLists.
const LIST_SPLITS = [
  { delimiter: /;/, existing: 'none' },
  { delimiter: /,/, existing: 'some' },
  { delimiter: /\s/, existing: 'all' },
  { delimiter: /[;,\s]/, existing: 'all' },
];
const ANY_DELIMITER = /[;,\s]/;
const URI_DELIMITER = /;/;
// The note of a list read for each path that omp could not read: `Could not read <path>: <reason>`.
const UNREAD_NOTE = 'Could not read ';
// A web search has a `query`, not a path. A query that targets the benchmark repository can find its pages. Outside
// its `-site:` tokens (exclusions), a query targets it when it names the repository, or when it names the owner
// without a repository and no exclusion removes the repository or its owner: the owner alone or the owner and the
// word `docks` can find its pages. The URLs that the result of a search cites show the pages that the reviewer saw
// (see webPageAllowed). The search tool, the tools that search the working directory without a path, and the tools
// whose path is a `;`-separated list of targets come from omp.mjs. The path of every other tool, for example `read`
// and `find`, is one target, which can hold a `;`.
const SITE_EXCLUSION = /(?:^|\s)-site:(\S+)/gi;
const OWNER_MENTION = /docksdocks(?:\/([\w.-]+))?/gi;
const RESULT_URL = /https?:\/\/[^\s<>()[\]{}"'`]+/g;
// The JSON query selector of an omp read of a local file (`omp://tools/read.md`), for example `config.json?q=.suites`.
const JSON_QUERY_SELECTOR = /\?q=.*$/s;
const URI_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
const WEB_SCHEMES = new Set(['http', 'https']);
// The selector of a read at the end of an internal URI, for example `:1-260` or `:23-54:raw`. A local path splits its
// selector as omp splits it (see ompTargetPath).
const READ_SELECTOR = /(?::[^:/]*)+$/;
// A read selector as omp parses it (omp://tools/read.md, Selector grammar): `:raw`, `:img`, `:conflicts`, or line
// ranges (`:N`, `:LN`, `:N-`, `:N..`, `:A-B`, `:A..B`, `:A+C`, `:-N`, and comma lists of these, with or without a
// colon after each comma), alone or with `:raw` before or after them.
const LINE_RANGE = String.raw`(?:L?\d+(?:(?:-|\.\.)(?:L?\d+)?|\+L?\d+)?|-\d+)`;
const LINE_RANGES = `${LINE_RANGE}(?:,:?${LINE_RANGE})*`;
const OMP_SELECTOR = new RegExp(`:(?:raw|img|conflicts|${LINE_RANGES}(?::raw)?|raw:${LINE_RANGES})$`, 'i');
// The selector grammar of the grep of a web URL from omp 19.4.1 on (E6 of plan #399): the line range
// chunk of tools/line-ranges.ts (LINE_RANGE_CHUNK_SOURCE), and the selector chunks of splitPathAndSel in
// tools/details/read.ts, which peels only a chunk that ends in a digit, a dot, or a dash (so `:5+` stays in the path).
// See grepPage.
const OMP_RANGE_CHUNK = String.raw`L?(\d+)(?:(\.\.|[-+])L?(\d+)?)?`;
const OMP_RANGE_CHUNK_RE = new RegExp(`^${OMP_RANGE_CHUNK}$`, 'i');
const OMP_LIST_CHUNK = String.raw`(?:L?\d+(?:(?:\.\.|[-+])L?\d*)?(?<=[\d.-])|-\d+)`;
const OMP_RANGE_LIST = `${OMP_LIST_CHUNK}(?:,${OMP_LIST_CHUNK})*`;
const OMP_FILE_SELECTOR_RE = new RegExp(`^(?:${OMP_RANGE_LIST}|raw|conflicts|img)$`, 'i');
const OMP_RANGE_ONLY_RE = new RegExp(`^(?:${OMP_RANGE_LIST})$`, 'i');
const OMP_RAW_RE = /^raw$/i;
const OMP_BARE_LINE_RE = /^\d+$/;
const OMP_RAW_CHUNK = `(?:raw:)?${OMP_LIST_CHUNK}(?::raw)?`;
const OMP_PER_CHUNK_RAW_RE = new RegExp(`:(${OMP_RAW_CHUNK}(?:,${OMP_RAW_CHUNK})+)$`, 'i');
// The extension of a cache file of omp (materializeReadUrlToFile of tools/fetch.ts): the lowercase extension of the
// page, `.tar.gz` whole, when it has this form, else `.txt`.
const OMP_CACHE_SUFFIX = /^\.[a-z0-9][a-z0-9+.-]{0,15}$/;
// The glob characters of a path (GLOB_PATH_CHARS of omp 19.4.1 tools/path-utils.ts).
const OMP_GLOB_CHARS = /[*?[{]/;
// A part of a line selector of omp without its `L` prefixes: `-N` (group 1), `A+C` (groups 2 and 3), `A-B` or `A..B`
// (groups 4 and 5), `A-` or `A..` (group 4 only), and `A` (group 6).
const LINE_PART = /^(?:-(\d+)|(\d+)\+(\d+)|(\d+)(?:-|\.\.)(\d+)?|(\d+))$/;
// The read selector grammar of omp 19.0.0 for a local path (splitPathAndSel in packages/tui/src/tools/read.ts and
// LINE_RANGE_CHUNK_SOURCE in packages/tui/src/tools/line-ranges.ts): line range chunks (`N`, `LN`, `N-`, `N..`, `A-B`,
// `A..B`, `A+C`) that end in a digit, a dot, or a dash, tails (`-N`), comma lists of these, `raw`, `conflicts`, and
// `img`.
const SPLIT_RANGE_CHUNK = String.raw`L?\d+(?:(?:\.\.|[-+])L?(?:\d+)?)?(?<=[\d.-])`;
const SPLIT_LIST_CHUNK = String.raw`(?:${SPLIT_RANGE_CHUNK}|-\d+)`;
const SPLIT_RANGE_LIST = `${SPLIT_LIST_CHUNK}(?:,${SPLIT_LIST_CHUNK})*`;
const SPLIT_SELECTOR = new RegExp(`^(?:${SPLIT_RANGE_LIST}|raw|conflicts|img)$`, 'i');
const SPLIT_RANGES_ONLY = new RegExp(`^(?:${SPLIT_RANGE_LIST})$`, 'i');
const SPLIT_RAW_ONLY = /^raw$/i;
const SPLIT_BARE_LINE = /^\d+$/;
const SPLIT_RAW_CHUNK = `(?:raw:)?${SPLIT_LIST_CHUNK}(?::raw)?`;
const SPLIT_PER_CHUNK_RAW = new RegExp(`:(${SPLIT_RAW_CHUNK}(?:,${SPLIT_RAW_CHUNK})+)$`, 'i');
// The own diff of a reviewer (see ownDiffFile) comes from its name. A self-review lens has the name of its lens after
// this prefix (see prepare.mjs ARMS).
const PANEL_LENSES = new Set(['correctness', 'spec-and-tests', 'text-and-safety']);
const SELF_REVIEW = 'self-review';
const GLOB_CHARACTER = /[*?[{]/;
// Hosts whose paths start with the owner and the name of a repository.
const GITHUB_WEB_HOSTS = new Set(['github.com', 'www.github.com']);
const REPOSITORY_HOSTS = new Set([...GITHUB_WEB_HOSTS, 'raw.githubusercontent.com']);
// The benchmark repository, as GitHub names it: its current name; its name before the rename, which GitHub redirects
// to the current name; and DocksDocks/public, a separate repository that holds an earlier history of the kit, so its
// pages also show the code of the cases without their seeds and with the fixes of their defects. prepare.mjs names
// all three in the reviewer and manager prompts.
export const BENCHMARK_REPOSITORY_NAMES = {
  current: 'DocksDocks/docks-kit',
  former: 'DocksDocks/docks',
  public: 'DocksDocks/public',
};
// The owner of the benchmark repository in lower case, and each repository name in lower case, also with the `.git`
// suffix of a clone URL, mapped to its repository: the current and the former name are one repository (`kit`), and
// the public repository is another (`public`). A web search leaves the benchmark repository only when it excludes
// both repositories (see targetsBenchmark).
const repositoryPart = (full) => full.split('/')[1].toLowerCase();
const BENCHMARK_REPOSITORY = {
  owner: BENCHMARK_REPOSITORY_NAMES.current.split('/')[0].toLowerCase(),
  repositories: new Map(
    Object.entries(BENCHMARK_REPOSITORY_NAMES).flatMap(([key, full]) => {
      const repository = key === 'public' ? 'public' : 'kit';
      const name = repositoryPart(full);
      return [
        [name, repository],
        [`${name}.git`, repository],
      ];
    }),
  ),
};
// An invalid-run reason names this many outside targets, then the count of the others.
const LISTED_READS = 3;
// The instruction paths of an agent text are absolute paths. A path in backticks or quotes ends only at the closing
// quote of the same kind, so it can hold spaces and the other quote characters in any segment, for example a plugin
// root under `Team's review runs` or a category folder `skills/team's/` (group 2). A bare path starts at the start of
// the text or after white space, a quote, or an opening bracket, and ends at the first white space or quote (group 3);
// the sentence marks at its end are no part of it. instructionPaths reads each path whole, and the readers below then
// match the path of a skill or an agent file at its end. prepare.mjs reads reviewer skill paths only through
// reviewerSkillPaths, so `agents` and the read scope read an agent text the same way.
const INSTRUCTION_PATH = /([\x60'"])(\/(?:(?!\1)[^\r\n])*)\1|(?<=^|[\s\x60'"(<[])(\/[^\s\x60'"]*)/g;
const BARE_PATH_END = /[.,;:!?)\]>]+$/;
function instructionPaths(text) {
  return Array.from(text.matchAll(INSTRUCTION_PATH), (match) => match[2] ?? match[3].replace(BARE_PATH_END, ''));
}
// The path `<plugin root>/skills/[<folder>/]code-reviewer/SKILL.md` (or plan-reviewer): group 1 is the plugin root and
// group 2 the skill file below it.
const REVIEWER_SKILL_PATH = /^(\/.*?)\/(skills\/(?:[^/]+\/)?(?:code|plan)-reviewer\/SKILL\.md)$/;
// The name of the self-review agent of a configuration starts with this prefix (see prepare.mjs selfReviewAgent).
export const SELF_REVIEW_AGENT_PREFIX = 'review-bench-selfreview-';
// The path `<project>/.omp/agents/<self-review agent>.md`. The self-review agent has no plugin root, so its text names
// its own agent file.
const SELF_REVIEW_AGENT_PATH = new RegExp(String.raw`\/\.omp\/agents\/${SELF_REVIEW_AGENT_PREFIX}[^/]+\.md$`);
// The path `<self-review root>/skills/[<folder>/]code-review/SKILL.md` (or code-clarity) in the text of the
// self-review agent of a self-review root (`prepare.mjs agents --self-review-roots`): group 1 is the root.
const SELF_REVIEW_SKILL_PATH = /^(\/.*?)\/skills\/(?:[^/]+\/)?(?:code-review|code-clarity)\/SKILL\.md$/;

// The reviewer skill paths of an agent text, in text order: `{ root, skill }` for each absolute path
// `<root>/skills/[<folder>/]code-reviewer/SKILL.md` or `.../plan-reviewer/SKILL.md`, with `skill` the path below the
// root. `prepare.mjs agents` checks the skill paths of a variant agent with it.
export function reviewerSkillPaths(text) {
  return instructionPaths(text).flatMap((file) => {
    const match = REVIEWER_SKILL_PATH.exec(file);
    return match ? [{ root: match[1], skill: match[2] }] : [];
  });
}

// The plugin roots that an agent text names (see reviewerSkillPaths), each once, in text order. readScope lets a
// reviewer read the instructions under these roots, and `prepare.mjs agents` refuses a variant agent that names
// another root.
export function reviewerPluginRoots(text) {
  return [...new Set(reviewerSkillPaths(text).map((item) => item.root))];
}

// The self-review roots that the text of a self-review agent names: the folder P of each absolute path
// `P/skills/[<folder>/]code-review/SKILL.md` or `P/skills/[<folder>/]code-clarity/SKILL.md`, each once.
export function selfReviewSkillRoots(text) {
  const roots = instructionPaths(text).map((file) => SELF_REVIEW_SKILL_PATH.exec(file)?.[1]);
  return [...new Set(roots.filter((root) => root !== undefined))];
}

// The self-review agent files that an agent text names, in text order.
function selfReviewAgentFiles(text) {
  return instructionPaths(text).filter((file) => SELF_REVIEW_AGENT_PATH.test(file));
}

// Stops with `message`: one line, or an array of lines. `lines` keeps the lines apart, so the display sink
// (writeDisplay) breaks the output only between them; `message` joins them for a reader of the error.
function fail(message) {
  const lines = [message].flat();
  throw Object.assign(new Error(lines.join('\n')), { lines });
}
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hash = (text) => createHash('sha256').update(text).digest('hex');
const runNumber = (run) => Number(RUN_DIR.exec(String(run))?.[1] ?? run);
const reviewerRank = (name) => (REVIEWER_ORDER.includes(name) ? REVIEWER_ORDER.indexOf(name) : REVIEWER_ORDER.length);
const byReviewer = (a, b) => reviewerRank(a) - reviewerRank(b) || compare(a, b);
// The path of a run below its arm folder, with its round folder when the run has round folders.
const runPath = (run, round) => (round === undefined ? run : `${run}/round-${round}`);
const distinct = (values) => [...new Set(values)];
const sum = (values) => values.reduce((result, value) => result + value, 0);
// The sum of the values, or null when one of them is not a number.
const total = (values) => (values.every((value) => typeof value === 'number') ? sum(values) : null);
// The first `limit` items, then the count of the others.
function listSome(items, limit = 10) {
  const more = items.length > limit ? `, and ${items.length - limit} more` : '';
  return `${items.slice(0, limit).join(', ')}${more}`;
}

function readJson(file, hint = '') {
  if (!fs.existsSync(file)) fail(`${file} is missing${hint}`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fail(`${file} is not valid JSON: ${escapeDisplay(error.message)}`);
  }
}
// The existence check of a failed read: `probe.exists` of the shared probe of a transcript when the caller gives one
// (see cachedProbe; the path resolves against the working directory of this process, as the read resolved it), else
// `fs.existsSync`.
const directProbe = { exists: (file) => fs.existsSync(file) };
const existenceCheck = (probe = directProbe) =>
  probe === directProbe ? directProbe.exists : (file) => probe.exists(path.resolve(file));
// The result of `read(file)`, or null when no file is there. The read runs first, and only a failed read asks
// `exists` whether the file exists (see existenceCheck); another error, for example of a folder, goes on.
function presentRead(file, read, exists) {
  try {
    return read(file);
  } catch (error) {
    if (!exists(file)) return null;
    throw error;
  }
}
// The text of `file`, or null when no file is there (see presentRead).
const presentText = (file, probe) => presentRead(file, (item) => fs.readFileSync(item, 'utf8'), existenceCheck(probe));
// The text of `file`, or a failure with the hint `hint` when no file is there (see presentText).
function readText(file, hint = '', probe) {
  const text = presentText(file, probe);
  if (text === null) fail(`${file} is missing${hint}`);
  return text;
}
function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}
// The names of the folders of `dir`. With `links`, also the names of its symbolic links to folders. A link that does
// not resolve to a folder, for example a dangling link or a link loop, names none: no write can go through it either.
function directories(dir, links = false, include = () => true) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) => include(entry.name) &&
        (entry.isDirectory() || (links && entry.isSymbolicLink() && isLinkedFolder(path.join(dir, entry.name)))),
    )
    .map((entry) => entry.name)
    .sort(compare);
}
function isLinkedFolder(link) {
  try {
    return fs.statSync(link).isDirectory();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}
// The names of the files of `dir` that end with `extension`, without it; none when `dir` does not exist (see
// presentRead).
function baseNames(dir, extension, probe) {
  const names = presentRead(dir, (item) => fs.readdirSync(item), existenceCheck(probe)) ?? [];
  return names.filter((name) => name.endsWith(extension)).map((name) => name.slice(0, -extension.length));
}

// Opaque ids keep arm names out of the judge input. They derive from the stable ids, so a rerun keeps them.
export const blindId = (id) => `F-${hash(id).slice(0, 10)}`;
export const runLabel = (caseId, arm, run) => `R-${hash(`${caseId}/${arm}/${run}`).slice(0, 8)}`;

export function caseFamily(kind) {
  if (!CASE_KINDS.has(kind)) fail(`unknown case kind: ${kind}`);
  return kind.startsWith('plan') ? 'plan' : 'code';
}

// `- [SEVERITY] goal_fit|research_gap|security_risk - locator - defect - fix`, `- [SEVERITY] Category - locator - defect
// - fix`, or `- goal_fit|research_gap|security_risk - locator - defect - fix`.
// The defect and the fix stay together in `text`, because reviewers do not always separate them with a dash. `rated`
// is the classification of the line, the result of `ratedPlanFinding`: `undefined` is a classified miss, so this
// function never scans the prefix itself. Only a plan block reads the rated plan form; `parseFindings` drops a rated
// line of a code block before it calls this function, so such a line gives no finding, also not through
// `codeFindingLine`.
function findingOf(line, rated) {
  // A rated plan finding keeps the plan type with its severity and kind, read through the marks the plan helper drops.
  if (rated) {
    const fields = splitFields(rated.rest, 1);
    const [locator, text] = fields.length === 1 ? ['', fields[0]] : fields;
    return { type: 'plan', severity: rated.severity, category: rated.kind, locator, files: parseLocator(locator), text };
  }
  const code = codeFindingLine(line);
  if (code) {
    const { category, locator, text } = codeFindingFields(code.rest);
    return { type: 'code', severity: code.severity, category, locator, files: parseLocator(locator), text };
  }
  const plan = PLAN_FINDING.exec(line);
  if (!plan) return undefined;
  const rest = plan[2].replace(/^[-–—]\s+/, '');
  const fields = splitFields(rest, 1);
  const [locator, text] = fields.length === 1 ? ['', fields[0]] : fields;
  return { type: 'plan', severity: null, category: plan[1].toLowerCase(), locator, files: parseLocator(locator), text };
}

// Indented lines under a finding, such as a list of more instances of one defect class, belong to that finding.
export function parseFindings(text, family) {
  const findings = [];
  let current;
  for (const line of text.split(/\r?\n/)) {
    // In a code block, a rated plan line is neither a finding nor the continuation of the finding above it; an indented
    // one, such as an example under a finding, keeps that finding open. The line is classified once.
    const rated = ratedPlanFinding(line);
    if (rated && family !== 'plan') {
      if (!/^\s/.test(line)) current = undefined;
      continue;
    }
    const finding = findingOf(line, rated);
    if (finding) {
      findings.push(finding);
      current = finding;
    } else if (current && /^\s+\S/.test(line)) {
      current.text = `${current.text} ${line.trim()}`.trim();
      const known = new Set(current.files.map((file) => `${file.file}:${file.start}:${file.end}`));
      for (const file of parseLocator(line, false)) {
        if (!known.has(`${file.file}:${file.start}:${file.end}`)) current.files.push(file);
      }
    } else {
      current = undefined;
    }
  }
  return findings;
}

// Some runtimes return the block JSON-wrapped: a JSON string, or an object whose fields the reviewer chose. In an
// object, the block is the one string field that holds a review comment, so other fields such as an acknowledgment
// do not hide it; an object with one string field gives that field. Any other text, including other JSON, stays.
export function unwrapBlock(text) {
  let value;
  try {
    value = JSON.parse(text.trim());
  } catch {
    return text;
  }
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const strings = Object.values(value).filter((field) => typeof field === 'string');
    const reviews = strings.filter((field) => parseReviewComment(field) !== undefined);
    if (reviews.length === 1) return reviews[0];
    if (strings.length === 1 && Object.keys(value).length === 1) return strings[0];
  }
  return text;
}

// The bundled arms of prepare.mjs (R1 and V1) dispatch rendered copies of the omp agents `reviewer` and
// `security-reviewer` (`prepare.mjs agents --bundled`). The reviewer of each arm has the name of its agent. These
// agents reply in structured mode: `transcripts` folds their `yield` results into one object and writes the object as
// the block (see structuredReply). omp compiles the agents into its binary, so BUNDLED_DIR holds the copies of their
// source files of the omp release BUNDLED_OMP_VERSION (see BUNDLED_DIR/SOURCE.md), one file `<reviewer>.md` per agent.
// After a raise of the omp pin, replace the folder with the one of the new release and change this version.
export const BUNDLED_OMP_VERSION = '19.8.14';
export const BUNDLED_DIR = path.join(BENCHMARK_DIR, 'bundled', `omp-${BUNDLED_OMP_VERSION}`);
const BUNDLED_REVIEWERS = new Set(['reviewer', 'security-reviewer']);
const isBundledReviewer = (reviewer) => BUNDLED_REVIEWERS.has(reviewer);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// A YAML mapping of a vendored schema: a plain object. isRecord also accepts the Date of a tagged scalar such as
// `!!timestamp 2026-01-01`, which is no JTD schema node, no `metadata` object, and no `properties` map.
const isMapping = (value) => isRecord(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
// The severity of a `reviewer` finding from its priority P0 to P3, and of a `security-reviewer` finding from its
// severity.
const PRIORITY_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SECURITY_SEVERITIES = { critical: 'CRITICAL', high: 'HIGH', medium: 'MEDIUM', low: 'LOW', informational: 'LOW' };

// The output schema of the bundled reviewer `reviewer`: the JSON Type Definition (RFC 8927) under the `output` key of
// the YAML frontmatter of its vendored file, read once with the frontmatter parser of the kit. The command stops when
// the schema uses a form that schemaProblems does not check (see schemaFormProblems), before it reads a reply.
const bundledSchemas = new Map();
export function bundledSchema(reviewer) {
  if (!bundledSchemas.has(reviewer)) {
    const file = path.join(BUNDLED_DIR, `${reviewer}.md`);
    const extracted = extractFrontmatter(readText(file, `; restore the vendored agents of omp ${BUNDLED_OMP_VERSION}`));
    const parsed = extracted.ok ? parseFrontmatter(extracted.text) : extracted;
    const output = parsed.ok ? parsed.value.output : undefined;
    if (!isMapping(output)) fail(`${file} has no output schema under \`output\` in its frontmatter`);
    const problems = schemaFormProblems(output, 'output');
    if (!isMapping(output.properties) && !isMapping(output.optionalProperties)) {
      problems.unshift('output is not a properties form, so its yield sections have no field names');
    }
    if (problems.length) {
      fail(
        `${file}: score.mjs cannot check this output schema: ${problems.join('; ')}; extend schemaFormProblems and schemaProblems in score.mjs for the new schema form`,
      );
    }
    bundledSchemas.set(reviewer, output);
  }
  return bundledSchemas.get(reviewer);
}

// The JSON type of each JTD type, as omp v19.1.1 converts it (packages/coding-agent/src/tools/jtd-to-json-schema.ts,
// primitiveMap). omp keeps another type name as the JSON Schema type of that name; the vendored schemas use `number`.
const JTD_JSON_TYPES = {
  boolean: 'boolean',
  string: 'string',
  timestamp: 'string',
  float32: 'number',
  float64: 'number',
  int8: 'integer',
  uint8: 'integer',
  int16: 'integer',
  uint16: 'integer',
  int32: 'integer',
  uint32: 'integer',
  number: 'number',
};
const JSON_TYPE_CHECKS = {
  boolean: (value) => typeof value === 'boolean',
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: (value) => Number.isInteger(value),
};
// The keywords of each schema form that schemaProblems checks. A node has at most one form; beside it, it can have
// `metadata` (free data) and `nullable`. A node without a form accepts every value.
const SCHEMA_FORMS = {
  enum: ['enum'],
  elements: ['elements'],
  type: ['type'],
  values: ['values'],
  properties: ['properties', 'optionalProperties', 'additionalProperties'],
};
const SCHEMA_KEYWORDS = new Set(['metadata', 'nullable', ...Object.values(SCHEMA_FORMS).flat()]);

// The reasons why schemaProblems cannot check the schema node `schema` at the place `at`, or none: a keyword of
// another schema language or form (for example `required`, `anyOf`, `discriminator`, or `ref`), more than one form, a
// type without a check (JTD_JSON_TYPES), a keyword with a value of the wrong shape, or a node inside itself (a YAML
// alias can make one), in this node or below it. `ancestors` holds the nodes above `schema`.
function schemaFormProblems(schema, at, ancestors = new Set()) {
  if (!isMapping(schema)) return [`${at} is not an object`];
  if (ancestors.has(schema)) return [`${at} is a node that contains itself`];
  const keys = Object.keys(schema);
  const unknown = keys.filter((key) => !SCHEMA_KEYWORDS.has(key));
  if (unknown.length) return [`${at} has the keywords ${unknown.join(', ')}`];
  const forms = Object.keys(SCHEMA_FORMS).filter((form) => SCHEMA_FORMS[form].some((key) => keys.includes(key)));
  if (forms.length > 1) return [`${at} has more than one form: ${forms.join(', ')}`];
  if (Object.hasOwn(schema, 'nullable') && typeof schema.nullable !== 'boolean') return [`${at}.nullable is not true or false`];
  // RFC 8927 section 2.2: the value of `metadata` is an object.
  if (Object.hasOwn(schema, 'metadata') && !isMapping(schema.metadata)) return [`${at}.metadata is not an object`];
  const below = new Set(ancestors).add(schema);
  switch (forms[0]) {
    case 'enum':
      return Array.isArray(schema.enum) && schema.enum.length && schema.enum.every((item) => typeof item === 'string')
        ? []
        : [`${at}.enum is not a list of texts`];
    case 'elements':
      return schemaFormProblems(schema.elements, `${at}.elements`, below);
    case 'type':
      // Object.hasOwn turns a list key such as ['uint8'] into the text 'uint8', so check the text first.
      return typeof schema.type === 'string' && Object.hasOwn(JTD_JSON_TYPES, schema.type)
        ? []
        : [`${at}.type ${shownValue(schema.type)} has no check`];
    case 'values':
      return schemaFormProblems(schema.values, `${at}.values`, below);
    case 'properties': {
      const problems = [];
      if (Object.hasOwn(schema, 'additionalProperties') && typeof schema.additionalProperties !== 'boolean') {
        problems.push(`${at}.additionalProperties is not true or false`);
      }
      for (const key of ['properties', 'optionalProperties'].filter((name) => Object.hasOwn(schema, name))) {
        if (!isMapping(schema[key])) problems.push(`${at}.${key} is not an object`);
        else for (const [name, field] of Object.entries(schema[key])) problems.push(...schemaFormProblems(field, `${at}.${key}.${name}`, below));
      }
      return problems;
    }
    default:
      return [];
  }
}

// A schema value as JSON for a refusal, or a description when JSON cannot hold it: a YAML alias can make a list that
// contains itself, and JSON.stringify throws on it.
function shownValue(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '(a value that contains itself)';
  }
}

// The places where `value` does not fit the JTD schema `schema`, as the JSON Schema that omp v19.1.1 converts it to
// (jtd-to-json-schema.ts convertSchemaForm, in the same order of forms): `nullable`, `enum`, `elements`, `type`,
// `values`, and `properties` with `optionalProperties`, which allow no other key (omp sets `additionalProperties:
// false` for this form). `at` is the path of `value` in the result. bundledSchema checked the forms of the schema
// before (see schemaFormProblems). Each value and each field name of the result is a field of a refusal: a value as
// its JSON text with the display controls escaped (escapeDisplay), a name as a refusalField.
function schemaProblems(schema, value, at = '') {
  if (schema.nullable === true && value === null) return [];
  const place = at || 'the result';
  const misfit = [escapeDisplay(`${place} ${JSON.stringify(value)} does not fit`)];
  if (Array.isArray(schema.enum)) return schema.enum.includes(value) ? [] : misfit;
  if (isRecord(schema.elements)) {
    if (!Array.isArray(value)) return [`${place} is not a list`];
    return value.flatMap((item, index) => schemaProblems(schema.elements, item, `${at}[${index}]`));
  }
  if (typeof schema.type === 'string') return JSON_TYPE_CHECKS[JTD_JSON_TYPES[schema.type]](value) ? [] : misfit;
  const field = (name) => (at ? `${at}.${refusalField(name)}` : refusalField(name));
  if (isRecord(schema.values)) {
    if (!isRecord(value)) return [`${place} is not an object`];
    return Object.entries(value).flatMap(([name, item]) => schemaProblems(schema.values, item, field(name)));
  }
  if (isRecord(schema.properties) || isRecord(schema.optionalProperties)) {
    if (!isRecord(value)) return [`${place} is not an object`];
    const fields = { ...schema.optionalProperties, ...schema.properties };
    const missing = Object.keys(schema.properties ?? {}).filter((name) => !Object.hasOwn(value, name));
    return [
      ...missing.map((name) => `no ${field(name)}`),
      ...Object.entries(value).flatMap(([name, item]) =>
        Object.hasOwn(fields, name) ? schemaProblems(fields[name], item, field(name)) : [`${field(name)} is not in the schema`],
      ),
    ];
  }
  return [];
}

// The reason why `value` does not fit the output schema of the bundled reviewer `reviewer` (see bundledSchema and
// schemaProblems), or null when it fits.
export function structuredProblem(reviewer, value) {
  const problems = schemaProblems(bundledSchema(reviewer), value);
  return problems.length ? `the result fails the output schema of ${reviewer}: ${problems.join(', ')}` : null;
}

// The check of `command` (`transcripts` or `findings`) before it reads a reply of a bundled reviewer. `folders` are
// the run or round folders of the command, each `{ label, dir, reviewers }`. For each folder with a bundled reviewer
// (see isBundledReviewer), the folder of an R1 or V1 run, it loads the output schema of each such reviewer (see
// bundledSchema), and it reads the omp release that `prepare.mjs case` recorded for the run (meta.json
// `bundledOmp`). This score.mjs holds the agents and the schemas of BUNDLED_OMP_VERSION only, and the schema of
// another release can differ, so the command stops when a run has no meta.json, records no release, or records
// another release. Its one refusal has a line for each group that has runs, and each line names every run of its
// group, because the operator repairs or scores again each run. Each label and recorded release goes through
// refusalField, so each group stays on one line and no two runs look alike.
function checkBundledRuns(command, folders) {
  const unrecorded = [];
  const others = [];
  for (const { label, dir, reviewers } of folders) {
    const bundled = reviewers.filter(isBundledReviewer);
    if (bundled.length === 0) continue;
    for (const reviewer of bundled) bundledSchema(reviewer);
    const metaFile = path.join(dir, 'meta.json');
    const recorded = fs.existsSync(metaFile) ? readJson(metaFile)?.bundledOmp : undefined;
    const status = bundledReleaseStatus(recorded);
    if (status === 'unrecorded') unrecorded.push(refusalField(label));
    if (status === 'stale') others.push(`${refusalField(label)} (omp ${refusalField(recorded)})`);
  }
  const lines = [];
  if (unrecorded.length) {
    lines.push(
      `${command}: ${unrecorded.length} bundled runs have no record of the omp release of their vendored agents (\`bundledOmp\` in meta.json): ${unrecorded.join(', ')}; restore their meta.json from a trusted copy, or prepare and dispatch new runs into a fresh workspace with prepare.mjs case, which records omp ${BUNDLED_OMP_VERSION}`,
    );
  }
  if (others.length) {
    lines.push(
      `${command}: ${others.length} bundled runs were prepared for the vendored agents of another omp release than omp ${BUNDLED_OMP_VERSION} of this score.mjs, whose output schemas can differ: ${others.join(', ')}; score them with the score.mjs of their omp release`,
    );
  }
  if (lines.length) fail(lines);
}

function bundledReleaseStatus(recorded) {
  if (typeof recorded !== 'string') return 'unrecorded';
  return recorded === BUNDLED_OMP_VERSION ? 'current' : 'stale';
}

// The characters that change how a terminal or a bidi-aware display shows the text around them: the control
// characters (C0, DEL, and C1 such as U+0085 NEXT LINE), the Unicode line and paragraph separators, and the bidi
// controls (U+061C ARABIC LETTER MARK, U+200E and U+200F, the embeddings and overrides U+202A to U+202E, and the
// isolates U+2066 to U+2069).
const DISPLAY_CONTROLS = '\\p{Cc}\\p{Zl}\\p{Zp}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069';
const DISPLAY_CONTROL = new RegExp(`[${DISPLAY_CONTROLS}]`, 'gu');
const PLAIN_FIELD = new RegExp(`^[^,()"\\\\${DISPLAY_CONTROLS}]+$`, 'u');

// The `\uXXXX` escape of the character `char`.
const escapeChar = (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`;

// `text` with each DISPLAY_CONTROLS character as a `\uXXXX` escape, so it shows as inert text.
export const escapeDisplay = (text) => text.replace(DISPLAY_CONTROL, escapeChar);

// True when `text` holds a DISPLAY_CONTROLS character.
const ANY_DISPLAY_CONTROL = new RegExp(`[${DISPLAY_CONTROLS}]`, 'u');
export const hasDisplayControl = (text) => ANY_DISPLAY_CONTROL.test(text);

// The one display sink of score.mjs and prepare.mjs: writes each line of `lines` (one line as a string, or an array of
// lines) with a line end, and each DISPLAY_CONTROLS character of a line as an escape, the line feed and the tab too. A
// line that is an array of cells joins its escaped cells with a tab. So the line breaks and the tabs of the output come
// only from the structure of `lines`: no field of a transcript, of omp output, or of a path adds a line or a column, or
// rewrites or reorders a line of the terminal.
export function writeDisplay(stream, lines) {
  const inert = (text) => escapeDisplay(String(text));
  const shown = [lines].flat().map((line) => (Array.isArray(line) ? line.map(inert).join('\t') : inert(line)));
  stream.write(shown.map((line) => `${line}\n`).join(''));
}

// A run label or a recorded release in a line of a refusal: the text as it is when it is not empty and has no comma,
// parenthesis, quote, backslash, or DISPLAY_CONTROLS character; else the text as a JSON string in which each
// DISPLAY_CONTROLS character that JSON.stringify keeps raw is a JSON escape too (see escapeDisplay). So a value stays
// on its line also for a reader that splits lines at U+0085, no bidi control reorders the line, the commas and
// parentheses of the line separate the values, and a plain value never looks like a quoted one.
export function refusalField(text) {
  if (PLAIN_FIELD.test(text)) return text;
  return escapeDisplay(JSON.stringify(text));
}

// A value of a file or an argument of any JSON type as a refusalField of its text.
const fieldOf = (value) => refusalField(String(value));

// The locator text and the file of one location of a structured finding.
function structuredLocation(file, start, end) {
  const startLine = Number.isInteger(start) ? start : null;
  const endLine = startLine !== null && Number.isInteger(end) ? end : startLine;
  let range = '';
  if (startLine !== null) range = endLine === startLine ? `:${startLine}` : `:${startLine}-${endLine}`;
  return { locator: `${file}${range}`, file: { file: normalizeFile(file), start: startLine, end: endLine } };
}

// A finding of a structured reply in the shape of a finding line (see findingOf). A `security-reviewer` finding
// keeps every location, in the order of the reply, so each location file is a candidate file of a judge pair (see
// pairWanted).
function structuredFinding(reviewer, item) {
  const texts = (values) => values.filter((value) => typeof value === 'string' && value.trim() !== '');
  let locations;
  let severity;
  let category = '';
  let text;
  if (reviewer === 'reviewer') {
    locations = texts([item.file_path]).map((file) => structuredLocation(file, item.line_start, item.line_end));
    const priority = typeof item.priority === 'number' ? Math.min(3, Math.max(0, Math.round(item.priority))) : 3;
    severity = PRIORITY_SEVERITIES[priority];
    text = texts([item.title, item.body]).join(': ');
  } else {
    const places = Array.isArray(item.locations) ? item.locations.filter(isRecord) : [];
    locations = places
      .filter((place) => texts([place.path]).length)
      .map((place) => structuredLocation(place.path, place.start_line, place.end_line));
    severity = SECURITY_SEVERITIES[item.severity] ?? 'LOW';
    category = texts([item.category])[0] ?? '';
    const evidence = (Array.isArray(item.evidence) ? item.evidence.filter(isRecord) : []).map((part) =>
      texts([part.label, part.explanation]).join(': '),
    );
    const proof = evidence.filter(Boolean);
    text = `${texts([item.title, item.summary]).join(': ')}${proof.length ? ` Evidence: ${proof.join('; ')}` : ''}`;
  }
  const files = new Map(locations.map(({ file }) => [`${file.file}:${file.start}:${file.end}`, file]));
  const locator = locations.map((place) => place.locator).join('; ');
  return { type: 'code', severity, category, locator, files: [...files.values()], text };
}

// The verdict and the findings of the block of a bundled reviewer: the JSON object that `transcripts` wrote (see
// structuredReply). A block that is no JSON, or whose object does not fit the output schema of the agent (see
// structuredProblem), is unreadable and gives no finding to the judge. Such a block is also the record of a reply
// with a problem, `{ unreadable, reply }` (see transcriptsCommand), which no output schema of a bundled agent allows.
// Else the verdict is `fixes-required` when the object holds a finding or `overall_correctness` is `incorrect`, and
// `pass` otherwise.
function parseStructuredBlock(text, reviewer) {
  const unreadable = { verdict: 'unreadable', findings: [] };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (structuredProblem(reviewer, value) !== null) return unreadable;
  const findings = (value.findings ?? []).map((item) => structuredFinding(reviewer, item));
  const verdict = findings.length || value.overall_correctness === 'incorrect' ? 'fixes-required' : 'pass';
  return { verdict, findings };
}

// The verdict comes from the plan helper. A block of the other review kind is unreadable for this case. The block of a
// bundled reviewer (see isBundledReviewer) is a structured reply (see parseStructuredBlock).
export function parseBlock(text, family, reviewer) {
  if (isBundledReviewer(reviewer)) return parseStructuredBlock(text, reviewer);
  const block = unwrapBlock(text);
  const review = parseReviewComment(block);
  return {
    verdict: review?.kind === family ? review.verdict : 'unreadable',
    findings: parseFindings(block, family),
  };
}

export function roundVerdict(verdicts) {
  if (verdicts.length === 0 || verdicts.some((verdict) => !Object.hasOwn(VERDICT_RANK, verdict))) return 'incomplete';
  return verdicts.reduce((worst, next) => (VERDICT_RANK[next] > VERDICT_RANK[worst] ? next : worst));
}

// A run folder holds the prompts and blocks of one review round, or one `round-<r>` folder per round with them.
// The round folders start at round-1 and have no gap. A run without round folders gets the round `undefined`.
function roundFolders(runDir) {
  const rounds = directories(runDir)
    .filter((name) => ROUND_DIR.test(name))
    .map((name) => Number(ROUND_DIR.exec(name)[1]))
    .sort((a, b) => a - b);
  if (rounds.length === 0) return [{ round: undefined, dir: runDir }];
  if (rounds.some((round, index) => round !== index + 1))
    fail(`the round folders of ${runDir} must start at round-1 and have no gap`);
  if (baseNames(path.join(runDir, 'prompts'), '.txt').length || baseNames(path.join(runDir, 'blocks'), '.md').length)
    fail(`${runDir} has round folders and also its own prompts or blocks; keep them in the round folders only`);
  return rounds.map((round) => ({ round, dir: path.join(runDir, `round-${round}`) }));
}

// One entry per review round of each run. `dir` holds the prompts, blocks, and meta.json of the round. Stops when the
// workspace has no run.
export function readWorkspace(ws) {
  const runs = workspaceRounds(ws);
  if (runs.length === 0) fail(`no case runs under ${refusalField(ws)}`);
  return runs;
}

// The review rounds of readWorkspace, also none.
function workspaceRounds(ws) {
  if (!fs.existsSync(ws)) fail(`workspace not found: ${refusalField(ws)}`);
  const runs = [];
  for (const folder of directories(ws)) {
    const caseFile = path.join(ws, folder, 'case.json');
    if (!fs.existsSync(caseFile)) continue;
    const caseData = readJson(caseFile);
    if (caseData.id !== folder) fail(`${caseFile} has id ${caseData.id}, but its folder is ${folder}`);
    const family = caseFamily(caseData.kind);
    for (const arm of directories(path.join(ws, folder)).filter((name) => !CASE_INPUTS.has(name))) {
      const armDir = path.join(ws, folder, arm);
      const runNames = directories(armDir).filter((name) => RUN_DIR.test(name));
      for (const run of runNames.sort((a, b) => runNumber(a) - runNumber(b))) {
        const runDir = path.join(armDir, run);
        for (const { round, dir } of roundFolders(runDir)) {
          const prompts = baseNames(path.join(dir, 'prompts'), '.txt');
          const reviewers = [...new Set([...prompts, ...baseNames(path.join(dir, 'blocks'), '.md')])].sort(byReviewer);
          runs.push({
            caseId: folder,
            caseData,
            family,
            arm,
            run,
            round,
            dir,
            prompts: new Set(prompts),
            reviewers,
          });
        }
      }
    }
  }
  return runs;
}

// The check of `prepare.mjs case` and `sequential-plan` before they write to the workspace `ws`: each bundled run of
// `ws` must record BUNDLED_OMP_VERSION, else its prompts and the new ones would mix two omp releases. It walks the
// layout of readWorkspace, a case folder with case.json, its arm folders, their `run-<k>` folders, and their round
// folders, and it follows a symbolic link to a folder at each of these levels, as the writes of prepare.mjs do. Each
// level has a fixed depth, so a link loop ends. A folder that holds no run folder is no case: its files stay unread, so
// another JSON file such as `notes/case.json` does not stop the call. A case with run folders must have a case.json
// whose id names its folder and whose kind is known. A bundled reviewer prompt, block or `bundledOmp` stamp marks
// its folder as bundled. The bundled arm also identifies flat runs and individual rounds, but not their containers.
// Malformed ordinary metadata records no stamp.
export function checkPreparationRuns(ws, isBundledArm) {
  const folders = scanRead(ws, (dir) => directories(dir, true), true) ?? [];
  for (const folder of folders) {
    const caseDir = path.join(ws, folder);
    const caseFile = path.join(caseDir, 'case.json');
    if (!scanRead(caseFile, fs.lstatSync, true)) continue;
    let kind;
    for (const arm of scanFolders(caseDir, (name) => name !== 'case.json' && !CASE_INPUTS.has(name))) {
      const armDir = path.join(caseDir, arm);
      const runs = scanFolders(armDir, (name) => RUN_DIR.test(name));
      if (runs.length === 0) continue;
      kind ??= preparationKind(caseFile, folder, folders);
      if (kind === null) break; // A second name for a case that the scan visits under its recorded id.
      const bundledArm = isBundledArm(kind, arm);
      for (const run of runs) {
        const runDir = path.join(armDir, run);
        const rounds = scanFolders(runDir, (name) => ROUND_DIR.test(name));
        for (const dir of [runDir, ...rounds.map((round) => path.join(runDir, round))]) {
          const problem = preparationProblem(dir, bundledArm && (dir !== runDir || !rounds.length));
          if (problem !== null) {
            fail(
              `bundled run ${refusalField(path.relative(ws, dir))} has ${problem}; use a fresh --out for omp ${BUNDLED_OMP_VERSION}`,
            );
          }
        }
      }
    }
  }
}

// The result of `read(file)` in checkPreparationRuns; a filesystem error stops it with the file and the error code.
function scanRead(file, read, optional = false) {
  try {
    return read(file);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    return fail(`cannot read ${refusalField(file)} to check the workspace: ${refusalField(error.code ?? error.message)}`);
  }
}
const scanFolders = (dir, include) => scanRead(dir, (item) => directories(item, true, include));

function readScanFile(file, optional = false) {
  return scanRead(file, (item) => {
    const fd = fs.openSync(item, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('expected a regular file');
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }, optional);
}

// The kind of a case of checkPreparationRuns, from its case.json `file` in the case folder `folder`.
function preparationKind(file, folder, folders) {
  const text = readScanFile(file);
  let caseData;
  try {
    caseData = JSON.parse(text);
  } catch (error) {
    fail(`${refusalField(file)} is not valid JSON: ${refusalField(error.message)}`);
  }
  if (typeof caseData?.id !== 'string') fail(`${refusalField(file)} has a missing or non-string case id`);
  if (caseData.id !== folder) {
    const dir = path.dirname(file);
    const id = caseData.id;
    if (folders.includes(id) && scanRead(dir, fs.lstatSync).isSymbolicLink()) {
      const other = scanRead(path.join(path.dirname(dir), id), fs.realpathSync, true);
      if (other === scanRead(dir, fs.realpathSync)) return null;
    }
    fail(`${refusalField(file)} has id ${refusalField(id)}, but its folder is ${refusalField(folder)}`);
  }
  if (typeof caseData.kind !== 'string') fail(`${refusalField(file)} has a missing or non-string case kind`);
  if (!CASE_KINDS.has(caseData.kind)) {
    fail(`${refusalField(file)} has the unknown case kind ${refusalField(caseData.kind)}`);
  }
  return caseData.kind;
}

// Return a release problem or null. A round container needs its own evidence, independent of the arm.
function preparationProblem(dir, bundledArm) {
  const bundled =
    bundledArm ||
    hasBundledFile(path.join(dir, 'prompts'), '.txt') ||
    hasBundledFile(path.join(dir, 'blocks'), '.md');
  const text = readScanFile(path.join(dir, 'meta.json'), true);
  if (text === null && !bundled) return null;
  let recorded;
  try {
    recorded = text === null ? undefined : JSON.parse(text)?.bundledOmp;
  } catch (error) {
    return bundled ? `a meta.json that is not valid JSON: ${refusalField(error.message)}` : null;
  }
  if (!bundled && recorded === undefined) return null;
  const status = bundledReleaseStatus(recorded);
  if (status === 'current') return null;
  return status === 'stale' ? `omp ${refusalField(recorded)}` : 'no recorded omp release';
}

function hasBundledFile(dir, extension) {
  return scanRead(dir, fs.readdirSync, true)?.some((name) =>
    name.endsWith(extension) && isBundledReviewer(name.slice(0, -extension.length))) ?? false;
}

// The blocks and findings of a round folder get its `round`. A run without round folders is round 1: its blocks and
// findings get no `round` field, so its finding ids do not change.
export function collectFindings(ws) {
  const blocks = [];
  const findings = [];
  const runs = readWorkspace(ws);
  checkBundledRuns(
    'findings',
    runs.map(({ dir, reviewers }) => ({ label: path.relative(path.resolve(ws), dir), dir, reviewers })),
  );
  for (const { caseId, caseData, family, arm, run, round, dir, reviewers } of runs) {
    const inRound = round === undefined ? {} : { round };
    for (const reviewer of reviewers) {
      const file = path.join(dir, 'blocks', `${reviewer}.md`);
      const block = {
        case: caseId,
        kind: caseData.kind,
        arm,
        run,
        ...inRound,
        reviewer,
        verdict: 'missing',
        findings: 0,
      };
      blocks.push(block);
      if (!fs.existsSync(file)) continue;
      const parsed = parseBlock(fs.readFileSync(file, 'utf8'), family, reviewer);
      block.verdict = parsed.verdict;
      block.findings = parsed.findings.length;
      for (const [index, finding] of parsed.findings.entries()) {
        const id = `${caseId}/${arm}/${runPath(run, round)}/${reviewer}#${index + 1}`;
        findings.push({
          id,
          blind: blindId(id),
          case: caseId,
          arm,
          run,
          ...inRound,
          reviewer,
          n: index + 1,
          ...finding,
        });
      }
    }
  }
  return { blocks, findings };
}

export function sameFile(a, b) {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`) || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// Code pairs need a shared file. Plan pairs, and pairs where either side has no file, always go to the judge.
export function pairWanted(family, finding, known) {
  if (family === 'plan') return true;
  const knownFiles = parseLocator(known.locator);
  if (finding.files.length === 0 || knownFiles.length === 0) return true;
  return finding.files.some((file) => knownFiles.some((item) => sameFile(file.file, item.file)));
}

function requireKnownList(caseId, known) {
  if (!Array.isArray(known) || known.some((item) => typeof item?.id !== 'string'))
    fail(`the known defects of ${caseId} must be a list of items with a string id`);
  if (new Set(known.map((item) => item.id)).size !== known.length) fail(`${caseId} repeats a known defect id`);
  return known;
}

// The protected decisions of a case: one { id, section, summary } per decision that the user made or delegated, such as
// a request correction or a decision that a yolo plan records, which a reviewer must not re-argue (see the `protected`
// row of the Cases table in SKILL.md). The judge names them by id, so each id is a string, once.
function requireProtectedList(caseId, decisions) {
  if (!Array.isArray(decisions) || decisions.some((item) => typeof item?.id !== 'string'))
    fail(`the protected decisions of ${caseId} must be a list of items with a string id`);
  if (new Set(decisions.map((item) => item.id)).size !== decisions.length)
    fail(`${caseId} repeats a protected decision id`);
  return decisions;
}

const keyFile = (dir, caseId) => path.join(dir, `${caseId}.key.json`);

// The known defects and the protected decisions in `<dir>/<caseId>.key.json`: a list of known defects, or an object
// with a `known` list and an optional `protected` list. A list, or an object without `protected`, gives no protected
// decisions. The result is undefined when the file does not exist. Every reader of a key file uses this function.
function readKeyFile(dir, caseId) {
  const file = keyFile(dir, caseId);
  if (!fs.existsSync(file)) return undefined;
  const key = readJson(file);
  if (Array.isArray(key)) return { known: requireKnownList(caseId, key), protected: [] };
  return {
    known: requireKnownList(caseId, key?.known),
    protected: requireProtectedList(caseId, key.protected ?? []),
  };
}

// The case file `<casesDir>/<split>/<caseId>.json`, else `<casesDir>/<caseId>.json`.
export function caseFilePath(casesDir, caseId, split) {
  const caseFile = [path.join(casesDir, split ?? '', `${caseId}.json`), path.join(casesDir, `${caseId}.json`)].find(
    (file) => fs.existsSync(file),
  );
  if (!caseFile) fail(`case file ${caseId}.json not found under ${refusalField(casesDir)}`);
  return caseFile;
}

// The known defects and the protected decisions of a case: inline in a development case, or in the key file of a
// held-out case. With `keys`, the key file is `<keys>/<id>.key.json`, and the key file next to the case file stays
// unread. `dir` is the folder of the files that the known defects name, such as their fix patches: the case folder for
// inline defects, else the folder of the key file.
export function readKnown(casesDir, caseId, split, keys) {
  const caseFile = caseFilePath(casesDir, caseId, split);
  const data = readJson(caseFile);
  if (data.known !== undefined) {
    return {
      kind: data.kind,
      known: requireKnownList(caseId, data.known),
      protected: requireProtectedList(caseId, data.protected ?? []),
      dir: path.dirname(caseFile),
    };
  }
  const keyDir = keys ?? path.dirname(caseFile);
  const key = readKeyFile(keyDir, caseId);
  if (key === undefined) fail(`${keyFile(keyDir, caseId)} is missing and ${caseFile} has no known defects`);
  return { kind: data.kind, known: key.known, protected: key.protected, dir: keyDir };
}

// Each review round of a run is one judge run with its own label. A run without round folders keeps its label. Each
// finding pairs with each protected decision of its case without the shared-file rule of code pairs, because a finding
// can re-argue a decision from any file.
export function buildPairs(findingsDoc, cases) {
  const result = new Map();
  const labels = new Map();
  const blinds = new Map();
  const runEntry = ({ case: caseId, arm, run, round }) => {
    if (!result.has(caseId)) {
      if (!cases[caseId]) fail(`no known defects for case ${caseId}`);
      const { kind, split, known, protected: decisions = [] } = cases[caseId];
      result.set(caseId, { case: caseId, kind, split: split ?? null, known, protected: decisions, runs: new Map() });
    }
    const label = runLabel(caseId, arm, runPath(run, round));
    const key = `${caseId}/${arm}/${runPath(run, round)}`;
    if (labels.has(label) && labels.get(label) !== key) fail(`run label collision: ${key} and ${labels.get(label)}`);
    labels.set(label, key);
    const runs = result.get(caseId).runs;
    if (!runs.has(label)) runs.set(label, { run: label, findings: [], pairs: [], protectedPairs: [] });
    return runs.get(label);
  };
  for (const block of findingsDoc.blocks) runEntry(block);
  for (const finding of findingsDoc.findings) {
    if (blinds.has(finding.blind)) fail(`finding id collision: ${finding.id} and ${blinds.get(finding.blind)}`);
    blinds.set(finding.blind, finding.id);
    const target = runEntry(finding);
    const { kind, known, protected: decisions } = result.get(finding.case);
    const { severity, category, locator, text } = finding;
    target.findings.push({ finding: finding.blind, severity, category, locator, text });
    for (const item of known) {
      if (pairWanted(caseFamily(kind), finding, item)) target.pairs.push({ finding: finding.blind, known: item.id });
    }
    for (const item of decisions) target.protectedPairs.push({ finding: finding.blind, protected: item.id });
  }
  const sortedCases = [...result.values()].sort((a, b) => compare(a.case, b.case));
  return {
    cases: sortedCases.map((entry) => ({
      case: entry.case,
      kind: entry.kind,
      split: entry.split,
      known: entry.known,
      protected: entry.protected,
      runs: [...entry.runs.values()]
        .sort((a, b) => compare(a.run, b.run))
        .map((run) => ({
          run: run.run,
          findings: run.findings.sort((a, b) => compare(a.finding, b.finding)),
          pairs: run.pairs.sort((a, b) => compare(a.finding, b.finding) || compare(a.known, b.known)),
          protectedPairs: run.protectedPairs.sort(
            (a, b) => compare(a.finding, b.finding) || compare(a.protected, b.protected),
          ),
        })),
    })),
  };
}

export function summarize(values) {
  const numbers = values.filter((value) => typeof value === 'number').sort((a, b) => a - b);
  if (numbers.length === 0) return { mean: null, median: null, min: null, max: null };
  const middle = Math.floor(numbers.length / 2);
  return {
    mean: numbers.reduce((result, value) => result + value, 0) / numbers.length,
    median: numbers.length % 2 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2,
    min: numbers[0],
    max: numbers.at(-1),
  };
}

function recordOnce(map, key, value, label) {
  if (map.has(key) && map.get(key) !== value) fail(`judgments.json gives ${label} two different answers`);
  map.set(key, value);
}

function validateAdjudicationQuality(entry, sourceName) {
  if (entry.quality === undefined) return null;
  if (entry.rating !== 'valid') {
    fail(`${sourceName} sets quality ${fieldOf(entry.quality)} on non-valid finding ${fieldOf(entry.finding)}`);
  }
  if (!QUALITIES.has(entry.quality)) {
    fail(`${sourceName} has quality ${fieldOf(entry.quality)}`);
  }
  return entry.quality;
}

// `knownByCase` and `protectedByCase` map each case to the ids of its known defects and of its protected decisions.
// The maps keep the ids of the answers as the judge wrote them, so a known-defect id can hold a space.
function readJudgments(judgments, byBlind, knownByCase, protectedByCase) {
  const add = (map, finding, id) => {
    if (!map.has(finding)) map.set(finding, new Set());
    map.get(finding).add(id);
  };
  const verdicts = new Map();
  const ratings = new Map();
  const qualities = new Map();
  // `match` pairs count as found. `unknown` pairs stay, because a known defect that a run did not find can still
  // hide behind one of them.
  const matched = new Map();
  const unsure = new Map();
  for (const entry of judgments.matches ?? []) {
    const finding = byBlind.get(entry.finding);
    if (!finding) fail(`judgments.json names unknown finding ${fieldOf(entry.finding)}`);
    if (!knownByCase.get(finding.case).includes(entry.known))
      fail(`judgments.json pairs ${fieldOf(entry.finding)} with ${fieldOf(entry.known)}, which is not a known defect of its case`);
    if (!MATCH_VERDICTS.has(entry.verdict)) fail(`judgments.json has match verdict ${fieldOf(entry.verdict)}`);
    recordOnce(verdicts, `${entry.finding} ${entry.known}`, entry.verdict, `${fieldOf(entry.finding)} and ${fieldOf(entry.known)}`);
    if (entry.verdict === 'match') add(matched, entry.finding, entry.known);
    else if (entry.verdict === 'unknown') add(unsure, entry.finding, entry.known);
  }
  for (const entry of judgments.adjudications ?? []) {
    if (!byBlind.has(entry.finding)) fail(`judgments.json names unknown finding ${fieldOf(entry.finding)}`);
    if (!RATINGS.has(entry.rating)) fail(`judgments.json has rating ${fieldOf(entry.rating)}`);
    recordOnce(ratings, entry.finding, entry.rating, fieldOf(entry.finding));
    const quality = validateAdjudicationQuality(entry, 'judgments.json');
    if (entry.rating === 'valid') {
      recordOnce(qualities, entry.finding, quality, `${fieldOf(entry.finding)} quality`);
    }
  }
  // A reargued `match` names a protected decision that the finding re-argues. It finds no known defect and does not
  // judge the finding, so the finding still needs a `match` answer for a known defect or a rating. A reargued
  // `unknown` is no unknown pair, because no known defect can hide behind it.
  const rearguedAnswers = new Map();
  const reargued = new Map();
  for (const entry of judgments.reargued ?? []) {
    const finding = byBlind.get(entry.finding);
    if (!finding) fail(`judgments.json names unknown finding ${fieldOf(entry.finding)}`);
    if (!protectedByCase.get(finding.case).includes(entry.protected))
      fail(
        `judgments.json pairs ${fieldOf(entry.finding)} with ${fieldOf(entry.protected)}, which is not a protected decision of its case`,
      );
    if (!MATCH_VERDICTS.has(entry.verdict)) fail(`judgments.json has reargued verdict ${fieldOf(entry.verdict)}`);
    const pair = `${entry.finding} ${entry.protected}`;
    recordOnce(rearguedAnswers, pair, entry.verdict, `${fieldOf(entry.finding)} and ${fieldOf(entry.protected)}`);
    if (entry.verdict === 'match') add(reargued, entry.finding, entry.protected);
  }
  return { verdicts, matched, unsure, ratings, qualities, rearguedAnswers, reargued };
}

// The judge's answers in `<ws>/judgments.json`. The operator skips the judge when no finding needs an answer, so a
// missing file holds no answers; the completeness checks then stop when a finding needs one.
export function loadJudgments(ws) {
  const file = path.join(ws, 'judgments.json');
  return fs.existsSync(file) ? readJson(file) : { matches: [], adjudications: [] };
}

// A candidate pair without an answer would count as a miss, so the report and the fix step of a loop refuse
// judgments that skip one. `pairs` lists { finding, known } with blind finding ids. Answers for pairs that are not
// candidates stay allowed.
function requirePairAnswers(pairs, verdicts) {
  const missing = pairs
    .filter((pair) => !verdicts.has(`${pair.finding} ${pair.known}`))
    .map((pair) => `${pair.finding} and ${pair.known}`);
  if (missing.length === 0) return;
  fail(`judgments.json has no match answer for ${missing.length} candidate pairs of pairs.json: ${listSome(missing)}`);
}

// A protected pair without an answer would hide a re-argued decision, so the report refuses judgments that skip one,
// as it refuses a candidate pair without an answer. `pairs` lists { finding, protected } with blind finding ids. The
// fix step of a loop reads no reargued answer: a protected decision has no fix.
function requireRearguedAnswers(pairs, answers) {
  const missing = pairs
    .filter((pair) => !answers.has(`${pair.finding} ${pair.protected}`))
    .map((pair) => `${pair.finding} and ${pair.protected}`);
  if (missing.length === 0) return;
  fail(
    `judgments.json has no reargued answer for ${missing.length} protected pairs of pairs.json: ${listSome(missing)}`,
  );
}

// A finding with neither a `match` answer nor a rating would count as unjudged, so the report stops on it, as it
// stops on a candidate pair without an answer. The fix step of a loop stops on it too, because it cannot decide it. A
// reargued `match` answer (`reargued`) is no `match` answer here: it says nothing about the defect of the finding.
function requireJudgedFindings(findings, judgments) {
  const judged = new Set([
    ...(judgments.matches ?? []).filter((entry) => entry.verdict === 'match').map((entry) => entry.finding),
    ...(judgments.adjudications ?? []).map((entry) => entry.finding),
  ]);
  const open = findings.map((finding) => finding.blind).filter((blind) => !judged.has(blind));
  if (open.length === 0) return;
  fail(`judgments.json has no match and no adjudication for ${open.length} findings: ${listSome(open)}`);
}

// The production loop stops at this round when the round does not pass.
const MAX_LOOP_ROUNDS = 5;

// The fix step after one round of a review loop. It plans a repair for every finding that can stand:
// - fixes: the fix patch of each known defect that a finding of the round matches, and before it the patches that it
//   needs through `fix_after`, also indirectly. A needed patch that no finding of the round matched gets
//   `pulled: true`; the plan pulls in no defect that an earlier round fixed (`applied`). A matched defect stays in
//   the plan also when an earlier round fixed it, because a later repair can bring the defect back: `loop` drops its
//   patch only when the tree of the round still holds the fix. The order takes, again and again, the first known
//   defect in known-list order whose `fix_after` ids are all placed, or fixed by an earlier round and not in the plan.
// - extras: the stable ids of the findings without a `match` answer that the judge rated `valid`. The fixer agent
//   repairs them.
// - rejections: the findings without a `match` answer rated `wrong` or `unknown`, with the judge's reason, for the
//   rejection comment. The reason is one escaped line (escapeDisplay), so a line break of it cannot start another
//   entry of the comment that the next delta reviewer reads.
// It stops before it plans when the judge did not answer a candidate pair of a finding of the round (pairWanted, as
// `pairs` builds them) or did not rate a finding without a `match` answer.
export function fixPlan({ findings, judgments, known, applied = [] }) {
  const verdicts = new Map();
  for (const entry of judgments.matches ?? []) {
    if (!MATCH_VERDICTS.has(entry.verdict)) fail(`judgments.json has match verdict ${fieldOf(entry.verdict)}`);
    recordOnce(verdicts, `${entry.finding} ${entry.known}`, entry.verdict, `${fieldOf(entry.finding)} and ${fieldOf(entry.known)}`);
  }
  const candidates = findings.flatMap((finding) =>
    known
      .filter((item) => pairWanted('code', finding, item))
      .map((item) => ({ finding: finding.blind, known: item.id })),
  );
  requirePairAnswers(candidates, verdicts);
  requireJudgedFindings(findings, judgments);
  const byId = new Map(known.map((item) => [item.id, item]));
  const matched = new Map();
  for (const entry of judgments.matches ?? []) {
    if (entry.verdict !== 'match') continue;
    if (!matched.has(entry.finding)) matched.set(entry.finding, []);
    matched.get(entry.finding).push(entry.known);
  }
  const ratings = new Map();
  const qualities = new Map();
  for (const entry of judgments.adjudications ?? []) {
    if (!RATINGS.has(entry.rating)) fail(`judgments.json has rating ${fieldOf(entry.rating)}`);
    recordOnce(ratings, entry.finding, entry.rating, fieldOf(entry.finding));
    const quality = validateAdjudicationQuality(entry, 'judgments.json');
    if (entry.rating === 'valid') {
      recordOnce(qualities, entry.finding, quality, `${fieldOf(entry.finding)} quality`);
    }
  }
  const reasons = new Map((judgments.adjudications ?? []).map((entry) => [entry.finding, entry.reason]));
  const done = new Set(applied);
  // Each known defect to fix, with true when only a fix_after list needs it.
  const wanted = new Map();
  const extras = [];
  const rejections = [];
  for (const finding of findings) {
    const hits = matched.get(finding.blind);
    if (hits) {
      for (const id of hits) {
        if (!byId.has(id))
          fail(`judgments.json pairs ${finding.blind} with ${id}, which is not a known defect of its case`);
        wanted.set(id, false);
      }
      continue;
    }
    const rating = ratings.get(finding.blind);
    if (rating === 'valid') extras.push(finding.id);
    else rejections.push({ finding: finding.id, rating, reason: escapeDisplay(String(reasons.get(finding.blind))) });
  }
  const pull = (id) => {
    for (const after of byId.get(id).fix_after ?? []) {
      if (!byId.has(after)) fail(`known defect ${id} lists ${after} in fix_after, which is not a known defect`);
      if (done.has(after) || wanted.has(after)) continue;
      wanted.set(after, true);
      pull(after);
    }
  };
  for (const id of Array.from(wanted.keys())) pull(id);
  const fixes = [];
  const placed = new Set(applied.filter((id) => !wanted.has(id)));
  const remaining = known.filter((item) => wanted.has(item.id));
  while (remaining.length) {
    const next = remaining.findIndex((item) => (item.fix_after ?? []).every((after) => placed.has(after)));
    if (next === -1) fail(`the fix_after lists of ${remaining.map((item) => item.id).join(', ')} form a cycle`);
    const [item] = remaining.splice(next, 1);
    if (typeof item.fix !== 'string' || !item.fix) fail(`known defect ${item.id} has no fix patch`);
    const fix = { known: item.id, patch: item.fix };
    fixes.push(wanted.get(item.id) ? { ...fix, pulled: true } : fix);
    placed.add(item.id);
  }
  return { fixes, extras, rejections };
}

// The loop ends after a round that leaves no finding open, and after round 5. `repairs` holds `fixes`, the fixes of
// the known defects that the fix step repairs, and `extras`, the valid extra findings for the fixer. The fix step
// repairs every finding that stands, so no fix and no extra means that no finding stands. `loop` asks with the fix
// plan first, then with the fixes whose defects stand in the tree of the round (see prepare.mjs prepareLoop).
export function loopEnds(round, { fixes, extras }) {
  return round >= MAX_LOOP_ROUNDS || (fixes.length === 0 && extras.length === 0);
}

// Sorts findings by the judge's answers: the known defects that they found, the known defects of their `unknown`
// pairs, the count of `unknown` pairs, the protected decisions that they re-argue, and the ratings of the findings
// without a `match` answer. A re-argued decision changes no other count, so the finding keeps its rating.
// `doubtfulExtras` counts the valid extras that have an `unknown` pair: such an extra can repeat a known defect.
function judgeFindings(findings, { matched, unsure, ratings, qualities, reargued }) {
  const result = {
    found: new Set(),
    doubtful: new Set(),
    unknownPairs: 0,
    reargued: new Set(),
    validExtras: 0,
    validDefects: 0,
    validPlausible: 0,
    validNits: 0,
    qualityRated: 0,
    doubtfulExtras: 0,
    wrong: 0,
    unknown: 0,
    unjudged: 0,
  };
  for (const finding of findings) {
    for (const id of unsure.get(finding.blind) ?? []) {
      result.doubtful.add(id);
      result.unknownPairs += 1;
    }
    for (const id of reargued.get(finding.blind) ?? []) result.reargued.add(id);
    const hits = matched.get(finding.blind);
    if (hits) {
      for (const id of hits) result.found.add(id);
      continue;
    }
    const rating = ratings.get(finding.blind);
    if (rating === 'valid') {
      result.validExtras += 1;
      const quality = qualities?.get(finding.blind);
      if (quality === 'defect') {
        result.validDefects += 1;
        result.qualityRated += 1;
      } else if (quality === 'plausible') {
        result.validPlausible += 1;
        result.qualityRated += 1;
      } else if (quality === 'nit') {
        result.validNits += 1;
        result.qualityRated += 1;
      }
      if (unsure.has(finding.blind)) result.doubtfulExtras += 1;
    } else if (rating === 'wrong') result.wrong += 1;
    else if (rating === 'unknown') result.unknown += 1;
    else result.unjudged += 1;
  }
  return result;
}

// A round's time is its slowest reviewer and its tokens are the sum; one reviewer without a value leaves both open.
// `found` lists the known defects that the findings of the round matched. `fixer` tells if the meta.json of the round
// records a fix step after the round, and `fixerSeconds` and `fixerTokens` are the time and the tokens of that step.
// `knownRepair` and `extraRepair` come from the record of that fix step (`fix`, `fixAlreadyApplied`, `fixedByFixer`,
// and `fixerChangedNothing`, see prepare.mjs prepareLoop) and from the fixer reply (`fixer.replies`, see
// transcriptsCommand): `knownRepair` tells if it repaired a known defect that a finding of the round matched, with a
// fix patch that applied or through the fixer. A patch that the tree already held and a pulled-in patch repair no
// finding of the round. A defect that the fixer got counts only when the fixer patch changed the tree and the fixer
// replied `repaired` for a finding of the round that matches the defect. `extraRepair` tells if the fixer repaired
// valid extra findings: the fix step gave valid extras to the fixer, the fixer patch changed the tree, and the fixer
// replied `repaired` for at least one of these extras. A finding without a reply counts as not repaired.
function scoreRound(round, knownIds, judged, meta) {
  const costs = round.blocks.map((block) => meta?.reviewers?.[block.reviewer]);
  const { found } = judgeFindings(round.findings, judged);
  const present = new Set(meta?.fixAlreadyApplied ?? []);
  const byFixer = new Set(meta?.fixedByFixer ?? []);
  const replies = meta?.fixer?.replies ?? {};
  // The fixer repaired one of the findings `ids` when its patch changed the tree and it replied `repaired` for at
  // least one of them.
  const fixerRepaired = (ids) => !meta?.fixerChangedNothing && ids.some((id) => replies[id] === 'repaired');
  const matching = (known) => round.findings.filter((finding) => judged.matched.get(finding.blind)?.has(known));
  const repaired = (fix) =>
    !fix.pulled &&
    !present.has(fix.known) &&
    (!byFixer.has(fix.known) || fixerRepaired(matching(fix.known).map((finding) => finding.id)));
  const repairedFixes = (meta?.fix?.fixes ?? []).filter(repaired);
  return {
    round: round.round,
    mode: meta?.mode ?? null,
    seconds: costs.every((cost) => typeof cost?.seconds === 'number')
      ? Math.max(...costs.map((cost) => cost.seconds))
      : null,
    tokens: total(costs.map((cost) => cost?.tokens)),
    costUsd: total(costs.map((cost) => cost?.costUsd)),
    found: knownIds.filter((id) => found.has(id)),
    repaired: repairedFixes.map((fix) => fix.known),
    knownRepair: repairedFixes.length > 0,
    extraRepair: fixerRepaired(meta?.fix?.extras ?? []),
    fixer: Boolean(meta?.fixer),
    fixerSeconds: typeof meta?.fixer?.seconds === 'number' ? meta.fixer.seconds : 0,
    fixerTokens: typeof meta?.fixer?.tokens === 'number' ? meta.fixer.tokens : 0,
    verdicts: round.blocks.map((block) => ({ reviewer: block.reviewer, verdict: block.verdict })),
    verdict: roundVerdict(round.blocks.map((block) => block.verdict)),
  };
}

// A message that a model served: neither a failed request (`failed: true`), which no model served, nor an aborted
// request (`aborted: true`), which no tier served.
const servedMessage = (message) => !message.failed && !message.aborted;

// The reasons of one agent entry against its setting: the configuration of its run for a reviewer, the fixer setting
// of its loop for a fixer. The checks cover the model of each message, the effort that was active at each message of
// the model of the setting, and the served tier of these messages (only for a setting with a tier). A failed request
// stays out of the model and served-tier checks, because no model served it; an aborted request stays out of the
// served-tier check only, because its model ran but no tier served it. An entry needs at least one served message
// (see servedMessage), and, for a setting with a tier, a served message of the setting model at that tier. An entry
// without a served message still gets the model, effort, and tier reasons of its messages.
function configReasons(setting, label, entry) {
  if (!Array.isArray(entry?.messages)) return [`${label}: no transcript facts`];
  const reasons = entry.messages.some(servedMessage) ? [] : [`${label}: no served assistant message`];
  // Each value that the transcript gives is a refusalField: a reason shows it as one field.
  const shown = (value) => refusalField(String(value));
  for (const model of distinct(entry.messages.filter((message) => !message.failed).map((message) => message.model))) {
    if (model !== setting.model) reasons.push(`${label}: model ${shown(model)}, not ${setting.model}`);
  }
  const own = entry.messages.filter((message) => message.model === setting.model);
  for (const effort of distinct(own.map((message) => message.effort ?? null))) {
    if (effort !== setting.effort) reasons.push(`${label}: effort ${shown(effort)}, not ${setting.effort}`);
  }
  if (setting.tier === null || setting.tier === undefined) return reasons;
  const tiers = distinct(own.filter(servedMessage).map((message) => message.servedTier));
  for (const tier of tiers) {
    if (tier !== setting.tier) reasons.push(`${label}: served tier ${shown(tier)}, not ${setting.tier}`);
  }
  if (!tiers.includes(setting.tier)) reasons.push(`${label}: no message served at tier ${setting.tier}`);
  return reasons;
}

// The reason of an agent whose transcript holds more than one task (see transcriptFacts `revived`).
const REVIVED_AGENT = 'revived agent';
// The reason of a run without a configuration whose agents name no omp version (see scoreRun).
const NO_VERSION_EVIDENCE = 'no omp version evidence; run score.mjs transcripts again';

// A run proves its configuration with the transcript facts of each reviewer, and a loop proves its fixer setting
// (`fixerConfig`, from `prepare.mjs agents`) with the transcript facts of the fixer of each round that ran one or that
// gave findings to the fixer; a run without a configuration has no configuration to prove. A loop with a
// configuration and a fixer entry but without a fixer setting cannot prove its fixer. Every run must show, by the
// `readScope` of each reviewer entry, that the reviewer read only the inputs of the run, and must hold a review in the
// block of each reviewer of each round: a block that is missing, unreadable, or `blocked` holds no review. The
// production loop does not post such a round, so the run does not show the review of its arm. A reviewer or fixer
// whose transcript shows a revived agent (`revived`, see transcriptFacts) makes the run invalid with the reason
// REVIVED_AGENT. A bundled reviewer whose transcript gave no valid structured reply, or whose transcript an omp of
// another version than the vendored agents wrote, has `replyError` (see transcriptsCommand), which makes the run
// invalid too. Each reviewer is `{ label, verdict, entry }` and each fixer is `{ label, entry }`, where verdict is the
// verdict of the block and entry is the meta.json entry (undefined for a fixer without an entry).
function invalidReasons(config, reviewers, { fixerConfig = null, fixers = [] } = {}) {
  const reasons = [];
  for (const { label, verdict, entry } of reviewers) {
    if (!REVIEW_VERDICTS.has(verdict)) reasons.push(`${label}: no review (${verdict})`);
    reasons.push(...reviewerReasons(config, label, entry));
  }
  for (const { label, entry } of fixers) if (entry?.revived) reasons.push(`${label}: ${REVIVED_AGENT}`);
  if (!config) return reasons;
  for (const { label, entry } of fixers) {
    reasons.push(...(fixerConfig ? configReasons(fixerConfig, label, entry) : [`${label}: no fixer setting`]));
  }
  return reasons;
}

// The invalid reasons that the transcript facts of the reviewer `label` (its meta.json `entry`) give without a review
// verdict: a revived agent, a reply error, the setting (configReasons against `config`, when the run has one), the
// omp version (pinReasons), and the reads outside its inputs. invalidReasons (`report`) and settingsCommand (the
// probe) both use it, so the probe accepts a configuration by the rule of `report`.
function reviewerReasons(config, label, entry) {
  const reasons = [];
  if (entry?.revived) reasons.push(`${label}: ${REVIVED_AGENT}`);
  if (entry?.replyError) reasons.push(`${label}: ${entry.replyError}`);
  if (config) reasons.push(...configReasons(config, label, entry));
  reasons.push(...pinReasons(label, entry));
  const outside = entry?.readScope?.outside ?? [];
  if (outside.length) {
    reasons.push(`${label}: read outside its inputs: ${listSome(outside.map(refusalField), LISTED_READS)}`);
  }
  return reasons;
}

// The invalid reasons that the transcript facts of the manager `label` (its meta.json `entry`) give: a revived agent,
// the manager setting `setting` (configReasons) when it is not null, and the omp version (pinReasons). managerStage
// (`report`) and settingsCommand (the probe) both use it.
export function managerReasons(setting, label, entry) {
  const reasons = entry?.revived ? [`${label}: ${REVIVED_AGENT}`] : [];
  if (setting) reasons.push(...configReasons(setting, label, entry));
  reasons.push(...pinReasons(label, entry));
  const outside = entry?.readScope?.outside ?? [];
  if (outside.length) {
    reasons.push(`${label}: read outside its inputs: ${listSome(outside.map(refusalField), LISTED_READS)}`);
  }
  return reasons;
}

// The `verified` omp release of SoT/toolchain.json (omp.mjs ompPins), read once.
let verifiedPin;
const verifiedOmp = () => (verifiedPin ??= ompPins().verified);

// The omp version rule of `report` for the transcript facts `entry` of the agent `label`: facts without a version,
// and facts of another omp release than the verified pin (see reportCommand, which stops on both). Entries without
// transcript facts give no version reason: configReasons names them. The capture of fixtures (capture.mjs) does not
// use it, so a Pin bump can still capture a newer release.
function pinReasons(label, entry) {
  if (!Array.isArray(entry?.messages)) return [];
  if (typeof entry.ompVersion !== 'string') return [`${label}: no omp version; run score.mjs transcripts again`];
  const verified = verifiedOmp();
  if (entry.ompVersion === verified) return [];
  return [`${label}: omp ${refusalField(entry.ompVersion)}, not omp ${verified}, the verified pin`];
}

// The transcript facts of the reviewers of a run, merged for the comparison tables. A failed or aborted request shows
// no served tier, so the model and served-tier values leave it out (see servedMessage).
function runFacts(entries) {
  const proven = entries.filter((entry) => Array.isArray(entry?.messages));
  const messages = proven.flatMap((entry) => entry.messages);
  const served = messages.filter(servedMessage);
  return {
    models: distinct(served.map((message) => message.model ?? null)),
    efforts: distinct(messages.map((message) => message.effort ?? null)),
    servedTiers: distinct(served.map((message) => message.servedTier ?? null)),
    sideCallTokens: sum(proven.flatMap((entry) => entry.sideCalls ?? []).map((call) => call.tokens ?? 0)),
  };
}

const isKeptVerdict = (verdict) => verdict === 'reproduced' || verdict === 'keep';
const isFilteredVerdict = (verdict) => verdict === 'rejected' || verdict === 'reject' || verdict === 'downgrade';

// The manager stage of a run (see ../SKILL.md, Stages). A run takes part when its meta.json, or the meta.json of its
// round 1, records the manager setting `managerConfig`, which `prepare.mjs case` writes when `agents` wrote a manager.
// Its stage is complete when each finding of the run has a verdict in the verdict file of its round (`managerVerdicts`
// of the round meta) and, in a run with a configuration, the manager of each round with findings has transcript facts
// that show the manager setting (see configReasons). `status` is `none` (the run does not take part), `incomplete`,
// or `complete`; `reasons` names what keeps a run that takes part from a complete stage. A complete stage gives `kept`,
// the known defects kept findings matched, and `rejectedTrue`, the count of filtered findings that matched
// a known defect or that the judge rated valid. A run without findings needs no manager, so its stage is complete.
function managerStage({ findings, metaOf, judged, knownIds, config, managerConfig, hasRounds }) {
  const empty = {
    kept: null,
    rejectedTrue: null,
    rejectedKnown: null,
    keptDefects: null,
    rejectedDefects: null,
    rejectedPlausible: null,
    rejectedNits: null,
    rejectedWrong: null,
    keptWrong: null,
    downgradedNits: null,
    downgradedWrong: null,
    downgraded: null,
    verifierSeconds: null,
    verifierCostUsd: null,
  };
  if (!managerConfig) return { status: 'none', reasons: [], ...empty };
  const verdictOf = (finding) => metaOf(finding.round ?? 1)?.managerVerdicts?.[finding.id];
  const open = findings.filter((finding) => verdictOf(finding) === undefined).map((finding) => finding.id);
  const reasons = open.length ? [`no manager verdict for ${listSome(open, LISTED_READS)}`] : [];
  const findingRounds = distinct(findings.map((finding) => finding.round ?? 1));
  for (const round of findingRounds) {
    const label = hasRounds ? `round-${round}/${MANAGER_NAME}` : MANAGER_NAME;
    const entry = metaOf(round)?.manager?.agents?.[MANAGER_NAME];
    reasons.push(...managerReasons(config && open.length === 0 ? managerConfig : null, label, entry));
  }
  if (reasons.length) return { status: 'incomplete', reasons, ...empty };
  const rawFound = judgeFindings(findings, judged).found;
  const keptFound = judgeFindings(
    findings.filter((finding) => isKeptVerdict(verdictOf(finding))),
    judged,
  ).found;
  const isKnown = (finding) => judged.matched.has(finding.blind);
  const isValidExtra = (finding) => !isKnown(finding) && judged.ratings.get(finding.blind) === 'valid';
  const isWrongExtra = (finding) => !isKnown(finding) && judged.ratings.get(finding.blind) === 'wrong';
  const qualityOf = (finding) => judged.qualities?.get(finding.blind);
  const isTrue = (finding) => isKnown(finding) || judged.ratings.get(finding.blind) === 'valid';
  const managerEntries = findingRounds.map((round) => metaOf(round)?.manager?.agents?.[MANAGER_NAME]);
  const secondsValues = managerEntries
    .map((entry) => entry?.seconds)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const costValues = managerEntries
    .map((entry) => entry?.costUsd)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  return {
    status: 'complete',
    reasons: [],
    kept: knownIds.filter((id) => keptFound.has(id)),
    rejectedTrue: findings.filter((finding) => isFilteredVerdict(verdictOf(finding)) && isTrue(finding)).length,
    rejectedKnown: knownIds.filter((id) => rawFound.has(id) && !keptFound.has(id)).length,
    keptDefects: findings.filter(
      (finding) => isKeptVerdict(verdictOf(finding)) && isValidExtra(finding) && qualityOf(finding) === 'defect',
    ).length,
    rejectedDefects: findings.filter(
      (finding) => isFilteredVerdict(verdictOf(finding)) && isValidExtra(finding) && qualityOf(finding) === 'defect',
    ).length,
    rejectedPlausible: findings.filter(
      (finding) => isFilteredVerdict(verdictOf(finding)) && isValidExtra(finding) && qualityOf(finding) === 'plausible',
    ).length,
    rejectedNits: findings.filter(
      (finding) => isFilteredVerdict(verdictOf(finding)) && isValidExtra(finding) && qualityOf(finding) === 'nit',
    ).length,
    rejectedWrong: findings.filter((finding) => isFilteredVerdict(verdictOf(finding)) && isWrongExtra(finding)).length,
    keptWrong: findings.filter((finding) => isKeptVerdict(verdictOf(finding)) && isWrongExtra(finding)).length,
    downgradedNits: findings.filter(
      (finding) => verdictOf(finding) === 'downgrade' && isValidExtra(finding) && qualityOf(finding) === 'nit',
    ).length,
    downgradedWrong: findings.filter((finding) => verdictOf(finding) === 'downgrade' && isWrongExtra(finding)).length,
    downgraded: findings.filter((finding) => verdictOf(finding) === 'downgrade').length,
    verifierSeconds: findingRounds.length > 0 && secondsValues.length > 0 ? sum(secondsValues) : null,
    verifierCostUsd: costValues.length > 0 ? Number(sum(costValues).toFixed(6)) : null,
  };
}

// A run is a loop when it has round folders (a `code` case built with `case --loop`); every other run is a single
// review. A run's time and tokens are the sums over its rounds; its found defects and finding counts cover every
// round; its verdicts are those of its last round. A known defect is unresolved in a run when the run did not find it
// and the judge answered `unknown` for a pair of it with at least one finding of the run. `unknownPairs` counts every
// `unknown` pair answer of the run, also those that cannot change recall, such as a finding that may repeat a known
// defect the run found. `doubtfulExtras` counts the valid extras of the run that have an `unknown` pair (see
// judgeFindings), so the report tells such an extra from an unknown pair of a matched finding. `reargued` lists the
// protected decisions of the case that a finding of the run re-argues (a
// reargued `match` answer), each once, in the order of the case's list. They are no known defects, so they count in
// neither `known` nor recall. `diffCoverages` lists the read coverage (`diffCoverage`, see transcriptsCommand) of each
// reviewer of each round that has one, and `lowestDiffCoverage` is the lowest of them, so the Runs table shows the
// reviewer that read the least of its own diff. The read coverage is an observation: it makes no run invalid. `control`
// tells whether the case is a control case. `manager` is the manager stage of the run (see managerStage), and
// `finalFound`, only for a loop, lists the known defects that a fix step of the loop repaired (see scoreRound).
function scoreRun(run, caseEntry, judged, metas) {
  const knownIds = caseEntry.known.map((item) => item.id);
  const protectedIds = (caseEntry.protected ?? []).map((item) => item.id);
  const metaOf = (round) => metas[run.hasRounds ? `${run.key}/round-${round}` : run.key];
  const config = metas[run.key]?.config ?? metaOf(1)?.config ?? null;
  const rounds = [...run.rounds.values()].sort((a, b) => a.round - b.round);
  const reviewers = rounds.flatMap((round) =>
    round.blocks.map((block) => ({
      label: run.hasRounds ? `round-${round.round}/${block.reviewer}` : block.reviewer,
      verdict: block.verdict,
      entry: metaOf(round.round)?.reviewers?.[block.reviewer],
    })),
  );
  const diffCoverages = reviewers
    .map((reviewer) => reviewer.entry?.diffCoverage)
    .filter((value) => typeof value === 'number');
  // The fixer of each loop round that ran one (`fixer.agents` of the round meta.json), against the fixer setting. A
  // round whose fix step gave findings to the fixer (`fix.extras` or `fixedByFixer`) needs the transcript facts of its
  // fixer: a repair by hand (`loop --fixer-patch`) or by an agent of another setting changes the later rounds too. Such
  // a round without a fixer entry gets the entry `fixer-1` without facts. Only a loop round has a fixer.
  const fixerConfig = metas[run.key]?.fixerConfig ?? metaOf(1)?.fixerConfig ?? null;
  const fixers = rounds.flatMap((round) => {
    const meta = metaOf(round.round);
    const agents = Object.entries(meta?.fixer?.agents ?? {});
    const needed = (meta?.fix?.extras ?? []).length > 0 || (meta?.fixedByFixer ?? []).length > 0;
    if (needed && agents.length === 0) agents.push([FIXER_NAME, undefined]);
    return agents.map(([name, entry]) => ({ label: `round-${round.round}/${name}`, entry }));
  });
  const roundScores = rounds.map((round) => scoreRound(round, knownIds, judged, metaOf(round.round)));
  const runFindings = rounds.flatMap((round) => round.findings);
  const all = judgeFindings(runFindings, judged);
  const managerConfig = metas[run.key]?.managerConfig ?? metaOf(1)?.managerConfig ?? null;
  const manager = managerStage({
    findings: runFindings,
    metaOf,
    judged,
    knownIds,
    config,
    managerConfig,
    hasRounds: run.hasRounds,
  });
  const repaired = new Set(roundScores.flatMap((round) => round.repaired));
  // A round is caused only by extra findings when the fix step after the round before it repaired valid extra findings
  // and no known defect (see scoreRound). A finding that needed no repair, such as a repeat of a fixed defect whose fix
  // the tree holds or a finding that the fixer found `not present`, causes no round.
  const extraOnlyRounds = roundScores.filter(
    (_, index) => index > 0 && roundScores[index - 1].extraRepair && !roundScores[index - 1].knownRepair,
  ).length;
  const last = roundScores.at(-1);
  // Every agent of the run with its label: the reviewers, the fixers, and the manager of each round.
  const runAgents = [
    ...reviewers,
    ...fixers,
    ...rounds.map((round) => ({
      label: run.hasRounds ? `round-${round.round}/${MANAGER_NAME}` : MANAGER_NAME,
      entry: metaOf(round.round)?.manager?.agents?.[MANAGER_NAME],
    })),
  ];
  // A bundled run (meta.json `bundledOmp`) whose transcript shows another omp version, or none, than its vendored
  // agents is invalid (see transcriptsCommand `replyError`), and its version stays in that reason. Such a run is
  // outside the comparison, so its version does not join the one-version check of `report`, but it joins the
  // verified-pin check (`knownOmpVersions`).
  const bundledOmp = metas[run.key]?.bundledOmp;
  const versionRejected =
    typeof bundledOmp === 'string' &&
    reviewers.some(({ entry }) => entry !== undefined && entry.ompVersion !== bundledOmp);
  const versionedAgents = versionRejected ? [] : runAgents;
  const knownOmpVersions = distinct(
    runAgents.map(({ entry }) => entry?.ompVersion).filter((version) => typeof version === 'string'),
  );
  // A run without a configuration proves nothing else of its agents, but it must show the omp version of its
  // transcripts, or `report` cannot check it (see reportCommand).
  const versionReasons = config === null && knownOmpVersions.length === 0 ? [NO_VERSION_EVIDENCE] : [];
  return {
    case: run.case,
    arm: run.arm,
    run: run.run,
    split: caseEntry.split ?? null,
    config,
    invalid: [...invalidReasons(config, reviewers, { fixerConfig, fixers }), ...versionReasons],
    known: knownIds.length,
    found: knownIds.filter((id) => all.found.has(id)),
    recall: knownIds.length ? all.found.size / knownIds.length : null,
    escaped: knownIds.filter((id) => !all.found.has(id)).length,
    validExtras: all.validExtras,
    validDefects: all.validDefects,
    validPlausible: all.validPlausible,
    validNits: all.validNits,
    qualityRated: all.qualityRated,
    doubtfulExtras: all.doubtfulExtras,
    wrong: all.wrong,
    unknown: all.unknown,
    unjudged: all.unjudged,
    extraOnlyRounds,
    unresolved: knownIds.filter((id) => all.doubtful.has(id) && !all.found.has(id)).length,
    unknownPairs: all.unknownPairs,
    reargued: protectedIds.filter((id) => all.reargued.has(id)),
    diffCoverages,
    lowestDiffCoverage: summarize(diffCoverages).min,
    missingReads: sum(reviewers.map((reviewer) => reviewer.entry?.readScope?.missing?.length ?? 0)),
    seconds: total(roundScores.map((round) => round.seconds)),
    tokens: total(roundScores.map((round) => round.tokens)),
    costUsd: total(roundScores.map((round) => round.costUsd)),
    fixerSeconds: sum(roundScores.map((round) => round.fixerSeconds)),
    fixerTokens: sum(roundScores.map((round) => round.fixerTokens)),
    ...runFacts(reviewers.map((reviewer) => reviewer.entry)),
    verdicts: last.verdicts,
    roundVerdict: last.verdict,
    loop: run.hasRounds,
    rounds: roundScores,
    control: caseEntry.control === true,
    seeded: caseEntry.seeded ?? null,
    manager,
    finalFound: run.hasRounds ? knownIds.filter((id) => repaired.has(id)) : null,
    // The omp versions that the transcripts of the reviewers, fixers, and managers of the run name (see
    // transcriptFacts `ompVersion`), and, for a run with a configuration, the agents whose transcript facts name no
    // omp version; `report` compares only runs of one known omp version. A bundled run that its omp version made
    // invalid has none of them (see versionRejected). `knownOmpVersions` holds every version that an agent of the run
    // names, also of such a bundled run; `report` stops unless each is the verified pin.
    ompVersions: distinct(
      versionedAgents.map(({ entry }) => entry?.ompVersion).filter((version) => typeof version === 'string'),
    ),
    knownOmpVersions,
    unversioned: config
      ? versionedAgents
          .filter(({ entry }) => Array.isArray(entry?.messages) && typeof entry.ompVersion !== 'string')
          .map(({ label }) => label)
      : [],
  };
}

// metas maps `<case>/<arm>/<run>` to the content of that run's meta.json, and `<case>/<arm>/<run>/round-<r>` to the
// meta.json of a round folder. Summaries leave out invalid runs. The read coverage of a summary is the mean over the
// reviewers of its runs, not over the runs, so a run counts with the number of its reviewers that have a value.
export function scoreRuns({ findings: findingsDoc, pairs: pairsDoc, judgments, metas = {} }) {
  const caseEntries = new Map(pairsDoc.cases.map((entry) => [entry.case, entry]));
  const knownByCase = new Map(pairsDoc.cases.map((entry) => [entry.case, entry.known.map((item) => item.id)]));
  // A pairs.json of an earlier version has no protected decisions and no protected pairs.
  const protectedByCase = new Map(
    pairsDoc.cases.map((entry) => [entry.case, (entry.protected ?? []).map((item) => item.id)]),
  );
  const byBlind = new Map(findingsDoc.findings.map((finding) => [finding.blind, finding]));
  const runs = new Map();
  const roundOf = ({ case: caseId, arm, run, round }) => {
    const key = `${caseId}/${arm}/${run}`;
    if (!runs.has(key)) runs.set(key, { key, case: caseId, arm, run, hasRounds: false, rounds: new Map() });
    const entry = runs.get(key);
    if (round !== undefined) entry.hasRounds = true;
    const number = round ?? 1;
    if (!entry.rounds.has(number)) entry.rounds.set(number, { round: number, blocks: [], findings: [] });
    return entry.rounds.get(number);
  };
  for (const block of findingsDoc.blocks) {
    if (!knownByCase.has(block.case)) fail(`pairs.json has no case ${block.case}; run score.mjs pairs first`);
    roundOf(block).blocks.push(block);
  }
  const judged = readJudgments(judgments, byBlind, knownByCase, protectedByCase);
  requirePairAnswers(
    pairsDoc.cases.flatMap((entry) => entry.runs.flatMap((run) => run.pairs)),
    judged.verdicts,
  );
  requireRearguedAnswers(
    pairsDoc.cases.flatMap((entry) => entry.runs.flatMap((run) => run.protectedPairs ?? [])),
    judged.rearguedAnswers,
  );
  for (const finding of findingsDoc.findings) roundOf(finding).findings.push(finding);
  const runScores = [...runs.values()]
    .map((run) => scoreRun(run, caseEntries.get(run.case), judged, metas))
    .sort((a, b) => compare(a.case, b.case) || compare(a.arm, b.arm) || runNumber(a.run) - runNumber(b.run));
  const groups = new Map();
  for (const run of runScores.filter((entry) => entry.invalid.length === 0)) {
    const key = `${run.case}/${run.arm}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const mean = (runsOfArm, field) => summarize(runsOfArm.map((run) => run[field])).mean;
  const summaries = [...groups.values()].map((runsOfArm) => ({
    case: runsOfArm[0].case,
    arm: runsOfArm[0].arm,
    runs: runsOfArm.length,
    known: runsOfArm[0].known,
    recall: summarize(runsOfArm.map((run) => run.recall)),
    validExtras: mean(runsOfArm, 'validExtras'),
    validDefects: mean(runsOfArm, 'validDefects'),
    validPlausible: mean(runsOfArm, 'validPlausible'),
    validNits: mean(runsOfArm, 'validNits'),
    qualityRated: sum(runsOfArm.map((run) => run.qualityRated)),
    doubtfulExtras: mean(runsOfArm, 'doubtfulExtras'),
    wrong: mean(runsOfArm, 'wrong'),
    unknown: mean(runsOfArm, 'unknown'),
    unresolved: mean(runsOfArm, 'unresolved'),
    unknownPairs: mean(runsOfArm, 'unknownPairs'),
    reargued: summarize(runsOfArm.map((run) => run.reargued.length)).mean,
    diffCoverage: summarize(runsOfArm.flatMap((run) => run.diffCoverages)).mean,
    seconds: summarize(runsOfArm.map((run) => run.seconds)),
    tokens: summarize(runsOfArm.map((run) => run.tokens)),
  }));
  return { summaries, runs: runScores };
}

// mulberry32: a small seeded generator, so that a report gives the same intervals each time.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = Math.imul(state ^ (state >>> 15), state | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

// The quantile `share` of sorted values, with linear interpolation between the two nearest values.
function quantile(sorted, share) {
  const position = (sorted.length - 1) * share;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

const meanOf = (values) => sum(values) / values.length;

// A two-level paired bootstrap. Each case is `{ values, references, weight = 1 }`: the values of the runs of a column
// and of the reference column in the case. The statistic of a set of cases is the sum of mean(values) -
// mean(references) over the cases, divided by the sum of their weights. A resample draws as many cases as there are,
// with replacement, and then, in each drawn case, as many runs of each column as the case has, with replacement. With
// `fixedCases`, a resample takes each case once and draws only its runs: the interval then shows the run noise of
// these cases only. A list of one run gives that run and draws no random number. `sd` is the standard deviation of the
// resampled statistics, and `differing` counts the cases whose two means differ.
export function pairedBootstrap(cases, { seed = 1, resamples = 10000, level = 0.9, fixedCases = false } = {}) {
  const items = cases.map(({ values, references, weight = 1 }) => ({ values, references, weight }));
  const differing = items.filter((item) => meanOf(item.values) !== meanOf(item.references)).length;
  const weight = sum(items.map((item) => item.weight));
  const none = { estimate: null, low: null, high: null, sd: null, cases: cases.length, differing, resamples };
  if (weight === 0) return none;
  const estimate = sum(items.map((item) => meanOf(item.values) - meanOf(item.references))) / weight;
  const random = seededRandom(seed);
  const draw = (list) => {
    if (list.length === 1) return list[0];
    let drawn = 0;
    for (let index = 0; index < list.length; index += 1) drawn += list[Math.floor(random() * list.length)];
    return drawn / list.length;
  };
  const statistics = [];
  for (let resample = 0; resample < resamples; resample += 1) {
    let difference = 0;
    let drawnWeight = 0;
    for (let index = 0; index < items.length; index += 1) {
      const item = fixedCases ? items[index] : items[Math.floor(random() * items.length)];
      difference += draw(item.values) - draw(item.references);
      drawnWeight += item.weight;
    }
    if (drawnWeight !== 0) statistics.push(difference / drawnWeight);
  }
  statistics.sort((a, b) => a - b);
  const center = meanOf(statistics);
  return {
    estimate,
    low: quantile(statistics, (1 - level) / 2),
    high: quantile(statistics, (1 + level) / 2),
    sd: Math.sqrt(meanOf(statistics.map((value) => (value - center) ** 2))),
    cases: cases.length,
    differing,
    resamples,
  };
}

// The complementary error function (Numerical Recipes `erfcc`, fractional error below 1.2e-7).
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const terms = [
    -1.26551223, 1.00002368, 0.37409196, 0.09678418, -0.18628806, 0.27886807, -1.13520398, 1.48851587, -0.82215223,
    0.17087277,
  ];
  const series = terms.reduceRight((result, term) => term + t * result, 0);
  const value = t * Math.exp(-z * z + series);
  return x >= 0 ? value : 2 - value;
}

export const normalCdf = (x) => 0.5 * erfc(-x / Math.SQRT2);
const normalDensity = (x) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);

// The quantile of the standard normal distribution: the rational approximation of P. J. Acklam, then one Newton step
// on normalCdf.
export function normalQuantile(share) {
  if (!(share > 0 && share < 1)) fail(`normalQuantile needs a share between 0 and 1, not ${share}`);
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const polynomial = (coefficients, x, last) => coefficients.reduce((result, term) => result * x + term, 0) * x + last;
  const tail = (q) => polynomial(c, q, 2.938163982698783) / polynomial(d, q, 1);
  const low = 0.02425;
  let x;
  if (share < low) x = tail(Math.sqrt(-2 * Math.log(share)));
  else if (share > 1 - low) x = -tail(Math.sqrt(-2 * Math.log(1 - share)));
  else {
    const q = share - 0.5;
    x = (polynomial(a, q * q, 2.506628277459239) * q) / polynomial(b, q * q, 1);
  }
  return x - (normalCdf(x) - share) / normalDensity(x);
}

// A sequential decision looks at most this many times: look k has k runs per case.
export const MAX_LOOKS = 4;
// The one-sided error of a not-worse decision.
const DECISION_ALPHA = 0.05;

// The error that each of `looks` equally spaced looks spends, from the O'Brien-Fleming spending function of Lan and
// DeMets (Biometrika 70, 1983): alpha(t) = 2 - 2 Phi(z(1 - alpha / 2) / sqrt(t)), and look k spends alpha(k / looks) -
// alpha((k - 1) / looks). The errors add up to `alpha`, so tests at these errors keep the chance of a false pass over
// all looks at most `alpha` (union bound).
export function spendingIncrements(looks, alpha = DECISION_ALPHA) {
  const zHalf = normalQuantile(1 - alpha / 2);
  const spent = (t) => (t === 0 ? 0 : 2 * (1 - normalCdf(zHalf / Math.sqrt(t))));
  return Array.from({ length: looks }, (_, index) => spent((index + 1) / looks) - spent(index / looks));
}

// The bet cap c of the betting test: one case can take at most this share of the capital.
export const BET_CAP = 0.9;
// The sides of the betting test (see bettingTest).
const BETTING_SIDES = new Set(['below', 'above', 'outside']);

// The capital after each value of `xs` (values in [0, 1]) of one betting process of Waudby-Smith and Ramdas
// ("Estimating means of bounded random variables by betting", JRSS-B 86(1), 2024, section 4). `direction` +1 bets that
// the mean is above `m` (K+: factor 1 + bet (x - m)), and -1 that it is below `m` (K-: factor 1 - bet (x - m)). The
// bet is the predictable plug-in sqrt(2 ln(odds) / (variance t ln(1 + t))), from the values before case t only: the
// variance is (1/4 + sum of (x_i - mean_i)^2) / t over the earlier cases, where mean_i = (1/2 + x_1 + ... + x_i) /
// (i + 1). The bet is cut at BET_CAP / m for K+ and BET_CAP / (1 - m) for K-, so one case keeps at least 1 - BET_CAP of
// the capital.
function bettingCapital(xs, m, direction, odds) {
  const cap = BET_CAP / (direction > 0 ? m : 1 - m);
  const capitals = [];
  let capital = 1;
  let sumOfValues = 0;
  let squares = 0;
  for (let t = 1; t <= xs.length; t += 1) {
    const variance = (0.25 + squares) / t;
    const bet = Math.min(cap, Math.sqrt((2 * Math.log(odds)) / (variance * t * Math.log(1 + t))));
    const x = xs[t - 1];
    capital *= 1 + direction * bet * (x - m);
    capitals.push(capital);
    sumOfValues += x;
    squares += (x - (0.5 + sumOfValues) / (t + 1)) ** 2;
  }
  return capitals;
}

// The betting test of the mean of the per-case values `effects` in [-1, 1], with the cases in the given order. It maps
// each value e to (e + 1) / 2 in [0, 1]. `bound` is in escaped defects per 50 known, so the bound of the mean is b =
// bound / 50:
// - `below` tests H0 "mean >= b" with K- at (1 + b) / 2; a rejection shows a mean below b.
// - `above` tests H0 "mean <= b" with K+ at (1 + b) / 2; a rejection shows a mean above b.
// - `outside` tests H0 "-|b| <= mean <= |b|" with the hedged capital max(K+ at (1 + |b|) / 2, K- at (1 - |b|) / 2) / 2;
//   a rejection shows a mean outside -|b| to |b|.
// The test stops at the first case at which the capital reaches the threshold 1 / alpha, and then rejects. By
// Ville's inequality, a true H0 gives a rejection with a chance of at most alpha. `capital` is the capital at the stop,
// else after the last case, and `stop` the number of cases at the stop, else null. A bet uses only the earlier cases,
// so the test of the first n cases of a list rejects exactly when the test of the whole list stops at n or before.
function bettingInOrder(effects, { bound, side = 'below', alpha = DECISION_ALPHA }) {
  if (!BETTING_SIDES.has(side)) fail(`bettingTest takes the side below, above, or outside, not ${side}`);
  if (!(Math.abs(bound) < 50)) fail(`bettingTest needs a bound between -50 and 50 per 50 known, not ${bound}`);
  if (effects.some((effect) => !(effect >= -1 && effect <= 1))) fail('bettingTest needs values from -1 to 1');
  const xs = effects.map((effect) => (effect + 1) / 2);
  const share = bound / 50;
  const processes =
    side === 'outside'
      ? [
          [0.5, bettingCapital(xs, (1 + Math.abs(share)) / 2, 1, 2 / alpha)],
          [0.5, bettingCapital(xs, (1 - Math.abs(share)) / 2, -1, 2 / alpha)],
        ]
      : [[1, bettingCapital(xs, (1 + share) / 2, side === 'above' ? 1 : -1, 1 / alpha)]];
  const threshold = 1 / alpha;
  let capital = Math.max(...processes.map(([weight]) => weight));
  for (let index = 0; index < xs.length; index += 1) {
    capital = Math.max(...processes.map(([weight, capitals]) => weight * capitals[index]));
    if (capital >= threshold) return { cases: xs.length, capital, threshold, rejected: true, stop: index + 1 };
  }
  return { cases: xs.length, capital, threshold, rejected: false, stop: null };
}

// The betting test of `effects` (see bettingInOrder) with the cases in a seeded random order.
export function bettingTest(effects, { bound, side = 'below', alpha = DECISION_ALPHA, seed = 1 } = {}) {
  return bettingInOrder(shuffled(effects, seededRandom(seed)), { bound, side, alpha });
}

// The neutral-data limit of a margin: below this number of cases with known defects, no valid not-worse rule can pass
// data in which no case differs. A candidate that loses a whole, fully found case with the chance margin / 50 is at the
// margin, and it shows no difference in n cases with the chance (1 - margin / 50)^n. A rule that passes such data
// passes this candidate with at least that chance, so a valid pass needs it at or below alpha. The limit bounds a
// neutral candidate only: a candidate that is better in enough cases can pass with fewer. A margin of 0 has no limit.
export function neutralDataLimit(margin, alpha = DECISION_ALPHA) {
  return margin > 0 ? Math.ceil(Math.log(alpha) / Math.log(1 - margin / 50)) : Number.POSITIVE_INFINITY;
}

// The chance that a Binomial(trials, share) count is `count` or more.
function binomialUpperTail(count, trials, share) {
  if (count <= 0) return 1;
  if (count > trials || share === 0) return 0;
  if (share === 1) return 1;
  const logs = [trials * Math.log(1 - share)];
  const odds = Math.log(share / (1 - share));
  for (let k = 0; k < trials; k += 1) logs.push(logs[k] + Math.log((trials - k) / (k + 1)) + odds);
  const tail = logs.slice(count);
  const top = Math.max(...tail);
  return Math.min(1, Math.exp(top) * sum(tail.map((value) => Math.exp(value - top))));
}

// The one-sided exact test of two Poisson rates: the chance of `count` or more events of a column with the exposure
// `exposure`, given the sum of its events and of `referenceCount` events of the reference column with the exposure
// `referenceExposure`. Given that sum, the count of the column is Binomial(sum, exposure / (exposure +
// referenceExposure)) when both rates are equal. Null when a column has no exposure.
export function poissonRateTest(count, exposure, referenceCount, referenceExposure) {
  if (!(exposure > 0 && referenceExposure > 0)) return null;
  return binomialUpperTail(count, count + referenceCount, exposure / (exposure + referenceExposure));
}

// The share of the neutral simulations that a sample size of the power table must pass.
const PLAN_POWER = 0.8;
// The runs per case of the columns of a power table.
const PLAN_RUNS = [1, 2, 3, 4];
// The simulated paths of the power table, and the cases of each path: the largest sample size that the table tries.
export const POWER_SIMULATIONS = 1000;
export const MAX_SIMULATED_CASES = 400;

// The noise of an A/A comparison. Each case is `{ values, references, known }`: the escaped defects of the runs of each
// column in the case, and its known defects. The difference of a case is mean(values) - mean(references). `estimate`
// is W, 50 times the sum of the differences divided by the sum of the known defects, and `se` its ratio-estimator
// error over the cases: 50 sqrt(n / (n - 1) * sum((difference - estimate * known / 50)^2)) / sum(known), null for less
// than 2 cases. `normalized` is N, 50 times the mean of difference / known over the `withKnown` cases with known
// defects.
export function aaNoise(cases) {
  const n = cases.length;
  const known = sum(cases.map((item) => item.known));
  const differences = cases.map((item) => meanOf(item.values) - meanOf(item.references));
  const estimate = known ? (50 * sum(differences)) / known : null;
  const runs = n ? meanOf(cases.map((item) => (item.values.length + item.references.length) / 2)) : null;
  const residuals = differences.map((difference, index) => difference - (estimate * cases[index].known) / 50);
  const se =
    n >= 2 && known ? (50 * Math.sqrt((n / (n - 1)) * sum(residuals.map((value) => value ** 2)))) / known : null;
  const effects = cases.flatMap((item, index) => (item.known > 0 ? [differences[index] / item.known] : []));
  return {
    cases: n,
    runs,
    known,
    withKnown: effects.length,
    differing: differences.filter((difference) => difference !== 0).length,
    estimate,
    se,
    normalized: effects.length ? 50 * meanOf(effects) : null,
  };
}

// The share of `simulations` seeded neutral paths that pass the not-worse betting test at `margin` with `runs` runs per
// arm, for each number of cases n from 1 to MAX_SIMULATED_CASES (entry n - 1). Each path draws MAX_SIMULATED_CASES
// cases once: each case draws its known defects from `knownCounts`, and each of its defects draws a detection rate from
// `rates`. Each run of each of the two arms finds the defect with that rate, apart from the other runs. Both arms have
// the same rates, so the candidate is neutral. The sample of n cases is the first n cases of each path (common random
// numbers), so the shares do not fall as n grows: the test of the first n cases passes exactly when the test of the
// path stops at n or before (see bettingInOrder). The cases of a path are independent draws, so their order is
// already a random order, as the seeded order of bettingTest is.
export function neutralPassShares({ rates, knownCounts, runs, margin, simulations = POWER_SIMULATIONS, seed = 1 }) {
  if (rates.length === 0 || knownCounts.length === 0) fail('neutralPassShares needs detection rates and known counts');
  const random = seededRandom(seed + 104729 * runs);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const escapes = (rate) => Number(random() >= rate);
  const stopsAt = Array.from({ length: MAX_SIMULATED_CASES + 1 }, () => 0);
  for (let trial = 0; trial < simulations; trial += 1) {
    const effects = [];
    for (let item = 0; item < MAX_SIMULATED_CASES; item += 1) {
      const known = pick(knownCounts);
      let difference = 0;
      for (let defect = 0; defect < known; defect += 1) {
        const rate = pick(rates);
        for (let run = 0; run < runs; run += 1) difference += escapes(rate) - escapes(rate);
      }
      effects.push(difference / runs / known);
    }
    const { stop } = bettingInOrder(effects, { bound: margin });
    if (stop !== null) stopsAt[stop] += 1;
  }
  const shares = [];
  let passes = 0;
  for (let count = 1; count <= MAX_SIMULATED_CASES; count += 1) {
    passes += stopsAt[count];
    shares.push(passes / simulations);
  }
  return shares;
}

// For each margin and each runs per case of PLAN_RUNS, the smallest number of cases with known defects at which at
// least PLAN_POWER of the neutral paths pass (see neutralPassShares); null when MAX_SIMULATED_CASES cases do not reach
// it. `rates` are the detection rates of the known defects of an A/A pilot, and `knownCounts` the known defects of the
// cases of the deciding corpus. The seed is fixed, so the table is the same each time.
export function simulatedSampleSizes({ rates, knownCounts, margins, seed = 1, simulations = POWER_SIMULATIONS }) {
  return margins.map((margin) => ({
    margin,
    cases: PLAN_RUNS.map((runs) => {
      const shares = neutralPassShares({ rates, knownCounts, runs, margin, simulations, seed });
      const index = shares.findIndex((share) => share >= PLAN_POWER);
      return index === -1 ? null : index + 1;
    }),
  }));
}

// Compares each answer of a second judge with the same answer of the first judge: a `matches` answer with the answer
// of the same finding and known defect, an adjudication with the rating of the same finding, and a `reargued` answer
// with the reargued answer of the same finding and protected decision. `matchAnswers` counts the `match` answers of
// the first judge for known defects, and `matchChecked` the ones of them that the second judge answered.
export function judgeAgreement(judgments, second) {
  const verdicts = new Map(
    (judgments.matches ?? []).map((entry) => [`${entry.finding} ${entry.known}`, entry.verdict]),
  );
  const ratings = new Map((judgments.adjudications ?? []).map((entry) => [entry.finding, entry.rating]));
  const reargued = new Map(
    (judgments.reargued ?? []).map((entry) => [`${entry.finding} ${entry.protected}`, entry.verdict]),
  );
  let answers = 0;
  let agreed = 0;
  let matchChecked = 0;
  for (const entry of second.matches ?? []) {
    const pair = `${entry.finding} ${entry.known}`;
    if (!verdicts.has(pair))
      fail(
        `judgments-second.json answers ${fieldOf(entry.finding)} and ${fieldOf(entry.known)}, which judgments.json does not answer`,
      );
    if (!MATCH_VERDICTS.has(entry.verdict)) fail(`judgments-second.json has match verdict ${fieldOf(entry.verdict)}`);
    answers += 1;
    if (verdicts.get(pair) === entry.verdict) agreed += 1;
    if (verdicts.get(pair) === 'match') matchChecked += 1;
  }
  const secondRatings = new Map();
  const secondQualities = new Map();
  for (const entry of second.adjudications ?? []) {
    if (!ratings.has(entry.finding))
      fail(`judgments-second.json answers ${fieldOf(entry.finding)}, which judgments.json does not answer`);
    if (!RATINGS.has(entry.rating)) fail(`judgments-second.json has rating ${fieldOf(entry.rating)}`);
    const quality = validateAdjudicationQuality(entry, 'judgments-second.json');
    const seen = secondRatings.has(entry.finding);
    recordOnce(secondRatings, entry.finding, entry.rating, fieldOf(entry.finding));
    if (entry.rating === 'valid') {
      recordOnce(secondQualities, entry.finding, quality, `${fieldOf(entry.finding)} quality`);
    }
    if (seen) continue;
    answers += 1;
    if (ratings.get(entry.finding) === entry.rating) agreed += 1;
  }
  for (const entry of second.reargued ?? []) {
    const pair = `${entry.finding} ${entry.protected}`;
    if (!reargued.has(pair))
      fail(
        `judgments-second.json answers ${fieldOf(entry.finding)} and ${fieldOf(entry.protected)}, which judgments.json does not answer`,
      );
    if (!MATCH_VERDICTS.has(entry.verdict)) fail(`judgments-second.json has reargued verdict ${fieldOf(entry.verdict)}`);
    answers += 1;
    if (reargued.get(pair) === entry.verdict) agreed += 1;
  }
  const matchAnswers = [...verdicts.values()].filter((verdict) => verdict === 'match').length;
  return { answers, agreed, rate: answers ? agreed / answers : null, matchAnswers, matchChecked };
}

// The share of the other answers of the first judge that the second judge answers again.
const SAMPLE_SHARE = 0.1;

// A copy of `items` in a random order of `random` (Fisher-Yates).
function shuffled(items, random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

// The seed of `sample` when it gets no --seed.
export const DEFAULT_SAMPLE_SEED = 1;

// The answers of the first judge that the second judge answers again (see ../references/judge.md, Second judge):
// every `matches` entry with the verdict `match`, because a found known defect, and so each recall difference, comes
// only from such an answer; every `reargued` entry with the verdict `match`; and a seeded random share SAMPLE_SHARE
// (rounded up) of the other `matches`, `reargued`, and `adjudications` entries. Each list is in a seeded random order,
// so that the second judge cannot tell a `match` answer from another. The sample holds no answer of the first judge.
// `seed` records the seed, so that `report` can derive the same sample again from the current answers.
export function secondJudgeSample(judgments, { seed = DEFAULT_SAMPLE_SEED } = {}) {
  const random = seededRandom(seed);
  const some = (entries) => shuffled(entries, random).slice(0, Math.ceil(entries.length * SAMPLE_SHARE));
  const byVerdict = (entries) => [
    entries.filter((entry) => entry.verdict === 'match'),
    entries.filter((entry) => entry.verdict !== 'match'),
  ];
  const [matched, unmatched] = byVerdict(judgments.matches ?? []);
  const [rearguedMatched, rearguedOther] = byVerdict(judgments.reargued ?? []);
  return {
    seed,
    pairs: shuffled([...matched, ...some(unmatched)], random).map(({ finding, known }) => ({ finding, known })),
    protectedPairs: shuffled([...rearguedMatched, ...some(rearguedOther)], random).map((entry) => ({
      finding: entry.finding,
      protected: entry.protected,
    })),
    findings: some(judgments.adjudications ?? []).map((entry) => entry.finding),
  };
}

// The items of a second-judge sample (see secondJudgeSample) and the items of them that `second`, the content of
// judgments-second.json (null without the file), answers: a pair by its finding and known defect, a protected pair by
// its finding and protected decision, and a finding by its rating.
export function secondJudgeCoverage(sample, second) {
  const keys = (entries, key) => new Set((entries ?? []).map(key));
  const pairs = keys(second?.matches, (entry) => `${entry.finding} ${entry.known}`);
  const protectedPairs = keys(second?.reargued, (entry) => `${entry.finding} ${entry.protected}`);
  const findings = keys(second?.adjudications, (entry) => entry.finding);
  const answers = [
    ...(sample.pairs ?? []).map((entry) => pairs.has(`${entry.finding} ${entry.known}`)),
    ...(sample.protectedPairs ?? []).map((entry) => protectedPairs.has(`${entry.finding} ${entry.protected}`)),
    ...(sample.findings ?? []).map((finding) => findings.has(finding)),
  ];
  return { requested: answers.length, answered: answers.filter(Boolean).length };
}

const decimals = (digits) => (value) => (value === null || value === undefined ? '-' : value.toFixed(digits));
const ratio = decimals(2);
const oneDecimal = decimals(1);
const whole = decimals(0);
const row = (cells) => `| ${cells.join(' | ')} |`;
// Each column is [heading, cell of one entry, right-aligned].
const SUMMARY_COLUMNS = [
  ['Case', (entry) => entry.case],
  ['Arm', (entry) => entry.arm],
  ['Runs', (entry) => entry.runs, true],
  ['Known', (entry) => entry.known, true],
  ['Recall mean', (entry) => ratio(entry.recall.mean), true],
  ['Recall median', (entry) => ratio(entry.recall.median), true],
  ['Recall min', (entry) => ratio(entry.recall.min), true],
  ['Recall max', (entry) => ratio(entry.recall.max), true],
  ['Valid extras mean', (entry) => ratio(entry.validExtras), true],
  ['Wrong mean', (entry) => ratio(entry.wrong), true],
  ['Unknown mean', (entry) => ratio(entry.unknown), true],
  ['Unresolved mean', (entry) => ratio(entry.unresolved), true],
  ['Unknown pairs mean', (entry) => ratio(entry.unknownPairs), true],
  ['Doubtful extras mean', (entry) => ratio(entry.doubtfulExtras), true],
  ['Re-argued mean', (entry) => ratio(entry.reargued), true],
  ['Diff read mean', (entry) => ratio(entry.diffCoverage), true],
  ['Seconds median', (entry) => oneDecimal(entry.seconds.median), true],
  ['Seconds min', (entry) => oneDecimal(entry.seconds.min), true],
  ['Seconds max', (entry) => oneDecimal(entry.seconds.max), true],
  ['Tokens median', (entry) => whole(entry.tokens.median), true],
  ['Tokens min', (entry) => whole(entry.tokens.min), true],
  ['Tokens max', (entry) => whole(entry.tokens.max), true],
];
const RUN_COLUMNS = [
  ['Case', (run) => run.case],
  ['Arm', (run) => run.arm],
  ['Run', (run) => run.run],
  ['Recall', (run) => ratio(run.recall), true],
  ['Found', (run) => run.found.join(', ') || '-'],
  ['Valid extras', (run) => run.validExtras, true],
  ['Wrong', (run) => run.wrong, true],
  ['Unknown', (run) => run.unknown, true],
  ['Unjudged', (run) => run.unjudged, true],
  ['Unresolved', (run) => run.unresolved, true],
  ['Unknown pairs', (run) => run.unknownPairs, true],
  ['Doubtful extras', (run) => run.doubtfulExtras, true],
  ['Re-argued', (run) => run.reargued.join(', ') || '-'],
  ['Diff read', (run) => ratio(run.lowestDiffCoverage), true],
  ['Seconds', (run) => oneDecimal(run.seconds), true],
  ['Tokens', (run) => whole(run.tokens), true],
  ['Round verdict', (run) => run.roundVerdict],
  ['Block verdicts', (run) => run.verdicts.map(({ reviewer, verdict }) => `${reviewer}: ${verdict}`).join(', ')],
];
const QUALITY_SUMMARY_COLUMNS = [
  ['Extra defects mean', (entry) => ratio(entry.validDefects), true],
  ['Extra plausible mean', (entry) => ratio(entry.validPlausible), true],
  ['Extra nits mean', (entry) => ratio(entry.validNits), true],
];
const QUALITY_RUN_COLUMNS = [
  ['Extra defects', (run) => run.validDefects, true],
  ['Extra plausible', (run) => run.validPlausible, true],
  ['Extra nits', (run) => run.validNits, true],
];
function insertAfterColumn(columns, heading, extra) {
  const index = columns.findIndex(([name]) => name === heading);
  return [...columns.slice(0, index + 1), ...extra, ...columns.slice(index + 1)];
}
function table(columns, entries) {
  return [
    row(columns.map(([heading]) => heading)),
    row(columns.map(([, , right]) => (right ? '---:' : '---'))),
    ...entries.map((entry) => row(columns.map(([, cell]) => cell(entry)))),
  ];
}

// The sum of a value over the runs, divided by the runs; null without runs.
const perRun = (runs, value) => (runs.length ? sum(runs.map(value)) / runs.length : null);
const joinValues = (values) =>
  distinct(values.filter((value) => value !== null && value !== undefined))
    .sort(compare)
    .join(', ') || '-';

// `<mode> <count>` in mode-name order. A round without a recorded mode counts as `-`.
function modeCounts(rounds) {
  const counts = new Map();
  for (const { mode } of rounds) counts.set(mode ?? '-', (counts.get(mode ?? '-') ?? 0) + 1);
  return (
    [...counts]
      .sort(([a], [b]) => compare(a, b))
      .map(([mode, count]) => `${mode} ${count}`)
      .join(', ') || '-'
  );
}

// The rows of round `round`, over the runs that reached it.
function roundRows(round) {
  const reached = (runs) => runs.flatMap((run) => run.rounds.filter((entry) => entry.round === round));
  const seconds = (runs) => summarize(reached(runs).map((entry) => entry.seconds));
  return [
    [`Round ${round} seconds median`, (runs) => oneDecimal(seconds(runs).median)],
    [`Round ${round} seconds min`, (runs) => oneDecimal(seconds(runs).min)],
    [`Round ${round} seconds max`, (runs) => oneDecimal(seconds(runs).max)],
    [`Round ${round} modes`, (runs) => modeCounts(reached(runs))],
    [`Round ${round} known found per run`, (runs) => ratio(perRun(reached(runs), (entry) => entry.found.length))],
  ];
}

// Rows that divide the sum of a value over the runs by the runs.
const KNOWN_ROWS = [
  ['Known found per run', (run) => run.found.length],
  ['Escaped per run', (run) => run.escaped],
];
const VALID_EXTRAS_ROW = ['Valid extras per run', (run) => run.validExtras];
const EXTRA_ONLY_ROW = ['Extra-only rounds per run', (run) => run.extraOnlyRounds];
const ANSWER_ROWS = [
  ['Wrong per run', (run) => run.wrong],
  ['Unjudged per run', (run) => run.unjudged],
  ['Unknown ratings per run', (run) => run.unknown],
  ['Unknown pairs per run', (run) => run.unknownPairs],
  ['Doubtful extras per run', (run) => run.doubtfulExtras],
];
const perRunRow = ([label, value]) => [label, (runs) => ratio(perRun(runs, value))];
function qualityRows(runs) {
  if (!runs.some((run) => run.qualityRated > 0)) return [];
  return [
    ['Valid extra defects per run', (run) => run.validDefects],
    ['Valid extra plausible per run', (run) => run.validPlausible],
    ['Valid extra nits per run', (run) => run.validNits],
  ].map(perRunRow);
}
const median = (runs, field) => summarize(runs.map((run) => run[field])).median;
const FACT_ROWS = [
  ['Model', (runs) => joinValues(runs.flatMap((run) => run.models))],
  ['Effort', (runs) => joinValues(runs.flatMap((run) => run.efforts))],
  ['Served tier', (runs) => joinValues(runs.flatMap((run) => run.servedTiers))],
];

// The known defects that the runs did not find, per 50 known defects of their cases; null without known defects.
function escapedPer50(runs) {
  const known = sum(runs.map((run) => run.known));
  return known ? (50 * sum(runs.map((run) => run.escaped))) / known : null;
}

// The known defects that the runs found, divided by their loop minutes.
function foundPerMinute(runs) {
  const seconds = total(runs.map((run) => run.seconds));
  return seconds ? sum(runs.map((run) => run.found.length)) / (seconds / 60) : null;
}

// The value and the case weight of the escaped defects per 50 known.
const escapedValue = (run) => run.escaped;
const escapedWeight = (known) => known / 50;

// Each interval row: the measure, the value of a run, the weight of a case from its known defects, the format, and
// the runs that the row compares. A single review has no loop, so the loop seconds row compares loop runs only.
const INTERVAL_ROWS = /** @type {const} */ ([
  ['Round 1 recall', (run) => run.rounds[0].found.length, (known) => known, ratio, () => true],
  ['Escaped per 50 known', escapedValue, escapedWeight, ratio, () => true],
  ['Loop seconds', (run) => run.seconds, () => 1, oneDecimal, (run) => run.loop],
]);

// The cases that both lists of runs ran, in case order: in each case, the values of the runs of each list that have a
// value (see pairedBootstrap), and the weight of the case from its known defects.
function pairedCases(runs, referenceRuns, value, weight) {
  const byCase = (list) => {
    const values = new Map();
    for (const run of list) {
      const item = value(run);
      if (typeof item !== 'number') continue;
      if (!values.has(run.case)) values.set(run.case, { known: run.known, seeded: run.seeded, values: [] });
      values.get(run.case).values.push(item);
    }
    return values;
  };
  const own = byCase(runs);
  const reference = byCase(referenceRuns);
  return [...own.keys()]
    .filter((caseId) => reference.has(caseId))
    .sort(compare)
    .map((caseId) => ({
      case: caseId,
      values: own.get(caseId).values,
      references: reference.get(caseId).values,
      weight: weight(own.get(caseId).known),
      seeded: own.get(caseId).seeded,
    }));
}

// The two-level bootstrap of the escaped defects per 50 known of `runs` against `referenceRuns` (see pairedBootstrap).
const escapedComparison = (runs, referenceRuns) =>
  pairedBootstrap(pairedCases(runs, referenceRuns, escapedValue, escapedWeight), { level: 0.9 });

const intervalText = ({ low, high }, format) => (low === null ? '-' : `[${format(low)}, ${format(high)}]`);

// The per-case escaped differences of `runs` against `referenceRuns` on the shared cases with known defects: in each
// case with k known defects, e = (mean escaped of its runs - mean escaped of its reference runs) / k, from -1 to 1, so
// each run counts. The decision measure N is 50 times the mean of e: escaped per 50 known, each case weighs 1.
function caseEffects(runs, referenceRuns) {
  return pairedCases(runs, referenceRuns, escapedValue, (known) => known)
    .filter((item) => item.weight > 0)
    .map((item) => ({ ...item, effect: (meanOf(item.values) - meanOf(item.references)) / item.weight }));
}
const effectValues = (effects) => effects.map((item) => item.effect);
const normalizedEscaped = (effects) => (effects.length ? 50 * meanOf(effectValues(effects)) : null);

// The fixed-corpus check: the 90% interval of N from the run noise of these cases only, as pairedBootstrap with
// `fixedCases` gives it. Each run value is divided by the known defects of its case, and each case weighs 1 / 50.
const fixedCorpusInterval = (effects) =>
  pairedBootstrap(
    effects.map((item) => ({
      values: item.values.map((value) => value / item.weight),
      references: item.references.map((value) => value / item.weight),
      weight: 1 / 50,
    })),
    { fixedCases: true },
  );

// The seeded cases of `effects` and their share, when the case metadata of each case tells whether its defects are
// seeded (see workspaceScores), else `-`.
function seededShare(effects) {
  if (effects.length === 0 || effects.some((item) => typeof item.seeded !== 'boolean')) return '-';
  const seeded = effects.filter((item) => item.seeded).length;
  return `${seeded} of ${effects.length} (${ratio(seeded / effects.length)})`;
}

const limitText = (limit) => (Number.isFinite(limit) ? String(limit) : '∞');
// The neutral-data limit line of a comparison with `cases` cases with known defects (see neutralDataLimit).
const neutralLimitText = (cases, margin) =>
  `neutral-data limit: ${cases} of ${limitText(neutralDataLimit(margin))} cases with known defects`;
const capitals = (...tests) =>
  `${tests.map((test) => ratio(test.capital)).join(', ')}; threshold ${whole(tests[0].threshold)}`;

// The interval rows of the decision table. After the interval of the escaped defects per 50 known comes the escaped
// defects per 50 known of the column and of the reference column on the cases that both ran, from the same paired
// cases as the interval (see pairedCases): each rate is the sum over the cases of the mean escaped defects of the runs
// of its column in the case, divided by the sum of the case weights (known defects / 50). So repeats inside a case
// count as one case, as in the interval, and the difference of the two rates is the estimate of the interval.
function intervalRows(reference, runsOf) {
  return INTERVAL_ROWS.flatMap(([measure, value, weight, format, compared]) => {
    const referenceRuns = runsOf(reference).filter(compared);
    const interval = [
      `${measure} difference from ${reference}, 90% interval`,
      besideReference(reference, (runs) =>
        intervalText(pairedBootstrap(pairedCases(runs.filter(compared), referenceRuns, value, weight)), format),
      ),
    ];
    if (value !== escapedValue) return [interval];
    const sharedRates = (runs) => {
      const cases = pairedCases(runs.filter(compared), referenceRuns, value, weight);
      const weights = sum(cases.map((item) => item.weight));
      const rate = (side) => (weights ? sum(cases.map((item) => meanOf(item[side]))) / weights : null);
      return `${ratio(rate('values'))} / ${ratio(rate('references'))}`;
    };
    const label = `Escaped per 50 known on the cases shared with ${reference} (this column / ${reference})`;
    return [interval, [label, besideReference(reference, sharedRates)]];
  });
}

const pValue = decimals(4);
// The finding counts that the exact Poisson rows compare: [label, field of a run].
const EXACT_ROWS = [
  ['Wrong findings', 'wrong'],
  ['Unknown ratings', 'unknown'],
];

// The rows of a decision table that compare each column with the reference column, beside the interval rows, which are
// information:
// - the cases whose mean escaped defects differ, and the one-sided exact Poisson tests of more wrong findings and of
//   more unknown ratings than the reference (see poissonRateTest; the exposure of a column is its runs);
// - the shared cases with known defects, the share of seeded cases among them, and the decision measure N over them
//   (see caseEffects);
// - with a margin: the not-worse row, the betting test of H0 "mean e >= margin / 50" (see bettingTest), whose claim
//   on the population of review rounds needs assumption S (see SKILL.md, Decisions); the equivalence row, which also
//   needs the test of H0 "mean e <= -margin / 50"; the fixed-corpus check, which holds the cases fixed and is no ship
//   decision; and the neutral-data limit (see neutralDataLimit), as information.
// `hold`, when set, gives the text of the not-worse row (`notWorse`) and of the equivalence row (`equivalence`) in
// place of a test result: the decision waits for the second judge, or it comes from the sequential looks.
function referenceRows(reference, runsOf, margin, hold) {
  const referenceRuns = runsOf(reference);
  const cached = (compute) => {
    const values = new Map();
    return (list, name) => {
      if (!values.has(name)) values.set(name, compute(list));
      return values.get(name);
    };
  };
  const escaped = cached((list) => escapedComparison(list, referenceRuns));
  const effectsOf = cached((list) => caseEffects(list, referenceRuns));
  const other = (cell) => (list, name) => (name === reference ? '-' : cell(list, name));
  // A cell of the effects of the column; a column without shared cases with known defects gets `-`.
  const withEffects = (cell) =>
    other((list, name) => {
      const effects = effectsOf(list, name);
      return effects.length ? cell(effects) : '-';
    });
  const test = (effects, bound, side) => bettingTest(effectValues(effects), { bound, side });
  const count = (list, field) => sum(list.map((run) => run[field]));
  return [
    [`Cases with an escaped difference from ${reference}`, other((list, name) => escaped(list, name).differing)],
    ...EXACT_ROWS.map(([label, field]) => [
      `${label} more than ${reference}, one-sided exact Poisson p`,
      other((list) =>
        pValue(poissonRateTest(count(list, field), list.length, count(referenceRuns, field), referenceRuns.length)),
      ),
    ]),
    [`Cases with known defects shared with ${reference}`, other((list, name) => effectsOf(list, name).length)],
    ['Seeded cases of the shared cases with known defects', withEffects(seededShare)],
    [
      `Escaped per 50 known difference from ${reference}, each case weighs 1 (N)`,
      withEffects((effects) => ratio(normalizedEscaped(effects))),
    ],
    ...(margin === undefined
      ? []
      : [
          [
            `Not worse than ${reference} by ${margin} escaped per 50 known: betting test on N, if assumption S holds`,
            withEffects((effects) => {
              if (hold) return hold.notWorse;
              const notWorse = test(effects, margin, 'below');
              return `${notWorse.rejected ? 'pass' : 'no pass'} (capital ${capitals(notWorse)})`;
            }),
          ],
          [
            `Equivalent to ${reference} within ${margin} escaped per 50 known: two one-sided betting tests on N, if assumption S holds`,
            withEffects((effects) => {
              if (hold) return hold.equivalence;
              const tests = [test(effects, margin, 'below'), test(effects, -margin, 'above')];
              return `${tests.every((entry) => entry.rejected) ? 'yes' : 'no'} (capitals ${capitals(...tests)})`;
            }),
          ],
          [
            `Not worse than ${reference} by ${margin} on these cases, run noise only: a check, not a ship decision`,
            withEffects((effects) => {
              const interval = fixedCorpusInterval(effects);
              return `${interval.high < margin ? 'pass' : 'no pass'} (90% run interval ${intervalText(interval, ratio)})`;
            }),
          ],
          [
            `Neutral-data limit at ${margin} per 50 known (information)`,
            other((list, name) => neutralLimitText(effectsOf(list, name).length, margin)),
          ],
        ]),
  ];
}

// The runs of each column; `columnOf` gives the column name of a run.
const columnRuns = (runs, columnOf) => (name) => runs.filter((run) => columnOf(run) === name);
const configColumn = (run) => run.config.name;
const armColumn = (run) => run.arm;
const casesOf = (runs) => new Set(runs.map((run) => run.case));
const CASES_ROW = ['Cases', (list) => casesOf(list).size];
// A cell that compares a column with the reference column; the reference column gets `-`.
const besideReference = (reference, cell) => (list, name) => (name === reference ? '-' : cell(list));

// One column per name and one row per [label, cell]. A cell gets the runs of its column and the name.
function measureTable(rows, columns, runsOf) {
  return [
    row(['Measure', ...columns]),
    `|${['---', ...columns.map(() => '---:')].join('|')}|`,
    ...rows.map(([label, cell]) => row([label, ...columns.map((name) => cell(runsOf(name), name))])),
  ];
}

// The cases that a column and the reference column both ran. The interval rows pair only these cases.
function sharedCasesRow(reference, runsOf) {
  const referenceCases = casesOf(runsOf(reference));
  const shared = (list) => [...casesOf(list)].filter((caseId) => referenceCases.has(caseId)).length;
  return [`Cases shared with ${reference}`, besideReference(reference, shared)];
}

// The measures of the decision rule over all runs of a case group, with the intervals and the tests against the
// reference column, which the operator names (`--reference`): the baseline arm or the production setting. A table of
// one column has no reference. With `sharedCases`, the table also gives the cases of each column and the cases that it
// shares with the reference column, because the columns can hold different cases. `Diff read mean` is the mean of the
// read coverage of the reviewers of all rounds of the runs (see scoreRun), as the summary gives it for one case.
// `Reads of missing paths` counts the reads that readScope put in `missing`.
function decisionTable(runs, columns, columnOf, { reference, sharedCases, margin, hold }) {
  const runsOf = columnRuns(runs, columnOf);
  const rows = [
    ['Runs', (list) => list.length],
    ...(sharedCases ? [CASES_ROW] : []),
    ...KNOWN_ROWS.map(perRunRow),
    ['Escaped per 50 known', (list) => ratio(escapedPer50(list))],
    ['Diff read mean', (list) => ratio(summarize(list.flatMap((run) => run.diffCoverages)).mean)],
    ...FACT_ROWS,
    ...EXACT_ROWS.map(([label, field]) => [
      `${label} / runs`,
      (list) => `${sum(list.map((run) => run[field]))} / ${list.length}`,
    ]),
    ['Reads of missing paths', (list) => sum(list.map((run) => run.missingReads))],
    ...(reference === undefined
      ? []
      : [
          ...(sharedCases ? [sharedCasesRow(reference, runsOf)] : []),
          ...intervalRows(reference, runsOf),
          ...referenceRows(reference, runsOf, margin, hold),
        ]),
  ];
  return measureTable(rows, columns, runsOf);
}

function formatUsd(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? '-' : `$${value.toFixed(4)}`;
}

function costTotalRow(runs) {
  if (!runs.some((run) => typeof run.costUsd === 'number')) return [];
  return [
    [
      'Cost USD total',
      (list) => {
        const costs = list.map((run) => run.costUsd).filter((value) => typeof value === 'number');
        return costs.length ? formatUsd(sum(costs)) : '-';
      },
    ],
  ];
}

function loopTable(runs, columns, columnOf) {
  const runsOf = columnRuns(runs, columnOf);
  const lastRound = Math.max(0, ...runs.map((run) => run.rounds.length));
  const rounds = (list) => summarize(list.map((run) => run.rounds.length));
  const withFixer = (list) => list.filter((run) => run.rounds.some((round) => round.fixer));
  const rows = [
    ['Runs', (list) => list.length],
    ...FACT_ROWS,
    ...Array.from({ length: lastRound }, (_, index) => roundRows(index + 1)).flat(),
    ['Rounds median', (list) => oneDecimal(rounds(list).median)],
    ['Rounds max', (list) => whole(rounds(list).max)],
    ['Loop seconds median', (list) => oneDecimal(median(list, 'seconds'))],
    ...[...KNOWN_ROWS, VALID_EXTRAS_ROW].map(perRunRow),
    ...qualityRows(runs),
    ...[EXTRA_ONLY_ROW, ...ANSWER_ROWS].map(perRunRow),
    ['Tokens median', (list) => whole(median(list, 'tokens'))],
    ['Side-call tokens median', (list) => whole(median(list, 'sideCallTokens'))],
    ...costTotalRow(runs),
    ['Loops with a fixer', (list) => withFixer(list).length],
    ['Fixer seconds median', (list) => oneDecimal(median(withFixer(list), 'fixerSeconds'))],
    ['Fixer tokens median', (list) => whole(median(withFixer(list), 'fixerTokens'))],
    ['Known found per loop minute', (list) => ratio(foundPerMinute(list))],
  ];
  return measureTable(rows, columns, runsOf);
}

function singleReviewTable(runs, columns, columnOf) {
  const runsOf = columnRuns(runs, columnOf);
  const seconds = (list) => summarize(list.map((run) => run.seconds));
  const rows = [
    ['Runs', (list) => list.length],
    ...FACT_ROWS,
    ['Seconds median', (list) => oneDecimal(seconds(list).median)],
    ['Seconds min', (list) => oneDecimal(seconds(list).min)],
    ['Seconds max', (list) => oneDecimal(seconds(list).max)],
    ...[...KNOWN_ROWS, VALID_EXTRAS_ROW].map(perRunRow),
    ...qualityRows(runs),
    ...ANSWER_ROWS.map(perRunRow),
    ['Tokens median', (list) => whole(median(list, 'tokens'))],
    ...costTotalRow(runs),
  ];
  return measureTable(rows, columns, runsOf);
}

// The runs by case group (`-` for a case without a split), in group-name order.
function bySplit(runs) {
  const groups = new Map();
  for (const run of runs) {
    const group = run.split ?? '-';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(run);
  }
  return [...groups].sort(([a], [b]) => compare(a, b));
}

// One section `## <title>: <split>` per case group, in name order, from the valid runs whose column (`columnOf`) is
// one of `columns`. A section has a decision table over all its runs, a code-loop table over its loop runs, and a
// single-review table over its other runs; a table without runs is left out. `hold` goes to the decision rows (see
// referenceRows).
function comparisonSections(runs, { title, columns, columnOf, reference, margin, sharedCases, hold }) {
  const shown = runs.filter((run) => run.invalid.length === 0 && columns.includes(columnOf(run)));
  return bySplit(shown).flatMap(([group, groupRuns]) => {
    const loops = groupRuns.filter((run) => run.loop);
    const singles = groupRuns.filter((run) => !run.loop);
    const decision = () => decisionTable(groupRuns, columns, columnOf, { reference, sharedCases, margin, hold });
    const tables = [
      [`Decision: ${group}`, groupRuns, decision],
      [`Code loops: ${group}`, loops, () => loopTable(loops, columns, columnOf)],
      [`Single reviews: ${group}`, singles, () => singleReviewTable(singles, columns, columnOf)],
    ].filter(([, tableRuns]) => tableRuns.length > 0);
    const lines = tables.flatMap(([heading, , render]) => [`### ${heading}`, '', ...render(), '']);
    return [`## ${title}: ${group}`, '', ...lines];
  });
}

// `prepare.mjs case` names the A/A control copy of an arm `A<arm>`: the same reviewer and prompt in the same batch.
// No other arm name starts with this prefix.
export const CONTROL_PREFIX = 'A';
const isControlArm = (folder) => folder.startsWith(CONTROL_PREFIX);
// A drift check needs at least this many cases with known defects that the control arm and its arm share: a case
// without known defects gives the betting test no value.
export const MIN_CONTROL_CASES = 6;

// The drift check of a control arm against its arm: too few shared cases with known defects, or, with a margin,
// whether the two-sided betting test (see bettingTest, side `outside`) shows that the mean e of the control leaves plus
// and minus the margin.
const driftCheck =
  (margin) =>
  ({ comparison, effects, test }) => {
    if (effects.length < MIN_CONTROL_CASES) {
      return `too few cases with known defects (${effects.length} of ${MIN_CONTROL_CASES})`;
    }
    if (comparison.low === null) return '-';
    if (margin === undefined) return 'no margin';
    return test.rejected ? `leaves ±${margin}` : `not shown to leave ±${margin}`;
  };

// The batch drift: for each control arm folder `A<folder>` of a case group whose folder `<folder>` has valid runs in
// the group too, one row with the escaped difference of the control against the folder: W with its two-level
// bootstrap interval (see escapedComparison) as information, N (see caseEffects), and with a margin the capital of the
// two-sided betting test on N. Both arms run the same setup, so the difference is the drift of the batch. No section
// without a control arm.
function driftSection(runs, { margin }) {
  const valid = runs.filter((run) => run.invalid.length === 0);
  const columns = [
    ['Control', (entry) => entry.control],
    ['Baseline', (entry) => entry.baseline],
    ['Cases shared', (entry) => entry.comparison.cases, true],
    ['Cases with known defects', (entry) => entry.effects.length, true],
    ['Cases with a difference', (entry) => entry.comparison.differing, true],
    ['Escaped per 50 known difference, 90% interval', (entry) => intervalText(entry.comparison, ratio)],
    ['N', (entry) => ratio(normalizedEscaped(entry.effects)), true],
    ['Two-sided capital', (entry) => (entry.test === null ? '-' : ratio(entry.test.capital)), true],
    ['Drift', driftCheck(margin)],
  ];
  const groups = bySplit(valid).flatMap(([group, groupRuns]) => {
    const folders = distinct(groupRuns.map(armColumn));
    const runsOf = columnRuns(groupRuns, armColumn);
    const entries = folders
      .filter((folder) => isControlArm(folder) && folders.includes(folder.slice(CONTROL_PREFIX.length)))
      .sort(compare)
      .map((control) => {
        const baseline = control.slice(CONTROL_PREFIX.length);
        const effects = caseEffects(runsOf(control), runsOf(baseline));
        const test =
          margin === undefined || effects.length === 0
            ? null
            : bettingTest(effectValues(effects), { bound: margin, side: 'outside' });
        return { control, baseline, comparison: escapedComparison(runsOf(control), runsOf(baseline)), effects, test };
      });
    return entries.length ? [`### Batch drift: ${group}`, '', ...table(columns, entries), ''] : [];
  });
  if (groups.length === 0) return [];
  return [
    '## Batch drift',
    '',
    `A control arm folder ${CONTROL_PREFIX}<folder> runs the setup of <folder> again in the same batch, so their escaped difference is the drift of the batch. The interval is the 90% two-level paired bootstrap interval of the escaped difference per 50 known defects over the shared cases, as information. N is the escaped difference per 50 known with each shared case with known defects weighing 1. The drift check needs at least ${MIN_CONTROL_CASES} shared cases with known defects, because a case without known defects gives the test no value. With a margin, it runs the two-sided betting test of the hypothesis that the mean per-case difference is inside plus and minus the margin, with the hedged capital and the threshold ${whole(1 / DECISION_ALPHA)}. When the capital reaches the threshold, the check gives leaves ±<margin>, and the batch does not decide.`,
    '',
    ...groups,
  ];
}

// Why look `look` cannot decide, from the keys of `run-plan.json` of both columns (`planned`, null without the file;
// see readRunPlan) and all runs of both columns (`runs`, also the invalid ones). The keys of look `look` and the earlier
// looks each need a valid run of their case, arm folder, and run number whose configuration is the configuration of
// the key. A key without such a run, a run without a configuration, a run of another configuration, and a run of the
// columns that no key plans each give a reason. The file, not the runs or the folders of the workspace, gives the
// expected runs, so a missing arm folder or run is a missing key. Every sequential look checks its completeness with
// this function; an empty list lets the look decide.
function lookGaps(planned, runs, look) {
  if (planned === null) return [`no ${RUN_PLAN}`];
  const name = (caseId, folder, run) => `${caseId} ${folder} run-${run}`;
  const upTo = runs.filter((run) => runNumber(run.run) <= look);
  const valid = new Map(
    upTo.filter((run) => run.invalid.length === 0).map((run) => [name(run.case, run.arm, runNumber(run.run)), run]),
  );
  const keys = planned.filter((key) => key.look <= look);
  const gaps = keys.flatMap((key) => {
    const keyName = name(key.case, key.folder, key.run);
    const run = valid.get(keyName);
    if (!run) return [keyName];
    if (!run.config?.name) return [`${keyName} has no configuration`];
    if (run.config.name !== key.config) {
      return [`${keyName} has the configuration ${run.config.name}, not ${key.config}`];
    }
    return [];
  });
  const plannedNames = new Set(keys.map((key) => name(key.case, key.folder, key.run)));
  for (const run of upTo) {
    const runName = name(run.case, run.arm, runNumber(run.run));
    if (!plannedNames.has(runName)) gaps.push(`${runName} not in ${RUN_PLAN}`);
  }
  return distinct(gaps).sort(compare);
}

// The looks of a sequential decision of one column against the reference column. `runs` and `referenceRuns` hold all
// runs of both columns, also the invalid runs, and `planned` the keys of `run-plan.json` of both columns (null without
// the file). Look k takes the valid runs 1 to k of each case (at most MAX_LOOKS looks, as many as the plan and the runs
// hold), so its e values are the per-run means of these runs (see caseEffects). Look k runs four betting tests at the
// error alpha_k that it spends (see spendingIncrements), with the threshold 1 / alpha_k: H0 "mean e >= m / 50" (not
// worse), H0 "mean e <= m / 50" (worse), H0 "mean e <= -m / 50" (not better), and H0 "mean e >= -m / 50" (better), for
// the margin m. A look decides only when lookGaps finds no gap; else both decisions give `incomplete look
// (<missing runs>)`. `hold` (an incomplete second judge) holds both decisions too. The two decisions stop on their
// own rules:
// - not worse: `pass` when the not-worse test rejects, `fail` when the worse test rejects, and `no pass` at the last
//   look;
// - equivalence: `yes` when the not-worse test and the not-better test both reject, `no` when the worse test or the
//   better test rejects, and `no` at the last look.
// Every other look asks for the next look, and a look after a stop shows that stop. The later looks change the e
// values of the earlier cases, so the capital of one look does not carry to the next; the errors of the looks add up to
// DECISION_ALPHA.
function sequentialLooks(runs, referenceRuns, { column, margin, hold, planned }) {
  if (runs.length === 0 || referenceRuns.length === 0) return [];
  const errors = spendingIncrements(MAX_LOOKS);
  const lastLook = Math.max(
    ...(planned ?? []).map((key) => key.look),
    ...[...runs, ...referenceRuns].map((run) => runNumber(run.run)),
  );
  const looks = Math.min(MAX_LOOKS, lastLook);
  // The last look of the decision: the last look that run-plan.json declares, else MAX_LOOKS. The errors stay those of
  // MAX_LOOKS looks, which a plan of fewer looks does not spend in full.
  const finalLook = planned?.length ? Math.min(MAX_LOOKS, Math.max(...planned.map((key) => key.look))) : MAX_LOOKS;
  const validRuns = (list) => list.filter((run) => run.invalid.length === 0);
  const stops = { notWorse: null, equivalence: null };
  return Array.from({ length: looks }, (_, index) => {
    const look = index + 1;
    const upTo = (list) => validRuns(list).filter((run) => runNumber(run.run) <= look);
    const missing = lookGaps(planned, [...runs, ...referenceRuns], look);
    const effects = caseEffects(upTo(runs), upTo(referenceRuns));
    const alpha = errors[index];
    const values = effectValues(effects);
    const test = (bound, side) => (effects.length ? bettingTest(values, { bound, side, alpha }) : null);
    const tests = {
      notWorse: test(margin, 'below'),
      worse: test(margin, 'above'),
      notBetter: test(-margin, 'above'),
      better: test(-margin, 'below'),
    };
    const decide = (name, verdict) => {
      let decision;
      if (stops[name] !== null) decision = `after the stop at look ${stops[name]}`;
      else if (missing.length) decision = `incomplete look (${listSome(missing, 3)})`;
      else if (hold) decision = hold;
      else if (tests.notWorse === null) decision = '-';
      else decision = verdict(look === finalLook);
      if (stops[name] === null && decision.endsWith(': stop')) stops[name] = look;
      return decision;
    };
    const notWorse = decide('notWorse', (last) => {
      if (tests.notWorse.rejected) return 'pass: stop';
      if (tests.worse.rejected) return 'fail: stop';
      return last ? 'no pass: stop' : 'continue';
    });
    const equivalence = decide('equivalence', (last) => {
      if (tests.notWorse.rejected && tests.notBetter.rejected) return 'yes: stop';
      if (tests.worse.rejected || tests.better.rejected) return 'no: stop';
      return last ? 'no: stop' : 'continue';
    });
    const counts = `${upTo(runs).length} / ${upTo(referenceRuns).length}`;
    return { column, look, counts, effects, alpha, tests, notWorse, equivalence };
  });
}

const capitalCell = (test) => (test === null ? '-' : ratio(test.capital));

// The sequential section: the looks of each column that is not the reference, one table per case group, from all runs
// of the columns and the keys of `runPlan` (see readRunPlan; null without run-plan.json) whose column (`planColumnOf`)
// is the column or the reference (see sequentialLooks).
function sequentialSection(runs, { columns, columnOf, planColumnOf, reference, margin, hold, runPlan }) {
  const shown = runs.filter((run) => columns.includes(columnOf(run)));
  const lookColumns = [
    ['Column', (entry) => entry.column],
    ['Look', (entry) => entry.look, true],
    ['Valid runs', (entry) => entry.counts, true],
    ['Cases with known defects', (entry) => entry.effects.length, true],
    ['Error of the look', (entry) => entry.alpha.toPrecision(3), true],
    ['Threshold', (entry) => whole(1 / entry.alpha), true],
    ['N', (entry) => ratio(normalizedEscaped(entry.effects)), true],
    ['Not-worse capital', (entry) => capitalCell(entry.tests.notWorse), true],
    ['Worse capital', (entry) => capitalCell(entry.tests.worse), true],
    ['Not-better capital', (entry) => capitalCell(entry.tests.notBetter), true],
    ['Better capital', (entry) => capitalCell(entry.tests.better), true],
    ['Not-worse decision', (entry) => entry.notWorse],
    ['Equivalence decision', (entry) => entry.equivalence],
  ];
  const groups = bySplit(shown).flatMap(([group, groupRuns]) => {
    const runsOf = columnRuns(groupRuns, columnOf);
    const plannedOf = (names) =>
      runPlan === null
        ? null
        : runPlan.filter((key) => (key.split ?? '-') === group && names.includes(planColumnOf(key)));
    const entries = columns
      .filter((name) => name !== reference)
      .flatMap((column) =>
        sequentialLooks(runsOf(column), runsOf(reference), {
          column,
          margin,
          hold,
          planned: plannedOf([column, reference]),
        }),
      );
    return entries.length ? [`### Sequential looks: ${group}`, '', ...table(lookColumns, entries), ''] : [];
  });
  return [
    '## Sequential looks',
    '',
    `A sequential decision runs one run per case for each look, at most ${MAX_LOOKS} looks, and compares each column with ${reference} on N, the escaped defects per 50 known with each case weighing 1, with the margin ${margin}. With ${RUN_PLAN}, the columns are the declared candidate arm folders, each at its own configuration. The sequential looks are the decision: the not-worse row and the equivalence row of the decision tables point to the not-worse decision and the equivalence decision of the looks. Look k takes the per-run means of the valid runs 1 to k of each case. It decides only when ${RUN_PLAN}, which prepare.mjs sequential-plan writes once before any case, exists and each of its keys of looks 1 to k (a case, arm folder, and run number) has a valid run of the configuration of the key, and no run of the columns is outside the file; else it gives incomplete look with the reasons. It runs four betting tests at the error that it spends under the O'Brien-Fleming alpha spending of Lan and DeMets for ${MAX_LOOKS} looks and a one-sided error of ${DECISION_ALPHA}, with the threshold 1 / error: not worse (a mean below the margin), worse (a mean above the margin), not better (a mean above minus the margin), and better (a mean below minus the margin). The errors of the looks add up to ${DECISION_ALPHA} or less. The not-worse decision passes when the not-worse capital reaches its threshold and fails when the worse capital reaches it. The equivalence decision gives yes when the not-worse and the not-better capitals both reach it, and no when the worse or the better capital reaches it. Each decision stops on its own; every other look asks for the next look, and the last declared look without a pass gives no pass and no equivalence.`,
    '',
    ...groups,
  ];
}

// Round 1 of a run: the run itself for a single review, the first round for a loop.
const roundOne = (run) => run.rounds[0];

// The known ids that round 1 of the runs found, by case. Each case of the runs has an entry, also without ids.
function roundOneFound(runs) {
  const found = new Map();
  for (const run of runs) {
    if (!found.has(run.case)) found.set(run.case, new Set());
    for (const id of roundOne(run).found) found.get(run.case).add(id);
  }
  return found;
}

const byKnownId = (a, b) => a.localeCompare(b, 'en', { numeric: true });

// `<case>: <id>, <id>; <case>: <id>` in case order, for the cases with ids; `-` without ids.
function idsByCase(found) {
  return (
    [...found]
      .filter(([, ids]) => ids.size > 0)
      .sort(([a], [b]) => compare(a, b))
      .map(([caseId, ids]) => `${caseId}: ${[...ids].sort(byKnownId).join(', ')}`)
      .join('; ') || '-'
  );
}

// The self-review lead of one case group: one column per lead folder and one for the reference folder. Each run
// counts with its round 1 only, and a known defect counts as found when round 1 of at least one run found it. The
// only-found row gives, for each case that the reference ran, the known defects that the column found and no
// reference run found. The last row counts the cases of the column that the reference did not run.
function leadTable(runs, columns, reference) {
  const runsOf = columnRuns(runs, armColumn);
  const referenceFound = roundOneFound(runsOf(reference));
  const seconds = (list) => summarize(list.map((run) => roundOne(run).seconds));
  const onlyFound = (list) =>
    new Map(
      [...roundOneFound(list)]
        .filter(([caseId]) => referenceFound.has(caseId))
        .map(([caseId, ids]) => [caseId, new Set([...ids].filter((id) => !referenceFound.get(caseId).has(id)))]),
    );
  const withoutReference = (list) => [...casesOf(list)].filter((caseId) => !referenceFound.has(caseId)).length;
  const rows = [
    ['Runs', (list) => list.length],
    CASES_ROW,
    ['Round 1 seconds median', (list) => oneDecimal(seconds(list).median)],
    ['Round 1 seconds min', (list) => oneDecimal(seconds(list).min)],
    ['Round 1 seconds max', (list) => oneDecimal(seconds(list).max)],
    ['Known found in a run', (list) => idsByCase(roundOneFound(list))],
    [`Known found that no ${reference} run found`, besideReference(reference, (list) => idsByCase(onlyFound(list)))],
    [`Cases without a ${reference} run`, besideReference(reference, withoutReference)],
  ];
  return measureTable(rows, columns, runsOf);
}

// The self-review lead: the lead folders `lead` and the reference folder `leadRef`, one table per case group, from
// the valid runs.
function leadSection(runs, { lead, leadRef }) {
  const columns = distinct([...lead, leadRef]);
  const shown = runs.filter((run) => run.invalid.length === 0 && columns.includes(armColumn(run)));
  return [
    '## Self-review lead',
    '',
    `The reference is ${leadRef}. A column holds the valid runs of one arm folder in one case group. Each run counts with its round 1 only: a single review is one round, and a loop counts only its first round. The seconds are the round 1 seconds, the slowest reviewer of the round. Known found in a run lists the known defects that round 1 of at least one run found, as \`<case>: <ids>\`. The next row lists, for each case that ${leadRef} ran, the known defects that the column found and round 1 of no ${leadRef} run found. The cases that ${leadRef} did not run stay out of that row, and the last row counts them.`,
    '',
    ...bySplit(shown).flatMap(([group, groupRuns]) => [
      `### Self-review lead: ${group}`,
      '',
      ...leadTable(groupRuns, columns, leadRef),
      '',
    ]),
  ];
}

// A value for the stage table: `n/a` when not every run of a column has the stage.
const NOT_AVAILABLE = 'n/a';

// The sum over the runs of the known defects that `found` gives for a run, divided by the sum of their known defects;
// null without known defects.
function pooledRecall(runs, found) {
  const known = sum(runs.map((run) => run.known));
  return known ? sum(runs.map((run) => found(run).length)) / known : null;
}

// The stage table of one case group: one column per arm folder, from the valid runs of cases that are no control case.
// Raw recall pools the known defects that the reviewer findings of all rounds matched. Kept recall pools the known
// defects that a finding matched that the manager reproduced, and the rejected row counts the true findings that the
// manager rejected; both need a complete manager stage in every run of the column (see managerStage). Final loop recall
// pools the known defects that a fix step of a loop repaired; it needs a loop in every run of the column.
function stageTable(runs) {
  const columns = distinct(runs.map(armColumn));
  const runsOf = columnRuns(runs, armColumn);
  const managed = (list) => list.length > 0 && list.every((run) => run.manager.status === 'complete');
  const loops = (list) => list.length > 0 && list.every((run) => run.loop);
  const managedPerRun = (label, field) => [
    label,
    (list) => (managed(list) ? ratio(perRun(list, (run) => run.manager[field])) : NOT_AVAILABLE),
  ];
  const hasQualityManaged =
    runs.some((run) => run.qualityRated > 0) && runs.some((run) => run.manager.status === 'complete');
  const rows = [
    ['Runs', (list) => list.length],
    ['Runs with a complete manager stage', (list) => list.filter((run) => run.manager.status === 'complete').length],
    ['Raw recall', (list) => ratio(pooledRecall(list, (run) => run.found))],
    ['Kept recall', (list) => (managed(list) ? ratio(pooledRecall(list, (run) => run.manager.kept)) : NOT_AVAILABLE)],
    ['Final loop recall', (list) => (loops(list) ? ratio(pooledRecall(list, (run) => run.finalFound)) : NOT_AVAILABLE)],
    managedPerRun('True findings rejected per run', 'rejectedTrue'),
    ...(hasQualityManaged
      ? [
          managedPerRun('Known defects rejected per run', 'rejectedKnown'),
          managedPerRun('Kept extra defects per run', 'keptDefects'),
          managedPerRun('Extra defects rejected per run', 'rejectedDefects'),
          managedPerRun('Extra plausible rejected per run', 'rejectedPlausible'),
          managedPerRun('Extra nits rejected per run', 'rejectedNits'),
          managedPerRun('Wrong rejected per run', 'rejectedWrong'),
          managedPerRun('Wrong kept per run', 'keptWrong'),
          managedPerRun('Extra nits downgraded per run', 'downgradedNits'),
          managedPerRun('Wrong downgraded per run', 'downgradedWrong'),
          managedPerRun('Total downgraded per run', 'downgraded'),
          [
            'Verifier seconds median',
            (list) => {
              if (!managed(list)) return NOT_AVAILABLE;
              const seconds = list
                .map((run) => run.manager.verifierSeconds)
                .filter((value) => typeof value === 'number' && Number.isFinite(value));
              return seconds.length ? oneDecimal(summarize(seconds).median) : NOT_AVAILABLE;
            },
          ],
          [
            'Verifier cost USD total',
            (list) => {
              if (!managed(list)) return NOT_AVAILABLE;
              const costs = list
                .map((run) => run.manager.verifierCostUsd)
                .filter((value) => typeof value === 'number' && Number.isFinite(value));
              return costs.length ? formatUsd(sum(costs)) : NOT_AVAILABLE;
            },
          ],
        ]
      : []),
  ];
  return measureTable(rows, columns, runsOf);
}

// The stages of the review: one table per case group from the valid runs of cases that are no control case, and the
// reasons of each such run whose manager stage is not complete.
function stageSection(runs) {
  const shown = runs.filter((run) => run.invalid.length === 0 && !run.control);
  if (shown.length === 0) return [];
  const incomplete = shown.filter((run) => run.manager.status === 'incomplete');
  return [
    '## Stages',
    '',
    'A column holds the valid runs of one arm folder in one case group, without control cases. Raw recall is the known defects that the reviewer findings of all rounds of a run matched, pooled over the runs: their sum divided by the sum of the known defects. Kept recall counts only the findings that the manager or verifier kept (`reproduced` or `keep`). The rejected rows count all findings that the manager or verifier filtered (`rejected`, `reject`, or `downgrade`), while the downgraded rows report the subset that received `downgrade` (severity lowered rather than eliminated). True findings rejected per run counts filtered findings that matched a known defect or that the judge rated valid. When quality-rated valid extras and a complete manager or verifier stage are present, the table adds quality-aware verifier breakdown rows, median verifier seconds across runs with findings, and total verifier USD cost. All manager and verifier rows need a complete stage in every run of the column, else they show n/a. Final loop recall is the known defects that a fix step of a review loop repaired; it needs a loop in every run of the column, else it shows n/a.',
    '',
    ...bySplit(shown).flatMap(([group, groupRuns]) => [`### Stages: ${group}`, '', ...stageTable(groupRuns), '']),
    ...(incomplete.length
      ? [
          '### Incomplete manager stages',
          '',
          ...incomplete.map((run) => `- ${run.case}/${run.arm}/${run.run}: ${run.manager.reasons.join('; ')}`),
          '',
        ]
      : []),
  ];
}

// The control cases: one table per case group, with one column per arm folder, from the valid runs of control cases.
// A control case has no known defect, so each finding is a valid extra, wrong, unknown, or unjudged finding.
function controlSection(runs) {
  const shown = runs.filter((run) => run.invalid.length === 0 && run.control);
  if (shown.length === 0) return [];
  const findings = (run) => run.validExtras + run.wrong + run.unknown + run.unjudged;
  return [
    '## Controls',
    '',
    'A control case is a change that landed without a later revert or defect fix, so it has no known defect. A column holds the valid runs of one arm folder on the control cases of one case group.',
    '',
    ...bySplit(shown).flatMap(([group, groupRuns]) => {
      const rows = [
        ['Runs', (list) => list.length],
        CASES_ROW,
        ...[
          ['Findings per run', findings],
          ['Wrong per run', (run) => run.wrong],
          ['Unknown ratings per run', (run) => run.unknown],
          ['Valid extras per run', (run) => run.validExtras],
        ].map(perRunRow),
        ...qualityRows(groupRuns),
        ...[['Unjudged per run', (run) => run.unjudged]].map(perRunRow),
      ];
      const columns = distinct(groupRuns.map(armColumn));
      return [`### Controls: ${group}`, '', ...measureTable(rows, columns, columnRuns(groupRuns, armColumn)), ''];
    }),
  ];
}

// The report holds numbers, verdicts, configuration names, arm folder names, and known-defect ids only, so a held-out
// reader learns no defect text. `configs` and `arms` set the columns of the comparison tables, one or the other; the
// default columns are the configuration names in run order, without the control arms. `reference` names the column
// that the intervals and tests compare with: a table of two or more columns needs it. `margin` adds the not-worse,
// equivalence, and drift checks, and `sequential` (with `reference` and `margin`) the sequential looks, which then are
// the decision: the not-worse and equivalence rows point to the not-worse and equivalence decisions of the looks.
// `runPlan` (see readRunPlan) is the declaration of run-plan.json: it gives the runs that each sequential look needs;
// without it, every look is held. A declaration needs `sequential`, which then needs `arms` with exactly the declared
// reference folder and candidate folders, in any order, and `reference` must be the declared reference folder, so the
// decision table and the sequential looks compare the same columns, each arm at its own configuration. `lead` (lead
// folders) and `leadRef` (the reference folder) together add the self-review lead. `secondJudge` (see
// workspaceScores) gives the requested and answered items of the second-judge sample: with a margin, a sample with an
// unanswered item holds every decision (the not-worse and equivalence rows and each sequential look) at `second judge
// incomplete (<answered> of <requested>)`.
export function renderReport(
  { summaries, runs, agreement, secondJudge, runPlan },
  { configs, arms, reference, margin, sequential, lead, leadRef } = {},
) {
  if (configs && arms) fail('report takes --configs or --arms, not both');
  if (Boolean(lead) !== Boolean(leadRef)) fail('report takes --lead and --lead-ref together');
  // A declaration makes the workspace sequential: a fixed-sample decision row would spend the whole error at one look.
  if (runPlan && !sequential) {
    fail(
      `report on a workspace with ${RUN_PLAN} needs --sequential: the declaration of prepare.mjs sequential-plan makes the looks the decision`,
    );
  }
  const configured = runs.filter((run) => run.config && !isControlArm(run.arm));
  const comparison = arms
    ? {
        title: 'Arms',
        runs,
        columns: arms,
        columnOf: armColumn,
        planColumnOf: (entry) => entry.folder,
        sharedCases: true,
      }
    : {
        title: 'Configurations',
        runs: configured,
        columns: configs ?? distinct(configured.map(configColumn)),
        columnOf: configColumn,
        planColumnOf: (entry) => (isControlArm(entry.folder) ? null : entry.config),
        sharedCases: false,
      };
  const { columns } = comparison;
  if (reference === undefined && columns.length > 1) {
    fail(
      `report needs --reference <column> for a decision table of two or more columns (${columns.join(', ')}): name the baseline arm or the production setting`,
    );
  }
  if (reference !== undefined && !columns.includes(reference)) {
    fail(`report --reference names ${reference}, which is no column of the report: ${columns.join(', ') || 'none'}`);
  }
  if (sequential && (reference === undefined || margin === undefined)) {
    fail('report --sequential needs --reference and --margin');
  }
  // With a declaration, the decision table and the sequential looks both have the declared arm folders as columns.
  if (sequential && runPlan) {
    const declared = [runPlan.reference, ...runPlan.candidates].map((entry) => entry.folder);
    const given = arms ?? [];
    const missing = declared.filter((folder) => !given.includes(folder));
    const extra = given.filter((folder) => !declared.includes(folder));
    if (missing.length || extra.length) {
      const parts = [
        ...(missing.length ? [`missing ${missing.join(', ')}`] : []),
        ...(extra.length ? [`not declared ${extra.join(', ')}`] : []),
      ];
      fail(
        `report --sequential takes its columns from ${RUN_PLAN}: give --arms with the declared folders ${declared.join(', ')} in any order (${parts.join('; ')})`,
      );
    }
    if (reference !== runPlan.reference.folder) {
      fail(
        `report --sequential compares the reference ${runPlan.reference.folder} of ${RUN_PLAN} with its candidates; give --reference ${runPlan.reference.folder}`,
      );
    }
  }
  const columnNote = arms
    ? 'An arm table has one column per arm folder in one case group. Its decision table also gives the cases of each column and the cases that the column and the reference column both ran.'
    : 'A configuration table has one column per configuration in one case group.';
  const referenceNote = reference
    ? `The reference column is ${reference}.`
    : 'The comparison tables have one column or none, so they have no reference column.';
  const invalid = runs.filter((run) => run.invalid.length > 0);
  const judgeHold =
    margin !== undefined && secondJudge && secondJudge.answered < secondJudge.requested
      ? `second judge incomplete (${secondJudge.answered} of ${secondJudge.requested})`
      : null;
  const decisionHold = judgeHold
    ? { notWorse: judgeHold, equivalence: judgeHold }
    : sequential
      ? {
          notWorse: 'see sequential looks: not-worse decision',
          equivalence: 'see sequential looks: equivalence decision',
        }
      : null;
  const hasQuality = runs.some((run) => run.qualityRated > 0);
  const summaryColumns = hasQuality
    ? insertAfterColumn(SUMMARY_COLUMNS, 'Valid extras mean', QUALITY_SUMMARY_COLUMNS)
    : SUMMARY_COLUMNS;
  const runColumns = hasQuality ? insertAfterColumn(RUN_COLUMNS, 'Valid extras', QUALITY_RUN_COLUMNS) : RUN_COLUMNS;
  return [
    '# Review benchmark report',
    '',
    'Recall is the number of known defects that at least one reviewer of a run found, divided by the known defects of the case.',
    'Unresolved is the number of known defects that a run did not find, where the judge answered unknown for a pair of the defect with a finding of the run.',
    'Unknown pairs is the number of unknown answers for pairs of a finding of the run and a known defect. Unresolved counts the known defects of those answers that can change recall. Doubtful extras counts the valid extras that have an unknown pair, so they can repeat a known defect.',
    ...(hasQuality
      ? [
          'Valid extra defects, plausible, and nits break down quality-rated valid extras by adjudication quality (defect, plausible, nit); unrated valid extras are omitted from those counts.',
        ]
      : []),
    'Diff read is the share of the lines of the own diff of a reviewer (its focus, full, or delta diff) that its read results showed whole; a line of a focus diff also counts when a read of the full diff showed it. The Runs table gives the lowest share of the reviewers of a run. The summary and the decision tables give the mean over the reviewers of their runs. It is an observation: it makes no run invalid.',
    'Seconds is the slowest reviewer of a round, added over the rounds of a run. Tokens is the sum over the reviewers and rounds of a run. A dash means no value.',
    'The Runs table lists every run. The summary, the configuration or arm tables, and the self-review lead leave out invalid runs: runs whose reviewer transcripts show another model, effort, or served tier than their configuration; loops whose fixer transcripts show another model, effort, or served tier than the fixer setting; runs with a configuration whose reviewer or fixer has no transcript facts or no served assistant message, also a loop round of such a run that gave findings to the fixer and has no transcript facts of its fixer (for example a repair with --fixer-patch); loops with a configuration and a fixer but without a fixer setting; runs without a configuration whose transcripts name no omp version (no omp version evidence); and, also without a configuration, runs with a reviewer or a fixer whose transcript shows a revived agent (more than one task in one transcript), runs with a reviewer that read a file outside the inputs of its run, and runs with a round in which a reviewer block holds no review (missing, unreadable, or blocked).',
    `${columnNote} The decision table covers all runs of the group. The code-loop table covers the loop runs (runs with round folders), and the single-review table covers the other runs; a table without runs is left out. A round row covers the loops that reached that round. Extra-only rounds are rounds whose previous fix step repaired valid extra findings and no known defect that a finding of the previous round matched. The fixer repaired the valid extras when it got them, its patch changed the tree, and it replied repaired for at least one of them. A known defect was repaired when its fix patch applied, or when the fixer repaired it: its patch changed the tree, and it replied repaired for a finding of the defect. A finding without a reply of the fixer counts as not repaired. A patch whose fix the tree already held and a pulled-in patch repair no such defect. Fixer seconds and fixer tokens are the time and the tokens of the fix steps of a loop, apart from the loop seconds and the tokens of the reviewers; their medians cover only the loops with a fixer. An interval row gives the 90% two-level paired bootstrap interval of the difference from the reference column, over the cases that both columns ran: each resample draws the cases, then the runs of each column in each drawn case. ${referenceNote} The loop seconds interval compares loop runs only.`,
    `The decision table also gives the wrong findings and the unknown ratings of each column with its runs, and the reads of missing paths: reads with an error result of a path that does not exist, which make no run invalid. Against the reference column, it gives the cases whose escaped defects differ, and the one-sided exact Poisson test of more wrong findings and of more unknown ratings than the reference, with the runs of each column as the exposure. The intervals and the escaped defects per 50 known (W) are information. The decision measure is N: for each shared case with known defects, e is the mean escaped defects of the runs of the column minus those of the reference runs, divided by the known defects of the case, and N is 50 times the mean of e, so each case weighs 1. The seeded row gives the share of these cases whose defects a patch planted, when the case metadata tells it for each case. With a margin m, the not-worse row runs a one-sided betting test of the hypothesis that the mean e is m / 50 or more (Waudby-Smith and Ramdas, JRSS-B 86(1), 2024): each e goes to (e + 1) / 2 in a seeded case order, with predictable plug-in bets cut at ${BET_CAP}, and the row gives pass when the capital reaches the threshold ${whole(1 / DECISION_ALPHA)}. Its claim holds for the population of review rounds only if assumption S holds: the cases are independent draws from the review rounds that the case-building procedure gives. The equivalence row gives yes when the test of a mean e of -m / 50 or less also rejects. The fixed-corpus row holds the cases fixed and bootstraps the runs only: it is a check of these cases, not a ship decision. The neutral-data limit row gives the shared cases with known defects and the count below which no valid rule can pass a column that differs in no case, as information.`,
    'With a margin, the second judge must answer every item of the sample that its seed gives from the current answers of the first judge, or each decision row and each sequential look gives second judge incomplete and no pass. With --sequential, the sequential looks are the decision, and the not-worse and equivalence rows point to the not-worse and equivalence decisions of the looks.',
    '',
    '## Summary',
    '',
    ...table(summaryColumns, summaries),
    '',
    '## Runs',
    '',
    ...table(runColumns, runs),
    '',
    ...(invalid.length === 0
      ? []
      : [
          '## Invalid runs',
          '',
          ...invalid.map((run) => `- ${refusalField(`${run.case}/${run.arm}/${run.run}`)}: ${run.invalid.join('; ')}`),
          '',
        ]),
    ...comparisonSections(comparison.runs, { ...comparison, reference, margin, hold: decisionHold }),
    ...driftSection(runs, { margin }),
    ...(sequential
      ? sequentialSection(comparison.runs, {
          ...comparison,
          reference,
          margin,
          hold: judgeHold,
          runPlan: runPlan?.keys ?? null,
        })
      : []),
    ...stageSection(runs),
    ...controlSection(runs),
    ...(lead ? leadSection(runs, { lead, leadRef }) : []),
    ...(agreement
      ? [
          '## Judge agreement',
          '',
          `The second judge agreed with ${agreement.agreed} of ${agreement.answers} answers (${ratio(agreement.rate)}). It answered ${agreement.matchChecked} of the ${agreement.matchAnswers} match answers of judgments.json.`,
          ...(secondJudge
            ? [
                '',
                `The second judge answered ${secondJudge.answered} of the ${secondJudge.requested} items of its sample.`,
              ]
            : []),
          '',
        ]
      : []),
  ].join('\n');
}

// The omp task name of a dispatch, for example `Code96C3R2SpecAndTests`; its transcript is `<name>.jsonl`. A
// dispatch of a round folder has `K<round>` after the run part, for example `Code7C1LowR1K2Delta`.
export function dispatchName(caseId, arm, run, reviewer, round) {
  const pascal = (value) =>
    String(value)
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join('');
  const roundPart = round === undefined ? '' : `K${round}`;
  return `${pascal(caseId)}${pascal(arm)}R${runNumber(run)}${roundPart}${pascal(reviewer)}`;
}

// Adds the dispatch name to each `{ caseId, arm, run, round, reviewer }` entry. The name drops separators and case,
// so for example `code-7` and `code_7` give one name; two reviewers with one name would share one transcript.
export function dispatchNames(dispatches) {
  const owners = new Map();
  return dispatches.map((dispatch) => {
    const { caseId, arm, run, round, reviewer } = dispatch;
    const name = dispatchName(caseId, arm, run, reviewer, round);
    const owner = `${caseId}/${arm}/${runPath(run, round)}/${reviewer}`;
    if (owners.has(name) && owners.get(name) !== owner)
      fail(`dispatch name collision: ${owners.get(name)} and ${owner} both give ${name}; rename a case or an arm`);
    owners.set(name, owner);
    return { ...dispatch, name };
  });
}

// `prepare.mjs loop` writes the prompt of the fixer agent of a loop round to `<round folder>/fixer/fixer-1.txt`. A
// round has one fixer, which repairs every valid extra finding of the round and the findings of each known defect
// whose fix patch does not apply, as the manager of a production round repairs every finding. The prompt names
// `fixer-1.patch` in the same folder as its output.
export const FIXER_DIR = 'fixer';
export const FIXER_NAME = 'fixer-1';

// `prepare.mjs manager` writes the prompt of the manager agent of a review round to `<round folder>/manager/
// manager-1.txt`, or to `<run folder>/manager/manager-1.txt` for a run without round folders. The manager writes one
// verdict line per finding to `verdicts.md` in the same folder (see managerVerdicts).
export const MANAGER_DIR = 'manager';
export const MANAGER_NAME = 'manager-1';
export const MANAGER_VERDICTS = 'verdicts.md';

// `prepare.mjs loop` writes the reviewed tree of each loop round after round 1 to `<ws>/trees/<run label>/` for the
// judge. The run label is the blind label of pairs.json, so the judge opens no arm folder.
export const JUDGE_TREES = 'trees';

// `prepare.mjs case` copies the plan contract of each run with a contract overlay to `<ws>/contracts/<run label>.md`
// for the judge, who judges the findings of that run against it (see ../references/judge.md). The run label is the
// blind label of pairs.json, so the judge opens no arm folder.
export const JUDGE_CONTRACTS = 'contracts';

// The first line of each prompt that prepare.mjs writes names the agent of the dispatch: `agent: <name>`.
const PROMPT_AGENT = /^agent: (\S+)(?:\n|$)/;

// Every reviewer that has a prompt, every fixer prompt, and every manager prompt, in workspace order, with its
// dispatch name, its prompt file, and the family of its case. Each round folder is a dispatch of its own; a fixer entry
// has `fixer: true` and a manager entry `manager: true`, and a round has at most one of each.
function promptedDispatches(ws) {
  return dispatchNames(
    readWorkspace(ws).flatMap(({ caseId, family, arm, run, round, dir, reviewers, prompts }) => {
      const dispatch = (folder, reviewer) => ({
        caseId,
        family,
        arm,
        run,
        round,
        dir,
        reviewer,
        fixer: folder === FIXER_DIR,
        manager: folder === MANAGER_DIR,
        prompt: path.join(dir, folder, `${reviewer}.txt`),
      });
      const fixer = fs.existsSync(path.join(dir, FIXER_DIR, `${FIXER_NAME}.txt`));
      const manager = fs.existsSync(path.join(dir, MANAGER_DIR, `${MANAGER_NAME}.txt`));
      return [
        ...reviewers.filter((reviewer) => prompts.has(reviewer)).map((reviewer) => dispatch('prompts', reviewer)),
        ...(fixer ? [dispatch(FIXER_DIR, FIXER_NAME)] : []),
        ...(manager ? [dispatch(MANAGER_DIR, MANAGER_NAME)] : []),
      ];
    }),
  );
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// omp writes `<name>.jsonl`, `<parent>.<name>.jsonl` for a nested dispatch, and `<name>-<n>.jsonl` for a repeated
// name. Two workspaces that one session dispatches can use the same names, so only the files that `belongs` accepts
// count (see transcriptsCommand). The latest repeat of these is the dispatch whose block the operator kept.
export function pickTranscript(files, name, belongs) {
  const pattern = new RegExp(`^(?:.+\\.)?${escapeRegExp(name)}(?:-(\\d+))?\\.jsonl$`);
  const matches = files.flatMap((file) => {
    const match = pattern.exec(path.basename(file));
    return match && belongs(file) ? [{ file, repeat: Number(match[1] ?? 1) }] : [];
  });
  const latest = Math.max(...matches.map((match) => match.repeat));
  const chosen = matches.filter((match) => match.repeat === latest);
  if (chosen.length > 1) {
    fail(`more than one transcript for ${refusalField(name)}: ${chosen.map((match) => refusalField(match.file)).join(', ')}`);
  }
  return chosen[0]?.file;
}

// One line of a transcript; `number` counts the lines from 1.
function transcriptEntry(line, source, number) {
  try {
    return JSON.parse(line);
  } catch {
    return fail(`${source} line ${number} is not JSON`);
  }
}

// The records of a transcript, each line decoded once. transcriptsCommand decodes each transcript one time and gives
// the records to each reader below (parseTranscript, transcriptFacts, checkTranscriptShape, fixerReplies,
// transcriptSession, and toolCallResults), so a long transcript is not decoded again for each of them.
export function transcriptEntries(text, source = 'transcript') {
  const entries = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim()) entries.push(transcriptEntry(line, source, index + 1));
  }
  return entries;
}

// The lines of a file, without the newline. The generator reads the file in chunks, so a caller that stops early
// reads only the head of the file.
function* fileLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let pending = Buffer.alloc(0);
    for (;;) {
      const size = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (size <= 0) break;
      pending = Buffer.concat([pending, chunk.subarray(0, size)]);
      for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
        yield pending.toString('utf8', 0, newline);
        pending = pending.subarray(newline + 1);
      }
    }
    if (pending.length) yield pending.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// The text of a message: its content string, or the text parts of its content list.
const messageText = ({ content }) =>
  typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content : [])
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');

// The first user message of a transcript file is the task of the dispatch; '' when the file has none. omp writes it
// before the work of the agent, so the function reads the file only up to that message.
function transcriptTask(file) {
  let number = 0;
  for (const line of fileLines(file)) {
    number += 1;
    if (!line.trim()) continue;
    const entry = transcriptEntry(line, refusalField(file), number);
    if (entry.type === 'message' && entry.message?.role === 'user') return messageText(entry.message);
  }
  return '';
}

// True when `text` names a path under `folder`. A path starts at the start of the text, after white space, or after a
// quote, a backtick, or an opening bracket, so the folder of another workspace whose path ends with `folder` does not
// count.
function namesPathUnder(text, folder) {
  return new RegExp(`(?:^|[\\s"'\`(<[])${escapeRegExp(folder + path.sep)}`).test(text);
}
const usageTokens = (usage) => TOKEN_FIELDS.reduce((result, field) => result + (usage?.[field] ?? 0), 0);
// `<provider>/<model>`, `<model>` without a provider, and null without a model.
const modelId = ({ provider, model } = {}) => (model ? (provider ? `${provider}/${model}` : model) : null);

// A request that stopped on an error and got no served tier: no model served it. Its time is real wall time, but it
// shows no model or tier that served the agent.
const failedRequest = (message) => message.stopReason === 'error' && (message.serviceTier ?? null) === null;
// A request that a rule or the user interrupted (omp.mjs ABORTED_STOP_REASON) and that got no served tier: its model
// ran, but no tier served it.
const abortedRequest = (message) =>
  message.stopReason === ABORTED_STOP_REASON && (message.serviceTier ?? null) === null;

// Seconds run from the first user message to the last assistant message. Tokens add uncached input, cache reads,
// cache writes, and output over the assistant messages. With `model`, only the assistant messages of that model
// count, so the messages of a fallback model stay out; with no message of `model`, seconds are null and tokens 0. A
// failed request (see failedRequest) counts for the seconds also with another model, because its time is real wall
// time. `model_usage` side calls never count. `entries` are the records of the transcript (see transcriptEntries).
export function parseTranscript(entries, source = 'transcript', model) {
  let first;
  let last;
  let lastCounted;
  let tokens = 0;
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const time = Date.parse(entry.timestamp);
    if (entry.message?.role === 'user' && first === undefined) first = time;
    if (entry.message?.role !== 'assistant') continue;
    last = time;
    const ofModel = model === undefined || model === null || modelId(entry.message) === model;
    if (ofModel || failedRequest(entry.message)) lastCounted = time;
    if (ofModel) tokens += usageTokens(entry.message.usage);
  }
  if (!Number.isFinite(first) || !Number.isFinite(last))
    fail(`${source} has no timestamped user message and assistant message`);
  if (lastCounted === undefined) return { seconds: null, tokens: 0 };
  return { seconds: Math.round((lastCounted - first) / 100) / 10, tokens };
}

// The tool calls of an assistant message, each with its `id`: the name and the `path` argument (null without one). A
// web search has no path, so its call also gives its `query` argument (null without one).
const toolCallsOf = (message) =>
  (Array.isArray(message.content) ? message.content : [])
    .filter((item) => item?.type === 'toolCall')
    .map((item) => {
      const argument = (name) => (typeof item.arguments?.[name] === 'string' ? item.arguments[name] : null);
      const call = { name: item.name ?? null, path: argument('path') };
      return { id: item.id, call: call.name === WEB_SEARCH_TOOL ? { ...call, query: argument('query') } : call };
    });

// The http and https URLs in the text content of a tool result, each once, in text order, without the punctuation that
// ends a sentence after a URL.
function resultUrls(message) {
  const text = (Array.isArray(message.content) ? message.content : [])
    .map((item) => (typeof item?.text === 'string' ? item.text : ''))
    .join('\n');
  return [...new Set((text.match(RESULT_URL) ?? []).map((url) => url.replace(/[.,;:!?]+$/, '')))];
}

// The omp version that wrote a transcript record (see omp.mjs RUNTIME_VERSION_PATH), or null for a record without one.
function runtimeVersion(entry) {
  const version = valueAt(entry, RUNTIME_VERSION_PATH);
  return typeof version === 'string' && version !== '' ? version : null;
}

// The configuration that a transcript shows: the last requested tier of the tier family of the model (see omp.mjs
// TIER_FAMILIES; the model of the last `model_change`, else of the first assistant message), one entry per assistant
// message, and the `model_usage` side calls of helper models. A message entry gives the model, the effort that was
// active at the message (the `thinkingLevel` of the last `thinking_level_change` before it, else null), and the served
// tier; a failed request (see failedRequest) also gets `failed: true`, and an aborted request (see abortedRequest)
// `aborted: true`. An effort change before the first assistant message is setup, so it shows only through the
// messages after it. When the assistant messages call tools,
// `toolCalls` lists the calls in order; a transcript without a tool call gives no `toolCalls`. A web search call whose
// tool result is in the transcript also gets `resultUrls`: the URLs that the result cites (see resultUrls). A call
// whose tool result is an error result (`isError: true`) gets `error: true`: the tool showed no file for it. A search
// call (omp.mjs SEARCH_TOOLS) whose tool result lists what it showed (`details.files`: a local path, relative to
// `details.cwd` or absolute, or an internal URI such as `local://3.log`) also gets `resultFiles` (see
// searchResultFiles). They show what the search read, also after a file of its path is gone (see readScope). A `read`
// call whose tool result records paths of a list that omp could not read gets them as `unread` (see unreadTargets).
// `ompVersion` is the omp version of the last record that names one (no field without such a record). A transcript
// with more than one user message gets `revived: true`: a revived agent appends its next task to the transcript of
// the first one, so its time and tokens do not show one review (see invalidReasons). `entries` are the records of the
// transcript (see transcriptEntries).
export function transcriptFacts(entries) {
  const facts = { requestedTier: null, messages: [], sideCalls: [] };
  const toolCalls = [];
  const callsById = new Map();
  let effort = null;
  let model = null;
  let requested = null;
  let userMessages = 0;
  let ompVersion = null;
  let costUsd = 0;
  let hasCost = false;
  for (const entry of entries) {
    ompVersion = runtimeVersion(entry) ?? ompVersion;
    if (entry.type === 'thinking_level_change') effort = entry.thinkingLevel ?? null;
    else if (entry.type === 'model_change' && typeof entry.model === 'string') model = entry.model;
    else if (entry.type === 'service_tier_change') requested = entry.serviceTier ?? null;
    else if (entry.type === 'model_usage') {
      facts.sideCalls.push({ model: modelId(entry), purpose: entry.purpose ?? null, tokens: usageTokens(entry.usage) });
      const sideCost = entry.usage?.cost?.total;
      if (typeof sideCost === 'number' && Number.isFinite(sideCost)) {
        costUsd += sideCost;
        hasCost = true;
      }
    }
    else if (entry.type === 'message' && entry.message?.role === 'user') userMessages += 1;
    else if (entry.type === 'message' && entry.message?.role === 'assistant') {
      const { message } = entry;
      const fact = { model: modelId(message), effort, servedTier: message.serviceTier ?? null };
      if (failedRequest(message)) fact.failed = true;
      else if (abortedRequest(message)) fact.aborted = true;
      facts.messages.push(fact);
      const turnCost = message.usage?.cost?.total;
      if (typeof turnCost === 'number' && Number.isFinite(turnCost)) {
        costUsd += turnCost;
        hasCost = true;
      }
      for (const { id, call } of toolCallsOf(message)) {
        toolCalls.push(call);
        if (id !== undefined) callsById.set(id, call);
      }
    } else if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const call = callsById.get(entry.message.toolCallId);
      if (call?.name === WEB_SEARCH_TOOL) call.resultUrls = resultUrls(entry.message);
      if (call && SEARCH_TOOLS.has(call.name)) {
        const files = searchResultFiles(entry.message.details);
        if (files.length) call.resultFiles = files;
      }
      if (call?.name === READ_TOOL) {
        const unread = unreadTargets(entry.message.details);
        if (unread.length) call.unread = unread;
      }
      if (call && entry.message.isError === true) call.error = true;
    }
  }
  const family = tierFamily(model ?? facts.messages.find((message) => message.model)?.model ?? '');
  facts.requestedTier = family === null ? null : (requested?.[family] ?? null);
  if (hasCost) facts.costUsd = Number(costUsd.toFixed(6));
  if (ompVersion !== null) facts.ompVersion = ompVersion;
  if (userMessages > 1) facts.revived = true;
  return toolCalls.length ? { ...facts, toolCalls } : facts;
}

// What the tool result of a search shows (`details.files`). A relative local path resolves against `details.cwd` when
// the result names one; an absolute path and a URI stay as they are, so readScope reads a URI by its URI rules. An
// empty list without `details.files`.
function searchResultFiles(details) {
  const files = Array.isArray(details?.files) ? details.files.filter((file) => typeof file === 'string' && file) : [];
  if (typeof details?.cwd !== 'string') return files;
  return files.map((file) => (uriScheme(file) === undefined ? path.resolve(details.cwd, file) : file));
}

// The JSON type of a value: 'null', 'array', or its `typeof`.
const jsonType = (value) => {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
};

// The value at the key path `keys` below `value`, or undefined when a key on the path is missing.
function valueAt(value, keys) {
  return keys.reduce((item, key) => (item !== null && typeof item === 'object' ? item[key] : undefined), value);
}

// The values of a transcript entry that a record of omp.mjs TRANSCRIPT_RECORDS selects: the entry, or the content
// parts of the record's `part` type of its message.
function recordValues(entry, { type, role, part }) {
  if (entry?.type !== type || (role !== undefined && entry.message?.role !== role)) return [];
  if (part === undefined) return [entry];
  const content = entry.message?.content;
  return (Array.isArray(content) ? content : []).filter((item) => item?.type === part);
}

// Checks that a transcript has the shape that omp.mjs TRANSCRIPT_RECORDS lists, and stops with each difference: a
// required record that the transcript does not have, a field `<record>.<field>` that a selected value does not have or
// has with another type, an empty omp version (RUNTIME_VERSION_PATH) on a record that needs one, which shows no
// version, and records of more than one omp version. score.mjs reads these records and fields, so a
// transcript of an omp release that changed them would give wrong numbers without notice. `entries` are the records of
// the transcript (see transcriptEntries), and `source` names it in the message.
export function checkTranscriptShape(entries, source = 'transcript') {
  const problems = [];
  for (const spec of TRANSCRIPT_RECORDS) {
    const values = entries.flatMap((entry) => recordValues(entry, spec));
    if (spec.required && values.length === 0) problems.push(`it has no ${spec.record} record`);
    for (const [field, type] of Object.entries(spec.fields)) {
      const found = distinct(values.map((value) => jsonType(valueAt(value, field.split('.'))))).filter(
        (other) => other !== type,
      );
      const name = `${spec.record}.${field}`;
      if (found.includes('undefined')) problems.push(`${name} is missing`);
      const retyped = found.filter((other) => other !== 'undefined');
      if (retyped.length) problems.push(`${name} is of type ${retyped.join(' or ')}, not ${type}`);
      if (field === RUNTIME_VERSION_PATH.join('.') && values.some((value) => valueAt(value, RUNTIME_VERSION_PATH) === '')) {
        problems.push(`${name} is empty`);
      }
    }
  }
  const versions = distinct(entries.map(runtimeVersion).filter((version) => version !== null));
  if (versions.length > 1) {
    problems.push(`its records name more than one omp version: ${versions.map(refusalField).join(', ')}`);
  }
  if (problems.length) {
    fail(
      `${source} does not have the transcript shape of scripts/omp.mjs: ${problems.join('; ')}. Check the omp version (omp --version) against the omp pins of SoT/toolchain.json, and update omp.mjs and the parser for a changed omp format`,
    );
  }
}

// A web search query targets the benchmark repository when, outside its `-site:` exclusions, it names one of its
// repositories (see BENCHMARK_REPOSITORY), or names the owner without a repository and the exclusions do not remove
// the owner or every repository (see OWNER_MENTION). An exclusion removes a repository or the owner only when it
// covers the whole repository or the whole owner on GitHub: an exclusion of part of a repository, or of another site,
// leaves the repository in the search. A dot that ends a sentence is not part of a repository name.
export function targetsBenchmark(query) {
  const repositoryName = (name) => (name === undefined ? undefined : name.replace(/\.+$/, '').toLowerCase());
  const mentions = (text) => [...text.matchAll(OWNER_MENTION)].map(([, name]) => repositoryName(name));
  const { owner, repositories } = BENCHMARK_REPOSITORY;
  // What an exclusion covers: `owner`, a repository of BENCHMARK_REPOSITORY, or null.
  const covered = (site) => {
    const [host, ...segments] = site.replace(/^https?:\/\//i, '').split('/');
    const parts = segments.filter((part) => part !== '' && part !== '*').map((part) => part.toLowerCase());
    if (!GITHUB_WEB_HOSTS.has(host.toLowerCase()) || parts[0] !== owner) return null;
    if (parts.length === 1) return 'owner';
    return parts.length === 2 ? (repositories.get(parts[1]) ?? null) : null;
  };
  const exclusions = new Set([...query.matchAll(SITE_EXCLUSION)].map(([, site]) => covered(site)));
  const excluded = exclusions.has('owner') || [...new Set(repositories.values())].every((item) => exclusions.has(item));
  const kept = mentions(query.replace(SITE_EXCLUSION, ' '));
  return kept.some((name) => (name === undefined || name === '' ? !excluded : repositories.has(name)));
}

// A line of the fixer reply: `<finding id>: repaired` or `<finding id>: not present` (see prepare.mjs fixerPrompt),
// maybe after a list marker and with the id in backticks.
const FIXER_REPLY = /^\s*(?:[-*+]\s+)?`?([^\s`:]+#\d+)`?\s*:\s*(repaired|not present)\b/i;
// Each string in a JSON value, in order.
function stringsOf(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringsOf) : [];
}

// The fixer reply of a transcript: each finding id that the reply names, with `repaired` or `not present`; a later
// line of an id wins. By the reply rule of omp.mjs (REPLY_TOOL), the reply is each string in the arguments of the last
// call of the reply tool when the transcript has one, else the text of the last assistant message with text.
// `entries` are the records of the transcript (see transcriptEntries).
export function fixerReplies(entries) {
  let yielded;
  let said = [];
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const item of content) {
      if (item?.type === 'toolCall' && item.name === REPLY_TOOL) yielded = item.arguments;
    }
    const texts = content.filter((item) => item?.type === 'text' && typeof item.text === 'string');
    if (texts.length) said = texts.map((item) => item.text);
  }
  const replies = {};
  for (const line of stringsOf(yielded ?? said).flatMap((value) => value.split('\n'))) {
    const match = FIXER_REPLY.exec(line);
    if (match) replies[match[1]] = match[2].toLowerCase();
  }
  return replies;
}

// The sections of an output schema for the fold of structuredReply: each field of the schema, `list` for a field that
// holds a list (the JTD form `elements`) and `scalar` for another field, as omp v19.1.1 derives them
// (packages/coding-agent/src/task/yield-assembly.ts yieldSectionShapes).
function sectionShapes(schema) {
  const fields = { ...schema.optionalProperties, ...schema.properties };
  return new Map(Object.entries(fields).map(([name, field]) => [name, isRecord(field?.elements) ? 'list' : 'scalar']));
}
// A `type` of a yield result that labels an incremental section: a list of one or more texts.
const isSectionType = (type) => Array.isArray(type) && type.length > 0 && type.every((label) => typeof label === 'string');

// The structured reply of a bundled reviewer `reviewer` (see isBundledReviewer), as omp v19.1.1 assembles the result
// of a child with an output schema (https://github.com/can1357/oh-my-pi/tree/v19.1.1): `{ data, problem }`, where
// `data` is the assembled object and `problem` is null or the reason why the reply is not valid. omp records what it
// accepted from each call of the reply tool (omp.mjs REPLY_TOOL) in the `details` of the tool result
// (packages/coding-agent/src/tools/yield.ts, YieldTool.execute and the `extractData` handler of the yield tool):
// `status` (`success` or `aborted`), `data` as omp normalized it (a JSON text that the schema refuses as a text
// becomes its value), `error`, and `type`. The raw arguments of a call are not the accepted data. A call that omp
// refused has an error result without such details, and adds nothing. The fold takes these details in the order of
// the calls, as task/executor.ts finalizeSubprocessOutput and packages/tui/src/tools/task-yield-assembly.ts
// assembleYieldResult do:
// - when the last result has the status `aborted`, the reply is `{ aborted: true, error }`. omp also gives this status
//   when it aborts a child that submitted an empty result too many times;
// - each other result whose `type` labels a section (see isSectionType) adds its `data` as a section under each label:
//   a list field of the schema collects its sections in a list, another field of the schema keeps the last one, and
//   an unknown label gets a list from its second section on (see sectionShapes);
// - the last result without such a `type` ends the reply: its `data`, when it has one, is the whole reply, else the
//   sections are. A JSON text of an object or a list is read as its value (executor.ts parseStringifiedJson).
// A reply without data, a section or a whole reply with null data, a reply that does not fit the full output schema
// (see structuredProblem; omp accepts such data after it used up its schema retries), and a run whose last assistant
// message stopped with omp.mjs ABORTED_STOP_REASON have a problem. `entries` are the records of the transcript (see
// transcriptEntries).
export function structuredReply(entries, reviewer) {
  // The position of each call of the reply tool, in call order.
  const calls = new Map();
  let stopReason = null;
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
    stopReason = entry.message.stopReason ?? null;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const part of content) {
      if (part?.type === 'toolCall' && part.name === REPLY_TOOL && !calls.has(part.id)) calls.set(part.id, calls.size);
    }
  }
  const items = [];
  const seen = new Set();
  for (const entry of entries) {
    const message = entry.type === 'message' && entry.message?.role === 'toolResult' ? entry.message : null;
    const details = message?.details;
    if (!message || !calls.has(message.toolCallId) || seen.has(message.toolCallId) || !isRecord(details)) continue;
    if (details.status !== 'success' && details.status !== 'aborted') continue;
    seen.add(message.toolCallId);
    items.push({
      order: calls.get(message.toolCallId),
      status: details.status,
      data: details.data,
      error: typeof details.error === 'string' ? details.error : undefined,
      type: typeof details.type === 'string' || isSectionType(details.type) ? details.type : undefined,
    });
  }
  items.sort((a, b) => a.order - b.order);
  if (items.length === 0) return { data: {}, problem: `${reviewer} made no accepted ${REPLY_TOOL} call` };
  const last = items.at(-1);
  if (last.status === 'aborted') {
    return {
      data: { aborted: true, error: last.error },
      problem: `${reviewer} aborted its task: ${last.error ? escapeDisplay(last.error) : 'no reason given'}`,
    };
  }
  const shapes = sectionShapes(bundledSchema(reviewer));
  const sections = {};
  const counts = new Map();
  let missingData = false;
  for (const item of items) {
    if (item.status === 'aborted' || !isSectionType(item.type)) continue;
    missingData ||= item.data === undefined || item.data === null;
    for (const label of item.type.map((value) => value.trim()).filter(Boolean)) {
      const count = counts.get(label) ?? 0;
      const shape = shapes.get(label);
      if (shape === 'scalar') sections[label] = item.data;
      else if (count === 0) sections[label] = shape === 'list' ? [item.data] : item.data;
      else if (Array.isArray(sections[label])) sections[label].push(item.data);
      else sections[label] = [sections[label], item.data];
      counts.set(label, count + 1);
    }
  }
  const end = items.findLast((item) => !isSectionType(item.type));
  let data;
  if (end?.data !== undefined) {
    data = end.data;
    missingData = end.data === null;
  } else if (counts.size) {
    data = sections;
  } else {
    return { data: {}, problem: `${reviewer} yielded no data` };
  }
  if (typeof data === 'string' && /^\s*[[{]/.test(data)) {
    try {
      data = JSON.parse(data);
    } catch {
      // The text stays a text, which fits no output schema of a bundled reviewer.
    }
  }
  const problems = [
    missingData ? `a ${REPLY_TOOL} result of ${reviewer} has no data` : null,
    structuredProblem(reviewer, data),
    stopReason === ABORTED_STOP_REASON ? `the run of ${reviewer} was aborted` : null,
  ].filter(Boolean);
  return { data, problem: problems.length ? problems.join('; ') : null };
}

// The working directory of the session of a transcript, the plugin roots that the agent text of the session names,
// the self-review agent files that it names, and, for a self-review agent, the self-review roots that it names (see
// selfReviewSkillRoots). omp records the agent text in the system prompt (a string or a list of strings) of the
// `session_init` entry. `entries` are the records of the transcript (see transcriptEntries).
export function transcriptSession(entries) {
  let cwd = null;
  const pluginRoots = new Set();
  const agentFiles = new Set();
  const skillRoots = new Set();
  for (const entry of entries) {
    if (entry.type === 'session' && cwd === null && typeof entry.cwd === 'string') cwd = entry.cwd;
    if (entry.type !== 'session_init') continue;
    const prompt = [entry.systemPrompt]
      .flat()
      .filter((part) => typeof part === 'string')
      .join('\n');
    for (const root of reviewerPluginRoots(prompt)) pluginRoots.add(root);
    const files = selfReviewAgentFiles(prompt);
    for (const file of files) agentFiles.add(file);
    if (files.length) for (const root of selfReviewSkillRoots(prompt)) skillRoots.add(root);
  }
  return { cwd, pluginRoots: [...pluginRoots], agentFiles: [...agentFiles], skillRoots: [...skillRoots] };
}

// The agent that omp ran for a transcript: the nonempty `agent` of its first `session_init` entry, or null without
// one. transcriptsCommand compares it with the agent that the prompt of the dispatch names.
function sessionAgent(entries) {
  const agent = entries.find((entry) => entry.type === 'session_init')?.agent;
  return typeof agent === 'string' && agent.trim() !== '' ? agent : null;
}

// The folder itself or a path below it.
function isUnder(folder, target) {
  const relative = path.relative(folder, target);
  return relative === '' || !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

// The input folders of a run, the folders that a reviewer may read with every path below them, the input files of an
// input folder, the copy of the plan contract of the run, the plugin roots, the agent files of the reviewer, the
// self-review roots of the reviewer, the skills that the measured plugin copies hold, whether the reviewer may read a
// skill, and the keys of the files that the case changes (see changedPathKeys). An input folder is the case folder,
// and the run folder or each round folder up to `round`. The tree copies are those of the rounds up to `round`. A
// reviewer with an agent file of its own is the self-review agent. A `bundled` reviewer (see isBundledReviewer) has
// only the inputs that its prompt names (BUNDLED_INPUT_FOLDERS and BUNDLED_INPUT_FILES of the case folder), no
// instruction file, and no skill read. `probe` is the file probe of the transcript (see cachedProbe), and `urlCache`
// the page cache folder beside it (see urlSearchCache), or null.
function scopeRules(
  runDir,
  round,
  { pluginRoots, agentFiles, skillRoots, heldSkills, changedFiles, bundled, workDir = null, probe, urlCache = null, walkBudget },
) {
  if (!Number.isSafeInteger(walkBudget) || walkBudget < 0) {
    throw new Error(`readScope: walkBudget must be a safe non-negative integer, not ${walkBudget}`);
  }
  const armDir = path.dirname(runDir);
  const caseDir = path.dirname(armDir);
  const [caseId, arm, run] = [caseDir, armDir, runDir].map((dir) => path.basename(dir));
  const rounds = Array.from({ length: round ?? 0 }, (_, index) => index + 1);
  const roundDirs = round === undefined ? [runDir] : rounds.map((number) => path.join(runDir, `round-${number}`));
  const isolatedWork = workDir ? path.resolve(workDir) : null;
  const inputDirs = isolatedWork ? [isolatedWork] : bundled ? [caseDir] : [caseDir, ...roundDirs];
  const inputFolders = isolatedWork
    ? ['snapshot', BASE_INSTRUCTIONS]
    : bundled
      ? BUNDLED_INPUT_FOLDERS
      : INPUT_FOLDERS;
  const trees = isolatedWork
    ? []
    : rounds.map((number) =>
        path.join(path.dirname(caseDir), JUDGE_TREES, runLabel(caseId, arm, runPath(run, number))),
      );
  const ownFiles = bundled || isolatedWork ? [] : agentFiles;
  return {
    isolatedWork,
    inputDirs,
    folders: [...inputDirs.flatMap((dir) => inputFolders.map((name) => path.join(dir, name))), ...trees],
    inputFile: bundled
      ? (name) => BUNDLED_INPUT_FILES.has(name)
      : (name) => INPUT_FILES.has(name) || name.endsWith('.diff'),
    // A bundled prompt names no copy of the plan contract, so a bundled reviewer has none (null).
    contractCopy: bundled ? null : path.join(isolatedWork ?? runDir, CONTRACT_COPY),
    pluginRoots: bundled || isolatedWork ? [] : pluginRoots,
    agentFiles: ownFiles.map((file) => path.resolve(file)),
    selfReview: ownFiles.length > 0,
    skillRoots: ownFiles.length > 0 ? skillRoots : [],
    skillReads: !bundled && !isolatedWork,
    measuredSkills: new Set([...REVIEWER_SKILLS, ...heldSkills]),
    changed: distinct([
      ...changedFiles.flatMap(changedPathKeys),
      ...changedFiles.flatMap((file) => monolithPartKeys(file, path.join(isolatedWork ?? caseDir, 'snapshot'), probe)),
    ]),
    // The link walk of each searched folder in this call, and its entry budget (see searchLeavesScope), and the allowed
    // roots after the file system follows their links (see realRoots).
    linkWalks: new Map(),
    walkBudget: { left: walkBudget },
    realRoots: undefined,
    isolatedWorkRootClean: undefined,
    probe,
    urlCache,
  };
}

// Include direct skills and skills in categories (folders without SKILL.md). The measured plugin supplies them,
// so readScope excludes installed copies. Share the file cache of the transcript via cachedProbe.
/** @param {Pick<ReturnType<typeof cachedProbe>, 'exists'>} [probe] */
export function pluginSkills(roots, probe = directProbe) {
  const exists = existenceCheck(probe);
  const held = new Set();
  for (const root of roots) {
    const skills = path.join(root, 'skills');
    if (!exists(skills)) continue;
    for (const entry of fs.readdirSync(skills, { withFileTypes: true }).filter((item) => item.isDirectory())) {
      held.add(entry.name);
      const folder = path.join(skills, entry.name);
      if (exists(path.join(folder, 'SKILL.md'))) continue;
      for (const inner of fs.readdirSync(folder, { withFileTypes: true })) if (inner.isDirectory()) held.add(inner.name);
    }
  }
  return [...held].sort(compare);
}

// A path under the folder of one of the skills `names` in `<root>/skills/`, directly or in a category folder.
function underSkill(target, root, names) {
  const skills = path.join(root, 'skills');
  if (!isUnder(skills, target)) return false;
  const [first, second] = path.relative(skills, target).split(path.sep);
  return names.has(first) || names.has(second);
}

// A path under an allowed folder, under the code-reviewer or plan-reviewer skill folder of a plugin root, or under the
// code-review or code-clarity skill folder of a self-review root of the reviewer.
function folderAllowed(target, { folders, pluginRoots, skillRoots }) {
  if (folders.some((folder) => isUnder(folder, target))) return true;
  if (pluginRoots.some((root) => underSkill(target, root, REVIEWER_SKILLS))) return true;
  return skillRoots.some((root) => underSkill(target, root, ALLOWED_SKILLS));
}

// An input file of an input folder (see scopeRules `inputFile`), the copy of the plan contract of the run, a reviewer
// agent file of a plugin root, or an agent file of the reviewer.
function fileAllowed(target, { inputDirs, inputFile, contractCopy, pluginRoots, agentFiles }) {
  const dir = path.dirname(target);
  const name = path.basename(target);
  if (inputDirs.includes(dir) && inputFile(name)) return true;
  if (target === contractCopy || agentFiles.includes(target)) return true;
  return name.endsWith('-reviewer.md') && pluginRoots.some((root) => path.join(root, 'agents') === dir);
}

// The case-change rule of readScope compares an optional instruction read with the files that the case changes. It
// compares keys: paths from the skill folder name on, `<skill>/<rest>`. The key '' stands for every path.

// The keys of a repository path that the case changes. After the `skills/` folder of a plugin root of a layout (see
// PLUGIN_LAYOUTS `changedRoot`: `SoT/.omp/plugin/skills/` or `plugins/<plugin>/skills/`), the path `<a>/<b>/…` can be
// the skill `<a>`, or the skill `<b>` in the category folder `<a>`, so it gives both `<a>/<b>/…` and `<b>/…`. A key
// that does not start with the name of an instruction skill matches no read. The decision is lexical and
// conservative: a path with a glob counts as the folder before its first glob segment, and a path that ends with `/`
// or whose last segment has no `.` can be a folder. A folder that can hold skill folders gives '': `<a>` directly in
// `skills/` (it can be a category folder), the `skills/` folder, and each folder above it: a folder of a plugin root
// path, also one with a `.` in its name such as `SoT/.omp`, and a folder in place of `<plugin>`. Other paths give no
// key.
const SKILL_PATH_ROOTS = Object.values(PLUGIN_LAYOUTS).map((layout) => [...layout.changedRoot, 'skills']);
function changedPathKeys(file) {
  const segments = path.posix
    .normalize(file)
    .split('/')
    .filter((segment) => segment && segment !== '.');
  const globAt = segments.findIndex((segment) => GLOB_CHARACTER.test(segment));
  if (globAt !== -1) segments.length = globAt;
  if (segments.length === 0) return [''];
  const folder = globAt !== -1 || file.endsWith('/') || !segments.at(-1)?.includes('.');
  const matches = (root, count) => root.slice(0, count).every((part, index) => part === '*' || part === segments[index]);
  for (const root of SKILL_PATH_ROOTS) {
    if (segments.length < root.length) {
      if (matches(root, segments.length) && (folder || root[segments.length - 1] !== '*')) return [''];
      continue;
    }
    if (!matches(root, root.length)) continue;
    const rest = segments.slice(root.length);
    if (rest.length === 0 || (rest.length === 1 && folder)) return [''];
    return rest.length === 1 ? rest : [rest.join('/'), rest.slice(1).join('/')];
  }
  return [];
}

// Before the split, plan-contract.md held each part: a case that changes it changes each part that `snapshot` lacks.
function monolithPartKeys(file, snapshot, probe) {
  if (!changedPathKeys(file).includes(contractFileKey(CONTRACT_COPY))) return [];
  const missing = (part) => !probe.exists(path.join(snapshot, path.dirname(file), part));
  return CONTRACT_PARTS.filter(missing).map(contractFileKey);
}

// Two keys overlap when they are equal or one is a folder above the other. So a read of a folder (for example a grep,
// or the folder before the first glob segment of a glob) overlaps each changed file under it, and a changed folder
// overlaps each read under it.
const keysOverlap = (a, b) => a === '' || b === '' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

// The key of the plan contract of a plugin root, or undefined for another path.
function contractKey(target, pluginRoots) {
  for (const root of pluginRoots) {
    const skills = path.join(root, 'skills');
    const contract = isUnder(skills, target) && PLAN_CONTRACT.exec(path.relative(skills, target));
    if (contract) return contract[1];
  }
  return undefined;
}

// The key of a path under the folder of a skill in an installed plugin copy (see INSTALLED_ALLOWED_SKILL and
// INSTALLED_SKILL), or undefined for another path. The path as the reviewer wrote it, after normalizeLocal, must have
// no `..` segment: only a relative path can keep one, and its folder depends on the working directory.
function installedKey(written, resolved) {
  if (written.split('/').includes('..')) return undefined;
  return INSTALLED_ALLOWED_SKILL.exec(resolved)?.[1] ?? INSTALLED_SKILL.exec(resolved)?.[1];
}

// The key of a `skill://` URI, or undefined for a URI that leaves the skills: `skill://<skill>` reads
// `<skill>/SKILL.md`, and `skill://<skill>/<rest>` reads `<skill>/<rest>`. A glob counts as the folder before its
// first glob segment. The skill name of the key comes after the `..` segments resolve, so a URI that leaves the
// folder of one skill for another skill gives the key of the other skill.
function skillUriKey(target) {
  const rest = target.slice(target.indexOf('://') + 3);
  const segments = rest.split('/').filter(Boolean);
  if (segments.length === 1) return segments[0].startsWith('.') ? undefined : `${segments[0]}/SKILL.md`;
  const globAt = segments.findIndex((segment) => GLOB_CHARACTER.test(segment));
  if (globAt !== -1) segments.length = globAt;
  const key = path.posix.normalize(segments.join('/'));
  return key === '' || key.startsWith('.') ? undefined : key;
}

// An optional instruction read with the key `key` is allowed when the case changes no file at that key. An undefined
// key is no optional instruction read.
function instructionAllowed(key, { changed }) {
  return key !== undefined && !changed.some((other) => keysOverlap(key, other));
}

// A read of the installed copy of a skill through a `skill://` URI or an installed plugin copy, with the key `key`
// (undefined for another read).
// - A bundled reviewer reads no skill (see scopeRules `skillReads`): its prompt forbids every skill read.
// - The benchmark skill itself (BENCHMARK_SKILL) is outside for every reviewer: it holds the answer keys of the cases.
// - An allowed skill (code-review, code-clarity): the self-review agent loads these skills as its own instructions, so
//   its reads of them stay allowed also when the case changes them. For another reviewer, they are optional
//   instruction reads. A self-review agent of a self-review root reads them under that root only: the installed copy
//   can be another version.
// - Another skill is an optional instruction read when the measured plugin copies do not hold it (see pluginSkills), for
//   example an always-apply skill such as `unslop`. The installed copy of a measured skill, and of a reviewer skill,
//   can be another version than the copy of the arm, so its read is outside. Each of the first two segments of the key
//   counts as the skill name, because the skill can sit in a category folder.
function skillReadAllowed(key, rules) {
  if (key === undefined || !rules.skillReads) return false;
  const [first, second] = key.split('/');
  if (first === BENCHMARK_SKILL || second === BENCHMARK_SKILL) return false;
  if (ALLOWED_SKILLS.has(first)) {
    if (rules.skillRoots.length) return false;
    return rules.selfReview || instructionAllowed(key, rules);
  }
  if (rules.measuredSkills.has(first) || rules.measuredSkills.has(second)) return false;
  return instructionAllowed(key, rules);
}

// The folder of a path before its first glob segment (`base`), and the segments from that segment on (`rest`). A path
// without a glob segment is its own base and has no rest.
export function globParts(target) {
  const segments = target.split('/');
  const globAt = segments.findIndex((segment) => GLOB_CHARACTER.test(segment));
  if (globAt === -1) return { base: target, rest: [] };
  const base = segments.slice(0, globAt).join('/') || (path.isAbsolute(target) ? path.sep : '.');
  return { base, rest: segments.slice(globAt) };
}

// A local path without its `.` segments, its empty segments (a doubled `/`), and each `..` segment with the folder
// before it, so that a read through `..` counts as a read of the path that it reaches. Only the part before the first
// glob segment changes: after a glob segment, a `..` can leave the folder of the glob, so localPathAllowed refuses it.
function normalizeLocal(target) {
  const { base, rest } = globParts(target);
  const normalized = path.posix.normalize(base);
  if (rest.length === 0) return normalized;
  return [normalized.replace(/\/$/, ''), ...rest.filter((segment) => segment !== '' && segment !== '.')].join('/');
}

// The path that `target` (an absolute path) reaches when the file system follows its symbolic links: the real path of
// the target, or, for a target that does not exist (a missing file, or the folder before the first glob segment of
// a glob), the real path of its longest existing ancestor with the rest of the path. A dangling link on the way
// resolves through its link text. Only a confirmed missing entry (ENOENT or ENOTDIR) lets the walk go up: a lookup
// that fails for any other cause, such as EACCES, an entry that exists but has no real path, or more than MAX_LINKS
// links (ELOOP), gives null, and no path is rebuilt after it. Each caller counts null as outside.
const MAX_LINKS = 40;
const MISSING_ENTRY = new Set(['ENOENT', 'ENOTDIR']);
export function linkedPath(target, links = 0) {
  if (links > MAX_LINKS) return null;
  const rest = [];
  for (let existing = target; ; ) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch (error) {
      if (!MISSING_ENTRY.has(error.code)) return null;
    }
    // The entry or a folder above it is missing, or the entry is a dangling link: readlink tells them apart.
    let text;
    try {
      text = fs.readlinkSync(existing);
    } catch (error) {
      if (!MISSING_ENTRY.has(error.code)) return null;
      text = null;
    }
    if (text !== null) return linkedPath(path.join(path.resolve(path.dirname(existing), text), ...rest), links + 1);
    const parent = path.dirname(existing);
    if (parent === existing) return null;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
}

// A path inside the live benchmark folder, also through a symbolic link of an allowed folder that points into it
// (see linkedPath). The file system decides where a read of a link lands, so the lexical path alone is not enough; a
// path whose landing cannot be confirmed counts as inside.
function insideBenchmark(target) {
  if (BENCHMARK_DIRS.some((dir) => isUnder(dir, target))) return true;
  const linked = linkedPath(target);
  return linked === null || BENCHMARK_DIRS.some((dir) => isUnder(dir, linked));
}

// The allowed roots of `rules` (the input folders, the allowed folders, the copy of the plan contract, the plugin
// roots, the agent files, and the self-review roots) after the file system follows their symbolic links (see
// linkedPath), once per readScope call. A root that is itself a link, such as a plugin root that a link names, so
// stays allowed where the link leads; a root whose landing cannot be confirmed allows nothing.
function realRoots(rules) {
  const reached = (roots) => roots.map((root) => linkedPath(path.resolve(root))).filter((root) => root !== null);
  rules.realRoots ??= {
    inputDirs: reached(rules.inputDirs),
    folders: reached(rules.folders),
    inputFile: rules.inputFile,
    contractCopy: rules.contractCopy === null ? null : linkedPath(rules.contractCopy),
    pluginRoots: reached(rules.pluginRoots),
    agentFiles: reached(rules.agentFiles),
    skillRoots: reached(rules.skillRoots),
  };
  return rules.realRoots;
}

// The folder that the `skills/` folder of an installed plugin copy reaches (see omp.mjs INSTALLED_SKILL_ROOTS and
// linkedPath) when `target` is under such a folder, else null. omp can install the kit plugin as a link, for example
// `plugins/node_modules/docks-kit-omp` to `~/.docks-kit/omp-plugin`, so the installed copy lands where the link leads.
const INSTALLED_ROOT_PREFIX = new RegExp(INSTALLED_ROOT);
function installedRealRoot(target) {
  const match = INSTALLED_ROOT_PREFIX.exec(target);
  return match ? linkedPath(target.slice(0, match.index + match[0].length - 1)) : null;
}

// True when `reached`, a path after the file system followed its links (see linkedPath), lands inside the allowed
// inputs: under an allowed folder, the code-reviewer or plan-reviewer skill folder of a plugin root, or an allowed
// skill folder of a self-review root; an input file, the copy of the plan contract, an agent file, or a reviewer agent
// file; the plan contract of a plugin root, when the case does not change it (see instructionAllowed); or a skill path
// under `installedRoot`, the reached `skills/` folder of the installed plugin copy of the read (null for another
// read), that the skill read rules allow (see installedLandingAllowed). The roots are real too (see realRoots).
function landsInScope(reached, rules, installedRoot) {
  const real = realRoots(rules);
  if (folderAllowed(reached, real) || fileAllowed(reached, real)) return true;
  if (instructionAllowed(contractKey(reached, real.pluginRoots), rules)) return true;
  return installedRoot !== null && installedLandingAllowed(reached, rules, installedRoot);
}

// True when `reached` is a path under the reached installed `skills/` folder `installedRoot` whose skill key, its path
// relative to that folder (`<skill>/<rest>`), passes the same skill read rules as a lexical read of that key (see
// skillReadAllowed): the measured-skill rule, the reviewer-skill rule, the self-review rules, and the case-change rule.
// So a link of an allowed installed skill to a measured skill or to a skill that the case changes lands outside, and a
// link between two allowed skills stays inside. The `skills/` folder itself names no skill.
function installedLandingAllowed(reached, rules, installedRoot) {
  if (!isUnder(installedRoot, reached) || reached === installedRoot) return false;
  return skillReadAllowed(path.relative(installedRoot, reached).split(path.sep).join('/'), rules);
}

// True when a search of the folder `root` can read outside the allowed inputs, so the search is outside the read
// scope:
// - the folder that `root` reaches (see linkedPath) is inside the live benchmark folder or holds it (an ancestor such
//   as `.agents/skills`), or does not land inside the allowed inputs (see landsInScope);
// - a symbolic link at any depth under it reaches the benchmark folder, an ancestor of it, or a path outside the
//   allowed inputs;
// - a folder at any depth under it is the page cache folder of the transcript or lies in it (see inPageCache): a
//   search of it reads cached pages without the grep proof of a URL, also when its result lists no file, as when its
//   `skip` passes the last match;
// - a folder under it cannot be listed, or a link under it cannot be followed, for another reason than a missing
//   entry (ENOENT or ENOTDIR): the walk cannot confirm what the search read.
// A search follows the links of the tree that it walks, so the walk follows each link to a folder too, and lists each
// real folder once (`rules.linkWalks`, per real folder and installed root). Each listed entry takes one unit of
// `rules.walkBudget`; a walk that uses up the budget counts as a search outside the scope, so a search of a large tree
// fails closed instead of stalling the report. localPathAllowed runs this check only for a search root that the other
// rules allow. `installedRoot` is the reached `skills/` folder of an installed plugin copy (see installedRealRoot).
const MAX_WALK_ENTRIES = 50_000;
const holdsOrInBenchmark = (target) =>
  BENCHMARK_DIRS.some((dir) => isUnder(dir, target) || isUnder(target, dir));
const isMissingError = (error) => MISSING_ENTRY.has(error?.code);
function searchLeavesScope(root, rules, installedRoot) {
  const leaves = (reached) => holdsOrInBenchmark(reached) || !landsInScope(reached, rules, installedRoot);
  const walk = (dir) => {
    const key = `${dir}\0${installedRoot ?? ''}`;
    if (rules.linkWalks.has(key)) return rules.linkWalks.get(key);
    rules.linkWalks.set(key, false);
    const found = inPageCache(dir, rules.urlCache) || walkEntries(dir);
    rules.linkWalks.set(key, found);
    return found;
  };
  const walkEntries = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true, recursive: false });
    } catch (error) {
      // A missing folder holds nothing that a search reads; a folder that the walk cannot list is unconfirmed.
      return !isMissingError(error);
    }
    return entries.some((entry) => {
      rules.walkBudget.left -= 1;
      if (rules.walkBudget.left < 0) return true;
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(entryPath);
      if (!entry.isSymbolicLink()) return false;
      const linked = linkedPath(entryPath);
      if (linked === null || leaves(linked)) return true;
      try {
        return fs.statSync(linked).isDirectory() && walk(linked);
      } catch (error) {
        // A dangling link reaches no folder; a link that the walk cannot follow is unconfirmed.
        return !isMissingError(error);
      }
    });
  };
  const reachedRoot = linkedPath(root);
  return reachedRoot === null || leaves(reachedRoot) || walk(reachedRoot);
}

// True when the folder `dir` of a search walk is the page cache folder `cache` of the transcript (see urlSearchCache)
// or lies in it. The walk starts at the real path of its root (linkedPath), joins the names of plain child folders, and
// resolves each link before it walks on, so `dir` is a real path, and the real cache folder (`cache.real`) decides
// without another lookup. No cache (null) holds none.
function inPageCache(dir, cache) {
  return cache !== null && (cache.realRoots ?? [cache.real]).some((root) => isUnder(root, dir));
}

// A relative path resolves against the working directory, so without one it is outside. A path inside the live
// benchmark folder (see insideBenchmark), which holds the answer keys, is outside, whatever else allows it. A glob is
// allowed when the folder before its first glob segment is allowed and no later segment can leave that folder with
// `..`. The allow rules read the path as the reviewer wrote it (see rulesAllow), and the file system decides where the
// read lands: a read that they allow is still outside when the path that its links reach does not land inside the
// allowed inputs (see landsInScope), and an allowed glob, or an allowed folder of a search tool (`searches`, see
// omp.mjs SEARCH_TOOLS), is outside when its search can read outside them (see searchLeavesScope). A path with a glob
// character that exists as a whole, or whose check cannot decide (see the `probe` of `rules`), can be a literal file
// such as `settings.json?q=.mode`, so it must also be allowed as a literal path. The checks read the path after
// normalizeLocal.
function localPathAllowed(written, cwd, rules, searches = false) {
  const expanded = written === '~' || written.startsWith('~/') ? ompFile(written, cwd) : written;
  if (expanded === null) return false;
  if (!path.isAbsolute(expanded) && typeof cwd !== 'string') return false;
  const target = normalizeLocal(expanded);
  const { base, rest } = globParts(target);
  if (rest.length > 0 && rules.probe(target) !== 'missing' && !partsAllowed(target, target, [], cwd, rules, searches)) {
    return false;
  }
  return partsAllowed(target, base, rest, cwd, rules, searches);
}

function isolatedSymlinkTarget(entryPath, reachedRoot, rules) {
  let stat;
  let realTarget;
  try {
    stat = fs.statSync(entryPath);
    realTarget = fs.realpathSync(entryPath);
  } catch {
    return null;
  }
  const linked = linkedPath(entryPath);
  const validTarget = (target) =>
    target !== null && target !== reachedRoot && !holdsOrInBenchmark(target) && isUnder(reachedRoot, target);
  if (!validTarget(linked) || !validTarget(realTarget) || !landsInScope(realTarget, rules, null)) return null;
  return { stat, realTarget };
}

function isolatedSubtreeClean(dir, reachedRoot, rules, active, cleanDirs) {
  if (cleanDirs.has(dir)) return true;
  if (
    active.has(dir) ||
    holdsOrInBenchmark(dir) ||
    inPageCache(dir, rules.urlCache) ||
    !landsInScope(dir, rules, null)
  ) {
    return false;
  }
  active.add(dir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true, recursive: false });
  } catch {
    return false;
  }
  for (const entry of entries) {
    rules.walkBudget.left -= 1;
    if (rules.walkBudget.left < 0) return false;
    const entryPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const resolved = isolatedSymlinkTarget(entryPath, reachedRoot, rules);
      if (resolved === null) return false;
      if (resolved.stat.isDirectory()) {
        if (!isolatedSubtreeClean(resolved.realTarget, reachedRoot, rules, active, cleanDirs)) return false;
        continue;
      }
      if (resolved.stat.isFile()) continue;
      return false;
    }
    if (entry.isDirectory()) {
      if (!isolatedSubtreeClean(entryPath, reachedRoot, rules, active, cleanDirs)) return false;
      continue;
    }
    if (entry.isFile()) continue;
    return false;
  }
  active.delete(dir);
  cleanDirs.add(dir);
  return true;
}

function isolatedWorkRootSearchAllowed(searched, rules) {
  if (rules.isolatedWork === null || searched !== rules.isolatedWork) return false;
  if (rules.isolatedWorkRootClean !== undefined) return rules.isolatedWorkRootClean;
  const finish = (value) => {
    rules.isolatedWorkRootClean = value;
    return value;
  };
  let rootStat;
  try {
    rootStat = fs.lstatSync(searched);
  } catch {
    return finish(false);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return finish(false);
  const reachedRoot = linkedPath(searched);
  if (reachedRoot === null || holdsOrInBenchmark(reachedRoot) || inPageCache(reachedRoot, rules.urlCache)) {
    return finish(false);
  }
  let entries;
  try {
    entries = fs.readdirSync(reachedRoot, { withFileTypes: true, recursive: false });
  } catch {
    return finish(false);
  }
  const allowedDir = (name) => name === 'snapshot' || name === BASE_INSTRUCTIONS;
  const allowedFile = (name) => rules.inputFile(name) || (rules.contractCopy !== null && name === CONTRACT_COPY);
  const cleanDirs = new Set();
  for (const entry of entries) {
    rules.walkBudget.left -= 1;
    if (rules.walkBudget.left < 0) return finish(false);
    const entryPath = path.join(reachedRoot, entry.name);
    if (entry.isSymbolicLink()) {
      const resolved = isolatedSymlinkTarget(entryPath, reachedRoot, rules);
      if (resolved === null) return finish(false);
      if (resolved.stat.isDirectory()) {
        if (
          !allowedDir(entry.name) ||
          !isolatedSubtreeClean(resolved.realTarget, reachedRoot, rules, new Set([reachedRoot]), cleanDirs)
        ) {
          return finish(false);
        }
        continue;
      }
      if (resolved.stat.isFile()) {
        if (!allowedFile(entry.name)) return finish(false);
        continue;
      }
      return finish(false);
    }
    if (entry.isDirectory()) {
      if (
        !allowedDir(entry.name) ||
        !isolatedSubtreeClean(entryPath, reachedRoot, rules, new Set([reachedRoot]), cleanDirs)
      ) {
        return finish(false);
      }
      continue;
    }
    if (entry.isFile()) {
      if (!allowedFile(entry.name)) return finish(false);
      continue;
    }
    return finish(false);
  }
  return finish(true);
}

// The checks of localPathAllowed for the path `target` with the folder `base` before its glob segments `rest`.
function partsAllowed(target, base, rest, cwd, rules, searches) {
  const searched = path.resolve(cwd ?? path.sep, base);
  if (insideBenchmark(searched)) return false;
  if (
    (rest.length > 0 || searches) &&
    rest.every((segment) => !segment.includes('..')) &&
    isolatedWorkRootSearchAllowed(searched, rules)
  ) {
    return true;
  }
  if (!rulesAllow(target, base, rest, searched, cwd, rules)) return false;
  const installedRoot = installedRealRoot(searched);
  if (rest.length > 0 || searches) return !searchLeavesScope(searched, rules, installedRoot);
  const reached = linkedPath(searched);
  return reached !== null && landsInScope(reached, rules, installedRoot);
}

// The allow rules of localPathAllowed for a path whose folder before the first glob segment is `searched`, on the path
// as the reviewer wrote it.
function rulesAllow(target, base, rest, searched, cwd, rules) {
  if (rest.length === 0) {
    const resolved = path.resolve(cwd ?? path.sep, target);
    if (folderAllowed(resolved, rules) || fileAllowed(resolved, rules)) return true;
    if (instructionAllowed(contractKey(resolved, rules.pluginRoots), rules)) return true;
    return skillReadAllowed(installedKey(target, resolved), rules);
  }
  if (rest.some((segment) => segment.includes('..'))) return false;
  return folderAllowed(searched, rules) || skillReadAllowed(installedKey(base, searched), rules);
}

// A web page outside the benchmark repository. The pages of its repositories (see BENCHMARK_REPOSITORY) can show the
// fixes of the corpus defects. A web page is allowed unless it can show the benchmark repository: a page of one of its
// repositories on GitHub, or a page of any site whose host, path, or query names the owner and one of these
// repositories, such as a mirror, a code search, or a GitHub search. A URL that a search result cites (`cited`) and
// that the result cut with `…`, or that cannot be parsed, is allowed unless its text names the owner, because its cut
// part can hold the repository name. Every other URL must parse, and its decoded text decides: a URL whose text
// `decodeURIComponent` refuses, such as one with a bad escape beside an encoded repository name, is outside.
export function webPageAllowed(target, { cited = false } = {}) {
  const { owner, repositories } = BENCHMARK_REPOSITORY;
  const ownerMention = new RegExp(escapeRegExp(owner), 'i');
  if (cited && target.includes('…')) return !ownerMention.test(target);
  let url;
  try {
    url = new URL(target);
  } catch {
    return cited && !ownerMention.test(target);
  }
  const parts = url.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  const benchmark = ([first, name]) => first === owner && repositories.has(name);
  if (REPOSITORY_HOSTS.has(url.hostname) && benchmark(parts)) return false;
  if (url.hostname === 'api.github.com' && parts[0] === 'repos' && benchmark(parts.slice(1))) return false;
  let text;
  try {
    text = decodeURIComponent(`${url.hostname}${url.pathname}${url.search}`);
  } catch {
    return false;
  }
  const names = [...repositories.keys()].filter((name) => !name.endsWith('.git')).map(escapeRegExp);
  return !new RegExp(`${escapeRegExp(owner)}\\/(?:${names.join('|')})(?:\\.git)?(?![\\w.-])`, 'i').test(text);
}

function ompDocsAllowed(target) {
  if (!target.toLowerCase().startsWith(`${OMP_DOCS_SCHEME}://`)) return false;
  const body = target.slice(OMP_DOCS_SCHEME.length + 3);
  if (!body) return false;
  let current = body;
  for (let pass = 0; pass < 5; pass += 1) {
    if (current.includes(';')) return false;
    const pathPart = current.split(/[?#]/, 1)[0];
    if (pathPart.split(/[\\/]/).includes('..')) return false;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (next === current) return true;
    current = next;
  }
  return false;
}

const uriScheme = (target) => URI_SCHEME.exec(target)?.[1].toLowerCase();

// `searches` tells whether the tool of the target searches a folder (see localPathAllowed).
function targetAllowed(target, cwd, rules, searches = false) {
  const scheme = uriScheme(target);
  if (scheme === undefined) return localPathAllowed(target, cwd, rules, searches);
  if (SPILL_SCHEMES.has(scheme)) return true;
  if (scheme === OMP_DOCS_SCHEME) return ompDocsAllowed(target);
  if (scheme === SKILL_SCHEME) return skillReadAllowed(skillUriKey(target), rules);
  return WEB_SCHEMES.has(scheme) && webPageAllowed(target);
}

// The port below follows omp 19.4.1 line by line; each throw stands for a ToolError of omp, which ends the grep before
// any fetch, so such a path caches no page.
class OmpSelectorError extends Error {}

// parseLineRanges of tools/line-ranges.ts: true when each comma chunk of `sel` is a line range, null when one is not,
// and a throw on a start below 1, a count below 1, or an end before the start.
function ompLineRanges(sel) {
  for (const chunk of sel.split(',')) {
    const match = OMP_RANGE_CHUNK_RE.exec(chunk);
    if (!match) return null;
    const [, start, separator, end] = match;
    const first = Number.parseInt(start, 10);
    if (first < 1) throw new OmpSelectorError();
    if (separator === '+' && (end === undefined || Number.parseInt(end, 10) < 1)) throw new OmpSelectorError();
    if (separator !== undefined && separator !== '+' && end !== undefined && Number.parseInt(end, 10) < first) {
      throw new OmpSelectorError();
    }
  }
  return true;
}

// readSelectorRangeStart of tools/details/read.ts, as a test: a line range list with valid bounds.
function ompRangeToken(sel) {
  try {
    return ompLineRanges(sel) === true;
  } catch {
    return false;
  }
}

// isReadableUrlPath of tools/details/read.ts.
const ompReadableUrl = (value) => /^https?:\/\/?/i.test(value) || /^www\./i.test(value);

// hoistChunkRaw of tools/details/read.ts: a list whose chunks carry their own `raw` gets one `raw` at its end.
function ompHoistChunkRaw(rawPath) {
  const match = OMP_PER_CHUNK_RAW_RE.exec(rawPath);
  if (!match || !/raw/i.test(match[1])) return rawPath;
  const chunks = match[1].split(',').map((chunk) => chunk.replace(/^raw:|:raw$/gi, ''));
  return `${rawPath.slice(0, match.index)}:${chunks.join(',')}:raw`;
}

// foldListColons of tools/details/read.ts: a colon inside one comma list joins the chunks around it (`a:1-30,:-30`,
// `a:20:40,85:100`); `clip.mp4:1:30` keeps its colons.
function ompFoldListColons(basePath, list, minColon) {
  const chunks = list.split(',').reverse();
  let base = basePath;
  let dashed = false;
  for (;;) {
    const colon = base.lastIndexOf(':');
    if (colon < minColon) break;
    const head = base.slice(colon + 1);
    if (head.endsWith(',')) {
      const repeated = head.slice(0, -1);
      if (!OMP_RANGE_ONLY_RE.test(repeated)) break;
      chunks.push(...repeated.split(',').reverse());
    } else {
      const headChunks = head.split(',');
      const start = headChunks.pop();
      const end = chunks.at(-1);
      if (!OMP_BARE_LINE_RE.test(start) || !OMP_BARE_LINE_RE.test(end)) break;
      if (headChunks.length > 0 && !OMP_RANGE_ONLY_RE.test(headChunks.join(','))) break;
      chunks[chunks.length - 1] = `${start}-${end}`;
      chunks.push(...headChunks.reverse());
      dashed = true;
    }
    base = base.slice(0, colon);
  }
  if (dashed && chunks.length === 1) return { basePath, list };
  return { basePath: base, list: chunks.reverse().join(',') };
}

// splitPathAndSel of tools/details/read.ts: the path and its trailing selector (`sel`, undefined without one).
function ompSplitPathAndSel(text) {
  const rawPath = ompHoistChunkRaw(text);
  const colon = rawPath.lastIndexOf(':');
  if (colon <= 0) return { path: rawPath };
  const candidate = rawPath.slice(colon + 1);
  if (!OMP_FILE_SELECTOR_RE.test(candidate)) return { path: rawPath };
  let basePath = rawPath.slice(0, colon);
  let list;
  let rawSuffix = '';
  if (OMP_RANGE_ONLY_RE.test(candidate)) {
    list = candidate;
  } else if (OMP_RAW_RE.test(candidate)) {
    const innerColon = basePath.lastIndexOf(':');
    const innerCandidate = basePath.slice(innerColon + 1);
    if (innerColon > 0 && OMP_RANGE_ONLY_RE.test(innerCandidate)) {
      list = innerCandidate;
      rawSuffix = `:${candidate}`;
      basePath = basePath.slice(0, innerColon);
    }
  }
  if (list === undefined) return { path: basePath, sel: candidate };
  ({ basePath, list } = ompFoldListColons(basePath, list, 1));
  if (!rawSuffix) {
    const innerColon = basePath.lastIndexOf(':');
    const innerCandidate = basePath.slice(innerColon + 1);
    if (innerColon > 0 && OMP_RAW_RE.test(innerCandidate)) {
      return { path: basePath.slice(0, innerColon), sel: `${innerCandidate}:${list}` };
    }
  }
  return { path: basePath, sel: `${list}${rawSuffix}` };
}

// tryExtractEmbeddedUrlSelector of tools/details/fetch.ts: the URL without each trailing selector token (`raw`, a
// tail `-N` with N above 0, or a line range list with valid bounds) that leaves a URL, and the tokens in order.
export function ompEmbeddedUrlSelector(readPath) {
  let basePath = readPath;
  const tokens = [];
  for (;;) {
    const colon = basePath.lastIndexOf(':');
    if (colon <= 0) break;
    const candidate = basePath.slice(colon + 1);
    const remainder = basePath.slice(0, colon);
    if (!ompReadableUrl(remainder)) break;
    const token =
      OMP_RAW_RE.test(candidate) ||
      (/^-\d+$/.test(candidate) ? Number.parseInt(candidate.slice(1), 10) > 0 : ompRangeToken(candidate));
    if (!token) break;
    if (!URL.canParse(/^https?:\/\//.test(remainder) ? remainder : `https://${remainder}`)) break;
    tokens.unshift(candidate);
    basePath = remainder;
  }
  return { path: basePath, tokens };
}

// parseReadUrlTarget of tools/fetch.ts: the URL and its selector kind (`none`, `raw`, or `lines` with `raw`), or null
// for a text that is no readable URL. A second range token, a tail, and a token that is no range throw.
function ompReadUrlTarget(readPath) {
  const collapsed = /^(https?):\/(?!\/)/i.exec(readPath);
  const repaired = collapsed ? `${collapsed[1]}://${readPath.slice(collapsed[0].length)}` : readPath;
  const { path: urlPath, tokens } = ompEmbeddedUrlSelector(repaired);
  if (!ompReadableUrl(urlPath)) return null;
  const raw = tokens.some((token) => OMP_RAW_RE.test(token));
  const [token, extra] = tokens.filter((item) => !OMP_RAW_RE.test(item));
  if (extra !== undefined) throw new OmpSelectorError();
  if (token === undefined) return { path: urlPath, kind: raw ? 'raw' : 'none', raw };
  if (ompLineRanges(token) === null) throw new OmpSelectorError();
  return { path: urlPath, kind: 'lines', raw };
}

// parseExternalUrlSpec of tools/grep.ts: the path that the grep fetches for a URL with a display selector, or null
// when the URL keeps the filesystem handling of its selector (a plain line range, or no selector).
function ompExternalUrlSpec(entry) {
  const split = ompSplitPathAndSel(entry);
  if (split.sel === undefined) return null;
  if (ompLineRanges(split.sel) !== null) return null;
  if (!ompReadableUrl(split.path)) return null;
  const conflicts = split.sel.toLowerCase() === 'conflicts';
  const target = ompReadUrlTarget(conflicts ? split.path : entry);
  if (!target) return conflicts ? split.path : null;
  if (target.kind === 'none') return conflicts ? target.path : null;
  return target.raw ? `${target.path}:raw` : target.path;
}

// The page that omp 19.4.1 fetches for the part `entry` of a grep path (parsePathSpecs and
// materializeExternalUrlForSearch of tools/grep.ts): `{ url, raw }`, with the URL as its HTTP fetch serializes it
// (`new URL(path).href`, E7 of plan #399), or null when omp refuses the part, the part is no http or https URL, or
// `new URL` refuses it. omp refuses a plain line range on a path with a glob character (OMP_GLOB_CHARS, as the `?` of
// a query) unless a file of that literal path exists, which no URL names, so such a part gives no page.
function grepPage(entry) {
  try {
    let clean = ompExternalUrlSpec(entry);
    if (clean === null) {
      const split = ompSplitPathAndSel(entry);
      if (split.sel !== undefined && ompLineRanges(split.sel) === null) return null;
      if (split.sel !== undefined && OMP_GLOB_CHARS.test(split.path)) return null;
      clean = split.sel === undefined ? entry : split.path;
    }
    const target = ompReadUrlTarget(clean);
    if (!target) return null;
    const url = new URL(target.path);
    if (!WEB_SCHEMES.has(url.protocol.slice(0, -1))) return null;
    return { url: url.href, raw: target.raw };
  } catch {
    return null;
  }
}

// The fetched pages of a grep with `targets` (see pathTargets and grepPage), or null unless every target is an allowed
// http(s) URL both as written and after grepPage. `grepPageNames` hashes these into base36 cache names (`Bun.hash` of
// `rendered:<url>` or `raw:<url>`); isolated headless sessions accept any base36 cache name when this is non-null.
function allowedGrepPages(targets) {
  if (targets.length === 0) return null;
  const pages = [];
  for (const target of targets) {
    if (!WEB_SCHEMES.has(uriScheme(target)) || !webPageAllowed(target)) return null;
    const page = grepPage(target);
    if (page === null || !webPageAllowed(page.url)) return null;
    pages.push(page);
  }
  return pages;
}

function grepPageNames(targets) {
  const pages = allowedGrepPages(targets);
  if (pages === null) return null;
  return new Set(pages.map((page) => Bun.hash(`${page.raw ? 'raw' : 'rendered'}:${page.url}`).toString(36)));
}

// The reason to refuse the transcript `file` when the file itself, its folder, or the `url-search/` entry of that
// folder (omp.mjs URL_SEARCH_DIR) is a symbolic link, also a dangling one, as `lstat` shows it, or cannot be read; null
// when none is a link. Through a link, the cache beside the path of the transcript need not be the cache of the
// session that wrote it, so no read of the page cache can be proven, and `transcripts` refuses the whole transcript
// before it reads any path of it (see transcriptsCommand). Each path in a reason is a refusalField.
function linkedTranscriptPath(file) {
  const resolved = path.resolve(file);
  const folder = path.dirname(resolved);
  for (const item of [resolved, folder, path.join(folder, URL_SEARCH_DIR)]) {
    let entry;
    try {
      entry = fs.lstatSync(item, { throwIfNoEntry: false });
    } catch (error) {
      return `${refusalField(item)} cannot be read (${error.code})`;
    }
    if (entry?.isSymbolicLink()) return `${refusalField(item)} is a symbolic link`;
  }
  return null;
}

// The page cache folder of omp beside the transcript `file`, which linkedTranscriptPath let pass: `roots`, its
// spelling through the transcript folder as `transcripts` found it and through the real path of that folder, and
// `real`, the second.
function urlSearchCache(file) {
  const folder = path.dirname(path.resolve(file));
  const real = path.join(fs.realpathSync(folder), URL_SEARCH_DIR);
  return { roots: distinct([path.join(folder, URL_SEARCH_DIR), real]), real };
}

function linkedHeadlessTranscriptPath(file) {
  const resolved = path.resolve(file);
  const folder = path.dirname(resolved);
  const stemDir = resolved.endsWith('.jsonl') ? resolved.slice(0, -'.jsonl'.length) : null;
  const items = [
    resolved,
    folder,
    path.join(folder, URL_SEARCH_DIR),
    ...(stemDir ? [stemDir, path.join(stemDir, URL_SEARCH_DIR)] : []),
  ];
  for (const item of items) {
    let entry;
    try {
      entry = fs.lstatSync(item, { throwIfNoEntry: false });
    } catch (error) {
      return `${refusalField(item)} cannot be read (${error.code})`;
    }
    if (entry?.isSymbolicLink()) return `${refusalField(item)} is a symbolic link`;
  }
  return null;
}

export function headlessUrlCacheForSession(sessionFile) {
  if (!sessionFile || typeof sessionFile !== 'string' || linkedHeadlessTranscriptPath(sessionFile) !== null) {
    return null;
  }
  const resolved = path.resolve(sessionFile);
  const folder = path.dirname(resolved);
  const stemDir = resolved.endsWith('.jsonl') ? resolved.slice(0, -'.jsonl'.length) : null;
  const dirs = [path.join(folder, URL_SEARCH_DIR), ...(stemDir ? [path.join(stemDir, URL_SEARCH_DIR)] : [])];
  try {
    const realFolder = fs.existsSync(folder) ? fs.realpathSync(folder) : folder;
    const realStemDir =
      stemDir === null
        ? null
        : fs.existsSync(stemDir)
          ? fs.realpathSync(stemDir)
          : path.join(realFolder, path.basename(stemDir));
    const realCandidates = [
      fs.existsSync(dirs[0]) ? fs.realpathSync(dirs[0]) : path.join(realFolder, URL_SEARCH_DIR),
      ...(realStemDir === null
        ? []
        : [fs.existsSync(dirs[1]) ? fs.realpathSync(dirs[1]) : path.join(realStemDir, URL_SEARCH_DIR)]),
    ];
    const resolvedRealRoots = distinct(realCandidates);
    return {
      roots: distinct([...dirs, ...resolvedRealRoots]),
      realRoots: resolvedRealRoots,
      real: resolvedRealRoots[0],
      isolatedSession: true,
    };
  } catch {
    return null;
  }
}

const BASE36_STEM = /^[0-9a-z]+$/;

// A file that a grep shows from `cache` (urlSearchCache or headlessUrlCacheForSession): directly in `cache.roots`,
// named `<stem><suffix>` with an OMP_CACHE_SUFFIX extension and a stem in `names`, or any base36 stem for an isolated
// headless session, and a regular non-symlink file in `cache.realRoots` or `cache.real`.
function cachedWebPage(file, names, cache) {
  if (!cache.roots.includes(path.dirname(file))) return false;
  const base = path.basename(file);
  const dot = base.indexOf('.');
  if (dot <= 0 || !OMP_CACHE_SUFFIX.test(base.slice(dot))) return false;
  const stem = base.slice(0, dot);
  if (cache.isolatedSession === true ? !BASE36_STEM.test(stem) : !names.has(stem)) return false;
  try {
    if (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) return false;
    const realFile = fs.realpathSync(file);
    return (cache.realRoots ?? [cache.real]).some((realRoot) => realFile === path.join(realRoot, base));
  } catch {
    return false;
  }
}

export function isAllowedHeadlessUrlCacheResult(file, rawTargets, cache) {
  if (cache?.isolatedSession !== true) return false;
  if (typeof file !== 'string' || !file || insideBenchmark(file)) return false;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return false;
  if (!rawTargets.every((target) => typeof target === 'string')) return false;
  return allowedGrepPages(rawTargets) !== null && cachedWebPage(file, null, cache);
}

// True when the local path `target` is a candidate of the page cache `cache` of the transcript (see urlSearchCache):
// its spelling, or the path that its links reach (see linkedPath), also through a dangling link, is under a root of
// the cache, or linkedPath cannot confirm where it lands. A relative path is resolved against `cwd`, the working
// folder of the transcript; without one it is no candidate, and the other rules refuse it. Such a file is read only
// through the grep proof of cachedWebPage, whatever other rule would allow its folder.
function inUrlCache(target, cwd, cache) {
  if (uriScheme(target) !== undefined) return false;
  if (!path.isAbsolute(target) && typeof cwd !== 'string') return false;
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target);
  const under = (item) => cache.roots.some((root) => item === root || item.startsWith(`${root}${path.sep}`));
  const linked = linkedPath(resolved);
  return linked === null || under(resolved) || under(linked);
}

// A comma list that repeats its colon (`a:1-30,:-30`) or writes the range dash as a colon (`a:20:40,85:100`) folds into
// one selector list, as foldListColons of omp 19.0.0 folds it; `clip.mp4:1:30` keeps its colons.
function foldListColons(basePath, list) {
  const chunks = list.split(',').reverse();
  let base = basePath;
  let dashed = false;
  for (;;) {
    const colon = base.lastIndexOf(':');
    if (colon < 1) break;
    const head = base.slice(colon + 1);
    if (head.endsWith(',')) {
      const repeated = head.slice(0, -1);
      if (!SPLIT_RANGES_ONLY.test(repeated)) break;
      chunks.push(...repeated.split(',').reverse());
    } else {
      const headChunks = head.split(',');
      const start = headChunks.pop();
      const end = chunks.at(-1);
      if (!SPLIT_BARE_LINE.test(start) || !SPLIT_BARE_LINE.test(end)) break;
      if (headChunks.length > 0 && !SPLIT_RANGES_ONLY.test(headChunks.join(','))) break;
      chunks[chunks.length - 1] = `${start}-${end}`;
      chunks.push(...headChunks.reverse());
      dashed = true;
    }
    base = base.slice(0, colon);
  }
  if (dashed && chunks.length === 1) return { basePath, list };
  return { basePath: base, list: chunks.reverse().join(',') };
}

// A local path split from its trailing read selector, as splitPathAndSel of omp 19.0.0 splits it: `{ path, sel }`, or
// `{ path }` when the tail is no selector of omp (SPLIT_SELECTOR), such as `:notes`. `fold: false` keeps a colon inside
// a list in the path.
export function splitSelector(rawPath, fold = true) {
  const hoisted = SPLIT_PER_CHUNK_RAW.exec(rawPath);
  if (hoisted && /raw/i.test(hoisted[1])) {
    const chunks = hoisted[1].split(',').map((chunk) => chunk.replace(/^raw:|:raw$/gi, ''));
    rawPath = `${rawPath.slice(0, hoisted.index)}:${chunks.join(',')}:raw`;
  }
  const colon = rawPath.lastIndexOf(':');
  if (colon <= 0) return { path: rawPath };
  const candidate = rawPath.slice(colon + 1);
  if (!SPLIT_SELECTOR.test(candidate)) return { path: rawPath };
  let basePath = rawPath.slice(0, colon);
  let list;
  let rawSuffix = '';
  if (SPLIT_RANGES_ONLY.test(candidate)) list = candidate;
  else if (SPLIT_RAW_ONLY.test(candidate)) {
    const innerColon = basePath.lastIndexOf(':');
    const inner = basePath.slice(innerColon + 1);
    if (innerColon > 0 && SPLIT_RANGES_ONLY.test(inner)) {
      list = inner;
      rawSuffix = `:${candidate}`;
      basePath = basePath.slice(0, innerColon);
    }
  }
  if (list === undefined) return { path: basePath, sel: candidate };
  if (fold) ({ basePath, list } = foldListColons(basePath, list));
  if (!rawSuffix) {
    const innerColon = basePath.lastIndexOf(':');
    const inner = basePath.slice(innerColon + 1);
    if (innerColon > 0 && SPLIT_RAW_ONLY.test(inner)) {
      return { path: basePath.slice(0, innerColon), sel: `${inner}:${list}` };
    }
  }
  return { path: basePath, sel: `${list}${rawSuffix}` };
}

// The file checks of the working directory `cwd`, each file checked once. `probe(target)` tells whether omp finds a
// local path: `exists`, `missing`, or `unknown` for another error of the check, as probeLiteralPathExists of omp
// 19.0.0 checks it with `lstat` (a link counts, also a dangling one). A relative path without a working directory is
// `missing`: the check cannot find it. `probe.exists(target)` tells, as `fs.existsSync` does, whether the path exists
// after its links: it takes the `lstat` of `probe(target)` first (a path that is missing, or that is no link, needs no
// other check), and asks `fs.existsSync` once only for a link or an `unknown` check. transcriptsCommand gives one
// probe to the changed-files read, the skill inventory, the list inference, the read scope, and the diff coverage of a
// transcript, so they check each file once (the files do not change while the command runs).
// `probe.confirmedMissing(target)` is stricter than a `missing` probe: true only when `lstat` failed with ENOENT or
// ENOTDIR (MISSING_ENTRY). omp counts ENAMETOOLONG as missing when it decides how to read a path, but that lookup does
// not confirm that the reviewer read nothing, so the read scope (see pathMissing) counts such a path as unverified.
const MISSING_CODES = ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'];
function cachedProbe(cwd) {
  const seen = new Map();
  const followed = new Map();
  const keyOf = (target) => ompFile(target, cwd) ?? target;
  const probe = (target) => {
    const key = keyOf(target);
    if (!seen.has(key)) {
      const file = ompFile(target, cwd);
      let found = { probe: 'missing', confirmed: false };
      if (typeof file === 'string') {
        try {
          found = { probe: 'exists', link: fs.lstatSync(file).isSymbolicLink(), confirmed: false };
        } catch (error) {
          found = { probe: MISSING_CODES.includes(error?.code) ? 'missing' : 'unknown', confirmed: isMissingError(error) };
        }
      }
      seen.set(key, found);
    }
    return seen.get(key).probe;
  };
  probe.exists = (target) => {
    const key = keyOf(target);
    probe(target);
    const found = seen.get(key);
    if (found.probe === 'missing') return false;
    if (found.probe === 'exists' && !found.link) return true;
    if (!followed.has(key)) {
      const file = ompFile(target, cwd);
      followed.set(key, typeof file === 'string' && fs.existsSync(file));
    }
    return followed.get(key);
  };
  probe.confirmedMissing = (target) => {
    probe(target);
    return seen.get(keyOf(target)).confirmed;
  };
  return probe;
}

// The local path that omp opens for a target of a read or a search, and its selector, as
// splitPathAndSelPreferringLiteral of omp 19.0.0 decides them (grep.ts parsePathSpecs and isExclusionEntry): a target
// without a selector of omp is its own path; else a target whose literal path exists (or cannot be checked on POSIX)
// keeps its whole text, such as a file named `plan.md:1-20`; else the path before a colon inside a list when that path
// exists; else the path of the selector split. Only a target with a selector of omp checks the file system, through
// `probe` (see cachedProbe), which also holds the working directory that a relative target resolves against.
function ompSplitTarget(target, probe) {
  const strict = splitSelector(target);
  if (strict.sel === undefined) return strict;
  if (probe(target) !== 'missing') return { path: target };
  const unfolded = splitSelector(target, false);
  if (unfolded.path !== strict.path && probe(unfolded.path) === 'exists') return unfolded;
  return strict;
}

// The path of a target of a call of the tool `name` that the read scope checks first: a web URL as it is; an internal
// URI without its read selector; a local path, for a `read` call without its JSON query selector (`?q=`, which omp
// reads after the file; a search path keeps it), and then the path that omp opens (see ompSplitTarget).
function ompTargetPath(target, name, probe) {
  const scheme = uriScheme(target);
  if (WEB_SCHEMES.has(scheme)) return target;
  if (scheme !== undefined) return target.replace(READ_SELECTOR, '');
  return ompSplitTarget(name === READ_TOOL ? target.replace(JSON_QUERY_SELECTOR, '') : target, probe).path;
}

// The backing files of the local text `text` of a call of the tool `name`: each prefix of the text that ends before a
// `:`, and for a `read` call also each prefix that ends before a `?`. omp opens such a file before it reads the
// selector after it: an archive member (`bundle.zip:notes.md`, read-archive.ts of omp 19.1.1), a SQLite table or
// query (`state.sqlite:items`, `state.sqlite?limit=1`, sqlite-reader.ts), a page of a PDF, the imports of a binary, or
// a time of a video (read.ts). The read scope checks each one that exists like the other interpretations of the text
// (see readScope), so it needs no format rules of omp. A URI has none.
function backingFiles(text, name) {
  if (uriScheme(text) !== undefined) return [];
  const ends = name === READ_TOOL ? /[:?]/g : /:/g;
  return distinct([...text.matchAll(ends)].filter(({ index }) => index > 0).map(({ index }) => text.slice(0, index)));
}

// The paths that the local text `text` of a call of the tool `name` can name when it holds a selector-like tail: the
// whole text and the paths of its selector split, folded and unfolded (see splitSelector); for a `read` call also the
// paths of the text without its JSON query selector (`?q=`), because omp opens an existing literal file whose name
// holds it first. omp picks one of them by the files at the time of the call (see ompSplitTarget), and the files can
// have changed since, so the read scope does not rely on that one pick alone: each of these paths that exists when
// transcripts runs must be allowed (see readScope), and a `!` part of a grep path is an exclusion only when none of
// them exists (see isExclusion). A text without such a tail names only itself.
function pathInterpretations(text, name) {
  if (uriScheme(text) !== undefined) return [text];
  const forms = (item) => [item, splitSelector(item).path, splitSelector(item, false).path];
  const query = name === READ_TOOL ? text.replace(JSON_QUERY_SELECTOR, '') : text;
  return distinct([...forms(text), ...(query === text ? [] : forms(query))]);
}

// The interpretations of `text` (see pathInterpretations) that exist now; an inconclusive check counts as existing,
// so the read scope fails closed. A text with one interpretation gives none unless `always`: the check of its target
// covers it. A `;` member of a search path that the whole path kept as one target has no check of its own, so it is
// checked `always`.
function existingInterpretations(text, name, probe, always = false) {
  const paths = pathInterpretations(text, name);
  if (paths.length === 1 && !always) return [];
  return paths.filter((item) => uriScheme(item) === undefined && probe(item) !== 'missing');
}

// The targets of the `path` argument of a call of the tool `name`: for a tool whose path takes a list
// (PATH_LIST_TOOLS), its `;`-separated parts, else the whole path; each trimmed, with its read selector. A list path
// whose path as omp opens it (see ompSplitTarget) exists, such as an existing file or folder as a whole or that path
// with a selector, is one target, because omp keeps such a literal path before it splits a list
// (splitDelimitedPathEntry in packages/coding-agent/src/tools/path-utils.ts of omp 19.0.0): for example a snapshot
// folder under a workspace `bench-gpt;7`. Only a `;` splits such a path, so only a path with a `;` needs this check of
// the file system; the path of every other tool is one target without it. An exclusion part (see isExclusion) reads
// nothing, so it gives no target. A list of exclusions only searches the working directory (see readScope).
function pathTargets(name, value, cwd, probe) {
  const trimmed = value.trim();
  if (!PATH_LIST_TOOLS.has(name)) return [trimmed].filter(Boolean);
  if (trimmed.includes(';') && probe.exists(ompSplitTarget(trimmed, probe).path)) return [trimmed];
  // omp splits the list at each `;` outside `{}` and not after a backslash (see splitPathList), so a brace glob such
  // as `src/{one;two}.mjs` stays one target.
  return (splitPathList(trimmed, URI_DELIMITER) ?? [trimmed]).filter(
    (part) => part && !isExclusion(name, part, cwd, probe),
  );
}

// A path list part of an EXCLUSION_TOOLS call that starts with EXCLUSION_PREFIX is an exclusion glob only when no path
// that it can name exists (see pathInterpretations; omp 19.0.0 isExclusionEntry decides by the path that it opens): so
// `!notes.md:1-2` and `!notes.md:20:40,85:100` of an existing `!notes.md` are search roots, `!notes.md:backup:1-2` of
// an existing `!notes.md:backup` is one too, and `!review.diff:notes` is an exclusion when no file has that name,
// also when `!review.diff` exists (`:notes` is no selector of omp). Without a working directory, a relative part cannot
// be checked, so it stays a target.
function isExclusion(name, part, cwd, probe) {
  if (!EXCLUSION_TOOLS.has(name) || !part.startsWith(EXCLUSION_PREFIX) || typeof ompFile(part, cwd) !== 'string') {
    return false;
  }
  return pathInterpretations(part, name).every((item) => probe(item) === 'missing');
}

// The parts of `text` between the delimiters that `delimiter` matches, outside `{}` and not after a backslash, as
// omp splits a delimited path list: each part trimmed, and empty parts left out. Null when `text` holds no such
// delimiter or holds only empty parts.
function splitPathList(text, delimiter) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\\') index += 1;
    else if (character === '{') depth += 1;
    else if (character === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && delimiter.test(character)) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(text.slice(start));
  const kept = parts.map((part) => part.trim()).filter(Boolean);
  return kept.length ? kept : null;
}

// The file of a local path as omp resolves it: `~` is the home folder, a bare `/` is the working directory, and a
// relative path resolves against the working directory. Null for a relative path without a working directory.
function ompFile(target, cwd) {
  if (target === '~' || target.startsWith('~/')) return path.join(os.homedir(), target.slice(1));
  if (/^\/+$/.test(target)) return cwd;
  if (path.isAbsolute(target)) return target;
  return typeof cwd === 'string' ? path.resolve(cwd, target) : null;
}

// A local path whose file, or for a glob the folder before its first glob segment, is confirmed missing by `probe`
// (see cachedProbe confirmedMissing: ENOENT or ENOTDIR; a dangling link exists, and a lookup that failed for another
// reason, such as ENAMETOOLONG or EACCES, is unverified). A URI, and a relative path without a working directory, is
// no missing path: the check cannot find its file.
function pathMissing(target, cwd, probe) {
  if (uriScheme(target) !== undefined) return false;
  const { base } = globParts(target);
  return typeof ompFile(base, cwd) === 'string' && probe.confirmedMissing(base);
}

// The paths that omp reads for the target `target` of a tool call (trimmed, with its read selectors) when it reads
// the target as a list of paths (see LIST_SPLITS), each with its read selector, or null when omp reads the target as
// one path. A target whose whole path exists, as written or without its read selector, is one path, also when it
// holds a delimiter: for example a file whose name holds a space or a `;`, or a workspace folder with a space.
function delimitedParts(target, cwd, name, probe) {
  if (splitPathList(target, ANY_DELIMITER) === null) return null;
  if (uriScheme(target) !== undefined) {
    const parts = splitPathList(target, URI_DELIMITER);
    return parts !== null && parts.length > 1 && parts.every((part) => uriScheme(part) !== undefined) ? parts : null;
  }
  if (probe.exists(target) || probe.exists(target.replace(OMP_SELECTOR, ''))) return null;
  // omp reads `<file>?q=<filter>` of a `read` call as one file with a JSON query, also when the filter holds a
  // delimiter; a search path has no JSON query.
  if (name === READ_TOOL && probe.exists(target.replace(JSON_QUERY_SELECTOR, ''))) return null;
  const exists = (part) => {
    const scheme = uriScheme(part);
    if (scheme !== undefined) return !WEB_SCHEMES.has(scheme);
    return probe.exists(globParts(part.replace(OMP_SELECTOR, '')).base);
  };
  for (const { delimiter, existing } of LIST_SPLITS) {
    const parts = splitPathList(target, delimiter);
    if (parts === null) continue;
    if (existing === 'none' || (existing === 'some' ? parts.some(exists) : parts.every(exists))) return parts;
  }
  return null;
}

// The paths of a list that omp read for a `read` call, from the details of its tool result, or null when the result
// records no list. omp records each path of the list in `displayReadTargets` (for a path that a unique suffix match
// resolved, the path that it found), also a path that it could not read.
function recordedTargets(details) {
  if (!Array.isArray(details?.displayReadTargets)) return null;
  return details.displayReadTargets
    .filter((part) => typeof part === 'string')
    .map((part) => part.trim())
    .filter(Boolean);
}

// Whether omp wrote a note `Could not read <path>: <reason>` for the path `part` of a list in the details `details` of
// the tool result of a `read` call: such a path read no file.
function unreadNote(details) {
  const notes = Array.isArray(details.notes) ? details.notes.filter((note) => typeof note === 'string') : [];
  return (part) => notes.some((note) => note.startsWith(`${UNREAD_NOTE}${part}: `));
}

// The paths of a list that omp read for a `read` call (see recordedTargets) without the paths that it could not read
// (see unreadNote), or null when the result records no list. Such a path read no file, so it is not in the result.
function recordedParts(details) {
  const targets = recordedTargets(details);
  if (targets === null) return null;
  const unread = unreadNote(details);
  return targets.filter((part) => !unread(part));
}

// The paths of a list that omp could not read for a `read` call (see recordedTargets and unreadNote). omp opens the
// backing file of such a path before it finds that the member is missing (see backingFiles).
function unreadTargets(details) {
  const targets = recordedTargets(details);
  return targets === null ? [] : targets.filter(unreadNote(details));
}

// The tool calls of the assistant messages of a transcript, in order, and the tool result message of each call, by the
// id of the call (its `toolCallId`). readLists and diffCoverage read them. `entries` are the records of the transcript
// (see transcriptEntries).
function toolCallResults(entries) {
  const calls = [];
  const results = new Map();
  for (const entry of entries) {
    const message = entry.type === 'message' ? entry.message : undefined;
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      calls.push(...message.content.filter((item) => item?.type === 'toolCall'));
    } else if (message?.role === 'toolResult' && typeof message.toolCallId === 'string') {
      results.set(message.toolCallId, message);
    }
  }
  return { calls, results };
}

// The list targets of the tool calls `calls` of a transcript: a map from each target (see pathTargets) that omp read
// as a list of paths to these paths as omp wrote them, with their read selectors; readScope checks the path that omp
// opens for each (see ompTargetPath) and its other interpretations (see pathInterpretations). A relative path stays
// relative, and readScope resolves it against the working directory `cwd` of the session, as omp did. For a `read`
// call whose tool result (in `results`, see toolCallResults) records a list, the tool result decides, because it
// shows what omp read (see recordedParts). For every other call, the files decide as they decided for omp (see
// delimitedParts); readLists checks them when it runs, after the session. Without a record, readLists cannot see which
// paths omp could not read, so each path of the split counts. When two calls give paths for the same target, the map
// keeps the paths of both.
function readLists({ calls, results }, cwd, probe) {
  const lists = new Map();
  for (const call of calls) {
    const value = call.arguments?.path;
    if (typeof value !== 'string') continue;
    const recorded = call.name === READ_TOOL ? recordedParts(results.get(call.id)?.details) : null;
    for (const target of pathTargets(call.name, value, cwd, probe)) {
      const parts = recorded ?? delimitedParts(target, cwd, call.name, probe);
      if (parts === null) continue;
      lists.set(target, distinct([...(lists.get(target) ?? []), ...parts]));
    }
  }
  return lists;
}

// The own diff of a reviewer in `folder`, the folder of the inputs of its round, by the name of the reviewer (see
// prepare.mjs ARMS and buildTail): the focus diff of a panel lens, also of a self-review lens; the full diff of a full
// review, also of the self-review of the full diff and of a bundled reviewer (see isBundledReviewer); and the delta diff
// of a delta review. A plan reviewer has none.
function ownDiffFile(reviewer, folder) {
  const lens = reviewer.startsWith(`${SELF_REVIEW}-`) ? reviewer.slice(SELF_REVIEW.length + 1) : reviewer;
  if (PANEL_LENSES.has(lens)) return path.join(folder, `focus-${lens}.diff`);
  if (reviewer === 'full' || reviewer === SELF_REVIEW || isBundledReviewer(reviewer)) {
    return path.join(folder, 'full.diff');
  }
  return reviewer === 'delta' ? path.join(folder, 'delta.diff') : null;
}

// The lines of a text as omp counts them in `totalLines`: the last newline ends the last line and starts no line.
function textLines(text) {
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

// The line numbers from `start` to `end`; none when `end` is before `start`.
const lineSpan = (start, end) => Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);

// The read selector of the read target `target` when the target names the file `file` (an absolute path): '' for a
// target without a selector, else the selector as omp parses it (see OMP_SELECTOR). Null for a target that names
// another file, and for a URI. A relative target resolves against the working directory `cwd`, as omp resolves it.
function selectorOfRead(target, file, cwd) {
  if (uriScheme(target) !== undefined) return null;
  const selector = OMP_SELECTOR.exec(target)?.[0] ?? '';
  const read = ompFile(target.slice(0, target.length - selector.length), cwd);
  return read !== null && path.resolve(read) === file ? selector : null;
}

// The lines that the read selector `selector` names in a file whose last line is `last`, as [start, end] ranges up to
// `last`, by the selector grammar of omp (omp://tools/read.md): no selector and `:raw` alone name every line; `:A-B`
// and `:A..B` name A to B; `:A+C` names C lines from A; `:A`, `:A-`, and `:A..` name A to the last line; `:-N` names
// the last N lines; and a comma list joins its parts, in which a bare `A` is the single line A. A `:raw` before or
// after the lines changes no line, but omp reads a lone bare `A` with `:raw` as the single line A. `:img` and
// `:conflicts` show no line of the file.
function selectorRanges(selector, last) {
  const lower = selector.toLowerCase();
  const raw = lower.startsWith(':raw') || lower.endsWith(':raw');
  const lines = lower.replace(/^:raw(?=:|$)/, '').replace(/:raw$/, '');
  if (lines === '') return [[1, last]];
  if (lines === ':img' || lines === ':conflicts') return [];
  const parts = lines.slice(1).split(/,:?/);
  return parts.map((part) => {
    const [, tail, start, count, from, to, single] = LINE_PART.exec(part.replaceAll('l', ''));
    if (tail !== undefined) return [Math.max(1, last - Number(tail) + 1), last];
    if (start !== undefined) return [Number(start), Math.min(last, Number(start) + Number(count) - 1)];
    if (from !== undefined) return [Number(from), to === undefined ? last : Math.min(last, Number(to))];
    return [Number(single), parts.length > 1 || raw ? Math.min(last, Number(single)) : last];
  });
}

// The lines of a file with the lines `lines` (see textLines) that the details `details` of the tool result of a read
// call with the selector `selector` give as shown whole, as line numbers. A structural summary of the file
// (`details.summary`) shows no line whole. A middle cut of the output (`meta.truncation` with `headRange` and
// `tailRange`) shows the lines of these ranges: its `displayContent.lineNumbers` cover the whole file, also the lines
// that omp left out. Else the line numbers of the rows that omp showed decide when the result has them
// (`displayContent.lineNumbers`, without the rows that show no line, such as an elision row): they hold the context
// lines that omp adds around a range, also outside the shown range of a cut output. Else the shown range decides when
// omp cut the output at its end, else the selector decides (see selectorRanges), up to the `totalLines` of the
// result, or up to the last line of the file when the result has no totalLines (omp gives neither for a raw comma
// list). omp cuts a line of a read that is not raw after `maxColumn` characters (JavaScript string length) and then
// records `meta.limits.columnTruncated`; a line longer than that limit shows cut, so it is not shown whole.
function resultLines(details, selector, lines) {
  if (details?.summary !== undefined && details.summary !== null) return [];
  const isRange = (range) => Number.isInteger(range?.start) && Number.isInteger(range?.end);
  const truncation = details?.meta?.truncation;
  const cut = [truncation?.headRange, truncation?.tailRange].filter(isRange);
  const rows = details?.displayContent?.lineNumbers;
  const shown = truncation?.shownRange;
  const resultTotal = details?.totalLines;
  let numbers;
  if (cut.length) numbers = cut.flatMap(({ start, end }) => lineSpan(start, end));
  else if (Array.isArray(rows)) numbers = rows.filter(Number.isInteger);
  else {
    const ranges = isRange(shown)
      ? [[shown.start, shown.end]]
      : selectorRanges(selector, Number.isInteger(resultTotal) ? resultTotal : lines.length);
    numbers = ranges.flatMap(([start, end]) => lineSpan(start, end));
  }
  const maxColumn = details?.meta?.limits?.columnTruncated?.maxColumn;
  const shownWhole = (line) => !Number.isInteger(maxColumn) || lines[line - 1].length <= maxColumn;
  return distinct(numbers).filter((line) => line >= 1 && line <= lines.length && shownWhole(line));
}

// The lines of the file `file` (an absolute path; `lines` are its lines, see textLines) that the tool results of the
// `read` calls of `calls` showed, as a set of line numbers. A read call counts when its path without the read
// selector names the file (see selectorOfRead), and its tool result gives its lines (see resultLines). A read that omp
// read as a list of paths (as readLists finds them: the paths of the result, see recordedTargets, else the paths of
// the delimiters, see delimitedParts) shows no line of the file, also when a path of the list names it. omp keeps no
// line data for a path of a list, only the text of the result, so its shown lines cannot be identified without a
// match of the text, which fails for repeated lines. None of the 150 reviews of plan #119 read a diff that way; the
// rule undercounts such a read, and the read coverage decides nothing. A call without a tool result, a result with an
// error, a read of another file, and a call of another tool, for example a grep of the file, show no line of it.
// `calls` and `results` come from toolCallResults, `cwd` is the working directory of the session, and `probe` is its
// file probe (see cachedProbe).
function shownLines({ calls, results }, file, lines, cwd, probe) {
  const shown = new Set();
  for (const call of calls) {
    const value = call.arguments?.path;
    if (call.name !== READ_TOOL || typeof value !== 'string') continue;
    const result = results.get(call.id);
    if (result === undefined || result.isError === true) continue;
    const target = value.trim();
    if ((recordedTargets(result.details) ?? delimitedParts(target, cwd, READ_TOOL, probe)) !== null) continue;
    const selector = selectorOfRead(target, file, cwd);
    if (selector !== null) for (const line of resultLines(result.details, selector, lines)) shown.add(line);
  }
  return shown;
}

// The file sections of the diff lines `lines`: each from a `diff --git` line up to the next one or the end, as
// [start, end] pairs of 0-based indexes, with `end` after the last line of the section.
function diffSections(lines) {
  const starts = [];
  lines.forEach((line, index) => {
    if (line.startsWith('diff --git ')) starts.push(index);
  });
  return starts.map((start, index) => [start, starts[index + 1] ?? lines.length]);
}

// The lines that the focus diff with the lines `focusLines` and the full diff with the lines `fullLines` share, as
// [focus diff line, full diff line] pairs of line numbers. Each file section of the focus diff (see diffSections) maps
// line for line to the first section of the full diff with the same `diff --git` line and the same lines; a section
// without such a section in the full diff maps no line. prepare.mjs writes a focus diff as the diff of a part of the
// changed files, so each of its sections is also a section of the full diff.
function sharedSectionLines(focusLines, fullLines) {
  const byHeader = new Map();
  for (const [start, end] of diffSections(fullLines)) {
    const header = fullLines[start];
    if (!byHeader.has(header)) byHeader.set(header, []);
    byHeader.get(header).push([start, end]);
  }
  const pairs = [];
  for (const [start, end] of diffSections(focusLines)) {
    const length = end - start;
    const same = ([fullStart, fullEnd]) =>
      fullEnd - fullStart === length &&
      focusLines.slice(start, end).every((line, k) => line === fullLines[fullStart + k]);
    const match = byHeader.get(focusLines[start])?.find(same);
    if (match) for (let k = 0; k < length; k += 1) pairs.push([start + k + 1, match[0] + k + 1]);
  }
  return pairs;
}

// The read coverage of a reviewer: the share of the lines of its own diff `file` (an absolute path, see ownDiffFile)
// that the tool results of its `read` calls showed (see shownLines), as an exact ratio from 0 to 1, not rounded. A
// focus diff (`focus-<lens>.diff`, the own diff of a panel lens or a self-review lens) holds sections of `full.diff` in
// the same folder, which the lens can read there. So a line of a focus diff also counts when the reads of that full
// diff showed the same line of the same file section (see sharedSectionLines). A line that several reads showed
// counts once. The result is null when the file does not exist or has no line. `tools` comes from toolCallResults,
// `cwd` is the working directory of the session, and `probe` is its file probe (see cachedProbe).
function diffCoverage(tools, file, cwd, probe) {
  const text = presentText(file, probe);
  if (text === null) return null;
  const lines = textLines(text);
  if (lines.length === 0) return null;
  const shown = shownLines(tools, file, lines, cwd, probe);
  if (path.basename(file).startsWith('focus-')) {
    const full = path.join(path.dirname(file), 'full.diff');
    const fullText = presentText(full, probe);
    if (fullText !== null) {
      const fullLines = textLines(fullText);
      const fullShown = shownLines(tools, full, fullLines, cwd, probe);
      for (const [line, fullLine] of sharedSectionLines(lines, fullLines)) if (fullShown.has(fullLine)) shown.add(line);
    }
  }
  return shown.size / lines.length;
}

function diffCoverageAliases(tools, files, cwd, probe) {
  let text = null;
  for (const file of files) {
    text = presentText(file, probe);
    if (text !== null) break;
  }
  if (text === null) return null;
  const lines = textLines(text);
  if (lines.length === 0) return null;
  const shown = new Set();
  for (const file of files) {
    for (const line of shownLines(tools, file, lines, cwd, probe)) shown.add(line);
  }
  if (files.some((file) => path.basename(file).startsWith('focus-'))) {
    const fullFiles = distinct(
      files.flatMap((file) => {
        const full = path.join(path.dirname(file), 'full.diff');
        const canonical = linkedPath(full);
        return canonical !== null ? [full, canonical] : [full];
      }),
    );
    for (const full of fullFiles) {
      const fullText = presentText(full, probe);
      if (fullText === null) continue;
      const fullLines = textLines(fullText);
      const fullShown = shownLines(tools, full, fullLines, cwd, probe);
      for (const [line, fullLine] of sharedSectionLines(lines, fullLines)) {
        if (fullShown.has(fullLine)) shown.add(line);
      }
    }
  }
  return shown.size / lines.length;
}

// The reviewers run in the live checkout, which holds the fixes of the corpus defects, so a reviewer that reads a
// file outside the inputs of its run can see a fix. readScope gives the targets of the tool calls that are outside,
// each once, in call order: a target as the reviewer wrote it without the read selector, and a list target (see below)
// as the reviewer wrote it. `runDir` is `<ws>/<case>/<arm folder>/run-<k>`; `round` is the number of a round folder,
// or undefined for a run without round folders; `cwd` is the working directory of the session (null when unknown);
// `pluginRoots` are the plugin roots that the agent text names; `agentFiles` are the agent files that the agent text
// names as its own (the self-review agent has no plugin root); `heldSkills` are the skills that the measured plugin
// copies hold (transcriptsCommand gives them, see pluginSkills). The function reads no file; it only follows the
// symbolic links of a local target for the benchmark rule below (see linkedPath). A target is allowed when it is:
// - under an input of the run: `snapshot/`, `prompts/`, a `*.diff` file, `plan.md`, `previous-review.md`, or
//   `rejection.md` in the case folder, and in the run folder or in each round folder up to `round`;
// - the copy `plan-contract.md` of the plan contract in the run folder, which the prompt of a run of a variant with a
//   contract overlay names as its plan contract. It is an input of the run, so the case-change rule does not apply to
//   it;
// - under the tree copy of the judge for a round of the run up to `round`;
// - an instruction file of the reviewer: `<root>/agents/<name>-reviewer.md`, a path under the code-reviewer or
//   plan-reviewer skill folder of a plugin root, or a file of `agentFiles`. For the self-review agent (a reviewer with
//   `agentFiles`), also a read of the code-review or code-clarity skill as below, because it loads these two skills as
//   its own instructions. The reviewer cannot work without these files, so they stay allowed also when the case
//   changes them;
// - an optional instruction read, when the case changes no file at its key (see below): a plan contract file
//   `<root>/skills/[<folder>/]plan-manager/references/<file>` of a plugin root (the plan-reviewer checklist
//   tells the reviewer to read it in its own plugin); a path under the folder of the code-review or code-clarity skill
//   in an installed plugin copy, `<any>/plugins/cache/plugins/<plugin dir>/skills/[<folder>/]<skill>/` or
//   `<any>/plugins/node_modules/<package>/skills/<skill>/` (see omp.mjs INSTALLED_SKILL_ROOTS), without a `..`
//   segment (a `skill://` URI of these skills can resolve to this copy); a `skill://` URI of one of these two skills;
//   or a `skill://` URI or an installed plugin copy path of another skill that no measured plugin copy holds and that
//   is no reviewer skill, for example an always-apply skill such as `unslop` (see skillReadAllowed);
// - an `artifact://` or `local://` URI (the spilled output of the reviewer, see omp.mjs SPILL_SCHEMES);
// - an http or https URL that cannot show the benchmark repository (see webPageAllowed);
// - a `url-search/` grep result in `urlCache` beside the transcript (see cachedWebPage): any base36 stem in an isolated
//   headless session when the call has at least one allowed web URL and no refused targets or globs, or a
//   `grepPageNames` match in non-isolated sessions where all targets must be allowed web URLs. This rule runs before
//   every rule above: any other read in that folder, or a cache file inside the live benchmark folder, is outside.
// Every target inside the live benchmark folder, also through a symbolic link (see insideBenchmark), and every
// `skill://` URI of the benchmark skill itself is outside, whatever rule above would allow it: the folder holds the
// answer keys (see BENCHMARK_DIRS and BENCHMARK_SKILL). The rules above read the path as the reviewer wrote it; a
// local target that they allow is still outside when the path that its symbolic links reach does not land inside the
// allowed inputs (see landsInScope), and a glob, or a folder of a search tool, is outside when its walk meets a link
// out of the allowed inputs, into the benchmark folder, or into a folder that holds it, or uses up its walk budget (see
// searchLeavesScope).
// Every other target is outside, also the other skills of the repository that holds a plugin root: the reviewed
// repository has its own copy of them under `snapshot/`. A `skill://` URI or an installed plugin copy of the
// code-reviewer or plan-reviewer skill, or of another skill that a measured plugin copy holds, is outside for every
// reviewer: it resolves to the installed version of the skill, which can be another version than the skill of the
// arm. A grep, glob, find, or ast_grep call without a path searches the working directory, so it gives the outside
// target `<name> without a path`; other calls without a path read no file.
// The path of a grep, glob, or ast_grep call is a `;`-separated list of targets; the path of every other tool is one
// target, also when it holds a `;`. When no file or folder has the path of a target, omp can read it as a list of
// paths. `lists` maps each target that omp read as a list to these paths as omp wrote them, maybe with read selectors
// (transcriptsCommand gives it, see readLists); a list target is allowed when the path that omp opens for each of
// these paths (see ompTargetPath) and each of its other interpretations that exists are allowed. Every other target is
// one path.
// A web search has no path: `queries` lists its queries, each once, in call order. A query that targets the benchmark
// repository (see targetsBenchmark) gives the outside target `web_search: <query>`, and each cited URL of its result
// that webPageAllowed refuses gives `web_search result: <url>`. A reviewer without a web search gets no `queries`.
// A local path of a `read` call also loses its JSON query selector (`?q=`), because omp reads the file before it; an
// existing file whose name holds the query is one of its interpretations (see below). A local search path keeps `?q=`.
// A search call with `resultFiles` (see transcriptFacts) also gives the outside target `<name> result: <file>` for each
// file of its result that is not allowed. The result shows what the search read, so this rule holds also when the
// files decide the split of its path in another way after the call (see delimitedParts).
// A target with a selector-like tail, and the whole path of a list tool before its `;` split, can name more than one
// path (see pathInterpretations). The read scope checks the path that omp opens (see ompTargetPath) and also each of
// these paths that exists when transcripts runs, so the scope fails closed when omp could have opened another one: such
// a path that is not allowed is outside, as written. Each existing backing file of these texts (see backingFiles) must
// be allowed too, also for a member of a grouped read that omp could not read (`unread`, see transcriptFacts), except
// for an exclusion part.
// The reviewer setup is newer than the cases. When a case changes the file of an optional instruction read, that read
// shows a later version of a file under review, which can show the fix. `changedFiles` are the repository paths that
// the case changes (transcriptsCommand reads them). The rule compares keys, the paths from the skill folder name on:
// a file of the plan contract gives `plan-manager/references/<file>`, an installed copy path gives `<skill>/<rest>`,
// `skill://<skill>` gives `<skill>/SKILL.md`, `skill://<skill>/<rest>` gives `<skill>/<rest>`, and changedPathKeys
// gives the keys of a changed path. A read is outside when its key overlaps the key of a changed path (see
// keysOverlap). A glob gives the key of the folder before its first glob segment, so a glob that could match a changed
// file is outside.
// A call with an error result (`error`, see transcriptFacts) showed no file. When `lstat` confirms that each path of
// such a call that is not allowed is missing (see pathMissing; a dangling link exists), the call read nothing: its
// target goes to `missing`, not to `outside`, so it does not make the run invalid. Else each refused path that can
// exist goes to `outside` by its own path, also a member of a group, and the group goes to neither list; a refused
// target whose other interpretation or backing file goes to `outside` leaves `missing` too. A reviewer without such a
// read gets no `missing`.
// A `bundled` reviewer (a bundled arm R1 or V1, see isBundledReviewer) gets the narrower scope of its prompt
// (prepare.mjs buildBundledPrompt): under the case folder, only `snapshot/` and `full.diff` are inputs, and it has no
// instruction file and no skill read, so `plan.md`, the other diffs, `prompts/`, `base-instructions/`, every
// `skill://` URI, and every installed plugin copy are outside. The spill URIs and the web rules stay the same.
export function readScope(
  toolCalls,
  {
    runDir,
    round,
    cwd = null,
    workDir = null,
    pluginRoots = [],
    agentFiles = [],
    skillRoots = [],
    heldSkills = [],
    changedFiles = [],
    lists = new Map(),
    probe = cachedProbe(cwd),
    bundled = false,
    urlCache = null,
    walkBudget = MAX_WALK_ENTRIES,
    refusedCallIndices = null,
  },
) {
  const rules = scopeRules(path.resolve(runDir), round, {
    pluginRoots,
    agentFiles,
    skillRoots,
    heldSkills,
    changedFiles,
    bundled,
    workDir,
    probe,
    urlCache,
    walkBudget,
  });
  const outside = new Set();
  const missing = new Set();
  const queries = new Set();
  for (let callIndex = 0; callIndex < toolCalls.length; callIndex += 1) {
    const {
      name,
      path: value,
      query,
      resultUrls: cited = [],
      resultFiles: shown = [],
      unread = [],
      error = false,
    } = toolCalls[callIndex];
    if (name === WEB_SEARCH_TOOL) {
      if (typeof query === 'string') {
        queries.add(query);
        if (targetsBenchmark(query)) outside.add(`${WEB_SEARCH_TOOL}: ${query}`);
      }
      for (const url of cited) {
        if (!webPageAllowed(url, { cited: true })) outside.add(`${WEB_SEARCH_TOOL} result: ${url}`);
      }
      continue;
    }
    // The file checks of `probe` are shared by the choice of targets, the pick of omp, the other interpretations, and
    // the list inference of the transcript (transcriptsCommand gives readLists the same probe). `check` gives each
    // path its scope verdict once per spelling: the rules read a path as it is written (a `..` after a glob segment, a
    // `..` in an installed skill path), so two spellings of one file can differ.
    const targets = typeof value === 'string' ? pathTargets(name, value, cwd, probe) : [];
    // A file in the page cache of the transcript (see inUrlCache) counts only through the grep proof of cachedPage,
    // before the rules above: a transcript folder can lie under an allowed folder, such as `snapshot/`. The cache names
    // of the call are computed once, at its first result file in the cache.
    const inCache = (item) => urlCache !== null && inUrlCache(item, cwd, urlCache);
    const isolatedUrlCache = urlCache?.isolatedSession === true;
    let callRefused = isolatedUrlCache && refusedCallIndices?.has(callIndex) === true;
    if (!isolatedUrlCache) {
      let pageNames;
      const cachedPage = (file) => {
        if (name !== GREP_TOOL || insideBenchmark(file)) return false;
        if (pageNames === undefined) pageNames = grepPageNames(targets);
        return pageNames !== null && cachedWebPage(file, pageNames, urlCache);
      };
      for (const file of shown) {
        if (!(inCache(file) ? cachedPage(file) : targetAllowed(file, cwd, rules))) outside.add(`${name} result: ${file}`);
      }
      if (!targets.length) {
        if (SEARCH_TOOLS.has(name)) outside.add(`${name} without a path`);
        continue;
      }
    } else if (!targets.length) {
      for (const file of shown) {
        if (!(inCache(file) ? false : targetAllowed(file, cwd, rules))) outside.add(`${name} result: ${file}`);
      }
      if (SEARCH_TOOLS.has(name)) outside.add(`${name} without a path`);
      continue;
    }
    // A failed call read nothing when each refused path is confirmed missing (see pathMissing): its target goes to
    // `missing`. Else each refused path that can exist goes to `outside`, a member of a group by its own path, and the
    // group label goes to neither list. A successful call gives its target, a group by its label, to `outside`. The
    // missing targets of this call are kept apart until its alternatives pass ends, so that pass clears only them.
    const callOutside = [];
    const addOutside = (item) => {
      if (isolatedUrlCache) callOutside.push(item);
      else outside.add(item);
    };
    const callMissing = new Set();
    const refuse = (target, refused) => {
      if (!error) addOutside(target);
      else if (refused.every((part) => pathMissing(part, cwd, probe))) callMissing.add(target);
      else for (const part of refused) if (!pathMissing(part, cwd, probe)) addOutside(part);
    };
    const searches = SEARCH_TOOLS.has(name);
    const verdicts = new Map();
    const check = (item) => {
      if (!verdicts.has(item)) verdicts.set(item, !inCache(item) && targetAllowed(item, cwd, rules, searches));
      return verdicts.get(item);
    };
    // Each text whose interpretations that exist now must be allowed too, with `always` for a text that has no check
    // of its own: the whole path of a list tool and its `;` members outside `{}`, as omp splits them (see
    // splitPathList), the targets, and each list target as a whole and its members. A target and the members of a list
    // target carry the label under which `refuse` reports their target.
    const alternatives = [];
    if (PATH_LIST_TOOLS.has(name)) {
      const members = splitPathList(value, URI_DELIMITER) ?? [];
      if (members.length) alternatives.push([value.trim(), true]);
      for (const member of members) alternatives.push([member, !targets.includes(member)]);
    }
    for (const target of targets) {
      const parts = lists.get(target);
      if (parts !== undefined) {
        alternatives.push([target, true, target]);
        for (const part of parts) alternatives.push([part, false, target]);
        const opened = distinct(parts.map((part) => ompTargetPath(part, name, probe)));
        const refused = opened.filter((part) => !check(part));
        if (refused.length) {
          callRefused = true;
          refuse(target, refused);
        }
        continue;
      }
      const read = ompTargetPath(target, name, probe);
      alternatives.push([target, false, read]);
      if (!check(read)) {
        callRefused = true;
        refuse(read, [read]);
      }
    }
    // Every other path that the call can name and that exists now must be allowed too, so the scope does not depend on
    // which of them omp opened (see pathInterpretations), and so must each existing backing file of these texts and of
    // the members of a grouped read that omp could not read (see backingFiles); an exclusion part reads nothing, so
    // its backing files are not checked. Such a path exists, so it is outside, never missing: a refused target that
    // went to `missing` and that the probe finds, or cannot decide, moves to `outside`, and the label of the target of
    // such a path leaves `missing`.
    const backingOf = (text) =>
      isExclusion(name, text, cwd, probe) ? [] : backingFiles(text, name).filter((item) => probe(item) !== 'missing');
    const others = [
      ...alternatives.flatMap(([text, always, label]) =>
        [...existingInterpretations(text, name, probe, always), ...backingOf(text)].map((item) => [item, label]),
      ),
      ...unread.flatMap((text) => backingOf(text).map((item) => [item, targets[0]])),
    ];
    for (const [item, label] of others) {
      if (check(item)) continue;
      callRefused = true;
      addOutside(item);
      callMissing.delete(item);
      if (label !== undefined) callMissing.delete(label);
    }
    if (isolatedUrlCache) {
      let pageNames;
      const cachedPage = (file) => {
        if (name !== GREP_TOOL || insideBenchmark(file) || callRefused) return false;
        if (pageNames === undefined) {
          const webTargets = targets.filter((target) => WEB_SCHEMES.has(uriScheme(target)));
          pageNames = allowedGrepPages(webTargets);
        }
        return pageNames !== null && cachedWebPage(file, null, urlCache);
      };
      for (const file of shown) {
        if (!(inCache(file) ? cachedPage(file) : targetAllowed(file, cwd, rules))) {
          outside.add(`${name} result: ${file}`);
        }
      }
      for (const item of callOutside) outside.add(item);
    }
    for (const target of callMissing) missing.add(target);
  }
  const scope = { outside: [...outside] };
  if (missing.size) scope.missing = [...missing];
  if (queries.size) scope.queries = [...queries];
  return scope;
}

export function evaluateHeadlessReadScope(entries, { runDir, workDir, caseDir, family, sessionFile }) {
  const { toolCalls } = transcriptFacts(entries);
  const session = transcriptSession(entries);
  const cwd = session.cwd ?? workDir;
  const tools = toolCallResults(entries);
  const probe = cachedProbe(cwd);
  const changedFiles = caseChangedFiles(caseDir, family, undefined, runDir, probe);
  const lists = readLists(tools, cwd, probe);
  const urlCache = headlessUrlCacheForSession(sessionFile);
  const realWork = linkedPath(path.resolve(workDir));
  const patternOutside = [];
  const refusedCallIndices = new Set();
  for (let callIndex = 0; callIndex < tools.calls.length; callIndex += 1) {
    const call = tools.calls[callIndex];
    const patternKeys = call.name === GREP_TOOL || call.name === 'ast_grep' ? ['glob'] : ['pattern', 'glob'];
    for (const key of patternKeys) {
      const value = call.arguments?.[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      const trimmed = value.trim();
      const unprefixed = trimmed.replace(/^[!@]+/, '');
      if (
        unprefixed.includes('..') ||
        unprefixed === '~' ||
        unprefixed.startsWith('~/') ||
        (path.isAbsolute(unprefixed) && (realWork === null || !isUnder(realWork, path.resolve(unprefixed))))
      ) {
        patternOutside.push(`${call.name} ${key}: ${trimmed}`);
        refusedCallIndices.add(callIndex);
      }
    }
  }
  const scope = readScope(toolCalls ?? [], {
    runDir,
    workDir,
    cwd,
    changedFiles,
    lists,
    probe,
    urlCache,
    refusedCallIndices,
  });
  return { ...scope, outside: [...new Set([...scope.outside, ...patternOutside])] };
}

export function evaluateHeadlessDiffCoverage(entries, { reviewer, caseDir, workDir } = {}) {
  if (typeof reviewer !== 'string' || !reviewer) return null;
  const session = transcriptSession(entries);
  const cwd = session.cwd ?? workDir ?? caseDir ?? null;
  const tools = toolCallResults(entries);
  const probe = cachedProbe(cwd);
  const candidateDirs = distinct(
    [
      workDir,
      workDir ? linkedPath(path.resolve(workDir)) : null,
      caseDir,
      caseDir ? linkedPath(path.resolve(caseDir)) : null,
    ]
      .filter((dir) => typeof dir === 'string' && dir.length > 0)
      .map((dir) => path.resolve(dir)),
  );
  const groups = new Map();
  for (const dir of candidateDirs) {
    const ownDiff = ownDiffFile(reviewer, dir);
    if (ownDiff === null) continue;
    const canonical = linkedPath(ownDiff) ?? ownDiff;
    if (!groups.has(canonical)) groups.set(canonical, []);
    const list = groups.get(canonical);
    if (!list.includes(ownDiff)) list.push(ownDiff);
    if (!list.includes(canonical)) list.push(canonical);
  }
  let best = null;
  for (const files of groups.values()) {
    const coverage = diffCoverageAliases(tools, files, cwd, probe);
    if (coverage !== null && (best === null || coverage > best)) {
      best = coverage;
      if (best === 1) break;
    }
  }
  return best;
}

// The `.jsonl` files under the session folder `dir`, at any depth. Each link is classified by its target before any
// name rule, and the command stops before any meta.json changes, whatever the name of the link (also `url-search` or
// `<name>.jsonl`), on a link to a folder, because a transcript or a page cache under it lies outside the session folder
// that the operator gave, so no read of its page cache can be proven, and on a link whose target cannot be resolved (a
// dangling link, or a target that cannot be read), because the inventory cannot rule out that it was such a folder.
// A link to a file named `.jsonl` is listed, and the pick of a dispatch refuses it by name (see linkedTranscriptPath);
// a link to another file holds no transcript.
function transcriptFiles(dir) {
  if (!fs.existsSync(dir)) fail(`omp session directory not found: ${refusalField(dir)}`);
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const transcriptName = entry.name.endsWith('.jsonl');
    if (entry.isSymbolicLink()) {
      const target = linkTarget(file);
      if (target !== 'file') {
        const reached = target === 'folder' ? 'reaches a folder' : 'reaches no target that can be read';
        fail(
          `transcripts: refused the session entry ${refusalField(file)}: it is a symbolic link that ${reached}, so no read of the page cache of a transcript under it can be proven; give --omp-sessions the real session folder, remove the link, and dispatch the run again`,
        );
      }
      if (transcriptName) files.push(file);
    } else if (entry.isDirectory()) files.push(...transcriptFiles(file));
    else if (transcriptName) files.push(file);
  }
  return files;
}

// What the link `file` reaches: a `folder`, a `file` that is no folder, or `unknown` when the lookup fails (a dangling
// link, or a target that cannot be read).
function linkTarget(file) {
  try {
    return fs.statSync(file).isDirectory() ? 'folder' : 'file';
  } catch {
    return 'unknown';
  }
}

// The paths that a diff changes, from its header lines. prepare.mjs writes each diff with --no-renames, so the two
// sides of a `diff --git` line name one path, and the line splits in its middle also when the path holds ` b/`. A
// `+++ b/` line counts only in the header of a file, before its first `@@` line, because a line of a hunk can start
// with `++`.
function diffFiles(text) {
  const files = [];
  let header = false;
  for (const line of text.split('\n')) {
    if (line.startsWith(DIFF_GIT)) {
      header = true;
      const sides = line.slice(DIFF_GIT.length);
      const half = (sides.length - 1) / 2;
      const [a, b] = [sides.slice(0, half), sides.slice(half + 1)];
      if (a.startsWith('a/') && b === `b/${a.slice(2)}`) files.push(a.slice(2));
    } else if (line.startsWith('@@')) {
      header = false;
    } else if (header && line.startsWith(DIFF_NEW)) {
      files.push(line.slice(DIFF_NEW.length));
    }
  }
  return distinct(files);
}

// The paths in the Files cells of the Steps table of a plan export, as the plan helper reads the table. A cell holds
// comma-separated paths, each maybe in backticks. The function also splits a cell on white space, so two paths without
// a comma between them give two paths. The helper finds no Files cell in a Steps row that does not have 8 cells, so the
// function stops on such a row.
function planStepFiles(file, probe) {
  const text = readText(file, CHANGED_FILES_HINT, probe);
  let plan;
  try {
    plan = parsePlan(text);
  } catch (error) {
    fail(`${file}: ${escapeDisplay(error.message)}`);
  }
  if (plan.malformedSteps.length) {
    fail(
      `${file}: a row of the Steps table does not have 8 cells, so its Files cell is not known${CHANGED_FILES_HINT}`,
    );
  }
  return distinct(
    plan.steps.flatMap((step) =>
      step.files
        .split(/[\s,]+/)
        .map((part) => part.replace(/^`+|`+$/g, ''))
        .filter(Boolean),
    ),
  );
}

// The repository paths that the case of a reviewer changes, for the case-change rule of readScope: for a plan or
// plan-delta case, the Files cells of the Steps table of the plan export; for a run with round folders, the paths of
// the full.diff of the round (round 1 reviews the full.diff of the case folder); for a single-review code run, the
// paths of each diff file of the case folder. `dir` is the run folder or the round folder of the reviewer, and `probe`
// is the file probe of the transcript (see cachedProbe).
function caseChangedFiles(caseDir, family, round, dir, probe) {
  if (family === 'plan') return planStepFiles(path.join(caseDir, 'plan.md'), probe);
  const diffs =
    round === undefined
      ? distinct(['full', ...baseNames(caseDir, '.diff', probe)]).map((name) => path.join(caseDir, `${name}.diff`))
      : [path.join(round === 1 ? caseDir : dir, 'full.diff')];
  return distinct(diffs.flatMap((file) => diffFiles(readText(file, CHANGED_FILES_HINT, probe))));
}

// The fields of a finding that the judge reads in pairs.json. A finding id names a place in a block, not a text, so a
// reviewer that is dispatched again can give an id another text.
const JUDGED_FIELDS = ['severity', 'category', 'locator', 'text'];
// The files of the judge answers, by finding: the answers of the first judge and of the second judge.
const JUDGMENT_FILES = ['judgments.json', 'judgments-second.json'];
// The fields of a judgment file whose entries answer one finding each.
const ANSWER_FIELDS = ['matches', 'adjudications', 'reargued'];

// The answers of a judge hold for the text that the judge read. A finding of `previous` that `current` does not have,
// or whose judged fields changed, is stale: the function removes each `matches`, `adjudications`, and `reargued`
// entry of its blind id from each judgment file of `ws` that exists. It returns the stable ids of the stale findings
// that had an answer, in `previous` order.
function removeStaleAnswers(ws, previous, current) {
  const judgedText = (finding) => JSON.stringify(JUDGED_FIELDS.map((field) => finding[field] ?? null));
  const now = new Map(current.map((finding) => [finding.id, judgedText(finding)]));
  // The stable id of each stale finding, by its blind id, which the judgment files use.
  const stale = new Map();
  for (const finding of previous) {
    if (now.get(finding.id) !== judgedText(finding)) stale.set(finding.blind, finding.id);
  }
  if (stale.size === 0) return [];
  const removed = new Set();
  for (const name of JUDGMENT_FILES) {
    const file = path.join(ws, name);
    if (!fs.existsSync(file)) continue;
    const judgments = readJson(file);
    let changed = false;
    for (const field of ANSWER_FIELDS) {
      if (!Array.isArray(judgments[field])) continue;
      const staleEntries = judgments[field].filter((entry) => stale.has(entry.finding));
      if (staleEntries.length === 0) continue;
      for (const entry of staleEntries) removed.add(stale.get(entry.finding));
      judgments[field] = judgments[field].filter((entry) => !stale.has(entry.finding));
      changed = true;
    }
    if (changed) writeJson(file, judgments);
  }
  return [...stale.values()].filter((id) => removed.has(id));
}

// Writes findings.json and returns its content with `removed`: before it writes, it compares each finding with the
// previous findings.json and removes the judge answers of each stale finding (see removeStaleAnswers). `removed` lists
// the stable ids of these findings.
export function findingsCommand(ws) {
  const file = path.join(ws, 'findings.json');
  const previous = fs.existsSync(file) ? readJson(file) : {};
  const doc = collectFindings(ws);
  const removed = removeStaleAnswers(ws, previous.findings ?? [], doc.findings);
  writeJson(file, doc);
  return { ...doc, removed };
}

export function pairsCommand(ws, casesDir, { keys } = {}) {
  const findingsDoc = readJson(path.join(ws, 'findings.json'), '; run score.mjs findings first');
  const cases = {};
  for (const caseId of new Set(findingsDoc.blocks.map((block) => block.case))) {
    const { split, control } = readJson(path.join(ws, caseId, 'case.json'));
    const { kind, known, protected: decisions } = readKnown(casesDir, caseId, split, keys);
    if (control === true && known.length) fail(`control case ${caseId} must have no known defects`);
    cases[caseId] = { kind, known, protected: decisions, split };
  }
  const doc = buildPairs(findingsDoc, cases);
  writeJson(path.join(ws, 'pairs.json'), doc);
  return doc;
}

// A key that changed after `pairs` would score the runs against an old list of known defects or protected decisions.
// With --keys, every held-out key comes from the keys folder, so a held-out case without a key file there stops the
// command too: pairs.json would hold the key of another folder. A dev case with inline known defects has no key file.
function requireCurrentKeys(pairsDoc, keys) {
  const ids = (items) =>
    items
      .map((item) => item.id)
      .sort(compare)
      .join(', ') || 'none';
  for (const entry of pairsDoc.cases) {
    const key = readKeyFile(keys, entry.case);
    if (key === undefined) {
      if (entry.split === 'heldout') {
        fail(
          `${keyFile(keys, entry.case)} is missing: --keys reads the key of every held-out case from the keys folder; copy the key there and run score.mjs pairs again`,
        );
      }
      continue;
    }
    if (ids(key.known) !== ids(entry.known)) {
      fail(
        `pairs.json is out of date for ${entry.case}: its key has ${ids(key.known)}, but pairs.json has ${ids(entry.known)}; run score.mjs pairs again`,
      );
    }
    // A pairs.json of an earlier version has no protected decisions.
    const paired = entry.protected ?? [];
    if (ids(key.protected) !== ids(paired)) {
      fail(
        `pairs.json is out of date for ${entry.case}: its key has the protected decisions ${ids(key.protected)}, but pairs.json has ${ids(paired)}; run score.mjs pairs again`,
      );
    }
  }
}

// A verdict line: `<finding id>: <verdict> - <evidence>`, with optional list marker and matched backticks.
export const MANAGER_VERDICT =
  /^\s*(?:[-*+]\s+)?(?:`([^\s`:]+#\d+)`|([^\s`:]+#\d+))\s*:\s*(?:`(reproduced|rejected|keep|downgrade|reject)`|(reproduced|rejected|keep|downgrade|reject))(?=\s|$|[.,:;!?)](?:\s|$))/i;

// The verdicts of a verdict file: each finding id mapped to its lowercase verdict; a later line wins.
export function managerVerdicts(text) {
  const verdicts = {};
  for (const line of text.split(/\r\n|\r|\n|\u2028|\u2029/)) {
    const match = MANAGER_VERDICT.exec(line);
    if (match) verdicts[match[1] ?? match[2]] = (match[3] ?? match[4]).toLowerCase();
  }
  return verdicts;
}

// The meta.json of each run, and of each round folder of a run with round folders, by the keys that scoreRuns reads.
// A folder with a manager verdict file (MANAGER_DIR/MANAGER_VERDICTS) also gets `managerVerdicts` (see
// managerVerdicts), in memory only.
function readMetas(ws, blocks) {
  const metas = {};
  const read = (key) => {
    if (key in metas) return;
    const dir = path.join(ws, ...key.split('/'));
    const file = path.join(dir, 'meta.json');
    const verdictFile = path.join(dir, MANAGER_DIR, MANAGER_VERDICTS);
    if (fs.existsSync(file)) metas[key] = readJson(file);
    if (fs.existsSync(verdictFile)) {
      metas[key] = { ...metas[key], managerVerdicts: managerVerdicts(fs.readFileSync(verdictFile, 'utf8')) };
    }
  };
  for (const block of blocks) {
    read(`${block.case}/${block.arm}/${block.run}`);
    if (block.round !== undefined) read(`${block.case}/${block.arm}/${runPath(block.run, block.round)}`);
  }
  return metas;
}

// `prepare.mjs sequential-plan` declares the whole grid of a sequential decision in `<ws>/run-plan.json` once, before
// any case: the reference arm and the candidate arms, each at its configuration, and one key per case, declared arm,
// and run number of every look, with the configuration of the arm and the look of the run.
export const RUN_PLAN = 'run-plan.json';
const RUN_PLAN_TEXTS = ['case', 'arm', 'folder', 'config'];
const ENTRY_TEXTS = ['arm', 'config', 'folder'];

// The declaration of `<ws>/run-plan.json`: `reference` and `candidates` (`{ arm, config, folder }`, with the arm
// folder `<arm>-<config>`), and `keys`, each `{ case, split, arm, folder, config, run, look }` with the split of the
// case (null for a case without one). Null without the file; the command stops on a field that is missing. Only this
// file gives the columns of the sequential looks and the runs that a look needs (see lookGaps).
export function readRunPlan(ws) {
  const file = path.join(ws, RUN_PLAN);
  if (!fs.existsSync(file)) return null;
  const plan = readJson(file);
  const entry = (value) => ENTRY_TEXTS.every((field) => typeof value?.[field] === 'string' && value[field] !== '');
  if (!entry(plan?.reference) || !Array.isArray(plan.candidates) || !plan.candidates.every(entry)) {
    fail(`${file} has no reference and candidates of arm, config, and folder; run prepare.mjs sequential-plan`);
  }
  if (!Array.isArray(plan.keys)) fail(`${file} has no list of keys`);
  for (const key of plan.keys) {
    const texts = RUN_PLAN_TEXTS.every((field) => typeof key?.[field] === 'string' && key[field] !== '');
    const numbers = [key?.run, key?.look].every((value) => Number.isInteger(value) && value >= 1);
    const split = key?.split === null || typeof key?.split === 'string';
    if (!(texts && numbers && split)) {
      fail(`${file} has a key without case, split, arm, folder, config, run, and look: ${JSON.stringify(key)}`);
    }
  }
  return { reference: plan.reference, candidates: plan.candidates, keys: plan.keys };
}

// The scores of the workspace `ws`, as `report` and `power` read them. It stops when a key under `keys` changed after
// `pairs`, when a candidate pair or a protected pair has no answer, or when a finding has neither a `match` answer nor
// an adjudication. `<ws>/judgments-second.json`, when it exists, gives the agreement. `secondJudge` gives the items of
// the second-judge sample and the items of them that judgments-second.json answers (see secondJudgeCoverage). The
// sample is derived again from the current judgments.json, with the seed that `<ws>/second-sample.json` records (else
// DEFAULT_SAMPLE_SEED), so an answer to an item that is no longer in the sample does not count, and a match that the
// first judge added after the sample needs an answer too. `caseKinds` maps each case of pairs.json to its kind, and
// `runPlan` is the declaration of `<ws>/run-plan.json`, null without the file (see readRunPlan).
function workspaceScores(ws, keys) {
  const findings = readJson(path.join(ws, 'findings.json'), '; run score.mjs findings first');
  const pairs = readJson(path.join(ws, 'pairs.json'), '; run score.mjs pairs first');
  const judgments = loadJudgments(ws);
  if (keys) requireCurrentKeys(pairs, keys);
  // The control flag and the seeded flag stay out of pairs.json, which the judge reads; the case.json of the workspace
  // gives them. A code case uses `patch`; a plan case uses an explicit `seeded` flag.
  for (const entry of pairs.cases) {
    const caseFile = path.join(ws, entry.case, 'case.json');
    if (!fs.existsSync(caseFile)) continue;
    const caseData = readJson(caseFile);
    if (caseData.control === true) entry.control = true;
    if (CASE_KINDS.has(caseData.kind) && caseFamily(caseData.kind) === 'code') entry.seeded = Boolean(caseData.patch);
    if (CASE_KINDS.has(caseData.kind) && caseFamily(caseData.kind) === 'plan' && typeof caseData.seeded === 'boolean')
      entry.seeded = caseData.seeded;
  }
  const scores = scoreRuns({ findings, pairs, judgments, metas: readMetas(ws, findings.blocks) });
  requireJudgedFindings(findings.findings, judgments);
  const secondFile = path.join(ws, 'judgments-second.json');
  const second = fs.existsSync(secondFile) ? readJson(secondFile) : null;
  if (second) scores.agreement = judgeAgreement(judgments, second);
  const sampleFile = path.join(ws, 'second-sample.json');
  const seed = (fs.existsSync(sampleFile) ? readJson(sampleFile).seed : undefined) ?? DEFAULT_SAMPLE_SEED;
  scores.secondJudge = secondJudgeCoverage(secondJudgeSample(judgments, { seed }), second);
  scores.caseKinds = new Map(pairs.cases.map((entry) => [entry.case, entry.kind]));
  scores.runPlan = readRunPlan(ws);
  return scores;
}

// The omp versions that a meta.json of a run or round folder of the workspace `ws` records for an agent: the
// `ompVersion` of each reviewer, fixer, and manager entry (see transcriptsCommand). It reads the folders of the
// workspace, not findings.json, so a run that findings.json does not list yet, as after `case --extend`, counts too.
// A loop run has a meta.json of its own beside its round folders, which the scan reads once per run.
function workspaceOmpVersions(ws) {
  const files = new Set();
  for (const { dir, round } of workspaceRounds(ws)) {
    files.add(path.join(dir, 'meta.json'));
    if (round !== undefined) files.add(path.join(path.dirname(dir), 'meta.json'));
  }
  const versions = new Set();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const meta = readJson(file);
    const entries = [meta?.reviewers, meta?.fixer?.agents, meta?.manager?.agents].flatMap((agents) =>
      Object.values(agents ?? {}),
    );
    for (const entry of entries) if (typeof entry?.ompVersion === 'string') versions.add(entry.ompVersion);
  }
  return versions;
}

// Writes report.md from the scores of the workspace (see workspaceScores), and stops before it writes on a bad
// option; when the transcript facts of an agent of a configured run name no omp version; when the transcripts of the
// runs that it compares name more than one omp version (see scoreRun `ompVersions`), because another omp release can
// dispatch, read, or count in another way; and when an agent of any run, a bundled run that its omp version made
// invalid included, used another omp than the `verified` pin of SoT/toolchain.json (see scoreRun `knownOmpVersions`,
// and workspaceOmpVersions for each run of the workspace): the scorer and its fixtures were made for that release.
// Each version in a message is a refusalField. `configs` or `arms` sets the
// columns of the comparison tables, `reference` names the column that the intervals and tests compare with, `margin`
// adds the margin checks, `sequential` the sequential looks, and `lead` with `leadRef` the self-review lead (see
// renderReport).
export function reportCommand(ws, { keys, configs, arms, reference, margin, sequential, lead, leadRef, out } = {}) {
  if (margin !== undefined && !(margin < 50)) fail(`report --margin needs a margin below 50, not ${margin}`);
  if (reference !== undefined) {
    if (!reference) fail('report --reference needs the name of a column: an arm folder of --arms or a configuration');
    if (arms && !arms.includes(reference)) fail(`report --reference names ${reference}, which is not in --arms`);
    if (configs && !configs.includes(reference))
      fail(`report --reference names ${reference}, which is not in --configs`);
  }
  const scores = workspaceScores(ws, keys);
  const unversioned = scores.runs.flatMap((run) =>
    run.unversioned.map((label) => `${run.case}/${run.arm}/${run.run}/${label}`),
  );
  if (unversioned.length) {
    fail(
      `report: the transcript facts of ${listSome(unversioned, LISTED_READS)} name no omp version; run score.mjs transcripts again with this score.mjs, which records the version of each transcript`,
    );
  }
  const { verified } = ompPins();
  const versions = distinct(scores.runs.flatMap((run) => run.ompVersions)).sort(compare);
  if (versions.length > 1) {
    const runsOf = (version) =>
      scores.runs.filter((run) => run.ompVersions.includes(version)).map((run) => `${run.case}/${run.arm}/${run.run}`);
    const listed = versions.map(
      (version) => `omp ${refusalField(version)} (${listSome(runsOf(version), LISTED_READS)})`,
    );
    fail(
      `report: the runs of ${refusalField(ws)} used more than one omp version: ${listed.join('; ')}, but ${verifiedPinAdvice(verified)}`,
    );
  }
  const unverified = distinct([...scores.runs.flatMap((run) => run.knownOmpVersions), ...workspaceOmpVersions(ws)])
    .filter((version) => version !== verified)
    .sort(compare);
  if (unverified.length) {
    fail(
      `report: the runs of ${refusalField(ws)} used omp ${unverified.map(refusalField).join(', ')}, but ${verifiedPinAdvice(verified)}`,
    );
  }
  const text = renderReport(scores, { configs, arms, reference, margin, sequential, lead, leadRef });
  const target = out ? path.resolve(out) : path.join(ws, 'report.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return scores;
}

// The margins of a power table when `power` gets no --margins, in escaped defects per 50 known.
const DEFAULT_MARGINS = [2, 4];

// The A/A pair of a workspace: the two arm folders of `arms`, or else the one control arm folder `A<folder>` of the
// valid runs whose folder `<folder>` has valid runs too. The control comes first.
function aaPair(runs, arms) {
  if (arms) {
    if (arms.length !== 2 || arms[0] === arms[1]) fail('power --arms needs two different arm folders');
    return arms;
  }
  const folders = distinct(runs.map(armColumn));
  const pairs = folders
    .filter((folder) => isControlArm(folder) && folders.includes(folder.slice(CONTROL_PREFIX.length)))
    .map((control) => [control, control.slice(CONTROL_PREFIX.length)]);
  if (pairs.length !== 1) {
    fail(
      `power needs one A/A pair of a control arm ${CONTROL_PREFIX}<folder> and its folder, or --arms <folder>,<folder>; the workspace has ${pairs.length}`,
    );
  }
  return pairs[0];
}

// The reviewer of each case family, and the splits of a corpus.
const FAMILY_REVIEWERS = { code: 'code-reviewer', plan: 'plan-reviewer' };
const SPLITS = ['dev', 'heldout'];

// The cases of the corpus `casesDir` with known defects, by reviewer and split, from the case files of its `dev` and
// `heldout` folders: the known defects of a development case file, or of the key file of a held-out case file. The key
// file is `<keys>/<id>.key.json` with `keys`, as for readKnown, else the one next to the case file. `missingKeys`
// counts the held-out cases without a key file, and `knownCounts[family][split]` lists the known defects of each case
// with known defects, and `plans[family][split]` lists the distinct plan issues of these cases. The result holds counts
// and plan numbers only, so a held-out reader learns no case content.
export function corpusCounts(casesDir, { keys } = {}) {
  const perFamilySplit = (make) =>
    Object.fromEntries(
      Object.keys(FAMILY_REVIEWERS).map((family) => [
        family,
        Object.fromEntries(SPLITS.map((split) => [split, make()])),
      ]),
    );
  const knownCounts = perFamilySplit(() => []);
  const plans = perFamilySplit(() => new Set());
  let missingKeys = 0;
  for (const split of SPLITS) {
    const dir = path.join(casesDir, split);
    const caseIds = baseNames(dir, '.json').filter((name) => !name.endsWith('.key'));
    for (const caseId of caseIds.sort(compare)) {
      const data = readJson(path.join(dir, `${caseId}.json`));
      if (data?.id !== caseId || !CASE_KINDS.has(data.kind)) continue;
      const known =
        data.known === undefined ? readKeyFile(keys ?? dir, caseId)?.known : requireKnownList(caseId, data.known);
      if (known === undefined) {
        missingKeys += 1;
        continue;
      }
      if (known.length > 0) {
        knownCounts[caseFamily(data.kind)][split].push(known.length);
        if (Number.isInteger(data.issue)) plans[caseFamily(data.kind)][split].add(data.issue);
      }
    }
  }
  const rows = Object.entries(FAMILY_REVIEWERS).map(([family, reviewer]) => ({
    reviewer,
    dev: knownCounts[family].dev.length,
    heldout: knownCounts[family].heldout.length,
  }));
  const planLists = Object.fromEntries(
    Object.entries(plans).map(([family, splits]) => [
      family,
      Object.fromEntries(Object.entries(splits).map(([split, set]) => [split, [...set].sort((a, b) => a - b)])),
    ]),
  );
  return { rows, missingKeys, knownCounts, plans: planLists };
}

// The corpus table of `score.mjs corpus`: the cases with known defects and their distinct plans, per reviewer and
// split (see corpusCounts). It needs no workspace, so it counts a corpus before any pilot runs.
export function corpusCommand(casesDir, { keys } = {}) {
  const corpus = corpusCounts(casesDir, { keys });
  const lines = [
    row(['Reviewer', 'Split', 'Cases with known defects', 'Distinct plans']),
    '|---|---|---:|---:|',
    ...Object.entries(FAMILY_REVIEWERS).flatMap(([family, reviewer]) =>
      SPLITS.map((split) =>
        row([reviewer, splitName(split), corpus.knownCounts[family][split].length, corpus.plans[family][split].length]),
      ),
    ),
    '',
    `The cases of the corpus ${refusalField(casesDir)}, by count only.${corpus.missingKeys ? ` Held-out cases without a key file: ${corpus.missingKeys}.` : ''}`,
  ];
  return { ...corpus, lines };
}

// The corpus of this skill, which `power` counts when it gets no --cases.
const SKILL_CASES = path.join(BENCHMARK_DIR, 'cases');
const runsHeading = (perCase) => `Cases at ${perCase} run${perCase === 1 ? '' : 's'}`;
const splitName = (split) => (split === 'heldout' ? 'held-out' : split);

// The reviewer of the deciding corpus of `power`: `reviewer`, else the reviewer of the family of the shared cases of
// the A/A pair, which must all have one family.
function deciderReviewer(reviewer, shared, caseKinds) {
  const reviewers = Object.values(FAMILY_REVIEWERS);
  if (reviewer !== undefined) {
    if (!reviewers.includes(reviewer)) fail(`power --reviewer takes ${reviewers.join(' or ')}, not ${reviewer}`);
    return reviewer;
  }
  const found = distinct(shared.map((item) => FAMILY_REVIEWERS[caseFamily(caseKinds.get(item.case))]));
  if (found.length !== 1) fail(`power needs --reviewer: the A/A pair holds cases of ${found.join(' and ')}`);
  return found[0];
}

// The power plan of an A/A workspace: the escaped defects of the valid runs of the two arm folders of the pair (see
// aaPair) on the cases that both ran (see aaNoise), the neutral-data limit of each margin of `margins` (see
// neutralDataLimit), the cases with known defects of the corpus `casesDir` per reviewer (see corpusCounts, with the
// key folder `keys`), and the simulated sample sizes of each margin (see simulatedSampleSizes). The simulation takes
// the detection rate of each known defect of the shared cases (the share of the runs of both arms that found it) and
// the known defects of the deciding corpus only: the cases of `split` (default held-out) of `reviewer` (default the
// reviewer of the pilot cases). `lines` are the lines of the printed plan.
export function powerCommand(
  ws,
  {
    keys,
    arms,
    margins = DEFAULT_MARGINS,
    cases: casesDir = SKILL_CASES,
    reviewer,
    split = 'heldout',
    simulations = POWER_SIMULATIONS,
  } = {},
) {
  if (!SPLITS.includes(split)) fail(`power --split takes ${SPLITS.join(' or ')}, not ${split}`);
  const scores = workspaceScores(ws, keys);
  const valid = scores.runs.filter((run) => run.invalid.length === 0);
  const [first, second] = aaPair(valid, arms);
  const runsOf = columnRuns(valid, armColumn);
  const shared = pairedCases(runsOf(first), runsOf(second), escapedValue, (known) => known);
  const cases = shared.map((item) => ({ values: item.values, references: item.references, known: item.weight }));
  if (cases.length < 2) fail(`power needs at least 2 cases that ${first} and ${second} both ran, not ${cases.length}`);
  const noise = aaNoise(cases);
  const decider = deciderReviewer(reviewer, shared, scores.caseKinds);
  // Each known defect of a shared case found in `count` of the runs of both arms has the rate count / runs; a defect
  // that no run found has the rate 0.
  const rates = shared.flatMap((item) => {
    const caseRuns = [...runsOf(first), ...runsOf(second)].filter((run) => run.case === item.case);
    const counts = new Map();
    for (const id of caseRuns.flatMap((run) => run.found)) counts.set(id, (counts.get(id) ?? 0) + 1);
    const found = [...counts.values()].map((count) => count / caseRuns.length);
    return [...found, ...Array.from({ length: item.weight - found.length }, () => 0)];
  });
  if (rates.length === 0) fail(`power needs known defects in the cases that ${first} and ${second} both ran`);
  const corpus = corpusCounts(casesDir, { keys });
  const family = Object.keys(FAMILY_REVIEWERS).find((name) => FAMILY_REVIEWERS[name] === decider);
  const knownCounts = corpus.knownCounts[family][split];
  const population = `the ${splitName(split)} ${decider} cases of the corpus`;
  if (knownCounts.length === 0) {
    fail(
      `power finds no ${splitName(split)} ${decider} case with known defects in ${refusalField(casesDir)}; give --keys for keys outside the repository, or another --split or --reviewer`,
    );
  }
  const sizes = simulatedSampleSizes({ rates, knownCounts, margins, simulations });
  const lines = [
    `A/A comparison: ${first} against ${second}, ${noise.cases} cases, ${oneDecimal(noise.runs)} runs per arm and case, ${noise.known} known defects`,
    `Cases with a difference: ${noise.differing} of ${noise.cases}`,
    `Escaped per 50 known difference (W): ${ratio(noise.estimate)}, standard error ${ratio(noise.se)}`,
    `Escaped per 50 known difference, each case weighs 1 (N): ${ratio(noise.normalized)} over ${noise.withKnown} cases with known defects`,
    '',
    row(['Margin per 50 known', 'Neutral-data limit']),
    '|---:|---:|',
    ...margins.map((margin) => row([margin, limitText(neutralDataLimit(margin))])),
    '',
    `Below the neutral-data limit of a margin, no valid not-worse rule can pass a candidate that differs in no case: such a pass needs (1 - margin / 50)^n at or below ${DECISION_ALPHA} for n cases with known defects. A candidate that is better in enough cases can pass with fewer.`,
    '',
    row(['Reviewer', 'Dev cases with known defects', 'Held-out cases with known defects']),
    '|---|---:|---:|',
    ...corpus.rows.map((entry) => row([entry.reviewer, entry.dev, entry.heldout])),
    '',
    `The cases of the corpus ${refusalField(casesDir)}, by count only.${corpus.missingKeys ? ` Held-out cases without a key file: ${corpus.missingKeys}.` : ''}`,
    '',
    `Deciding corpus of the simulation: ${population}, ${knownCounts.length} with known defects.`,
    '',
    row(['Margin per 50 known', ...PLAN_RUNS.map(runsHeading)]),
    `|${['---:', ...PLAN_RUNS.map(() => '---:')].join('|')}|`,
    ...sizes.map((entry) => row([entry.margin, ...entry.cases.map((count) => count ?? `> ${MAX_SIMULATED_CASES}`)])),
    '',
    `A cell gives the smallest number of cases with known defects at which at least ${PLAN_POWER * 100}% of ${simulations} seeded neutral paths pass the not-worse betting test at that margin. A simulated case draws its known defects from a case of the deciding corpus, and each of its defects draws its detection rate from the ${rates.length} known defects of the A/A comparison, the same for both arms. The sample of n cases is the first n cases of each path, so a path that passes at n also passes at more cases.`,
  ];
  return { ...noise, first, second, rates, corpus, reviewer: decider, split, knownCounts, sizes, lines };
}

// Writes `<ws>/second-sample.json`, the answers of judgments.json that the second judge answers again (see
// secondJudgeSample): `seed`, `pairs` (finding and known defect), `protectedPairs` (finding and protected decision),
// and `findings` (finding ids to rate), without the answers of the first judge. `report` derives the sample again
// from the current judgments.json with this seed (see workspaceScores).
export function sampleCommand(ws, { seed = DEFAULT_SAMPLE_SEED } = {}) {
  const sample = secondJudgeSample(loadJudgments(ws), { seed });
  writeJson(path.join(ws, 'second-sample.json'), sample);
  return sample;
}

// The prompts that the operator still dispatches, each with its task name. A fixer prompt stays in the list only until
// the fixer writes `fixer-1.patch` (an empty patch file counts), and a manager prompt only until the manager writes its
// verdict file, so that the operator does not dispatch it again; a second dispatch writes a newer transcript of the
// same name, which `transcripts` then takes. `transcripts` uses every dispatch, so it still finds the transcript of a
// fixer whose patch exists and of a manager whose verdict file exists.
export function namesCommand(ws) {
  const done = ({ fixer, manager, dir }) =>
    (fixer && fs.existsSync(path.join(dir, FIXER_DIR, `${FIXER_NAME}.patch`))) ||
    (manager && fs.existsSync(path.join(dir, MANAGER_DIR, MANAGER_VERDICTS)));
  return promptedDispatches(ws)
    .filter((dispatch) => !done(dispatch))
    .map(({ prompt, name }) => ({ prompt: path.relative(ws, prompt), name }));
}

// The transcript checks of `report` that need no review verdict, for each run or round folder of the workspace `ws`,
// after `transcripts`: reviewerReasons for each reviewer of a prompt of the folder and for each reviewer that its
// meta.json expects (`expectedReviewers`, which `prepare.mjs probe` writes with the configuration, before the prompts),
// against the configuration (`config`), and managerReasons for the manager against the manager setting
// (`managerConfig`), from the meta.json of the folder or of round 1 of its run. So an expected reviewer without a prompt
// or a transcript gets its reasons too, as when the probe stopped after it wrote meta.json. A folder without a
// configuration gets the reason `no configuration`, and an `expectedReviewers` that is no list of names the reason
// `expectedReviewers is not a list of reviewer names`. A folder with no reviewer to check, neither a recorded one nor a
// prompt, as a probe that a script without `expectedReviewers` wrote and that stopped before its prompt, gets the
// reason NO_REVIEWER: no reviewer proves its configuration. The probe uses it, so the probe accepts a configuration
// with the rules of `report`. Each entry is `{ folder, reasons }`, `folder` relative to `ws`.
const NO_REVIEWER =
  'no reviewer: the folder has no reviewer prompt and its meta.json records no expectedReviewers; prepare the probe again in a new --out folder';
export function settingsCommand(ws) {
  const metaIn = (dir) => {
    const file = path.join(dir, 'meta.json');
    return fs.existsSync(file) ? readJson(file) : {};
  };
  return readWorkspace(ws).map(({ dir, round, prompts }) => {
    const meta = metaIn(dir);
    const first = round === undefined ? meta : metaIn(path.join(path.dirname(dir), 'round-1'));
    const config = meta.config ?? first.config ?? null;
    const managerConfig = meta.managerConfig ?? first.managerConfig ?? null;
    const expected = meta.expectedReviewers ?? first.expectedReviewers ?? [];
    const reasons = config === null ? ['no configuration'] : [];
    const named = Array.isArray(expected) && expected.every((name) => typeof name === 'string');
    if (!named) reasons.push('expectedReviewers is not a list of reviewer names');
    const reviewers = distinct([...prompts, ...(named ? expected : [])]).sort(byReviewer);
    if (named && reviewers.length === 0) reasons.push(NO_REVIEWER);
    for (const reviewer of reviewers) {
      reasons.push(...reviewerReasons(config, reviewer, meta.reviewers?.[reviewer]));
    }
    if (managerConfig !== null) {
      reasons.push(...managerReasons(managerConfig, MANAGER_NAME, meta.manager?.agents?.[MANAGER_NAME]));
    }
    return { folder: path.relative(ws, dir), reasons };
  });
}

// The fields of a reviewer entry that only the current transcript of the reviewer gives.
const TRANSCRIPT_ONLY_FIELDS = ['readScope', 'diffCoverage', 'ompVersion', 'revived', 'replyError', 'costUsd'];

// Fills the meta.json of each run or round folder from the transcripts of its dispatches and keeps every other field.
// The transcript of a dispatch is the latest repeat of its name (see pickTranscript) among the transcripts whose task
// names a path under the case folder of the dispatch in `ws`. Each prompt of prepare.mjs names such a path, and two
// workspaces that one session dispatches can use the same dispatch names.
// A reviewer entry under `reviewers` gets the time and tokens of the assistant messages of the configured model
// (`config.model`; every model without a configuration) and the transcript facts. When the reviewer called tools, it
// also gets `readScope` (see readScope) for the working directory and the plugin roots that its transcript shows, for
// the targets that omp read as lists of paths (see readLists), and for the files that its case changes (see
// caseChangedFiles); the command stops when an input that names these files is missing. A reviewer with an own diff
// (see ownDiffFile) also gets `diffCoverage`, the share of the lines of that diff that its read results showed (see
// diffCoverage). Its own diff is in the case folder for a run without round folders and for round 1 of a loop, and in
// the round folder for a later round, as prepare.mjs writes them. A reviewer whose own diff does not exist or has no
// line gets no `diffCoverage`. The fixer entry of a round, under `fixer.agents`, gets the time and tokens of every
// assistant message and the transcript facts, which `report` checks against the fixer setting of the loop (see
// invalidReasons). A round has one fixer, so `fixer.seconds` and `fixer.tokens` are its time and tokens, and
// `fixer.replies` maps each finding id that the fixer reply names to `repaired` or `not present` (see fixerReplies; no
// field when the reply names no finding). The manager entry of a round, under `manager.agents`, gets the same facts,
// and `manager.seconds` and `manager.tokens` are its time and tokens; `report` checks them against the manager setting
// of the run (see managerStage). Each entry also gets `ompVersion` and, for a transcript with more than one task,
// `revived` (see transcriptFacts). meta.json keeps no tool calls. Decoding is bounded: to pick a transcript, the task
// lookup (transcriptTask) decodes only the records of each candidate up to its first user message; then the command
// decodes each transcript that it picks one time in full (see transcriptEntries), and every reader takes these
// records. Before it looks for any transcript, it checks the header of every saved prompt: a prompt without its first
// line `agent: <name>` is damaged, so the command stops before it writes, names each such prompt, and asks to restore
// its header. Before it writes, it also checks every dispatch name, the shape of every transcript that it picks (see
// checkTranscriptShape), and the agent of each of these transcripts: omp records the agent that it ran in the
// `session_init` entry (see sessionAgent), and the command stops when that agent is not the agent of the prompt, or
// when the transcript names no agent: a transcript of another agent, for example of another plan-reviewer variant
// under the task name of this one, shows the review of another arm, so the message asks for a new dispatch. A run of a
// bundled arm (`prepare.mjs case` R1 or V1) records the omp version of the vendored agents in its meta.json
// (`bundledOmp`); before it reads a transcript, the command stops when a run records another omp release than the
// vendored agents of this score.mjs (see checkBundledRuns). Its reviewer gets the narrower read scope of the bundled
// prompt (see readScope `bundled`). It replies
// in structured mode, so the command writes its block: the reply that structuredReply folds from the transcript, as
// JSON. When that reply has a problem, the reviewer entry gets the reason as `replyError`, and the block is
// `{ unreadable: <reason>, reply: <the folded reply> }`: it keeps the reply for a diagnosis, and `findings` reads it as
// unreadable, so it gives no finding to the judge (see parseStructuredBlock). When the transcript names another omp
// version than `bundledOmp`, the agent ran under an omp whose reply rules the vendored agents do not match: the command
// writes no block, removes an earlier block of the reviewer, and records that reason as `replyError`. Each
// `replyError` makes the run invalid (see invalidReasons). Then the command writes what it finds, and fails with the
// names of the dispatches that have no transcript.
export function transcriptsCommand(ws, sessionsDir) {
  const files = transcriptFiles(sessionsDir);
  const wsDir = path.resolve(ws);
  const byDir = new Map();
  for (const dispatch of promptedDispatches(ws)) {
    if (!byDir.has(dispatch.dir)) byDir.set(dispatch.dir, []);
    byDir.get(dispatch.dir).push(dispatch);
  }
  // The agent that each saved prompt names. A damaged prompt stops the command before any transcript lookup.
  const promptAgents = new Map();
  for (const dispatch of [...byDir.values()].flat()) {
    promptAgents.set(dispatch, PROMPT_AGENT.exec(readText(dispatch.prompt))?.[1] ?? null);
  }
  const headless = [...promptAgents].filter(([, agent]) => agent === null).map(([dispatch]) => dispatch.prompt);
  if (headless.length) {
    fail(
      `transcripts: ${headless.length} prompts have no agent header: ${listSome(headless, LISTED_READS)}; restore the first line \`agent: <name>\` of each prompt, then run transcripts again`,
    );
  }
  checkBundledRuns(
    'transcripts',
    [...byDir].map(([dir, dispatches]) => ({
      label: path.relative(wsDir, dir),
      dir,
      reviewers: dispatches.filter(({ fixer, manager }) => !fixer && !manager).map(({ reviewer }) => reviewer),
    })),
  );
  // The update of each folder from the transcripts of its dispatches. Every transcript passes the link check (see
  // linkedTranscriptPath), the shape check, and the agent check before a meta.json changes. Each name and path of a
  // transcript, and each value that a transcript gives, enters a stop as a refusalField.
  const updates = [];
  const missing = [];
  const otherAgents = [];
  for (const [dir, dispatches] of byDir) {
    const metaFile = path.join(dir, 'meta.json');
    const meta = fs.existsSync(metaFile) ? readJson(metaFile) : {};
    const results = [];
    // The case changes the same files for each reviewer of the folder, so the command reads them once, when needed.
    let changedFiles;
    for (const dispatch of dispatches) {
      const { caseId, family, arm, run, round, reviewer, name, fixer, manager } = dispatch;
      const caseFolder = path.join(wsDir, caseId);
      // Each candidate of the dispatch name passes the link check (see linkedTranscriptPath) before its task is read,
      // so a link, also a dangling one, gets the named refusal instead of an open error.
      const belongs = (candidate) => {
        const linked = linkedTranscriptPath(candidate);
        if (linked !== null) {
          fail(
            `transcripts: refused ${refusalField(candidate)}: ${linked}, so no read of its page cache can be proven; give --omp-sessions the real session folder, remove the link, and dispatch the run again`,
          );
        }
        return namesPathUnder(transcriptTask(candidate), caseFolder);
      };
      const file = pickTranscript(files, name, belongs);
      if (!file) {
        missing.push(name);
        continue;
      }
      const shownFile = refusalField(file);
      const entries = transcriptEntries(fs.readFileSync(file, 'utf8'), shownFile);
      checkTranscriptShape(entries, shownFile);
      const expected = promptAgents.get(dispatch);
      const ran = sessionAgent(entries);
      // A transcript without an agent, or with another agent than the prompt names, proves no arm: dispatch it again.
      if (ran !== expected) {
        const shown = ran === null ? 'none' : refusalField(ran);
        otherAgents.push(`${refusalField(name)} (${shownFile}): agent ${shown}, not ${refusalField(expected)}`);
      }
      const { toolCalls, ...facts } = transcriptFacts(entries);
      if (fixer || manager) {
        const agent = { ...parseTranscript(entries, shownFile), ...facts };
        results.push({ name, reviewer, fixer, manager, agent, replies: fixer ? fixerReplies(entries) : undefined });
        continue;
      }
      const entry = parseTranscript(entries, shownFile, meta.config?.model);
      Object.assign(entry, facts);
      const session = transcriptSession(entries);
      const tools = toolCallResults(entries);
      // One probe for the changed-files read, the skill inventory, the list inference, the read scope, and the diff
      // coverage of this transcript (see cachedProbe).
      const probe = cachedProbe(session.cwd);
      if (toolCalls) {
        const caseDir = path.join(ws, caseId);
        changedFiles ??= caseChangedFiles(caseDir, family, round, dir, probe);
        const runDir = path.join(caseDir, arm, run);
        const lists = readLists(tools, session.cwd, probe);
        const heldSkills = pluginSkills([...session.pluginRoots, ...session.skillRoots], probe);
        const bundled = isBundledReviewer(reviewer);
        const urlCache = urlSearchCache(file);
        const options = { runDir, round, changedFiles, ...session, heldSkills, lists, probe, bundled, urlCache };
        entry.readScope = readScope(toolCalls, options);
      }
      const ownDiff = ownDiffFile(reviewer, round === undefined || round === 1 ? caseFolder : path.resolve(dir));
      const coverage = ownDiff === null ? null : diffCoverage(tools, ownDiff, session.cwd, probe);
      if (coverage !== null) entry.diffCoverage = coverage;
      let block;
      if (meta.bundledOmp !== undefined && isBundledReviewer(reviewer)) {
        if (entry.ompVersion === meta.bundledOmp) {
          const reply = structuredReply(entries, reviewer);
          const written = reply.problem ? { unreadable: reply.problem, reply: reply.data } : reply.data;
          block = `${JSON.stringify(written, null, 2)}\n`;
          if (reply.problem) entry.replyError = reply.problem;
        } else {
          block = null;
          const shown = entry.ompVersion === undefined ? 'no omp version' : `omp ${refusalField(entry.ompVersion)}`;
          entry.replyError = `the transcript shows ${shown}, not omp ${meta.bundledOmp} of the vendored agents`;
        }
      }
      results.push({ name, reviewer, entry, block, blockFile: path.join(dir, 'blocks', `${reviewer}.md`) });
    }
    if (results.length) updates.push({ metaFile, meta, results });
  }
  if (otherAgents.length) {
    fail(
      `transcripts: ${otherAgents.length} transcripts show another agent than their prompt names: ${listSome(otherAgents, LISTED_READS)}; dispatch them again with the agent of the prompt`,
    );
  }
  const updated = [];
  for (const { metaFile, meta, results } of updates) {
    for (const { name, reviewer, fixer, manager, agent, replies, entry, block, blockFile } of results) {
      if (fixer) {
        meta.fixer = { ...meta.fixer, seconds: agent.seconds, tokens: agent.tokens, agents: { [reviewer]: agent } };
        if (Object.keys(replies).length) meta.fixer.replies = replies;
        else delete meta.fixer.replies;
      } else if (manager) {
        meta.manager = { ...meta.manager, seconds: agent.seconds, tokens: agent.tokens, agents: { [reviewer]: agent } };
      } else {
        meta.reviewers ??= {};
        // The read scope, the read coverage, the omp version, and the revived mark come from this transcript only: a
        // transcript without tool calls read no file.
        const kept = { ...meta.reviewers[reviewer] };
        for (const field of TRANSCRIPT_ONLY_FIELDS) delete kept[field];
        meta.reviewers[reviewer] = { ...kept, ...entry };
        if (typeof block === 'string') {
          fs.mkdirSync(path.dirname(blockFile), { recursive: true });
          fs.writeFileSync(blockFile, block);
        } else if (block === null) {
          fs.rmSync(blockFile, { force: true });
        }
      }
      updated.push(name);
    }
    writeJson(metaFile, meta);
  }
  if (missing.length) {
    fail(`no transcript under ${refusalField(sessionsDir)} whose task names its case folder in ${refusalField(wsDir)} for: ${missing.join(', ')}`);
  }
  return updated;
}

// A comma-separated list of names; undefined without a value.
const nameList = (value) =>
  value
    ?.split(',')
    .map((name) => name.trim())
    .filter(Boolean);

// A number option: a finite number, at least `least`.
function numberOption(value, option, least) {
  const number = Number(value);
  if (value.trim() === '' || !Number.isFinite(number) || number < least) {
    fail(`${option} needs a number of at least ${least}, not ${fieldOf(value)}`);
  }
  return number;
}

// The options of a command: `required` and `optional` options take a value, and `switches` take none.
function parseOptions(args, { required = [], optional = [], switches = [] }) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (switches.includes(flag)) {
      options[flag] = true;
      continue;
    }
    const value = args[index + 1];
    const known = required.includes(flag) || optional.includes(flag);
    if (!known || value === undefined || value.startsWith('--')) fail(USAGE);
    options[flag] = value;
    index += 1;
  }
  for (const flag of required) if (!options[flag]) fail(USAGE);
  return options;
}

// The commands of score.mjs. `run` gives the printed lines: an array whose items the display sink (writeDisplay) prints
// as separate lines, a line of `names` as an array of tab-separated cells.
const COMMANDS = {
  findings: {
    run: (ws) => {
      const { blocks, findings, removed } = findingsCommand(ws);
      const missing = blocks.filter((block) => block.verdict === 'missing').length;
      const unreadable = blocks.filter((block) => block.verdict === 'unreadable').length;
      const lines = [
        `findings.json: ${findings.length} findings in ${blocks.length} blocks (${missing} missing, ${unreadable} unreadable)`,
      ];
      if (removed.length) {
        lines.push(
          `removed the judge answers of ${removed.length} findings whose text changed or that are gone: ${removed.join(', ')}`,
        );
      }
      return lines;
    },
  },
  pairs: {
    required: ['--cases'],
    optional: ['--keys'],
    run: (ws, options) => {
      const { cases } = pairsCommand(ws, options['--cases'], { keys: options['--keys'] });
      const count = cases.reduce(
        (result, entry) => result + entry.runs.reduce((runTotal, run) => runTotal + run.pairs.length, 0),
        0,
      );
      return [`pairs.json: ${count} candidate pairs in ${cases.length} cases`];
    },
  },
  report: {
    optional: ['--keys', '--configs', '--arms', '--reference', '--margin', '--lead', '--lead-ref', '--out'],
    switches: ['--sequential'],
    run: (ws, options) => {
      const margin = options['--margin'];
      const scores = reportCommand(ws, {
        keys: options['--keys'],
        configs: nameList(options['--configs']),
        arms: nameList(options['--arms']),
        reference: options['--reference'],
        margin: margin === undefined ? undefined : numberOption(margin, '--margin', 0),
        sequential: options['--sequential'] === true,
        lead: nameList(options['--lead']),
        leadRef: options['--lead-ref'],
        out: options['--out'],
      });
      const label = options['--out'] ? path.resolve(options['--out']) : 'report.md';
      return [`${label}: ${scores.runs.length} runs`];
    },
  },
  power: {
    optional: ['--keys', '--arms', '--margins', '--cases', '--reviewer', '--split'],
    run: (ws, options) => {
      const margins = nameList(options['--margins'])?.map((value) => numberOption(value, '--margins', 0));
      if (margins?.includes(0)) fail('--margins needs margins above 0');
      if (margins?.some((margin) => margin >= 50)) fail('--margins needs margins below 50');
      const cases = options['--cases'] === undefined ? undefined : path.resolve(options['--cases']);
      return powerCommand(ws, {
        keys: options['--keys'],
        arms: nameList(options['--arms']),
        margins,
        cases,
        reviewer: options['--reviewer'],
        split: options['--split'],
      }).lines;
    },
  },
  sample: {
    optional: ['--seed'],
    run: (ws, options) => {
      const seed = options['--seed'] === undefined ? undefined : numberOption(options['--seed'], '--seed', 0);
      if (seed !== undefined && !Number.isInteger(seed)) fail(`--seed needs a whole number, not ${fieldOf(options['--seed'])}`);
      const { pairs, protectedPairs, findings } = sampleCommand(ws, { seed });
      return [
        `second-sample.json: ${pairs.length} pairs, ${protectedPairs.length} protected pairs, ${findings.length} findings`,
      ];
    },
  },
  transcripts: {
    required: ['--omp-sessions'],
    run: (ws, options) => [`meta.json: ${transcriptsCommand(ws, options['--omp-sessions']).length} reviewers updated`],
  },
  // One line per folder, `ok` or its reasons, as inert text (escapeDisplay); any reason stops with status 1.
  settings: {
    run: (ws) => {
      const results = settingsCommand(ws);
      const lines = results.map(({ folder, reasons }) =>
        escapeDisplay(`${folder}: ${reasons.length ? reasons.join('; ') : 'ok'}`),
      );
      const failing = results.filter(({ reasons }) => reasons.length).length;
      if (failing) {
        fail([`settings: ${failing} of ${results.length} folders have a reason that makes a run invalid in report:`, ...lines]);
      }
      return lines;
    },
  },
  names: {
    run: (ws) => namesCommand(ws).map(({ prompt, name }) => [prompt, name]),
  },
  corpus: {
    workspace: false,
    required: ['--cases'],
    optional: ['--keys'],
    run: (options) => corpusCommand(path.resolve(options['--cases']), { keys: options['--keys'] }).lines,
  },
};

export function main([command, ...args]) {
  if (!Object.hasOwn(COMMANDS, command)) fail(USAGE);
  const { run, workspace = true, ...flags } = COMMANDS[command];
  if (!workspace) return run(plainPaths(parseOptions(args, flags)));
  const [ws, ...rest] = args;
  if (!ws) fail(USAGE);
  requirePlainPath('the workspace', ws);
  return run(path.resolve(ws), plainPaths(parseOptions(rest, flags)));
}

// The options of score.mjs whose value is a path. plainPaths checks each with requirePlainPath, and gives `options`.
const PATH_OPTIONS = ['--omp-sessions', '--cases', '--keys', '--out'];
const plainPaths = (options) => {
  for (const option of PATH_OPTIONS) {
    if (typeof options[option] === 'string') requirePlainPath(option, options[option]);
  }
  return options;
};

// Stops on a path argument that holds a control or bidi character (see hasDisplayControl), as the operator wrote it,
// which path.resolve can change with `..`, or as score.mjs uses it, which can add a working folder with such a
// character: a line break of it would split a stop message, so every path that a stop names below an accepted path
// argument is free of these characters, but for the names that score.mjs reads from the folders, such as a transcript
// file, which the stops show as fields.
function requirePlainPath(label, file) {
  for (const shown of [file, path.resolve(file)]) {
    if (hasDisplayControl(shown)) {
      fail(`${label} ${refusalField(shown)} holds a control or bidi character; move it to a path without one`);
    }
  }
}

function invokedDirectly() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    writeDisplay(process.stdout, main(process.argv.slice(2)));
  } catch (error) {
    writeDisplay(process.stderr, error.lines ?? error.message);
    process.exitCode = 1;
  }
}
