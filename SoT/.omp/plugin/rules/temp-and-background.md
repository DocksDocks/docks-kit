---
description: Do not leave detached processes, watchers, global installs, or scheduled jobs behind
condition:
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<=[\s;&|({`''"!])|(?<=\\[nrt]))(?:nohup|setsid|disown)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<=[\s;&|({`''"!])|(?<=\\[nrt]))tmux(?:(?:\s|\\t)+-[LSf](?:\s|\\t)+[^\s;&|"\\`'''']+){0,2}(?:(?:\s|\\t)+(?:new|new-session|new-window|neww|split-window|splitw|respawn-pane|respawn-window)(?=[\s;&|)`''"\\]|\\t|\\n)|(?=[;&|)`''"\\]|\\n))'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<=[\s;&|({`''"!])|(?<=\\[nrt]))screen(?:(?:\s|\\t)*(?=[;&|)`''"\\]|\\n)|(?:\s|\\t)+(?!-(?:ls|list)(?=[\s;&|)`''"\\]|\\t|\\n))[^\s;&|)`''"\\]+(?=[\s;&|)`''"\\]|\\t|\\n))'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\s|\\t)--watch(?:All)?(?:=(?!(?:false|0)(?=[\s;&|)`''"\\]|\\t|\\n))[^\s;&|)`''"\\]*)?(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))(?:npm|bun|pnpm)(?:\s|\\t)+(?:i|install|add)(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))[^\s;&|"\\`'''']*|[^\s;&|"\\`''''-][^\s;&|"\\`'''']*)){0,4}(?:\s|\\t)+(?:-g|--global)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))(?:(?:npm|bun|pnpm)(?:\s|\\t)+(?:-g|--global)(?:\s|\\t)+(?:i|install|add)(?=[\s;&|)`''"\\]|\\t|\\n)|yarn(?:\s|\\t)+global(?:\s|\\t)+add(?=[\s;&|)`''"\\]|\\t|\\n)|pipx(?:\s|\\t)+install(?=[-\s;&|)`''"\\]|\\t|\\n)|(?:cargo|go|gem|uv(?:\s|\\t)+tool)(?:\s|\\t)+install(?=[\s;&|)`''"\\]|\\t|\\n))'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))crontab(?:(?:\s|\\t)*(?=[;&|)`''"\\]|\\n)|(?:\s|\\t)+(?!-l(?=[\s;&|)`''"\\]|\\t|\\n))[^\s;&|)`''"\\]+(?=[\s;&|)`''"\\]|\\t|\\n))'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))systemctl(?:(?:\s|\\t)+-[^\s;&|"\\`'''']+){0,3}(?:\s|\\t)+enable(?=[\s;&|)`''"\\]|\\t|\\n)'
scope: "tool:bash, tool:eval"
repeatMode: always
---
Do not leave a process, an install, or a job behind that outlives the task.

- Run a test suite in single-run mode.
- Start a server, a watcher, a tunnel, or a database only as a named bash service or an async job.
- Do not detach a process with `nohup`, `setsid`, `disown`, `tmux`, or `screen`.
- Do not install a package globally, add a scheduled job, or enable a service unless the user asks for it. `go install`, `gem install`, and `uv tool install` are global installs too.
- Do not remove a Docker resource that you did not create, and do not run `docker system prune`.
