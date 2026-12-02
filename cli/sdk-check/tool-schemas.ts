/**
 * Prints the tool definitions that the hygiene adapter registers, as the pinned omp runtime sends
 * them to a model: for each tool name, its `label`, its `description`, and the `toolWireSchema`
 * output of its `parameters`. `cli/scripts/sdk-check.ts` compares this output with
 * `hygiene-tools.json`, so a change of a tool name, label, description, or wire schema fails.
 *
 * The fake `pi` holds the same schema builders that the omp extension loader gives an extension:
 * `zod` from `@oh-my-pi/omptype/zod` and `typebox` from the legacy TypeBox shim.
 */
import { resolve } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import * as typebox from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";

const HYGIENE = resolve(import.meta.dirname, "../../SoT/.omp/plugin/extensions/hygiene.ts");

/** The parts of the omp extension API that the hygiene factory uses at load time. */
interface FakePi {
  readonly zod: typeof zod;
  readonly typebox: typeof typebox;
  on(event: string, handler: unknown): void;
  registerTool(tool: ToolDefinition): void;
}

type Factory = (pi: FakePi) => unknown;

// The module boundary: the default export of an adapter is the factory that omp calls with its `pi`.
const isFactory = (value: unknown): value is Factory => typeof value === "function";

// A runtime path, as omp loads an extension entry. A static import would type the factory with the
// full `ExtensionAPI`, which this fake does not implement, and the fake needs no cast this way.
const extension: { readonly default?: unknown } = await import(HYGIENE);
if (!isFactory(extension.default)) throw new Error(`${HYGIENE} has no default factory`);

const tools: Array<ToolDefinition> = [];
await extension.default({
  zod,
  typebox,
  on: () => {},
  registerTool: (tool) => tools.push(tool),
});

const snapshot = Object.fromEntries(
  tools.map((tool) => [
    tool.name,
    { label: tool.label, description: tool.description, parameters: toolWireSchema(tool) },
  ]),
);
process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
