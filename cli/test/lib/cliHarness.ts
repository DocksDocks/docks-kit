import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished } from "vitest";

import type { CliResult } from "./cliEntry";
import { gitEnv } from "./gitFixture";
import { copyEmptyGitRepo } from "./gitSandbox";

export const IS_ROOT = process.getuid?.() === 0;

export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

export type FixtureOptions = {
  readonly git?: boolean;
  readonly files?: Readonly<Record<string, string | undefined>>;
  readonly links?: Readonly<Record<string, string>>;
  readonly dirs?: ReadonlyArray<string>;
  readonly modes?: Readonly<Record<string, number>>;
};

export type Fixture = {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
};

export function createFixture(
  options: FixtureOptions = {},
  registerCleanup?: (cleanup: () => void) => void,
): { readonly fixture: Fixture; readonly cleanup: () => void } {
  const { git = false, files = {}, links = {}, dirs = [], modes = {} } = options;
  const rawDir = mkdtempSync(join(tmpdir(), "agent-docs-"));
  const locked: Array<string> = [];
  const cleanup = (): void => {
    for (const path of locked) chmodSync(path, 0o700);
    rmSync(rawDir, { recursive: true, force: true });
  };
  registerCleanup?.(cleanup);
  const dir = realpathSync(rawDir);
  const env = gitEnv({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.excludesFile",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CEILING_DIRECTORIES: dirname(dir),
  });
  if (git) copyEmptyGitRepo(dir);
  const at = (path: string): string => {
    const abs = join(dir, path);
    mkdirSync(dirname(abs), { recursive: true });
    return abs;
  };
  for (const folder of dirs) mkdirSync(join(dir, folder), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    if (text !== undefined) writeFileSync(at(path), text);
  }
  for (const [path, target] of Object.entries(links)) symlinkSync(target, at(path));
  for (const [path, mode] of Object.entries(modes)) {
    chmodSync(join(dir, path), mode);
    locked.push(join(dir, path));
  }
  return { fixture: { dir, env }, cleanup };
}

export function fixture(options: FixtureOptions = {}): Fixture {
  return createFixture(options, onTestFinished).fixture;
}

export function captureInProcess(
  cwd: string,
  env: NodeJS.ProcessEnv,
  execute: () => number,
): CliResult {
  const savedCwd = process.cwd();
  const savedEnv = new Map<string, string | undefined>();
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    savedEnv.set(key, process.env[key]);
  }
  let stdout = "";
  let stderr = "";
  const origStdoutDesc = Object.getOwnPropertyDescriptor(process.stdout, "write");
  const origStderrDesc = Object.getOwnPropertyDescriptor(process.stderr, "write");
  const intercept =
    (target: "stdout" | "stderr"): typeof process.stdout.write =>
    (chunk: string | Uint8Array): boolean => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (target === "stdout") stdout += text;
      else stderr += text;
      return true;
    };
  process.stdout.write = intercept("stdout");
  process.stderr.write = intercept("stderr");
  try {
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.chdir(cwd);
    const status = execute();
    return { status, stdout, stderr };
  } finally {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) {
      if (!savedEnv.has(key)) delete process.env[key];
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (origStdoutDesc === undefined) Reflect.deleteProperty(process.stdout, "write");
    else Object.defineProperty(process.stdout, "write", origStdoutDesc);
    if (origStderrDesc === undefined) Reflect.deleteProperty(process.stderr, "write");
    else Object.defineProperty(process.stderr, "write", origStderrDesc);
  }
}

export function output(lines: ReadonlyArray<string>): string {
  return lines.map((line) => `${line}\n`).join("");
}

export function expectRun(
  result: CliResult,
  status: number,
  lines: ReadonlyArray<string>,
  stderr = "",
): void {
  expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
    status,
    stdout: output(lines),
    stderr,
  });
}
