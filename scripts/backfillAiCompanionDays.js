/**
 * Backfill ai_companion_personas.online_day for the Day 1–5 / offline roster.
 * Usage: node scripts/backfillAiCompanionDays.js
 */
import dotenv from 'dotenv';
dotenv.config();

import connectDB, { sequelize } from '../config/database.js';
import '../models/index.js';
import { User, Profile, AiCompanionPersona } from '../models/index.js';
import { ensureAiCompanionSchema } from '../utils/ensureAiCompanionSchema.js';

const ROSTER = [
  // Day 1 men
  ['Matthew', 35, 'male', 'North Carolina', 1],
  ['Andrew', 31, 'male', 'Tennessee', 1],
  ['Victor', 29, 'male', 'Georgia', 1],
  ['Jacob', 47, 'male', 'Kentucky', 1],
  ['Robert', 35, 'male', 'Louisiana', 1],
  ['Levi', 29, 'male', 'Ohio', 1],
  ['Ethan', 41, 'male', 'New York', 1],
  ['Luke', 28, 'male', 'Pennsylvania', 1],
  ['Mason', 44, 'male', 'Louisiana', 1],
  ['Roman', 28, 'male', 'Michigan', 1],
  ['Aaron', 38, 'male', 'Missouri', 1],
  ['Nick', 26, 'male', 'South Carolina', 1],
  ['Ian', 39, 'male', 'West Virginia', 1],
  // Day 1 women
  ['May', 26, 'female', 'USA', 1],
  ['Erica', 28, 'female', 'New York', 1],
  ['Fiona', 24, 'female', 'Texas', 1],
  ['Millie', 23, 'female', 'Florida', 1],
  ['Kelly', 27, 'female', 'California', 1],
  ['Charlotte', 25, 'female', 'Miami', 1],
  ['Amelia', 28, 'female', 'California', 1],
  ['Sophie', 26, 'female', 'Texas', 1],
  ['Mia', 29, 'female', 'New York', 1],
  ['Jessica', 24, 'female', 'Florida', 1],
  ['Chloe', 21, 'female', 'California', 1],
  ['Sadie', 36, 'female', 'South Carolina', 1],
  ['Emma', 35, 'female', 'South Dakota', 1],
  ['Bianca', 47, 'female', 'New York', 1],
  ['Lisa', 26, 'female', 'Oklahoma', 1],
  ['Kelly', 33, 'female', 'Texas', 1],
  ['Scarlett', 28, 'female', 'Florida', 1],
  // Day 2
  ['Chris', 25, 'male', 'Arkansas', 2],
  ['Dan', 41, 'male', 'Michigan', 2],
  ['Liam', 24, 'male', 'Alabama', 2],
  ['Ray', 23, 'male', 'Tennessee', 2],
  ['Theo', 48, 'male', 'Mississippi', 2],
  ['Arthur', 28, 'male', 'Kentucky', 2],
  ['Damian', 25, 'male', 'Virginia', 2],
  ['Paul', 43, 'male', 'Indiana', 2],
  ['Stephen', 36, 'male', 'Minnesota', 2],
  ['Jack', 28, 'male', 'Missouri', 2],
  ['Joe', 26, 'male', 'Louisiana', 2],
  ['Callum', 31, 'male', 'Indiana', 2],
  ['Perry', 29, 'male', 'Kentucky', 2],
  ['Grant', 27, 'male', 'New York', 2],
  ['George', 39, 'male', 'Kansas', 2],
  ['Linda', 29, 'female', 'Las Vegas', 2],
  ['Isabelle', 26, 'female', 'Oklahoma', 2],
  ['Nikki', 24, 'female', 'Kansas', 2],
  ['Hollie', 27, 'female', 'Louisiana', 2],
  ['Samantha', 29, 'female', 'Colorado', 2],
  ['Mimi', 30, 'female', 'Oklahoma', 2],
  ['Simra', 26, 'female', 'Missouri', 2],
  ['Paula', 33, 'female', 'New Mexico', 2],
  ['Rachel', 28, 'female', 'Texas', 2],
  ['Violet', 23, 'female', 'Orlando', 2],
  ['Camila', 27, 'female', 'Alabama', 2],
  ['Nora', 25, 'female', 'Georgia', 2],
  ['Chloe', 30, 'female', 'Arkansas', 2],
  ['Zoe', 25, 'female', 'Tennessee', 2],
  ['Aranya', 34, 'female', 'Texas', 2],
  // Day 3
  ['Hudson', 25, 'male', 'Indiana', 3],
  ['Angelo', 24, 'male', 'Tennessee', 3],
  ['Dean', 34, 'male', 'South Dakota', 3],
  ['Jayden', 35, 'male', 'New York', 3],
  ['Jack', 51, 'male', 'Arkansas', 3],
  ['Norman', 54, 'male', 'North Carolina', 3],
  ['Lewis', 25, 'male', 'Alabama', 3],
  ['Hunter', 50, 'male', 'Kansas', 3],
  ['Elliot', 41, 'male', 'Colorado', 3],
  ['Alan', 57, 'male', 'Michigan', 3],
  ['Lennie', 24, 'male', 'Louisiana', 3],
  ['Harry', 55, 'male', 'Nebraska', 3],
  ['Fifi', 35, 'female', 'Iowa', 3],
  ['Cristal', 27, 'female', 'Miami', 3],
  ['Susie', 40, 'female', 'South Carolina', 3],
  ['Layla', 22, 'female', 'Kentucky', 3],
  ['Madison', 31, 'female', 'New York', 3],
  ['Elena', 24, 'female', 'Detroit', 3],
  ['Riley', 38, 'female', 'Nevada', 3],
  ['Abbey', 25, 'female', 'Ohio', 3],
  ['Grace', 29, 'female', 'Tennessee', 3],
  ['Sadie', 26, 'female', 'Mississippi', 3],
  ['Stella', 46, 'female', 'Kansas', 3],
  ['Victoria', 21, 'female', 'Indiana', 3],
  // Day 4
  ['Terry', 46, 'male', 'Oklahoma', 4],
  ['Aymen', 28, 'male', 'New York', 4],
  ['Tommy', 24, 'male', 'Virginia', 4],
  ['William', 38, 'male', 'Georgia', 4],
  ['Costa', 33, 'male', 'Alabama', 4],
  ['Rob', 27, 'male', 'Missouri', 4],
  ['Kyle', 42, 'male', 'West Virginia', 4],
  ['Rory', 25, 'male', 'Ohio', 4],
  ['Danny', 36, 'male', 'Tennessee', 4],
  ['Justin', 59, 'male', 'Alabama', 4],
  ['Eric', 24, 'male', 'Kentucky', 4],
  ['Harrison', 23, 'male', 'New York', 4],
  ['Hannah', 36, 'female', 'Arizona', 4],
  ['Leah', 34, 'female', 'Montana', 4],
  ['Madelyn', 48, 'female', 'South Dakota', 4],
  ['Zoey', 52, 'female', 'Nebraska', 4],
  ['Margot', 29, 'female', 'Minnesota', 4],
  ['Caroline', 57, 'female', 'Alabama', 4],
  ['Sienna', 33, 'female', 'Pennsylvania', 4],
  ['Cecilia', 27, 'female', 'Virginia', 4],
  ['Hailey', 31, 'female', 'Colorado', 4],
  // Day 5
  ['Richard', 31, 'male', 'Texas', 5],
  ['Harvey', 27, 'male', 'North Carolina', 5],
  ['Rodger', 51, 'male', 'Alabama', 5],
  ['Marcus', 35, 'male', 'Ohio', 5],
  ['Ayden', 30, 'male', 'Louisiana', 5],
  ['Athena', 35, 'female', 'Michigan', 5],
  ['Roxane', 28, 'female', 'Arkansas', 5],
  ['Hannah', 23, 'female', 'Colorado', 5],
  ['Brooklyn', 24, 'female', 'Arizona', 5],
  ['Stella', 25, 'female', 'New York', 5],
  // Offline
  ['Roberto', 58, 'male', 'Missouri', null],
  ['Carl', 29, 'male', 'Texas', null],
  ['Henry', 46, 'male', 'Alabama', null],
  ['Mark', 26, 'male', 'Miami', null],
  ['Noah', 41, 'male', 'Indiana', null],
  ['Zack', 45, 'male', 'North Carolina', null],
  ['Michael', 28, 'male', 'North Dakota', null],
  ['Minato', 24, 'male', 'West Virginia', null],
  ['Harry', 36, 'male', 'Louisiana', null],
  ['John', 27, 'male', 'New York', null],
  ['David', 31, 'male', 'New Mexico', null],
  ['Charlie', 26, 'male', 'Minnesota', null],
  ['James', 23, 'male', 'Kentucky', null],
  ['Ben', 24, 'male', 'Pennsylvania', null],
  ['Brandon', 28, 'male', 'California', null],
  ['Sofia', 24, 'female', 'Mississippi', null],
  ['Katie', 23, 'female', 'Missouri', null],
  ['Helen', 52, 'female', 'Alabama', null],
  ['Camila', 27, 'female', 'California', null],
  ['Louise', 29, 'female', 'Nevada', null],
  ['Lucia', 24, 'female', 'Pennsylvania', null],
  ['Patricia', 54, 'female', 'North Dakota', null],
  ['Isabella', 22, 'female', 'New York', null],
  ['Lauren', 24, 'female', 'Texas', null],
  ['Jasmine', 33, 'female', 'Tennessee', null],
  ['Gabriela', 41, 'female', 'Kentucky', null],
  ['Natalia', 23, 'female', 'Nevada', null],
  ['Valerie', 44, 'female', 'South Carolina', null],
  ['Elena', 28, 'female', 'Colorado', null],
  ['Mary', 37, 'female', 'Tennessee', null],
];

function keyOf(firstName, age, gender, city) {
  return `${String(firstName).toLowerCase()}|${age}|${gender}|${String(city || '').toLowerCase()}`;
}

async function run() {
  await connectDB();
  await ensureAiCompanionSchema();

  const map = new Map(ROSTER.map((r) => [keyOf(r[0], r[1], r[2], r[3]), r[4]]));
  const ais = await User.findAll({
    where: { isAiCompanion: true, isActive: true },
    include: [
      { model: Profile, as: 'profile', required: true },
      { model: AiCompanionPersona, as: 'aiPersona', required: true },
    ],
  });

  let updated = 0;
  let missed = 0;
  for (const u of ais) {
    const city = u.profile.location?.city || '';
    const key = keyOf(u.profile.firstName, u.profile.age, u.profile.gender, city);
    if (!map.has(key)) {
      console.log('unmatched', key);
      missed += 1;
      continue;
    }
    const day = map.get(key);
    await u.aiPersona.update({ onlineDay: day });
    const shouldOnline = day != null;
    if (Boolean(u.profile.isOnline) !== shouldOnline) {
      await u.profile.update({
        isOnline: shouldOnline,
        lastSeen: shouldOnline ? new Date() : new Date(Date.now() - 6 * 60 * 60 * 1000),
      });
    }
    updated += 1;
  }

  const counts = { d1: 0, d2: 0, d3: 0, d4: 0, d5: 0, offline: 0 };
  const refreshed = await AiCompanionPersona.findAll({
    include: [{ model: User, as: 'user', where: { isAiCompanion: true, isActive: true }, attributes: ['id'] }],
  });
  for (const p of refreshed) {
    if (p.onlineDay === 1) counts.d1 += 1;
    else if (p.onlineDay === 2) counts.d2 += 1;
    else if (p.onlineDay === 3) counts.d3 += 1;
    else if (p.onlineDay === 4) counts.d4 += 1;
    else if (p.onlineDay === 5) counts.d5 += 1;
    else counts.offline += 1;
  }
  console.log({ updated, missed, counts, total: ais.length });
  await sequelize.close();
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
