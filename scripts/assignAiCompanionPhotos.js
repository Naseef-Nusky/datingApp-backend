/**
 * Assign 3 modern, dating-app-style realistic photos to each AI companion.
 * Downloads curated Unsplash portraits, uploads to DigitalOcean Spaces.
 *
 * Usage: node scripts/assignAiCompanionPhotos.js
 *        node scripts/assignAiCompanionPhotos.js --force
 */
import dotenv from 'dotenv';
dotenv.config();

import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile } from '../models/index.js';
import { uploadToSpaces } from '../utils/spacesUpload.js';

const FORCE = process.argv.includes('--force');
const PHOTOS_PER_PROFILE = 3;

/** Verified Unsplash portrait IDs (modern dating / lifestyle look) */
const WOMEN = [
  '1494790108377-be9c29b29330',
  '1529626455594-4ff0802cfb7e',
  '1534528741775-53994a69daeb',
  '1517841905240-472988babdf9',
  '1524504388940-b1c1722653e1',
  '1488426862026-3ee34a7d66df',
  '1531746020798-e6953c6e8e04',
  '1544005313-94ddf0286df2',
  '1438761681033-6461ffad8d80',
  '1508214751196-bcfd4ca60f91',
  '1487412720507-e7ab37603c6f',
  '1554151228-14d9def656e4',
  '1531123897727-8f129e1688ce',
  '1502823403499-6ccfcf4fb453',
  '1548142813-c348350df52b',
  '1573496359142-b8d87734a5a2',
  '1580489944761-15a19d654956',
  '1594744803329-e58b31de8bf5',
  '1551836022-d5d88e9218df',
  '1592621385612-4d7129426394',
  '1500917293891-ef795e70e1f6',
  '1516726817505-f5ed825624d8',
  '1464863979621-258859e62245',
  '1509967419530-da38b4704bc6',
  '1515886657613-9f3515b0c78f',
  '1573497019940-1c28c88b4f3e',
  '1544717297-fa95b6ee9643',
  '1514315384763-ba401779410f',
  '1524250502761-1ac6f2e30d43',
];

const MEN = [
  '1500648767791-00dcc994a43e',
  '1507003211169-0a1dd7228f2d',
  '1492562080023-ab3db95bfbce',
  '1506794778202-cad84cf45f1d',
  '1539571696357-5a69c17a67c6',
  '1463453091185-61582044d556',
  '1499996860823-5214fcc65f8f',
  '1519085360753-af0119f7cbe7',
  '1472099645785-5658abf4ff4e',
  '1530268729831-4b0b9e170218',
  '1504257432389-52343af06ae3',
  '1552374196-c4e7ffc6e126',
  '1560250097-0b93528c311a',
  '1566492031773-4f4e44671857',
  '1570295999919-56ceb5ecca61',
  '1583195764036-6dc248ac07d9',
  '1513956589380-bad6acb9b9d4',
  '1557862921-37829c790f19',
  '1568602471122-7832951cc4c5',
  '1519345182560-3f2917c472ef',
];

function poolFor(gender) {
  return gender === 'male' ? MEN : WOMEN;
}

function unsplashUrl(photoId) {
  return `https://images.unsplash.com/photo-${photoId}?auto=format&fit=crop&crop=faces&w=900&h=1200&q=80`;
}

async function downloadImage(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'VantageDatingAiPhotoAssign/1.0' },
  });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('image')) throw new Error(`not an image (${ctype})`);
  return Buffer.from(await res.arrayBuffer());
}

async function uploadPortrait(buffer, firstName, index) {
  const url = await uploadToSpaces(
    buffer,
    'image/jpeg',
    'profiles/photos/ai-companions',
    `${firstName || 'ai'}-${index + 1}.jpg`,
  );
  return {
    url,
    isPublic: true,
    uploadedAt: new Date().toISOString(),
  };
}

function pickIds(pool, count, startAt) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(pool[(startAt + i * 3) % pool.length]);
  }
  // Ensure uniqueness within profile
  const unique = [...new Set(out)];
  let j = startAt + count * 3;
  while (unique.length < count) {
    const id = pool[j % pool.length];
    if (!unique.includes(id)) unique.push(id);
    j += 1;
  }
  return unique.slice(0, count);
}

async function run() {
  await connectDB();

  const ais = await User.findAll({
    where: { isAiCompanion: true },
    include: [{ model: Profile, as: 'profile', required: true }],
    order: [['createdAt', 'ASC']],
  });

  console.log(
    `Found ${ais.length} AI companions — assigning ${PHOTOS_PER_PROFILE} modern dating photos each (force=${FORCE})`,
  );

  let updated = 0;
  let skipped = 0;

  for (let idx = 0; idx < ais.length; idx += 1) {
    const p = ais[idx].profile;
    const existing = Array.isArray(p.photos) ? p.photos : [];
    if (existing.length >= PHOTOS_PER_PROFILE && !FORCE) {
      console.log(`  skip ${p.firstName} (already has ${existing.length} photo(s))`);
      skipped += 1;
      continue;
    }

    try {
      process.stdout.write(`  ${p.firstName} (${p.gender}, ${p.age})… `);
      const pool = poolFor(p.gender);
      const ids = pickIds(pool, PHOTOS_PER_PROFILE, idx * PHOTOS_PER_PROFILE);
      const photos = [];
      for (let i = 0; i < ids.length; i += 1) {
        const buffer = await downloadImage(unsplashUrl(ids[i]));
        photos.push(await uploadPortrait(buffer, p.firstName, i));
        await new Promise((r) => setTimeout(r, 150));
      }
      p.photos = photos;
      p.changed('photos', true);
      await p.save();
      console.log(`ok (${photos.length})`);
      updated += 1;
    } catch (err) {
      console.log(`FAIL: ${err.message}`);
    }
  }

  console.log(`\nDone. Updated ${updated}, skipped ${skipped}.`);
  await sequelize.close();
  process.exit(0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
