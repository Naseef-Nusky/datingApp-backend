/**
 * Sync AI companion bots from datingApp-backend/profiles/{male1,male2,female1,female2}.
 * Photo groups: root N → N.jpeg, NN.jpeg, NNN.jpeg (e.g. 1/11/111, 10/1010/101010).
 * Order: male1 → male2 → female1 → female2.
 *
 * Usage: node scripts/syncAiCompanionsFromProfileFolders.js
 * Optional: KEEP_OLD=1 to leave previous AI companions active (default: deactivate old).
 */
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import { Op } from 'sequelize';
import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile, AiCompanionPersona } from '../models/index.js';
import { ensureAiCompanionSchema } from '../utils/ensureAiCompanionSchema.js';
import { buildAiProfileDetails } from '../utils/aiCompanionProfileDefaults.js';
import { uploadToSpaces } from '../utils/spacesUpload.js';
import { markUserVerified } from '../utils/userCompliance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILES_ROOT = path.join(__dirname, '..', 'profiles');

/** Men in male1 (1–10) then male2 (1–3) order — short dating About Me */
const MEN = [
  { firstName: 'Wil', age: 34, city: 'Las Vegas', bio: 'Easygoing Vegas guy. Love nights out, good food, and real chemistry.' },
  { firstName: 'Nick', age: 29, city: 'California', bio: 'California sunsets and honest chats. Looking for fun, no games.' },
  { firstName: 'Lorenzo', age: 32, city: 'Texas', bio: 'Texas charm. Work hard, cook often, want someone warm to share weekends with.' },
  { firstName: 'Richard', age: 40, city: 'Miami', bio: 'Miami evenings, good wine, genuine dates. Looking for mature connection.' },
  { firstName: 'Steven', age: 36, city: 'New York', bio: 'NYC walks, live music, late talks. Hoping to meet someone smart and kind.' },
  { firstName: 'Paul', age: 42, city: 'New York', bio: 'Honest, funny, settled. Looking for a real partnership.' },
  { firstName: 'Matthew', age: 26, city: 'California', bio: 'Hikes, beach days, cozy nights. Want someone playful and adventurous.' },
  { firstName: 'Kevin', age: 46, city: 'New York', bio: 'Dry humour, good coffee, real conversations. Ready for something serious.' },
  { firstName: 'Tao', age: 26, city: 'Texas', bio: 'Chill Texas guy. Gym, music, and long dinners that turn into talks.' },
  { firstName: 'Roy', age: 27, city: 'New York', bio: 'NYC brunch and nightlife. Looking for sparks and someone fun.' },
  { firstName: 'Michael', age: 26, city: 'Florida', bio: 'Florida sunshine, laughs, and loyalty. Want something real.' },
  { firstName: 'Richard', age: 29, city: 'New York', bio: 'Ambitious New Yorker with a soft side. Looking for matching energy.' },
  { firstName: 'Christopher', age: 27, city: 'Miami', bio: 'Miami beach mornings and dancing weekends. Want easy chemistry.' },
];

/** Women in female1 (1–10) then female2 (1–7) order */
const WOMEN = [
  { firstName: 'May', age: 26, city: 'USA', bio: 'Curious and friendly. Love music, travel, and good first conversations.' },
  { firstName: 'Erica', age: 28, city: 'New York', bio: 'NYC coffee dates and witty banter. Looking for someone who keeps up.' },
  { firstName: 'Fiona', age: 24, city: 'Texas', bio: 'Texas sweet and playful. Concerts, comfort food, late-night chats.' },
  { firstName: 'Millie', age: 23, city: 'Florida', bio: 'Florida sun and spontaneous plans. Fun, flirty, and genuine.' },
  { firstName: 'Kelly', age: 27, city: 'California', bio: 'California cool. Yoga, road trips, easy honest connection.' },
  { firstName: 'Charlotte', age: 25, city: 'Miami', bio: 'Miami dancing and brunch. Want someone who matches my energy.' },
  { firstName: 'Amelia', age: 28, city: 'California', bio: 'Soft romantic. Weekend markets and slow-burn chemistry.' },
  { firstName: 'Sophie', age: 26, city: 'Texas', bio: 'Texas heart. Kind, sincere, looking for someone real.' },
  { firstName: 'Mia', age: 29, city: 'New York', bio: 'NYC polish, warm soul. Late dinners and thoughtful chats.' },
  { firstName: 'Jessica', age: 24, city: 'Florida', bio: 'Florida sunshine girl. Beach walks, playlists, flirty banter.' },
  { firstName: 'Chloe', age: 21, city: 'California', bio: 'Curious California energy. Fashion, coffee, and first-message sparks.' },
  { firstName: 'Sadie', age: 36, city: 'South Carolina', bio: 'South Carolina warmth. Knows what she wants — laughs and real dates.' },
  { firstName: 'Emma', age: 35, city: 'South Dakota', bio: 'South Dakota calm. Nature walks and meaningful conversation.' },
  { firstName: 'Bianca', age: 47, city: 'New York', bio: 'Confident New Yorker. Theatre, travel, intelligent banter.' },
  { firstName: 'Lisa', age: 26, city: 'Oklahoma', bio: 'Oklahoma sweet and grounded. Looking for honesty over small talk.' },
  { firstName: 'Kelly', age: 33, city: 'Texas', bio: 'Texas wit and warmth. Weekend getaways and good wine.' },
  { firstName: 'Scarlett', age: 28, city: 'Florida', bio: 'Florida flirt with a loyal heart. Beach days and deep chats.' },
];

function listRootsInFolder(folderName) {
  const dir = path.join(PROFILES_ROOT, folderName);
  if (!fs.existsSync(dir)) {
    throw new Error(`Missing photo folder: ${dir}`);
  }
  const files = fs.readdirSync(dir).filter((f) => /\.jpe?g$/i.test(f));
  const roots = new Set();
  for (const f of files) {
    const base = f.replace(/\.(jpe?g)$/i, '');
    // Prefer shortest numeric root that explains the filename as N / NN / NNN
    if (!/^\d+$/.test(base)) continue;
    let root = null;
    for (let len = 1; len <= Math.ceil(base.length / 3); len += 1) {
      const candidate = base.slice(0, len);
      if (`${candidate}${candidate}${candidate}` === base || `${candidate}${candidate}` === base || candidate === base) {
        root = candidate;
        break;
      }
    }
    if (!root) {
      // e.g. odd lengths — take largest divisor pattern starting from 1 digit
      for (let len = 1; len <= base.length; len += 1) {
        if (base.length % len !== 0) continue;
        const candidate = base.slice(0, len);
        const reps = base.length / len;
        if (reps >= 1 && reps <= 3 && candidate.repeat(reps) === base) {
          root = candidate;
          break;
        }
      }
    }
    if (root) roots.add(root);
  }
  return [...roots].sort((a, b) => Number(a) - Number(b));
}

function photoFilesForRoot(folderName, root) {
  const dir = path.join(PROFILES_ROOT, folderName);
  const s = String(root);
  const candidates = [`${s}.jpeg`, `${s}${s}.jpeg`, `${s}${s}${s}.jpeg`];
  return candidates
    .map((name) => path.join(dir, name))
    .filter((p) => fs.existsSync(p));
}

function buildRoster() {
  const male1 = listRootsInFolder('male1');
  const male2 = listRootsInFolder('male2');
  const female1 = listRootsInFolder('female1');
  const female2 = listRootsInFolder('female2');

  const maleSlots = [
    ...male1.map((root) => ({ folder: 'male1', root })),
    ...male2.map((root) => ({ folder: 'male2', root })),
  ];
  const femaleSlots = [
    ...female1.map((root) => ({ folder: 'female1', root })),
    ...female2.map((root) => ({ folder: 'female2', root })),
  ];

  if (maleSlots.length < MEN.length) {
    throw new Error(`Need ${MEN.length} male photo sets, found ${maleSlots.length}`);
  }
  if (femaleSlots.length < WOMEN.length) {
    throw new Error(`Need ${WOMEN.length} female photo sets, found ${femaleSlots.length}`);
  }

  const roster = [];
  MEN.forEach((person, i) => {
    roster.push({ ...person, gender: 'male', ...maleSlots[i] });
  });
  WOMEN.forEach((person, i) => {
    roster.push({ ...person, gender: 'female', ...femaleSlots[i] });
  });
  return roster;
}

function briefFor(entry) {
  return entry.bio || `Looking for a real connection, good conversation, and someone who keeps it honest.`;
}

async function uploadPhotos(folder, root, label) {
  const files = photoFilesForRoot(folder, root);
  if (!files.length) {
    throw new Error(`No photos for ${folder}/${root}`);
  }
  const photos = [];
  for (let i = 0; i < files.length; i += 1) {
    const filePath = files[i];
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase() || 'jpeg';
    const url = await uploadToSpaces(
      buf,
      ext === 'png' ? 'image/png' : 'image/jpeg',
      'profiles/photos/ai-companions',
      `${label}-${folder}-${root}-${i + 1}.${ext}`,
    );
    photos.push({ url, isPublic: true, uploadedAt: new Date().toISOString() });
  }
  return photos;
}

async function createCompanion(entry) {
  const { firstName, age, gender, city, folder, root } = entry;
  const email = `ai.${firstName.toLowerCase()}.${age}.${uuidv4().slice(0, 6)}@vantagedating.internal`;
  const details = buildAiProfileDetails({ firstName, age, gender });
  const location = {
    city: city === 'USA' ? 'USA' : city,
    country: 'USA',
    isAutoDetected: false,
  };
  const brief = briefFor(entry);

  const user = await User.create({
    email,
    password: `AiSeed!${uuidv4()}`,
    userType: 'streamer',
    isAiCompanion: true,
    isAdminCreated: true,
    isActive: true,
    registrationComplete: true,
    isVerified: false,
    verificationStatus: 'pending',
    isFreeUser: false,
  });

  const photos = await uploadPhotos(folder, root, firstName);

  await Profile.create({
    userId: user.id,
    firstName,
    lastName: '',
    age,
    gender,
    bio: brief,
    interests: details.interests,
    photos,
    location,
    lifestyle: details.lifestyle,
    preferences: details.preferences,
    isOnline: true,
    lastSeen: new Date(),
  });

  await AiCompanionPersona.create({
    userId: user.id,
    displayLabel: `${firstName}, ${age}`,
    characterBrief: brief,
    humourStyle: gender === 'female' ? 'flirty' : 'warm',
    messageLength: 'medium',
    emojiUse: 'light',
    conversationHabits: 'Stay consistent; remember member details; ask follow-ups.',
    favouriteGiftIds: [],
    giftPreferencesNotes: age >= 30 ? 'Open to premium gifts' : 'Prefers light virtual gifts',
    giftSuggestMinHours: 72,
    giftSuggestMinActiveDays: 3,
    giftSuggestMinMessages: 50,
    isActive: true,
    welcomeEnabled: true,
  });

  await markUserVerified(user, { provider: 'ai_profile_sync' });
  return { id: user.id, firstName, age, gender, city, folder, root, photos: photos.length };
}

async function deactivateOldCompanions(newIds) {
  if (process.env.KEEP_OLD === '1') {
    console.log('KEEP_OLD=1 — leaving previous AI companions active');
    return;
  }
  const old = await User.findAll({
    where: {
      isAiCompanion: true,
      id: { [Op.notIn]: newIds.length ? newIds : ['00000000-0000-0000-0000-000000000000'] },
    },
    attributes: ['id'],
  });
  if (!old.length) return;
  const ids = old.map((u) => u.id);
  await User.update({ isActive: false }, { where: { id: { [Op.in]: ids } } });
  await AiCompanionPersona.update({ isActive: false }, { where: { userId: { [Op.in]: ids } } });
  console.log(`Deactivated ${ids.length} previous AI companion(s)`);
}

async function run() {
  const roster = buildRoster();
  console.log(`Roster: ${roster.filter((r) => r.gender === 'male').length} men, ${roster.filter((r) => r.gender === 'female').length} women`);
  for (const r of roster) {
    const n = photoFilesForRoot(r.folder, r.root).length;
    console.log(`  ${r.gender[0].toUpperCase()} ${r.firstName} ${r.age} @ ${r.city} ← ${r.folder}/${r.root} (${n} photos)`);
  }

  await connectDB();
  await ensureAiCompanionSchema();

  const createdIds = [];
  for (const entry of roster) {
    process.stdout.write(`Creating ${entry.firstName} ${entry.age}… `);
    const row = await createCompanion(entry);
    createdIds.push(row.id);
    console.log(`ok (${row.photos} photos, verified)`);
  }

  await deactivateOldCompanions(createdIds);

  const active = await User.count({ where: { isAiCompanion: true, isActive: true } });
  console.log(`Done. Active AI companions: ${active}`);
  await sequelize.close();
  process.exit(0);
}

run().catch(async (err) => {
  console.error(err);
  try {
    await sequelize.close();
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
