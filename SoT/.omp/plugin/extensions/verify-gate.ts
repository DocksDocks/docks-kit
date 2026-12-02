// omp extension: the verify-gate. Before each call of the bash tool, it checks that each
// `git commit` in the command carries a `Verified:` trailer. In each mode, it also refuses a bash
// call with a non-blank `name` when a command word matches the tool-command rule of the core. The
// rules live in `verify-gate-core.ts`; this file only turns the omp event into a call of the core
// and the answer of the core into an omp result. The gate sees only commits that run through the
// bash tool (also through `xd://bash` and `eval` `tool.bash`). The bash tool of omp 19.3 and later
// has no folder input, so each command starts in the session folder; the core follows a leading
// `cd`.
//
// omp blocks a tool call when its handler throws or runs longer than 30 s. But an internal error
// of the gate must not stop the work of the agent, so the handler catches each error and allows
// the command. The core throws when a check runs longer than its 20 s deadline, so a slow check
// also allows the command. The handler prints nothing, because output of the omp process goes to
// the user's terminal.
//
// At run time the module imports only its core. The host types come only through `import type`
// from the omp SDK, which Bun erases, so omp loads the module without a package install.
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { checkCommand, serviceToolCommand } from './verify-gate-core.ts';

export default function verifyGate(pi: ExtensionAPI): void {
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'bash') return undefined;
    try {
      const command = event.input?.command;
      if (typeof command !== 'string') return undefined;
      const sessionId = ctx.sessionManager?.getSessionId() || 'unknown';
      const reason =
        serviceToolCommand(command, event.input?.name, () => pi.getActiveTools()) ??
        (await checkCommand({ command, cwd: ctx.cwd, sessionId, env: process.env }));
      return reason === null ? undefined : { block: true, reason };
    } catch {
      return undefined;
    }
  });
}
