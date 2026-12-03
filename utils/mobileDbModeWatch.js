import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { normalizeMobileDbMode, readMobileDbMode } from './mobileDbEnv.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MOBILE_DB_MODE_PATH = path.resolve(
  __dirname,
  '..',
  'config',
  'mobileDbMode.json'
);

/**
 * Watch CRM mode file. When mode differs from `bootMode`, call onChange(nextMode).
 * Used by the mobile API process to exit/restart so it reconnects to the right DB.
 */
export function watchMobileDbMode(bootMode, onChange) {
  const initial = normalizeMobileDbMode(bootMode);
  let last = initial;
  let timer = null;

  const check = () => {
    try {
      const next = readMobileDbMode();
      if (next !== last) {
        last = next;
        onChange(next);
      }
    } catch {
      /* ignore */
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(check, 250);
  };

  try {
    fs.mkdirSync(path.dirname(MOBILE_DB_MODE_PATH), { recursive: true });
    if (!fs.existsSync(MOBILE_DB_MODE_PATH)) {
      fs.writeFileSync(
        MOBILE_DB_MODE_PATH,
        `${JSON.stringify({ mode: initial }, null, 2)}\n`,
        'utf8'
      );
    }
  } catch {
    /* ignore */
  }

  try {
    fs.watch(path.dirname(MOBILE_DB_MODE_PATH), { persistent: true }, (event, filename) => {
      if (!filename || filename === 'mobileDbMode.json') schedule();
    });
  } catch {
    // Fallback for hosts where fs.watch is unreliable
    setInterval(check, 5000);
  }

  // Also poll so production picks up changes even if watch misses events
  setInterval(check, 4000);
}
