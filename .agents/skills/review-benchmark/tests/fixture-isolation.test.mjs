// Plan #340: the setup file isolates every test of the project, also a test that starts a plain git child with no
// per-call filter. This file plants git variables at its top level, which runs before the setup file prepares its
// test, so only the project-wide environment replacement of the setup file stands between them and the child.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';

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
