/**
 * The pure parts of the registry checks of `omp-smoke.ts`: the decoders of the replies of the scan child, and the
 * check state of one print session, with its final-answer hook and its command-timeout hook. The module uses no
 * Bun API and has no side effect at import, so unit tests can load it (`cli/test/unit/verifySmokeScan.test.ts`).
 */
import { Schema } from "effect";

import { InstanceId } from "../../../../cli/talk/transport/handshake.ts";

/** A reply of the scan child: one JSON object. */
export type ScanReply = Readonly<Record<string, unknown>>;

/** The result of one attribution: the problem, or an empty text, and the instance id of the valid private entry. */
export interface Attribution {
  readonly problem: string;
  readonly instanceId: string | undefined;
}

const isInstanceId = Schema.is(InstanceId);

/**
 * The attribution of a reply of the scan child, `"none"` when no poll found a valid entry, or undefined for a reply
 * of another shape or of another kind. A passed check must name a valid instance id.
 */
export function decodeAttribution(reply: ScanReply): Attribution | "none" | undefined {
  if (reply["kind"] !== "attribution") return undefined;
  if (reply["status"] === "none") return "none";
  const problem = reply["problem"];
  const instanceId = reply["instanceId"];
  if (reply["status"] !== "done" || typeof problem !== "string") return undefined;
  if (problem !== "") return { problem, instanceId: undefined };
  return typeof instanceId === "string" && isInstanceId(instanceId)
    ? { problem, instanceId }
    : undefined;
}

/** The problem of a final-scan reply of the scan child, or undefined for a reply of another shape or kind. */
export function decodeFinal(reply: ScanReply): string | undefined {
  const problem = reply["problem"];
  return reply["kind"] === "final" && reply["status"] === "done" && typeof problem === "string"
    ? problem
    : undefined;
}

/** The registry checks of one print session of the load mode or the `hooks` mode. */
export interface SessionRegistryChecks {
  /** The attribution of the session; the fake model holds each answer until it ends. */
  readonly attribution: Promise<string>;
  /** The final-answer hook: starts the final scan of the default folder once, and gives it. */
  readonly finalAnswer: () => Promise<string>;
  /**
   * The command-timeout hook, while the session is still live. When the final scan did not end yet, it gives that
   * scan (and starts it when none started). When the final scan ended, it starts a fresh scan, because the session
   * can have written an entry since.
   */
  readonly timeout: () => Promise<string>;
  /** The distinct problems from attribution, the original final scan, and the latest timeout scan. */
  readonly problem: (session: string) => Promise<string>;
}

/**
 * The final scan of one print session: not started, running, or ended once its promise fulfilled, with a leak
 * diagnostic or with an empty text. A running or ended scan keeps its original promise, so repeated final answers
 * and the problem report share it.
 */
type FinalScan =
  | { readonly phase: "idle" }
  | { readonly phase: "running" | "ended"; readonly scan: Promise<string> };

/**
 * The check state of one print session. `scanFinal` runs one bounded scan of the default folder for the session
 * and gives its problem, or an empty text.
 */
export function sessionRegistryChecks(options: {
  readonly attribution: Promise<string>;
  readonly scanFinal: () => Promise<string>;
}): SessionRegistryChecks {
  let final: FinalScan = { phase: "idle" };
  let timeoutScan: Promise<string> | undefined;
  const finalAnswer = (): Promise<string> => {
    if (final.phase !== "idle") return final.scan;
    const scan = options.scanFinal();
    final = { phase: "running", scan };
    void scan.then(() => {
      final = { phase: "ended", scan };
    });
    return scan;
  };
  return {
    attribution: options.attribution,
    finalAnswer,
    timeout: () => {
      if (final.phase !== "ended") return finalAnswer();
      timeoutScan = options.scanFinal();
      return timeoutScan;
    },
    problem: async (session) => {
      const problems = [
        await options.attribution,
        await (final.phase === "idle"
          ? `${session}: the session ended without its final registry scan`
          : final.scan),
        await (timeoutScan ?? ""),
      ];
      return [...new Set(problems.filter(Boolean))].join("; ");
    },
  };
}
