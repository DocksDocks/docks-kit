export const PEER_CLOSE_MS = 10_000;
const RPC_OUTPUT_DRAIN_MS = 250;

/** A null code is a confirmed signal exit. An unconfirmed shutdown has no exit code. */
export type PeerResult =
  | { readonly kind: "exited"; readonly code: number | null; readonly stderr: string }
  | { readonly kind: "unconfirmed"; readonly reason: string; readonly stderr: string };

export interface PeerControls {
  readonly endInput: () => void;
  readonly signal: (signal: "SIGTERM" | "SIGKILL") => void;
  readonly unref: () => void;
  /** Reject remaining RPC requests, release the pipes, and return the collected stderr. */
  readonly release: (reason: string) => string;
}

export interface PeerShutdown {
  readonly exited: (code: number | null) => void;
  readonly pipesClosed: () => void;
  readonly failedToStart: () => void;
  readonly close: () => Promise<PeerResult>;
}

type Phase =
  | { readonly kind: "running" | "done" }
  | { readonly kind: "stopping"; readonly timer: NodeJS.Timeout }
  | { readonly kind: "draining"; readonly timer: NodeJS.Timeout; readonly code: number | null };

/** Deadlines for sending signals stop at exit, even if a descendant holds the output pipes. */
export function peerShutdown(controls: PeerControls): PeerShutdown {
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
      stderr: controls.release(`the peer omp exited ${code}`),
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

  return {
    exited: (code) => {
      if (phase.kind === "done" || phase.kind === "draining") return;
      clearDeadline();
      phase = { kind: "draining", code, timer: setTimeout(finish, RPC_OUTPUT_DRAIN_MS) };
    },
    pipesClosed: finish,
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
