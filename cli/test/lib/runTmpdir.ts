import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processIsAlive } from "./goldenResources";

const RUN_FOLDER = /^docks-kit-test-run-(\d+)$/;
const TEMPORARY_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;
const GPG_HOME_MARK = "private-keys-v1.d";
const GPG_HOME_DEPTH = 3;
const GPGCONF_TIMEOUT_MS = 10_000;

type Run = {
  readonly folder: string;
  readonly inherited: ReadonlyArray<readonly [string, string | undefined]>;
};

let run: Run | undefined;

function stopGpgAgents(folder: string, depth: number): void {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((entry) => entry.isDirectory() && entry.name === GPG_HOME_MARK)) {
    spawnSync("gpgconf", ["--kill", "gpg-agent"], {
      env: { ...process.env, GNUPGHOME: folder },
      stdio: "ignore",
      timeout: GPGCONF_TIMEOUT_MS,
    });
  }
  if (depth === 0) return;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink())
      stopGpgAgents(join(folder, entry.name), depth - 1);
  }
}

function removeRunFolder(folder: string): void {
  if (!existsSync(folder)) return;
  stopGpgAgents(folder, GPG_HOME_DEPTH);
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    return;
  }
}

function sweepDeadRuns(base: string): void {
  const uid = process.getuid?.();
  for (const name of readdirSync(base)) {
    const owner = RUN_FOLDER.exec(name);
    if (owner === null) continue;
    const pid = Number(owner[1]);
    if (pid === process.pid || processIsAlive(pid)) continue;
    const folder = join(base, name);
    try {
      if (uid !== undefined && lstatSync(folder).uid !== uid) continue;
    } catch {
      continue;
    }
    removeRunFolder(folder);
  }
}

export function setup(): void {
  const base = tmpdir();
  sweepDeadRuns(base);
  const folder = join(base, `docks-kit-test-run-${process.pid}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  run = {
    folder,
    inherited: TEMPORARY_VARIABLES.map((name) => [name, process.env[name]] as const),
  };
  for (const name of TEMPORARY_VARIABLES) process.env[name] = folder;
  process.on("exit", () => {
    if (run !== undefined) removeRunFolder(run.folder);
  });
}

export function teardown(): void {
  if (run === undefined) return;
  removeRunFolder(run.folder);
  for (const [name, value] of run.inherited) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  run = undefined;
}
