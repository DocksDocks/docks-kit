// The setup file of the review-benchmark test project. Every test gets fixture state of its own: the environment of
// this process keeps only the allow-listed names, git reads a global config of the fixture whose init.templateDir is
// an empty folder, and no Bun launch loads a `.env` file. Vitest runs the test-finished callbacks after `afterEach`,
// in reverse order, so this one, registered before the test body, runs last: every cleanup of the test still sees
// the fixture environment, and the inherited environment comes back once, at the end.
import { beforeEach } from 'vitest';

import { beginFixtureEnvironment, endFixtureEnvironment } from './helpers.mjs';

beforeEach(({ onTestFinished }) => {
  beginFixtureEnvironment();
  onTestFinished(endFixtureEnvironment);
});
