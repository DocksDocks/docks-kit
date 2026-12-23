---
description: Plain rm of a file is fine; never remove recursively, remove the home folder, the root, or every file of a folder, or delete recursively through code
condition:
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<=[\s;&|({`''"!])|(?<=\\[nrt]))(?:[\w.~/-]*/)?(?:rm|unlink|shred)(?:(?:\s|\\t)+(?:-[a-ce-qs-zA-QS-Z]+|--[\w-]+(?:=[^\s;&|)`''"\\<>]+)?|(?:\\*[''"])?[^\s;&|)`''"\\<>-]+(?:\\*[''"])?)){0,5}(?:\s|\\t)+(?:\\*[''"])?(?:-[a-ce-qs-zA-QS-Z]*[rRd][a-zA-Z]*|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?|--d(?:i(?:r)?)?|--n(?:o(?:-p(?:r(?:e(?:s(?:e(?:r(?:v(?:e(?:-r(?:o(?:o(?:t)?)?)?)?)?)?)?)?)?)?)?)?)?|/dev/(?!(?:null|zero|u?random)(?=[\s;&|)`''"\\<>]))[^\s;&|)`''"\\<>]+|(?:/|~/?|\$HOME/?|(?:\\\\)?\$\{HOME\}/?|\.\.?/?)\*?|\*)(?:\\*[''"])?(?=[\s;&|)`\\<>]|"(?=[,}\s])|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\s|\\t)-(?:exec|execdir|ok|okdir)(?:\s|\\t)+\\*(?:[\w.~/-]*/)?(?:rm|unlink|shred)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))find(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,8}(?:\s|\\t)+-delete(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))xargs(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,4}(?:\s|\\t)+(?:[\w.~/-]*/)?(?:rm|unlink|shred)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))(?:shutil\.rmtree(?=[^\w$])|os\.removedirs(?:\s|\\t)*\(|rimraf(?:Sync)?(?:\s|\\t)*\(|(?:fs(?:\.promises)?\.)?(?:rm|rmdir)(?:Sync)?(?:\s|\\t)*\([^;)\n]{0,160}recursive(?:\s|\\t)*:(?:\s|\\t)*true)'
scope: "tool:bash, tool:eval"
repeatMode: always
---
Plain `rm`, `unlink`, or `shred` of a file is fine. This rule shows for a removal that can take a whole folder or the home folder, and for recursive deletion in code.

- Remove only what this task created. A file or a folder that you did not create stays, also in a worktree that you reuse.
- Do not remove recursively or in directory mode: no `rm -r`, `rm -R`, `rm -d`, a flag cluster with `r`, `R`, or `d`, `--recursive`, `--dir`, `--no-preserve-root`, or an abbreviation of one of these long options, such as `--recur` or `--di`.
- Do not remove the home folder, the root, the working folder, its parent, or every file of one of them: no `~`, `$HOME`, `${HOME}`, `/`, `.`, or `..` as an argument, also with `/` or `/*` after it, and no bare `*`.
- Do not remove or overwrite a device: no path under `/dev/` as an argument, except `/dev/null`, `/dev/zero`, `/dev/random`, and `/dev/urandom`.
- Do not delete directories recursively through `eval` code (`shutil.rmtree`, `os.removedirs`, `fs.rm(..., { recursive: true })`, `rimraf`). Single-file deletions on paths you created are fine.
- To remove a temporary directory, use the `scratch_remove` tool or run `docks-kit scratch remove <path>`. Both remove only a path in the scratch root, the system temporary directory, `/tmp`, or `/var/tmp` (on Windows, only the first two).
- To remove another folder, run `gio trash -- <path>` on Linux or `trash <path>` on macOS. `gio trash` fails on a `tmpfs` `/tmp`.
- To remove a path from the git index, run `git rm -- <path>`. omp denies `git rm -r`. To remove a folder from git, run `git rm -- '<dir>/*'`. To stop tracking a folder and keep its files, run `git rm --cached -- '<dir>/*'`. Keep the quotes: git then matches every file in every subfolder.
- Do not use `find -delete`, `find -exec rm`, or `xargs rm`. Put the paths in your report instead.
- To remove a worktree or an ovnfs checkout that you opened, follow its row in the `workspace-hygiene` skill.
