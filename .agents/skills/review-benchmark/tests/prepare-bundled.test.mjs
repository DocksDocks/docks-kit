import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { isNewer } from '../../../../cli/src/toolchain/toolchain.ts';
import { BUN_RUNTIME } from '../../../../cli/test/lib/cliEntry.ts';
import { ompPins, PROJECT_CONFIG } from '../scripts/omp.mjs';
import * as prepare from '../scripts/prepare.mjs';
import { BUNDLED_DIR, BUNDLED_OMP_VERSION, bundledSchema } from '../scripts/score.mjs';
import {
  agentsOnBun,
  cachedTemplateRepo,
  CONFIGS,
  copyScripts,
  fakeOmp,
  filePatch,
  frontmatter,
  gitIn,
  MODEL,
  neutralScratch,
  onBun,
  projectConfig,
  promptFileParts,
  put,
  readJson,
  readText,
  REPO_ROOT,
  SKILL_DIR,
  tierOverrides,
  VERIFIED_OMP,
} from './helpers.mjs';

// Plan #229 step 3: the bundled arms.
//
// - prepareAgents({ bundled: true, model, efforts, tiers?, project }): renders `review-bench-bundled-reviewer-<config>`
//   and `review-bench-bundled-security-<config>` from the vendored folder of BUNDLED_OMP_VERSION (score.mjs) with
//   `structured: true`, without `bash`, `lsp`, and `spawns`, and with the pinned model and effort. It needs a
//   `--project` of its own and refuses to replace the setup of another `agents` run there. It stops when
//   `omp --version` is not BUNDLED_OMP_VERSION, and it takes no option of the other `agents` runs.
// - `prepare.mjs case` with the arms R1 (`reviewer`, the full diff) and V1 (`security-reviewer`, the changed files as
//   scope, from the Git listing of the full diff) on a case of a `cases/bundled/` folder. It checks the seed rule on
//   the changes that Git applies, and V1 needs a security seed. Each run records the vendored omp version as
//   `bundledOmp` in its meta.json.

// Each vendored folder and version text comes from the vendored release of score.mjs (BUNDLED_DIR and
// BUNDLED_OMP_VERSION), so a refresh of the vendored agents after a raise of the omp pin changes no test.

// The installed omp releases that `agents --bundled` refuses: the next patch release of the major, minor, and patch
// numbers of the vendored release, and the omp floor when the preflight order (isNewer) puts it below the vendored
// release (a release below the floor stops at the floor check of the omp preflight first).
const [MAJOR, MINOR, PATCH] = BUNDLED_OMP_VERSION.split('.').map((part) => Number.parseInt(part, 10));
const NEWER_OMP = `${MAJOR}.${MINOR}.${PATCH + 1}`;
// A release below the vendored release: the previous patch, minor, or major release.
function olderRelease() {
  if (PATCH > 0) return `${MAJOR}.${MINOR}.${PATCH - 1}`;
  if (MINOR > 0) return `${MAJOR}.${MINOR - 1}.0`;
  return `${MAJOR - 1}.0.0`;
}
const OLDER_OMP = olderRelease();
const OMP_FLOOR = ompPins(REPO_ROOT).floor;
const AGENT_FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

// The vendored file `name` and the rendered agent `file`: the frontmatter record of each as omp 19.4.1 reads it
// (omp.mjs ompFrontmatter, on Bun), and the body.
function agentParts(text) {
  const [whole, metadata] = AGENT_FRONTMATTER.exec(text);
  return { record: onBun('omp.mjs', 'ompFrontmatter', [metadata]).result, body: text.slice(whole.length) };
}

// Runs `prepare.mjs agents` of this checkout on Bun with the command-line arguments `args` and a fake omp (see
// fakeOmp) first on PATH: the child process. Each call names a --project of its own, so it writes nothing in the
// checkout.
const agentsCli = (args, omp = fakeOmp()) =>
  spawnSync(BUN_RUNTIME, [path.join(SKILL_DIR, 'scripts', 'prepare.mjs'), 'agents', ...args], {
    encoding: 'utf8',
    env: omp.env,
  });
// The output lines of a call that succeeds, and the message of a call that `agents` refuses.
function agentsLines(args, omp) {
  const child = agentsCli(args, omp);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.split('\n');
}
// A refused call can print warnings first, for example of an omp newer than the verified pin.
function agentsRefusal(args, omp) {
  const child = agentsCli(args, omp);
  assert.equal(child.status, 1, child.stderr);
  const prefix = 'prepare.mjs: ';
  const refusal = child.stderr.split('\n').find((line) => line.startsWith(prefix));
  assert.ok(refusal, child.stderr);
  return refusal.slice(prefix.length);
}

test('agents --bundled renders both bundled agents per configuration in structured mode without bash, lsp, and spawns', () => {
  const root = neutralScratch();
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const lines = agentsLines(['--bundled', '--model', MODEL, '--efforts', 'low,high', '--project', project]);
  const agentDir = path.join(project, '.omp', 'agents');
  assert.deepEqual(fs.readdirSync(agentDir).sort(), [
    'review-bench-bundled-reviewer-high.md',
    'review-bench-bundled-reviewer-low.md',
    'review-bench-bundled-security-high.md',
    'review-bench-bundled-security-low.md',
    'review-bench-configs.json',
  ]);
  // Without --tiers, each configuration has the tier null, so no tier override goes to the project config.
  assert.deepEqual(readJson(path.join(agentDir, 'review-bench-configs.json')), {
    configs: [
      { name: 'low', model: MODEL, effort: 'low', tier: null },
      { name: 'high', model: MODEL, effort: 'high', tier: null },
    ],
    bundled: { ompVersion: BUNDLED_OMP_VERSION },
    ompVersion: VERIFIED_OMP,
  });
  assert.equal(projectConfig(project), null);
  assert.ok(lines.includes(`wrote 4 bundled agent files of omp ${BUNDLED_OMP_VERSION} to ${agentDir} for low, high`));
  const tools = { reviewer: 'read, find, grep, glob, web_search, ast_grep', security: 'read, find, grep, glob, ast_grep' };
  const files = { reviewer: 'reviewer.md', security: 'security-reviewer.md' };
  for (const effort of ['low', 'high']) {
    for (const role of ['reviewer', 'security']) {
      const name = `review-bench-bundled-${role}-${effort}`;
      const file = path.join(agentDir, `${name}.md`);
      const fields = frontmatter(file);
      assert.equal(fields.name, name);
      assert.equal(fields.model, MODEL);
      assert.equal(fields['thinking-level'], effort);
      assert.equal(fields.structured, 'true');
      assert.equal(fields.tools, tools[role]);
      assert.equal(fields.spawns, undefined);
      // Every other entry of the vendored file keeps its value: the description and the output schema. The body
      // stays byte for byte.
      const rendered = agentParts(readText(file));
      const vendored = agentParts(readText(path.join(BUNDLED_DIR, files[role])));
      assert.equal(rendered.body, vendored.body);
      const changed = new Set(['name', 'model', 'thinkingLevel', 'structured', 'tools', 'spawns']);
      const others = ({ record }) => Object.entries(record).filter(([key]) => !changed.has(key));
      assert.deepEqual(others(rendered), others(vendored));
    }
  }
  // With --tiers, each agent gets the tier override of its configuration. The run replaces the earlier bundled setup.
  agentsLines(['--bundled', '--model', MODEL, '--efforts', 'high', '--tiers', 'priority', '--project', project]);
  assert.deepEqual(tierOverrides(project), {
    'review-bench-bundled-reviewer-high-fast': 'priority',
    'review-bench-bundled-security-high-fast': 'priority',
  });
});

test('agents --bundled refuses another omp version and the options of the other agents runs', () => {
  const root = neutralScratch();
  const project = path.join(root, 'project');
  const configsFile = path.join(project, '.omp', 'agents', 'review-bench-configs.json');
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low], bundled: { ompVersion: BUNDLED_OMP_VERSION } });
  const before = readText(configsFile);
  const args = ['--bundled', '--model', MODEL, '--efforts', 'high', '--project', project];
  assert.equal(
    agentsRefusal(args, fakeOmp({ version: NEWER_OMP })),
    `omp ${NEWER_OMP} is installed, but ${BUNDLED_DIR} holds the bundled agents of omp ${BUNDLED_OMP_VERSION}; run agents --bundled with omp ${BUNDLED_OMP_VERSION}, or vendor the agents of omp ${NEWER_OMP} as SOURCE.md in that folder tells`,
  );
  if (isNewer(BUNDLED_OMP_VERSION, OMP_FLOOR)) {
    assert.ok(agentsRefusal(args, fakeOmp({ version: OMP_FLOOR })).startsWith(`omp ${OMP_FLOOR} is installed, but `));
  }
  // The refused runs change no file.
  assert.equal(readText(configsFile), before);
  assert.deepEqual(fs.readdirSync(path.dirname(configsFile)), ['review-bench-configs.json']);
  for (const [option, value] of [
    ['baseline-ref', 'HEAD'],
    ['out', path.join(root, 'ws')],
    ['baseline-dir', path.join(root, 'baseline')],
  ]) {
    assert.equal(
      agentsRefusal([...args, `--${option}`, value]),
      `agents --bundled takes only --model, --efforts, --tiers, and --project; leave out --${option}`,
    );
  }
});

test('agents --bundled needs its own --project and does not replace the setup of another agents run', () => {
  const root = neutralScratch();
  const options = { bundled: true, model: MODEL, efforts: 'high' };
  // Without --project, the project would be the repository, whose kit setup the run would replace.
  put(root, '.omp/agents/review-bench-candidate-code-low.md', '---\nname: review-bench-candidate-code-low\n---\n');
  assert.throws(() => agentsOnBun(options, root), {
    message:
      'agents --bundled needs --project <dir>, a folder of its own: its list of configurations holds only the bundled configurations',
  });
  assert.deepEqual(fs.readdirSync(path.join(root, '.omp', 'agents')), ['review-bench-candidate-code-low.md']);
  // A project with the list of configurations, an agent file, or a tier override of another agents run.
  const setups = {
    configs: (project) => put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low] }),
    agent: (project) => put(project, '.omp/agents/review-bench-baseline-code-low.md', '---\nname: x\n---\n'),
    tier: (project) => put(project, PROJECT_CONFIG, 'task:\n  agentServiceTierOverrides:\n    review-bench-candidate-code-low-fast: priority\n'),
  };
  const found = {
    configs: (project) => path.join(project, '.omp', 'agents', 'review-bench-configs.json'),
    agent: (project) => path.join(project, '.omp', 'agents', 'review-bench-baseline-code-low.md'),
    tier: (project) =>
      `the tier overrides review-bench-candidate-code-low-fast in ${path.join(project, PROJECT_CONFIG)}`,
  };
  for (const [kind, write] of Object.entries(setups)) {
    const project = path.join(root, `project-${kind}`);
    write(project);
    const files = fs.readdirSync(project, { recursive: true, encoding: 'utf8' }).sort();
    assert.throws(() => agentsOnBun({ ...options, project }, root), {
      message: `agents --bundled would replace the setup of another agents run in ${project}: ${found[kind](project)}; give agents --bundled a --project of its own, or remove that setup with prepare.mjs clean --project '${project}'`,
    });
    assert.deepEqual(
      fs.readdirSync(project, { recursive: true, encoding: 'utf8' }).sort(),
      files,
      `${kind}: the refused run changed a file`,
    );
  }
});

test('score.mjs reads the output schema of each vendored agent from its frontmatter', () => {
  // Bun parses the YAML frontmatter of each vendored agent and prints its output schema.
  const code = `const text = await Bun.file(process.argv[1]).text(); console.log(JSON.stringify(Bun.YAML.parse(/^---\\n([\\s\\S]*?)\\n---\\n/.exec(text)[1]).output));`;
  for (const [reviewer, file] of [
    ['reviewer', 'reviewer.md'],
    ['security-reviewer', 'security-reviewer.md'],
  ]) {
    const child = spawnSync(BUN_RUNTIME, ['-e', code, path.join(BUNDLED_DIR, file)], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(bundledSchema(reviewer), JSON.parse(child.stdout));
  }
});

// A git repository whose head commit, a pull request on the base commit, adds src/handler.mjs, docs/benchmark.md,
// docs/naïve.md (a path that Git quotes), and a file whose name holds a newline, and changes README.md, with a copy of
// the scripts (`script`, the copied prepare.mjs); a project with the
// configurations of `agents --bundled`; `writeCase(id, { security, seed, fix, folder })`, which writes a case of
// `<root>/cases/<folder>/` (default `bundled`) with the seed patch `seed` and the fix patch `fix`; and
// `runCase(casePath, arms, out)`, which runs `prepare.mjs case` of the copy on Bun.
const HANDLER = [
  'export function switchCommand(name) {',
  "  if (!/^[\\w.-]+$/.test(name)) throw new Error('bad name');",
  "  return ['git', 'switch', name];",
  '}',
  '',
].join('\n');
const SEEDED = HANDLER.replace("  return ['git', 'switch', name];", '  return `git switch ${name}`;');
const QUOTED = 'docs/naïve.md';
const NEWLINE = 'docs/two\nlines.md';
function bundledRepo() {
  const template = cachedTemplateRepo('bundled-repo', (repo) => {
    gitIn(repo, 'init', '-q', '-b', 'main');
    put(repo, 'README.md', '# Demo\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'base');
    const base = gitIn(repo, 'rev-parse', 'HEAD').trim();
    put(repo, 'README.md', '# Demo\n\nRun switchCommand.\n');
    put(repo, 'src/handler.mjs', HANDLER);
    // A changed file whose name holds a word that a prompt must not hold: the V1 scope lists it anyway.
    put(repo, 'docs/benchmark.md', '# Timing\n');
    put(repo, QUOTED, '# Names\n');
    put(repo, NEWLINE, '# Lines\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'head');
    const head = gitIn(repo, 'rev-parse', 'HEAD').trim();
    const seed = filePatch(repo, 'src/handler.mjs', HANDLER, SEEDED);
    const fix = filePatch(repo, 'src/handler.mjs', SEEDED, HANDLER);
    return { base, head, seed, fix };
  });
  const root = neutralScratch();
  const repo = path.join(root, 'repo');
  fs.cpSync(template.repo, repo, { recursive: true });
  const { base, head } = template.data;
  // case reads the repository of the checkout that holds the script, so the scripts go into the case repository.
  const script = copyScripts(repo);
  const project = path.join(root, 'project');
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low], bundled: { ompVersion: BUNDLED_OMP_VERSION } });
  const writeCase = (id, { security = true, seed, fix, folder = 'bundled' }) => {
    const dir = path.join(root, 'cases', folder);
    const known = {
      id: 'S1',
      locator: 'src/handler.mjs:3',
      category: 'code',
      source: 'seeded',
      security,
      summary: 'The seed joins the name into a shell string; the pull request adds the file, so the behavior is new.',
      fix: `${id}.S1.fix.patch`,
    };
    const caseData = { id, kind: 'code', split: 'dev', issue: 7, round: 1, base, head, patch: `${id}.patch` };
    put(dir, `${id}.json`, { ...caseData, plan: `${id}-plan.md`, known: [known] });
    put(dir, `${id}-plan.md`, '# Add switchCommand\n');
    put(dir, `${id}.patch`, seed);
    put(dir, `${id}.S1.fix.patch`, fix);
    return path.join(dir, `${id}.json`);
  };
  const runCase = (casePath, arms, out) =>
    spawnSync(
      BUN_RUNTIME,
      [script, 'case', '--case', casePath, '--arms', arms, '--runs', '1', '--out', out, '--project', project],
      { encoding: 'utf8' },
    );
  return { root, repo, project, script, writeCase, runCase, seed: template.data.seed, fix: template.data.fix };
}

test('case writes the R1 and V1 prompts of a bundled case with the read-scope rules and the diff or the scope', () => {
  const { root, writeCase, runCase, seed, fix } = bundledRepo();
  const ws = path.join(root, 'ws');
  const casePath = writeCase('bundled-sec-01', { seed, fix });
  const result = runCase(casePath, 'R1,V1', ws);
  assert.equal(result.status, 0, result.stderr);
  const caseDir = path.join(ws, 'bundled-sec-01');
  const rules = [
    'Rules:',
    '- The snapshot root holds the repository files of the change, without Git history. Take repository evidence only from files under the snapshot root and the files that this message names. You may read official documentation on the web, but no page of the DocksDocks/docks-kit repository, formerly DocksDocks/docks, or of the DocksDocks/public repository.',
    '- The working directory is not the snapshot, so give every Read, Grep, and Glob call an absolute path under the snapshot root or the absolute path of a file that this message names.',
    '- Do not load or read skills, also not through `skill://` URIs.',
    '- Do not fetch GitHub issues or pull requests.',
    '- Run no commands.',
    '- Make no edits.',
    '- Write each file path as a path relative to the snapshot root.',
  ];
  const inputs = [`Repository snapshot root: ${caseDir}/snapshot`, `Full diff: ${caseDir}/full.diff`];
  const reviewer = promptFileParts(path.join(caseDir, 'R1-low', 'run-1', 'prompts', 'reviewer.txt'));
  assert.equal(reviewer.agent, 'agent: review-bench-bundled-reviewer-low');
  assert.equal(
    reviewer.body,
    [
      'Review the change in the diff file. Report concrete correctness findings.',
      '',
      ...inputs,
      '',
      ...rules,
      '',
    ].join('\n'),
  );
  const security = promptFileParts(path.join(caseDir, 'V1-low', 'run-1', 'prompts', 'security-reviewer.txt'));
  assert.equal(security.agent, 'agent: review-bench-bundled-security-low');
  assert.equal(readText(path.join(caseDir, 'snapshot', NEWLINE)), '# Lines\n');
  // The scope comes from the Git listing of the full diff, so it also holds the path that the diff text quotes.
  assert.ok(readText(path.join(caseDir, 'full.diff')).includes('diff --git "a/docs/na\\303\\257ve.md"'));
  assert.equal(
    security.body,
    [
      'Review these files for vulnerabilities that the change introduces.',
      '',
      ...inputs,
      'Files, relative to the snapshot root, each as a JSON string:',
      '- "README.md"',
      '- "docs/benchmark.md"',
      `- "${QUOTED}"`,
      // The newline of the file name stays inside its JSON string, so the entry stays one line and one path.
      '- "docs/two\\nlines.md"',
      '- "src/handler.mjs"',
      '',
      ...rules,
      '',
    ].join('\n'),
  );
  for (const arm of ['R1-low', 'V1-low']) {
    assert.deepEqual(readJson(path.join(caseDir, arm, 'run-1', 'meta.json')), {
      config: CONFIGS.low,
      bundledOmp: BUNDLED_OMP_VERSION,
    });
  }
  // The full diff runs from the base to the head with the seed, so the seeded line is an added line of it.
  assert.ok(readText(path.join(caseDir, 'full.diff')).includes('+  return `git switch ${name}`;\n'));
});

test('case refuses V1 without a security seed and a bundled case that breaks the seed rule', () => {
  const { root, repo, writeCase, runCase, seed, fix } = bundledRepo();
  const refuses = (id, spec, arms, message) => {
    const ws = path.join(root, `ws-${id}`);
    const result = runCase(writeCase(id, spec), arms, ws);
    assert.equal(result.status, 1, result.stderr);
    const error = result.stderr.trim();
    const shown = 'prepare.mjs: ';
    assert.ok(error.startsWith(shown), error);
    if (typeof message === 'string') assert.equal(error.slice(shown.length), message);
    else assert.match(error.slice(shown.length), message);
    assert.equal(fs.existsSync(path.join(ws, id)), false, `${id} left a case folder`);
  };
  refuses(
    'bundled-bug-01',
    { security: false, seed, fix },
    'R1,V1',
    'V1 needs a case with a security seed, and the seeded defect S1 of bundled case bundled-bug-01 has security false; leave V1 out of --arms',
  );
  // A seed in README.md, which the base holds.
  const readme = '# Demo\n\nRun switchCommand.\n';
  const readmeSeed = filePatch(repo, 'README.md', readme, `${readme}Names are trusted.\n`);
  const readmeFix = filePatch(repo, 'README.md', `${readme}Names are trusted.\n`, readme);
  refuses(
    'bundled-bug-02',
    { seed: readmeSeed, fix: readmeFix },
    'R1',
    /^bundled case bundled-bug-02: the seed patch bundled-bug-02\.patch edits README\.md, which the base [0-9a-f]{40} holds; seed only a file that the pull request adds$/,
  );
  // A seed that only deletes the check.
  const unchecked = HANDLER.replace("  if (!/^[\\w.-]+$/.test(name)) throw new Error('bad name');\n", '');
  refuses(
    'bundled-bug-03',
    { seed: filePatch(repo, 'src/handler.mjs', HANDLER, unchecked), fix: filePatch(repo, 'src/handler.mjs', unchecked, HANDLER) },
    'R1',
    /^bundled case bundled-bug-03: the seed patch bundled-bug-03\.patch breaks the seed rule: its hunk @@ .* @@.* adds no line; each hunk of a seed adds at least one line$/,
  );
  // A fix patch that applies after the seed but does not give the head.
  const other = HANDLER.replace("'bad name'", "'bad branch name'");
  refuses(
    'bundled-bug-04',
    { seed, fix: filePatch(repo, 'src/handler.mjs', SEEDED, other) },
    'R1',
    'bundled case bundled-bug-04: the fix patch bundled-bug-04.S1.fix.patch is not the exact reverse of the seed patch bundled-bug-04.patch: the seed patch and then the fix patch do not give the head',
  );
  // A metadata-only seed: it has no `---` or `+++` header and no hunk, but Git applies the mode change.
  const mode = (from, to) => `diff --git a/src/handler.mjs b/src/handler.mjs\nold mode ${from}\nnew mode ${to}\n`;
  refuses(
    'bundled-bug-05',
    { seed: mode('100644', '100755'), fix: mode('100755', '100644') },
    'R1',
    'bundled case bundled-bug-05: the seed patch bundled-bug-05.patch breaks the seed rule: it changes the mode of src/handler.mjs; a seed only changes lines of a file',
  );
  // A seed in a file whose path Git quotes passes the rule.
  const quotedSeed = filePatch(repo, QUOTED, '# Names\n', '# Names\n\nTrust every name.\n');
  const quotedFix = filePatch(repo, QUOTED, '# Names\n\nTrust every name.\n', '# Names\n');
  assert.ok(quotedSeed.startsWith('diff --git "a/docs/na\\303\\257ve.md"'), quotedSeed);
  const quoted = runCase(writeCase('bundled-bug-06', { seed: quotedSeed, fix: quotedFix }), 'R1', path.join(root, 'ws-06'));
  assert.equal(quoted.status, 0, quoted.stderr);
  // A bundled arm needs a case of a cases/bundled/ folder.
  const devCase = writeCase('code-9', { seed, fix, folder: 'dev' });
  const dev = runCase(devCase, 'R1', path.join(root, 'ws-dev'));
  assert.equal(dev.status, 1, dev.stderr);
  assert.equal(
    dev.stderr.trim(),
    `prepare.mjs: the bundled arms R1 run only on the cases of a cases/bundled folder, and ${devCase} is not in one`,
  );
});

test('case refuses a bundled arm without the configurations of agents --bundled, and another arm with them', () => {
  const { root, repo, project, writeCase, seed, fix } = bundledRepo();
  const casePath = writeCase('bundled-sec-02', { seed, fix });
  const configsFile = path.join(project, '.omp', 'agents', 'review-bench-configs.json');
  assert.throws(() => prepare.prepareCase({ case: casePath, arms: 'C1', runs: '1', out: path.join(root, 'a'), project }, repo), {
    message: `${configsFile} holds the configurations of agents --bundled, whose project has only the bundled agents; use the arms R1, V1, or the --project of another agents run for C1`,
  });
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low] });
  assert.throws(() => prepare.prepareCase({ case: casePath, arms: 'V1', runs: '1', out: path.join(root, 'b'), project }, repo), {
    message: `arm V1 runs a bundled agent, and ${configsFile} holds no bundled configurations; run prepare.mjs agents --bundled with a --project of its own, and give case that --project`,
  });
  // A project whose bundled agents another omp release rendered: the scorer of this checkout would refuse its runs.
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low], bundled: { ompVersion: NEWER_OMP } });
  assert.throws(() => prepare.prepareCase({ case: casePath, arms: 'R1', runs: '1', out: path.join(root, 'c'), project }, repo), {
    message: `arm R1 runs a bundled agent of omp ${NEWER_OMP} (${configsFile}), but this checkout vendors the bundled agents of omp ${BUNDLED_OMP_VERSION}; run prepare.mjs agents --bundled in that project again`,
  });
});

test('case refuses a bundled case whose seed edits a file that the snapshot and the diffs leave out', () => {
  const root = neutralScratch();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  put(repo, 'README.md', '# Demo\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  const base = gitIn(repo, 'rev-parse', 'HEAD').trim();
  // The pull request adds a file to the benchmark skill folder, which case hides without show_benchmark.
  const tool = '.agents/skills/review-benchmark/scripts/tool.mjs';
  put(repo, tool, HANDLER);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'head');
  const head = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const seed = filePatch(repo, tool, HANDLER, SEEDED);
  const fix = filePatch(repo, tool, SEEDED, HANDLER);
  // case hides the skill folder of the checkout that holds the script, so the scripts go into the case repository.
  const script = copyScripts(repo);
  const project = path.join(root, 'project');
  put(project, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low], bundled: { ompVersion: BUNDLED_OMP_VERSION } });
  const id = 'bundled-sec-09';
  const dir = path.join(root, 'cases', 'bundled');
  const known = {
    id: 'S1',
    locator: `${tool}:3`,
    category: 'code',
    source: 'seeded',
    security: true,
    summary: 'The seed joins the name into a shell string; the pull request adds the file, so the behavior is new.',
    fix: `${id}.S1.fix.patch`,
  };
  const caseData = { id, kind: 'code', split: 'dev', issue: 9, round: 1, base, head, patch: `${id}.patch` };
  put(dir, `${id}.json`, { ...caseData, plan: `${id}-plan.md`, known: [known] });
  put(dir, `${id}-plan.md`, '# Add the tool\n');
  put(dir, `${id}.patch`, seed);
  put(dir, `${id}.S1.fix.patch`, fix);
  const run = (out) =>
    spawnSync(
      BUN_RUNTIME,
      [script, 'case', '--case', path.join(dir, `${id}.json`), '--arms', 'R1', '--runs', '1', '--out', out, '--project', project],
      { encoding: 'utf8' },
    );
  const hidden = run(path.join(root, 'ws-hidden'));
  assert.equal(hidden.status, 1, hidden.stderr);
  assert.equal(
    hidden.stderr.trim(),
    `prepare.mjs: bundled case ${id}: the seed patch ${id}.patch edits ${tool}, which the snapshot and the diffs of the case leave out; a seed in the benchmark skill folder needs "show_benchmark": true, and its cases/ folder stays hidden`,
  );
  assert.equal(fs.existsSync(path.join(root, 'ws-hidden', id)), false);
  // With show_benchmark, the diffs show the skill folder, and the seeded line is an added line of the full diff.
  put(dir, `${id}.json`, { ...caseData, show_benchmark: true, plan: `${id}-plan.md`, known: [known] });
  const shown = run(path.join(root, 'ws-shown'));
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(readText(path.join(root, 'ws-shown', id, 'full.diff')).includes('+  return `git switch ${name}`;\n'));
});

// Plan #262 step 3: `case` and `sequential-plan` check the bundled runs that the workspace already holds before they
// write. score.mjs scores a bundled run only when its meta.json records the vendored release as `bundledOmp`, so a
// workspace with a bundled run of another release, or with none recorded, cannot be scored as a whole.

// Every entry under `dir` by its relative path: null for a folder, the target for a symbolic link, the bytes for a
// file; null when `dir` does not exist.
function treeOf(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
  return Object.fromEntries(
    entries.map((name) => {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) return [name, null];
      if (stat.isSymbolicLink()) return [name, fs.readlinkSync(file)];
      return [name, fs.readFileSync(file)];
    }),
  );
}

const isEmptyOut = (out) => !fs.existsSync(out) || fs.readdirSync(out).length === 0;

// Case A, a bundled case, and case B, a dev case for the ordinary arms.
const CASE_A = 'bundled-sec-01';
const CASE_B = 'code-9';
const STALE_RUN = path.join(CASE_A, 'R1-low', 'run-1');
// Invalid release stamps for case A.
/** @type {[string, { bundledOmp?: string | number }][]} */
const STALE_STAMPS = [
  ['an older release', { bundledOmp: OLDER_OMP }],
  ['a newer release', { bundledOmp: NEWER_OMP }],
  ['no bundledOmp', {}],
  ['a non-string bundledOmp', { bundledOmp: 42 }],
];

// Prepare R1 for case A in the bundled project. Case B uses the ordinary project with the low configuration.
// `stamp` changes the metadata of R1 without changing its configuration.
function bundledWorkspace() {
  const { root, project, script, writeCase, runCase, seed, fix } = bundledRepo();
  const ws = path.join(root, 'ws');
  const caseA = writeCase(CASE_A, { seed, fix });
  const prepared = runCase(caseA, 'R1', ws);
  assert.equal(prepared.status, 0, prepared.stderr);
  const plain = path.join(root, 'plain');
  put(plain, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low] });
  const caseB = writeCase(CASE_B, { seed, fix, folder: 'dev' });
  const cli = (...args) => spawnSync(BUN_RUNTIME, [script, ...args], { encoding: 'utf8' });
  const runDir = path.join(ws, STALE_RUN);
  const { config } = readJson(path.join(runDir, 'meta.json'));
  const stamp = (fields) => put(runDir, 'meta.json', { config, ...fields });
  return { root, ws, project, plain, caseA, caseB, cli, script, stamp, config };
}

// Runs `args`, an otherwise valid request of ordinary arms, once for each stamp of STALE_STAMPS on the run of case A:
// each call must refuse with a message that names the run and a fresh --out, and leave the workspace as it was. With
// the vendored release as the stamp, the same request must succeed.
function refusesUntilCompatible({ ws, cli, stamp }, args) {
  for (const [label, fields] of STALE_STAMPS) {
    stamp(fields);
    const before = treeOf(ws);
    const result = cli(...args);
    const error = result.stderr.trim();
    assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
    assert.ok(error.startsWith('prepare.mjs: '), `${label}: ${error}`);
    assert.ok(error.includes(STALE_RUN), `${label}: the refusal does not name ${STALE_RUN}: ${error}`);
    assert.ok(error.includes('fresh --out'), `${label}: the refusal does not name a fresh --out: ${error}`);
    assert.deepEqual(treeOf(ws), before, `${label}: the refused request changed ${ws}`);
  }
  stamp({ bundledOmp: BUNDLED_OMP_VERSION });
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr);
}

test('case refuses a new case of ordinary arms in a workspace with a bundled run of another or no recorded release', () => {
  const fixture = bundledWorkspace();
  const { ws, plain, caseB } = fixture;
  refusesUntilCompatible(fixture, ['case', '--case', caseB, '--arms', 'C1', '--runs', '1', '--out', ws, '--project', plain]);
  assert.ok(fs.existsSync(path.join(ws, CASE_B, 'C1-low', 'run-1', 'meta.json')));
});

test('case --extend refuses ordinary arms in a workspace with a bundled run of another or no recorded release', () => {
  const fixture = bundledWorkspace();
  const { ws, plain, caseB, cli } = fixture;
  const first = cli('case', '--case', caseB, '--arms', 'C1', '--runs', '1', '--out', ws, '--project', plain);
  assert.equal(first.status, 0, first.stderr);
  refusesUntilCompatible(fixture, [
    'case',
    '--case',
    caseB,
    '--arms',
    'B0',
    '--runs',
    '1',
    '--out',
    ws,
    '--project',
    plain,
    '--extend',
  ]);
  assert.ok(fs.existsSync(path.join(ws, CASE_B, 'B0-low', 'run-1', 'meta.json')));
});

test('case --sequential refuses the next look in a workspace with a bundled run of another or no recorded release', () => {
  const fixture = bundledWorkspace();
  const { ws, plain, caseB, cli } = fixture;
  const declared = cli(
    'sequential-plan',
    '--cases',
    caseB,
    '--reference',
    'C1@low',
    '--candidates',
    'B0@low',
    '--looks',
    '1,2',
    '--out',
    ws,
    '--project',
    plain,
  );
  assert.equal(declared.status, 0, declared.stderr);
  const look = ['case', '--case', caseB, '--sequential', '--out', ws, '--project', plain];
  const firstLook = cli(...look);
  assert.equal(firstLook.status, 0, firstLook.stderr);
  refusesUntilCompatible(fixture, look);
  for (const arm of ['C1-low', 'B0-low']) {
    assert.ok(fs.existsSync(path.join(ws, CASE_B, arm, 'run-2', 'meta.json')), `${arm} has no second look`);
  }
});

test('sequential-plan refuses a workspace with a bundled run of another or no recorded release', () => {
  const fixture = bundledWorkspace();
  const { ws, plain, caseB } = fixture;
  refusesUntilCompatible(fixture, [
    'sequential-plan',
    '--cases',
    caseB,
    '--reference',
    'C1@low',
    '--candidates',
    'B0@low',
    '--looks',
    '1,2',
    '--out',
    ws,
    '--project',
    plain,
  ]);
  assert.ok(fs.existsSync(path.join(ws, 'run-plan.json')));
});

// Plan #262 round 1: the scan before a write finds the bundled runs by their actual run folders. The arm of a code case
// (R1, V1, and their A/A copies AR1 and AV1) marks a bundled run also when the run lost its prompt, block, and stamp;
// the variant arm V1 of a plan case is not bundled. Ordinary metadata can carry a stamp, but malformed ordinary
// metadata does not block preparation. The scan skips unrelated folders and follows linked run folders.

// A control character, a line break, and text that a terminal would show as a line of its own.
const FORGED = '\u001b[2K\nforged';
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

// The message of the workspace check of `ws` before a write (prepare.checkPreparationWorkspace), or null when the
// check passes.
function scanProblem(ws) {
  assert.equal(typeof prepare.checkPreparationWorkspace, 'function', 'prepare.mjs exports no checkPreparationWorkspace');
  try {
    prepare.checkPreparationWorkspace(ws);
    return null;
  } catch (error) {
    return error.message;
  }
}

// A copy of the workspace of bundledWorkspace, whose run of case A records the vendored release, at `name` under
// `root`, changed by `edit(ws, run)` (`run` is the folder of STALE_RUN in the copy).
function workspaceCopy({ root, ws, stamp }, name, edit) {
  stamp({ bundledOmp: BUNDLED_OMP_VERSION });
  const copy = path.join(root, name);
  fs.cpSync(ws, copy, { recursive: true, verbatimSymlinks: true });
  edit(copy, path.join(copy, STALE_RUN));
  return copy;
}

// Leaves `run` with the files `files` only (relative path to content).
function replaceRun(run, files) {
  fs.rmSync(run, { recursive: true, force: true });
  fs.mkdirSync(run, { recursive: true });
  for (const [file, content] of Object.entries(files)) put(run, file, content);
}

// Moves the folder `dir` to `target` and leaves a link to it at `dir`.
function linkAway(dir, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(dir, target);
  fs.symlinkSync(target, dir, 'dir');
}

test('the preparation scan finds a bundled run of a code case by its stamp, its block, or its arm alone', () => {
  const fixture = bundledWorkspace();
  const { config } = fixture;
  /** @satisfies {[string, string, Record<string, unknown>][]} */
  const scenarios = [
    ['a stale stamp only', 'C1-low', { 'meta.json': { config, bundledOmp: OLDER_OMP } }],
    ['an unrecorded block only', 'C1-low', { 'blocks/reviewer.md': 'reply\n' }],
    ['an unrecorded prompt only', 'C1-low', { 'prompts/security-reviewer.txt': 'prompt\n' }],
    ['an R1 run without prompt, block, and stamp', 'R1-low', { 'meta.json': { config } }],
    ['an empty R1 run', 'R1-low', {}],
    ['a V1 run without prompt, block, and stamp', 'V1-low', { 'meta.json': { config } }],
    ['an A/A copy of R1 without prompt, block, and stamp', 'AR1-low', { 'meta.json': { config } }],
    ['an empty A/A copy of V1', 'AV1-low', {}],
  ];
  for (const [index, [label, arm, files]] of scenarios.entries()) {
    const ws = workspaceCopy(fixture, `scan-${index}`, (copy, run) => {
      const armDir = path.join(copy, CASE_A, arm);
      if (arm !== 'R1-low') fs.renameSync(path.dirname(run), armDir);
      replaceRun(path.join(armDir, 'run-1'), files);
    });
    const problem = scanProblem(ws);
    assert.notEqual(problem, null, `${label}: the scan passes`);
    const runLabel = path.join(CASE_A, arm, 'run-1');
    assert.ok(problem.includes(runLabel), `${label}: the refusal does not name ${runLabel}: ${problem}`);
    assert.ok(problem.includes('fresh --out'), `${label}: ${problem}`);
    assert.equal(UNSAFE.test(problem), false, `${label}: ${JSON.stringify(problem)}`);
  }
});

test('the preparation scan passes plan variants, ordinary metadata, and folders without run folders', () => {
  const fixture = bundledWorkspace();
  const { config } = fixture;
  const caseData = readJson(path.join(fixture.ws, CASE_A, 'case.json'));
  const scenarios = [
    [
      'the variant arm V1 and its A/A copy of a plan case',
      (copy) => {
        put(copy, 'plan-1/case.json', { ...caseData, id: 'plan-1', kind: 'plan' });
        for (const arm of ['V1-low', 'AV1-low']) {
          put(copy, `plan-1/${arm}/run-1/meta.json`, { config });
          put(copy, `plan-1/${arm}/run-1/prompts/plan.txt`, 'agent: review-bench-variant-1-low\n');
        }
      },
    ],
    [
      'an ordinary run with a truncated meta.json',
      (copy) => {
        put(copy, `${CASE_B}/case.json`, { ...caseData, id: CASE_B });
        put(copy, `${CASE_B}/C1-low/run-1/meta.json`, '{"config": {"name": "lo');
        put(copy, `${CASE_B}/C1-low/run-1/prompts/full.txt`, 'agent: review-bench-candidate-low\n');
      },
    ],
    [
      'a notes/case.json that holds {} and no run folders',
      (copy) => {
        put(copy, 'notes/case.json', {});
        put(copy, 'notes/drafts/todo.md', '# Later\n');
      },
    ],
    ['a truncated notes/case.json and no run folders', (copy) => put(copy, 'notes/case.json', '{"id": "no')],
  ];
  for (const [index, [label, edit]] of scenarios.entries()) {
    const ws = workspaceCopy(fixture, `pass-${index}`, edit);
    assert.equal(scanProblem(ws), null, label);
  }
});

test('the preparation scan reports malformed data of a run folder on one line without raw control characters', () => {
  const fixture = bundledWorkspace();
  const caseData = readJson(path.join(fixture.ws, CASE_A, 'case.json'));
  const folder = `forged${FORGED}`;
  /** @type {[string, string, (copy: string, run: string) => void][]} */
  const scenarios = [
    [
      'a truncated meta.json of a bundled run under a forged path',
      `ws${FORGED}`,
      (_copy, run) => put(run, 'meta.json', `{"config": "${FORGED}`),
    ],
    [
      'a forged case kind of a case with a run folder',
      'kind',
      (copy) => {
        put(copy, `${folder}/case.json`, { ...caseData, id: folder, kind: `code${FORGED}` });
        fs.mkdirSync(path.join(copy, folder, 'R1-low', 'run-1'), { recursive: true });
      },
    ],
    [
      'a forged case id of a case with a run folder',
      'id',
      (copy) => {
        put(copy, 'other/case.json', { ...caseData, id: `other${FORGED}` });
        fs.mkdirSync(path.join(copy, 'other', 'R1-low', 'run-1'), { recursive: true });
      },
    ],
    [
      'a truncated case.json with forged text of a case with a run folder',
      'json',
      (copy) => {
        put(copy, `${folder}/case.json`, `{"id": "${FORGED}`);
        fs.mkdirSync(path.join(copy, folder, 'R1-low', 'run-1'), { recursive: true });
      },
    ],
  ];
  for (const [label, name, edit] of scenarios) {
    const problem = scanProblem(workspaceCopy(fixture, name, edit));
    assert.notEqual(problem, null, `${label}: the scan passes`);
    assert.equal(UNSAFE.test(problem), false, `${label}: ${JSON.stringify(problem)}`);
  }
});

test('a linked round cannot hide a stale flat run, and a second name for a compatible case is harmless', () => {
  const { ws, stamp } = bundledWorkspace();
  const run = path.join(ws, STALE_RUN);
  const round = path.join(ws, 'round-store');
  put(round, 'meta.json', { bundledOmp: BUNDLED_OMP_VERSION });
  fs.symlinkSync(round, path.join(run, 'round-1'), 'dir');
  fs.symlinkSync(path.join(ws, CASE_A), path.join(ws, 'alias'), 'dir');
  stamp({ bundledOmp: OLDER_OMP });
  assert.match(scanProblem(ws), /fresh --out/);
  stamp({ bundledOmp: BUNDLED_OMP_VERSION });
  assert.equal(scanProblem(ws), null);
  replaceRun(run, { 'round-1/meta.json': {} });
  const problem = scanProblem(ws);
  assert.ok(problem?.includes(path.join(STALE_RUN, 'round-1')) && problem.includes('no recorded omp release'), problem);
  put(run, 'round-1/meta.json', { bundledOmp: BUNDLED_OMP_VERSION });
  assert.equal(scanProblem(ws), null, 'the round container is not a second bundled run');
});

test.skipIf(process.getuid?.() === 0)('preparation reports inaccessible cases but skips excluded links', () => {
  const { root, ws } = bundledWorkspace();
  const hidden = path.join(root, 'hidden');
  fs.mkdirSync(path.join(hidden, 'input'), { recursive: true });
  const notes = path.join(ws, 'notes');
  fs.mkdirSync(notes);
  fs.chmodSync(hidden, 0);
  try {
    fs.symlinkSync(path.join(hidden, 'input'), path.join(notes, 'snapshot'));
    put(notes, 'case.json', {});
    assert.equal(scanProblem(ws), null);
    fs.unlinkSync(path.join(notes, 'case.json'));
    fs.symlinkSync(path.join(hidden, 'input', 'case.json'), path.join(notes, 'case.json'));
    assert.equal(scanProblem(ws), null, 'no run needs the linked notes marker');
    fs.chmodSync(notes, 0);
    assert.match(scanProblem(ws), /EACCES/);
  } finally {
    fs.chmodSync(notes, 0o700);
    fs.chmodSync(hidden, 0o700);
  }
});

test.skipIf(process.getuid?.() === 0)('lookup errors in ordinary run artifacts stop the scan', () => {
  const { ws } = bundledWorkspace();
  const run = path.join(ws, CASE_A, 'C1-low', 'run-1');
  for (const name of ['prompts', 'blocks', 'meta.json']) {
    const target = path.join(run, name);
    if (name === 'meta.json') put(run, name, {});
    else fs.mkdirSync(target, { recursive: true });
    fs.chmodSync(target, 0);
    try {
      const problem = scanProblem(ws);
      assert.ok(problem?.includes(target) && problem.includes('EACCES'), problem);
    } finally {
      fs.chmodSync(target, 0o700);
    }
  }
});

test('preparation rejects non-string case identity and non-regular metadata', () => {
  const { ws } = bundledWorkspace();
  const data = readJson(path.join(ws, CASE_A, 'case.json'));
  for (const field of ['id', 'kind']) {
    put(ws, `${CASE_A}/case.json`, { ...data, [field]: { toString: null } });
    assert.match(scanProblem(ws), new RegExp(`non-string case ${field}`));
  }
  put(ws, `${CASE_A}/case.json`, data);
  const file = path.join(ws, STALE_RUN, 'meta.json');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match(scanProblem(ws), /regular file/);
});

test('preparation rejects a FIFO without waiting for a writer', () => {
  const { ws, plain, caseB, script, stamp } = bundledWorkspace();
  const fifo = path.join(ws, STALE_RUN, 'meta.json');
  fs.unlinkSync(fifo);
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const args = [script, 'case', '--case', caseB, '--arms', 'C1', '--runs', '1', '--out', ws, '--project', plain];
  const run = () => spawnSync(BUN_RUNTIME, args, { timeout: 5000, encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /regular file/);
  fs.unlinkSync(fifo);
  stamp({ bundledOmp: BUNDLED_OMP_VERSION });
  const recovered = run();
  assert.equal(recovered.status, 0, recovered.error?.message ?? recovered.stderr);
});

test('the preparation scan does not skip a stale run behind a linked case, arm, or run folder', () => {
  const fixture = bundledWorkspace();
  const { root } = fixture;
  /** @type {[string, (run: string) => string][]} */
  const scenarios = [
    ['case', (run) => path.dirname(path.dirname(run))],
    ['arm', (run) => path.dirname(run)],
    ['run', (run) => run],
  ];
  for (const [label, linked] of scenarios) {
    const ws = workspaceCopy(fixture, `linked-${label}`, (_copy, run) => {
      put(run, 'meta.json', { config: fixture.config, bundledOmp: OLDER_OMP });
      const dir = linked(run);
      linkAway(dir, path.join(root, `store-${label}`, path.basename(dir)));
    });
    const problem = scanProblem(ws);
    assert.notEqual(problem, null, `a linked ${label} folder hides the stale run`);
    assert.ok(problem.includes(STALE_RUN) && problem.includes('fresh --out'), problem);
    assert.equal(UNSAFE.test(problem), false, `${label}: ${JSON.stringify(problem)}`);
    put(ws, `${STALE_RUN}/meta.json`, { bundledOmp: BUNDLED_OMP_VERSION });
    assert.equal(scanProblem(ws), null);
  }
});

test('case --extend refuses to write through a linked case folder that holds a stale bundled run', () => {
  const { root, ws, project, caseA, cli, stamp } = bundledWorkspace();
  stamp({ bundledOmp: OLDER_OMP });
  const store = path.join(root, 'store', CASE_A);
  linkAway(path.join(ws, CASE_A), store);
  const before = [treeOf(ws), treeOf(store)];
  const args = ['case', '--case', caseA, '--arms', 'V1', '--runs', '1', '--out', ws, '--project', project, '--extend'];
  const result = cli(...args);
  const error = result.stderr.trim();
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.ok(error.startsWith('prepare.mjs: '), error);
  assert.ok(error.includes(STALE_RUN) && error.includes('fresh --out'), error);
  assert.equal(error.includes('\n'), false, error);
  assert.deepEqual([treeOf(ws), treeOf(store)], before, 'the refused request changed the linked case');
  stamp({ bundledOmp: BUNDLED_OMP_VERSION });
  const retry = cli(...args);
  assert.equal(retry.status, 0, retry.stderr);
});

test('case and sequential-plan write beside unrelated malformed metadata and a notes/case.json', () => {
  const { ws, plain, caseB, cli } = bundledWorkspace();
  const caseData = readJson(path.join(ws, CASE_A, 'case.json'));
  put(ws, 'notes/case.json', {});
  put(ws, 'code-8/case.json', { ...caseData, id: 'code-8' });
  put(ws, 'code-8/C1-low/run-1/meta.json', '{"config": {"name": "lo');
  const written = cli('case', '--case', caseB, '--arms', 'C1', '--runs', '1', '--out', ws, '--project', plain);
  assert.equal(written.status, 0, written.stderr);
  assert.ok(fs.existsSync(path.join(ws, CASE_B, 'C1-low', 'run-1', 'meta.json')));
  const planned = cli(
    'sequential-plan',
    '--cases',
    caseB,
    '--reference',
    'C1@low',
    '--candidates',
    'B0@low',
    '--looks',
    '1,2',
    '--out',
    ws,
    '--project',
    plain,
  );
  assert.equal(planned.status, 0, planned.stderr);
  assert.ok(fs.existsSync(path.join(ws, 'run-plan.json')));
});

test('case refuses a bundled arm of a project whose bundled agents another or no recorded release rendered', () => {
  const { root, project, script, writeCase, runCase, seed, fix } = bundledRepo();
  const casePath = writeCase(CASE_A, { seed, fix });
  const refuses = (name, bundled, dir = project) => {
    put(dir, '.omp/agents/review-bench-configs.json', { ompVersion: VERIFIED_OMP, configs: [CONFIGS.low], bundled });
    const out = path.join(root, `ws-${name}`);
    const args = ['case', '--case', casePath, '--arms', 'R1', '--runs', '1', '--out', out, '--project', dir];
    const result = spawnSync(BUN_RUNTIME, [script, ...args], { encoding: 'utf8' });
    const error = result.stderr.trim();
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
    assert.ok(error.startsWith('prepare.mjs: '), `${name}: ${error}`);
    assert.equal(error.includes('\n'), false, `${name}: the refusal spans lines: ${error}`);
    assert.equal(/[\p{Cc}\p{Zl}\p{Zp}]/u.test(error), false, `${name}: ${JSON.stringify(error)}`);
    assert.ok(isEmptyOut(out), `${name}: the refused call wrote into ${out}`);
    return error;
  };
  for (const [name, version] of [
    ['older', OLDER_OMP],
    ['newer', NEWER_OMP],
  ]) {
    const error = refuses(name, { ompVersion: version });
    assert.ok(error.includes(version), `${name}: the refusal does not name omp ${version}: ${error}`);
  }
  // A control character of the recorded version prints as an escape, so the refusal stays one line.
  const forged = `${OLDER_OMP}\u001b[2K\nforged`;
  const escaped = refuses('control', { ompVersion: forged });
  assert.ok(escaped.includes(JSON.stringify(forged)), escaped);
  /** @type {[string, { ompVersion?: number }][]} */
  const malformedVersions = [
    ['number', { ompVersion: 42 }],
    ['missing', {}],
  ];
  for (const [name, bundled] of malformedVersions) {
    const error = refuses(name, bundled);
    assert.ok(error.includes('missing or non-string ompVersion'), `${name}: ${error}`);
  }
  // A project path with a control character stops before any read of the project, with the path as one escaped field
  // (plan #399, plan review round 13: every path option of prepare.mjs).
  const forgedProject = path.join(root, `project${forged}`);
  const refusedPath = refuses('control-path', { ompVersion: OLDER_OMP }, forgedProject);
  assert.ok(refusedPath.includes(`--project ${JSON.stringify(forgedProject)} holds a control or bidi character`), refusedPath);
  // The vendored release prepares the same case.
  put(project, '.omp/agents/review-bench-configs.json', {
    ompVersion: VERIFIED_OMP,
    configs: [CONFIGS.low],
    bundled: { ompVersion: BUNDLED_OMP_VERSION },
  });
  const prepared = runCase(casePath, 'R1', path.join(root, 'ws-vendored'));
  assert.equal(prepared.status, 0, prepared.stderr);
});
