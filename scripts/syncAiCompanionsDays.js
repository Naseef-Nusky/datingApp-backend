/**
 * Sync AI companions from profiles/ day folders.
 * Day 1 women stay on female1/female2. Day 1 men use Online-day1-male*.
 * Days 2–5 online + offline folders create new bots.
 *
 * Photo grouping: root N → N, NN, NNN, NNNN, … (10 → 10, 1010, 101010).
 *
 * Usage:
 *   node scripts/syncAiCompanionsDays.js --dry-run
 *   node scripts/syncAiCompanionsDays.js
 */
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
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
const DRY = process.argv.includes('--dry-run');

const DAY1_WOMEN = [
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

const DAY1_MEN = [
  { firstName: 'Matthew', age: 35, city: 'North Carolina' },
  { firstName: 'Andrew', age: 31, city: 'Tennessee' },
  { firstName: 'Victor', age: 29, city: 'Georgia' },
  { firstName: 'Jacob', age: 47, city: 'Kentucky' },
  { firstName: 'Robert', age: 35, city: 'Louisiana' },
  { firstName: 'Levi', age: 29, city: 'Ohio' },
  { firstName: 'Ethan', age: 41, city: 'New York' },
  { firstName: 'Luke', age: 28, city: 'Pennsylvania' },
  { firstName: 'Mason', age: 44, city: 'Louisiana' },
  { firstName: 'Roman', age: 28, city: 'Michigan' },
  { firstName: 'Aaron', age: 38, city: 'Missouri' },
  { firstName: 'Nick', age: 26, city: 'South Carolina' },
  { firstName: 'Ian', age: 39, city: 'West Virginia' },
];

const DAY2_WOMEN = [
  { firstName: 'Linda', age: 29, city: 'Las Vegas' },
  { firstName: 'Isabelle', age: 26, city: 'Oklahoma' },
  { firstName: 'Nikki', age: 24, city: 'Kansas' },
  { firstName: 'Hollie', age: 27, city: 'Louisiana' },
  { firstName: 'Samantha', age: 29, city: 'Colorado' },
  { firstName: 'Mimi', age: 30, city: 'Oklahoma' },
  { firstName: 'Simra', age: 26, city: 'Missouri' },
  { firstName: 'Paula', age: 33, city: 'New Mexico' },
  { firstName: 'Rachel', age: 28, city: 'Texas' },
  { firstName: 'Violet', age: 23, city: 'Orlando' },
  { firstName: 'Camila', age: 27, city: 'Alabama' },
  { firstName: 'Nora', age: 25, city: 'Georgia' },
  { firstName: 'Chloe', age: 30, city: 'Arkansas' },
  { firstName: 'Zoe', age: 25, city: 'Tennessee' },
  { firstName: 'Aranya', age: 34, city: 'Texas' },
];

const DAY3_WOMEN = [
  { firstName: 'Fifi', age: 35, city: 'Iowa' },
  { firstName: 'Cristal', age: 27, city: 'Miami' },
  { firstName: 'Susie', age: 40, city: 'South Carolina' },
  { firstName: 'Layla', age: 22, city: 'Kentucky' },
  { firstName: 'Madison', age: 31, city: 'New York' },
  { firstName: 'Elena', age: 24, city: 'Detroit' },
  { firstName: 'Riley', age: 38, city: 'Nevada' },
  { firstName: 'Abbey', age: 25, city: 'Ohio' },
  { firstName: 'Grace', age: 29, city: 'Tennessee' },
  { firstName: 'Sadie', age: 26, city: 'Mississippi' },
  { firstName: 'Stella', age: 46, city: 'Kansas' },
  { firstName: 'Victoria', age: 21, city: 'Indiana' },
];

const DAY4_WOMEN = [
  { firstName: 'Hannah', age: 36, city: 'Arizona' },
  { firstName: 'Leah', age: 34, city: 'Montana' },
  { firstName: 'Madelyn', age: 48, city: 'South Dakota' },
  { firstName: 'Zoey', age: 52, city: 'Nebraska' },
  { firstName: 'Margot', age: 29, city: 'Minnesota' },
  { firstName: 'Caroline', age: 57, city: 'Alabama' },
  { firstName: 'Sienna', age: 33, city: 'Pennsylvania' },
  { firstName: 'Cecilia', age: 27, city: 'Virginia' },
  { firstName: 'Hailey', age: 31, city: 'Colorado' },
];

const DAY5_WOMEN = [
  { firstName: 'Athena', age: 35, city: 'Michigan' },
  { firstName: 'Roxane', age: 28, city: 'Arkansas' },
  { firstName: 'Hannah', age: 23, city: 'Colorado' },
  { firstName: 'Brooklyn', age: 24, city: 'Arizona' },
  { firstName: 'Stella', age: 25, city: 'New York' }, // age not provided
];

const DAY2_MEN = [
  { firstName: 'Chris', age: 25, city: 'Arkansas' },
  { firstName: 'Dan', age: 41, city: 'Michigan' },
  { firstName: 'Liam', age: 24, city: 'Alabama' },
  { firstName: 'Ray', age: 23, city: 'Tennessee' },
  { firstName: 'Theo', age: 48, city: 'Mississippi' },
  { firstName: 'Arthur', age: 28, city: 'Kentucky' },
  { firstName: 'Damian', age: 25, city: 'Virginia' },
  { firstName: 'Paul', age: 43, city: 'Indiana' },
  { firstName: 'Stephen', age: 36, city: 'Minnesota' },
  { firstName: 'Jack', age: 28, city: 'Missouri' },
  { firstName: 'Joe', age: 26, city: 'Louisiana' },
  { firstName: 'Callum', age: 31, city: 'Indiana' },
  { firstName: 'Perry', age: 29, city: 'Kentucky' },
  { firstName: 'Grant', age: 27, city: 'New York' },
  { firstName: 'George', age: 39, city: 'Kansas' },
];

const DAY3_MEN = [
  { firstName: 'Hudson', age: 25, city: 'Indiana' },
  { firstName: 'Angelo', age: 24, city: 'Tennessee' },
  { firstName: 'Dean', age: 34, city: 'South Dakota' },
  { firstName: 'Jayden', age: 35, city: 'New York' },
  { firstName: 'Jack', age: 51, city: 'Arkansas' },
  { firstName: 'Norman', age: 54, city: 'North Carolina' },
  { firstName: 'Lewis', age: 25, city: 'Alabama' },
  { firstName: 'Hunter', age: 50, city: 'Kansas' },
  { firstName: 'Elliot', age: 41, city: 'Colorado' },
  { firstName: 'Alan', age: 57, city: 'Michigan' },
  { firstName: 'Lennie', age: 24, city: 'Louisiana' },
  { firstName: 'Harry', age: 55, city: 'Nebraska' },
];

const DAY4_MEN = [
  { firstName: 'Terry', age: 46, city: 'Oklahoma' },
  { firstName: 'Aymen', age: 28, city: 'New York' },
  { firstName: 'Tommy', age: 24, city: 'Virginia' },
  { firstName: 'William', age: 38, city: 'Georgia' },
  { firstName: 'Costa', age: 33, city: 'Alabama' },
  { firstName: 'Rob', age: 27, city: 'Missouri' },
  { firstName: 'Kyle', age: 42, city: 'West Virginia' },
  { firstName: 'Rory', age: 25, city: 'Ohio' },
  { firstName: 'Danny', age: 36, city: 'Tennessee' },
  { firstName: 'Justin', age: 59, city: 'Alabama' },
  { firstName: 'Eric', age: 24, city: 'Kentucky' },
  { firstName: 'Harrison', age: 23, city: 'New York' },
];

const DAY5_MEN = [
  { firstName: 'Richard', age: 31, city: 'Texas' },
  { firstName: 'Harvey', age: 27, city: 'North Carolina' },
  { firstName: 'Rodger', age: 51, city: 'Alabama' },
  { firstName: 'Marcus', age: 35, city: 'Ohio' },
  { firstName: 'Ayden', age: 30, city: 'Louisiana' },
];

const OFFLINE_MEN = [
  { firstName: 'Roberto', age: 58, city: 'Missouri' },
  { firstName: 'Carl', age: 29, city: 'Texas' },
  { firstName: 'Henry', age: 46, city: 'Alabama' },
  { firstName: 'Mark', age: 26, city: 'Miami' },
  { firstName: 'Noah', age: 41, city: 'Indiana' },
  { firstName: 'Zack', age: 45, city: 'North Carolina' },
  { firstName: 'Michael', age: 28, city: 'North Dakota' },
  { firstName: 'Minato', age: 24, city: 'West Virginia' },
  { firstName: 'Harry', age: 36, city: 'Louisiana' },
  { firstName: 'John', age: 27, city: 'New York' },
  { firstName: 'David', age: 31, city: 'New Mexico' },
  { firstName: 'Charlie', age: 26, city: 'Minnesota' },
  { firstName: 'James', age: 23, city: 'Kentucky' },
  { firstName: 'Ben', age: 24, city: 'Pennsylvania' },
  { firstName: 'Brandon', age: 28, city: 'California' },
];

const OFFLINE_WOMEN = [
  { firstName: 'Sofia', age: 24, city: 'Mississippi' },
  { firstName: 'Katie', age: 23, city: 'Missouri' },
  { firstName: 'Helen', age: 52, city: 'Alabama' },
  { firstName: 'Camila', age: 27, city: 'California' },
  { firstName: 'Louise', age: 29, city: 'Nevada' },
  { firstName: 'Lucia', age: 24, city: 'Pennsylvania' },
  { firstName: 'Patricia', age: 54, city: 'North Dakota' },
  { firstName: 'Isabella', age: 22, city: 'New York' },
  { firstName: 'Lauren', age: 24, city: 'Texas' },
  { firstName: 'Jasmine', age: 33, city: 'Tennessee' },
  { firstName: 'Gabriela', age: 41, city: 'Kentucky' },
  { firstName: 'Natalia', age: 23, city: 'Nevada' },
  { firstName: 'Valerie', age: 44, city: 'South Carolina' },
  { firstName: 'Elena', age: 28, city: 'Colorado' },
  { firstName: 'Mary', age: 37, city: 'Tennessee' },
];

function repeatingRoot(base) {
  if (!/^\d+$/.test(base)) return null;
  for (let len = 1; len <= base.length; len += 1) {
    if (base.length % len !== 0) continue;
    const candidate = base.slice(0, len);
    const reps = base.length / len;
    if (reps >= 1 && candidate.repeat(reps) === base) return { root: candidate, reps };
  }
  return null;
}

function listRoots(folderName) {
  const dir = path.join(PROFILES_ROOT, folderName);
  if (!fs.existsSync(dir)) throw new Error(`Missing folder: ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  const roots = new Set();
  for (const f of files) {
    const parsed = repeatingRoot(f.replace(/\.[^.]+$/, ''));
    if (parsed) roots.add(parsed.root);
  }
  return [...roots].sort((a, b) => Number(a) - Number(b));
}

function filesForRoot(folderName, root) {
  const dir = path.join(PROFILES_ROOT, folderName);
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  return files
    .map((f) => {
      const parsed = repeatingRoot(f.replace(/\.[^.]+$/, ''));
      if (!parsed || parsed.root !== String(root)) return null;
      return { path: path.join(dir, f), reps: parsed.reps };
    })
    .filter(Boolean)
    .sort((a, b) => a.reps - b.reps)
    .map((x) => x.path);
}

function slotsFromFolders(folders) {
  const slots = [];
  for (const folder of folders) {
    for (const root of listRoots(folder)) slots.push({ folder, root });
  }
  return slots;
}

function datingBio({ firstName, age, city, gender }) {
  const place = city === 'USA' ? 'the USA' : city;
  if (gender === 'female') {
    return `${firstName}, ${age}, from ${place}. Warm and genuine — looking for real chemistry and good conversation.`;
  }
  return `${firstName}, ${age}, from ${place}. Easygoing and honest — looking for a real connection.`;
}

function assign(people, folders, gender, isOnline, dayLabel) {
  const slots = slotsFromFolders(folders);
  if (slots.length < people.length) {
    throw new Error(
      `${dayLabel} ${gender}: need ${people.length} photo sets in ${folders.join('+')}, found ${slots.length}`
    );
  }
  return people.map((p, i) => ({
    ...p,
    gender,
    isOnline,
    dayLabel,
    folder: slots[i].folder,
    root: slots[i].root,
    bio: p.bio || datingBio({ ...p, gender }),
  }));
}

function buildRoster() {
  return [
    ...assign(DAY1_MEN, ['Online-day1-male', 'Online-day1-male2'], 'male', true, 'online-day1'),
    ...assign(DAY1_WOMEN, ['female1', 'female2'], 'female', true, 'online-day1'),
    ...assign(DAY2_MEN, ['Online-day2-male', 'Online-day2-male2'], 'male', true, 'online-day2'),
    ...assign(DAY2_WOMEN, ['Online-day2-female', 'Online-day2-female2'], 'female', true, 'online-day2'),
    ...assign(DAY3_MEN, ['Online-day3-male', 'Online-day3-male2'], 'male', true, 'online-day3'),
    ...assign(DAY3_WOMEN, ['Online-day3-female', 'Online-day3-female2'], 'female', true, 'online-day3'),
    ...assign(DAY4_MEN, ['Online-day4-male', 'Online-day4-male2'], 'male', true, 'online-day4'),
    ...assign(DAY4_WOMEN, ['Online-day4-female'], 'female', true, 'online-day4'),
    ...assign(DAY5_MEN, ['Online-day5-male'], 'male', true, 'online-day5'),
    ...assign(DAY5_WOMEN, ['Online-day5-female'], 'female', true, 'online-day5'),
    ...assign(OFFLINE_MEN, ['offline-male', 'offline-male2'], 'male', false, 'offline'),
    ...assign(OFFLINE_WOMEN, ['offline-female', 'offline-female2'], 'female', false, 'offline'),
  ];
}

function cropPortraitJpeg(srcPath, destPath) {
  const py = `
from PIL import Image, ImageOps
im = Image.open(${JSON.stringify(srcPath)})
im = ImageOps.exif_transpose(im).convert("RGB")
w, h = im.size
target = 4 / 5  # width / height
ratio = w / h
if ratio > target:
    new_w = int(h * target)
    left = max(0, (w - new_w) // 2)
    im = im.crop((left, 0, left + new_w, h))
elif ratio < target:
    new_h = int(w / target)
    # Keep faces: crop a little from the top, more from the bottom
    top = max(0, int((h - new_h) * 0.12))
    if top + new_h > h:
        top = h - new_h
    im = im.crop((0, top, w, top + new_h))
im.thumbnail((900, 1125), Image.Resampling.LANCZOS)
im.save(${JSON.stringify(destPath)}, "JPEG", quality=78, optimize=True)
`;
  const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`crop failed for ${srcPath}: ${r.stderr || r.stdout}`);
  }
}

async function uploadCroppedPhotos(entry, tmpDir) {
  const sources = filesForRoot(entry.folder, entry.root);
  if (!sources.length) throw new Error(`No photos for ${entry.folder}/${entry.root}`);
  const photos = [];
  for (let i = 0; i < sources.length; i += 1) {
    const dest = path.join(
      tmpDir,
      `${entry.gender}-${entry.firstName}-${entry.age}-${entry.folder}-${entry.root}-${i}.jpg`
    );
    cropPortraitJpeg(sources[i], dest);
    const buf = fs.readFileSync(dest);
    const url = await uploadToSpaces(
      buf,
      'image/jpeg',
      'profiles/photos/ai-companions',
      `${entry.firstName}-${i + 1}.jpg`
    );
    photos.push({ url, isPublic: true, uploadedAt: new Date().toISOString() });
  }
  return photos;
}

async function createCompanion(entry, photos) {
  const { firstName, age, gender, city, bio, isOnline } = entry;
  const email = `ai.${firstName.toLowerCase()}.${age}.${uuidv4().slice(0, 6)}@vantagedating.internal`;
  const details = buildAiProfileDetails({ firstName, age, gender });
  const location = { city: city === 'USA' ? 'USA' : city, country: 'USA', isAutoDetected: false };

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

  await Profile.create({
    userId: user.id,
    firstName,
    lastName: '',
    age,
    gender,
    bio,
    interests: details.interests,
    photos,
    location,
    lifestyle: details.lifestyle,
    preferences: details.preferences,
    isOnline: Boolean(isOnline),
    lastSeen: isOnline ? new Date() : new Date(Date.now() - 6 * 60 * 60 * 1000),
  });

  const dayMatch = String(entry.dayLabel || '').match(/day(\d)/i);
  const onlineDay = entry.isOnline && dayMatch ? Number(dayMatch[1]) : null;

  await AiCompanionPersona.create({
    userId: user.id,
    displayLabel: `${firstName}, ${age}`,
    characterBrief: bio,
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
    onlineDay,
  });

  await markUserVerified(user, { provider: 'ai_profile_sync' });
  return user.id;
}

async function run() {
  const roster = buildRoster();
  console.log(
    `Roster: ${roster.length} profiles (${roster.filter((r) => r.gender === 'male').length} M / ${roster.filter((r) => r.gender === 'female').length} F)`
  );
  for (const r of roster) {
    const n = filesForRoot(r.folder, r.root).length;
    console.log(
      `  ${r.isOnline ? 'ON ' : 'OFF'} ${r.gender[0].toUpperCase()} ${r.firstName} ${r.age} @ ${r.city} ← ${r.folder}/${r.root} (${n} photos) [${r.dayLabel}]`
    );
  }

  if (DRY) {
    console.log('Dry run only — no DB writes.');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-day-photos-'));
  await connectDB();
  await ensureAiCompanionSchema();

  const createdIds = [];
  for (const entry of roster) {
    process.stdout.write(`Creating ${entry.firstName} ${entry.age} (${entry.folder}/${entry.root})… `);
    const photos = await uploadCroppedPhotos(entry, tmpDir);
    const id = await createCompanion(entry, photos);
    createdIds.push(id);
    console.log(`ok (${photos.length} photos, ${entry.isOnline ? 'online' : 'offline'}, verified)`);
  }

  const old = await User.findAll({
    where: { isAiCompanion: true, id: { [Op.notIn]: createdIds } },
    attributes: ['id'],
  });
  if (old.length) {
    const ids = old.map((u) => u.id);
    await User.update({ isActive: false }, { where: { id: { [Op.in]: ids } } });
    await AiCompanionPersona.update({ isActive: false }, { where: { userId: { [Op.in]: ids } } });
    console.log(`Deactivated ${ids.length} previous AI companion(s)`);
  }

  const active = await User.count({ where: { isAiCompanion: true, isActive: true } });
  console.log(`Done. Active AI companions: ${active}`);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  await sequelize.close();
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
