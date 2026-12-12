import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const TELEMETRY_SCHEMA = 2;
const REASONS: ReadonlyArray<string> = [
  "first-round",
  "repair-check",
  "new-head",
  "base-moved",
  "re-entry",
  "redispatch",
];
const LENSES: Readonly<Record<string, ReadonlyArray<string>>> = {
  plan: ["full", "delta"],
  code: ["full", "delta", "correctness", "spec-and-tests", "text-and-safety"],
};
const DISPATCH_LINE =
  /^Dispatch: ([^\s/#]+\/[^\s/#]+\/[^\s/#]+)#([1-9]\d*) (plan|code) round ([1-9]\d*) ([a-z-]+); reason ([a-z-]+)$/;

export interface Dispatch {
  readonly repository: string;
  readonly plan: number;
  readonly phase: string;
  readonly round: number;
  readonly lens: string;
  readonly reason: string;
}

export function parseDispatch(text: string): Dispatch | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Dispatch:"));
  const match = lines.length === 1 ? DISPATCH_LINE.exec(lines[0] ?? "") : null;
  if (match === null) return undefined;
  const [, repository = "", plan = "", phase = "", round = "", lens = "", reason = ""] = match;
  const dispatch = { repository, plan: Number(plan), phase, round: Number(round), lens, reason };
  const valid =
    Number.isSafeInteger(dispatch.plan) &&
    Number.isSafeInteger(dispatch.round) &&
    (LENSES[phase] ?? []).includes(lens) &&
    REASONS.includes(reason);
  return valid ? dispatch : undefined;
}

export function telemetryEnabledSince(home: string): number | undefined {
  const file = join(home, ".docks-kit", "kit.db");
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
    if (typeof version !== "number" || version < TELEMETRY_SCHEMA) return undefined;
    const since = db.prepare("SELECT enabled_since FROM telemetry_setting WHERE id = 1").get()?.[
      "enabled_since"
    ];
    return typeof since === "number" ? since : undefined;
  } finally {
    db.close();
  }
}

export interface Tokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly total: number;
}

export interface RunUsage {
  readonly models: ReadonlyArray<string>;
  readonly tokens: Tokens | null;
  readonly cost: number | null;
}

export interface RunMessage {
  readonly role: string;
  readonly timestamp?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly totalTokens: number;
    readonly tokensMissing?: boolean;
    readonly cost: { readonly total: number };
  };
}

export function runUsage(messages: ReadonlyArray<RunMessage>, since: number): RunUsage {
  const models = new Set<string>();
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let cost = 0;
  let known = true;
  let assistants = 0;
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      message.timestamp === undefined ||
      message.timestamp < since
    )
      continue;
    assistants += 1;
    if (message.provider !== undefined && message.model !== undefined)
      models.add(`${message.provider}/${message.model}`);
    const usage = message.usage;
    if (usage === undefined || usage.tokensMissing === true) {
      known = false;
      continue;
    }
    tokens.input += usage.input;
    tokens.output += usage.output;
    tokens.cacheRead += usage.cacheRead;
    tokens.cacheWrite += usage.cacheWrite;
    tokens.total += usage.totalTokens;
    cost += usage.cost.total;
  }
  return known && assistants > 0
    ? { models: [...models], tokens, cost }
    : { models: [...models], tokens: null, cost: null };
}

export interface DispatchRun {
  readonly dispatch: Dispatch;
  readonly sessionId: string;
  readonly agent: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly messages: ReadonlyArray<RunMessage>;
  readonly routes: ReadonlyArray<string> | undefined;
  readonly ompVersion: string;
}

export function dispatchRow(run: DispatchRun): Readonly<Record<string, unknown>> {
  const usage = runUsage(run.messages, run.startedAt);
  return {
    dispatchKey: run.sessionId,
    ...run.dispatch,
    agent: run.agent,
    models: usage.models,
    intendedRoute: run.routes?.[0] ?? null,
    fallbackRoutes: run.routes === undefined ? null : run.routes.slice(1),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    tokens: usage.tokens,
    cost: usage.cost,
    ompVersion: run.ompVersion === "" ? null : run.ompVersion,
  };
}
