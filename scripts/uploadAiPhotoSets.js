/**
 * Upload local same-person photo sets (Name-1.jpg, Name-2.jpg, Name-3.jpg)
 * from scripts/ai-photo-sets/ to Spaces and attach to AI companion profiles.
 *
 * Usage: node scripts/uploadAiPhotoSets.js
 */
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile } from '../models/index.js';
import { uploadToSpaces } from '../utils/spacesUpload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETS_DIR = path.join(__dirname, 'ai-photo-sets');

async function run() {
  await connectDB();
  const ais = await User.findAll({
    where: { isAiCompanion: true },
    include: [{ model: Profile, as: 'profile', required: true }],
  });
  const byName = new Map(ais.map((u) => [u.profile.firstName.toLowerCase(), u]));

  const files = fs.readdirSync(SETS_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  const groups = {};
  for (const f of files) {
    const m = f.match(/^([A-Za-z]+)-([123])\./i);
    if (!m) continue;
    const name = m[1];
    const idx = Number(m[2]);
    groups[name] = groups[name] || {};
    groups[name][idx] = path.join(SETS_DIR, f);
  }

  let updated = 0;
  for (const [name, slots] of Object.entries(groups)) {
    const u = byName.get(name.toLowerCase());
    if (!u) {
      console.log(`skip ${name}: no AI profile`);
      continue;
    }
    if (![1, 2, 3].every((i) => slots[i])) {
      console.log(`skip ${name}: need files ${name}-1, ${name}-2, ${name}-3`);
      continue;
    }
    process.stdout.write(`${name}… `);
    const photos = [];
    for (let i = 1; i <= 3; i += 1) {
      const buf = fs.readFileSync(slots[i]);
      const ext = path.extname(slots[i]).slice(1) || 'jpg';
      const url = await uploadToSpaces(
        buf,
        ext === 'png' ? 'image/png' : 'image/jpeg',
        'profiles/photos/ai-companions',
        `${name}-${i}.${ext}`,
      );
      photos.push({ url, isPublic: true, uploadedAt: new Date().toISOString() });
    }
    u.profile.photos = photos;
    u.profile.changed('photos', true);
    await u.profile.save();
    console.log('ok');
    updated += 1;
  }

  console.log(`Updated ${updated} companions`);
  await sequelize.close();
  process.exit(0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
