#!/usr/bin/env node
/**
 * Production: website (DB_* / PORT) + mobile (MOBILE_DB_* or common via MOBILE_DB_MODE / MOBILE_PORT).
 * Usage: npm start
 */
import { spawn } from 'child_process';

const children = [];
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
    // One worker died unexpectedly — stop the other so the process manager restarts both.
    shuttingDown = true;
    for (const c of children) {
      if (c !== child && !c.killed) {
        try {
          c.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      }
    }
    process.exit(typeof code === 'number' && code !== 0 ? code : 1);
  });

  children.push(child);
  return child;
}

console.log('Starting WEBSITE + MOBILE API processes…');
start('WEBSITE');
start('MOBILE', { MOBILE_DB_ENV: '1' });

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nShutting down (${sig})…`);
  for (const c of children) {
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
