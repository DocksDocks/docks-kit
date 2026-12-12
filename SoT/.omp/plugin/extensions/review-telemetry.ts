import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { resolveDocksKit } from "./hygiene-core.ts";
import { type Dispatch, dispatchRow, parseDispatch } from "./review-telemetry-core.ts";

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
  let dispatch: Dispatch | undefined;
  let startedAt: number | undefined;

  pi.on("before_subagent_spawn", async (event, ctx) => {
    spawnRoutes.set(`${ctx.agent.id}\n${event.agent.toLowerCase()}`, event.patterns);
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent.kind === "sub" && event.reason === "prompt")
      dispatch ??= parseDispatch(event.prompt);
    return undefined;
  });

  pi.on("agent_start", async () => {
    if (dispatch !== undefined) startedAt ??= Date.now();
  });

  pi.on("agent_end", async (event, ctx) => {
    if (dispatch === undefined || startedAt === undefined || event.willContinue === true) return;
    try {
      record(
        dispatchRow({
          dispatch,
          sessionId: ctx.sessionManager.getSessionId(),
          agent: ctx.agent.name,
          startedAt,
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
