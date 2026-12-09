import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';

const repo = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const RESULTS = '.agents/skills/review-benchmark/results.md';
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

// results.md is the log of every benchmark decision. A later entry may correct an earlier one, but no commit may
// rewrite one, so the file at the merge base with origin/main must still start the file.
test('results.md only grows at its end', () => {
  const base = git('merge-base', 'HEAD', 'refs/remotes/origin/main').trim();
  const before = git('show', `${base}:${RESULTS}`);
  const now = fs.readFileSync(path.join(repo, RESULTS), 'utf8');
  assert.ok(
    now.startsWith(before),
    `${RESULTS} is append-only: restore the earlier entries as they are at ${base.slice(0, 12)} and add a new entry at the end`,
  );
});
