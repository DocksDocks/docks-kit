import { Effect, Schema } from "effect";

import { replaceFile } from "../runtime/atomicWrite";
import { p } from "../runtime/pathJoin";
import { readTextKeepingBom } from "../runtime/fileText";
import type { OmpPaths } from "./ompPaths";

const Receipt = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    agentDir: Schema.String,
    configRoot: Schema.String,
    dataRoot: Schema.String,
  }),
);

const receiptPath = (paths: OmpPaths): string => p(paths.agentDir, ".docks-kit-full-sync.json");

export const hasOmpFullSync = Effect.fnUntraced(function* (paths: OmpPaths) {
  const stored = yield* readTextKeepingBom(receiptPath(paths)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Receipt)),
    Effect.orElseSucceed(() => undefined),
  );
  return (
    stored !== undefined &&
    stored.agentDir === paths.agentDir &&
    stored.configRoot === paths.configRoot &&
    stored.dataRoot === paths.dataRoot
  );
});

export const recordOmpFullSync = Effect.fnUntraced(function* (paths: OmpPaths) {
  if (yield* hasOmpFullSync(paths)) return;
  const receipt = {
    version: 1,
    agentDir: paths.agentDir,
    configRoot: paths.configRoot,
    dataRoot: paths.dataRoot,
  } satisfies typeof Receipt.Type;
  yield* replaceFile(receiptPath(paths), JSON.stringify(receipt) + "\n", { mode: 0o600 });
});
