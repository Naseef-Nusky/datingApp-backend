#!/usr/bin/env node
/**
 * One command: website (DB_* / 5001) + mobile (MOBILE_DB_* or common via MOBILE_DB_MODE / 5002).
 * Usage: npm run dev
 */
import { spawn } from 'child_process';

const children = [];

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
  });

  children.push(child);
  return child;
}

console.log('Starting WEBSITE (5001) + MOBILE (5002) with one command…');
start('WEBSITE');
start('MOBILE', { MOBILE_DB_ENV: '1' });

function shutdown(sig) {
  console.log(`\nShutting down (${sig})…`);
  for (const c of children) {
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
