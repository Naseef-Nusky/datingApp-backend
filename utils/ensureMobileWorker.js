import net from 'net';
import { spawn } from 'child_process';

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

let childProc = null;
let starting = null;

/**
 * Website process: ensure a MOBILE_DB_* worker is listening on MOBILE_PORT.
 * Safe to call multiple times (e.g. from proxy 502 recovery).
 */
export async function ensureMobileWorker({ force = false } = {}) {
  if (process.env.MOBILE_DB_ENV === '1') return null;
  if (
    !force &&
    (process.env.AUTO_SPAWN_MOBILE === '0' || process.env.AUTO_SPAWN_MOBILE === 'false')
  ) {
    return null;
  }
  if (!process.env.MOBILE_DB_HOST) {
    console.warn('[mobile-worker] MOBILE_DB_HOST not set — CRM mobile DB unavailable');
    return null;
  }

  const port = parseInt(process.env.MOBILE_PORT || '5002', 10);

  if (await isPortOpen(port)) {
    console.log(`[mobile-worker] already listening on 127.0.0.1:${port}`);
    return childProc;
  }

  if (starting) return starting;

  starting = (async () => {
    console.log(
      `[mobile-worker] starting MOBILE_DB_* worker on port ${port} (same .env, MOBILE_DB_ENV=1)…`
    );

    if (childProc && !childProc.killed) {
      try {
        childProc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }

    const child = spawn(process.execPath, ['server.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MOBILE_DB_ENV: '1',
        MOBILE_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childProc = child;

    const tag = (buf, stream) => {
      for (const line of buf.toString().split(/\r?\n/)) {
        if (line) stream.write(`[MOBILE] ${line}\n`);
      }
    };
    child.stdout.on('data', (d) => tag(d, process.stdout));
    child.stderr.on('data', (d) => tag(d, process.stderr));
    child.on('exit', (code, signal) => {
      console.error(
        `[mobile-worker] exited code=${code} signal=${signal || ''} — will retry on next CRM mobile request`
      );
      childProc = null;
    });

    for (let i = 0; i < 140; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await isPortOpen(port)) {
        console.log(`[mobile-worker] ready on 127.0.0.1:${port}`);
        return child;
      }
      if (child.exitCode != null) {
        console.error(
          `[mobile-worker] failed to start (exit ${child.exitCode}). Check MOBILE_DB_* and ca-certificate.crt`
        );
        return null;
      }
    }

    console.error(
      `[mobile-worker] still not listening on ${port} after ~35s — check MOBILE_DB_* / SSL CA / DigitalOcean Trusted Sources`
    );
    return child;
  })();

  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export async function isMobileWorkerUp() {
  const port = parseInt(process.env.MOBILE_PORT || '5002', 10);
  return isPortOpen(port);
}
