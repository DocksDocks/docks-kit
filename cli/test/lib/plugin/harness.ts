import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, onTestFinished } from "vitest";
import config from "../../../scripts/pluginContent/config.json" with { type: "json" };

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const TALK_EXTENSION = join(REPO_ROOT, config.pluginDir, "extensions", "talk.js");

export function tempRoot(prefix = "kit-plugin-", base: string = tmpdir()): string {
  const root = mkdtempSync(join(base, prefix));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function copyFixture(options?: {
  readonly subdir?: string;
  readonly prefix?: string;
}): string {
  const prefix = options?.prefix ?? "kit-plugin-";
  const relativeDir =
    options?.subdir === undefined ? config.pluginDir : `${config.pluginDir}/${options.subdir}`;
  const root = tempRoot(prefix);
  cpSync(join(REPO_ROOT, relativeDir), join(root, relativeDir), {
    recursive: true,
    filter: (source) => source !== TALK_EXTENSION,
  });
  return root;
}

export function edit(root: string, relative: string, change: (text: string) => string): void {
  const file = join(root, relative);
  const before = readFileSync(file, "utf8");
  const after = change(before);
  expect(after, `the planted change did not change ${relative}`).not.toBe(before);
  writeFileSync(file, after);
}

export function plant(root: string, relative: string, text: string): void {
  const file = join(root, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export function expectFailure(
  failures: ReadonlyArray<string>,
  target: string,
  detail: string,
): void {
  expect(
    failures.some((failure) => failure.includes(target) && failure.includes(detail)),
    `no failure names ${target} with "${detail}"; failures: ${JSON.stringify(failures)}`,
  ).toBe(true);
}
