import { isDeepStrictEqual } from "node:util";

export const SYNC_FOOTER = "--- Sync complete ---";

export function previewProblems(lines: ReadonlyArray<string>): Array<string> {
  const footer = lines.indexOf(SYNC_FOOTER);
  if (footer < 0) return [`no "${SYNC_FOOTER}" line`];
  const listed = lines.slice(0, footer).filter((line) => line !== "");
  const planned = listed.filter(
    (line) => line.startsWith("[dry-run]") && line.trim() !== "[dry-run]",
  );
  return [
    ...(planned.length === 0 ? [`no [dry-run] line before "${SYNC_FOOTER}"`] : []),
    ...listed
      .filter((line) => !line.startsWith("[dry-run]"))
      .map((line) => `a preview line without [dry-run]: ${line.slice(0, 160)}`),
  ];
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function entries(value: unknown): Array<[string, unknown]> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value)
    : [];
}

export function missingOverrides(sotModels: unknown, deployedModels: unknown): Array<string> {
  const problems: Array<string> = [];
  for (const [provider, settings] of entries(field(sotModels, "providers"))) {
    for (const [id, override] of entries(field(settings, "modelOverrides"))) {
      const wanted = field(override, "thinking");
      if (wanted === undefined) continue;
      const deployed = field(
        field(field(field(field(deployedModels, "providers"), provider), "modelOverrides"), id),
        "thinking",
      );
      if (deployed === undefined) {
        problems.push(`the deployed models.yml has no thinking override of ${provider}/${id}`);
      } else if (!isDeepStrictEqual(deployed, wanted)) {
        problems.push(`the deployed thinking override of ${provider}/${id} differs from the SoT`);
      }
    }
  }
  return problems;
}
