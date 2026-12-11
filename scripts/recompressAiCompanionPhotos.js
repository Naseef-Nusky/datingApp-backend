/**
 * Recompress local profiles/{male1,male2,female1,female2} sets and replace
 * active AI companion gallery URLs (helps 2nd/3rd photo load faster).
 *
 * Usage: node scripts/recompressAiCompanionPhotos.js
 */
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile } from '../models/index.js';
import { uploadToSpaces } from '../utils/spacesUpload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILES_ROOT = path.join(__dirname, '..', 'profiles');

const MEN = [
  { firstName: 'Wil', age: 34 },
  { firstName: 'Nick', age: 29 },
  { firstName: 'Lorenzo', age: 32 },
  { firstName: 'Richard', age: 40 },
  { firstName: 'Steven', age: 36 },
  { firstName: 'Paul', age: 42 },
  { firstName: 'Matthew', age: 26 },
  { firstName: 'Kevin', age: 46 },
  { firstName: 'Tao', age: 26 },
  { firstName: 'Roy', age: 27 },
  { firstName: 'Michael', age: 26 },
  { firstName: 'Richard', age: 29 },
  { firstName: 'Christopher', age: 27 },
];

const WOMEN = [
  { firstName: 'May', age: 26 },
  { firstName: 'Erica', age: 28 },
  { firstName: 'Fiona', age: 24 },
  { firstName: 'Millie', age: 23 },
  { firstName: 'Kelly', age: 27 },
  { firstName: 'Charlotte', age: 25 },
  { firstName: 'Amelia', age: 28 },
  { firstName: 'Sophie', age: 26 },
  { firstName: 'Mia', age: 29 },
  { firstName: 'Jessica', age: 24 },
  { firstName: 'Chloe', age: 21 },
  { firstName: 'Sadie', age: 36 },
  { firstName: 'Emma', age: 35 },
  { firstName: 'Bianca', age: 47 },
  { firstName: 'Lisa', age: 26 },
  { firstName: 'Kelly', age: 33 },
  { firstName: 'Scarlett', age: 28 },
];

function listRoots(folderName) {
  const dir = path.join(PROFILES_ROOT, folderName);
  const files = fs.readdirSync(dir).filter((f) => /\.jpe?g$/i.test(f));
  const roots = new Set();
  for (const f of files) {
    const base = f.replace(/\.(jpe?g)$/i, '');
    if (!/^\d+$/.test(base)) continue;
    for (let len = 1; len <= base.length; len += 1) {
      if (base.length % len !== 0) continue;
      const candidate = base.slice(0, len);
      const reps = base.length / len;
      if (reps >= 1 && reps <= 3 && candidate.repeat(reps) === base) {
        roots.add(candidate);
        break;
      }
    }
  }
  return [...roots].sort((a, b) => Number(a) - Number(b));
}

function filesForRoot(folder, root) {
  const dir = path.join(PROFILES_ROOT, folder);
  const s = String(root);
  return [`${s}.jpeg`, `${s}${s}.jpeg`, `${s}${s}${s}.jpeg`]
    .map((n) => path.join(dir, n))
    .filter((p) => fs.existsSync(p));
}

function compressWithSips(srcPath, destPath) {
  // Max edge 900px, JPEG quality ~70
  const r1 = spawnSync('sips', ['-Z', '900', srcPath, '--out', destPath], { encoding: 'utf8' });
  if (r1.status !== 0) throw new Error(r1.stderr || 'sips resize failed');
  spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', destPath], {
    encoding: 'utf8',
  });
}

function buildSlots() {
  const maleSlots = [
    ...listRoots('male1').map((root) => ({ folder: 'male1', root })),
    ...listRoots('male2').map((root) => ({ folder: 'male2', root })),
  ];
  const femaleSlots = [
    ...listRoots('female1').map((root) => ({ folder: 'female1', root })),
    ...listRoots('female2').map((root) => ({ folder: 'female2', root })),
  ];
  const roster = [];
  MEN.forEach((p, i) => roster.push({ ...p, gender: 'male', ...maleSlots[i] }));
  WOMEN.forEach((p, i) => roster.push({ ...p, gender: 'female', ...femaleSlots[i] }));
  return roster;
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-photos-'));
  const roster = buildSlots();
  await connectDB();

  const ais = await User.findAll({
    where: { isAiCompanion: true, isActive: true },
    include: [{ model: Profile, as: 'profile', required: true }],
  });

  const byKey = new Map();
  for (const u of ais) {
    const key = `${u.profile.firstName}|${u.profile.age}|${u.profile.gender}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(u);
  }

  let updated = 0;
  for (const entry of roster) {
    const key = `${entry.firstName}|${entry.age}|${entry.gender}`;
    const users = byKey.get(key) || [];
    if (!users.length) {
      console.log('skip missing', key);
      continue;
    }
    const sources = filesForRoot(entry.folder, entry.root);
    if (!sources.length) {
      console.log('skip no files', key);
      continue;
    }

    process.stdout.write(`${key} (${sources.length} photos)… `);
    const photos = [];
    for (let i = 0; i < sources.length; i += 1) {
      const dest = path.join(tmpDir, `${entry.firstName}-${entry.age}-${i}.jpg`);
      compressWithSips(sources[i], dest);
      const buf = fs.readFileSync(dest);
      const url = await uploadToSpaces(
        buf,
        'image/jpeg',
        'profiles/photos/ai-companions',
        `${entry.firstName}-${i + 1}.jpg`
      );
      photos.push({ url, isPublic: true, uploadedAt: new Date().toISOString() });
    }

    for (const u of users) {
      u.profile.photos = photos;
      u.profile.changed('photos', true);
      await u.profile.save();
    }
    console.log('ok', photos.map((_, i) => i + 1).join(','));
    updated += users.length;
  }

  console.log(`Updated ${updated} profiles`);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  await sequelize.close();
  process.exit(0);
}

run().catch(async (e) => {
  console.error(e);
  try {
    await sequelize.close();
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
