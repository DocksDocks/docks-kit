import path from "node:path";

import { Effect } from "effect";

import { rawPlatform } from "../runtime/os";
import { PlanFiles, PlanProcess } from "./services";

export type Recovered<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly cause: string };

const ARGUMENT_WITHOUT_PROC = "the bytes of an argument cannot be recovered without /proc";
const ARGUMENT_UNMATCHED =
  "the bytes of an argument cannot be recovered: /proc/self/cmdline does not match the arguments";
const WORKING_FOLDER_LOST =
  "the bytes of the working folder cannot be recovered without /proc or pwd -P";

const PATHS_ARE_BYTES = rawPlatform() !== "darwin" && rawPlatform() !== "win32";

const procFile = (name: string): string =>
  path.join(process.env["PLAN_CLI_PROC_ROOT"] || "/proc", "self", name);

export const asBytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

export const utf8Text = (bytes: string): string | undefined => {
  const text = Buffer.from(bytes, "latin1").toString("utf8");
  return asBytes(text) === bytes ? text : undefined;
};

const REPLACEMENTS = /\uFFFD+/g;

export const argumentBytes = Effect.fn("plan.argumentBytes")(function* (
  args: ReadonlyArray<string>,
) {
  const files = yield* PlanFiles;

  const commandLine = yield* files
    .readBytes(procFile("cmdline"))
    .pipe(Effect.catchTag("FileError", () => Effect.undefined));
  const lost = PATHS_ARE_BYTES && args.some((arg) => arg.includes("\uFFFD"));
  if (commandLine === undefined) {
    const recovered: Recovered<ReadonlyArray<string>> = lost
      ? { ok: false, cause: ARGUMENT_WITHOUT_PROC }
      : { ok: true, value: args.map(asBytes) };
    return recovered;
  }

  const words = commandLine.toString("latin1").split("\0").slice(0, -1);
  const tail = args.length === 0 ? [] : words.slice(-args.length);
  const decoded = (word: string): string =>
    Buffer.from(word, "latin1").toString("utf8").replace(REPLACEMENTS, "\uFFFD");
  const matched =
    tail.length === args.length &&
    tail.every((word, index) => decoded(word) === args[index]?.replace(REPLACEMENTS, "\uFFFD"));
  const recovered: Recovered<ReadonlyArray<string>> = matched
    ? { ok: true, value: tail }
    : lost
      ? { ok: false, cause: ARGUMENT_UNMATCHED }
      : { ok: true, value: args.map(asBytes) };
  return recovered;
});

export const workingFolderBytes = Effect.fn("plan.workingFolderBytes")(function* () {
  const files = yield* PlanFiles;
  const target = yield* files
    .linkTarget(procFile("cwd"))
    .pipe(Effect.catchTag("FileError", () => Effect.undefined));
  if (target !== undefined) {
    const recovered: Recovered<string> = { ok: true, value: target.toString("latin1") };
    return recovered;
  }
  const cwd = process.cwd();
  if (!PATHS_ARE_BYTES || !cwd.includes("\uFFFD")) {
    const recovered: Recovered<string> = { ok: true, value: asBytes(cwd) };
    return recovered;
  }
  const processes = yield* PlanProcess;
  const printed = yield* processes
    .run("pwd", ["-P"], { encoding: "latin1" })
    .pipe(Effect.catchTag("SpawnError", () => Effect.undefined));
  const folder =
    printed?.error === undefined && printed?.status === 0 ? printed.stdout.replace(/\n$/, "") : "";
  const recovered: Recovered<string> = folder.startsWith("/")
    ? { ok: true, value: folder }
    : { ok: false, cause: WORKING_FOLDER_LOST };
  return recovered;
});
