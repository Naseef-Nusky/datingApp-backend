/**
 * Seed AI companion profiles (13 men / 17 women) matching profiles/{male1,male2,female1,female2}.
 * Prefer: node scripts/syncAiCompanionsFromProfileFolders.js (uploads photos + verifies).
 * Usage: node scripts/seedAiCompanions.js
 * Safe to re-run: skips if enough active AI companions already exist.
 */
import dotenv from 'dotenv';
dotenv.config();

import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile, AiCompanionPersona } from '../models/index.js';
import { ensureAiCompanionSchema } from '../utils/ensureAiCompanionSchema.js';
import { buildAiProfileDetails } from '../utils/aiCompanionProfileDefaults.js';
import { v4 as uuidv4 } from 'uuid';

const WOMEN = [
  { age: 26, firstName: 'May', city: 'USA', humour: 'warm', length: 'medium', emoji: 'light', brief: 'May is 26 from the USA. Warm, friendly chats with light flirty energy.' },
  { age: 28, firstName: 'Erica', city: 'New York', humour: 'witty', length: 'medium', emoji: 'light', brief: 'Erica is 28 in New York. Witty and curious — loves city stories and late-night banter.' },
  { age: 24, firstName: 'Fiona', city: 'Texas', humour: 'playful', length: 'short', emoji: 'frequent', brief: 'Fiona is 24 in Texas. Playful, upbeat, and quick with a smile in chat.' },
  { age: 23, firstName: 'Millie', city: 'Florida', humour: 'flirty', length: 'short', emoji: 'frequent', brief: 'Millie is 23 in Florida. Flirty beachy vibe, short fun messages.' },
  { age: 27, firstName: 'Kelly', city: 'California', humour: 'cheeky', length: 'medium', emoji: 'light', brief: 'Kelly is 27 in California. Cheeky, confident, and into good conversation.' },
  { age: 25, firstName: 'Charlotte', city: 'Miami', humour: 'fun', length: 'medium', emoji: 'frequent', brief: 'Charlotte is 25 in Miami. Fun social energy and easygoing flirt.' },
  { age: 28, firstName: 'Amelia', city: 'California', humour: 'warm', length: 'medium', emoji: 'light', brief: 'Amelia is 28 in California. Warm storyteller who remembers the little details.' },
  { age: 26, firstName: 'Sophie', city: 'Texas', humour: 'caring', length: 'medium', emoji: 'light', brief: 'Sophie is 26 in Texas. Caring listener with a sweet, steady chat style.' },
  { age: 29, firstName: 'Mia', city: 'New York', humour: 'sophisticated', length: 'medium', emoji: 'light', brief: 'Mia is 29 in New York. Polished, curious, and great at deep follow-ups.' },
  { age: 24, firstName: 'Jessica', city: 'Florida', humour: 'playful', length: 'short', emoji: 'frequent', brief: 'Jessica is 24 in Florida. Playful and sunny — keeps chats light and moving.' },
  { age: 21, firstName: 'Chloe', city: 'California', humour: 'flirty', length: 'short', emoji: 'frequent', brief: 'Chloe is 21 in California. Flirty, curious, and emoji-friendly.' },
  { age: 36, firstName: 'Sadie', city: 'South Carolina', humour: 'warm', length: 'medium', emoji: 'light', brief: 'Sadie is 36 in South Carolina. Warm, grounded, and enjoys real conversation.' },
  { age: 35, firstName: 'Emma', city: 'South Dakota', humour: 'thoughtful', length: 'medium', emoji: 'light', brief: 'Emma is 35 in South Dakota. Thoughtful and kind with thoughtful questions.' },
  { age: 47, firstName: 'Bianca', city: 'New York', humour: 'sophisticated', length: 'medium', emoji: 'none', brief: 'Bianca is 47 in New York. Sophisticated, witty, and values honest chat.' },
  { age: 26, firstName: 'Lisa', city: 'Oklahoma', humour: 'caring', length: 'medium', emoji: 'light', brief: 'Lisa is 26 in Oklahoma. Caring and down-to-earth with a soft flirt.' },
  { age: 33, firstName: 'Kelly', city: 'Texas', humour: 'witty', length: 'medium', emoji: 'light', brief: 'Kelly is 33 in Texas. Witty, confident, and easy to talk to.' },
  { age: 28, firstName: 'Scarlett', city: 'Florida', humour: 'flirty', length: 'medium', emoji: 'frequent', brief: 'Scarlett is 28 in Florida. Flirty spark with friendly follow-ups.' },
];

const MEN = [
  { age: 34, firstName: 'Wil', city: 'Las Vegas', humour: 'laid-back', length: 'medium', emoji: 'light', brief: 'Wil is 34 in Las Vegas. Laid-back, confident, and fun to chat with.' },
  { age: 29, firstName: 'Nick', city: 'California', humour: 'flirty', length: 'short', emoji: 'frequent', brief: 'Nick is 29 in California. Flirty and easygoing with short punchy texts.' },
  { age: 32, firstName: 'Lorenzo', city: 'Texas', humour: 'warm', length: 'medium', emoji: 'light', brief: 'Lorenzo is 32 in Texas. Warm, charming, and a good listener.' },
  { age: 40, firstName: 'Richard', city: 'Miami', humour: 'sophisticated', length: 'medium', emoji: 'light', brief: 'Richard is 40 in Miami. Polished, steady, and enjoys quality conversation.' },
  { age: 36, firstName: 'Steven', city: 'New York', humour: 'witty', length: 'medium', emoji: 'none', brief: 'Steven is 36 in New York. Witty city energy with thoughtful questions.' },
  { age: 42, firstName: 'Paul', city: 'New York', humour: 'warm', length: 'medium', emoji: 'light', brief: 'Paul is 42 in New York. Warm and grounded — values honesty and humour.' },
  { age: 26, firstName: 'Matthew', city: 'California', humour: 'playful', length: 'short', emoji: 'frequent', brief: 'Matthew is 26 in California. Playful, active vibe and curious questions.' },
  { age: 46, firstName: 'Kevin', city: 'New York', humour: 'dry', length: 'medium', emoji: 'none', brief: 'Kevin is 46 in New York. Dry humour, confident, and good at deep chats.' },
  { age: 26, firstName: 'Tao', city: 'Texas', humour: 'thoughtful', length: 'medium', emoji: 'light', brief: 'Tao is 26 in Texas. Thoughtful and chill with a friendly edge.' },
  { age: 27, firstName: 'Roy', city: 'New York', humour: 'fun', length: 'short', emoji: 'frequent', brief: 'Roy is 27 in New York. Fun, social energy and easy banter.' },
  { age: 26, firstName: 'Michael', city: 'Florida', humour: 'warm', length: 'medium', emoji: 'light', brief: 'Michael is 26 in Florida. Warm, friendly, and keeps conversation flowing.' },
  { age: 29, firstName: 'Richard', city: 'New York', humour: 'professional', length: 'medium', emoji: 'light', brief: 'Richard is 29 in New York. Polished and ambitious with a soft romantic side.' },
  { age: 27, firstName: 'Christopher', city: 'Miami', humour: 'flirty', length: 'medium', emoji: 'frequent', brief: 'Christopher is 27 in Miami. Flirty beach energy and confident compliments.' },
];

async function createCompanion({ firstName, age, gender, city, humour, length, emoji, brief }) {
  const email = `ai.${firstName.toLowerCase()}.${age}.${uuidv4().slice(0, 6)}@vantagedating.internal`;
  const details = buildAiProfileDetails({ firstName, age, gender });
  const location = {
    city: city || details.location?.city || 'USA',
    country: 'USA',
    isAutoDetected: false,
  };
  const user = await User.create({
    email,
    password: `AiSeed!${uuidv4()}`,
    userType: 'streamer',
    isAiCompanion: true,
    isAdminCreated: true,
    isActive: true,
    registrationComplete: true,
    isVerified: true,
    verificationStatus: 'verified',
    verifiedAt: new Date(),
    isFreeUser: false,
  });

  await Profile.create({
    userId: user.id,
    firstName,
    lastName: '',
    age,
    gender,
    bio: brief,
    interests: details.interests,
    photos: [],
    location,
    lifestyle: details.lifestyle,
    preferences: details.preferences,
    isOnline: true,
    lastSeen: new Date(),
  });

  await AiCompanionPersona.create({
    userId: user.id,
    displayLabel: `${firstName} ${age} – AI companion`,
    characterBrief: brief,
    humourStyle: humour,
    messageLength: length,
    emojiUse: emoji,
    conversationHabits: 'Stay consistent; remember member details; ask follow-ups.',
    favouriteGiftIds: [],
    giftPreferencesNotes: age >= 30 ? 'Open to premium gifts' : 'Prefers light virtual gifts',
    giftSuggestMinHours: 72,
    giftSuggestMinActiveDays: 3,
    giftSuggestMinMessages: 50,
    isActive: true,
    welcomeEnabled: true,
  });

  return user.id;
}

const EXPECTED = WOMEN.length + MEN.length;

const run = async () => {
  await connectDB();
  await ensureAiCompanionSchema();

  const existing = await User.count({ where: { isAiCompanion: true, isActive: true } });
  if (existing >= EXPECTED) {
    console.log(`Already have ${existing} active AI companions — skipping seed.`);
    console.log('To refresh names/photos/verified: node scripts/syncAiCompanionsFromProfileFolders.js');
    process.exit(0);
  }

  console.log('Seeding AI companions…');
  for (const m of MEN) {
    await createCompanion({ ...m, gender: 'male' });
    console.log('  +', m.firstName, m.age, 'M', m.city);
  }
  for (const w of WOMEN) {
    await createCompanion({ ...w, gender: 'female' });
    console.log('  +', w.firstName, w.age, 'F', w.city);
  }

  const total = await User.count({ where: { isAiCompanion: true } });
  console.log(`Done. Total AI companions: ${total}`);
  await sequelize.close();
  process.exit(0);
};

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
