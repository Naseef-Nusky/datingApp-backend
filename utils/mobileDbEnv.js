import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, '..', '.env');
const MODE_PATH = path.resolve(__dirname, '..', 'config', 'mobileDbMode.json');

const MOBILE_KEYS = [
  'MOBILE_PORT',
  'MOBILE_DB_MODE',
  'MOBILE_DB_HOST',
  'MOBILE_DB_PORT',
  'MOBILE_DB_NAME',
  'MOBILE_DB_USER',
  'MOBILE_DB_PASSWORD',
  'MOBILE_DB_SSL',
  'MOBILE_DB_SSL_CA',
];

const PASSWORD_MASK = '********';

/** `common` = RN uses website DB_*; `separate` = RN uses MOBILE_DB_*. */
export function normalizeMobileDbMode(value) {
  const v = String(value || '').trim().toLowerCase();
  return v === 'common' || v === 'shared' || v === 'website' ? 'common' : 'separate';
}

export function readMobileDbMode() {
  try {
    if (fs.existsSync(MODE_PATH)) {
      const j = JSON.parse(fs.readFileSync(MODE_PATH, 'utf8'));
      return normalizeMobileDbMode(j.mode);
    }
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(ENV_PATH)) {
      const map = parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
      if (map.MOBILE_DB_MODE) return normalizeMobileDbMode(map.MOBILE_DB_MODE);
    }
  } catch {
    /* ignore */
  }
  return normalizeMobileDbMode(process.env.MOBILE_DB_MODE || 'separate');
}

export function writeMobileDbMode(mode) {
  const next = normalizeMobileDbMode(mode);
  fs.mkdirSync(path.dirname(MODE_PATH), { recursive: true });
  fs.writeFileSync(
    MODE_PATH,
    `${JSON.stringify({ mode: next, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8'
  );
  process.env.MOBILE_DB_MODE = next;
  return next;
}

function parseEnvFile(contents) {
  const map = {};
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    map[key] = value;
  }
  return map;
}

/** Read MOBILE_* (+ website DB host for comparison) from .env / process.env */
export function getMobileDbSettings() {
  let fileMap = {};
  try {
    if (fs.existsSync(ENV_PATH)) {
      fileMap = parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
    }
  } catch {
    /* ignore */
  }

  const pick = (key) => {
    const fromFile = fileMap[key];
    if (fromFile !== undefined && fromFile !== '') return fromFile;
    return process.env[key] || '';
  };

  const password = pick('MOBILE_DB_PASSWORD');
  const mode = readMobileDbMode();
  const websiteHost = pick('DB_HOST') || process.env.DB_HOST || '';
  return {
    mode,
    /** Active DB for `npm run dev:mobile` after restart */
    activeDatabase: mode === 'common' ? 'common' : 'mobile',
    mobilePort: pick('MOBILE_PORT') || '5002',
    host: pick('MOBILE_DB_HOST'),
    port: pick('MOBILE_DB_PORT') || '25060',
    name: pick('MOBILE_DB_NAME') || 'defaultdb',
    user: pick('MOBILE_DB_USER'),
    passwordSet: Boolean(password),
    password: password ? PASSWORD_MASK : '',
    ssl: pick('MOBILE_DB_SSL') || 'true',
    sslCa: pick('MOBILE_DB_SSL_CA') || './ca-certificate.crt',
    websiteHost,
    separateFromWebsite:
      (pick('MOBILE_DB_HOST') || '') !== websiteHost,
  };
}

/**
 * Persist MOBILE_DB_MODE (always) and optional MOBILE_* credentials in .env.
 * Mode is written to config/mobileDbMode.json so the mobile process can auto-restart.
 * Credential updates require a writable .env; mode-only updates work without it (production).
 */
export function updateMobileDbSettings(partial = {}) {
  const current = getMobileDbSettings();
  const mode = normalizeMobileDbMode(partial.mode ?? current.mode ?? 'separate');
  writeMobileDbMode(mode);

  const credentialKeys = [
    'mobilePort',
    'host',
    'port',
    'name',
    'user',
    'password',
    'ssl',
    'sslCa',
  ];
  const wantsCreds = credentialKeys.some(
    (k) => partial[k] !== undefined && partial[k] !== null && String(partial[k]).trim() !== ''
  );

  if (!fs.existsSync(ENV_PATH)) {
    process.env.MOBILE_DB_MODE = mode;
    if (wantsCreds) {
      throw new Error('.env file not found — cannot update MOBILE_DB_* credentials');
    }
    return getMobileDbSettings();
  }

  const next = {
    MOBILE_PORT: String(partial.mobilePort ?? current.mobilePort ?? '5002').trim(),
    MOBILE_DB_MODE: mode,
    MOBILE_DB_HOST: String(partial.host ?? current.host ?? '').trim(),
    MOBILE_DB_PORT: String(partial.port ?? current.port ?? '25060').trim(),
    MOBILE_DB_NAME: String(partial.name ?? current.name ?? 'defaultdb').trim(),
    MOBILE_DB_USER: String(partial.user ?? current.user ?? '').trim(),
    MOBILE_DB_SSL: String(partial.ssl ?? current.ssl ?? 'true').trim(),
    MOBILE_DB_SSL_CA: String(partial.sslCa ?? current.sslCa ?? './ca-certificate.crt').trim(),
  };

  const incomingPassword = partial.password;
  if (
    incomingPassword != null &&
    String(incomingPassword).trim() !== '' &&
    String(incomingPassword).trim() !== PASSWORD_MASK
  ) {
    next.MOBILE_DB_PASSWORD = String(incomingPassword);
  } else {
    // Keep existing password from file/env
    const fileMap = parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
    next.MOBILE_DB_PASSWORD =
      fileMap.MOBILE_DB_PASSWORD || process.env.MOBILE_DB_PASSWORD || '';
  }

  let contents = fs.readFileSync(ENV_PATH, 'utf8');
  const lines = contents.split(/\r?\n/);
  const seen = new Set();

  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) return line;
    const key = trimmed.slice(0, trimmed.indexOf('=')).trim();
    if (!MOBILE_KEYS.includes(key)) return line;
    seen.add(key);
    return `${key}=${next[key] ?? ''}`;
  });

  for (const key of MOBILE_KEYS) {
    if (!seen.has(key)) {
      updated.push(`${key}=${next[key] ?? ''}`);
    }
  }

  try {
    fs.writeFileSync(ENV_PATH, updated.join('\n').replace(/\n+$/, '\n'), 'utf8');
  } catch (err) {
    // Production may mount env as read-only; mode file is enough for the switch.
    if (wantsCreds) throw err;
    console.warn(
      `[mobile-db] Could not write .env (${err.message}). Mode saved to mobileDbMode.json only.`
    );
  }

  // Refresh process.env for this website process (mobile process auto-restarts)
  for (const key of MOBILE_KEYS) {
    process.env[key] = next[key] ?? '';
  }

  return getMobileDbSettings();
}

/** Try connecting with given or current MOBILE_DB_* credentials */
export async function testMobileDbConnection(overrides = {}) {
  const current = getMobileDbSettings();
  const fileMap = fs.existsSync(ENV_PATH)
    ? parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'))
    : {};

  let password = overrides.password;
  if (!password || password === PASSWORD_MASK) {
    password = fileMap.MOBILE_DB_PASSWORD || process.env.MOBILE_DB_PASSWORD || '';
  }

  const host = String(overrides.host ?? current.host).trim();
  const port = parseInt(String(overrides.port ?? current.port), 10) || 25060;
  const database = String(overrides.name ?? current.name).trim();
  const user = String(overrides.user ?? current.user).trim();
  const sslFlag = String(overrides.ssl ?? current.ssl ?? 'true');

  if (!host || !user || !database) {
    throw new Error('host, user, and name are required');
  }

  const client = new pg.Client({
    host,
    port,
    database,
    user,
    password,
    ssl:
      sslFlag === 'true' || sslFlag === '1'
        ? { rejectUnauthorized: false }
        : undefined,
    connectionTimeoutMillis: 12000,
  });

  try {
    await client.connect();
    const r = await client.query('select current_database() as db, now() as ts');
    return {
      ok: true,
      host,
      database: r.rows[0]?.db,
      serverTime: r.rows[0]?.ts,
    };
  } finally {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
  }
}
