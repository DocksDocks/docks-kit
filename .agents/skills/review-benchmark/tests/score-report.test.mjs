import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { focusesForPath } from '../scripts/prepare.mjs';
import * as score from '../scripts/score.mjs';
import {
  blindId,
  dispatchName,
  dispatchNames,
  findingsCommand,
  main,
  namesCommand,
  pairsCommand,
  parseBlock,
  parseLocator,
  parseTranscript,
  pickTranscript,
  renderReport,
  reportCommand,
  roundVerdict,
  scoreRuns,
  summarize,
  transcriptsCommand,
} from '../scripts/score.mjs';
import {
  assistantLine,
  CODE_KNOWN,
  CONFIGS,
  CORRECTNESS_BLOCK,
  escapeRegExp,
  FALLBACK_TRANSCRIPT,
  FULL_BLOCK,
  gridFixture,
  isoAt,
  jsonl,
  judgeAll,
  judgedArm,
  MODEL,
  NO_VERDICT_BLOCK,
  PASS_ROUND,
  PLAN_BLOCK,
  PLAN_KEY,
  PLAN_PASS_BLOCK,
  PIN_ADVICE,
  provenCost,
  put,
  readJson,
  readText,
  roundWorkspace,
  scoreCli,
  scoringFixture,
  sessionRecord,
  scratch,
  SPEC_BLOCK,
  tableAfter,
  taskMessage,
  toolTranscript,
  urlSearchNames,
  VERIFIED_OMP,
  workspace,
} from './helpers.mjs';

test('parses code findings with severity, category, locators, and continuation lines', () => {
  const { verdict, findings } = parseBlock(CORRECTNESS_BLOCK, 'code');
  assert.equal(verdict, 'fixes-required');
  assert.deepEqual(findings, [
    {
      type: 'code',
      severity: 'HIGH',
      category: 'Bug',
      locator: 'src/sync.mjs:40-52',
      files: [
        { file: 'src/sync.mjs', start: 40, end: 52 },
        { file: 'src/queue.mjs', start: 12, end: 12 },
      ],
      text: 'A timeout leaves the lock held, so the next run waits forever - release the lock in a finally block. class: lock leak on an error path - same class in src/queue.mjs:12',
    },
    {
      type: 'code',
      severity: 'MEDIUM',
      category: 'Performance',
      locator: '`src/cache.mjs#L7`',
      files: [{ file: 'src/cache.mjs', start: 7, end: 7 }],
      text: 'The cache rebuilds its index on every call - build it once.',
    },
    {
      type: 'code',
      severity: 'LOW',
      category: 'Bug',
      locator: 'Step 3 of the plan',
      files: [],
      text: 'The new flag has no help text - add the help text.',
    },
  ]);
});
test('parses plan findings and reads each block verdict through the plan helper', () => {
  const plan = parseBlock(PLAN_BLOCK, 'plan');
  assert.equal(plan.verdict, 'repair');
  assert.deepEqual(
    plan.findings.map(({ category, locator, files, text }) => ({ category, locator, files, text })),
    [
      {
        category: 'goal_fit',
        locator: 'Steps 2; Acceptance a3',
        files: [],
        text: 'The steps never deliver the export command - add a step.',
      },
      {
        category: 'research_gap',
        locator: 'Research (plan.md:10-14)',
        files: [{ file: 'plan.md', start: 10, end: 14 }],
        text: 'The cited interface was removed - cite the current interface.',
      },
    ],
  );
  assert.equal(parseBlock(SPEC_BLOCK, 'code').verdict, 'fixes-required');
  assert.equal(parseBlock(NO_VERDICT_BLOCK, 'code').verdict, 'unreadable');
  assert.equal(parseBlock(PLAN_PASS_BLOCK, 'code').verdict, 'unreadable');
  assert.equal(parseBlock(PLAN_PASS_BLOCK, 'plan').verdict, 'pass');
  // Blocks returned JSON-wrapped, as a JSON string or as an object whose one review field holds the block next to
  // other fields that the reviewer added, parse as the plain block. An object without a review field is unreadable.
  const passBlock = '### Code review round 1\n\nCode-review: pass\n\nNone.';
  const shapes = [
    [JSON.stringify({ review: passBlock }), 'pass', 0],
    [JSON.stringify({ report: CORRECTNESS_BLOCK }), 'fixes-required', 3],
    [JSON.stringify(passBlock), 'pass', 0],
    [JSON.stringify(CORRECTNESS_BLOCK), 'fixes-required', 3],
    [
      JSON.stringify({ acknowledgment: { mode: 'panel', lens: 'correctness' }, review: CORRECTNESS_BLOCK }),
      'fixes-required',
      3,
    ],
    [JSON.stringify({ acknowledgment: 'Reviewed panel mode, round 1.', issue: 7, review: passBlock }), 'pass', 0],
    [JSON.stringify({ acknowledgment: { mode: 'panel', lens: 'correctness' } }), 'unreadable', 0],
    [passBlock, 'pass', 0],
    [CORRECTNESS_BLOCK, 'fixes-required', 3],
  ];
  for (const [text, verdict, count] of shapes) {
    const parsed = parseBlock(text, 'code');
    assert.deepEqual([parsed.verdict, parsed.findings.length], [verdict, count], text);
  }
});
test('parseLocator reads paths, line ranges, and snapshot paths, and skips plan sections', () => {
  assert.deepEqual(parseLocator('a/b.mjs:12–30; `c/d.md#L4-L9`, e.json'), [
    { file: 'a/b.mjs', start: 12, end: 30 },
    { file: 'c/d.md', start: 4, end: 9 },
    { file: 'e.json', start: null, end: null },
  ]);
  assert.deepEqual(parseLocator('/work/ws/code-7/snapshot/src/x.mjs:3'), [{ file: 'src/x.mjs', start: 3, end: 3 }]);
  assert.deepEqual(parseLocator('./src/y.mjs:8:4.'), [{ file: 'src/y.mjs', start: 8, end: 8 }]);
  assert.deepEqual(parseLocator('Research, Decision 1; Steps 2'), []);
  assert.deepEqual(parseLocator('https://example.com/guide.md'), []);
  // A quoted whole item of a locator field is one path, also through bold, a root file with spaces or several dots, a
  // dot-prefixed folder, or a `#L` range.
  assert.deepEqual(parseLocator('`A - B.ts:9`'), [{ file: 'A - B.ts', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('`./A - B.ts:9`'), [{ file: 'A - B.ts', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('`A - B.test.ts:9`'), [{ file: 'A - B.test.ts', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('**`src/A - B.ts:9`**'), [{ file: 'src/A - B.ts', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('`.agents/skills/AGENTS.md:9`'), [{ file: '.agents/skills/AGENTS.md', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('`src/cache.mjs#L7`'), [{ file: 'src/cache.mjs', start: 7, end: 7 }]);
  // Scoring reads a padded quoted path without its padding.
  assert.deepEqual(parseLocator('` src/A - B.ts:9 `'), [{ file: 'src/A - B.ts', start: 9, end: 9 }]);
  // A matching underscore pair goes around a path; a file name keeps its own underscores.
  assert.deepEqual(parseLocator('_src/cache_key.ts_'), [{ file: 'src/cache_key.ts', start: null, end: null }]);
  assert.deepEqual(parseLocator('__init__.py'), [{ file: '__init__.py', start: null, end: null }]);
  // A code span keeps its underscores and stars: only prose loses its emphasis.
  assert.deepEqual(parseLocator('See `_cache.ts_`', false), [{ file: '_cache.ts_', start: null, end: null }]);
  assert.deepEqual(parseLocator('See `src/cache*.ts`', false), [{ file: 'src/cache*.ts', start: null, end: null }]);
  assert.deepEqual(parseLocator('See `cache.ts*`', false), [{ file: 'cache.ts*', start: null, end: null }]);
  assert.deepEqual(parseLocator('See `cache.*ts`', false), [{ file: 'cache.*ts', start: null, end: null }]);
  // Parentheses or brackets around a whole quoted item keep its path whole.
  assert.deepEqual(parseLocator('(`src/A - B.ts:9`)'), [{ file: 'src/A - B.ts', start: 9, end: 9 }]);
  assert.deepEqual(parseLocator('[`src/A - B.ts:9`], x.ts'), [
    { file: 'src/A - B.ts', start: 9, end: 9 },
    { file: 'x.ts', start: null, end: null },
  ]);
  // Emphasis and a balanced bracket pair that enclose a whole list, in either order, go before the list splits.
  const items = '`src/A - B.ts:9`, `src/C - D.ts:10`';
  const list = `(${items})`;
  for (const locator of [
    list,
    `**${list}**`,
    `__${list}__`,
    `***${list}***`,
    `**_${list}_**`,
    `__${items}__`,
    `(**${items}**)`,
  ]) {
    assert.deepEqual(parseLocator(locator), [
      { file: 'src/A - B.ts', start: 9, end: 9 },
      { file: 'src/C - D.ts', start: 10, end: 10 },
    ]);
  }
  // A literal underscore inside an unquoted path is no emphasis mark, so the list wrapper still goes.
  assert.deepEqual(parseLocator('__(`src/A - B.ts:9`, src/cache_key.ts:10)__'), [
    { file: 'src/A - B.ts', start: 9, end: 9 },
    { file: 'src/cache_key.ts', start: 10, end: 10 },
  ]);
  // A closing run can close more than one opener, and an opening run can split between pairs, as in CommonMark.
  assert.deepEqual(parseLocator('**`src/A - B.ts:9`, *src/cache_key.ts:10***'), [
    { file: 'src/A - B.ts', start: 9, end: 9 },
    { file: 'src/cache_key.ts', start: 10, end: 10 },
  ]);
  assert.deepEqual(parseLocator('***`src/A - B.ts:9`**, `src/C - D.ts:10`*'), [
    { file: 'src/A - B.ts', start: 9, end: 9 },
    { file: 'src/C - D.ts', start: 10, end: 10 },
  ]);
  // A backslash-escaped mark is literal, so it neither opens nor closes the list wrapper.
  for (const locator of [
    '**`src/A - B.ts:9`, `src/C - D.ts:10`, note\\***',
    '`src/A - B.ts:9`, `src/C - D.ts:10`, note\\*',
  ]) {
    assert.deepEqual(parseLocator(locator), [
      { file: 'src/A - B.ts', start: 9, end: 9 },
      { file: 'src/C - D.ts', start: 10, end: 10 },
    ]);
  }
  for (const locator of [
    '**`src/A - B.ts:9`, \\*note src/cache_key.ts:10**',
    '`src/A - B.ts:9`, \\*note src/cache_key.ts:10',
  ]) {
    assert.deepEqual(parseLocator(locator), [
      { file: 'src/A - B.ts', start: 9, end: 9 },
      { file: 'src/cache_key.ts', start: 10, end: 10 },
    ]);
  }
  // An item that loses its emphasis is read as one unquoted path before it is read word by word.
  for (const locator of ['`src/A - B.ts:9`, __src/cache.ts:10__', '`src/A - B.ts:9`, src/cache.ts:10']) {
    assert.deepEqual(parseLocator(locator), [
      { file: 'src/A - B.ts', start: 9, end: 9 },
      { file: 'src/cache.ts', start: 10, end: 10 },
    ]);
  }
  // The prose punctuation after a stripped item goes as after a plain word; a code span keeps it.
  for (const [plain, wrapped, file, line] of [
    ['src/cache.ts.', '**src/cache.ts.**', 'src/cache.ts', null],
    ['src/cache.ts:10!', '__src/cache.ts:10!__', 'src/cache.ts', 10],
  ]) {
    for (const locator of [`\`src/A - B.ts:9\`, ${plain}`, `\`src/A - B.ts:9\`, ${wrapped}`]) {
      assert.deepEqual(parseLocator(locator), [
        { file: 'src/A - B.ts', start: 9, end: 9 },
        { file, start: line, end: line },
      ]);
    }
  }
  assert.deepEqual(parseLocator('`src/A - B.ts:9`, `src/cache.ts.`'), [
    { file: 'src/A - B.ts', start: 9, end: 9 },
    { file: 'src/cache.ts.', start: null, end: null },
  ]);
  // Separately emphasized items enclose no list, and each keeps its quoted path.
  assert.deepEqual(parseLocator('**`src/x - y.ts`**, **`src/z.ts`**'), [
    { file: 'src/x - y.ts', start: null, end: null },
    { file: 'src/z.ts', start: null, end: null },
  ]);
  // A quoted item that the path grammar cannot match, here across a line separator, is read word by word.
  assert.deepEqual(parseLocator('` src/A\u2028B.ts:9 `'), [
    { file: 'src/A', start: null, end: null },
    { file: 'B.ts', start: 9, end: 9 },
  ]);
  // Continuation text is read word by word, the prose and each code span apart.
  assert.deepEqual(parseLocator('`cat src/b.ts`', false), [{ file: 'src/b.ts', start: null, end: null }]);
  assert.deepEqual(parseLocator('See `src/b.ts`!', false), [{ file: 'src/b.ts', start: null, end: null }]);
});
test('the findings and pairs commands pair the path of a continuation command span or quoted path, and no other file', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const cases = path.join(root, 'cases');
  const id = 'code-9';
  put(ws, `${id}/case.json`, { id, kind: 'code', split: 'dev' });
  put(ws, `${id}/C3/run-1/prompts/correctness.txt`, 'agent: review-bench-candidate-code\n\nReview.\n');
  put(
    ws,
    `${id}/C3/run-1/blocks/correctness.md`,
    [
      '### Code review round 1, lens correctness',
      '',
      'Code-review: fixes-required',
      '',
      '- [HIGH] Bug - src/a.ts:1 - The lock stays held - release it.',
      '  `cat src/b.ts`',
      '- [HIGH] Bug - src/a.ts:2 - The flag stays set - clear it.',
      '  See `src/b.ts`!',
      '',
    ].join('\n'),
  );
  const known = (key, locator) => ({
    id: key,
    locator,
    category: 'code',
    source: 'seeded',
    summary: `The seed breaks ${locator}.`,
    fix: `${id}.${key}.fix.patch`,
  });
  put(cases, `dev/${id}.json`, {
    id,
    kind: 'code',
    split: 'dev',
    known: [known('K1', 'src/b.ts:4'), known('K2', 'src/c.ts:4')],
  });
  const findings = scoreCli('findings', ws);
  assert.equal(findings.status, 0, findings.stderr);
  assert.deepEqual(
    readJson(path.join(ws, 'findings.json')).findings.map((finding) => finding.files.map((file) => file.file)),
    [
      ['src/a.ts', 'src/b.ts'],
      ['src/a.ts', 'src/b.ts'],
    ],
  );
  const pairs = scoreCli('pairs', ws, '--cases', cases);
  assert.equal(pairs.status, 0, pairs.stderr);
  const [run] = readJson(path.join(ws, 'pairs.json')).cases[0].runs;
  assert.deepEqual(run.pairs, [
    { finding: blindId(`${id}/C3/run-1/correctness#1`), known: 'K1' },
    { finding: blindId(`${id}/C3/run-1/correctness#2`), known: 'K1' },
  ]);
});
test('focus diffs classify test, prose, configuration, and production paths', () => {
  assert.deepEqual(focusesForPath('scripts/tests/unit/sync.test.mjs'), ['spec-and-tests']);
  assert.deepEqual(focusesForPath('src/parser.spec.mjs'), ['spec-and-tests']);
  assert.deepEqual(focusesForPath('docs/guide.md'), ['text-and-safety']);
  assert.deepEqual(focusesForPath('tests/fixtures/sample.md'), ['spec-and-tests', 'text-and-safety']);
  assert.deepEqual(focusesForPath('scripts/config/test-contracts.json'), ['correctness', 'spec-and-tests']);
  assert.deepEqual(focusesForPath('src/sync.mjs'), ['correctness']);
});
test('findings command writes stable ids, blind ids, and every block including missing ones', () => {
  const { ws } = workspace();
  const { removed, ...doc } = findingsCommand(ws);
  assert.deepEqual(readJson(path.join(ws, 'findings.json')), doc);
  // A first run has no previous findings.json, so it removes no judge answer.
  assert.deepEqual(removed, []);
  assert.deepEqual(
    doc.blocks.map(
      (block) => `${block.case}/${block.arm}/${block.run}/${block.reviewer} ${block.verdict} ${block.findings}`,
    ),
    [
      'code-7/B0/run-1/full fixes-required 1',
      'code-7/C3/run-1/correctness fixes-required 3',
      'code-7/C3/run-1/spec-and-tests fixes-required 1',
      'code-7/C3/run-1/text-and-safety unreadable 0',
      'code-7/C3/run-2/correctness fixes-required 3',
      'code-7/C3/run-2/spec-and-tests unreadable 0',
      'code-7/C3/run-2/text-and-safety missing 0',
      'plan-3/P0/run-1/plan repair 2',
    ],
  );
  assert.deepEqual(
    doc.findings.map((finding) => finding.id),
    [
      'code-7/B0/run-1/full#1',
      'code-7/C3/run-1/correctness#1',
      'code-7/C3/run-1/correctness#2',
      'code-7/C3/run-1/correctness#3',
      'code-7/C3/run-1/spec-and-tests#1',
      'code-7/C3/run-2/correctness#1',
      'code-7/C3/run-2/correctness#2',
      'code-7/C3/run-2/correctness#3',
      'plan-3/P0/run-1/plan#1',
      'plan-3/P0/run-1/plan#2',
    ],
  );
  for (const finding of doc.findings) {
    assert.equal(finding.blind, blindId(finding.id));
    assert.match(finding.blind, /^F-[0-9a-f]{10}$/);
  }
  assert.deepEqual(doc.findings[0].files, [{ file: 'src/sync.mjs', start: 41, end: 41 }]);
  assert.deepEqual(findingsCommand(ws), { ...doc, removed: [] });
});
test('the findings command keeps the plan type, severity, kind, and locator of a rated plan finding, also through marks', () => {
  const { ws } = workspace();
  put(
    ws,
    'plan-3/P0/run-1/blocks/plan.md',
    [
      '### Plan review round 3',
      '',
      'Plan-review: pass',
      '',
      '- **[LOW]** `research_gap` - Research (plan.md:10-14) - The cited interface was removed - cite the current interface.',
      '- [LOW] goal_fit - `_config.ts:9` - The default is wrong - fix it.',
      '- **[LOW] goal_fit -** Goal - The output is missing: `a*b`, "c" - add it (now).',
      '- [HIGH] goal_fit – Steps s1 – The step is missing – add it.',
      '- **[MEDIUM] research_gap** **-** Research - The claim is stale - update it.',
      '- [LOW] goal_fit `-` Steps s2 - The step order is wrong - swap them.',
      '- **[LOW] goal_fit - src/a.ts:9** - The default is wrong - fix it.',
      '- [LOW] goal_fit - `src/stamp_` - The stamp is wrong - fix it.',
      '- [LOW] goal_fit - Research, `A - B` - The split is wrong - fix it.',
      '- [LOW] goal_fit - `src/A - B.ts:9` - The path is wrong - fix it.',
      '',
    ].join('\n'),
  );
  // A code review that holds, quotes, or fences a rated plan line gets no finding from it, and an indented rated plan
  // line below a code finding is no part of that finding, but keeps it open for the indented line after it.
  put(
    ws,
    'code-7/C3/run-2/blocks/text-and-safety.md',
    [
      '### Code review round 1, lens text-and-safety',
      '',
      'Code-review: fixes-required',
      '',
      '> - [LOW] goal_fit - Goal - quoted - fix it.',
      '- [LOW] goal_fit - Goal - plain - fix it.',
      '',
      '```',
      '- [LOW] research_gap - Research - fenced - fix it.',
      '```',
      '',
      '- [HIGH] Bug - src/a.ts:1 - The lock stays held - release it.',
      '  - [LOW] goal_fit - src/b.ts:4 - an example plan finding - fix it.',
      '  Also at src/c.ts:7.',
      '',
    ].join('\n'),
  );
  const findings = scoreCli('findings', ws);
  assert.equal(findings.status, 0, findings.stderr);
  const written = readJson(path.join(ws, 'findings.json')).findings;
  assert.deepEqual(
    written
      .filter((finding) => finding.case === 'plan-3')
      .map(({ type, severity, category, locator, files, text }) => ({ type, severity, category, locator, files, text })),
    [
      {
        type: 'plan',
        severity: 'LOW',
        category: 'research_gap',
        locator: 'Research (plan.md:10-14)',
        files: [{ file: 'plan.md', start: 10, end: 14 }],
        text: 'The cited interface was removed - cite the current interface.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: '`_config.ts:9`',
        files: [{ file: '_config.ts', start: 9, end: 9 }],
        text: 'The default is wrong - fix it.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: 'Goal',
        files: [],
        text: 'The output is missing: `a*b`, "c" - add it (now).',
      },
      {
        type: 'plan',
        severity: 'HIGH',
        category: 'goal_fit',
        locator: 'Steps s1',
        files: [],
        text: 'The step is missing – add it.',
      },
      {
        type: 'plan',
        severity: 'MEDIUM',
        category: 'research_gap',
        locator: 'Research',
        files: [],
        text: 'The claim is stale - update it.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: 'Steps s2',
        files: [],
        text: 'The step order is wrong - swap them.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: 'src/a.ts:9**',
        files: [{ file: 'src/a.ts', start: 9, end: 9 }],
        text: 'The default is wrong - fix it.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: '`src/stamp_`',
        files: [{ file: 'src/stamp_', start: null, end: null }],
        text: 'The stamp is wrong - fix it.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: 'Research, `A - B`',
        files: [],
        text: 'The split is wrong - fix it.',
      },
      {
        type: 'plan',
        severity: 'LOW',
        category: 'goal_fit',
        locator: '`src/A - B.ts:9`',
        files: [{ file: 'src/A - B.ts', start: 9, end: 9 }],
        text: 'The path is wrong - fix it.',
      },
    ],
  );
  assert.deepEqual(
    written
      .filter((finding) => finding.id.startsWith('code-7/C3/run-2/text-and-safety#'))
      .map(({ type, severity, category, locator, files, text }) => ({ type, severity, category, locator, files, text })),
    [
      {
        type: 'code',
        severity: 'HIGH',
        category: 'Bug',
        locator: 'src/a.ts:1',
        files: [
          { file: 'src/a.ts', start: 1, end: 1 },
          { file: 'src/c.ts', start: 7, end: 7 },
        ],
        text: 'The lock stays held - release it. Also at src/c.ts:7.',
      },
    ],
  );
});
test('pairs keep code pairs that share a file and always keep plan pairs and pairs without a file', () => {
  const { ws, cases } = workspace();
  const { findings } = findingsCommand(ws);
  const idOf = new Map(findings.map((finding) => [finding.blind, finding.id]));
  const doc = pairsCommand(ws, cases);
  assert.deepEqual(readJson(path.join(ws, 'pairs.json')), doc);
  const pairs = doc.cases.flatMap((entry) =>
    entry.runs.flatMap((run) => run.pairs.map((pair) => `${idOf.get(pair.finding)} ${pair.known}`)),
  );
  assert.deepEqual(pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [
    'code-7/B0/run-1/full#1 D1',
    'code-7/B0/run-1/full#1 D3',
    'code-7/C3/run-1/correctness#1 D1',
    'code-7/C3/run-1/correctness#1 D3',
    'code-7/C3/run-1/correctness#2 D3',
    'code-7/C3/run-1/correctness#3 D1',
    'code-7/C3/run-1/correctness#3 D2',
    'code-7/C3/run-1/correctness#3 D3',
    'code-7/C3/run-1/spec-and-tests#1 D3',
    'code-7/C3/run-2/correctness#1 D1',
    'code-7/C3/run-2/correctness#1 D3',
    'code-7/C3/run-2/correctness#2 D3',
    'code-7/C3/run-2/correctness#3 D1',
    'code-7/C3/run-2/correctness#3 D2',
    'code-7/C3/run-2/correctness#3 D3',
    'plan-3/P0/run-1/plan#1 K1',
    'plan-3/P0/run-1/plan#1 K2',
    'plan-3/P0/run-1/plan#2 K1',
    'plan-3/P0/run-1/plan#2 K2',
  ]);
});
test('pairs.json gives the judge every finding and the held-out key but no arm, run, or reviewer names', () => {
  const { ws, cases } = workspace();
  findingsCommand(ws);
  const doc = pairsCommand(ws, cases);
  assert.deepEqual(
    doc.cases.map((entry) => [entry.case, entry.kind, entry.known, entry.runs.length]),
    [
      ['code-7', 'code', CODE_KNOWN, 3],
      ['plan-3', 'plan', PLAN_KEY, 1],
    ],
  );
  const runs = doc.cases.flatMap((entry) => entry.runs);
  assert.equal(runs.flatMap((run) => run.findings).length, 10);
  for (const run of runs) assert.match(run.run, /^R-[0-9a-f]{8}$/);
  const raw = fs.readFileSync(path.join(ws, 'pairs.json'), 'utf8');
  for (const name of ['B0', 'C3', 'P0', 'run-', 'correctness', 'spec-and-tests', 'text-and-safety']) {
    assert.equal(raw.includes(name), false, `pairs.json contains ${name}`);
  }
});
const byRun = (scores) => Object.fromEntries(scores.runs.map((run) => [`${run.arm}/${run.run}`, run]));
test('recall per run is the union over its reviewers, summarized by mean, median, min, and max', () => {
  const scores = scoreRuns(scoringFixture());
  const runs = byRun(scores);
  assert.deepEqual(Object.keys(runs), ['B0/run-1', 'C3/run-1', 'C3/run-2', 'C3/run-3', 'C3/run-4', 'C3/run-5']);
  assert.deepEqual(runs['C3/run-1'].found, ['D1', 'D2']);
  assert.equal(runs['C3/run-1'].recall, 2 / 3);
  assert.deepEqual(runs['C3/run-2'].found, ['D1', 'D2', 'D3']);
  assert.equal(runs['C3/run-2'].recall, 1);
  assert.deepEqual(runs['C3/run-3'].found, []);
  assert.equal(runs['C3/run-3'].recall, 0);
  assert.deepEqual(runs['C3/run-4'].found, []);
  assert.equal(runs['C3/run-4'].recall, 0);
  assert.deepEqual(runs['C3/run-5'].found, ['D1', 'D2', 'D3']);
  assert.equal(runs['C3/run-5'].recall, 1);
  // A blocked block and a missing block hold no review, so runs 2 and 3 of C3 are invalid and leave the summary.
  assert.deepEqual(
    scores.runs.map((run) => [`${run.arm}/${run.run}`, run.invalid]),
    [
      ['B0/run-1', []],
      ['C3/run-1', []],
      ['C3/run-2', ['correctness: no review (blocked)']],
      ['C3/run-3', ['text-and-safety: no review (missing)']],
      ['C3/run-4', []],
      ['C3/run-5', []],
    ],
  );
  const [b0, c3] = scores.summaries;
  assert.deepEqual([b0.arm, b0.runs, b0.known, b0.recall], ['B0', 1, 3, { mean: 0, median: 0, min: 0, max: 0 }]);
  // The summary covers runs 1, 4, and 5 of C3, with the recalls 2/3, 0, and 1.
  assert.deepEqual([c3.arm, c3.runs, c3.known], ['C3', 3, 3]);
  assert.deepEqual(c3.recall, { mean: (0 + 2 / 3 + 1) / 3, median: 2 / 3, min: 0, max: 1 });
});
test('findings without a match count as valid extras, wrong, unknown, or unjudged', () => {
  const scores = scoreRuns(scoringFixture());
  const counts = Object.fromEntries(
    scores.runs.map((run) => [`${run.arm}/${run.run}`, [run.validExtras, run.wrong, run.unknown, run.unjudged]]),
  );
  assert.deepEqual(counts, {
    'B0/run-1': [0, 0, 0, 0],
    'C3/run-1': [0, 0, 0, 0],
    'C3/run-2': [1, 1, 1, 1],
    'C3/run-3': [0, 1, 0, 0],
    'C3/run-4': [2, 0, 1, 0],
    'C3/run-5': [1, 2, 0, 0],
  });
  // The summary covers runs 1, 4, and 5 of C3, the valid runs: each count has another mean.
  const c3 = scores.summaries[1];
  assert.deepEqual([c3.validExtras, c3.wrong, c3.unknown], [1, 2 / 3, 1 / 3]);
});
test('run time is the slowest reviewer, tokens are the sum, and the round verdict is the worst block', () => {
  const scores = scoreRuns(scoringFixture());
  const runs = byRun(scores);
  assert.deepEqual(
    Object.values(runs).map((run) => [run.seconds, run.tokens, run.roundVerdict]),
    [
      [200, 9000, 'pass'],
      [140.5, 3500, 'fixes-required'],
      [90, null, 'blocked'],
      [null, null, 'incomplete'],
      [45, 800, 'fixes-required'],
      [300, 9000, 'fixes-required'],
    ],
  );
  assert.deepEqual(runs['C3/run-2'].verdicts, [
    { reviewer: 'correctness', verdict: 'blocked' },
    { reviewer: 'spec-and-tests', verdict: 'fixes-required' },
    { reviewer: 'text-and-safety', verdict: 'pass' },
  ]);
  // The summary covers runs 1, 4, and 5 of C3, the valid runs.
  assert.deepEqual(scores.summaries[1].seconds, { mean: (45 + 140.5 + 300) / 3, median: 140.5, min: 45, max: 300 });
  assert.deepEqual(scores.summaries[1].tokens, { mean: (800 + 3500 + 9000) / 3, median: 3500, min: 800, max: 9000 });
  assert.equal(roundVerdict(['pass', 'repair', 'pass']), 'repair');
  assert.equal(roundVerdict(['pass', 'unreadable']), 'incomplete');
  assert.equal(roundVerdict([]), 'incomplete');
});
test('an unknown pair with a missed known defect counts as unresolved, and the finding keeps its rating', () => {
  const scores = scoreRuns(judgedArm(CODE_KNOWN.slice(0, 1), [[{ matches: { D1: 'unknown' }, rating: 'valid' }]]));
  const [run] = scores.runs;
  assert.deepEqual(
    [run.recall, run.validExtras, run.unknown, run.unjudged, run.unresolved, run.unknownPairs],
    [0, 1, 0, 0, 1, 1],
  );
  assert.deepEqual([scores.summaries[0].unresolved, scores.summaries[0].unknownPairs], [1, 1]);
  const lines = renderReport(scores).split('\n');
  assert.ok(
    lines.includes(
      '| code-7 | C3 | run-1 | 0.00 | - | 1 | 0 | 0 | 0 | 1 | 1 | 1 | - | - | - | - | pass | correctness: pass |',
    ),
  );
});
test('an unknown pair with a known defect that the run found counts as an unknown pair, not as unresolved', () => {
  const scores = scoreRuns(
    judgedArm(CODE_KNOWN.slice(0, 1), [
      [{ matches: { D1: 'match' } }, { matches: { D1: 'unknown' }, rating: 'valid' }],
    ]),
  );
  const [run] = scores.runs;
  assert.deepEqual([run.recall, run.validExtras, run.unresolved, run.unknownPairs], [1, 1, 0, 1]);
  assert.deepEqual([scores.summaries[0].unresolved, scores.summaries[0].unknownPairs], [0, 1]);
  const lines = renderReport(scores).split('\n');
  assert.ok(
    lines.includes(
      '| code-7 | C3 | run-1 | 1.00 | D1 | 1 | 0 | 0 | 0 | 0 | 1 | 1 | - | - | - | - | pass | correctness: pass |',
    ),
  );
  assert.ok(lines.some((line) => line.includes('| Unresolved mean | Unknown pairs mean |')));
});
test('a finding that matches one known defect and has an unknown pair with a missed one leaves it unresolved', () => {
  const scores = scoreRuns(judgedArm(CODE_KNOWN.slice(0, 2), [[{ matches: { D1: 'match', D2: 'unknown' } }]]));
  const [run] = scores.runs;
  assert.deepEqual([run.found, run.recall, run.unresolved, run.unknownPairs], [['D1'], 0.5, 1, 1]);
});
test('an unknown pair with a known defect that another finding of the run matches is not unresolved', () => {
  const scores = scoreRuns(
    judgedArm(CODE_KNOWN.slice(0, 2), [
      [{ matches: { D1: 'match', D2: 'unknown' } }, { matches: { D2: 'match' } }],
      [{ matches: { D2: 'unknown' }, rating: 'wrong' }],
    ]),
  );
  const [first, second] = scores.runs;
  assert.deepEqual([first.found, first.unresolved, first.unknownPairs], [['D1', 'D2'], 0, 1]);
  assert.deepEqual([second.found, second.unresolved, second.unknownPairs], [[], 1, 1]);
  assert.deepEqual([scores.summaries[0].unresolved, scores.summaries[0].unknownPairs], [0.5, 1]);
});
// Plan #216, R71: each unknown answer is one unknown pair, also when two findings name the same missed defect.
test('two findings with unknown pairs of one missed known defect give two unknown pairs and one unresolved defect', () => {
  const scores = scoreRuns(
    judgedArm(CODE_KNOWN.slice(0, 2), [
      [
        { matches: { D1: 'match' } },
        { matches: { D2: 'unknown' }, rating: 'valid' },
        { matches: { D2: 'unknown' }, rating: 'wrong' },
      ],
    ]),
  );
  const [run] = scores.runs;
  assert.deepEqual([run.unknownPairs, run.unresolved], [2, 1]);
  const lines = renderReport(scores).split('\n');
  assert.ok(
    lines.includes(
      '| code-7 | C3 | run-1 | 0.50 | D1 | 1 | 1 | 0 | 0 | 1 | 2 | 1 | - | - | - | - | pass | correctness: pass |',
    ),
  );
});
// Plan #216, R70: a known-defect id can hold a space, so the score keeps the whole id of each answer.
test('a known-defect id with a space keeps its whole id in the found defects and in the unknown pairs', () => {
  const known = [
    { id: 'D1 first', title: 'First', locator: 'src/sync.mjs:1' },
    { id: 'D1 second', title: 'Second', locator: 'src/sync.mjs:2' },
  ];
  const scores = scoreRuns(
    judgedArm(known, [
      [
        { matches: { 'D1 first': 'match' } },
        { matches: { 'D1 first': 'unknown', 'D1 second': 'unknown' }, rating: 'valid' },
      ],
    ]),
  );
  const [run] = scores.runs;
  assert.deepEqual([run.found, run.recall, run.unresolved, run.unknownPairs], [['D1 first'], 0.5, 1, 2]);
});
// Plan #216, R63: a held-out reader reads only the report, so the report tells a valid extra that can repeat a known
// defect (an unknown pair of a valid extra) from an unknown pair of a finding that matched a known defect.
test('doubtful extras tell an unknown pair of a valid extra from an unknown pair of a matched finding', () => {
  const scores = scoreRuns(
    judgedArm(CODE_KNOWN.slice(0, 2), [
      [{ matches: { D1: 'match', D2: 'unknown' } }, { rating: 'valid' }, { matches: { D2: 'match' } }],
      [{ matches: { D1: 'match' } }, { matches: { D2: 'unknown' }, rating: 'valid' }, { matches: { D2: 'match' } }],
    ]),
  );
  assert.deepEqual(
    scores.runs.map((run) => [run.validExtras, run.unknownPairs, run.doubtfulExtras]),
    [
      [1, 1, 0],
      [1, 1, 1],
    ],
  );
  const lines = renderReport(scores).split('\n');
  for (const [run, doubtful] of [
    ['run-1', 0],
    ['run-2', 1],
  ]) {
    const row = `| code-7 | C3 | ${run} | 1.00 | D1, D2 | 1 | 0 | 0 | 0 | 0 | 1 | ${doubtful} | - | - | - | - | pass | correctness: pass |`;
    assert.ok(lines.includes(row), `the report lacks ${row}`);
  }
  const summary =
    '| code-7 | C3 | 2 | 2 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 0.00 | 0.00 | 0.00 | 1.00 | 0.50 | 0.00 | - | - | - | - | - | - | - |';
  assert.ok(lines.includes(summary), `the report lacks ${summary}`);
});
// Plan #216, R66: only a run with a configuration must prove it with transcript facts, and the legend says so. Plan
// #399, T3: a run without a configuration must still show the omp version of its transcripts, or it leaves the
// comparison.
test('the report legend names the reason of a run without version evidence', () => {
  const fixture = scoringFixture();
  // A run without a configuration whose transcripts gave only the omp version stays valid.
  assert.ok(scoreRuns(fixture).runs.some((run) => run.config === null && run.invalid.length === 0));
  for (const entry of Object.values(fixture.metas['code-7/B0/run-1'].reviewers)) delete entry.ompVersion;
  const scores = scoreRuns(fixture);
  const unproven = scores.runs.find((run) => run.arm === 'B0');
  assert.deepEqual(unproven.invalid, ['no omp version evidence; run score.mjs transcripts again']);
  const legend = renderReport(scores)
    .split('\n')
    .find((line) => line.startsWith('The Runs table lists every run.'));
  assert.ok(
    legend.includes(
      'runs with a configuration whose reviewer or fixer has no transcript facts or no served assistant message',
    ),
    legend,
  );
  assert.ok(legend.includes('loops with a configuration and a fixer but without a fixer setting'), legend);
  assert.ok(legend.includes('runs without a configuration whose transcripts name no omp version'), legend);
  // Code review round 1 of plan #216: a revived reviewer or fixer makes every run invalid, also without a
  // configuration, and the legend says so.
  assert.ok(legend.includes('runs with a reviewer or a fixer whose transcript shows a revived agent'), legend);
});
test('the summary gives the median and the range of seconds and tokens, so one slow run does not move the median', () => {
  const costs = [
    { seconds: 100, tokens: 10 },
    { seconds: 100, tokens: 10 },
    { seconds: 400, tokens: 40 },
  ];
  const scores = scoreRuns(judgedArm(CODE_KNOWN, [[], [], []], costs));
  const [summary] = scores.summaries;
  assert.deepEqual(summary.seconds, { mean: 200, median: 100, min: 100, max: 400 });
  assert.deepEqual(summary.tokens, { mean: 20, median: 10, min: 10, max: 40 });
  const report = renderReport(scores);
  assert.ok(
    report.includes('| Seconds median | Seconds min | Seconds max | Tokens median | Tokens min | Tokens max |'),
  );
  assert.ok(report.includes('| 0.00 | - | 100.0 | 100.0 | 400.0 | 10 | 10 | 40 |'));
  const open = scoreRuns(judgedArm(CODE_KNOWN, [[], []], [{ seconds: 50, tokens: null }]));
  assert.deepEqual(open.summaries[0].seconds, { mean: 50, median: 50, min: 50, max: 50 });
  assert.deepEqual(open.summaries[0].tokens, { mean: null, median: null, min: null, max: null });
});
test('report.md lists known-defect ids and no defect text', () => {
  const { ws, cases } = workspace();
  const { findings } = findingsCommand(ws);
  const pairs = pairsCommand(ws, cases);
  const blind = Object.fromEntries(findings.map((finding) => [finding.id, finding.blind]));
  const matches = [
    { finding: blind['code-7/B0/run-1/full#1'], known: 'D1', verdict: 'match', reason: 'Same lock.' },
    { finding: blind['code-7/C3/run-1/correctness#1'], known: 'D1', verdict: 'match', reason: 'Same lock.' },
    { finding: blind['code-7/C3/run-1/correctness#3'], known: 'D2', verdict: 'match', reason: 'Same retry.' },
    { finding: blind['plan-3/P0/run-1/plan#1'], known: 'K1', verdict: 'match', reason: 'Same step.' },
  ];
  // The judge answers every candidate pair, so each other candidate pair gets the answer `no`.
  const answered = new Set(matches.map((entry) => `${entry.finding} ${entry.known}`));
  for (const pair of pairs.cases.flatMap((entry) => entry.runs.flatMap((run) => run.pairs))) {
    if (!answered.has(`${pair.finding} ${pair.known}`))
      matches.push({ ...pair, verdict: 'no', reason: 'Other cause.' });
  }
  put(ws, 'judgments.json', {
    matches,
    // The report stops on a finding with neither a match nor an adjudication, so each such finding gets a rating.
    adjudications: [
      { finding: blind['code-7/C3/run-1/spec-and-tests#1'], rating: 'valid', reason: 'The check is weak.' },
      { finding: blind['code-7/C3/run-1/correctness#2'], rating: 'wrong', reason: 'The index is cached.' },
      { finding: blind['code-7/C3/run-2/correctness#1'], rating: 'valid', reason: 'Read the snapshot.' },
      { finding: blind['code-7/C3/run-2/correctness#2'], rating: 'wrong', reason: 'Read the snapshot.' },
      { finding: blind['code-7/C3/run-2/correctness#3'], rating: 'unknown', reason: 'Read the snapshot.' },
      { finding: blind['plan-3/P0/run-1/plan#2'], rating: 'valid', reason: 'Read the plan.' },
    ],
  });
  put(ws, 'code-7/B0/run-1/meta.json', { reviewers: { full: { seconds: 61.5, tokens: 4200, ompVersion: VERIFIED_OMP } } });
  reportCommand(ws);
  const report = fs.readFileSync(path.join(ws, 'report.md'), 'utf8');
  const lines = report.split('\n');
  for (const expected of [
    '| code-7 | B0 | 1 | 3 | 0.33 | 0.33 | 0.33 | 0.33 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | - | 61.5 | 61.5 | 61.5 | 4200 | 4200 | 4200 |',
    '| code-7 | B0 | run-1 | 0.33 | D1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | - | 61.5 | 4200 | fixes-required | full: fixes-required |',
    '| code-7 | C3 | run-1 | 0.67 | D1, D2 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | - | - | - | - | incomplete | correctness: fixes-required, spec-and-tests: fixes-required, text-and-safety: unreadable |',
    '| code-7 | C3 | run-2 | 0.00 | - | 1 | 1 | 1 | 0 | 0 | 0 | 0 | - | - | - | - | incomplete | correctness: fixes-required, spec-and-tests: unreadable, text-and-safety: missing |',
    '| plan-3 | P0 | run-1 | 0.50 | K1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | - | - | - | repair | plan: repair |',
  ]) {
    assert.ok(lines.includes(expected), `report.md lacks ${expected}`);
  }
  for (const text of [...CODE_KNOWN, ...PLAN_KEY].map((item) => item.title).concat(['timeout', 'export command'])) {
    assert.equal(report.includes(text), false, `report.md contains ${text}`);
  }
  assert.equal(renderReport(scoreRuns(scoringFixture())).includes('Lock stays held'), false);
});
test('report refuses judgments with unknown ids or conflicting answers', () => {
  const fixture = scoringFixture();
  const [first] = fixture.findings.findings;
  const withMatches = (matches) => ({ ...fixture, judgments: { matches, adjudications: [] } });
  assert.throws(
    () => scoreRuns(withMatches([{ finding: 'F-0000000000', known: 'D1', verdict: 'match' }])),
    /unknown finding F-0000000000/,
  );
  assert.throws(
    () => scoreRuns(withMatches([{ finding: first.blind, known: 'K9', verdict: 'match' }])),
    /not a known defect/,
  );
  assert.throws(
    () =>
      scoreRuns(
        withMatches([
          { finding: first.blind, known: 'D1', verdict: 'match' },
          { finding: first.blind, known: 'D1', verdict: 'no' },
        ]),
      ),
    /two different answers/,
  );
  assert.throws(
    () =>
      scoreRuns({ ...fixture, judgments: { matches: [], adjudications: [{ finding: first.blind, rating: 'maybe' }] } }),
    /rating maybe/,
  );
});
test('report refuses judgments that skip a candidate pair and names the missing pairs', () => {
  const withCandidates = (fixture) => {
    const pairs = fixture.findings.findings.map((finding) => ({ finding: finding.blind, known: 'D1' }));
    fixture.pairs.cases[0].runs = [{ run: 'R-00000000', findings: [], pairs }];
    return fixture;
  };
  const one = withCandidates(judgedArm(CODE_KNOWN.slice(0, 1), [[{ rating: 'valid' }]]));
  const [finding] = one.findings.findings;
  assert.throws(() => scoreRuns(one), new RegExp(`no match answer for 1 candidate pairs .*${finding.blind} and D1$`));
  const answered = withCandidates(judgedArm(CODE_KNOWN.slice(0, 1), [[{ matches: { D1: 'no' }, rating: 'valid' }]]));
  assert.equal(scoreRuns(answered).runs[0].validExtras, 1);
  const many = withCandidates(judgedArm(CODE_KNOWN.slice(0, 1), [Array.from({ length: 12 }, () => ({}))]));
  assert.throws(() => scoreRuns(many), /no match answer for 12 candidate pairs .*, and 2 more$/);
});
test('summarize takes the middle pair for an even count and gives nulls without values', () => {
  assert.deepEqual(summarize([4, 1, 3, 2]), { mean: 2.5, median: 2.5, min: 1, max: 4 });
  assert.deepEqual(summarize([5, null, 1, 3]), { mean: 3, median: 3, min: 1, max: 5 });
  assert.deepEqual(summarize([null]), { mean: null, median: null, min: null, max: null });
});
test('transcript reader measures first user to last assistant message and sums tokens', () => {
  const lines = [
    { type: 'session', timestamp: '2026-01-01T00:00:00.000Z' },
    { type: 'message', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user' } },
    {
      type: 'message',
      timestamp: '2026-01-01T00:00:05.000Z',
      message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5 } },
    },
    { type: 'message', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'toolResult' } },
    { type: 'model_usage', timestamp: '2026-01-01T00:00:07.000Z', usage: { input: 999, output: 999 } },
    {
      type: 'message',
      timestamp: '2026-01-01T00:01:31.260Z',
      message: { role: 'assistant', usage: { input: 200, output: 20, cacheRead: 150 } },
    },
  ];
  const text = lines.map((entry) => JSON.stringify(entry)).join('\n');
  // 90.26 s rounds up to 90.3; truncation would give 90.2.
  assert.deepEqual(parseTranscript(score.transcriptEntries(`${text}\n`)), { seconds: 90.3, tokens: 535 });
  const half = score.transcriptEntries(JSON.stringify(lines[1]), 'half.jsonl');
  assert.throws(() => parseTranscript(half, 'half.jsonl'), /half\.jsonl has no timestamped/);
  assert.throws(() => score.transcriptEntries('{"type":', 'cut.jsonl'), /cut\.jsonl line 1 is not JSON/);
});
test('pickTranscript finds nested and repeated transcripts and refuses ties', () => {
  const files = [
    '/s/Code7C3R1Correctness.jsonl',
    '/s/Code7C3R1Correctness-2.jsonl',
    '/s/Code7C3R1Correctness.md',
    '/s/XCode7C3R1Full.jsonl',
    '/s/Parent/Parent.Code7C3R1Full.jsonl',
  ];
  const belongs = () => true;
  assert.equal(pickTranscript(files, 'Code7C3R1Correctness', belongs), '/s/Code7C3R1Correctness-2.jsonl');
  assert.equal(pickTranscript(files, 'Code7C3R1Full', belongs), '/s/Parent/Parent.Code7C3R1Full.jsonl');
  assert.equal(pickTranscript(files, 'Code7C3R2Full', belongs), undefined);
  assert.throws(
    () => pickTranscript(['/a/Name.jsonl', '/b/P.Name.jsonl'], 'Name', belongs),
    /more than one transcript for Name/,
  );
});
test('transcripts command fills meta files by dispatch name and keeps other fields', () => {
  const { ws } = workspace();
  const sessions = path.join(path.dirname(ws), 'sessions');
  // An omp 19 transcript at the effort low without a service tier, of the agent of the C3 prompts.
  const transcript = (seconds, input) =>
    jsonl([
      sessionRecord(),
      { type: 'model_change', timestamp: isoAt(0), model: MODEL },
      { type: 'thinking_level_change', timestamp: isoAt(0), thinkingLevel: 'low' },
      { type: 'session_init', timestamp: isoAt(0), agent: 'review-bench-candidate-code' },
      { type: 'message', timestamp: isoAt(0), message: taskMessage(path.join(ws, 'code-7')) },
      assistantLine(seconds, 'openai-codex', 'gpt-6.1-sol', null, { input, output: 1 }),
    ]);
  put(sessions, 'Code7C3R1Correctness.jsonl', transcript(30, 99));
  put(sessions, 'Code7C3R1SpecAndTests.jsonl', transcript(10, 9));
  put(sessions, 'Code7C3R1SpecAndTests-2.jsonl', transcript(40, 199));
  put(sessions, 'Lead/Lead.Code7C3R1TextAndSafety.jsonl', transcript(50, 299));
  put(ws, 'code-7/C3/run-1/meta.json', {
    note: 'kept',
    reviewers: { correctness: { seconds: 1, tokens: 1, model: 'm' } },
  });
  assert.throws(() => transcriptsCommand(ws, sessions), /no transcript .*Code7B0R1Full.*Plan3P0R1Plan/);
  // These transcripts name no tier: the facts hold the tier null, one message of the model at the effort low, and the
  // omp version of the records.
  const facts = {
    requestedTier: null,
    messages: [{ model: MODEL, effort: 'low', servedTier: null }],
    sideCalls: [],
    ompVersion: VERIFIED_OMP,
  };
  assert.deepEqual(readJson(path.join(ws, 'code-7/C3/run-1/meta.json')), {
    note: 'kept',
    reviewers: {
      correctness: { seconds: 30, tokens: 100, model: 'm', ...facts },
      'spec-and-tests': { seconds: 40, tokens: 200, ...facts },
      'text-and-safety': { seconds: 50, tokens: 300, ...facts },
    },
  });
  assert.equal(fs.existsSync(path.join(ws, 'code-7/B0/run-1/meta.json')), false);
  // A transcript without the records and fields of omp.mjs TRANSCRIPT_RECORDS stops the command before it writes, and
  // the message names each missing record and field.
  const bare = jsonl([
    { type: 'message', timestamp: isoAt(0), message: taskMessage(path.join(ws, 'code-7')) },
    { type: 'message', timestamp: isoAt(9), message: { role: 'assistant', usage: { input: 5, output: 1 } } },
  ]);
  put(sessions, 'Code7C3R1Correctness-3.jsonl', bare);
  const before = readText(path.join(ws, 'code-7/C3/run-1/meta.json'));
  assert.throws(
    () => transcriptsCommand(ws, sessions),
    /Code7C3R1Correctness-3\.jsonl does not have the transcript shape of scripts\/omp\.mjs: it has no session record; it has no model_change record; it has no thinking_level_change record; assistant\.message\.provider is missing; assistant\.message\.model is missing; assistant\.message\.usage\.cacheRead is missing; assistant\.message\.usage\.cacheWrite is missing\./,
  );
  assert.equal(readText(path.join(ws, 'code-7/C3/run-1/meta.json')), before);
});
test('transcripts command keeps same-name dispatches of two workspaces separate in one session', () => {
  const root = scratch();
  const sessions = path.join(root, 'sessions');
  const earlier = path.join(root, 'ws');
  const later = path.join(root, 'ws-later');
  const roundDir = path.join('code-7', 'C1-low', 'run-1', 'round-1');
  const reviewerName = 'Code7C1LowR1K1Full';
  const fixerName = 'Code7C1LowR1K1Fixer1';
  const transcript = (ws, seconds, fixer = false) => {
    const caseDir = path.join(ws, 'code-7');
    const target = path.join(ws, roundDir, ...(fixer ? ['fixer'] : []), 'snapshot', 'src', 'sync.mjs');
    return toolTranscript(caseDir, seconds, [['read', { path: target }]], fixer ? 'review-bench-fixer' : undefined)
      .split('\n')
      .map((line) => {
        const entry = JSON.parse(line);
        if (entry.type === 'session_init') entry.padding = 'x'.repeat(70 * 1024);
        // omp can store a task as a string or as text parts.
        if (entry.message?.role === 'user' && ws === earlier)
          entry.message.content = taskMessage(caseDir).content[0].text;
        return JSON.stringify(entry);
      })
      .join('\n');
  };
  for (const ws of [earlier, later]) {
    put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
    put(ws, 'code-7/full.diff', '');
    put(ws, path.join(roundDir, 'prompts/full.txt'), 'agent: review-bench-candidate-code-low\n\nReview.\n');
    put(ws, path.join(roundDir, 'fixer/fixer-1.txt'), 'agent: review-bench-fixer\n\nRepair.\n');
  }
  put(sessions, `${reviewerName}.jsonl`, transcript(earlier, 10));
  put(sessions, `${reviewerName}-2.jsonl`, transcript(earlier, 20));
  put(sessions, `${reviewerName}-3.jsonl`, transcript(later, 30));
  put(sessions, `Lead/Lead.${fixerName}.jsonl`, transcript(earlier, 40, true));
  put(sessions, `Lead/Lead.${fixerName}-2.jsonl`, transcript(later, 50, true));
  // A later user message cannot claim a transcript for a workspace. The lookup must stop at the first user message,
  // and must not parse the rest of a rejected candidate.
  put(
    sessions,
    `${reviewerName}-9.jsonl`,
    `${[
      { type: 'session_init', task: taskMessage(path.join(earlier, 'code-7')).content[0].text },
      { type: 'message', message: taskMessage(path.join(root, 'other', 'code-7')) },
      { type: 'message', message: taskMessage(path.join(earlier, 'code-7')) },
      { type: 'message', message: taskMessage(path.join(later, 'code-7')) },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n')}\nnot JSON\n`,
  );
  for (const [ws, reviewerSeconds, fixerSeconds] of [
    [earlier, 20, 40],
    [later, 30, 50],
  ]) {
    assert.deepEqual(transcriptsCommand(ws, sessions), [reviewerName, fixerName]);
    const meta = readJson(path.join(ws, roundDir, 'meta.json'));
    assert.equal(meta.reviewers.full.seconds, reviewerSeconds);
    assert.deepEqual(meta.reviewers.full.readScope, { outside: [] });
    assert.equal(meta.fixer.seconds, fixerSeconds);
  }
  // The transcript of the earlier workspace is not a substitute for a missing transcript of the later one.
  fs.rmSync(path.join(sessions, `Lead/Lead.${fixerName}-2.jsonl`));
  assert.throws(() => transcriptsCommand(later, sessions), /no transcript .*Code7C1LowR1K1Fixer1/);
});
test('names command gives one dispatch name per prompt', () => {
  const { ws } = workspace();
  const names = namesCommand(ws);
  assert.equal(names.length, 8);
  assert.deepEqual(names[0], {
    prompt: path.join('code-7', 'B0', 'run-1', 'prompts', 'full.txt'),
    name: 'Code7B0R1Full',
  });
  assert.equal(new Set(names.map((entry) => entry.name)).size, names.length);
  assert.equal(dispatchName('code-delta-96', 'Cd', 'run-12', 'spec-and-tests'), 'CodeDelta96CdR12SpecAndTests');
});
test('dispatch names that collide stop the names and transcripts commands', () => {
  const reviewer = (caseId) => ({ caseId, arm: 'C3', run: 'run-1', reviewer: 'correctness' });
  assert.deepEqual(
    dispatchNames([reviewer('code-7'), reviewer('code-8')]).map((entry) => entry.name),
    ['Code7C3R1Correctness', 'Code8C3R1Correctness'],
  );
  const collision = /code-7\/C3\/run-1\/correctness and code_7\/C3\/run-1\/correctness both give Code7C3R1Correctness/;
  assert.throws(() => dispatchNames([reviewer('code-7'), reviewer('code_7')]), collision);
  const { ws } = workspace();
  put(ws, 'code_7/case.json', { id: 'code_7', kind: 'code', split: 'dev' });
  put(ws, 'code_7/B0/run-1/prompts/full.txt', 'agent: review-bench-baseline-code\n\nReview.\n');
  const sessions = path.join(path.dirname(ws), 'sessions');
  // A readable transcript, so only the name check keeps the command from writing meta.json.
  const message = (role, second) => ({
    type: 'message',
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    message: { role, usage: { input: 5, output: 1 } },
  });
  const lines = [message('user', 0), message('assistant', 9)].map((entry) => JSON.stringify(entry));
  put(sessions, 'Code7B0R1Full.jsonl', lines.join('\n'));
  const fullCollision = /code-7\/B0\/run-1\/full and code_7\/B0\/run-1\/full both give Code7B0R1Full/;
  assert.throws(() => namesCommand(ws), fullCollision);
  assert.throws(() => transcriptsCommand(ws, sessions), fullCollision);
  assert.equal(fs.existsSync(path.join(ws, 'code-7/B0/run-1/meta.json')), false);
});
// Plan #100 step 2: API note for the tests below. They read the new exports through `score`.
//
// New exports of score.mjs:
// - transcriptFacts(entries) -> { requestedTier, messages, sideCalls }, for the records `entries` of a transcript
//   (transcriptEntries(text, source); each reader of a transcript takes its records, plan #216)
//   requestedTier: `serviceTier.openai` of the last `service_tier_change`, else null.
//   messages: one { model, effort, servedTier } per assistant message, in transcript order. model is
//   `<provider>/<model>` (`<model>` without a provider, null without a model). effort is the `thinkingLevel` of the
//   last `thinking_level_change` before the message, else null. servedTier is `message.serviceTier`, else null. A
//   message with `stopReason: 'error'` and no `serviceTier` (a failed request) also gets `failed: true`.
//   sideCalls: one { model, purpose, tokens } per `model_usage` record. tokens adds input, cacheRead, cacheWrite,
//   and output, as for assistant messages.
// - pairedBootstrap(cases, { seed = 1, resamples = 10000, level = 0.9 } = {})
//   -> { estimate, low, high, cases: <count>, resamples }
//   cases: one { value, reference, weight = 1 } per case; other fields stay unread. The statistic of a set of cases
//   is sum(value - reference) / sum(weight). estimate is the statistic of all cases. A resample draws as many cases
//   as there are, with replacement. low and high are the (1 - level) / 2 and (1 + level) / 2 quantiles of the
//   resampled statistics. A seeded generator in score.mjs draws; Math.random stays unused. With no cases,
//   estimate, low, and high are null.
// - judgeAgreement(judgments, second) -> { answers, agreed, rate }
//   Each answer of `second` (a match by finding and known id, an adjudication by finding) is compared with the same
//   answer of `judgments`. rate is agreed / answers, or null with no answers. An answer that `judgments` does not
//   give fails: `judgments-second.json answers <finding> and <known>, which judgments.json does not answer`, or
//   `... answers <finding>, which judgments.json does not answer` for an adjudication.
//
// Changed exports:
// - parseTranscript(entries, source, model): with `model`, seconds run from the first user message to the last
//   assistant message of `model` or failed request, and tokens add only the messages of `model`. With no such
//   message, the result is { seconds: null, tokens: 0 }. Without `model`, the result does not change.
// - transcriptsCommand writes { ...parseTranscript(entries, file, meta.config?.model), ...transcriptFacts(entries) }
//   into meta.reviewers[reviewer]. The existing test 'transcripts command fills meta files ...' then gets these
//   fields in each reviewer entry.
// - Rounds: a run folder can hold `round-<r>/` folders, each with prompts/, blocks/, and meta.json. The blocks and
//   findings of such a run have `round: <r>`, and a finding id is `<case>/<arm>/<run>/round-<r>/<reviewer>#<n>`.
//   scoreRuns reads its meta at metas['<case>/<arm>/<run>/round-<r>']. A run without round folders is round 1: no
//   `round` field, and its ids and meta key do not change. Dispatch names of round folders are for step 3.
// - pairs.json: each case entry gets the `split` of its case.json. scoreRuns takes the case group from it.
// - scoreRuns: each run gets `config` (meta.config of the run, or of its round 1, else null), `invalid` (a list of
//   reasons; empty for a valid run), `loop` (true when the run has round folders), and `rounds`: one { round, mode,
//   seconds, tokens, found, verdict, fixer } per round, in order. mode is meta.mode; seconds is the slowest
//   reviewer; tokens is the sum; found lists the known ids that the round matched; verdict is roundVerdict of its
//   blocks; fixer is true when meta.fixer is set. The run's seconds and tokens are sums over its rounds; found,
//   recall, and the finding counts cover all rounds; verdicts and roundVerdict are those of the last round.
//   Summaries leave out invalid runs.
// - Invalid run: every run is checked for reads outside its inputs, and a run with `config` is also checked against
//   its configuration, and its loop fixers against `fixerConfig`. Each reviewer or fixer entry can give these reasons:
//   `<reviewer>: read outside its inputs: <targets>` when readScope.outside is not empty (every run);
//   `<agent>: model <m>, not <setting.model>` for each other model of the messages that are not failed requests;
//   `<agent>: effort <e>, not <setting.effort>` for each other effort of the messages of setting.model;
//   `<agent>: served tier <t>, not <setting.tier>` for each other served tier of the messages of setting.model that
//   are not failed requests, when setting.tier is not null;
//   `<agent>: no transcript facts` when the entry has no `messages`, and `<agent>: no served assistant message` when
//   every message is a failed request; `round-<r>/<fixer>: no fixer setting` for a fixer entry without
//   `fixerConfig`. These reasons need `config`. In a run with round folders, <reviewer> is `round-<r>/<reviewer>`,
//   and a fixer is `round-<r>/fixer-1`. A round whose meta.json has a non-empty `fix.extras` or `fixedByFixer` and
//   no `fixer.agents` entry counts as the fixer entry `fixer-1` without `messages`, so it gives
//   `round-<r>/fixer-1: no transcript facts` (or `no fixer setting` without `fixerConfig`).
//   A reviewer block whose verdict is `missing`, `unreadable`, or `blocked` holds no review, so it makes its run
//   invalid (every run) with `<reviewer>: no review (<verdict>)`, before the other reasons of that reviewer.
// - renderReport(scores, { configs, reference } = {}) keeps the Summary and Runs tables and adds:
//   `## Invalid runs`, only when there is an invalid run: one line `- <case>/<arm>/<run>: <reasons joined by "; ">`
//   per invalid run;
//   `## Configurations: <split>`: one section per case group, in name order, from the valid runs with a config of
//   the columns (a case without `split` is in the group `-`). The columns are `configs` in that order (default: the
//   config names in run order). A section holds `### Decision: <split>` over all its runs, `### Code loops: <split>`
//   over its loop runs, and `### Single reviews: <split>` over its other runs; a table without runs is left out.
//   `reference` is the base of the interval rows; a table of two or more columns needs it, and the results never
//   pick it. The test 'the configuration table ...' gives every row; the rows are defined above it;
//   `## Judge agreement`, only when scores.agreement is set, with the line
//   `The second judge agreed with <agreed> of <answers> answers (<rate with 2 decimals>).`
// - reportCommand(ws, { keys, configs } = {}) returns the scores as today and also stops before it writes report.md:
//   when a finding has no `match` answer and no adjudication: `judgments.json has no match and no adjudication for
//   <n> findings: <blind ids>` (the first 10 in findings.json order, then `, and <n> more`). The existing test
//   'report.md lists known-defect ids and no defect text' then needs an adjudication for each finding that it leaves
//   unjudged;
//   with `keys`, when the known ids of a case in pairs.json differ from its key file in `keys` for a case that has a
//   key there: `pairs.json is out of date for <case>: ...; run score.mjs pairs again`.
//   It reads `<ws>/judgments-second.json` when it exists and gives renderReport `agreement: judgeAgreement(...)`.
// - pairsCommand(ws, casesDir, { keys } = {}) and readKnown(casesDir, caseId, split, keys): with `keys`, a case
//   without inline `known` reads `<keys>/<case>.key.json` and never the key file next to the case file. A missing
//   key fails with `<key file> is missing and <case file> has no known defects`, as today. A key file holds a list,
//   or { known: [...] }; known defects that are not a list of items with a string id fail with `the known defects
//   of <caseId> must be a list of items with a string id`. readKnown, `report --keys`, and the loop command of step 3
//   read key files only through one private reader.
// - main: `pairs <ws> --cases <dir> [--keys <dir>]` and `report <ws> [--keys <dir>] [--configs <name,...>]`.

// The effort changes before the first assistant message are setup: every message shows the last of them. The requested
// tier is the tier of the family of the model of the last model_change (omp.mjs TIER_FAMILIES): the usage fallback
// moves the session to an Anthropic model, and the session requested no Anthropic tier.
const FALLBACK_FACTS = {
  requestedTier: null,
  messages: [
    { model: MODEL, effort: 'xhigh', servedTier: 'priority' },
    { model: MODEL, effort: 'xhigh', servedTier: 'priority' },
    { model: 'anthropic/claude-opus-5-5', effort: 'xhigh', servedTier: null },
  ],
  sideCalls: [{ model: 'openai-codex/gpt-6-luna', purpose: 'title', tokens: 362 }],
  ompVersion: VERIFIED_OMP,
};
const EXTRA_ROUND = `### Code review round 2

Code-review: fixes-required

## Standards

- [LOW] Clarity - src/sync.mjs:1 - The export name does not say what the lock guards - rename it.

## Spec

None.
`;
test('transcript facts give the model, effort, and served tier of each message and the last requested tier', () => {
  const text = `${jsonl(FALLBACK_TRANSCRIPT)}\n`;
  const entries = score.transcriptEntries(text, 'fallback.jsonl');
  assert.deepEqual(score.transcriptFacts(entries), FALLBACK_FACTS);
  // Without the model change of the fallback, the session stays on the OpenAI model, and the last OpenAI request
  // counts.
  const withoutFallback = FALLBACK_TRANSCRIPT.filter((entry) => entry.type !== 'model_change' || entry.model === MODEL);
  assert.equal(score.transcriptFacts(score.transcriptEntries(jsonl(withoutFallback))).requestedTier, 'priority');
  // Time and tokens count only the configured model: the side call and the fallback message stay out.
  assert.deepEqual(parseTranscript(entries, 'fallback.jsonl', MODEL), { seconds: 30, tokens: 535 });
  assert.deepEqual(parseTranscript(entries, 'fallback.jsonl'), { seconds: 90, tokens: 1635 });
  const fallbackOnly = jsonl(FALLBACK_TRANSCRIPT.filter((entry) => entry.message?.model !== 'gpt-6.1-sol'));
  assert.deepEqual(parseTranscript(score.transcriptEntries(fallbackOnly), 'fallback.jsonl', MODEL), {
    seconds: null,
    tokens: 0,
  });
  const bare = jsonl([
    { type: 'message', timestamp: isoAt(0), message: { role: 'user' } },
    { type: 'message', timestamp: isoAt(4), message: { role: 'assistant', usage: { input: 1 } } },
  ]);
  assert.deepEqual(score.transcriptFacts(score.transcriptEntries(bare, 'bare.jsonl')), {
    requestedTier: null,
    messages: [{ model: null, effort: null, servedTier: null }],
    sideCalls: [],
    ompVersion: VERIFIED_OMP,
  });
});
test('transcripts command writes the facts and the time and tokens of the configured model', () => {
  const root = scratch();
  const ws = path.join(root, 'ws');
  const sessions = path.join(root, 'sessions');
  const config = CONFIGS['xhigh-fast'];
  put(ws, 'code-7/case.json', { id: 'code-7', kind: 'code', split: 'dev' });
  put(ws, 'code-7/C1-xhigh-fast/run-1/prompts/full.txt', 'agent: review-bench-candidate-code-xhigh-fast\n\nReview.\n');
  put(ws, 'code-7/C1-xhigh-fast/run-1/meta.json', { config });
  put(
    sessions,
    'Code7C1XhighFastR1Full.jsonl',
    jsonl([
      { type: 'session_init', timestamp: isoAt(0), agent: 'review-bench-candidate-code-xhigh-fast' },
      ...FALLBACK_TRANSCRIPT.map((entry) =>
        entry.message?.role === 'user' ? { ...entry, message: taskMessage(path.join(ws, 'code-7')) } : entry,
      ),
    ]),
  );
  assert.deepEqual(transcriptsCommand(ws, sessions), ['Code7C1XhighFastR1Full']);
  assert.deepEqual(readJson(path.join(ws, 'code-7/C1-xhigh-fast/run-1/meta.json')), {
    config,
    reviewers: { full: { seconds: 30, tokens: 535, ...FALLBACK_FACTS } },
  });
});
test('a run whose transcript shows another model, effort, or served tier is invalid and leaves the summary', () => {
  const config = CONFIGS['xhigh-fast'];
  const proven = (seconds, facts) => provenCost(config, seconds, 100, facts);
  const fallback = [
    { model: MODEL, effort: 'xhigh', servedTier: 'priority' },
    { model: 'anthropic/claude-opus-5-5', effort: 'xhigh', servedTier: null },
  ];
  const costs = [
    proven(100),
    proven(500, { messages: fallback }),
    proven(600, { messages: [{ model: MODEL, effort: 'high', servedTier: 'priority' }] }),
    proven(700, { messages: [{ model: MODEL, effort: 'xhigh', servedTier: 'default' }] }),
    { seconds: 800, tokens: 100 },
  ];
  const answers = [[{ matches: { D1: 'match' } }], [{ matches: { D1: 'match' } }], [], [], []];
  const fixture = judgedArm(CODE_KNOWN.slice(0, 1), answers, costs);
  for (const meta of Object.values(fixture.metas)) meta.config = config;
  const scores = scoreRuns(fixture);
  assert.deepEqual(
    scores.runs.map((run) => [run.run, run.invalid]),
    [
      ['run-1', []],
      ['run-2', ['correctness: model anthropic/claude-opus-5-5, not openai-codex/gpt-6.1-sol']],
      ['run-3', ['correctness: effort high, not xhigh']],
      ['run-4', ['correctness: served tier default, not priority', 'correctness: no message served at tier priority']],
      ['run-5', ['correctness: no transcript facts']],
    ],
  );
  const [summary] = scores.summaries;
  assert.deepEqual([summary.runs, summary.recall.mean, summary.seconds.max], [1, 1, 100]);
  const lines = renderReport(scores).split('\n');
  assert.ok(lines.includes('## Invalid runs'));
  assert.ok(
    lines.includes('- code-7/C3/run-2: correctness: model anthropic/claude-opus-5-5, not openai-codex/gpt-6.1-sol'),
  );
  // A run without a configuration has nothing to prove, so it stays in the summary.
  const legacy = scoreRuns(judgedArm(CODE_KNOWN.slice(0, 1), answers, costs));
  assert.deepEqual([legacy.runs.every((run) => run.invalid.length === 0), legacy.summaries[0].runs], [true, 5]);
  assert.equal(renderReport(legacy).includes('## Invalid runs'), false);
});
test('a run with round folders keeps scores and timing per round, and the report has rows per round index', () => {
  const { low } = CONFIGS;
  const lowFast = CONFIGS['low-fast'];
  const { ws, cases } = roundWorkspace([
    {
      config: low,
      run: 1,
      rounds: [
        [FULL_BLOCK, 100, 1000, 'full'],
        [PASS_ROUND, 40, 400, 'delta'],
      ],
    },
    {
      config: low,
      run: 2,
      rounds: [
        [FULL_BLOCK, 120, 1200, 'full'],
        [EXTRA_ROUND, 60, 600, 'delta'],
        [PASS_ROUND, 20, 200, 'delta'],
      ],
    },
    {
      config: lowFast,
      run: 1,
      rounds: [
        [FULL_BLOCK, 50, 500, 'full'],
        [PASS_ROUND, 10, 100, 'delta'],
      ],
    },
  ]);
  const doc = findingsCommand(ws);
  assert.deepEqual(
    doc.blocks.map((block) => `${block.arm}/${block.run}/round-${block.round}/${block.reviewer} ${block.verdict}`),
    [
      'C1-low/run-1/round-1/full fixes-required',
      'C1-low/run-1/round-2/full pass',
      'C1-low/run-2/round-1/full fixes-required',
      'C1-low/run-2/round-2/full fixes-required',
      'C1-low/run-2/round-3/full pass',
      'C1-low-fast/run-1/round-1/full fixes-required',
      'C1-low-fast/run-1/round-2/full pass',
    ],
  );
  assert.deepEqual(
    doc.findings.map((finding) => [finding.id, finding.round]),
    [
      ['code-7/C1-low/run-1/round-1/full#1', 1],
      ['code-7/C1-low/run-2/round-1/full#1', 1],
      ['code-7/C1-low/run-2/round-2/full#1', 2],
      ['code-7/C1-low-fast/run-1/round-1/full#1', 1],
    ],
  );
  main(['pairs', ws, '--cases', cases]);
  // The round-1 findings are the known lock defect D1; the round-2 finding is a valid extra.
  judgeAll(ws, (id, known) => (id.includes('/round-1/') && known === 'D1' ? 'match' : 'no'));
  const scores = reportCommand(ws, { configs: ['low-fast', 'low'], reference: 'low' });
  const loop = scores.runs.find((run) => run.arm === 'C1-low' && run.run === 'run-2');
  const roundRow = ({ round, mode, seconds, tokens, found, verdict }) => [round, mode, seconds, tokens, found, verdict];
  assert.deepEqual(loop.rounds.map(roundRow), [
    [1, 'full', 120, 1200, ['D1'], 'fixes-required'],
    [2, 'delta', 60, 600, [], 'fixes-required'],
    [3, 'delta', 20, 200, [], 'pass'],
  ]);
  assert.deepEqual(
    [loop.seconds, loop.tokens, loop.found, loop.recall, loop.validExtras, loop.roundVerdict],
    [200, 2000, ['D1'], 1 / 3, 1, 'pass'],
  );
  assert.deepEqual(main(['report', ws, '--configs', 'low-fast,low', '--reference', 'low']), ['report.md: 3 runs']);
  const table = tableAfter(fs.readFileSync(path.join(ws, 'report.md'), 'utf8'), '### Code loops: dev');
  for (const row of [
    '| Measure | low-fast | low |',
    '| Runs | 1 | 2 |',
    '| Round 1 seconds median | 50.0 | 110.0 |',
    '| Round 1 seconds min | 50.0 | 100.0 |',
    '| Round 1 seconds max | 50.0 | 120.0 |',
    '| Round 1 modes | full 1 | full 2 |',
    '| Round 1 known found per run | 1.00 | 1.00 |',
    '| Round 2 seconds median | 10.0 | 50.0 |',
    '| Round 2 known found per run | 0.00 | 0.00 |',
    '| Round 3 seconds median | - | 20.0 |',
    '| Round 3 modes | - | delta 1 |',
    '| Rounds median | 2.0 | 2.5 |',
    '| Rounds max | 2 | 3 |',
    '| Loop seconds median | 60.0 | 170.0 |',
  ]) {
    assert.ok(table.includes(row), `the configuration table lacks ${row}`);
  }
});
test('report refuses a configured run whose transcript facts name no omp version, and runs of two omp versions', () => {
  const { ws, cases } = roundWorkspace([
    { config: CONFIGS.low, run: 1, rounds: [[PASS_ROUND, 10, 100, 'full']] },
    { config: CONFIGS.low, run: 2, rounds: [[PASS_ROUND, 20, 200, 'full']] },
  ]);
  findingsCommand(ws);
  main(['pairs', ws, '--cases', cases]);
  judgeAll(ws, () => 'no');
  assert.deepEqual(main(['report', ws]), ['report.md: 2 runs']);
  fs.rmSync(path.join(ws, 'report.md'));
  const meta = path.join(ws, 'code-7/C1-low/run-2/round-1/meta.json');
  const original = readJson(meta);
  const withVersion = (version) => {
    const { ompVersion: _ompVersion, ...facts } = original.reviewers.full;
    const full = version ? { ...facts, ompVersion: version } : facts;
    put(ws, path.relative(ws, meta), { ...original, reviewers: { full } });
  };
  withVersion(null);
  assert.throws(
    () => main(['report', ws]),
    /^Error: report: the transcript facts of code-7\/C1-low\/run-2\/round-1\/full name no omp version; run score\.mjs transcripts again/,
  );
  // A release name that sorts after the verified one, so the message lists the verified release first.
  const OTHER_OMP = `${VERIFIED_OMP}-next`;
  withVersion(OTHER_OMP);
  assert.throws(
    () => main(['report', ws]),
    new RegExp(
      `report: the runs of .* used more than one omp version: omp ${escapeRegExp(VERIFIED_OMP)} \\(code-7/C1-low/run-1\\); omp ${escapeRegExp(OTHER_OMP)} \\(code-7/C1-low/run-2\\), but ${escapeRegExp(PIN_ADVICE)}$`,
    ),
  );
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
});
// Plan #399, T3: the scorer and its fixtures read the transcripts of the verified omp release, so `report` stops on
// runs of another release, also when all of them used that one release.
test('report stops on runs of an omp other than the verified pin', () => {
  const { ws, cases } = roundWorkspace([
    { config: CONFIGS.low, run: 1, rounds: [[PASS_ROUND, 10, 100, 'full']] },
    { config: CONFIGS.low, run: 2, rounds: [[PASS_ROUND, 20, 200, 'full']] },
  ]);
  findingsCommand(ws);
  main(['pairs', ws, '--cases', cases]);
  judgeAll(ws, () => 'no');
  for (const run of [1, 2]) {
    const meta = path.join(ws, `code-7/C1-low/run-${run}/round-1/meta.json`);
    const original = readJson(meta);
    put(ws, path.relative(ws, meta), { ...original, reviewers: { full: { ...original.reviewers.full, ompVersion: '99.0.0' } } });
  }
  const cli = scoreCli('report', ws);
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(cli.stderr, `report: the runs of ${ws} used omp 99.0.0, but ${PIN_ADVICE}\n`);
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
});
// Plan #399, T3: a run of the workspace that findings.json does not list yet, as after `case --extend`, also names the
// omp release of the workspace. Its version is a refusalField, so a control character in it shows as an escape.
test('report stops on an unlisted run of an omp other than the verified pin', () => {
  const { ws, cases } = roundWorkspace([{ config: CONFIGS.low, run: 1, rounds: [[PASS_ROUND, 10, 100, 'full']] }]);
  findingsCommand(ws);
  main(['pairs', ws, '--cases', cases]);
  judgeAll(ws, () => 'no');
  const listed = readJson(path.join(ws, 'code-7/C1-low/run-1/round-1/meta.json'));
  const unlisted = 'code-7/C1-low/run-2/round-1';
  put(ws, `${unlisted}/prompts/full.txt`, 'agent: review-bench-candidate-code-low\n\nReview.\n');
  put(ws, `${unlisted}/meta.json`, { ...listed, reviewers: { full: { ...listed.reviewers.full, ompVersion: '99.0.0\u0085x' } } });
  assert.throws(() => main(['report', ws]), {
    message: `report: the runs of ${ws} used omp "99.0.0\\u0085x", but ${PIN_ADVICE}`,
  });
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
});
// Plan #399, code review round 2: a loop run has a meta.json of its own beside its round folders, and the version
// scan reads it too, once per run.
test('report stops on a loop run whose own meta.json records an omp other than the verified pin', () => {
  const { ws, cases } = roundWorkspace([{ config: CONFIGS.low, run: 1, rounds: [[PASS_ROUND, 10, 100, 'full']] }]);
  findingsCommand(ws);
  main(['pairs', ws, '--cases', cases]);
  judgeAll(ws, () => 'no');
  // roundWorkspace writes only the round meta.json files, so the run meta.json holds only the manager entry.
  put(ws, 'code-7/C1-low/run-1/meta.json', { manager: { agents: { 'manager-1': { ompVersion: '98.0.0' } } } });
  assert.throws(() => main(['report', ws]), {
    message: `report: the runs of ${ws} used omp 98.0.0, but ${PIN_ADVICE}`,
  });
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
});
// Plan #399, T1 and D3: a replay of two judged runs of E1 through the command line. omp 19.4.1 and later cache each
// web page that a grep reads, so the transcripts name the verified release. Both reviewers grep an allowed web
// page whose cache file the grep result names; the reviewer of run 2 also reads a file of the live checkout.
test('report replays two runs with url-search cache reads', () => {
  const { ws, cases } = roundWorkspace([
    { config: CONFIGS.low, run: 1, rounds: [[PASS_ROUND, 10, 100, 'full']] },
    { config: CONFIGS.low, run: 2, rounds: [[PASS_ROUND, 20, 200, 'full']] },
  ]);
  const caseDir = path.join(ws, 'code-7');
  put(caseDir, 'full.diff', '');
  findingsCommand(ws);
  main(['pairs', ws, '--cases', cases]);
  judgeAll(ws, () => 'no');
  const sessions = path.join(path.dirname(ws), 'sessions');
  const url = 'https://docs.example.org/manual';
  const [hash] = urlSearchNames([`rendered:${url}`]);
  const page = path.join(sessions, 'parent-1', 'url-search', `${hash}.md`);
  put(path.dirname(page), path.basename(page), '# Manual\n');
  const grep = ['grep', { pattern: 'lock', path: url }];
  const results = { 'call-1': { files: [page] } };
  const [first, second] = namesCommand(ws).map((entry) => entry.name);
  put(sessions, `parent-1/${first}.jsonl`, toolTranscript(caseDir, 10, [grep], undefined, { results }));
  const live = ['read', { path: '/work/live/src/sync.mjs' }];
  put(sessions, `parent-1/${second}.jsonl`, toolTranscript(caseDir, 20, [grep, live], undefined, { results }));
  const transcripts = scoreCli('transcripts', ws, '--omp-sessions', sessions);
  assert.equal(transcripts.status, 0, transcripts.stderr);
  const report = scoreCli('report', ws);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(report.stdout, 'report.md: 2 runs\n');
  const text = readText(path.join(ws, 'report.md'));
  const invalid = text.split('\n## Invalid runs\n\n')[1].split('\n\n')[0].trimEnd();
  assert.equal(invalid, '- code-7/C1-low/run-2: round-1/full: read outside its inputs: /work/live/src/sync.mjs');
  assert.ok(!text.includes('url-search'), 'the report names no cache file');
});
// Rows of the configuration tables. A column holds the valid runs of one configuration in one case group.
// - Runs: the number of runs of the table.
// Decision table, over all runs of the group:
// - Known found per run, Escaped per run (known minus found), as below. Escaped per 50 known: the escaped defects of
//   the runs, times 50, divided by the known defects of their cases.
// - Model, Effort, Served tier: the different values of the transcript facts (messages[].model, messages[].effort,
//   messages[].servedTier; the model and the served tier leave out failed requests), joined by ", ".
// - Interval rows: the two-level pairedBootstrap over the cases that the column and the reference both ran, with the
//   values of the runs of each column in each case. Round 1 recall: value round-1 found, weight known. Escaped per
//   50 known: value escaped, weight known / 50. Loop seconds: value loop seconds, weight 1, over loop runs only. A
//   cell is `[low, high]`; the reference column and a column without shared cases get `-`.
// - N rows, after the exact Poisson rows: the shared cases with known defects; the seeded share of them
//   (`<seeded> of <cases> (<share>)` when the case.json of each case tells it, else `-`); and N, 50 times the mean of
//   e = (mean escaped of the column - mean escaped of the reference) / known over these cases.
// Code-loop table, over the loop runs (runs with round folders):
// - Model, Effort, Served tier after Runs, as in the decision table.
// - Round <r> rows, for r from 1 to the highest round of the loops, cover the loops that reached round r: seconds
//   median, min, and max (round seconds); modes (`<mode> <count>` in mode-name order, joined by ", "); known found
//   per run (the known defects that round r found, divided by the loops that reached it).
// - Rounds median and max: the rounds of a loop. Loop seconds median: the sum of the round seconds of a loop.
// - `... per run`: the sum over the runs divided by the runs. Known found (by the end of the loop), Escaped (known
//   minus found), Valid extras, Extra-only rounds (the repair-based definition of the scoreRuns contract in
//   prepare-loop.test.mjs), Wrong, Unjudged, Unknown ratings, Unknown pairs, and Doubtful extras.
// - Tokens median; Side-call tokens median (the sideCalls tokens of a run).
// - Loops with a fixer: the loops with meta.fixer in a round. Fixer seconds median and Fixer tokens median: over those
//   loops only, the sum of meta.fixer.seconds and the sum of meta.fixer.tokens over the rounds of a loop.
// - Known found per loop minute: the known defects found by the loops, divided by their loop seconds / 60.
// Single-review table, over the other runs: Model, Effort, and Served tier after Runs, as in the decision table;
// Seconds median, min, and max; the `... per run` rows without Extra-only rounds; Tokens median.
// - Formats: seconds and rounds median with 1 decimal; per-run, per-minute, recall, and escaped values with 2;
//   counts and tokens whole; `-` for no value.
test('the configuration table gives one column per configuration and the rows of each case group', () => {
  const round = (seconds, tokens, mode, fixer, answers) => [seconds, tokens, mode, fixer, answers];
  const fixture = gridFixture(
    {
      'code-7': { split: 'dev', known: ['D1', 'D2'] },
      'code-8': { split: 'dev', known: ['D1'] },
      'code-9': { split: 'heldout', known: ['D1'] },
    },
    [
      {
        case: 'code-7',
        config: 'low',
        rounds: [
          round(100, 1000, 'full', 30, ['D1', 'valid']),
          round(40, 200, 'delta', 10, ['valid']),
          round(20, 100, 'delta', 0, []),
        ],
      },
      { case: 'code-8', config: 'low', rounds: [round(60, 600, 'full', 20, ['D1']), round(30, 300, 'delta', 0, [])] },
      // A C1 loop runs no panel round, so the loop with a panel round 1 is a C3 loop.
      {
        case: 'code-7',
        config: 'low-fast',
        arm: 'C3',
        rounds: [round(50, 900, 'panel', 25, ['D1', 'D2']), round(20, 100, 'delta', 0, [])],
      },
      {
        case: 'code-8',
        config: 'low-fast',
        rounds: [round(30, 500, 'full', 15, ['D1', 'wrong']), round(10, 100, 'delta', 0, [])],
      },
      {
        case: 'code-7',
        config: 'high',
        rounds: [round(200, 3000, 'full', 40, ['D1', 'unknown']), round(80, 800, 'delta', 0, [])],
      },
      { case: 'code-8', config: 'high', rounds: [round(150, 2000, 'full', 0, ['wrong'])] },
      { case: 'code-9', config: 'low', rounds: [round(70, 700, 'full', 0, [])] },
      {
        case: 'code-9',
        config: 'low-fast',
        rounds: [round(35, 350, 'full', 5, ['D1']), round(15, 50, 'delta', 0, [])],
      },
    ],
  );
  fixture.metas['code-7/C1-low/run-1/round-1'].reviewers.full.sideCalls = [
    { model: 'openai-codex/gpt-6-luna', purpose: 'title', tokens: 362 },
  ];
  const scores = scoreRuns(fixture);
  const configs = ['low', 'low-fast', 'high'];
  const report = renderReport(scores, { configs, reference: 'low-fast' });
  // The reference is low-fast, the column that the operator names.
  assert.deepEqual(tableAfter(report, '## Configurations: dev'), [
    '| Measure | low | low-fast | high |',
    '|---|---:|---:|---:|',
    '| Runs | 2 | 2 | 2 |',
    '| Known found per run | 1.00 | 1.50 | 0.50 |',
    '| Escaped per run | 0.50 | 0.00 | 1.00 |',
    '| Escaped per 50 known | 16.67 | 0.00 | 33.33 |',
    '| Diff read mean | - | - | - |',
    `| Model | ${MODEL} | ${MODEL} | ${MODEL} |`,
    '| Effort | low | low | high |',
    '| Served tier | default | priority | default |',
    // The exact Poisson rows compare these counts, with the runs of each column as the exposure.
    '| Wrong findings / runs | 0 / 2 | 1 / 2 | 1 / 2 |',
    '| Unknown ratings / runs | 0 / 2 | 0 / 2 | 1 / 2 |',
    '| Reads of missing paths | 0 | 0 | 0 |',
    '| Round 1 recall difference from low-fast, 90% interval | [-0.50, 0.00] | - | [-1.00, -0.50] |',
    '| Escaped per 50 known difference from low-fast, 90% interval | [0.00, 25.00] | - | [25.00, 50.00] |',
    // The rate of each column on the cases that it shares with low-fast, beside the rate of low-fast on them.
    '| Escaped per 50 known on the cases shared with low-fast (this column / low-fast) | 16.67 / 0.00 | - | 33.33 / 0.00 |',
    '| Loop seconds difference from low-fast, 90% interval | [50.0, 90.0] | - | [110.0, 210.0] |',
    // low differs from low-fast in code-7 only; high differs in code-7 and code-8.
    '| Cases with an escaped difference from low-fast | 1 | - | 2 |',
    // P(Binomial(1, 1/2) >= 0) = 1, and P(Binomial(2, 1/2) >= 1) = 3/4.
    '| Wrong findings more than low-fast, one-sided exact Poisson p | 1.0000 | - | 0.7500 |',
    // P(Binomial(1, 1/2) >= 1) = 1/2.
    '| Unknown ratings more than low-fast, one-sided exact Poisson p | 1.0000 | - | 0.5000 |',
    // N weighs each shared case with known defects 1. The fixture has no case.json, so no case tells whether a patch
    // seeded its defects.
    '| Cases with known defects shared with low-fast | 2 | - | 2 |',
    '| Seeded cases of the shared cases with known defects | - | - | - |',
    '| Escaped per 50 known difference from low-fast, each case weighs 1 (N) | 12.50 | - | 37.50 |',
  ]);
  assert.deepEqual(tableAfter(report, '### Decision: dev'), tableAfter(report, '## Configurations: dev'));
  assert.deepEqual(tableAfter(report, '### Code loops: dev'), [
    '| Measure | low | low-fast | high |',
    '|---|---:|---:|---:|',
    '| Runs | 2 | 2 | 2 |',
    `| Model | ${MODEL} | ${MODEL} | ${MODEL} |`,
    '| Effort | low | low | high |',
    '| Served tier | default | priority | default |',
    '| Round 1 seconds median | 80.0 | 40.0 | 175.0 |',
    '| Round 1 seconds min | 60.0 | 30.0 | 150.0 |',
    '| Round 1 seconds max | 100.0 | 50.0 | 200.0 |',
    '| Round 1 modes | full 2 | full 1, panel 1 | full 2 |',
    '| Round 1 known found per run | 1.00 | 1.50 | 0.50 |',
    '| Round 2 seconds median | 35.0 | 15.0 | 80.0 |',
    '| Round 2 seconds min | 30.0 | 10.0 | 80.0 |',
    '| Round 2 seconds max | 40.0 | 20.0 | 80.0 |',
    '| Round 2 modes | delta 2 | delta 2 | delta 1 |',
    '| Round 2 known found per run | 0.00 | 0.00 | 0.00 |',
    '| Round 3 seconds median | 20.0 | - | - |',
    '| Round 3 seconds min | 20.0 | - | - |',
    '| Round 3 seconds max | 20.0 | - | - |',
    '| Round 3 modes | delta 1 | - | - |',
    '| Round 3 known found per run | 0.00 | - | - |',
    '| Rounds median | 2.5 | 2.0 | 1.5 |',
    '| Rounds max | 3 | 2 | 2 |',
    '| Loop seconds median | 125.0 | 55.0 | 215.0 |',
    '| Known found per run | 1.00 | 1.50 | 0.50 |',
    '| Escaped per run | 0.50 | 0.00 | 1.00 |',
    '| Valid extras per run | 1.00 | 0.00 | 0.00 |',
    '| Extra-only rounds per run | 0.50 | 0.00 | 0.00 |',
    '| Wrong per run | 0.00 | 0.50 | 0.50 |',
    '| Unjudged per run | 0.00 | 0.00 | 0.00 |',
    '| Unknown ratings per run | 0.00 | 0.00 | 0.50 |',
    '| Unknown pairs per run | 0.00 | 0.00 | 0.00 |',
    '| Doubtful extras per run | 0.00 | 0.00 | 0.00 |',
    '| Tokens median | 1100 | 800 | 2900 |',
    '| Side-call tokens median | 181 | 0 | 0 |',
    // The high loop of code-8 ran no fixer, so the median covers only its code-7 loop.
    '| Loops with a fixer | 2 | 2 | 1 |',
    '| Fixer seconds median | 30.0 | 20.0 | 40.0 |',
    // The fixers of this fixture record no tokens.
    '| Fixer tokens median | 0 | 0 | 0 |',
    '| Known found per loop minute | 0.48 | 1.64 | 0.14 |',
  ]);
  // Every run of the grid is a loop, so no section has a single-review table.
  assert.equal(report.includes('### Single reviews: '), false);
  const heldout = tableAfter(report, '### Decision: heldout');
  for (const row of [
    '| Measure | low | low-fast | high |',
    '| Runs | 1 | 1 | 0 |',
    '| Escaped per run | 1.00 | 0.00 | - |',
    '| Escaped per 50 known | 50.00 | 0.00 | - |',
    '| Effort | low | low | - |',
    '| Round 1 recall difference from low-fast, 90% interval | [-1.00, -1.00] | - | - |',
    '| Escaped per 50 known difference from low-fast, 90% interval | [50.00, 50.00] | - | - |',
    '| Loop seconds difference from low-fast, 90% interval | [20.0, 20.0] | - | - |',
  ]) {
    assert.ok(heldout.includes(row), `the heldout decision table lacks ${row}`);
  }
  const heldoutLoops = tableAfter(report, '### Code loops: heldout');
  for (const row of [
    '| Measure | low | low-fast | high |',
    '| Runs | 1 | 1 | 0 |',
    '| Round 1 seconds median | 70.0 | 35.0 | - |',
    '| Round 1 modes | full 1 | full 1 | - |',
    '| Round 1 known found per run | 0.00 | 1.00 | - |',
    '| Round 2 seconds median | - | 15.0 | - |',
  ]) {
    assert.ok(heldoutLoops.includes(row), `the heldout code-loop table lacks ${row}`);
  }
  assert.equal(
    heldoutLoops.some((row) => row.startsWith('| Round 3 ')),
    false,
  );
  assert.ok(report.indexOf('## Configurations: dev') < report.indexOf('## Configurations: heldout'));
  // Another reference, and the default column order: the configuration names in run order.
  const byLow = tableAfter(renderReport(scores, { configs, reference: 'low' }), '## Configurations: dev');
  assert.ok(byLow.includes('| Loop seconds difference from low, 90% interval | - | [-90.0, -50.0] | [60.0, 120.0] |'));
  // The default column order is the configuration names in run order. A table of two or more columns needs a
  // reference column, which never comes from the results.
  assert.equal(
    tableAfter(renderReport(scores, { reference: 'low' }), '## Configurations: dev')[0],
    '| Measure | high | low | low-fast |',
  );
  assert.throws(() => renderReport(scores), {
    message:
      'report needs --reference <column> for a decision table of two or more columns (high, low, low-fast): name the baseline arm or the production setting',
  });
  assert.throws(() => renderReport(scores, { configs, reference: 'xhigh' }), {
    message: 'report --reference names xhigh, which is no column of the report: low, low-fast, high',
  });
});
test('pairedBootstrap gives a seeded 90% interval of the difference over resampled cases and runs', () => {
  // Ten cases with the differences 0.1 to 1.0 on references far apart. The 90% interval is near 0.40 to 0.70.
  const spread = Array.from({ length: 10 }, (_, index) => ({
    case: `case-${index + 1}`,
    references: [index * 7],
    values: [index * 7 + (index + 1) / 10],
  }));
  const realRandom = Math.random;
  Math.random = () => {
    throw new Error('pairedBootstrap must use its own seeded generator');
  };
  let first;
  let again;
  try {
    first = score.pairedBootstrap(spread, { seed: 7 });
    again = score.pairedBootstrap(spread, { seed: 7 });
  } finally {
    Math.random = realRandom;
  }
  assert.deepEqual(again, first);
  assert.deepEqual([first.cases, first.differing, first.resamples], [10, 10, 10000]);
  assert.ok(Math.abs(first.estimate - 0.55) < 1e-9, `estimate ${first.estimate}`);
  assert.ok(first.low >= 0.36 && first.low <= 0.44, `low ${first.low}`);
  assert.ok(first.high >= 0.66 && first.high <= 0.74, `high ${first.high}`);
  // Paired: the same difference on every case gives that difference, however far apart the references are.
  const constant = score.pairedBootstrap([
    { values: [0.1], references: [0] },
    { values: [0.9], references: [0.8] },
    { values: [50.1], references: [50] },
  ]);
  for (const bound of [constant.estimate, constant.low, constant.high]) assert.ok(Math.abs(bound - 0.1) < 1e-9);
  assert.ok(constant.sd < 1e-9);
  // Weights make the statistic a ratio of sums: (3 + 0) / (3 + 1), not the mean of 3 / 3 and 0 / 1. The two drawn
  // cases give 1 (both the first case), 3/4 (one of each), or 0 (both the second case), with the chances 1/4, 1/2,
  // and 1/4: their standard deviation is 0.375. Only the first case differs.
  const weighted = score.pairedBootstrap([
    { values: [4], references: [1], weight: 3 },
    { values: [2], references: [2], weight: 1 },
  ]);
  assert.deepEqual([weighted.estimate, weighted.low, weighted.high, weighted.differing], [0.75, 0, 1, 1]);
  assert.ok(Math.abs(weighted.sd - 0.375) < 0.01, `sd ${weighted.sd}`);
  assert.deepEqual(score.pairedBootstrap([]), {
    estimate: null,
    low: null,
    high: null,
    sd: null,
    cases: 0,
    differing: 0,
    resamples: 10000,
  });
  // Two levels: a resample also draws the runs of each column in each case. One case with the runs 0 and 2 against a
  // reference run of 1 has the means 1 and 1, so a resample of cases alone gives [0, 0]. The runs give the means 0,
  // 1, and 2 with the chances 1/4, 1/2, and 1/4, so the interval is [-1, 1] and the standard deviation sqrt(1/2).
  const runs = score.pairedBootstrap([{ values: [0, 2], references: [1] }]);
  assert.deepEqual([runs.estimate, runs.low, runs.high, runs.differing], [0, -1, 1, 0]);
  assert.ok(Math.abs(runs.sd - Math.sqrt(0.5)) < 0.01, `sd ${runs.sd}`);
});
test('report stops on a finding that has neither a match nor an adjudication and names it', () => {
  const { ws, cases } = workspace();
  const { findings } = findingsCommand(ws);
  pairsCommand(ws, cases);
  const blind = Object.fromEntries(findings.map((finding) => [finding.id, finding.blind]));
  const open = ['code-7/C3/run-2/correctness#2', 'plan-3/P0/run-1/plan#2'];
  judgeAll(
    ws,
    () => 'no',
    (id) => (open.includes(id) ? null : 'valid'),
  );
  assert.throws(
    () => reportCommand(ws),
    new RegExp(`no match and no adjudication for 2 findings: ${blind[open[0]]}, ${blind[open[1]]}$`),
  );
  assert.equal(fs.existsSync(path.join(ws, 'report.md')), false);
  judgeAll(ws, () => 'no');
  reportCommand(ws);
  const lines = fs.readFileSync(path.join(ws, 'report.md'), 'utf8').split('\n');
  assert.ok(
    lines.includes(
      '| code-7 | C3 | run-2 | 0.00 | - | 3 | 0 | 0 | 0 | 0 | 0 | 0 | - | - | - | - | incomplete | correctness: fixes-required, spec-and-tests: unreadable, text-and-safety: missing |',
    ),
  );
});
test('the judge agreement rate compares the answers of a second judge with the same answers of the first', () => {
  const first = {
    matches: [
      { finding: 'F-0000000001', known: 'D1', verdict: 'match' },
      { finding: 'F-0000000001', known: 'D2', verdict: 'no' },
      { finding: 'F-0000000002', known: 'D1', verdict: 'unknown' },
    ],
    adjudications: [
      { finding: 'F-0000000002', rating: 'valid' },
      { finding: 'F-0000000003', rating: 'wrong' },
    ],
  };
  const second = {
    matches: [
      { finding: 'F-0000000001', known: 'D1', verdict: 'match' },
      { finding: 'F-0000000002', known: 'D1', verdict: 'no' },
    ],
    adjudications: [{ finding: 'F-0000000003', rating: 'wrong' }],
  };
  // The first judge gave one match answer (F-0000000001 and D1), and the second judge answered it.
  assert.deepEqual(score.judgeAgreement(first, second), {
    answers: 3,
    agreed: 2,
    rate: 2 / 3,
    matchAnswers: 1,
    matchChecked: 1,
  });
  assert.deepEqual(score.judgeAgreement(first, { matches: [], adjudications: [] }), {
    answers: 0,
    agreed: 0,
    rate: null,
    matchAnswers: 1,
    matchChecked: 0,
  });
  assert.throws(
    () => score.judgeAgreement(first, { matches: [{ finding: 'F-0000000009', known: 'D1', verdict: 'no' }] }),
    /F-0000000009 and D1, which judgments\.json does not answer/,
  );
  assert.throws(
    () => score.judgeAgreement(first, { adjudications: [{ finding: 'F-0000000001', rating: 'valid' }] }),
    /F-0000000001, which judgments\.json does not answer/,
  );
  // The report reads the answers of the second judge from judgments-second.json when the file exists.
  const { ws, cases } = workspace();
  findingsCommand(ws);
  pairsCommand(ws, cases);
  const judgments = judgeAll(ws, () => 'no');
  reportCommand(ws);
  const reportFile = path.join(ws, 'report.md');
  assert.equal(fs.readFileSync(reportFile, 'utf8').includes('## Judge agreement'), false);
  const [kept, changed] = judgments.matches;
  put(ws, 'judgments-second.json', {
    matches: [kept, { ...changed, verdict: 'match' }],
    adjudications: [judgments.adjudications[0]],
  });
  reportCommand(ws);
  const lines = fs.readFileSync(reportFile, 'utf8').split('\n');
  assert.ok(lines.includes('## Judge agreement'));
  assert.ok(
    lines.includes(
      'The second judge agreed with 2 of 3 answers (0.67). It answered 0 of the 0 match answers of judgments.json.',
    ),
  );
});
test('pairs and report read held-out keys from --keys instead of the cases folder', () => {
  const { ws, cases } = workspace();
  const keys = path.join(path.dirname(ws), 'keys');
  const outside = [PLAN_KEY[0], { id: 'K7', title: 'Steps miss the rollback', locator: 'Steps 4' }];
  put(keys, 'plan-3.key.json', { known: outside });
  put(keys, 'list-1.key.json', outside);
  put(keys, 'bad-1.key.json', { known: [{ title: 'No id' }] });
  // Cases without inline known defects, outside the cases folder that pairs reads.
  const loose = path.join(path.dirname(ws), 'loose');
  for (const id of ['list-1', 'bad-1', 'code-9']) put(loose, `${id}.json`, { id, kind: 'plan', split: 'heldout' });
  assert.deepEqual(score.readKnown(cases, 'plan-3', 'heldout', keys).known, outside);
  assert.deepEqual(score.readKnown(loose, 'list-1', undefined, keys).known, outside);
  assert.throws(
    () => score.readKnown(loose, 'code-9', undefined, keys),
    new RegExp(`${escapeRegExp(path.join(keys, 'code-9.key.json'))} is missing`),
  );
  assert.throws(
    () => score.readKnown(loose, 'bad-1', undefined, keys),
    /the known defects of bad-1 must be a list of items with a string id/,
  );
  findingsCommand(ws);
  assert.match(main(['pairs', ws, '--cases', cases, '--keys', keys]).join('\n'), /^pairs\.json: \d+ candidate pairs in 2 cases$/);
  // The dev case keeps its inline known defects; the held-out case takes the key of the --keys folder.
  assert.deepEqual(
    readJson(path.join(ws, 'pairs.json')).cases.map((entry) => [entry.case, entry.known]),
    [
      ['code-7', CODE_KNOWN],
      ['plan-3', outside],
    ],
  );
  judgeAll(ws, () => 'no');
  assert.deepEqual(main(['report', ws, '--keys', keys]), ['report.md: 4 runs']);
  // A key that changed after pairs.json stops the report.
  put(keys, 'plan-3.key.json', { known: [...outside, { id: 'K8', title: 'Late defect', locator: 'Steps 5' }] });
  assert.throws(
    () => main(['report', ws, '--keys', keys]),
    /pairs\.json is out of date for plan-3.*run score\.mjs pairs again/,
  );
  // With --keys, a held-out key that is not in that folder stops pairs, also when the cases folder has one.
  fs.rmSync(path.join(keys, 'plan-3.key.json'));
  assert.ok(fs.existsSync(path.join(cases, 'heldout/plan-3.key.json')));
  assert.throws(
    () => main(['pairs', ws, '--cases', cases, '--keys', keys]),
    new RegExp(`${escapeRegExp(path.join(keys, 'plan-3.key.json'))} is missing`),
  );
});

// Plan #399, second to fourth Stall rule records: the probe accepts a configuration with the transcript checks of
// `report` that need no review verdict (reviewerReasons and managerReasons), for each reviewer and for the manager:
// the setting, the verified omp pin, and a read outside the inputs, so no hand-written predicate can disagree with
// the scorer. Each value of a transcript shows as one escaped field: a bidi control of a model shows as an escape.
test('settings gives the transcript reasons of report for each probe run', () => {
  const ws = path.join(scratch(), 'probe-ws');
  const caseDir = path.join(ws, 'probe');
  put(caseDir, 'case.json', { id: 'probe', kind: 'code', split: 'dev' });
  const managerSetting = { model: MODEL, effort: 'high', tier: 'priority' };
  const fast = CONFIGS['xhigh-fast'];
  const fallback = 'other/evil\u202emodel';
  const write = (arm, meta) => {
    put(caseDir, `${arm}/run-1/prompts/full.txt`, 'agent: review-bench-candidate-code-probe\n\nReady.\n');
    put(caseDir, `${arm}/run-1/meta.json`, meta);
  };
  const proven = (config, facts) => ({ config, reviewers: { full: provenCost(config, 5, 100, facts) } });
  write('C1-low', proven(CONFIGS.low));
  // A fallback model served the reviewer, a reviewer at its setting read outside its inputs, a dispatch session ran
  // another omp than the verified pin, and the manager ran at another effort than its setting.
  write('C1-high', proven(CONFIGS.high, { messages: [{ model: fallback, effort: 'high', servedTier: 'default' }] }));
  const outside = '/elsewhere/src/sync.mjs';
  write('C1-low-fast', proven(CONFIGS['low-fast'], { readScope: { outside: [outside] } }));
  write('C1-pinned', proven(CONFIGS.low, { ompVersion: '99.0.0' }));
  const lowManager = provenCost({ ...managerSetting, effort: 'low' }, 5, 100);
  write('C1-xhigh-fast', { ...proven(fast), managerConfig: managerSetting, manager: { agents: { 'manager-1': lowManager } } });
  const settings = () => scoreCli('settings', ws);
  const refused = settings();
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(
    refused.stderr,
    [
      'settings: 4 of 5 folders have a reason that makes a run invalid in report:',
      `probe/C1-high/run-1: full: model "other/evil\\u202emodel", not ${MODEL}; full: no message served at tier default`,
      'probe/C1-low/run-1: ok',
      `probe/C1-low-fast/run-1: full: read outside its inputs: ${outside}`,
      `probe/C1-pinned/run-1: full: omp 99.0.0, not omp ${VERIFIED_OMP}, the verified pin`,
      'probe/C1-xhigh-fast/run-1: manager-1: effort low, not high',
      '',
    ].join('\n'),
  );
  write('C1-high', proven(CONFIGS.high));
  write('C1-low-fast', proven(CONFIGS['low-fast'], { readScope: { outside: [] } }));
  write('C1-pinned', proven(CONFIGS.low));
  write('C1-xhigh-fast', {
    ...proven(fast),
    managerConfig: managerSetting,
    manager: { agents: { 'manager-1': provenCost(managerSetting, 5, 100) } },
  });
  const accepted = settings();
  assert.equal(accepted.status, 0, accepted.stderr);
  const runs = ['C1-high', 'C1-low', 'C1-low-fast', 'C1-pinned', 'C1-xhigh-fast'];
  assert.equal(accepted.stdout, runs.map((arm) => `probe/${arm}/run-1: ok\n`).join(''));
});

// Plan #399, code review round 2: `prepare.mjs probe` writes meta.json, with the reviewer that the run expects, before
// the prompt. A probe that stopped between the two has no prompt and no transcript, so settings checks the expected
// reviewer from meta.json and refuses the run.
test('settings refuses an interrupted probe run that has no prompt of its expected reviewer', () => {
  const ws = path.join(scratch(), 'probe-ws');
  const caseDir = path.join(ws, 'probe');
  put(caseDir, 'case.json', { id: 'probe', kind: 'code', split: 'dev' });
  put(caseDir, 'C1-low/run-1/meta.json', { config: CONFIGS.low, expectedReviewers: ['full'] });
  fs.mkdirSync(path.join(caseDir, 'C1-low/run-1/prompts'));
  const cli = scoreCli('settings', ws);
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(
    cli.stderr,
    [
      'settings: 1 of 1 folders have a reason that makes a run invalid in report:',
      'probe/C1-low/run-1: full: no transcript facts',
      '',
    ].join('\n'),
  );
});

// Plan #399, code review round 3: a probe of a `prepare.mjs` without `expectedReviewers` that stopped before its prompt
// has no reviewer to check, so settings refuses the run and tells to prepare the probe again.
test('settings refuses an old interrupted probe run without a recorded reviewer or a prompt', () => {
  const ws = path.join(scratch(), 'probe-ws');
  const caseDir = path.join(ws, 'probe');
  put(caseDir, 'case.json', { id: 'probe', kind: 'code', split: 'dev' });
  put(caseDir, 'C1-low/run-1/meta.json', { config: CONFIGS.low });
  fs.mkdirSync(path.join(caseDir, 'C1-low/run-1/prompts'));
  const cli = scoreCli('settings', ws);
  assert.equal(cli.status, 1, cli.stdout);
  assert.equal(
    cli.stderr,
    [
      'settings: 1 of 1 folders have a reason that makes a run invalid in report:',
      'probe/C1-low/run-1: no reviewer: the folder has no reviewer prompt and its meta.json records no expectedReviewers; prepare the probe again in a new --out folder',
      '',
    ].join('\n'),
  );
});

test('legacy judgments without quality score cleanly and omit quality columns and rows', () => {
  const fixture = gridFixture(
    {
      'code-1': { split: 'dev', known: ['D1'] },
      'code-2': { split: 'dev', known: ['D1'] },
      'ctrl-1': { split: 'dev', known: [], control: true },
    },
    [
      { case: 'code-1', config: 'low', single: true, rounds: [[10, 100, 'full', 0, ['D1', 'valid']]] },
      { case: 'code-1', config: 'high', single: true, rounds: [[12, 120, 'full', 0, ['D1', 'wrong']]] },
      { case: 'code-2', config: 'low', rounds: [[15, 200, 'full', 0, ['valid']], [8, 80, 'delta', 0, []]] },
      { case: 'code-2', config: 'high', rounds: [[14, 180, 'full', 0, ['D1']], [7, 70, 'delta', 0, []]] },
      { case: 'ctrl-1', config: 'low', single: true, rounds: [[9, 90, 'full', 0, ['valid']]] },
    ],
  );
  fixture.pairs.cases.find((entry) => entry.case === 'ctrl-1').control = true;

  const scores = scoreRuns(fixture);
  for (const run of scores.runs) {
    assert.deepEqual([run.validDefects, run.validPlausible, run.validNits, run.qualityRated], [0, 0, 0, 0]);
  }
  for (const summary of scores.summaries) {
    assert.deepEqual([summary.validDefects, summary.validPlausible, summary.validNits, summary.qualityRated], [0, 0, 0, 0]);
  }
  const report = renderReport(scores, { configs: ['low', 'high'], reference: 'low' });
  for (const marker of [
    'Valid extra defects per run',
    'Valid extra plausible per run',
    'Valid extra nits per run',
    'Extra defects mean',
    'Extra plausible mean',
    'Extra nits mean',
    'Extra defects',
    'Extra plausible',
    'Extra nits',
    'break down quality-rated valid extras by adjudication quality',
  ]) {
    assert.equal(report.includes(marker), false, `legacy report must omit ${marker}`);
  }
});

test('adjudication quality aggregates accurately across summary, runs, single-review, loop, and control tables', () => {
  const fixture = gridFixture(
    {
      'code-1': { split: 'dev', known: ['D1'] },
      'code-2': { split: 'dev', known: ['D1'] },
      'ctrl-1': { split: 'dev', known: [] },
    },
    [
      { case: 'code-1', config: 'low', single: true, rounds: [[10, 100, 'full', 0, ['D1', 'valid', 'valid', 'valid']]] },
      { case: 'code-1', config: 'low', run: 2, single: true, rounds: [[12, 120, 'full', 0, ['D1', 'valid', 'wrong']]] },
      { case: 'code-1', config: 'high', single: true, rounds: [[11, 110, 'full', 0, ['D1', 'valid']]] },
      { case: 'code-2', config: 'low', rounds: [[15, 200, 'full', 0, ['valid', 'valid']], [8, 80, 'delta', 0, []]] },
      { case: 'code-2', config: 'high', rounds: [[14, 180, 'full', 0, ['D1', 'valid']], [7, 70, 'delta', 0, []]] },
      { case: 'ctrl-1', config: 'low', single: true, rounds: [[9, 90, 'full', 0, ['valid', 'valid', 'wrong']]] },
    ],
  );
  fixture.pairs.cases.find((entry) => entry.case === 'ctrl-1').control = true;

  const qualityById = new Map([
    ['code-1/C1-low/run-1/full#2', 'defect'],
    ['code-1/C1-low/run-1/full#3', 'plausible'],
    ['code-1/C1-low/run-1/full#4', 'nit'],
    ['code-1/C1-low/run-2/full#2', 'defect'],
    ['code-1/C1-high/run-1/full#2', 'nit'],
    ['code-2/C1-low/run-1/round-1/full#1', 'defect'],
    ['code-2/C1-low/run-1/round-1/full#2', 'plausible'],
    ['code-2/C1-high/run-1/round-1/full#2', 'nit'],
    ['ctrl-1/C1-low/run-1/full#1', 'defect'],
    ['ctrl-1/C1-low/run-1/full#2', 'nit'],
  ]);
  const idByBlind = new Map(fixture.findings.findings.map((finding) => [finding.blind, finding.id]));
  for (const entry of fixture.judgments.adjudications) {
    const quality = qualityById.get(idByBlind.get(entry.finding));
    if (quality) entry.quality = quality;
  }

  const scores = scoreRuns(fixture);
  const code1LowSummary = scores.summaries.find((entry) => entry.case === 'code-1' && entry.arm === 'C1-low');
  assert.deepEqual(
    [
      code1LowSummary.validExtras,
      code1LowSummary.validDefects,
      code1LowSummary.validPlausible,
      code1LowSummary.validNits,
      code1LowSummary.qualityRated,
    ],
    [2, 1, 0.5, 0.5, 4],
  );

  const report = renderReport(scores, { configs: ['low', 'high'], reference: 'low' });
  assert.ok(
    report.includes(
      'Valid extra defects, plausible, and nits break down quality-rated valid extras by adjudication quality (defect, plausible, nit); unrated valid extras are omitted from those counts.',
    ),
  );

  const summaryTable = tableAfter(report, '## Summary');
  assert.ok(
    summaryTable[0].includes(
      '| Valid extras mean | Extra defects mean | Extra plausible mean | Extra nits mean | Wrong mean |',
    ),
  );
  assert.ok(
    summaryTable.some((line) =>
      line.startsWith('| code-1 | C1-low | 2 | 1 | 1.00 | 1.00 | 1.00 | 1.00 | 2.00 | 1.00 | 0.50 | 0.50 | 0.50 |'),
    ),
  );

  const runsTable = tableAfter(report, '## Runs');
  assert.ok(runsTable[0].includes('| Valid extras | Extra defects | Extra plausible | Extra nits | Wrong |'));
  assert.ok(
    runsTable.some((line) => line.startsWith('| code-1 | C1-low | run-1 | 1.00 | D1 | 3 | 1 | 1 | 1 | 0 |')),
  );

  const singleTable = tableAfter(report, '### Single reviews: dev');
  assert.ok(singleTable.includes('| Valid extras per run | 2.00 | 1.00 |'));
  assert.ok(singleTable.includes('| Valid extra defects per run | 1.00 | 0.00 |'));
  assert.ok(singleTable.includes('| Valid extra plausible per run | 0.33 | 0.00 |'));
  assert.ok(singleTable.includes('| Valid extra nits per run | 0.67 | 1.00 |'));

  const loopTableRows = tableAfter(report, '### Code loops: dev');
  assert.ok(loopTableRows.includes('| Valid extras per run | 2.00 | 1.00 |'));
  assert.ok(loopTableRows.includes('| Valid extra defects per run | 1.00 | 0.00 |'));
  assert.ok(loopTableRows.includes('| Valid extra plausible per run | 1.00 | 0.00 |'));
  assert.ok(loopTableRows.includes('| Valid extra nits per run | 0.00 | 1.00 |'));

  const controlTable = tableAfter(report, '### Controls: dev');
  const validIdx = controlTable.findIndex((line) => line.startsWith('| Valid extras per run |'));
  const defectIdx = controlTable.findIndex((line) => line.startsWith('| Valid extra defects per run |'));
  const plausibleIdx = controlTable.findIndex((line) => line.startsWith('| Valid extra plausible per run |'));
  const nitIdx = controlTable.findIndex((line) => line.startsWith('| Valid extra nits per run |'));
  const unjudgedIdx = controlTable.findIndex((line) => line.startsWith('| Unjudged per run |'));
  assert.deepEqual([defectIdx, plausibleIdx, nitIdx, unjudgedIdx], [validIdx + 1, validIdx + 2, validIdx + 3, validIdx + 4]);
  assert.equal(controlTable[defectIdx], '| Valid extra defects per run | 1.00 |');
  assert.equal(controlTable[plausibleIdx], '| Valid extra plausible per run | 0.00 |');
  assert.equal(controlTable[nitIdx], '| Valid extra nits per run | 1.00 |');
});

test('scoreRuns, fixPlan, and judgeAgreement reject invalid, misplaced, and conflicting adjudication quality', () => {
  const makeBase = () => judgedArm(CODE_KNOWN.slice(0, 1), [[{ rating: 'valid' }]]);

  for (const badQuality of ['minor', null]) {
    const fixture = makeBase();
    fixture.judgments.adjudications[0].quality = badQuality;
    assert.throws(() => scoreRuns(fixture), /judgments\.json has quality/);
  }

  for (const rating of ['wrong', 'unknown']) {
    for (const quality of ['defect', null]) {
      const fixture = judgedArm(CODE_KNOWN.slice(0, 1), [[{ rating }]]);
      fixture.judgments.adjudications[0].quality = quality;
      assert.throws(() => scoreRuns(fixture), /judgments\.json sets quality .* on non-valid finding/);
    }
  }

  const conflictPair = makeBase();
  const blind = conflictPair.judgments.adjudications[0].finding;
  conflictPair.judgments.adjudications = [
    { finding: blind, rating: 'valid', quality: 'defect', reason: 'first' },
    { finding: blind, rating: 'valid', quality: 'nit', reason: 'second' },
  ];
  assert.throws(() => scoreRuns(conflictPair), /quality two different answers/);

  const conflictOmitted = makeBase();
  conflictOmitted.judgments.adjudications = [
    { finding: blind, rating: 'valid', quality: 'defect', reason: 'first' },
    { finding: blind, rating: 'valid', reason: 'second' },
  ];
  assert.throws(() => scoreRuns(conflictOmitted), /quality two different answers/);

  const first = {
    matches: [],
    adjudications: [
      { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
      { finding: 'F-0000000002', rating: 'wrong' },
    ],
  };
  assert.deepEqual(
    score.judgeAgreement(first, {
      matches: [],
      adjudications: [{ finding: 'F-0000000001', rating: 'valid', quality: 'nit' }],
    }),
    { answers: 1, agreed: 1, rate: 1, matchAnswers: 0, matchChecked: 0 },
  );
  assert.deepEqual(
    score.judgeAgreement(first, {
      matches: [],
      adjudications: [
        { finding: 'F-0000000001', rating: 'valid', quality: 'nit' },
        { finding: 'F-0000000002', rating: 'wrong' },
      ],
    }),
    { answers: 2, agreed: 2, rate: 1, matchAnswers: 0, matchChecked: 0 },
  );
  assert.deepEqual(
    score.judgeAgreement(first, {
      matches: [],
      adjudications: [
        { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
        { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
        { finding: 'F-0000000002', rating: 'valid', quality: 'nit' },
      ],
    }),
    { answers: 2, agreed: 1, rate: 0.5, matchAnswers: 0, matchChecked: 0 },
  );
  assert.throws(
    () =>
      score.judgeAgreement(first, {
        matches: [],
        adjudications: [
          { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
          { finding: 'F-0000000001', rating: 'wrong' },
        ],
      }),
    /F-0000000001 two different answers/,
  );
  assert.throws(
    () =>
      score.judgeAgreement(first, {
        matches: [],
        adjudications: [
          { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
          { finding: 'F-0000000001', rating: 'valid', quality: 'nit' },
        ],
      }),
    /F-0000000001 quality two different answers/,
  );
  assert.throws(
    () =>
      score.judgeAgreement(first, {
        matches: [],
        adjudications: [
          { finding: 'F-0000000001', rating: 'valid', quality: 'defect' },
          { finding: 'F-0000000001', rating: 'valid' },
        ],
      }),
    /F-0000000001 quality two different answers/,
  );
  assert.throws(
    () =>
      score.judgeAgreement(first, {
        matches: [],
        adjudications: [{ finding: 'F-0000000001', rating: 'valid', quality: 'minor' }],
      }),
    /judgments-second\.json has quality minor/,
  );
  assert.throws(
    () =>
      score.judgeAgreement(first, {
        matches: [],
        adjudications: [{ finding: 'F-0000000002', rating: 'wrong', quality: 'defect' }],
      }),
    /judgments-second\.json sets quality defect on non-valid finding F-0000000002/,
  );

  const finding = {
    id: 'code-7/C3/run-1/correctness#1',
    blind: 'F-1111111111',
    files: [{ file: 'src/other.mjs', start: 1, end: 1 }],
  };
  const known = [{ id: 'D1', locator: 'src/sync.mjs:1', fix: 'd1.patch' }];
  assert.throws(
    () =>
      score.fixPlan({
        findings: [finding],
        known,
        judgments: {
          matches: [],
          adjudications: [{ finding: finding.blind, rating: 'valid', quality: 'minor', reason: 'r' }],
        },
      }),
    /judgments\.json has quality minor/,
  );
  assert.throws(
    () =>
      score.fixPlan({
        findings: [finding],
        known,
        judgments: {
          matches: [],
          adjudications: [{ finding: finding.blind, rating: 'wrong', quality: 'nit', reason: 'r' }],
        },
      }),
    /judgments\.json sets quality nit on non-valid finding F-1111111111/,
  );
  assert.throws(
    () =>
      score.fixPlan({
        findings: [finding],
        known,
        judgments: {
          matches: [],
          adjudications: [
            { finding: finding.blind, rating: 'valid', quality: 'defect', reason: 'r1' },
            { finding: finding.blind, rating: 'valid', reason: 'r2' },
          ],
        },
      }),
    /quality two different answers/,
  );
});

test('controlSection scopes quality rows per split so legacy heldout controls omit them', () => {
  const fixture = gridFixture(
    {
      'ctrl-dev': { split: 'dev', known: [] },
      'ctrl-heldout': { split: 'heldout', known: [] },
    },
    [
      { case: 'ctrl-dev', config: 'low', single: true, rounds: [[9, 90, 'full', 0, ['valid', 'valid']]] },
      { case: 'ctrl-heldout', config: 'low', single: true, rounds: [[10, 100, 'full', 0, ['valid']]] },
    ],
  );
  for (const entry of fixture.pairs.cases) entry.control = true;

  const idByBlind = new Map(fixture.findings.findings.map((finding) => [finding.blind, finding.id]));
  const qualityById = new Map([
    ['ctrl-dev/C1-low/run-1/full#1', 'defect'],
    ['ctrl-dev/C1-low/run-1/full#2', 'plausible'],
  ]);
  for (const entry of fixture.judgments.adjudications) {
    const quality = qualityById.get(idByBlind.get(entry.finding));
    if (quality) entry.quality = quality;
  }

  const scores = scoreRuns(fixture);
  const report = renderReport(scores, { configs: ['low'] });

  const devTable = tableAfter(report, '### Controls: dev');
  assert.ok(devTable.includes('| Valid extra defects per run | 1.00 |'));
  assert.ok(devTable.includes('| Valid extra plausible per run | 1.00 |'));
  assert.ok(devTable.includes('| Valid extra nits per run | 0.00 |'));

  const heldoutTable = tableAfter(report, '### Controls: heldout');
  for (const label of [
    'Valid extra defects per run',
    'Valid extra plausible per run',
    'Valid extra nits per run',
  ]) {
    assert.equal(
      heldoutTable.some((line) => line.includes(label)),
      false,
      `heldout control table must omit ${label}`,
    );
  }
});
