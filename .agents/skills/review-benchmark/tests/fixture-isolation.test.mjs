// Plan #340: the setup file isolates every test of the project, also a test that starts a plain git child with no
// per-call filter. This file plants git variables at its top level, which runs before the setup file prepares its
// test, so only the project-wide environment replacement of the setup file stands between them and the child.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';

import {
  beginFixtureEnvironment,
  cachedTemplateRepo,
  endFixtureEnvironment,
  fixtureGitConfig,
  fixtureTemplate,
  fixtureTemplateSetting,
  loopRepo,
  neutralScratch,
} from './helpers.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inherited-git-'));
const sentinel = path.join(root, 'sentinel-objects');
fs.mkdirSync(sentinel);
const trace = path.join(root, 'git-trace');
const planted = { GIT_OBJECT_DIRECTORY: sentinel, GIT_TRACE: trace };
const before = Object.fromEntries(Object.keys(planted).map((key) => [key, process.env[key]]));
Object.assign(process.env, planted);
afterAll(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('a plain git child of a project test gets no git variable that the test worker inherited (#340)', () => {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgSign=false'];
  const git = (...args) => spawnSync('git', [...identity, ...args], { cwd: repo, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  assert.equal(git('add', 'a.txt').status, 0);
  const commit = git('commit', '-q', '-m', 'a');
  assert.equal(commit.status, 0, commit.stderr);
  assert.deepEqual(fs.readdirSync(sentinel), [], 'no git wrote to the inherited object store');
  assert.equal(fs.existsSync(trace), false, 'no git wrote the inherited trace file');
});

test('mutating global git config and fixture template before building a cached repo does not poison the cache', () => {
  const setContext = spawnSync('git', ['config', '--file', fixtureGitConfig(), 'diff.context', '0'], {
    encoding: 'utf8',
  });
  assert.equal(setContext.status, 0, setContext.stderr);
  const templateDescription = path.join(fixtureTemplate(), 'description');
  fs.writeFileSync(templateDescription, 'mutated fixture template\n');

  const first = loopRepo();
  assert.equal(fs.existsSync(path.join(first.repo, '.git', 'description')), false);
  assert.match(first.patches.D1, /^@@ -2,7 \+2,7 @@/m);
  assert.ok(first.patches.D1.includes(' export const v4 = 4;\n'));

  assert.equal(fs.existsSync(templateDescription), true);
  const readContext = spawnSync('git', ['config', '--file', fixtureGitConfig(), '--get', 'diff.context'], {
    encoding: 'utf8',
  });
  assert.equal(readContext.stdout.trim(), '0');
});

test('a second test gets a pristine cached repo after an earlier test mutated its own git config and template', () => {
  const second = loopRepo();
  assert.equal(fs.existsSync(path.join(second.repo, '.git', 'description')), false);
  assert.match(second.patches.D1, /^@@ -2,7 \+2,7 @@/m);
  assert.ok(second.patches.D1.includes(' export const v4 = 4;\n'));
});

test('cachedTemplateRepo isolates GIT_DIR and GIT_WORK_TREE and copies symlinks verbatim', () => {
  const dest = path.join(neutralScratch(), 'repo');
  const fakeGitDir = path.join(root, 'missing-git-dir');
  process.env.GIT_DIR = fakeGitDir;
  process.env.GIT_WORK_TREE = path.join(root, 'missing-work-tree');
  cachedTemplateRepo('isolation-symlink-probe', dest, (repo) => {
    const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    fs.symlinkSync('missing-target', path.join(repo, 'dangling'));
  });
  assert.equal(fs.readlinkSync(path.join(dest, 'dangling')), 'missing-target');
  assert.equal(process.env.GIT_DIR, fakeGitDir);
});

test('TMPDIR containing __FIXTURE_TEMPLATE_TOKEN__ still produces a valid init.templateDir gitconfig', () => {
  endFixtureEnvironment();
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-tmpdir-'));
  const sentinelTmp = path.join(parent, '__FIXTURE_TEMPLATE_TOKEN__');
  fs.mkdirSync(sentinelTmp);
  try {
    process.env.TMPDIR = sentinelTmp;
    process.env.TMP = sentinelTmp;
    process.env.TEMP = sentinelTmp;

    beginFixtureEnvironment();
    const firstTemplate = fixtureTemplate();
    assert.ok(firstTemplate.startsWith(sentinelTmp));
    assert.equal(fixtureTemplateSetting(), firstTemplate);

    endFixtureEnvironment();
    beginFixtureEnvironment();
    const secondTemplate = fixtureTemplate();
    assert.ok(secondTemplate.startsWith(sentinelTmp));
    assert.equal(fixtureTemplateSetting(), secondTemplate);
  } finally {
    endFixtureEnvironment();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
