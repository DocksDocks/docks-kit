/**
 * The suite cleanup of a test file, apart from what it removes.
 */
import { afterAll } from "vitest";

/**
 * Register `cleanup` as the one `afterAll` hook of the calling file, with the
 * explicit limit `limitMs` in place of the configured hook limit. A cleanup
 * that overruns it fails the hook (`Hook timed out in <limitMs>ms`); nothing
 * retries it.
 */
export function registerSuiteCleanup(cleanup: () => void | Promise<void>, limitMs: number): void {
  afterAll(cleanup, limitMs);
}
