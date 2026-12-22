/**
 * One CLI bundle for the whole unit run.
 *
 * Vitest forks a worker per test file batch, and each worker would otherwise
 * build its own bundle. Building here and naming the result in the environment
 * makes the run pay for one build: `cliEntry()` prefers the named entry.
 * A value already present in the environment is left alone, so
 * `DOCKS_KIT_TEST_CLI_ENTRY=cli/src/main.ts bun run test:unit` still runs every
 * spawning suite against the TypeScript entry.
 */
import {
  CLI_ENTRY_ENV,
  GH_STUB_ENTRY_ENV,
  GH_STUB_SOURCE,
  buildCliEntry,
  buildGhStubEntry,
  processCliEntryPath,
  removeCliEntry,
} from "./cliEntry";
import { cleanupTemporaryDirs, removeAtExit, temporaryDir } from "./goldenResources";
import { TALK_BUILD_DIR_ENV } from "./talk/sharedBuild";

let owned: string | undefined;
let ownedGhStub: string | undefined;
let ownedTalkBuildDir: string | undefined;

export function setup(): void {
  const existing = process.env[CLI_ENTRY_ENV];
  if (existing === undefined || existing === "") {
    owned = buildCliEntry(processCliEntryPath());
    // Vitest runs no teardown on SIGINT; the exit and signal path removes the bundle.
    removeAtExit(owned);
    process.env[CLI_ENTRY_ENV] = owned;
  }
  const existingGhStub = process.env[GH_STUB_ENTRY_ENV];
  if (existingGhStub === undefined || existingGhStub === "") {
    ownedGhStub = buildGhStubEntry(processCliEntryPath(GH_STUB_SOURCE));
    removeAtExit(ownedGhStub);
    process.env[GH_STUB_ENTRY_ENV] = ownedGhStub;
  }
  const existingTalkBuild = process.env[TALK_BUILD_DIR_ENV];
  if (existingTalkBuild === undefined || existingTalkBuild === "") {
    ownedTalkBuildDir = temporaryDir("docks-kit-talk-build-");
    process.env[TALK_BUILD_DIR_ENV] = ownedTalkBuildDir;
  }
}

export function teardown(): void {
  if (owned !== undefined) {
    removeCliEntry(owned);
    delete process.env[CLI_ENTRY_ENV];
    owned = undefined;
  }
  if (ownedGhStub !== undefined) {
    removeCliEntry(ownedGhStub);
    delete process.env[GH_STUB_ENTRY_ENV];
    ownedGhStub = undefined;
  }
  if (ownedTalkBuildDir !== undefined) {
    cleanupTemporaryDirs();
    delete process.env[TALK_BUILD_DIR_ENV];
    ownedTalkBuildDir = undefined;
  }
}
