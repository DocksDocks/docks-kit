import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { TalkParams, type TypeBuilder, talkParameters } from "../../../talk/tool/tool";

type JsonNode = Readonly<Record<string, unknown>>;

const OPTIONAL = Symbol("optional");

interface OptionalNode {
  readonly [OPTIONAL]: JsonNode;
}

const isOptional = (value: unknown): value is OptionalNode =>
  Predicate.isObject(value) && OPTIONAL in value;

const jsonSchemaType: TypeBuilder = {
  Object: (properties, options) => ({
    type: "object",
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, value]) => [
        key,
        isOptional(value) ? value[OPTIONAL] : value,
      ]),
    ),
    required: Object.entries(properties)
      .filter(([, value]) => !isOptional(value))
      .map(([key]) => key),
    ...options,
  }),
  String: (options) => ({ type: "string", ...options }),
  Boolean: (options) => ({ type: "boolean", ...options }),
  Literal: (value) => ({ const: value }),
  Union: (items, options) => ({ anyOf: items, ...options }),
  Array: (item, options) => ({ type: "array", items: item, ...options }),
  Optional: (item) => ({ [OPTIONAL]: item }),
};

const node = (value: unknown): JsonNode => {
  if (!Predicate.isObject(value)) throw new Error(`not a schema: ${String(value)}`);
  return value;
};

const accepts = (schema: JsonNode, value: unknown): boolean => {
  if (Array.isArray(schema["anyOf"]))
    return schema["anyOf"].some((member) => accepts(node(member), value));
  if ("const" in schema) return value === schema["const"];
  switch (schema["type"]) {
    case "object": {
      if (!Predicate.isObject(value) || Array.isArray(value)) return false;
      const required: ReadonlyArray<unknown> = Array.isArray(schema["required"])
        ? schema["required"]
        : [];
      return (
        required.every((key) => Predicate.isString(key) && Object.hasOwn(value, key)) &&
        Object.entries(node(schema["properties"])).every(
          ([key, field]) =>
            !Object.hasOwn(value, key) || accepts(node(field), Reflect.get(value, key)),
        )
      );
    }
    case "array":
      return Array.isArray(value) && value.every((item) => accepts(node(schema["items"]), item));
    case "boolean":
      return Predicate.isBoolean(value);
    case "string": {
      const { minLength, pattern } = schema;
      return (
        Predicate.isString(value) &&
        (typeof minLength !== "number" || value.length >= minLength) &&
        (typeof pattern !== "string" || new RegExp(pattern, "u").test(value))
      );
    }
  }
  throw new Error(`the test reads no JSON Schema form ${JSON.stringify(schema)}`);
};

const shown = node(talkParameters(jsonSchemaType));
const decodes = Schema.is(TalkParams);

const file = { type: "file", name: "notes.md", content: "x" };
const snippet = { type: "snippet", name: "a", content: "x", language: "ts" };
const context = { type: "context", name: "plan", content: "x" };

describe("the talk tool schema that omp shows the model and checks", () => {
  it.each([
    ["the list action", { action: "list" }],
    ["each action", { action: "handover", to: "beta", message: "note" }],
    [
      "every text field and noWake",
      {
        action: "send",
        to: "beta",
        instance: "0123456789abcdef",
        message: "hi",
        replyTo: "r",
        messageId: "m",
        noWake: true,
      },
    ],
    [
      "an attachment of each kind",
      { action: "send", to: "b", message: "m", attachments: [file, snippet, context] },
    ],
    [
      "a snippet without a language",
      { action: "send", attachments: [{ type: "snippet", name: "a", content: "x" }] },
    ],
    [
      "a file with a language that a snippet refuses",
      { action: "send", to: "b", message: "m", attachments: [{ ...file, language: "a b" }] },
    ],
    ["an unknown field", { action: "status", extra: 1 }],
    ["no action", { to: "beta" }],
    ["an unknown action", { action: "broadcast" }],
    ["a text field that is no string", { action: "send", to: 5 }],
    ["noWake that is no boolean", { action: "send", noWake: "yes" }],
    [
      "an attachment of an unknown kind",
      { action: "send", attachments: [{ ...file, type: "image" }] },
    ],
    [
      "an attachment without content",
      { action: "send", attachments: [{ type: "file", name: "n" }] },
    ],
    ["an attachment with an empty name", { action: "send", attachments: [{ ...file, name: "" }] }],
    ["attachments that are no list", { action: "send", attachments: file }],
  ])("accepts %s exactly when TalkParams decodes it", (_case, args) => {
    expect(accepts(shown, args)).toBe(decodes(args));
  });

  it("names each field of TalkParams once, in its order", () => {
    expect(Object.keys(node(shown["properties"]))).toEqual(Object.keys(TalkParams.fields));
  });
});
