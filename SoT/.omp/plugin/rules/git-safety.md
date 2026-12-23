---
description: Keep repository hooks on, protect main and master from force-pushes, and do not discard work in bulk
condition:
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))git(?:(?:\s|\\t)+(?:-[Cc](?:\s|\\t)+[^\s;&|"\\]+|-[pP]|--[\w-]+(?:=[^\s;&|"\\]+)?)){0,3}(?:\s|\\t)+clean(?:(?:\s|\\t)+(?:-[a-mo-zA-Z]+|--(?:force|interactive|exclude(?:=[^\s;&|"\\]+)?))(?![\w-])){0,4}(?=(?:\s|\\t)+--(?:\s|\\t)|[;&|)`''"\\]|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))git(?:(?:\s|\\t)+(?:-[Cc](?:\s|\\t)+[^\s;&|"\\]+|-[pP]|--[\w-]+(?:=[^\s;&|"\\]+)?)){0,3}(?:\s|\\t)+(?:reset(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))|[^\s;&|"\\`''''-])[^\s;&|"\\`'''']*){0,4}(?:\s|\\t)+--ha(?:rd?)?|stash(?:\s|\\t)+(?:drop|clear)|rm(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))|[^\s;&|"\\`''''-])[^\s;&|"\\`'''']*){0,4}(?:\s|\\t)+-[a-zA-Z]*[rR][a-zA-Z]*)(?=[\s=;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))git(?:(?:\s|\\t)+(?:-[Cc](?:\s|\\t)+[^\s;&|"\\]+|-[pP]|--[\w-]+(?:=[^\s;&|"\\]+)?)){0,3}(?:(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))|[^\s;&|"\\`''''-])[^\s;&|"\\`'''']*){1,6}(?:\s|\\t)+--no-veri(?:fy?)?|(?:\s|\\t)+(?:commit|am)(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))|[^\s;&|"\\`''''-])[^\s;&|"\\`'''']*){0,5}(?:\s|\\t)+-[a-zA-Z]*n[a-zA-Z]*)(?=[\s=;&|)`''"\\]|\\t|\\n)'
  - '(?i)"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?\bcore\.hooksPath(?:(?:\s|\\t)*=|(?:\s|\\t)+[^\s;&|"''\\-])'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))git(?:(?:\s|\\t)+(?:-[Cc](?:\s|\\t)+[^\s;&|"\\]+|-[pP]|--[\w-]+(?:=[^\s;&|"\\]+)?)){0,3}(?:\s|\\t)+push(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))|[^\s;&|"\\`''''-])[^\s;&|"\\`'''']*){0,5}(?:\s|\\t)+(?:(?:--f(?!ol)[\w=-]*|-[a-zA-Z]*f[a-zA-Z]*|--pru(?:ne?)?)(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,3}(?:\s|\\t)+(?:\\*[''"])?(?:\+)?(?:[^\s;&|"\\`'''']*:)?(?:refs/heads/)?(?:main|master)(?:\\*[''"])?|(?:\\*[''"])?(?:\+)?(?:[^\s;&|"\\`'''']*:)?(?:refs/heads/)?(?:main|master)(?:\\*[''"])?(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,3}(?:\s|\\t)+(?:--f(?!ol)[\w=-]*|-[a-zA-Z]*f[a-zA-Z]*|--pru(?:ne?)?)|(?:\\*[''"])?\+(?:[^\s;&|"\\`'''']*:)?(?:refs/heads/)?(?:main|master)(?:\\*[''"])?|--m(?:i(?:r(?:r(?:o(?:r)?)?)?)?)?)(?=[\s;&|)`''"\\]|\\t|\\n)'
scope: "tool:bash, tool:eval"
repeatMode: always
---
Do not skip or turn off a repository hook. Do not use `--no-verify`, `git commit -n`, `git am -n`, or a `core.hooksPath` change.

- When a hook fails on a problem that your change did not cause, report the failure. In the main session, ask the user before you continue.
- Never force-push, prune, or mirror-push to `main` or `master` in any spelling (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, `--mirror`, `--prune`, `+main`, `+master`, `+HEAD:main`).
- Never use bare `--force` or `-f` on `git push`. On a non-default feature branch, use `--force-with-lease` only after confirming the rewrite is safe.
- Do not run `git rm -r`. To remove a folder from git, run `git rm -- '<dir>/*'`.
- Do not discard work in bulk (`git clean` without `-n`, `git reset --hard`, `git checkout -- .`, `git restore .`, `git stash drop`, `git stash clear`). In the main session, ask the user first.
- A word after ` -- ` is a path, not an option. For example, `git clean -fd -- -n` is not a dry run.
- In a subagent, do not run a bulk discard or a force-push. Name the command in your report.
