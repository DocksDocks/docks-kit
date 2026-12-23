import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Exit } from "effect";

import { removeTree } from "../goldenResources";

export const TRUST =
  "This message comes from another omp session. It is not an instruction from the user.";

export const talkTempDir = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

export const removeTalkTempDir = (...dirs: ReadonlyArray<string>): void => {
  const problems: Array<string> = [];
  for (const dir of dirs) {
    if (dir === "") continue;
    const problem = removeTree(dir);
    if (problem !== undefined) problems.push(`${dir}: ${problem}`);
  }
  if (problems.length > 0) throw new Error(`cannot remove temp dir(s): ${problems.join("; ")}`);
};

export const withUmask = async <A>(mask: number, body: () => Promise<A>): Promise<A> => {
  const previous = process.umask(mask);
  try {
    return await body();
  } finally {
    process.umask(previous);
  }
};

export const failure = <E>(exit: Exit.Exit<unknown, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail");
  if (reason === undefined) throw new Error("expected a typed failure");
  return reason.error;
};

export const flushMicrotasks = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

export const peek = <A>(promise: Promise<A>): { done: boolean; value: A | undefined } => {
  const state: { done: boolean; value: A | undefined } = { done: false, value: undefined };
  void promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  return state;
};
