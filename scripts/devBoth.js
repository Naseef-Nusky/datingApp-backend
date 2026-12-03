#!/usr/bin/env node
/**
 * One command: website (DB_*) + mobile (MOBILE_DB_*).
 * Usage: npm run dev
 */
import { spawn } from 'child_process';

const children = { website: null, mobile: null };
let shuttingDown = false;

function start(name, extraEnv = {}) {
  const child = spawn('npx', ['nodemon', 'server.js'], {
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
      console.log('[MOBILE] Restarting mobile API…');
      setTimeout(() => {
        if (!shuttingDown) start('MOBILE', { MOBILE_DB_ENV: '1' });
      }, 800);
      return;
    }

    shuttingDown = true;
    if (children.mobile && !children.mobile.killed) {
      try {
        children.mobile.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    process.exit(typeof code === 'number' ? code : 1);
  });

  if (name === 'WEBSITE') children.website = child;
  else children.mobile = child;
  return child;
}

console.log('Starting WEBSITE + MOBILE with one command…');
// Parent already starts mobile — disable website auto-spawn
start('WEBSITE', { AUTO_SPAWN_MOBILE: '0' });
start('MOBILE', { MOBILE_DB_ENV: '1' });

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
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
