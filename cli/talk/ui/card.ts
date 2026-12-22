/**
 * The message card of a talk message (plan #251 G5). The factory registers
 * the renderer for the `talk` custom type. omp calls it for each draw and
 * again when the card is expanded or collapsed. The card shows the header
 * `talk <kind> from <name> · <folder> · <YYYY-MM-DD HH:MM>`, then the note
 * of an ask or a reply, the group line, the attachment names, and the body.
 *
 * The renderer returns undefined for a message whose details do not decode,
 * such as a message of #250, so omp draws its default card.
 * Every peer string passes the #250 cleaners: one-line fields go through
 * `literal`, and each body line goes through `oneLine`, so no peer text can
 * add a line to the header or send a control character to the terminal.
 */
import { Predicate } from "effect";

import type { JSXNode } from "@oh-my-pi/pi-tui";

import { ANY_LINE_BREAK, literal, oneLine } from "../tool/attachments";
import { formatDuration, replyHint, replyNote } from "../tool/format";
import { type TalkDetails, decodeTalkMessage } from "../tool/host";
import type { HostUi } from "./host";

/** The body lines that a collapsed card shows. */
export const COLLAPSED_BODY_LINES = 3;

/** `pi.registerMessageRenderer` gets `(message, { expanded }, theme)` (F3). */
export type TalkCardRenderer = (
  message: unknown,
  options: unknown,
  theme: unknown,
) => JSXNode | undefined;

/** The cleaned lines that a card shows, and the number of lines after them. */
interface BodyLines {
  readonly shown: ReadonlyArray<string>;
  readonly hidden: number;
}

/**
 * The first `limit` lines of `body`, each through `oneLine`, and the count
 * of the other lines (C9). The text after the shown lines is not split or
 * cleaned: only its line breaks are counted.
 */
const bodyLines = (body: string, limit: number): BodyLines => {
  const shown: Array<string> = [];
  if (body === "") return { shown, hidden: 0 };
  let start = 0;
  let hidden = 0;
  for (const match of body.matchAll(ANY_LINE_BREAK)) {
    if (shown.length === limit) {
      hidden += 1;
      continue;
    }
    shown.push(oneLine(body.slice(start, match.index)));
    start = match.index + match[0].length;
  }
  if (shown.length === limit) hidden += 1;
  else shown.push(oneLine(body.slice(start)));
  return { shown, hidden };
};

/** The note under the header: the reply hint of an ask, or the ask that a reply answers. */
const noteOf = (details: TalkDetails): string | undefined => {
  if (details.askId === undefined) return undefined;
  return details.kind === "ask" ? replyHint(details.askId) : replyNote(details.askId);
};

const pad2 = (part: number): string => String(part).padStart(2, "0");

/** The renderer of the message card, built with the loaded `jsx` of omp. */
export const makeTalkCardRenderer = (ui: HostUi): TalkCardRenderer => {
  const dim = (text: string): JSXNode => ui.jsx("text", { spans: [{ t: text, s: "dim" }] });
  const collapsedCache = new WeakMap<object, JSXNode | undefined>();
  const expandedCache = new WeakMap<object, JSXNode | undefined>();

  const render = (message: unknown, expanded: boolean): JSXNode | undefined => {
    const decoded = decodeTalkMessage(message);
    if (decoded === undefined) return undefined;
    const { content, details } = decoded;
    const sent = new Date(details.sentAt);
    const head = [
      `talk ${details.kind} from ${literal(details.from.name)}`,
      literal(details.from.cwd),
      `${sent.getFullYear()}-${pad2(sent.getMonth() + 1)}-${pad2(sent.getDate())} ${pad2(sent.getHours())}:${pad2(sent.getMinutes())}`,
      ...(details.heldMs === undefined ? [] : [`held ${formatDuration(details.heldMs)}`]),
    ].join(" · ");
    const { shown, hidden } = bodyLines(
      content.slice(details.body.start, details.body.end),
      expanded ? Number.POSITIVE_INFINITY : COLLAPSED_BODY_LINES,
    );
    const note = noteOf(details);
    const { thread } = details;
    const children = [
      ...(note === undefined ? [] : [dim(note)]),
      ...(thread === undefined
        ? []
        : [
            dim(
              `Group thread ${thread.id}: ${thread.members.map((member) => literal(member.name)).join(", ")}`,
            ),
          ]),
      ...details.attachments.map((attachment) =>
        dim(`Attachment (${attachment.kind}): ${literal(attachment.name)}`),
      ),
      ...(shown.length === 0 ? [] : [ui.jsx("text", { text: shown.join("\n") })]),
      ...(hidden === 0 ? [] : [dim(`… ${hidden} more lines`)]),
    ];
    return ui.jsx("card", { head, children });
  };

  return (message, options) => {
    const expanded = Predicate.hasProperty(options, "expanded") && options.expanded === true;
    if (typeof message !== "object" || message === null) return render(message, expanded);
    const cache = expanded ? expandedCache : collapsedCache;
    if (cache.has(message)) return cache.get(message);
    const rendered = render(message, expanded);
    cache.set(message, rendered);
    return rendered;
  };
};
