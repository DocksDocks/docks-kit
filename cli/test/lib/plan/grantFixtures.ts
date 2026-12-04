/**
 * The authority event helpers of the plan suites (contract, Delegated decisions): plan bodies with delegation lines,
 * trusted comments, and ultra-yolo grant events.
 */
import { type PlanCliContext, body } from "./harness";

export const QUOTE = "decide yourself";
// The harness gives comment k the time 2026-08-20T20:00:00Z plus k seconds.
export const at = (seconds: number): string =>
  new Date(Date.parse("2026-08-20T20:00:00Z") + seconds * 1000).toISOString();

// A plan body whose Goal holds `lines` after its first paragraph.
export function withGoal(...lines: ReadonlyArray<string>): string {
  return body().replace("Fix the parser.\n", `Fix the parser.\n\n${lines.join("\n")}\n`);
}

// Post a comment and return its id, the number that `show` names.
export function post(
  context: PlanCliContext,
  number: number,
  text: string,
  author?: string,
): string {
  // The harness starts every state at comment 1.
  const id = context.loadState().nextComment ?? 1;
  context.addIssueComment(number, text, author);
  return String(id);
}

export const ULTRA_LINE =
  "Ultra-yolo: the user delegated every decision to the agent, the merge included.";
// The `Date` header form of `Run start:` for the harness time of comment k.
export const runStart = (seconds: number): string => new Date(at(seconds)).toUTCString();
export const ultraEvent = (
  quote: string,
  prior: string,
  start: string,
  parentEvent?: string,
): string =>
  [
    `Ultra-yolo grant: ${quote}`,
    `Prior event: ${prior}`,
    `Run start: ${start}`,
    ...(parentEvent === undefined ? [] : [`Parent event: ${parentEvent}`]),
  ].join("\n");

// Post an ultra-yolo grant whose run started one whole second after the comment before it, as GitHub's `Date`
// header and `createdAt` have whole seconds. A plain comment holds that second, so the run start lies strictly
// between the prior event and the grant.
export function postUltra(
  context: PlanCliContext,
  number: number,
  prior: string,
  options: { readonly quote?: string; readonly parentEvent?: string } = {},
): string {
  const started = post(context, number, "The ultra-yolo run started.");
  return post(
    context,
    number,
    ultraEvent(options.quote ?? QUOTE, prior, runStart(Number(started)), options.parentEvent),
  );
}
