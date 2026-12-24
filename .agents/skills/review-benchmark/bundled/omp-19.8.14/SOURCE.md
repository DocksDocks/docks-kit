# Source of the vendored bundled agents

These files are byte-for-byte copies from Oh My Pi (omp), tag `v19.8.14` (commit `b5d5c0788df0edc83b960a1765eae2158de9b53e`, verified 2026-12-24). omp compiles the two agent files into its binary as the bundled agents `reviewer` and `security-reviewer`.

| File | Source | SHA-256 |
|---|---|---|
| `reviewer.md` | <https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/coding-agent/src/prompts/agents/reviewer.md> | `35d172376a0d72333d16f4b45805128cd2c84a6d757d2f33fd1c7ed0a2146a36` |
| `security-reviewer.md` | <https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/coding-agent/src/prompts/agents/security-reviewer.md> | `3bb80a7dc025ef8d983946f2111383efb1205210129d49e84c1ce1bd0970e4e4` |
| `LICENSE` | <https://github.com/can1357/oh-my-pi/blob/v19.8.14/LICENSE> | `16c45f9d667442781f03fa198914cc39abcaa48ec5ed8f644643e554ca2fbf63` |

omp is distributed under the MIT License. `LICENSE` holds its copyright and permission notices.

`prepare.mjs agents --bundled` renders the benchmark agents from these copies, and it stops when `omp --version` is not `19.8.14`. `score.mjs` reads the output schema of each agent from these copies. After a raise of the omp `verified` pin in `SoT/toolchain.json`, follow the refresh procedure under "Vendored copies" in the "Bundled agents" section of `../../SKILL.md`: it replaces this folder with `omp-<version>/` and changes `BUNDLED_OMP_VERSION` in `scripts/score.mjs`.
