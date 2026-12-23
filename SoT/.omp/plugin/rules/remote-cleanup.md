---
description: Clean up a remote resource only when its target is not production
condition:
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<![\w./-])|(?<=\\[nrt]))(?:wrangler|vercel|netlify|flyctl|fly|supabase|kubectl|oc|helm|terraform|pulumi|gcloud|gsutil|aws|az|doctl|heroku|railway|neonctl|neon|pscale|turso|firebase|s3cmd|hcloud|linode-cli|scw|oci|ibmcloud|nomad|eksctl|render|mc|rclone)(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,4}(?:\s|\\t)+(?:(?:[\w-]+[-:])?(?:delete|destroy|remove|rm|rb|rmdir|del|purge|drop|wipe|prune|undeploy|uninstall|deprovision|teardown|terminate|cleanup|deletefile)(?:-[\w-]+)?|--prune)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '(?i)"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<![\w./-])|(?<=\\[nrt]))(?:(?:psql|mysql)(?:(?:\s|\\t)+[^\s;&|"`'''']+){0,6}(?:\s|\\t)+(?:\\*[''"])?(?:\bdrop(?:\s|\\t)+(?:table|database|schema)\b|\btruncate(?:\s|\\t)+table\b)|mongosh(?:(?:\s|\\t)+[^\s;&|"`'''']+){0,6}(?:\s|\\t)+(?:\\*[''"])?[\w.]*\.drop(?:database)?(?:\s|\\t)*\(|dropdb(?=[\s;&|)`''"\\]|\\t|\\n)|redis-cli(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,5}(?:\s|\\t)+flush(?:all|db)(?=[\s;&|)`''"\\]|\\t|\\n))'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:(?<![\w./-])|(?<=\\[nrt]))gh(?:\s|\\t)+(?:(?:repo|release|secret|variable|codespace|gist|issue|label|project|ssh-key)(?:(?:\s|\\t)+[\w-]+)?(?:\s|\\t)+(?:[\w]+-)?delete|api(?:(?:\s|\\t)+(?:-(?!-(?:[\s;&|"\\]|\\t))[^\s;&|"\\`'''']*|[^\s;&|"\\`''''-][^\s;&|"\\`'''']*)){0,5}(?:\s|\\t)+(?:-X(?:\s|\\t)*|--method(?:[\s=]|\\t)(?:\s|\\t)*)(?:\\*[''"])?(?:DELETE|delete))(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))(?:(?:docker|podman)(?:\s|\\t)+(?:--remote|-r|(?:-[Hc]|--(?:host|context|connection|url))(?:[=\s]|\\t)[^\s;&|"\\`'''']+)(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,4}|(?:DOCKER_(?:HOST|CONTEXT)|CONTAINER_(?:HOST|CONNECTION))=[^\s;&|"\\`'''']+(?:\s|\\t)+(?:docker|podman)(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){0,3})(?:\s|\\t)+(?:rm|rmi|stop|kill|prune|down)(?=[\s;&|)`''"\\]|\\t|\\n)'
  - '"(?:command|code)"\s*:\s*"[^"\\]*?(?:\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?\\.[^"\\]*?)*?(?:\\.[^"\\]*?){0,7}?(?:\b|(?<=\\[nrt]))ssh(?:(?:\s|\\t)+[^\s;&|"\\`'''']+){1,4}(?:\s|\\t)+(?:\\*[''"])?(?:sudo(?:\s|\\t)+)?(?:(?:[\w.~/-]*/)?rm|shred|unlink|truncate|kill|pkill|killall|(?:docker|podman)(?:(?:-|\s|\\t)compose)?(?:\s|\\t)+(?:rm|rmi|stop|kill|down|prune)|systemctl(?:\s|\\t)+(?:stop|disable|mask))(?=[\s;&|)`''"\\]|\\t|\\n)'
scope: "tool:bash, tool:eval"
repeatMode: always
---
Resources on this workstation are always development. A remote resource is one that you reach through SSH, `rsync` to a `host:` target, `rclone`, `gh`, a remote `docker` or `podman`, a database client, or a provider CLI.

- Clean up a remote resource only when its target is named local, development, dev, test, homolog, homologation, staging, or preview.
- Every other target is production. For example, `wrangler delete` without `--env` acts on the top-level Worker.
- A cleanup deletes, removes, drops, stops, disables, kills, or prunes. Examples: `gh repo delete`, `gh api -X DELETE`, `rclone purge`, `aws s3 rb`, `DROP TABLE` in `psql`, and `ssh <host> 'systemctl stop <unit>'`.
- A production cleanup must be rare.
- Never stop, remove, undeploy, or delete a production resource without an `ask` immediately before it.
- A `yolo` invocation does not answer that `ask`.
- In a subagent, do not clean up a production resource. Name it in your report.
