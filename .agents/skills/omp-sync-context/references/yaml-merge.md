# omp YAML Merge

Part of `omp-sync-context`. Read the SKILL.md constraints first.

## YAML Merge

`ompFileDeploy.ts syncMergedYaml` merges a deployed `config.yml` or
`models.yml` with its Source of Truth file through `ompYaml.ts mergeOmpConfig`
or `mergeOmpModels`. Both wrap the shared mapping merge `mergeYamlDocuments`.
The `bash.patterns` merge order: `ompYaml.ts mergeBashPatterns`.

- Do not replace this parser with a line-based YAML merge.
- `mergeOmpModels` drops nothing. A user `models.yml` can hold provider
  credentials and custom models that the kit never declares.

Tests: `cli/test/unit/ompYamlMerge.test.ts`,
`cli/test/unit/contract-omp-yaml.test.ts`, and
`cli/test/unit/ompBashPatterns.test.ts`.

## Retired-Entry Prune

The merges only add, so a key or rule that leaves `SoT/.omp/config.yml` or
`SoT/.omp/models.yml` stays in the deployed file. To retire one, add it to an
inventory in `ompRemovals.ts`: `OMP_RETIRED_VALUES`, `OMP_RETIRED_KEYS`, or
`OMP_RETIRED_MODEL_BLOCKS`. Add a retired `bash.patterns` rule to
`OMP_RETIRED_BASH_RULES` or `RETIRED_PROMPT_MATCHES`.

Tests: `cli/test/unit/ompRemovals.test.ts`.
