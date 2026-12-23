import { type RequestTrace, type Target, newRequestTrace } from "../transport/request";

export const NO_LIVE_SESSIONS = "No live talk sessions.";

export interface ResolvedTarget {
  readonly target: Target;
  readonly name: string | undefined;
  readonly cwd?: string | undefined;
}

export interface DispatchRecord {
  sent: { readonly messageId: string; readonly target: ResolvedTarget } | undefined;
  refused:
    | { readonly instanceId: string; readonly outcome: string; readonly text: string | undefined }
    | undefined;
  readonly trace: RequestTrace;
}

export const newDispatchRecord = (): DispatchRecord => ({
  sent: undefined,
  refused: undefined,
  trace: newRequestTrace(),
});

export type FlowEnd =
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failed" }
  | { readonly _tag: "SideTurnFailed" }
  | { readonly _tag: "Dispatched"; readonly record: DispatchRecord; readonly settled: boolean }
  | { readonly _tag: "OwnTarget" };

type HandoverEnd = FlowEnd | { readonly _tag: "Refused"; readonly text: string };

export interface HandoverFlow {
  readonly refusal: () => string | undefined;
  readonly isOwn: (pair: Target) => boolean;
  readonly start: (
    target: ResolvedTarget,
    note: string | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<HandoverEnd>;
  readonly hostError: (diagnostic: string) => void;
}
