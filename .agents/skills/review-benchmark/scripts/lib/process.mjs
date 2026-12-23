import { spawn } from 'node:child_process';

function isProcessGroupAlive(pid) {
  if (process.platform === 'win32' || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function signalProcessGroup(child, signal) {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    return;
  }
}

function attachLineCollector(stream, onLine) {
  let full = '';
  let remainder = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    full += chunk;
    if (!onLine) return;
    remainder += chunk;
    for (let index = remainder.indexOf('\n'); index >= 0; index = remainder.indexOf('\n')) {
      onLine(remainder.slice(0, index));
      remainder = remainder.slice(index + 1);
    }
  });
  stream.on('end', () => {
    if (onLine && remainder.length > 0) {
      onLine(remainder);
      remainder = '';
    }
  });
  return () => full;
}

export function spawnProcessGroup(command, args = [], options = {}) {
  if (options.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? new Error('Aborted'));
  }
  const started = Date.now();
  const detached = process.platform !== 'win32';
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached,
  });

  if (options.stdin !== undefined && child.stdin) {
    child.stdin.end(options.stdin);
  }

  const readStdout = attachLineCollector(child.stdout, options.onStdoutLine);
  const readStderr = attachLineCollector(child.stderr, options.onStderrLine);

  let timedOut = false;
  let aborted = false;
  let terminating = false;
  let killSent = false;
  let timeoutTimer;
  let graceTimer;
  let pollTimer;
  let finishClose;

  const clearTimers = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const terminate = () => {
    if (terminating) return;
    terminating = true;
    signalProcessGroup(child, 'SIGTERM');
    const graceMs = options.terminationGraceMs ?? 2000;
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      killSent = true;
      if (isProcessGroupAlive(child.pid) || process.platform === 'win32') {
        signalProcessGroup(child, 'SIGKILL');
      }
      if (finishClose) finishClose();
    }, graceMs);
    if (typeof graceTimer.unref === 'function') graceTimer.unref();
  };

  const onAbort = () => {
    aborted = true;
    terminate();
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }

  if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const detachAbort = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    const clearTimeoutOnly = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      detachAbort();
      reject(error);
    });

    child.on('close', (code, exitSignal) => {
      clearTimeoutOnly();
      detachAbort();
      const finalize = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({
          exitCode: code ?? (timedOut || aborted ? 124 : 1),
          signal: exitSignal ?? null,
          stdout: readStdout(),
          stderr: readStderr(),
          timedOut,
          aborted,
          durationMs: Date.now() - started,
        });
      };

      if (!terminating || process.platform === 'win32' || killSent || !isProcessGroupAlive(child.pid)) {
        finalize();
        return;
      }

      finishClose = finalize;
      pollTimer = setInterval(() => {
        if (!isProcessGroupAlive(child.pid)) {
          finalize();
        }
      }, 25);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    });
  });
}

export async function runPool(items, concurrency, worker, { signal } = {}) {
  const controller = new AbortController();
  let firstError = null;
  const onExternalAbort = () => {
    if (!firstError) {
      firstError = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'));
    }
    controller.abort(firstError);
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let cursor = 0;
  const results = Array.from({ length: items.length });
  const runnerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: runnerCount }, async () => {
    while (!controller.signal.aborted && cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index, controller.signal);
      } catch (error) {
        if (!firstError) firstError = error;
        controller.abort(error);
        return;
      }
    }
  });

  try {
    await Promise.allSettled(runners);
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
  if (firstError) throw firstError;
  return results;
}
