import { spawnSync } from "node:child_process";

export function runChild(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): string {
  const result = spawnSync(command, [...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const call = `${command} ${args.join(" ")}`;
  if (result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT") {
    throw new Error(`${call} did not end within ${timeoutMs / 1000} s`);
  }
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${call} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export async function fetchJson(
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return { ok: false, status: response.status, body: undefined };
    return { ok: true, status: response.status, body: await response.json() };
  } catch (error) {
    if (signal.aborted) {
      throw new Error(`${url} did not answer within ${timeoutMs / 1000} s`, { cause: error });
    }
    throw error;
  }
}
