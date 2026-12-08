# Project skills (.agents/skills/)

omp reads `.agents/skills/` directly. Read this file before you add, edit, or cite code from a skill.

- Keep project skills within four classes: the kit-mechanic `*-context` skills, the vendored `unslop` skill, the `verify` skill, and the `review-benchmark` skill. Put reusable workflow content in the kit plugin under `SoT/.omp/plugin/`, which sync ships.
- Keep `review-benchmark` at this path. Its scripts hide the path from reviewer snapshots, and the frozen case commits hold it here, so another path shows the answer keys to reviewers.
- Change the `review-benchmark` `cases/`, `variants/`, `results.md`, and `backup-key.asc` only through the procedures of its `SKILL.md`. Never rewrite an existing case, variant, or `results.md` entry.
- Never edit the vendored `unslop` text or its `LICENSE`. A maintainer refreshes them with `npx skills@1.7.0 add cursor/plugins -s unslop -y -a universal`. Keep the 1.7.0 pin: a newer skills CLI rewrites `skills-lock.json` to version 2.
- Use `unslop` only for its pattern lists. Its "adding soul" guidance conflicts with the Simplified Technical English rules, which win.
- Cite code in a skill by module, function, and a semantic anchor, for example `ompPlugins.ts syncPlugins, kit plugin link`.

<!-- machine-readable drift aid — `audit` reads `sources:` to scope its content check -->
## tree (metadata)
- sources: `.agents/skills/*/SKILL.md`, `skills-lock.json`, `.agents/skills/unslop/LICENSE`
