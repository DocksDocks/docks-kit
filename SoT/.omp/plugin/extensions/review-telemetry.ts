import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { resolveDocksKit } from "./docks-kit-cli-core.ts";
import {
  type Dispatch,
  dispatchRow,
  parseDispatch,
  telemetryEnabledSince,
} from "./review-telemetry-core.ts";

const spawnRoutes = new Map<string, ReadonlyArray<string>>();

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
    spawnRoutes.set(`${ctx.agent.id}\n${event.agent.toLowerCase()}`, event.patterns);
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (tracked !== undefined || ctx.agent.kind !== "sub" || event.reason !== "prompt")
      return undefined;
    const dispatch = parseDispatch(event.prompt);
    if (dispatch === undefined) return undefined;
    let enabledSince: number | undefined;
    try {
      enabledSince = telemetryEnabledSince(homedir());
    } catch {
      enabledSince = undefined;
    }
    const startedAt = Date.now();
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
          endedAt: Date.now(),
          messages: event.messages,
          routes: spawnRoutes.get(`${ctx.agent.parentId}\n${ctx.agent.name}`),
          ompVersion: pi.pi.VERSION,
        }),
      );
    } catch {
      return;
    }
  });
}
