#!/usr/bin/env node
/**
 * Production: website (DB_* / PORT) + mobile (MOBILE_DB_* or common via MOBILE_DB_MODE / MOBILE_PORT).
 * Usage: npm start
 *
 * When CRM toggles MOBILE_DB_MODE, only the MOBILE worker is restarted.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODE_PATH = path.resolve(__dirname, '..', 'config', 'mobileDbMode.json');

const children = { website: null, mobile: null };
let shuttingDown = false;

function start(name, extraEnv = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, ...extraEnv },
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  const tag = (chunk, stream) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      stream.write(`[${name}] ${line}\n`);
    }
  };

  child.stdout.on('data', (d) => tag(d, process.stdout));
  child.stderr.on('data', (d) => tag(d, process.stderr));
  child.on('exit', (code, signal) => {
    console.log(`[${name}] exited code=${code} signal=${signal || ''}`);
    if (shuttingDown) return;

    if (name === 'MOBILE') {
      // Mode switch or crash — bring mobile back so CRM toggles apply in production.
      console.log('[MOBILE] Restarting mobile API…');
      setTimeout(() => {
        if (!shuttingDown) start('MOBILE', { MOBILE_DB_ENV: '1' });
      }, 800);
      return;
    }

    // Website died — stop everything so the process manager restarts both.
    shuttingDown = true;
    if (children.mobile && !children.mobile.killed) {
      try {
        children.mobile.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    process.exit(typeof code === 'number' && code !== 0 ? code : 1);
  });

  if (name === 'WEBSITE') children.website = child;
  else children.mobile = child;
  return child;
}

let restartTimer = null;

function restartMobile() {
  if (shuttingDown) return;
  // Wait so the CRM HTTP response can finish before we kill the worker.
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    if (shuttingDown) return;
    const mobile = children.mobile;
    if (mobile && !mobile.killed) {
      console.log('[MOBILE] MOBILE_DB_MODE changed — restarting mobile API…');
      try {
        mobile.kill('SIGTERM');
      } catch {
        /* exit handler restarts */
      }
    } else {
      start('MOBILE', { MOBILE_DB_ENV: '1' });
    }
  }, 1500);
}

function watchModeFile() {
  let last = '';
  try {
    if (fs.existsSync(MODE_PATH)) last = fs.readFileSync(MODE_PATH, 'utf8');
  } catch {
    /* ignore */
  }

  const check = () => {
    try {
      if (!fs.existsSync(MODE_PATH)) return;
      const next = fs.readFileSync(MODE_PATH, 'utf8');
      if (next && next !== last) {
        last = next;
        restartMobile();
      }
    } catch {
      /* ignore */
    }
  };

  try {
    fs.mkdirSync(path.dirname(MODE_PATH), { recursive: true });
    fs.watch(path.dirname(MODE_PATH), () => setTimeout(check, 300));
  } catch {
    /* ignore */
  }
  setInterval(check, 4000);
}

console.log('Starting WEBSITE + MOBILE API processes…');
start('WEBSITE');
start('MOBILE', { MOBILE_DB_ENV: '1' });
watchModeFile();

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nShutting down (${sig})…`);
  for (const c of Object.values(children)) {
    if (!c) continue;
    try {
      c.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 800);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
