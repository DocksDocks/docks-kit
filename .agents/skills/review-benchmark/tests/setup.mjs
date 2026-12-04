// The setup file of the review-benchmark test project. Every test gets fixture state of its own: the environment of
// this process keeps only the allow-listed names, git reads a global config of the fixture whose init.templateDir is
// an empty folder, and no Bun launch loads a `.env` file. The inherited environment comes back after the test.
import { afterEach, beforeEach } from 'vitest';

import { beginFixtureEnvironment, endFixtureEnvironment } from './helpers.mjs';

beforeEach(beginFixtureEnvironment);
afterEach(endFixtureEnvironment);
