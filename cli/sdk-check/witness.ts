/**
 * The compile-time contract of the kit plugin's omp extensions: each default export of an adapter
 * must be an `ExtensionFactory` of the pinned omp SDK. `bun run check:sdk` type-checks this file.
 */
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import contextTreeNudge from "../../SoT/.omp/plugin/extensions/context-tree-nudge.ts";
import hygiene from "../../SoT/.omp/plugin/extensions/hygiene.ts";
import verifyGate from "../../SoT/.omp/plugin/extensions/verify-gate.ts";

export const factories: ReadonlyArray<ExtensionFactory> = [hygiene, verifyGate, contextTreeNudge];
