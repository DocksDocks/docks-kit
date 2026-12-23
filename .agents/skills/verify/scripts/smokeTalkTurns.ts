/**
 * The scripted model turns of the `talk` mode of `omp-smoke.ts`: the JSON narrowing and the reading of provider
 * requests, the responders of the sender and of the peer, the `talk-offered` check, the tool verdict of the load
 * mode, and the stop continuation of the `hooks` mode. omp can send other requests with the model id of a
 * session, for example a request without tools and without the fixture prompt before the first prompted turn, or
 * one that copies the conversation. A responder acts only on the current turn of a request: the user messages and
 * tool results after its last assistant message. Any other request gets a plain answer and neither starts a
 * responder nor takes or advances a call of it. The module uses no Bun API and has no side effect at import, so
 * unit tests can load it (`cli/test/unit/verifySmokeTalkTurns.test.ts`).
 */
import { TRUST_LINE } from "../../../../cli/talk/tool/format.ts";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonText(source: string): Json | undefined {
  try {
    const parsed: Json = JSON.parse(source);
    return parsed;
  } catch {
    return undefined;
  }
}

export function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** One tool call of a fake model answer. */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, string | boolean>>;
}

/** A promise with the functions that settle it, as `Promise.withResolvers` gives them. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: Error) => void;
}

/** The name of the tool that the talk extension registers. */
export const TALK_TOOL = "talk";
/** The text answer of the fake model to a turn without tool calls. */
export const PLAIN_ANSWER = "ok";
/** The longest wait of one step: a tool call, an RPC command, or a peer state. */
export const STEP_TIMEOUT_MS = 30_000;
/** The peer holds this RPC prompt until the driver releases it or the step timeout expires. */
export const SLOW_PROMPT = "SLOW-TURN: wait for the driver.";
/** The reply hint of an ask (`replyHint` in `cli/talk/tool/format.ts`). */
const ASK_HINT = /action "reply", replyTo "([0-9a-f]{16})"/;
/** The reply text of the peer model, before the ask id. */
export const PONG = "talk smoke pong";
/** The first line of the handover template (`HANDOVER_PROMPT` in `cli/talk/ui/handover.ts`). */
export const HANDOVER_PROMPT_TEXT = "Write a handover of the work in this session";

/** The text of a message content: a string, or the joined `text` of its parts. */
export function textOf(content: Json | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const partText = isObject(part) ? part["text"] : undefined;
      return typeof partText === "string" ? partText : "";
    })
    .join("");
}

/** `promise`, or a failure that names `what` when it takes longer than `ms`. */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } finally {
        reject(new Error(`${what} took more than ${ms / 1_000} s`));
      }
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Whether a request offers the tool `name` to the model. */
export function offersTool(request: JsonObject, name: string): boolean {
  return objects(request["tools"]).some(
    (tool) => (isObject(tool["function"]) ? tool["function"] : tool)["name"] === name,
  );
}

/** The text of the tool result of call `id` in a request, as the model sees it. */
export function toolResultText(request: JsonObject, id: string): string | undefined {
  const result = objects(request["messages"]).find(
    (message) => message["role"] === "tool" && message["tool_call_id"] === id,
  );
  return result === undefined ? undefined : textOf(result["content"]);
}

/** The messages after the last assistant message of a request: the current turn. */
function currentMessages(request: JsonObject): JsonObject[] {
  const messages = objects(request["messages"]);
  return messages.slice(messages.map((message) => message["role"]).lastIndexOf("assistant") + 1);
}

/**
 * The text of the user messages after the last assistant message, which start this turn; a talk message
 * reaches the provider as a user message. Undefined when a tool result continues the turn.
 */
export function newUserText(request: JsonObject): string | undefined {
  const fresh = currentMessages(request).filter((message) => message["role"] === "user");
  return fresh.length === 0
    ? undefined
    : fresh.map((message) => textOf(message["content"])).join("\n");
}

type FixtureEvent =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "tool"; readonly id: string; readonly text: string };

function isHostReminder(text: string): boolean {
  if (!text.startsWith("<system-reminder>")) return false;
  const close = "</system-reminder>";
  const end = text.indexOf(close);
  return end !== -1 && text.slice(end + close.length).trim() === "";
}

/** Ignore a host reminder only when it occupies a whole text part. Join the remaining parts of one message. */
function fixtureText(content: Json | undefined): string | undefined {
  if (!Array.isArray(content)) {
    return typeof content === "string" && isHostReminder(content) ? undefined : textOf(content);
  }
  if (content.length === 0) return "";
  let visible: string | undefined;
  for (const part of content) {
    const text = isObject(part) ? part["text"] : part;
    if (typeof text !== "string") return "";
    if (!isHostReminder(text)) visible = visible === undefined ? text : visible + text;
  }
  return visible;
}

/** Only the last user instruction or tool reply owns the next turn. A copied earlier event cannot claim it. */
function latestEvent(request: JsonObject): FixtureEvent | undefined {
  const messages = request["messages"];
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!isObject(message)) return undefined;
    if (message["role"] === "user") {
      const text = fixtureText(message["content"]);
      if (text === undefined) continue;
      return { role: "user", text };
    }
    if (message["role"] === "tool" && typeof message["tool_call_id"] === "string")
      return { role: "tool", id: message["tool_call_id"], text: textOf(message["content"]) };
    return undefined;
  }
  return undefined;
}

/**
 * Whether an event is the user instruction `prompt`, apart from surrounding whitespace: the opening of a talk
 * fixture conversation.
 */
function isOpening(event: FixtureEvent | undefined, prompt: string): boolean {
  return event?.role === "user" && event.text.trim() === prompt;
}

/**
 * Whether a user message of a request holds the handover template: the request is a side turn. The template
 * counts also when it spans adjacent text parts of one message.
 */
export function holdsHandoverPrompt(request: JsonObject): boolean {
  return objects(request["messages"]).some(
    (message) =>
      message["role"] === "user" && textOf(message["content"]).includes(HANDOVER_PROMPT_TEXT),
  );
}

/**
 * The heading line of the agent list in the task tool description, as omp renders `prompts/tools/task.md`
 * (`# Available Agents`, the last section of that template).
 */
const AGENTS_HEADING = /^# Available Agents$/m;
/** A markdown heading line, which ends the agent list. */
const NEXT_HEADING = /^#{1,6}[ \t]/m;
/**
 * One agent of the list: "- `<name>`", the optional markers of the template such as " (read-only, no edits)",
 * then ":" and the agent description, which may be empty.
 */
const AGENT_BULLET = /^- `([^`\s]+)`(?: \([^()\n]*\))*:(?: |$)/gm;

/**
 * The agent names of a task tool description, or null when it has no agent list. Only the agent bullets of
 * the `# Available Agents` section count, up to the next heading. Other lines of that section, such as the
 * notice of disabled spawning, and bullets of other sections are not agents. A section without agent
 * bullets is an empty list.
 */
function advertisedAgents(description: string): string[] | null {
  const heading = AGENTS_HEADING.exec(description);
  if (heading === null) return null;
  const rest = description.slice(heading.index + heading[0].length);
  const next = NEXT_HEADING.exec(rest);
  const section = next === null ? rest : rest.slice(0, next.index);
  return [...section.matchAll(AGENT_BULLET)].map((match) => match[1] ?? "");
}

/**
 * The agent names of the task tool of a request, or null when the first task tool with a description has
 * no agent list, or no task tool has a description.
 */
function taskToolAgents(request: JsonObject): string[] | null {
  for (const tool of objects(request["tools"])) {
    const fn = isObject(tool["function"]) ? tool["function"] : tool;
    if (fn["name"] !== "task") continue;
    const description = fn["description"];
    if (typeof description === "string") return advertisedAgents(description);
  }
  return null;
}

/**
 * The first request of `model` whose latest user instruction is exactly `prompt` once whole host-reminder parts
 * are left out, outside handover side turns. Auxiliary requests of omp with the same model id, also one with a
 * whitespace-padded copy of the prompt, do not count, and the tools of a request never select it.
 */
export function loadOpening(
  requests: readonly JsonObject[],
  model: string,
  prompt: string,
): JsonObject | undefined {
  return requests.find((request) => {
    if (request["model"] !== model || holdsHandoverPrompt(request)) return false;
    const event = latestEvent(request);
    return event?.role === "user" && event.text === prompt;
  });
}

const SKILLS_TAG = /<skills>|<\/skills>/g;
const SKILL_BULLET = /^- ([^:\s]+): /gm;

export interface CatalogBlocks {
  readonly blockCount: number;
  readonly unclosedCount: number;
  readonly unmatchedCloseCount: number;
  readonly names: readonly string[];
}

export function catalogSkillBlocks(request: JsonObject): CatalogBlocks {
  let blockCount = 0;
  let unclosedCount = 0;
  let unmatchedCloseCount = 0;
  const names: string[] = [];
  const collect = (slice: string): void => {
    for (const hit of slice.matchAll(SKILL_BULLET)) {
      names.push(hit[1] ?? "");
    }
  };
  for (const message of objects(request["messages"])) {
    if (message["role"] !== "system") continue;
    const content = textOf(message["content"]);
    let openEnd: number | null = null;
    for (const match of content.matchAll(SKILLS_TAG)) {
      const index = match.index;
      if (match[0] === "<skills>") {
        if (openEnd !== null) {
          unclosedCount += 1;
          collect(content.slice(openEnd, index));
        }
        openEnd = index + match[0].length;
      } else if (openEnd !== null) {
        blockCount += 1;
        collect(content.slice(openEnd, index));
        openEnd = null;
      } else {
        unmatchedCloseCount += 1;
      }
    }
    if (openEnd !== null) {
      unclosedCount += 1;
      collect(content.slice(openEnd));
    }
  }
  return { blockCount, unclosedCount, unmatchedCloseCount, names };
}

export function hiddenCatalogProblems(
  request: JsonObject | undefined,
  shipped: readonly string[],
  hidden: readonly string[],
): string[] {
  if (request === undefined) return ["no opening fixture request to inspect the skill catalog"];
  const { blockCount, unclosedCount, unmatchedCloseCount, names } = catalogSkillBlocks(request);
  const problems: string[] = [];
  if (unclosedCount > 0) {
    problems.push(`the opening system prompt has ${unclosedCount} unclosed <skills> tag(s)`);
  }
  if (unmatchedCloseCount > 0) {
    problems.push(
      `the opening system prompt has ${unmatchedCloseCount} unmatched </skills> tag(s)`,
    );
  }
  if (blockCount === 0 && unclosedCount === 0) {
    problems.unshift("the opening system prompt has no <skills> catalog");
    return problems;
  }
  if (blockCount > 1) {
    problems.push(`the opening system prompt has ${blockCount} <skills> catalogs, expected 1`);
  }
  const actual = [...names].sort();
  const expected = shipped.filter((name) => !hidden.includes(name)).sort();
  const duplicates: string[] = [];
  for (let index = 1; index < actual.length; index++) {
    const current = actual[index] ?? "";
    if (current === actual[index - 1] && duplicates.at(-1) !== current) {
      duplicates.push(current);
    }
  }
  if (duplicates.length > 0) {
    problems.push(`duplicate skills in the model catalog: ${duplicates.join(",")}`);
  }
  const leaked = hidden.filter((name) => actual.includes(name));
  if (leaked.length > 0) {
    problems.push(`hidden skills leaked into the model catalog: ${leaked.join(",")}`);
  }
  const missing = expected.filter((name) => !actual.includes(name));
  if (missing.length > 0) {
    problems.push(`visible skills missing from the model catalog: ${missing.join(",")}`);
  }
  const unexpected = actual.filter((name) => !expected.includes(name) && !hidden.includes(name));
  if (unexpected.length > 0) {
    problems.push(`unexpected skills in the model catalog: ${unexpected.join(",")}`);
  }
  const exactMatch =
    actual.length === expected.length && actual.every((name, index) => name === expected[index]);
  if (!exactMatch && problems.length === 0) {
    problems.push(
      `model catalog mismatch: got ${actual.join(",")}, expected ${expected.join(",")}`,
    );
  }
  return problems;
}

/** The load fixture: its model id and prompt, the agents that the plugin ships, and the required ones. */
export interface LoadFixture {
  readonly model: string;
  readonly prompt: string;
  readonly ownAgents: ReadonlySet<string>;
  readonly requiredAgents: readonly string[];
}

/** What the load mode reports about the provider requests of its print session. */
export interface LoadVerdict {
  /** The plugin agents that the task tool of the opening request lists, sorted. */
  readonly agents: readonly string[];
  /** Whether the opening request offers the `talk` tool. */
  readonly talkOffered: boolean;
  readonly failures: readonly string[];
}

/**
 * The tool checks of the load mode. Both advertisements come from the same opening request (`loadOpening`). The
 * missing agents are named only when that request has a task tool whose description holds the
 * `# Available Agents` section, so a missing request, task tool or section is not reported as missing agents.
 */
export function loadVerdict(requests: readonly JsonObject[], fixture: LoadFixture): LoadVerdict {
  if (requests.length === 0)
    return {
      agents: [],
      talkOffered: false,
      failures: ["the fake model received no request from the omp session"],
    };
  const opening = loadOpening(requests, fixture.model, fixture.prompt);
  if (opening === undefined)
    return {
      agents: [],
      talkOffered: false,
      failures: ["the fake model received no opening fixture request"],
    };
  const failures: string[] = [];
  const listed = taskToolAgents(opening);
  const agents =
    listed === null ? [] : listed.filter((agent) => fixture.ownAgents.has(agent)).sort();
  if (listed === null) failures.push("the fixture request has no task tool with an agent list");
  else {
    const missing = fixture.requiredAgents.filter((agent) => !agents.includes(agent));
    if (missing.length > 0)
      failures.push(`agents missing from the task tool: ${missing.join(",")}`);
  }
  const talkOffered = offersTool(opening, TALK_TOOL);
  if (!talkOffered) failures.push(`the first fixture request does not offer the ${TALK_TOOL} tool`);
  return { agents, talkOffered, failures };
}

/** The heading of the resources that still exist in the stop reminder (`stopReminder` in `hygiene-core.ts`). */
const STOP_HEADING = "These resources from this session still exist:";

/** The temporary directory of the hooks fixture: its creating call and its path. */
export interface StopFixture {
  readonly model: string;
  readonly callId: string;
  readonly directory: string;
}

/**
 * Whether one request continues the session after the stop hook. The first assistant message after the tool
 * result of `callId` is the plain answer, without tool calls, and the last assistant message of the request. The
 * last message is a new user message after it, with the stop heading and then the line of the directory. A
 * reminder before that answer, or one that a later message follows, does not count.
 */
export function stopContinued(request: JsonObject, fixture: StopFixture): boolean {
  if (request["model"] !== fixture.model) return false;
  const messages = objects(request["messages"]);
  const result = messages.findIndex(
    (message) => message["role"] === "tool" && message["tool_call_id"] === fixture.callId,
  );
  if (result === -1) return false;
  const answer = messages.findIndex(
    (message, index) => index > result && message["role"] === "assistant",
  );
  if (
    answer === -1 ||
    messages.some((message, index) => index > answer && message["role"] === "assistant")
  )
    return false;
  const plain = messages[answer];
  if (
    plain === undefined ||
    objects(plain["tool_calls"]).length > 0 ||
    textOf(plain["content"]) !== PLAIN_ANSWER
  )
    return false;
  const last = messages.at(-1);
  if (last === undefined || last["role"] !== "user") return false;
  const context = textOf(last["content"]);
  const heading = context.indexOf(STOP_HEADING);
  return (
    heading !== -1 &&
    context.includes(`\n- the temporary directory ${fixture.directory}: `, heading)
  );
}

/**
 * The `talk-offered` check of one session: its first fixture turn comes within the step timeout, and that turn
 * offers the `talk` tool.
 */
export async function expectTalkOffered(
  session: { readonly firstRequest: Promise<JsonObject> },
  label: string,
): Promise<void> {
  const first = await withTimeout(
    session.firstRequest,
    STEP_TIMEOUT_MS,
    `the first fixture turn of the ${label}`,
  );
  if (!offersTool(first, TALK_TOOL))
    throw new Error(`the first fixture turn of the ${label} does not offer the ${TALK_TOOL} tool`);
}

/**
 * The outstanding call of a scripted session: none, a call that waits for its result, or the exit of omp, which
 * fails each later call.
 */
type CallSlot =
  | { readonly state: "idle" }
  | { readonly state: "waiting"; readonly id: string; readonly result: Deferred<string> }
  | { readonly state: "aborted"; readonly error: Error };

/**
 * The sender starts when its opening prompt is the latest user instruction. Each call waits until
 * its result is the latest event. A newer instruction supersedes a copied result. Handover side
 * turns receive a plain answer without advancing the script.
 */
export class ScriptedSession {
  readonly #label: string;
  readonly #prompt: string;
  readonly #first = Promise.withResolvers<JsonObject>();
  #next = Promise.withResolvers<ToolCall | null>();
  #call: CallSlot = { state: "idle" };
  /** Whether the opening prompt came; a staged call or an auxiliary request does not imply it. */
  #started = false;
  #count = 0;

  constructor(label: string, prompt: string) {
    this.#label = label;
    this.#prompt = prompt;
    this.#first.promise.catch(() => undefined);
  }

  /** The first request of the fixture conversation of the session. */
  get firstRequest(): Promise<JsonObject> {
    return this.#first.promise;
  }

  async respond(request: JsonObject): Promise<readonly ToolCall[]> {
    if (holdsHandoverPrompt(request)) return [];
    const event = latestEvent(request);
    const slot = this.#call;
    if (slot.state === "waiting") {
      if (event?.role !== "tool" || event.id !== slot.id) return [];
      this.#call = { state: "idle" };
      slot.result.resolve(event.text);
    } else {
      if (this.#started || !isOpening(event, this.#prompt)) return [];
      this.#started = true;
      this.#first.resolve(request);
    }
    const call = await this.#next.promise;
    this.#next = Promise.withResolvers();
    return call === null ? [] : [call];
  }

  /** Makes the next turn of the session call `name` with `args`; gives the text of its tool result. */
  call(name: string, toolArgs: Readonly<Record<string, string | boolean>>): Promise<string> {
    if (this.#call.state === "aborted") return Promise.reject(this.#call.error);
    this.#count += 1;
    const id = `${this.#label}-${this.#count}`;
    const result = Promise.withResolvers<string>();
    this.#call = { state: "waiting", id, result };
    this.#next.resolve({ id, name, arguments: toolArgs });
    return withTimeout(
      result.promise,
      STEP_TIMEOUT_MS,
      `the ${toolArgs["action"] ?? name} call ${id}`,
    );
  }

  /** Ends the script: the next turn answers "ok" without a tool call, so the session ends. */
  finish(): void {
    this.#next.resolve(null);
  }

  /** The omp process exited: a call that waits fails at once. */
  abort(reason: string): void {
    const error = new Error(reason);
    const slot = this.#call;
    this.#call = { state: "aborted", error };
    this.#first.reject(error);
    if (slot.state === "waiting") slot.result.reject(error);
  }
}

/** The ask id of a talk message (`formatDelivery` in `cli/talk/tool/format.ts`): the trust line, then the reply hint. */
function askIdOf(text: string): string | undefined {
  const [, trust, hint] = text.split("\n", 3);
  return trust === TRUST_LINE && hint !== undefined ? ASK_HINT.exec(hint)?.[1] : undefined;
}

const SLOW_CALL_ID = "peer-slow-pending";

/**
 * The peer acts only on its latest user instruction: start on `prompt`, hold `SLOW_PROMPT`, or
 * reply to a delivered ask. A copied instruction does not count when a newer event follows.
 */
export class PeerModel {
  readonly #prompt: string;
  readonly #first = Promise.withResolvers<JsonObject>();
  readonly #slowStarted = Promise.withResolvers<void>();
  readonly #held = Promise.withResolvers<JsonObject>();
  readonly #releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  #released = 0;
  #started = false;

  constructor(prompt: string) {
    this.#prompt = prompt;
  }

  /** The first request of the fixture conversation of the peer. */
  get firstRequest(): Promise<JsonObject> {
    return this.#first.promise;
  }

  /** Resolves when the fake model holds the slow turn, so the peer is busy. */
  get slowStarted(): Promise<void> {
    return this.#slowStarted.promise;
  }

  get heldRequest(): Promise<JsonObject> {
    return this.#held.promise;
  }

  release(): void {
    this.#releases[this.#released]?.resolve();
    this.#released += 1;
  }

  async #hold(index: number): Promise<void> {
    const hold = this.#releases[index];
    if (hold !== undefined)
      await withTimeout(hold.promise, STEP_TIMEOUT_MS, "the slow turn").catch(() => undefined);
  }

  async respond(request: JsonObject): Promise<readonly ToolCall[]> {
    if (holdsHandoverPrompt(request)) return [];
    if (toolResultText({ messages: currentMessages(request) }, SLOW_CALL_ID) !== undefined) {
      this.#held.resolve(request);
      await this.#hold(1);
      return [];
    }
    const event = latestEvent(request);
    if (event?.role !== "user") return [];
    if (!this.#started && event.text.trim() === this.#prompt) {
      this.#started = true;
      this.#first.resolve(request);
      return [];
    }
    if (event.text.trim() === SLOW_PROMPT) {
      this.#slowStarted.resolve();
      await this.#hold(0);
      return [{ id: SLOW_CALL_ID, name: TALK_TOOL, arguments: { action: "pending" } }];
    }
    const askId = askIdOf(event.text);
    return askId === undefined
      ? []
      : [
          {
            id: `peer-reply-${askId}`,
            name: TALK_TOOL,
            arguments: { action: "reply", replyTo: askId, message: `${PONG} ${askId}` },
          },
        ];
  }
}
