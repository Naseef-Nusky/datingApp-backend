/**
 * USA-based About Me / preferences defaults for AI companion profiles.
 */
const USA_CITIES = [
  'New York', 'Los Angeles', 'Chicago', 'Houston', 'Phoenix', 'Philadelphia',
  'San Antonio', 'San Diego', 'Dallas', 'San Jose', 'Austin', 'Jacksonville',
  'Fort Worth', 'Columbus', 'Charlotte', 'San Francisco', 'Indianapolis', 'Seattle',
  'Denver', 'Boston', 'Nashville', 'Detroit', 'Portland', 'Las Vegas',
  'Miami', 'Atlanta', 'Orlando', 'Tampa', 'New Orleans', 'Minneapolis',
];

const ZODIACS = [
  'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo',
  'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces',
];

const WORK_F = [
  'Student', 'Content Creator', 'Marketing Coordinator', 'Graphic Designer',
  'Nurse', 'Teacher', 'Yoga Instructor', 'Real Estate Agent',
  'Project Manager', 'Photographer', 'Event Planner', 'HR Specialist',
  'Accountant', 'Interior Designer', 'Retail Manager',
];

const WORK_M = [
  'Student', 'Software Developer', 'Personal Trainer', 'Musician',
  'Sales Manager', 'Entrepreneur', 'Chef', 'Photographer',
  'Financial Analyst', 'Construction Manager', 'Barista', 'UX Designer',
  'Operations Manager', 'Mechanic', 'Marketing Manager',
];

const EDUCATION = [
  "High School", "Some College", "Associate's Degree", "Bachelor's Degree",
  "Master's Degree", 'Trade School', 'MBA',
];

const BODY_F = ['Slim', 'Athletic', 'Average', 'Curvy'];
const BODY_M = ['Slim', 'Athletic', 'Average', 'Muscular'];
const EYES = ['Brown', 'Blue', 'Green', 'Hazel', 'Gray'];
const HAIR_F = ['Blonde', 'Brown', 'Black', 'Red', 'Auburn'];
const HAIR_M = ['Brown', 'Black', 'Blonde', 'Dark Brown'];
const HEIGHT_F = [`5'2"`, `5'3"`, `5'4"`, `5'5"`, `5'6"`, `5'7"`, `5'8"`, `5'9"`];
const HEIGHT_M = [`5'8"`, `5'9"`, `5'10"`, `5'11"`, `6'0"`, `6'1"`, `6'2"`, `6'3"`];
const DRINK = ['No', 'Rarely', 'Occasionally', 'Socially'];
const SMOKE = ['No', 'No', 'No', 'Occasionally'];
const INTEREST_POOL = [
  'Travel', 'Music', 'Cooking', 'Movies', 'Fitness', 'Hiking', 'Coffee',
  'Photography', 'Art', 'Sports', 'Gaming', 'Reading', 'Dogs', 'Beach',
  'Concerts', 'Foodie', 'Yoga', 'Fashion', 'Cars', 'Podcasts',
];

function pick(arr, seed) {
  return arr[Math.abs(seed) % arr.length];
}

function hashName(name = '') {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h;
}

export function usaLocation(seed = 0) {
  return {
    city: pick(USA_CITIES, seed),
    country: 'USA',
    isAutoDetected: false,
  };
}

export function buildAiLifestyle({ firstName = '', age = 25, gender = 'female', seed } = {}) {
  const s = seed ?? hashName(firstName) + age;
  const female = gender === 'female';
  const workPool = female ? WORK_F : WORK_M;
  let work = pick(workPool, s);
  let education = pick(EDUCATION, s + 3);

  if (age <= 19) {
    work = 'Student';
    education = pick(["High School", 'Some College', "Associate's Degree"], s);
  } else if (age >= 45) {
    education = pick(["Bachelor's Degree", "Master's Degree", 'MBA', 'Trade School'], s);
    work = pick(
      female
        ? ['Teacher', 'Nurse', 'Accountant', 'Real Estate Agent', 'Project Manager', 'HR Specialist']
        : ['Entrepreneur', 'Operations Manager', 'Sales Manager', 'Financial Analyst', 'Construction Manager'],
      s + 7,
    );
  }

  return {
    zodiac: pick(ZODIACS, s + 1),
    work,
    education,
    languages: s % 3 === 0 ? ['English', 'Spanish'] : s % 3 === 1 ? ['English'] : ['English', 'French'],
    relationship: 'Single',
    haveKids: age >= 40 ? s % 4 === 0 : false,
    smoke: age < 21 ? 'No' : pick(SMOKE, s + 5),
    drink: age < 21 ? 'No' : pick(DRINK, s + 6),
    height: pick(female ? HEIGHT_F : HEIGHT_M, s + 8),
    bodyType: pick(female ? BODY_F : BODY_M, s + 9),
    eyes: pick(EYES, s + 10),
    hair: pick(female ? HAIR_F : HAIR_M, s + 11),
  };
}

export function buildAiInterests({ firstName = '', age = 25, seed } = {}) {
  const s = seed ?? hashName(firstName) + age;
  const count = 3 + (s % 3);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const item = pick(INTEREST_POOL, s + i * 17);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function buildAiPreferences({ age = 25, gender = 'female', firstName = '', seed } = {}) {
  const s = seed ?? hashName(firstName) + age;
  const lookingFor = gender === 'male' ? 'female' : 'male';
  const min = Math.max(18, age - 8 - (s % 4));
  const max = Math.min(75, age + 10 + (s % 6));
  return {
    seeking: lookingFor,
    lookingFor,
    ageRange: { min, max },
    description: 'Looking for someone genuine who enjoys good conversation and a real connection.',
  };
}

export function buildAiProfileDetails(opts = {}) {
  const seed = opts.seed ?? hashName(opts.firstName || '') + (opts.age || 25);
  return {
    location: usaLocation(seed),
    lifestyle: buildAiLifestyle({ ...opts, seed }),
    interests: buildAiInterests({ ...opts, seed }),
    preferences: buildAiPreferences({ ...opts, seed }),
  };
}

export { USA_CITIES };
