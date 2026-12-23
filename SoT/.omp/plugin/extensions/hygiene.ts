/**
 * docks-kit-omp extension: workspace hygiene for omp sessions.
 *
 * - The tools scratch_new, scratch_remove, and tidy_report run docks-kit.
 * - The tool_result handler records each resource that a bash command
 *   creates, and it adds a reminder that names the cleanup command.
 * - The tool_call handler reads the stash list before a `git stash` command,
 *   so the tool_result handler can name the stash entry that the command
 *   added. The tool_execution_end handler drops the list of a blocked call.
 * - The session_stop handler lists the recorded resources that still exist.
 * - The session_start handler of a main session starts `docks-kit tidy --apply`
 *   in the background, at most one time in each sweep interval. When the
 *   sweep cannot start, the next tool result of the main session tells why.
 *   For an npm install, it also compares the docks-kit CLI version, and
 *   before_agent_start gives the agent the fix.
 *
 * The rules live in `hygiene-core.ts`; this file turns the omp events into
 * calls of the core and keeps the state that the handlers share. It imports
 * only node: modules, cores, and SDK types that Bun erases, so omp loads
 * it without a package install. No subprocess uses a command interpreter.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@oh-my-pi/pi-coding-agent";
import {
  cliVersionNotice,
  npmInstallVersion,
  resolveDocksKit,
  runDocksKit,
  toError,
} from "./docks-kit-cli-core.ts";
import {
  createDockerCheckCache,
  createdStashes,
  creationReminder,
  detectResources,
  type HygieneResource,
  REPORT_TIMEOUT_MS,
  resourceKey,
  SCRATCH_TIMEOUT_MS,
  STASH_SNAPSHOT_TIMEOUT_MS,
  stashList,
  type StashListCache,
  stillExists,
  stopReminder,
} from "./hygiene-core.ts";
import {
  extractAskPromptText,
  guardBashSegments,
  guardEvalCode,
  isAskApprovalValid,
} from "./hygiene-guards-core.ts";
import {
  commandBaseName,
  lastAbsoluteLine,
  matchesTrigger,
  ROOT_SCOPE,
  type ScopedSegment,
  scopedSegments,
  ShellNestingLimitError,
} from "./hygiene-shell-core.ts";
import { claimSweep, mtimeMs, STAMP_FILE, sweepDue } from "./hygiene-sweep-core.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_NOTICE_WAIT_MS = 500;
const CHECK_RUNNING = Symbol("CLI version check running");

function installVersion(): string | undefined {
  return npmInstallVersion(PACKAGE_ROOT, homedir());
}

// ---------------------------------------------------------------- ledger ----

const MAX_REMINDED = 1_024;
const MAX_PENDING_LEDGER = 1_024;
const MAX_STASH_SNAPSHOTS = 256;
const MAX_PARSED_SEGMENTS = 256;
const MAX_ASK_PROMPTS = 64;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Module state shared across sessions of one omp process. A pending entry
 * holds the latest resource recorded under its key, and a stop names it while
 * it exists, applying its result only while the key still holds that exact
 * record. Reminded keys stay suppressed until evicted past MAX_REMINDED.
 */
const pendingLedger = new Map<string, HygieneResource>();
const reminded = new Set<string>();

function markReminded(key: string): void {
  reminded.add(key);
  while (reminded.size > MAX_REMINDED) {
    const oldest = reminded.values().next().value;
    if (oldest === undefined) break;
    reminded.delete(oldest);
  }
}

function isStalePathResource(resource: HygieneResource): boolean {
  switch (resource.kind) {
    case "worktree":
    case "scratch":
    case "tempDir":
    case "tempFile":
      return !existsSync(resource.path);
    default:
      return false;
  }
}

function reclaimStalePending(): void {
  for (const [key, resource] of pendingLedger) {
    if (isStalePathResource(resource)) pendingLedger.delete(key);
  }
}

/**
 * Resource detection creates a fresh object for each creation. A pending stop
 * checks that object's identity before it applies its result. Reminded keys stay skipped.
 */
function recordResource(resource: HygieneResource): void {
  const key = resourceKey(resource);
  if (reminded.has(key)) return;
  if (!pendingLedger.has(key) && pendingLedger.size >= MAX_PENDING_LEDGER) {
    reclaimStalePending();
  }
  setBounded(pendingLedger, key, resource, MAX_PENDING_LEDGER);
}

/**
 * The stash IDs of each directory of a bash call before the call ran, keyed
 * by tool call ID. The tool_result handler takes the snapshot out. omp sends
 * no tool_result for a call that it blocks or that the user denies after the
 * tool_call handler, but it sends tool_execution_end for each call after its
 * tool_result, so that handler removes the snapshot of such a call.
 */
const stashSnapshots = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>();
const parsedSegmentsCache = new Map<string, ReadonlyArray<ScopedSegment>>();

function textResult(
  text: string,
  details: Record<string, unknown>,
): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details };
}

/**
 * The command of a bash call that TRIGGER matches and the session folder, else
 * undefined. The bash tool of omp 19.3 and later has no folder input, so the
 * command starts in the session folder; detectResources follows a leading `cd`.
 */
function bashCall(
  event: ToolCallEvent | ToolResultEvent,
  ctx: ExtensionContext,
): { command: string; cwd: string } | undefined {
  if (event.toolName !== "bash") return undefined;
  const command = event.input?.["command"];
  if (typeof command !== "string" || !matchesTrigger(command)) return undefined;
  return { command, cwd: ctx.cwd };
}

function mayStashSegments(segments: ReadonlyArray<ScopedSegment>): boolean {
  return segments.some(
    (segment) =>
      segment.words.some((word) => commandBaseName(word).toLowerCase() === "git") &&
      segment.words.includes("stash"),
  );
}

/**
 * Before a bash call runs, reads the stash list of each directory where the
 * call can add a stash entry. createdStashes compares it with the list after
 * the call. Only this comparison proves which entries the call can have
 * added:
 *
 * - `git stash push -q` prints nothing, also when it adds an entry.
 * - With nothing to save, it adds no entry, and `refs/stash` still names an
 *   older entry, which can belong to the user.
 * - A tool_result handler cannot read the list as it was before the call.
 *
 * The read delays the command, so it has a short timeout. A directory whose
 * list git cannot read in that time gets no snapshot, so the call then
 * records no stash there.
 */
async function stashesBefore(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  segments: ReadonlyArray<ScopedSegment>,
): Promise<void> {
  if (event.toolName !== "bash" || event.toolCallId === undefined) return;
  const command = event.input?.["command"];
  if (typeof command !== "string" || !mayStashSegments(segments)) return;
  const { stashes } = detectResources(command, ctx.cwd, "", homedir(), process.platform, segments);
  if (stashes.length === 0) return;
  const snapshot = new Map<string, ReadonlySet<string>>();
  await Promise.all(
    stashes.map(async (directory) => {
      const entries = await stashList(["-C", directory], STASH_SNAPSHOT_TIMEOUT_MS);
      if (entries !== undefined) snapshot.set(directory, new Set(entries.map((entry) => entry.id)));
    }),
  );
  setBounded(stashSnapshots, event.toolCallId, snapshot, MAX_STASH_SNAPSHOTS);
}

/**
 * Records each resource that a bash command created and returns its reminder
 * lines and the notes on resources that the command can create.
 */
async function resourceLines(
  event: ToolResultEvent,
  ctx: ExtensionContext,
): Promise<Array<string>> {
  const id = event.toolCallId;
  const snapshot = id === undefined ? undefined : stashSnapshots.get(id);
  const cachedSegments = id === undefined ? undefined : parsedSegmentsCache.get(id);
  if (id !== undefined) {
    stashSnapshots.delete(id);
    parsedSegmentsCache.delete(id);
  }
  const failed = Object.is(event.isError, true);
  // A failed call can still have added a stash entry, as in
  // `git stash push -q && false`, so the stash lists are compared also then.
  if (failed && snapshot === undefined) return [];
  const call = bashCall(event, ctx);
  if (call === undefined) return [];
  const detected = detectResources(
    call.command,
    call.cwd,
    failed
      ? ""
      : () =>
          (event.content ?? [])
            .map((block) => {
              if (block.type !== "text") return "";
              const { text } = block;
              return typeof text === "string" ? text : "";
            })
            .join("\n"),
    homedir(),
    process.platform,
    cachedSegments,
  );
  const resources: Array<HygieneResource> = failed ? [] : detected.resources;
  resources.push(...(await createdStashes(detected.stashes, snapshot)));
  for (const resource of resources) recordResource(resource);
  return [...resources.map(creationReminder), ...(failed ? [] : detected.notes)];
}

// ------------------------------------------------------------- extension ----

export default function docksKitOmp(pi: ExtensionAPI): void {
  const type = pi.arktype;
  const scratchNewParameters = type({
    label: type.string.describe("Short name: letters, digits, dot, underscore, or hyphen"),
  });
  const scratchRemoveParameters = type({
    paths: type.string.array().describe("Absolute paths"),
  });
  /**
   * The message of the error that stopped the last sweep start. The next tool
   * result of the main session shows it one time.
   */
  let sweepError: string | undefined;
  let cliNotice: Promise<string | undefined> | undefined;
  let pendingAsk:
    | { readonly toolName: string; readonly command: string; readonly key: string }
    | undefined;
  let approvedAskCommand: string | undefined;
  const askPrompts = new Map<string, string>();

  const applyGuardBlock = (
    blocked:
      | { readonly block: true; readonly reason: string; readonly tier: "hard" | "ask" }
      | undefined,
    toolName: string,
    rawText: string,
    isSubagent: boolean,
  ): { block: true; reason: string } | undefined => {
    if (blocked === undefined) return undefined;
    if (isSubagent || blocked.tier === "hard") {
      return { block: true, reason: blocked.reason };
    }
    const trimmed = rawText.trim();
    const key = `${toolName}\u0000${trimmed}`;
    if (approvedAskCommand === key) {
      approvedAskCommand = undefined;
      pendingAsk = undefined;
      return undefined;
    }
    approvedAskCommand = undefined;
    pendingAsk = { toolName, command: trimmed, key };
    return { block: true, reason: blocked.reason };
  };

  pi.registerTool({
    name: "scratch_new",
    label: "Scratch New",
    description:
      "Create a private temporary directory under the docks-kit scratch root and return its path. Prefer it over /tmp, also for a single temporary file. Remove it with scratch_remove when the task no longer needs it.",
    parameters: scratchNewParameters,
    async execute(_toolCallId, params, signal) {
      try {
        const output = await runDocksKit(
          ["scratch", "new", "--", params.label],
          signal,
          SCRATCH_TIMEOUT_MS,
        );
        const path = lastAbsoluteLine(output);
        if (path === undefined) throw new Error(`docks-kit scratch new printed no path: ${output}`);
        const resource: HygieneResource = { kind: "scratch", path };
        recordResource(resource);
        return textResult(path, { path });
      } catch (error) {
        throw toError(error, installVersion());
      }
    },
  });

  pi.registerTool({
    name: "scratch_remove",
    label: "Scratch Remove",
    description:
      "Remove temporary files and directories that you created. Use it instead of gio trash, which does not work on a tmpfs /tmp. Accepts only absolute paths inside the docks-kit scratch root, the system temporary directory, /tmp, or /var/tmp (on Windows, only the first two); refuses every other path.",
    parameters: scratchRemoveParameters,
    async execute(_toolCallId, params, signal) {
      try {
        if (params.paths.length === 0) throw new Error("paths must not be empty");
        const relative = params.paths.find((path) => !isAbsolute(path));
        if (relative !== undefined) throw new Error(`path must be absolute: ${relative}`);
        const output = await runDocksKit(
          ["scratch", "remove", ...params.paths],
          signal,
          SCRATCH_TIMEOUT_MS,
        );
        return textResult(output.trim(), { paths: params.paths });
      } catch (error) {
        throw toError(error, installVersion());
      }
    },
  });

  pi.registerTool({
    name: "tidy_report",
    label: "Tidy Report",
    description:
      "List agent leftovers and other disk and memory use (worktrees, containers, orphaned processes, scratch, /tmp, caches, Trash, branches, scheduled jobs, global installs). Read-only.",
    parameters: type({}),
    async execute(_toolCallId, _params, signal) {
      try {
        const output = await runDocksKit(["tidy", "--report"], signal, REPORT_TIMEOUT_MS);
        return textResult(output.trim(), {});
      } catch (error) {
        throw toError(error, installVersion());
      }
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      const isSubagent = ctx.agent?.kind === "sub";
      if (!isSubagent && event.toolName === "ask") {
        if (event.toolCallId !== undefined) {
          setBounded(
            askPrompts,
            event.toolCallId,
            extractAskPromptText(event.input),
            MAX_ASK_PROMPTS,
          );
        }
        return undefined;
      }
      if (!isSubagent && approvedAskCommand !== undefined) {
        const currentKey =
          event.toolName === "bash" && typeof event.input?.["command"] === "string"
            ? `bash\u0000${event.input["command"].trim()}`
            : event.toolName === "eval" && typeof event.input?.["code"] === "string"
              ? `eval\u0000${event.input["code"].trim()}`
              : undefined;
        if (currentKey !== approvedAskCommand) {
          approvedAskCommand = undefined;
        }
      }
      if (event.toolName === "bash") {
        const command = event.input?.["command"];
        if (typeof command === "string") {
          const segments = scopedSegments(command, ROOT_SCOPE);
          const blocked = applyGuardBlock(
            guardBashSegments(segments, ctx.cwd, homedir(), process.env, isSubagent),
            "bash",
            command,
            isSubagent,
          );
          if (blocked !== undefined) return blocked;
          if (event.toolCallId !== undefined) {
            setBounded(parsedSegmentsCache, event.toolCallId, segments, MAX_PARSED_SEGMENTS);
          }
          // omp blocks the call when a tool_call handler throws, so a failed stash
          // read must end here. The call then records no stash.
          try {
            await stashesBefore(event, ctx, segments);
          } catch {
            // Nothing to do: createdStashes finds no snapshot.
          }
        }
        return undefined;
      }
      if (event.toolName === "eval") {
        const code = event.input?.["code"];
        if (typeof code === "string") {
          const blocked = applyGuardBlock(
            guardEvalCode(code, ctx.cwd, homedir(), process.env, isSubagent),
            "eval",
            code,
            isSubagent,
          );
          if (blocked !== undefined) return blocked;
        }
        return undefined;
      }
      return undefined;
    } catch (error) {
      if (error instanceof ShellNestingLimitError || error instanceof RangeError) {
        return { block: true, reason: "Command nesting exceeds guard parser limit." };
      }
      return { block: true, reason: "Command guard failed to parse tool call." };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    const recordedAskPrompt =
      event.toolCallId === undefined ? undefined : askPrompts.get(event.toolCallId);
    if (event.toolCallId !== undefined) {
      askPrompts.delete(event.toolCallId);
    }
    if (ctx.agent?.kind !== "sub" && event.toolName === "ask" && pendingAsk !== undefined) {
      if (
        isAskApprovalValid(
          pendingAsk.toolName,
          pendingAsk.command,
          recordedAskPrompt,
          event,
          ctx.cwd,
          homedir(),
          process.env,
        )
      ) {
        approvedAskCommand = pendingAsk.key;
        pendingAsk = undefined;
      } else {
        approvedAskCommand = undefined;
      }
    }
    let lines: Array<string>;
    try {
      lines = await resourceLines(event, ctx);
    } catch {
      lines = [];
    }
    if (ctx.agent?.kind !== "sub" && sweepError !== undefined) {
      lines.push(`docks-kit sweep did not start: ${sweepError}`);
      sweepError = undefined;
    }
    return lines.length === 0 ? undefined : { additionalContext: lines.join("\n") };
  });

  pi.on("tool_execution_end", async (event) => {
    if (event.toolCallId !== undefined) {
      stashSnapshots.delete(event.toolCallId);
      parsedSegmentsCache.delete(event.toolCallId);
      askPrompts.delete(event.toolCallId);
    }
    return undefined;
  });

  pi.on("session_stop", async (event) => {
    pendingAsk = undefined;
    approvedAskCommand = undefined;
    askPrompts.clear();
    try {
      if (Object.is(event.stop_hook_active, true)) return undefined;
      if (pendingLedger.size === 0) return undefined;
      // Each check holds the resource as it was when this stop started.
      const pending = [...pendingLedger.entries()];
      const stashCache: StashListCache = new Map();
      const dockerCache = createDockerCheckCache(pending.map(([, resource]) => resource));
      const states = await Promise.all(
        pending.map(async ([key, resource]) => ({
          key,
          resource,
          exists: await stillExists(resource, stashCache, dockerCache),
        })),
      );
      const verified: Array<HygieneResource> = [];
      const unverified: Array<HygieneResource> = [];
      for (const { key, resource, exists } of states) {
        // A result says nothing about a record that a call stored after this
        // stop started, and another stop that ended first already reminded.
        if (pendingLedger.get(key) !== resource) continue;
        pendingLedger.delete(key);
        if (!exists) continue;
        markReminded(key);
        if (resource.kind === "other") unverified.push(resource);
        else verified.push(resource);
      }
      if (verified.length === 0 && unverified.length === 0) return undefined;
      return { continue: true, additionalContext: stopReminder(verified, unverified) };
    } catch {
      return undefined;
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub") return undefined;
      const pluginVersion = installVersion();
      if (pluginVersion !== undefined) {
        cliNotice = cliVersionNotice(pluginVersion).catch(() => undefined);
      }
      // The same directory as kitCacheDir in the docks-kit CLI.
      const cacheDir = join(homedir(), ".cache", "docks-kit");
      const now = Date.now();
      if (!sweepDue(mtimeMs(join(cacheDir, STAMP_FILE)), now)) return undefined;
      let docksKit: string;
      try {
        docksKit = resolveDocksKit();
      } catch {
        // A checkout user who runs ./docks-kit has no launcher on PATH. A line
        // in each session would only repeat that, so the sweep stays silent.
        return undefined;
      }
      if (!claimSweep(cacheDir, now)) return undefined;
      const child = spawn(docksKit, ["tidy", "--apply"], {
        cwd: homedir(),
        detached: true,
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => {});
      child.unref();
    } catch (error) {
      // A sweep that cannot start must not stop the session; the next tool
      // result of the main session reports it.
      sweepError = error instanceof Error ? error.message : String(error);
    }
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.reason !== "prompt" || ctx.agent?.kind === "sub" || cliNotice === undefined) {
      return undefined;
    }
    const pending = cliNotice;
    const late = Promise.withResolvers<typeof CHECK_RUNNING>();
    const timer = setTimeout(() => late.resolve(CHECK_RUNNING), CLI_NOTICE_WAIT_MS);
    let content: string | undefined | typeof CHECK_RUNNING;
    try {
      content = await Promise.race([pending, late.promise]);
    } finally {
      clearTimeout(timer);
    }
    if (content === CHECK_RUNNING) return undefined;
    if (cliNotice === pending) cliNotice = undefined;
    return content === undefined
      ? undefined
      : { message: { customType: "docks-kit-cli-version", content, display: true } };
  });
}
