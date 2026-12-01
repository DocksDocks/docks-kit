/**
 * The scripted model turns of the `talk` mode of `omp-smoke.ts`: the JSON narrowing and the reading of provider
 * requests, the responders of the sender and of the peer, and the `talk-offered` check. omp can send other
 * requests with the model id of a session, for example a request without tools and without the fixture prompt
 * before the first prompted turn, or one that copies the conversation. A responder acts only on the current
 * turn of a request: the user messages and tool results after its last assistant message. Any other request
 * gets a plain answer and neither starts a responder nor takes or advances a call of it. The module uses no Bun
 * API and has no side effect at import, so unit tests can load it (`cli/test/unit/verifySmokeTalkTurns.test.ts`).
 */
import { TRUST_LINE } from "../../../../cli/talk/tool/format.ts";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** One tool call of a fake model answer. */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, string>>;
}

/** A promise with the functions that settle it, as `Promise.withResolvers` gives them. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: Error) => void;
}

/** The name of the tool that the talk extension registers. */
export const TALK_TOOL = "talk";
/** The longest wait of one step: a tool call, an RPC command, or a peer state. */
export const STEP_TIMEOUT_MS = 30_000;
/** This RPC prompt makes the fake model hold the peer turn until the cancel check ends. */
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
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => late.reject(new Error(`${what} took more than ${ms / 1_000} s`)),
    ms,
  );
  try {
    return await Promise.race([promise, late.promise]);
  } finally {
    clearTimeout(timer);
  }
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
 * A session whose model turns this program writes: each `call` becomes the next tool call of the session,
 * and gives the tool result that the following request of the session carries. The session starts on a request
 * whose current turn is the user prompt `prompt`, and a pending call ends on a request whose current turn holds
 * its result. A handover side turn and every other request get a plain answer.
 */
export class ScriptedSession {
  readonly #label: string;
  readonly #prompt: string;
  readonly #first = Promise.withResolvers<JsonObject>();
  #next = Promise.withResolvers<ToolCall | null>();
  #pending: { readonly id: string; readonly result: Deferred<string> } | null = null;
  #started = false;
  #ended: Error | null = null;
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
    const pending = this.#pending;
    if (pending === null) {
      if (this.#started || event?.role !== "user" || event.text.trim() !== this.#prompt) return [];
      this.#started = true;
      this.#first.resolve(request);
    } else {
      if (event?.role !== "tool" || event.id !== pending.id) return [];
      this.#pending = null;
      pending.result.resolve(event.text);
    }
    const call = await this.#next.promise;
    this.#next = Promise.withResolvers();
    return call === null ? [] : [call];
  }

  /** Makes the next turn of the session call `name` with `args`; gives the text of its tool result. */
  call(name: string, toolArgs: Readonly<Record<string, string>>): Promise<string> {
    if (this.#ended !== null) return Promise.reject(this.#ended);
    this.#count += 1;
    const id = `${this.#label}-${this.#count}`;
    const result = Promise.withResolvers<string>();
    this.#pending = { id, result };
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
    this.#ended = new Error(reason);
    this.#first.reject(this.#ended);
    this.#pending?.result.reject(this.#ended);
    this.#pending = null;
  }
}

/** The ask id of a talk message (`formatDelivery` in `cli/talk/tool/format.ts`): the trust line, then the reply hint. */
function askIdOf(text: string): string | undefined {
  const [, trust, hint] = text.split("\n", 3);
  return trust === TRUST_LINE && hint !== undefined ? ASK_HINT.exec(hint)?.[1] : undefined;
}

/**
 * The fake model of the peer. It starts on a request whose current turn is the user prompt `prompt`, holds the
 * turn of the RPC prompt `SLOW_PROMPT`, replies to a delivered ask, and else answers "ok". Only the current turn
 * counts, so a request that copies an earlier prompt or ask gets a plain answer.
 */
export class PeerModel {
  readonly #prompt: string;
  readonly #first = Promise.withResolvers<JsonObject>();
  readonly #slowStarted = Promise.withResolvers<void>();
  readonly #release = Promise.withResolvers<void>();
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

  /** Ends the slow turn. */
  release(): void {
    this.#release.resolve();
  }

  async respond(request: JsonObject): Promise<readonly ToolCall[]> {
    if (holdsHandoverPrompt(request)) return [];
    const event = latestEvent(request);
    if (event?.role !== "user") return [];
    if (!this.#started && event.text.trim() === this.#prompt) {
      this.#started = true;
      this.#first.resolve(request);
      return [];
    }
    if (event.text.trim() === SLOW_PROMPT) {
      this.#slowStarted.resolve();
      await withTimeout(this.#release.promise, STEP_TIMEOUT_MS, "the slow turn").catch(
        () => undefined,
      );
      return [];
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
