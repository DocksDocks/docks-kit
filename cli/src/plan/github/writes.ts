import { randomUUID } from "node:crypto";
import path from "node:path";

import { Effect, Predicate, Schema } from "effect";

import type { FileError } from "../../fileOperation";
import { token } from "../core";
import { graphqlData, parseJson, runGh } from "../ghClient";
import { stateDirectory } from "../repository";
import { PlanFiles } from "../services";
import { field, GhError, GraphqlError, PlanRefusal, type WritablePlanIssue } from "../types";
import { LabelWithId, PAGE_INFO, decodeWith, graphql, issueNodes, malformed } from "./pagination";
import {
  CHANGED_REMOTELY,
  PreWriteActor,
  decodePreWriteActors,
  decodeStoredLabels,
  phaseLabels,
  preWriteIssue,
  sameList,
  type PreWriteRead,
} from "./preWrite";
import { currentRepository } from "./snapshots";

const STORED_ISSUE_FIELDS = `body state stateReason labels(first:100){nodes{name} ${PAGE_INFO}} assignedActors(first:100){nodes{... on Actor{login} ... on Node{id}} ${PAGE_INFO}}`;

const StoredIssue = Schema.Struct({
  body: Schema.String,
  state: Schema.String,
  stateReason: Schema.NullOr(Schema.String),
  labels: Schema.Struct({ nodes: Schema.Array(Schema.Unknown) }),
  assignedActors: Schema.Struct({
    nodes: Schema.Array(PreWriteActor),
  }),
});
const RestIssue = Schema.Struct({ id: Schema.Int });

const decodeStored = malformed(StoredIssue, "stored plan issue");
const decodeCreatedLabel = malformed(LabelWithId, "repository labels");

export const addComment = Effect.fn("plan.addComment")(function* (issueId: string, body: string) {
  return yield* graphqlData([
    "-f",
    "query=mutation($issue:ID!,$body:String!){addComment(input:{subjectId:$issue,body:$body}){clientMutationId}}",
    "-f",
    `issue=${issueId}`,
    "-f",
    `body=${body}`,
  ]);
});

export const closeIssue = Effect.fn("plan.closeIssue")(function* (
  nameWithOwner: string,
  number: number,
  reason: "completed" | "not planned",
  comment: string | undefined,
) {
  yield* runGh([
    "issue",
    "close",
    String(number),
    "--reason",
    reason,
    ...(comment === undefined ? [] : ["--comment", comment]),
    "--repo",
    nameWithOwner,
  ]);
});

export const createdLabelId = Effect.fn("plan.createdLabelId")(function* (name: string) {
  const { nameWithOwner } = yield* currentRepository();
  yield* runGh(["label", "create", name, "--repo", nameWithOwner]);
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){label(name:${JSON.stringify(name)}){name id}}}`;
  const label = yield* decodeCreatedLabel(
    field(field(yield* graphql(query), "repository"), "label"),
  );
  if (token(label.name) !== name)
    return yield* new GraphqlError({
      message: "gh api graphql returned malformed repository labels",
    });
  return label.id;
});

export const withBodyFile = <A, E, R>(
  body: string,
  use: (file: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | FileError, R | PlanFiles> =>
  Effect.acquireUseRelease(
    stateDirectory().pipe(
      Effect.map((directory) => path.join(directory, `body-${process.pid}-${randomUUID()}.md`)),
    ),
    (file) =>
      PlanFiles.use((files) => files.createExclusive(file, body, 0o600)).pipe(
        Effect.andThen(use(file)),
      ),
    (file) => PlanFiles.use((files) => files.remove(file)),
  );

export interface IssueWrite {
  readonly body?: string;
  readonly add?: string;
  readonly remove?: ReadonlyArray<string>;
  readonly labelIds?: ReadonlyMap<string, string | null>;
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly phases?: ReadonlyArray<string>;
  readonly verify?: boolean;
}

interface MutationField {
  readonly mutation: string;
  readonly input: string;
  readonly payload: "issue" | "labelable";
}

export interface ExpectedIssue {
  readonly state?: string;
  readonly stateReason?: string | null;
  readonly phases?: ReadonlyArray<string>;
  readonly base?: boolean;
}

export const refuseChangedIssue = Effect.fn("plan.refuseChangedIssue")(function* (
  issue: WritablePlanIssue,
  current: PreWriteRead,
  {
    state = issue.state,
    stateReason = issue.stateReason,
    phases = phaseLabels(issue.labels),
    base = false,
  }: ExpectedIssue = {},
) {
  const names = current.labels;
  const closed = state.toUpperCase() === "CLOSED";
  const reason = (value: string | null | undefined): string => {
    const text = String(value);
    return Predicate.isNullish(value) ? "" : text.toUpperCase();
  };
  if (
    current.body !== issue.body ||
    current.state.toUpperCase() !== state.toUpperCase() ||
    (closed && reason(current.stateReason) !== reason(stateReason)) ||
    ((base || !closed) && !names.some((name) => token(name) === "plan")) ||
    !sameList(phaseLabels(names.map((name) => ({ name }))), [...phases].sort())
  )
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  const owners = new Set(issue.assignees.map((owner) => owner.login));
  const { viewer, claim } = issue;
  const foreign = current.assignees.find(
    (owner) =>
      !(claim === "pending" && owner.id === viewer.id) &&
      !(
        Predicate.isString(owner.login) &&
        (owners.has(owner.login) || owner.login === viewer.login)
      ),
  );
  if (foreign)
    return yield* new PlanRefusal({
      message: `plan #${issue.number} is owned by ${String(foreign.login)}`,
    });
  if (owners.size > 0 && current.assignees.length === 0)
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });

  if (claim === "confirmed" && !current.assignees.some((owner) => owner.login === viewer.login))
    return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  return current;
});

export const writeIssueIfUnchanged = Effect.fn("plan.writeIssueIfUnchanged")(function* (
  issue: WritablePlanIssue,
  { body, add, remove = [], labelIds, state, stateReason, phases, verify = false }: IssueWrite = {},
) {
  const claims = issue.claim === "pending";
  const sends = body !== undefined || !!add || remove.length > 0 || claims;
  if (!sends && !verify) return undefined;
  const addId = add ? (labelIds?.get(add) ?? (yield* createdLabelId(add))) : undefined;
  const current = yield* refuseChangedIssue(issue, yield* preWriteIssue(issue.number), {
    ...(state && { state }),
    ...(stateReason !== undefined && { stateReason }),
    ...(phases && { phases }),
  });
  const removed = new Set(remove.map(token));
  const removeIds = issue.labels
    .filter((label) => removed.has(token(label.name)))
    .map((label) => label.id);
  if (body === undefined && addId === undefined && removeIds.length === 0 && !claims)
    return undefined;
  const idLists: Array<readonly [string, ReadonlyArray<string>]> = [];
  const fields: Array<MutationField> = [];
  if (body !== undefined || claims) {
    const input = ["id:$issue"];
    if (body !== undefined) input.push("body:$body");
    if (claims) {
      idLists.push([
        "assignees",
        [...new Set([...current.assignees.map((owner) => owner.id), issue.viewer.id])],
      ]);
      input.push("assigneeIds:$assignees");
    }
    fields.push({ mutation: "updateIssue", input: input.join(","), payload: "issue" });
  }
  if (addId !== undefined) {
    idLists.push(["add", [addId]]);
    fields.push({
      mutation: "addLabelsToLabelable",
      input: "labelableId:$issue,labelIds:$add",
      payload: "labelable",
    });
  }
  if (removeIds.length) {
    idLists.push(["remove", removeIds]);
    fields.push({
      mutation: "removeLabelsFromLabelable",
      input: "labelableId:$issue,labelIds:$remove",
      payload: "labelable",
    });
  }
  const declarations = [
    "$issue:ID!",
    ...(body === undefined ? [] : ["$body:String!"]),
    ...idLists.map(([name]) => `$${name}:[ID!]!`),
  ];
  const selections = fields.map(({ mutation, input, payload }, index) => {
    const stored =
      payload === "issue"
        ? `issue{${STORED_ISSUE_FIELDS}}`
        : `labelable{... on Issue{${STORED_ISSUE_FIELDS}}}`;
    return `${mutation}(input:{${input}}){${index === fields.length - 1 ? stored : "clientMutationId"}}`;
  });
  const send = (bodyFile?: string) =>
    graphqlData([
      "-f",
      `query=mutation(${declarations.join(",")}){${selections.join(" ")}}`,
      "-f",
      `issue=${current.id}`,
      ...(bodyFile === undefined ? [] : ["-F", `body=@${bodyFile}`]),
      ...idLists.flatMap(([name, ids]) => ids.flatMap((id) => ["-f", `${name}[]=${id}`])),
    ]);
  const data = body === undefined ? yield* send() : yield* withBodyFile(body, send);
  const last = fields[fields.length - 1];
  const rawStored = field(field(data, last.mutation), last.payload);
  const stored = yield* decodeStored(rawStored);
  if (body !== undefined && stored.body !== body)
    return yield* new PlanRefusal({ message: "plan issue body differs after edit" });
  const storedAssignees = yield* decodePreWriteActors(
    yield* issueNodes(
      issue.number,
      field(rawStored, "assignedActors"),
      "assignedActors",
      "... on Actor{login} ... on Node{id}",
    ),
  );
  if (claims) {
    if (!storedAssignees.some((owner) => owner.id === issue.viewer.id))
      return yield* new PlanRefusal({
        message: "plan issue claim did not land; re-read and retry",
      });
    issue.claim = "confirmed";
  }
  const storedLabels = yield* decodeStoredLabels(
    yield* issueNodes(issue.number, field(rawStored, "labels"), "labels", "name"),
  );
  const before = phases ?? phaseLabels(issue.labels);
  const expected = phaseLabels([
    ...before.filter((label) => !removed.has(label)).map((name) => ({ name })),
    ...(add ? [{ name: add }] : []),
  ]);
  if (!sameList(phaseLabels(storedLabels), expected))
    return yield* new PlanRefusal({ message: "plan issue labels differ after edit" });
  if (verify) {
    const expectedState = (state ?? issue.state).toUpperCase();
    const expectedReason = stateReason !== undefined ? stateReason : issue.stateReason;
    const closed = expectedState === "CLOSED";
    const reasonText = (value: string | null | undefined): string =>
      Predicate.isNullish(value) ? "" : value.toUpperCase();
    if (
      stored.body !== (body ?? issue.body) ||
      stored.state.toUpperCase() !== expectedState ||
      (closed && reasonText(stored.stateReason) !== reasonText(expectedReason)) ||
      (!closed && !storedLabels.some((label) => token(label.name) === "plan"))
    )
      return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
    const owners = new Set(issue.assignees.map((owner) => owner.login));
    const foreign = storedAssignees.find(
      (owner) =>
        !(
          Predicate.isString(owner.login) &&
          (owners.has(owner.login) || owner.login === issue.viewer.login)
        ),
    );
    if (foreign)
      return yield* new PlanRefusal({
        message: `plan #${issue.number} is owned by ${String(foreign.login)}`,
      });
    if (
      (owners.size > 0 && storedAssignees.length === 0) ||
      (issue.claim === "confirmed" &&
        !storedAssignees.some((owner) => owner.login === issue.viewer.login))
    )
      return yield* new PlanRefusal({ message: CHANGED_REMOTELY });
  }
  return storedAssignees.map((owner) => owner.id);
});

const decodeRestIssue = decodeWith(
  RestIssue,
  () => new GhError({ message: "gh api returned a malformed issue" }),
);

export const linkSubIssue = Effect.fn("plan.linkSubIssue")(
  function* (parent: number, number: number) {
    const { nameWithOwner } = yield* currentRepository();
    const child = yield* decodeRestIssue(
      yield* parseJson(yield* runGh(["api", `repos/${nameWithOwner}/issues/${number}`]), "gh api"),
    );
    yield* runGh([
      "api",
      `repos/${nameWithOwner}/issues/${parent}/sub_issues`,
      "--method",
      "POST",
      "-F",
      `sub_issue_id=${child.id}`,
    ]);
  },
  (effect, parent, number) =>
    Effect.mapError(
      effect,
      (error) =>
        new GhError({
          message: `plan #${number} was created, but its link to parent #${parent} failed: ${error.message}`,
        }),
    ),
);
