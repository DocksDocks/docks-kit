import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { serviceToolCommand } from './tool-name-guard-core.ts';

export default function toolNameGuard(pi: ExtensionAPI): void {
  pi.on('tool_call', async (event) => {
    if (event.toolName !== 'bash') return undefined;
    try {
      const command = event.input?.command;
      if (typeof command !== 'string') return undefined;
      const reason = serviceToolCommand(command, event.input?.name, () => pi.getActiveTools());
      return reason === null ? undefined : { block: true, reason };
    } catch {
      return undefined;
    }
  });
}
