# Pull-request template

Offer this template only when the repository has no usable pull-request
template. GitHub reads a template from the root, from `docs/`, or from
`.github/`: a file named `pull_request_template`, with an extension such as
`.md` or `.txt`, in any letter case, or a `PULL_REQUEST_TEMPLATE/` folder that
holds several templates.

The `docks-kit agent-docs pr-template` command of the kit CLI runs the
detection and the gate below. Run the detection from any folder inside the
repository:

```bash
docks-kit agent-docs pr-template detect
```

Paths in its lines are relative to the repository root:

- `pull-request template: <path> (<kind>)`: a usable template, for example
  `pull-request template: .github/pull_request_template.md (symlink to file)`.
- `pull-request template: unusable <path> (<reason>)`: an entry with a
  template name that GitHub cannot use, such as a broken symlink or an empty
  template folder. It still occupies its path.
- `pull-request template: none`: no usable template exists, also when
  unusable entries exist.
- `ERROR ...`: the detection failed, for example outside a git repository.
  Report the error and write nothing. An error is not a missing template. The
  command exits with status 2, and the cause is on stderr.

Offer the template only on `pull-request template: none`. Never overwrite or
edit an existing entry, and never write through a symlink. Right before the
write, run this gate:

```bash
docks-kit agent-docs pr-template gate
```

Write only on `target free`. On `target occupied`, report the entry that
occupies `.github/pull_request_template.md` and write nothing; the user
resolves it. On any other line, write nothing and report the line.

Write the terminal fenced block to `.github/pull_request_template.md`. Replace
`<check command>` with the check command that the root instruction file names,
for example `bun run check`. When the root instruction file names no check
command, write the first item as `- [ ] Checks pass`. Keep each item a
top-level task item, so that GitHub shows the progress as `k of n tasks`. The
repository can add its own items later. GitHub uses the template only after it
is on the default branch. The `plan-manager` landing pull request copies these
items into its `## Checklist` section.

```markdown
## Checklist

- [ ] `<check command>` passes
- [ ] Tested locally end to end
- [ ] Code review passed
```
