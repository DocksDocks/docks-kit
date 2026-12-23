import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { resolveDocksKit } from "./docks-kit-cli-core.ts";
import {
  type Dispatch,
  dispatchRow,
  parseDispatch,
  telemetryEnabledSinceAsync,
} from "./review-telemetry-core.ts";

const MAX_SPAWN_ROUTES = 256;
const spawnRoutes = new Map<string, ReadonlyArray<string>>();

function getSpawnRoutes(key: string): ReadonlyArray<string> | undefined {
  const routes = spawnRoutes.get(key);
  if (routes !== undefined) {
    spawnRoutes.delete(key);
    spawnRoutes.set(key, routes);
  }
  return routes;
}

function record(row: Readonly<Record<string, unknown>>): void {
  const child = spawn(resolveDocksKit(), ["telemetry", "record"], {
    detached: true,
    shell: false,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(row));
  child.unref();
}

export default function reviewTelemetry(pi: ExtensionAPI): void {
  let tracked: { readonly dispatch: Dispatch; readonly startedAt: number } | "skip" | undefined;

  pi.on("before_subagent_spawn", async (event, ctx) => {
    const key = `${ctx.agent.id}\n${event.agent.toLowerCase()}`;
    spawnRoutes.delete(key);
    spawnRoutes.set(key, [...event.patterns]);
    while (spawnRoutes.size > MAX_SPAWN_ROUTES) {
      const oldest = spawnRoutes.keys().next().value;
      if (oldest === undefined) break;
      spawnRoutes.delete(oldest);
    }
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (tracked !== undefined || ctx.agent.kind !== "sub" || event.reason !== "prompt")
      return undefined;
    const dispatch = parseDispatch(event.prompt);
    if (dispatch === undefined) return undefined;
    const startedAt = Date.now();
    let enabledSince: number | undefined;
    try {
      enabledSince = await telemetryEnabledSinceAsync(homedir());
    } catch {
      enabledSince = undefined;
    }
    tracked =
      enabledSince !== undefined && enabledSince <= startedAt ? { dispatch, startedAt } : "skip";
    return undefined;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (typeof tracked !== "object" || event.willContinue === true) return;
    try {
      record(
        dispatchRow({
          dispatch: tracked.dispatch,
          sessionId: ctx.sessionManager.getSessionId(),
          agent: ctx.agent.name,
          startedAt: tracked.startedAt,
          endedAt: Math.max(tracked.startedAt, Date.now()),
          messages: event.messages,
          routes:
            ctx.agent.parentId === undefined
              ? undefined
              : getSpawnRoutes(`${ctx.agent.parentId}\n${ctx.agent.name.toLowerCase()}`),
          ompVersion: pi.pi.VERSION,
        }),
      );
    } catch {
      return;
    }
  });
}
