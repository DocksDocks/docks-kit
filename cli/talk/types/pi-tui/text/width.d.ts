// Declarations of the `@oh-my-pi/pi-tui/text/width` exports that talk uses,
// for the type check of `cli/tsconfig.json`, which installs no omp.
// `bun run check:sdk` holds them to the pinned omp in `cli/sdk-check/witness.ts`.

/** Cells `text` occupies on a terminal row. */
export declare function visibleWidth(text: string): number;

/**
 * `text` cut to at most `width` cells, ending in `ellipsis` when cut (the
 * ellipsis counts toward the width; `""` omits it). `pad` fills to exactly
 * `width`. Default `ellipsis`: `…`; default `pad`: `false`.
 */
export declare function truncate(
  text: string,
  width: number,
  ellipsis?: string,
  pad?: boolean,
): string;

/** `text` wrapped to `width` cells per row, by words; `\n` ends a row. */
export declare function wrap(text: string, width: number): string[];
