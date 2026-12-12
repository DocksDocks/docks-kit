import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { kitDbFile, MIGRATIONS } from "../../src/engine-native/kitDb";

export function createV1Store(home: string): void {
  mkdirSync(dirname(kitDbFile(home)), { recursive: true });
  const db = new DatabaseSync(kitDbFile(home));
  db.exec(MIGRATIONS[0] ?? "");
  db.exec("PRAGMA user_version = 1");
  db.close();
}

export function storeSchema(home: string): { version: unknown; tables: Array<unknown> } {
  const db = new DatabaseSync(kitDbFile(home), { readOnly: true });
  try {
    return {
      version: db.prepare("PRAGMA user_version").get()?.["user_version"],
      tables: db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => row["name"]),
    };
  } finally {
    db.close();
  }
}
