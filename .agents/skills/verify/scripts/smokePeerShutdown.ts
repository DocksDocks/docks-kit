export const PEER_CLOSE_MS = 10_000;
const RPC_OUTPUT_DRAIN_MS = 250;

/** A null code is a confirmed signal exit. An unconfirmed shutdown has no exit code. */
export type PeerResult =
  | { readonly kind: "exited"; readonly code: number | null; readonly stderr: string }
  | { readonly kind: "unconfirmed"; readonly reason: string; readonly stderr: string };

function exitReason(code: number | null): string {
  return code === null ? "a signal terminated the peer omp" : `the peer omp exited ${code}`;
}

export function peerSessionFailure(
  result: PeerResult | null,
  excerpt: (stderr: string) => string,
): string {
  if (result === null) return "the peer omp did not run";
  if (result.kind === "exited" && result.code === 0) return "";
  const reason = result.kind === "unconfirmed" ? result.reason : exitReason(result.code);
  const detail = excerpt(result.stderr);
  return detail ? `${reason}: ${detail}` : reason;
}

interface PeerEvents {
  once(event: "exit", listener: (code: number | null) => void): unknown;
  once(event: "close", listener: () => void): unknown;
}

export interface PeerControls {
  readonly endInput: () => void;
  readonly signal: (signal: "SIGTERM" | "SIGKILL") => void;
  readonly unref: () => void;
  /** Reject remaining RPC requests, release the pipes, and return the collected stderr. */
  readonly release: (reason: string) => string;
}

export interface PeerShutdown {
  readonly failedToStart: () => void;
  readonly close: () => Promise<PeerResult>;
}

type Phase =
  | { readonly kind: "running" | "done" }
  | { readonly kind: "stopping"; readonly timer: NodeJS.Timeout }
  | { readonly kind: "draining"; readonly timer: NodeJS.Timeout; readonly code: number | null };

/** Deadlines for sending signals stop at exit, even if a descendant holds the output pipes. */
export function peerShutdown(events: PeerEvents, controls: PeerControls): PeerShutdown {
  let phase: Phase = { kind: "running" };
  const result = Promise.withResolvers<PeerResult>();

  function clearDeadline(): void {
    if (phase.kind === "stopping" || phase.kind === "draining") clearTimeout(phase.timer);
  }

  function finish(): void {
    if (phase.kind !== "draining") return;
    const { code } = phase;
    clearDeadline();
    phase = { kind: "done" };
    result.resolve({
      kind: "exited",
      code,
      stderr: controls.release(exitReason(code)),
    });
  }

  function unconfirmed(reason: string): void {
    clearDeadline();
    phase = { kind: "done" };
    result.resolve({ kind: "unconfirmed", reason, stderr: controls.release(reason) });
  }

  function stop(stage: "stdin" | "SIGTERM" | "SIGKILL"): void {
    const timer = setTimeout(() => {
      if (stage === "SIGKILL") {
        controls.unref();
        unconfirmed("the peer omp exit was not confirmed after SIGKILL");
      } else stop(stage === "stdin" ? "SIGTERM" : "SIGKILL");
    }, PEER_CLOSE_MS);
    phase = { kind: "stopping", timer };
    if (stage === "stdin") controls.endInput();
    else controls.signal(stage);
  }

  events.once("exit", (code) => {
    if (phase.kind === "done" || phase.kind === "draining") return;
    clearDeadline();
    phase = { kind: "draining", code, timer: setTimeout(finish, RPC_OUTPUT_DRAIN_MS) };
  });
  events.once("close", finish);

  return {
    failedToStart: () => {
      if (phase.kind === "running" || phase.kind === "stopping")
        unconfirmed("the peer omp did not start");
    },
    close: () => {
      if (phase.kind === "running") stop("stdin");
      return result.promise;
    },
  };
}
