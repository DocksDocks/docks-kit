import { spawn } from 'node:child_process';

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
  let timeoutTimer;
  let graceTimer;

  const clearTimers = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };

  const terminate = () => {
    if (terminating) return;
    terminating = true;
    signalProcessGroup(child, 'SIGTERM');
    const graceMs = options.terminationGraceMs ?? 2000;
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      signalProcessGroup(child, 'SIGKILL');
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
    const cleanup = () => {
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (error) => {
      cleanup();
      reject(error);
    });

    child.on('close', (code, exitSignal) => {
      cleanup();
      resolve({
        exitCode: code ?? (timedOut || aborted ? 124 : 1),
        signal: exitSignal ?? null,
        stdout: readStdout(),
        stderr: readStderr(),
        timedOut,
        aborted,
        durationMs: Date.now() - started,
      });
    });
  });
}
