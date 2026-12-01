/**
 * The scripted model turns of the `talk` mode of `omp-smoke.ts`: the JSON narrowing and the reading of provider
 * requests, the classification of the requests that belong to the fixture conversation of a session, and the
 * responders of the sender and of the peer. omp can send other requests with the model id of a session, for
 * example a request without tools and without the fixture prompt before the first prompted turn. Such an auxiliary
 * request gets a plain answer and neither starts a responder nor takes or advances a call of it. The module uses
 * no Bun API and has no side effect at import, so unit tests can load it
 * (`cli/test/unit/verifySmokeTalkTurns.test.ts`).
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
/** A prompt with this marker makes the fake model hold the peer turn until the cancel check ends. */
const SLOW_MARKER = "SLOW-TURN";
export const SLOW_PROMPT = `${SLOW_MARKER}: wait for the driver.`;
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

/**
 * The text of the user messages after the last assistant message, which start this turn; a talk message
 * reaches the provider as a user message. Undefined when a tool result continues the turn.
 */
export function newUserText(request: JsonObject): string | undefined {
  const messages = objects(request["messages"]);
  const lastAssistant = messages.map((message) => message["role"]).lastIndexOf("assistant");
  const fresh = messages.slice(lastAssistant + 1).filter((message) => message["role"] === "user");
  return fresh.length === 0
    ? undefined
    : fresh.map((message) => textOf(message["content"])).join("\n");
}

/** The host can put its reminder and the actual prompt in separate text parts of one user message. */
function someUserText(request: JsonObject, matches: (text: string) => boolean): boolean {
  const messages = request["messages"];
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (!isObject(message) || message["role"] !== "user") continue;
    const content = message["content"];
    if (typeof content === "string" && matches(content)) return true;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const text = isObject(part) ? part["text"] : part;
      if (typeof text === "string" && matches(text)) return true;
    }
  }
  return false;
}

/** Whether a user message of a request holds the handover template: the request is a side turn. */
export function holdsHandoverPrompt(request: JsonObject): boolean {
  return someUserText(request, (text) => text.includes(HANDOVER_PROMPT_TEXT));
}

/**
 * Whether a request is a turn of the fixture conversation that the user prompt `prompt` opened: a user message
 * of it is exactly the prompt, and no user message holds the handover template. The tools of the request do not
 * count, so a fixture turn without the `talk` tool still reaches its responder and fails the tool check there.
 */
export function isFixtureTurn(request: JsonObject, prompt: string): boolean {
  if (holdsHandoverPrompt(request)) return false;
  return someUserText(request, (text) => text.trim() === prompt);
}

/**
 * Whether a request is a turn of a peer session: of the fixture conversation that `prompt` opened, or of a
 * session after `new_session` or `fork`, which a talk message opened. A talk message is a user message whose
 * second line is the trust line (`formatDelivery` in `cli/talk/tool/format.ts`).
 */
export function isPeerTurn(request: JsonObject, prompt: string): boolean {
  if (holdsHandoverPrompt(request)) return false;
  return someUserText(
    request,
    (text) => text.trim() === prompt || text.split("\n", 3)[1] === TRUST_LINE,
  );
}

/**
 * A session whose model turns this program writes: each `call` becomes the next tool call of the session,
 * and gives the tool result that the following request of the session carries. Only the turns of the fixture
 * conversation that `prompt` opened count; any other request gets a plain answer.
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
    if (!isFixtureTurn(request, this.#prompt)) return [];
    if (!this.#started) {
      this.#started = true;
      this.#first.resolve(request);
    }
    const pending = this.#pending;
    if (pending !== null) {
      this.#pending = null;
      const result = toolResultText(request, pending.id);
      if (result === undefined)
        pending.result.reject(
          new Error(`the next request of ${this.#label} holds no result of the call ${pending.id}`),
        );
      else pending.result.resolve(result);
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

/**
 * The fake model of the peer: it replies to an ask, holds the slow turn, and else answers "ok". Only the turns
 * of a peer session (`isPeerTurn`) count; any other request gets a plain answer.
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
    if (!isPeerTurn(request, this.#prompt)) return [];
    if (!this.#started) {
      this.#started = true;
      this.#first.resolve(request);
    }
    const prompt = newUserText(request);
    if (prompt === undefined) return [];
    if (prompt.includes(SLOW_MARKER)) {
      this.#slowStarted.resolve();
      await withTimeout(this.#release.promise, STEP_TIMEOUT_MS, "the slow turn").catch(
        () => undefined,
      );
      return [];
    }
    const askId = ASK_HINT.exec(prompt)?.[1];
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
