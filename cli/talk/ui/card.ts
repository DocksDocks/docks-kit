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

interface CardData {
  readonly head: string;
  readonly dimBefore: ReadonlyArray<string>;
  readonly bodyText: string | undefined;
  readonly moreLine: string | undefined;
}

const ABSENT = Symbol("absent");

const propOf = (record: Readonly<Record<string, unknown>>, key: string): unknown =>
  key in record ? record[key] : ABSENT;

interface CardSnapshot {
  readonly content: unknown;
  readonly details: Readonly<Record<string, unknown>>;
  readonly timestamp: unknown;
  readonly messageId: unknown;
  readonly kind: unknown;
  readonly sentAt: unknown;
  readonly heldMs: unknown;
  readonly askId: unknown;
  readonly handoffId: unknown;
  readonly from: Readonly<Record<string, unknown>>;
  readonly fromName: unknown;
  readonly fromCwd: unknown;
  readonly fromSessionId: unknown;
  readonly fromInstanceId: unknown;
  readonly body: Readonly<Record<string, unknown>>;
  readonly bodyStart: unknown;
  readonly bodyEnd: unknown;
  readonly attachments: ReadonlyArray<unknown>;
  readonly attachmentKinds: ReadonlyArray<unknown>;
  readonly attachmentNames: ReadonlyArray<unknown>;
  readonly thread: Readonly<Record<string, unknown>> | typeof ABSENT;
  readonly threadId: unknown;
  readonly threadMembers: ReadonlyArray<unknown> | undefined;
  readonly threadMemberInstanceIds: ReadonlyArray<unknown>;
  readonly threadMemberNames: ReadonlyArray<unknown>;
  readonly data: CardData;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const snapshotOf = (
  message: Readonly<Record<string, unknown>>,
  data: CardData,
): CardSnapshot | undefined => {
  const details = message["details"];
  if (!isRecord(details)) return undefined;
  const from = details["from"];
  const body = details["body"];
  const attachments = details["attachments"];
  if (!isRecord(from) || !isRecord(body) || !Array.isArray(attachments)) return undefined;
  const attachmentKinds: Array<unknown> = [];
  const attachmentNames: Array<unknown> = [];
  for (const item of attachments) {
    if (!isRecord(item)) return undefined;
    attachmentKinds.push(item["kind"]);
    attachmentNames.push(item["name"]);
  }
  const rawThread = propOf(details, "thread");
  let thread: Readonly<Record<string, unknown>> | typeof ABSENT = ABSENT;
  let threadId: unknown;
  let threadMembers: ReadonlyArray<unknown> | undefined;
  const threadMemberInstanceIds: Array<unknown> = [];
  const threadMemberNames: Array<unknown> = [];
  if (rawThread !== ABSENT) {
    if (!isRecord(rawThread)) return undefined;
    const members = rawThread["members"];
    if (!Array.isArray(members)) return undefined;
    thread = rawThread;
    threadId = rawThread["id"];
    threadMembers = members;
    for (const member of members) {
      if (!isRecord(member)) return undefined;
      threadMemberInstanceIds.push(member["instanceId"]);
      threadMemberNames.push(member["name"]);
    }
  }
  return {
    content: message["content"],
    details,
    timestamp: propOf(message, "timestamp"),
    messageId: details["messageId"],
    kind: details["kind"],
    sentAt: details["sentAt"],
    heldMs: propOf(details, "heldMs"),
    askId: propOf(details, "askId"),
    handoffId: propOf(details, "handoffId"),
    from,
    fromName: from["name"],
    fromCwd: from["cwd"],
    fromSessionId: from["sessionId"],
    fromInstanceId: propOf(from, "instanceId"),
    body,
    bodyStart: body["start"],
    bodyEnd: body["end"],
    attachments,
    attachmentKinds,
    attachmentNames,
    thread,
    threadId,
    threadMembers,
    threadMemberInstanceIds,
    threadMemberNames,
    data,
  };
};

const matchesSnapshot = (
  message: Readonly<Record<string, unknown>>,
  snap: CardSnapshot,
): boolean => {
  if (
    message["content"] !== snap.content ||
    message["details"] !== snap.details ||
    propOf(message, "timestamp") !== snap.timestamp
  ) {
    return false;
  }
  const { details } = snap;
  if (
    details["v"] !== 1 ||
    details["messageId"] !== snap.messageId ||
    details["kind"] !== snap.kind ||
    details["sentAt"] !== snap.sentAt ||
    propOf(details, "heldMs") !== snap.heldMs ||
    propOf(details, "askId") !== snap.askId ||
    propOf(details, "handoffId") !== snap.handoffId ||
    details["from"] !== snap.from ||
    snap.from["name"] !== snap.fromName ||
    snap.from["cwd"] !== snap.fromCwd ||
    snap.from["sessionId"] !== snap.fromSessionId ||
    propOf(snap.from, "instanceId") !== snap.fromInstanceId ||
    details["body"] !== snap.body ||
    snap.body["start"] !== snap.bodyStart ||
    snap.body["end"] !== snap.bodyEnd ||
    details["attachments"] !== snap.attachments ||
    snap.attachments.length !== snap.attachmentKinds.length ||
    propOf(details, "thread") !== snap.thread
  ) {
    return false;
  }
  for (let index = 0; index < snap.attachmentKinds.length; index += 1) {
    const item = snap.attachments[index];
    if (
      !isRecord(item) ||
      item["kind"] !== snap.attachmentKinds[index] ||
      item["name"] !== snap.attachmentNames[index]
    ) {
      return false;
    }
  }
  if (snap.thread !== ABSENT) {
    if (
      snap.thread["id"] !== snap.threadId ||
      snap.thread["members"] !== snap.threadMembers ||
      snap.threadMembers === undefined ||
      snap.threadMembers.length !== snap.threadMemberNames.length
    ) {
      return false;
    }
    for (let index = 0; index < snap.threadMemberNames.length; index += 1) {
      const member = snap.threadMembers[index];
      if (
        !isRecord(member) ||
        member["instanceId"] !== snap.threadMemberInstanceIds[index] ||
        member["name"] !== snap.threadMemberNames[index]
      ) {
        return false;
      }
    }
  }
  return true;
};

/** The renderer of the message card, built with the loaded `jsx` of omp. */
export const makeTalkCardRenderer = (ui: HostUi): TalkCardRenderer => {
  const dim = (text: string): JSXNode => ui.jsx("text", { spans: [{ t: text, s: "dim" }] });
  const collapsedCache = new WeakMap<object, CardSnapshot>();
  const expandedCache = new WeakMap<object, CardSnapshot>();

  const compute = (message: unknown, expanded: boolean): CardData | undefined => {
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
    const dimBefore = [
      ...(note === undefined ? [] : [note]),
      ...(thread === undefined
        ? []
        : [
            `Group thread ${thread.id}: ${thread.members.map((member) => literal(member.name)).join(", ")}`,
          ]),
      ...details.attachments.map(
        (attachment) => `Attachment (${attachment.kind}): ${literal(attachment.name)}`,
      ),
    ];
    return {
      head,
      dimBefore,
      bodyText: shown.length === 0 ? undefined : shown.join("\n"),
      moreLine: hidden === 0 ? undefined : `… ${hidden} more lines`,
    };
  };

  const buildNode = (data: CardData): JSXNode => {
    const children = [
      ...data.dimBefore.map(dim),
      ...(data.bodyText === undefined ? [] : [ui.jsx("text", { text: data.bodyText })]),
      ...(data.moreLine === undefined ? [] : [dim(data.moreLine)]),
    ];
    return ui.jsx("card", { head: data.head, children });
  };

  return (message, options) => {
    const expanded = Predicate.hasProperty(options, "expanded") && options.expanded === true;
    if (!isRecord(message)) {
      const data = compute(message, expanded);
      return data === undefined ? undefined : buildNode(data);
    }
    const cache = expanded ? expandedCache : collapsedCache;
    const cached = cache.get(message);
    if (cached !== undefined && matchesSnapshot(message, cached)) return buildNode(cached.data);
    const data = compute(message, expanded);
    if (data === undefined) {
      cache.delete(message);
      return undefined;
    }
    const snap = snapshotOf(message, data);
    if (snap !== undefined) cache.set(message, snap);
    return buildNode(data);
  };
};
