# Legacy CLAUDE.md Content Classification

## Contents

- [Stub files — delete as cleanup, no classification](#stub-files-delete-as-cleanup-no-classification)
- [Signs of Claude-specific content (any one hit → ask the user)](#signs-of-claude-specific-content-any-one-hit-ask-the-user)
- [GENERIC content (move to AGENTS.md)](#generic-content-move-to-agentsmd)
- [MIXED sections — splitting strategy](#mixed-sections-splitting-strategy)
- [Legacy locations — `./CLAUDE.md` and `./.claude/CLAUDE.md`](#legacy-locations-claudemd-and-claudeclaudemd)
- [Nested legacy files — `<dir>/CLAUDE.md` and `<dir>/.claude/CLAUDE.md`](#nested-legacy-files-dirclaudemd-and-dirclaudeclaudemd)
- [What about personal and user-level files?](#what-about-personal-and-user-level-files)
- [Duplication tripwire for the proposed split](#duplication-tripwire-for-the-proposed-split)

The migration moves the content of each legacy file into `AGENTS.md` at the same depth and deletes the legacy file:

- **GENERIC** → moves to `AGENTS.md`; for a nested file, to `<dir>/AGENTS.md`
- **CLAUDE-SPECIFIC** → the user decides, one section at a time with the omp `ask` tool: drop it, or keep it in the same `AGENTS.md` as the generic sections
- **MIXED** → propose a split by paragraph; each Claude-specific paragraph goes to the same question

The signs below find content to classify. They are never destinations: the migration writes only `AGENTS.md` files, and it writes no rules file and no file under `.claude/`. **No write or delete happens without explicit approval.** The skill never creates or rewrites a `CLAUDE.md`.

## Stub files — delete as cleanup, no classification

A legacy file that holds only `@AGENTS.md` or `@../AGENTS.md` (plus blank lines) is a stub from an earlier import workaround. It carries no content. Mark it `DELETE` (cleanup) in the action table and do not classify it.

In a non-stub file, a leading `@AGENTS.md` or `@../AGENTS.md` line is dropped, not moved; `AGENTS.md` loads on its own.

## Signs of Claude-specific content (any one hit → ask the user)

Path and folder references:
- `.claude/` (for example `.claude/skills/`, `.claude/agents/`, `.claude/rules/`, `.claude/settings.json`)
- `.claude-plugin/`
- `~/.claude/`
- `~/.claude/projects/`

Tool and feature references (Claude Code primitives):
- `subagent_type` / `subagents`
- `Plan Mode` / `EnterPlanMode` / `ExitPlanMode`
- `Skill tool` (the Claude Code Skill activation tool specifically)
- `Agent tool` (the Claude Code Agent dispatch tool specifically; "agent" in lowercase, or the OpenAI Agents SDK, is NOT this)
- `TaskCreate` / `TaskUpdate` / `TaskList` (Claude Code task tools)
- `Edit` / `Read` / `Write` / `Glob` / `Grep` with a Claude Code tool cue
- `Bash` with a permission-rule cue such as `Bash(...)`
- Hooks (`PreToolUse`, `PostToolUse`, `hooks` in Claude Code settings)
- Claude Code slash commands such as `/memory`, `/init`, `/agents`, `/permissions`

Environment variables:
- `CLAUDE_CODE_*` (any variable with this prefix)
- `SLASH_COMMAND_TOOL_CHAR_BUDGET`
- `CLAUDE_SESSION_ID`
- `CLAUDE_EFFORT`

Model identifiers:
- `claude-opus`, `claude-sonnet`, `claude-haiku` (and any specific model ID such as `claude-opus-4-7`)
- `Opus 4.X` / `Sonnet 4.X` / `Haiku 4.X` (in a Claude model tier context)

Vendor and product references:
- `Anthropic` (the company)
- `Claude Code` (the product name)
- `Claude API` (the API product)
- `RTK` / `Rust Token Killer` (a Claude Code proxy)

Auto memory:
- `auto memory` (the Claude Code feature, not generic memory talk)
- `MEMORY.md` in `~/.claude/projects/.../memory/`

Plugin marketplace:
- `.claude-plugin/marketplace.json`
- `claude plugin tag` (the CLI command)
- `plugins/<name>/.claude-plugin/`

## GENERIC content (move to AGENTS.md)

Sections in these categories with NO sign from the list above:

- **Repository purpose**: what the project is and why it exists
- **Environment**: language, runtime, package manager, install, dev, lint, test, and build commands
- **Repository layout**: folder tree, module organization
- **Engineering rules**: change-size limits, review process, test-before-finish, dependency policy
- **Code style**: naming, indentation, imports, file organization
- **Security**: secrets handling, destructive-operation gates, input-trust boundaries
- **Testing**: frameworks, conventions, coverage targets
- **Commit and PR conventions**: message format, branching, review process
- **Architecture decisions**: patterns that the codebase uses (database, auth, cache), as generic descriptions

## MIXED sections — splitting strategy

A section can hold generic content and Claude-specific content (typical case: a `## Security` section with generic principles plus a "use Plan Mode for destructive operations" rule):

1. Find the paragraphs with Claude-specific signs.
2. Propose: generic paragraphs → `AGENTS.md`; each Claude-specific paragraph → the drop-or-keep question of the skill.
3. If a paragraph mixes both, and removal of the Claude-specific clause changes its meaning (for example "Always run tests before commit. In Claude Code, use the Bash tool with the test command."), ask about the whole paragraph. Offer the generic principle as a separate `AGENTS.md` item.
4. Never delete content silently. Every section of the legacy file must reach its `AGENTS.md` destination, unless the user drops it.

## Legacy locations — `./CLAUDE.md` and `./.claude/CLAUDE.md`

A root legacy file can be at `./CLAUDE.md`, `./.claude/CLAUDE.md`, or both:

- **Detect both.** Classify each one that exists. If both exist, classify the union, so that `AGENTS.md` gets no duplicate or contradicting rule.
- **Delete both** after their content is written to `AGENTS.md`. Delete last, never first.
- **Leave the rest of `.claude/` alone.** Skills, agents, settings, and other entries are report items; agent-first-setup cleans them up.

## Nested legacy files — `<dir>/CLAUDE.md` and `<dir>/.claude/CLAUDE.md`

Classify a nested file with the same signs, and keep its folder scope: its content goes to `<dir>/AGENTS.md`, never to the root `AGENTS.md`, which loads in every session. For `<dir>/.claude/CLAUDE.md`, `<dir>` is the parent of `.claude/`. If `CLAUDE.md` and `.claude/CLAUDE.md` both exist in one folder, classify their union, as at the root. Classify files in different folders separately. The root routing row for that node belongs to `context-tree`; the skill reports that hand-off.

## What about personal and user-level files?

This skill migrates **project** context files only.

- `CLAUDE.local.md` (any depth) is personal. Report it and do not touch it.
- `~/.claude/CLAUDE.md` and managed-policy files are out of scope. They often hold personal or organization settings that do not belong in the project repository.

## Duplication tripwire for the proposed split

The loss check is the per-section presence check of Step 6 of the skill. Add a duplication tripwire: if the moved lines exceed the source by more than ~15%, STOP and check whether a section landed twice (for example from the union of `CLAUDE.md` and `.claude/CLAUDE.md`). The tolerance covers new headings, blank-line changes, and small heading changes.

