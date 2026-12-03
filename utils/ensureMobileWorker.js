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

/**
 * Website process: if MOBILE_DB_* is configured but no mobile worker is listening,
 * spawn one automatically (same .env). Covers single-process PM2 deploys.
 *
 * Skip when:
 * - already the mobile worker
 * - AUTO_SPAWN_MOBILE=0
 * - no MOBILE_DB_HOST
 * - something already bound to MOBILE_PORT (devBoth / ecosystem / startBoth)
 */
export async function ensureMobileWorker() {
  if (process.env.MOBILE_DB_ENV === '1') return null;
  if (process.env.AUTO_SPAWN_MOBILE === '0' || process.env.AUTO_SPAWN_MOBILE === 'false') {
    return null;
  }
  if (!process.env.MOBILE_DB_HOST) {
    console.warn('[mobile-worker] MOBILE_DB_HOST not set — CRM mobile DB unavailable');
    return null;
  }

  const port = parseInt(process.env.MOBILE_PORT || '5002', 10);

  if (await isPortOpen(port)) {
    console.log(`[mobile-worker] already listening on 127.0.0.1:${port}`);
    return null;
  }

  console.log(
    `[mobile-worker] starting MOBILE_DB_* worker on port ${port} (same .env, MOBILE_DB_ENV=1)…`
  );

  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MOBILE_DB_ENV: '1',
      MOBILE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tag = (buf, stream) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      if (line) stream.write(`[MOBILE] ${line}\n`);
    }
  };
  child.stdout.on('data', (d) => tag(d, process.stdout));
  child.stderr.on('data', (d) => tag(d, process.stderr));
  child.on('exit', (code, signal) => {
    console.error(
      `[mobile-worker] exited code=${code} signal=${signal || ''} — CRM mobile DB will return 502 until restarted`
    );
  });

  // Wait briefly for listen
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortOpen(port)) {
      console.log(`[mobile-worker] ready on 127.0.0.1:${port}`);
      return child;
    }
  }

  console.error(
    `[mobile-worker] still not listening on ${port} after ~10s — check MOBILE_DB_* credentials / SSL CA`
  );
  return child;
}
