import {
  type Deferred,
  isObject,
  type Json,
  type JsonObject,
  parseJsonText,
  withTimeout,
} from "./smokeTalkTurns.ts";

export const SCAN_MAX_BYTES = 1024 * 1024;

export interface Utf8Collector {
  push(chunk: Uint8Array): void;
  flush(): string;
  text(): string;
}

export function createUtf8Collector(): Utf8Collector {
  const decoder = new TextDecoder("utf-8");
  let value = "";
  return {
    push(chunk) {
      value += decoder.decode(chunk, { stream: true });
    },
    flush() {
      value += decoder.decode();
      return value;
    },
    text() {
      return value;
    },
  };
}

export interface BoundedStdout {
  push(chunk: Buffer): boolean;
  text(): string;
  bytes(): number;
}

export function createBoundedStdout(maxBytes: number): BoundedStdout {
  const chunks: Buffer[] = [];
  let total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      if (total > maxBytes) return false;
      chunks.push(chunk);
      return true;
    },
    text() {
      return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
    },
    bytes() {
      return total;
    },
  };
}

export interface RpcWriteTarget {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
}

export interface RpcChannel {
  readonly ready: Promise<void>;
  readonly pendingCount: () => number;
  readonly send: (command: JsonObject) => Promise<Json>;
  readonly handleLine: (line: string) => void;
  readonly release: (reason: Error) => void;
}

export function createRpcChannel(options: {
  readonly stdin: RpcWriteTarget;
  readonly timeoutMs: number;
  readonly errorText: (value: unknown) => string;
}): RpcChannel {
  let next = 0;
  let ended = false;
  const waiting = new Map<string, Deferred<Json>>();
  const ready = Promise.withResolvers<void>();
  void ready.promise.catch(() => undefined);

  const handleLine = (line: string): void => {
    const message = parseJsonText(line);
    if (!isObject(message)) return;
    if (message["type"] === "ready") ready.resolve();
    const id = message["id"];
    if (message["type"] !== "response" || typeof id !== "string") return;
    const reply = waiting.get(id);
    if (reply === undefined) return;
    waiting.delete(id);
    if (message["success"] !== true)
      reply.reject(
        new Error(
          `RPC ${options.errorText(message["command"])} failed: ${JSON.stringify(message["error"] ?? null)}`,
        ),
      );
    else reply.resolve(message["data"] ?? null);
  };

  const release = (reason: Error): void => {
    ended = true;
    for (const reply of waiting.values()) reply.reject(reason);
    waiting.clear();
    ready.reject(reason);
  };

  const send = (rpcCommand: JsonObject): Promise<Json> => {
    if (ended || options.stdin.destroyed === true || options.stdin.writableEnded === true)
      return Promise.reject(new Error("the peer omp has ended"));
    next += 1;
    const id = `smoke-${next}`;
    const reply = Promise.withResolvers<Json>();
    void reply.promise.catch(() => undefined);
    waiting.set(id, reply);
    try {
      options.stdin.write(`${JSON.stringify({ id, ...rpcCommand })}\n`, (error) => {
        if (error !== null && error !== undefined) {
          waiting.delete(id);
          reply.reject(error);
        }
      });
    } catch (error) {
      waiting.delete(id);
      const failure = error instanceof Error ? error : new Error(String(error));
      reply.reject(failure);
      return Promise.reject(failure);
    }
    const commandType = typeof rpcCommand["type"] === "string" ? rpcCommand["type"] : "";
    return withTimeout(reply.promise, options.timeoutMs, `RPC ${commandType}`, () => {
      waiting.delete(id);
    }).finally(() => {
      waiting.delete(id);
    });
  };

  const readyPromise = withTimeout(
    ready.promise,
    options.timeoutMs,
    "the ready line of the peer omp",
  );
  void readyPromise.catch(() => undefined);

  return {
    ready: readyPromise,
    pendingCount: () => waiting.size,
    send,
    handleLine,
    release,
  };
}

interface ClosableTerminal {
  readonly closed: boolean;
  write(bytes: string): unknown;
  close(): void;
}

export interface TerminalSubprocessLike {
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
  readonly exited: Promise<number>;
  readonly terminal?: ClosableTerminal | undefined;
}

export async function closeTerminalSubprocess(options: {
  readonly proc: TerminalSubprocessLike;
  readonly ctrlD: string;
  readonly timeoutMs: number;
  readonly onTimeoutKill: () => Promise<unknown>;
}): Promise<number | "timeout"> {
  const { proc } = options;
  try {
    if (
      proc.exitCode === null &&
      proc.signalCode === null &&
      proc.terminal !== undefined &&
      !proc.terminal.closed
    ) {
      proc.terminal.write(options.ctrlD);
    }
    return await withTimeout(proc.exited, options.timeoutMs, "the exit").catch(
      async (): Promise<"timeout"> => {
        await options.onTimeoutKill();
        return "timeout";
      },
    );
  } finally {
    if (proc.terminal !== undefined && !proc.terminal.closed) {
      proc.terminal.close();
    }
  }
}
