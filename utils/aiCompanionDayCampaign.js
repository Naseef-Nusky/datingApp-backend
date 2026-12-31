/**
 * First-5-days AI outreach:
 * - Online: Day 1=25, Day 2=15, Day 3=12, Day 4=9, Day 5=8 new bots,
 *   prefer Day-N companions, one message every 1 minute 30 seconds while the member stays online.
 * - Offline bots: 6/day around 09:00, 11:00, 13:00, 16:00, 19:00 and 21:00 local time (with jitter),
 *   preferred from the offline group. Eligible from 2 hours after sign-out
 *   (or 2 hours after signup if they never signed out). Sends even if the member
 *   is currently signed in again.
 */
import cron from 'node-cron';
import { Op } from 'sequelize';
import { User, Profile, AiCompanionPersona, Message } from '../models/index.js';
import { getSiteSettings } from './siteSettings.js';
import { memberCampaignDayNumber } from './aiCompanionPresence.js';
import { createCompanionOutboundMessage } from './aiCompanionService.js';
import { openerLineFor } from './aiCompanionOpeners.js';
import { inboundLinesForMember } from './aiCompanionService.js';

const ONLINE_QUOTA = { 1: 25, 2: 15, 3: 12, 4: 9, 5: 8 };
const OFFLINE_QUOTA = 6;
const OFFLINE_SLOT_HOURS = [9, 11, 13, 16, 19, 21];
/** Offline-bot messages start this long after sign-out (or signup if never signed out). */
const OFFLINE_AFTER_SIGNOUT_MS = Math.max(
  5 * 60 * 1000,
  Number(process.env.AI_OFFLINE_AFTER_SIGNOUT_MS) || 2 * 60 * 60 * 1000
);
/** Minimum gap between offline-bot messages for the same member. */
const OFFLINE_MIN_GAP_MS = Math.max(
  10 * 60 * 1000,
  Number(process.env.AI_OFFLINE_MIN_GAP_MS) || 90 * 60 * 1000
);

const STATE_TZ = {
  alabama: 'America/Chicago',
  alaska: 'America/Anchorage',
  arizona: 'America/Phoenix',
  arkansas: 'America/Chicago',
  california: 'America/Los_Angeles',
  colorado: 'America/Denver',
  connecticut: 'America/New_York',
  delaware: 'America/New_York',
  florida: 'America/New_York',
  georgia: 'America/New_York',
  hawaii: 'Pacific/Honolulu',
  idaho: 'America/Boise',
  illinois: 'America/Chicago',
  indiana: 'America/Indiana/Indianapolis',
  iowa: 'America/Chicago',
  kansas: 'America/Chicago',
  kentucky: 'America/New_York',
  louisiana: 'America/Chicago',
  maine: 'America/New_York',
  maryland: 'America/New_York',
  massachusetts: 'America/New_York',
  michigan: 'America/Detroit',
  minnesota: 'America/Chicago',
  mississippi: 'America/Chicago',
  missouri: 'America/Chicago',
  montana: 'America/Denver',
  nebraska: 'America/Chicago',
  nevada: 'America/Los_Angeles',
  'new hampshire': 'America/New_York',
  'new jersey': 'America/New_York',
  'new mexico': 'America/Denver',
  'new york': 'America/New_York',
  'north carolina': 'America/New_York',
  'north dakota': 'America/Chicago',
  ohio: 'America/New_York',
  oklahoma: 'America/Chicago',
  oregon: 'America/Los_Angeles',
  pennsylvania: 'America/New_York',
  'rhode island': 'America/New_York',
  'south carolina': 'America/New_York',
  'south dakota': 'America/Chicago',
  tennessee: 'America/Chicago',
  texas: 'America/Chicago',
  utah: 'America/Denver',
  vermont: 'America/New_York',
  virginia: 'America/New_York',
  washington: 'America/Los_Angeles',
  'west virginia': 'America/New_York',
  wisconsin: 'America/Chicago',
  wyoming: 'America/Denver',
  dc: 'America/New_York',
  'washington dc': 'America/New_York',
  'district of columbia': 'America/New_York',
};

const CITY_TZ = {
  'new york': 'America/New_York',
  brooklyn: 'America/New_York',
  boston: 'America/New_York',
  philadelphia: 'America/New_York',
  miami: 'America/New_York',
  atlanta: 'America/New_York',
  charlotte: 'America/New_York',
  orlando: 'America/New_York',
  tampa: 'America/New_York',
  jacksonville: 'America/New_York',
  washington: 'America/New_York',
  baltimore: 'America/New_York',
  pittsburgh: 'America/New_York',
  detroit: 'America/Detroit',
  chicago: 'America/Chicago',
  houston: 'America/Chicago',
  dallas: 'America/Chicago',
  austin: 'America/Chicago',
  'san antonio': 'America/Chicago',
  'fort worth': 'America/Chicago',
  minneapolis: 'America/Chicago',
  'kansas city': 'America/Chicago',
  'st louis': 'America/Chicago',
  'saint louis': 'America/Chicago',
  nashville: 'America/Chicago',
  memphis: 'America/Chicago',
  'new orleans': 'America/Chicago',
  denver: 'America/Denver',
  phoenix: 'America/Phoenix',
  'salt lake city': 'America/Denver',
  albuquerque: 'America/Denver',
  'los angeles': 'America/Los_Angeles',
  'san diego': 'America/Los_Angeles',
  'san francisco': 'America/Los_Angeles',
  'san jose': 'America/Los_Angeles',
  sacramento: 'America/Los_Angeles',
  seattle: 'America/Los_Angeles',
  portland: 'America/Los_Angeles',
  'las vegas': 'America/Los_Angeles',
  honolulu: 'Pacific/Honolulu',
  anchorage: 'America/Anchorage',
};

const STATE_ABBR = {
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california',
  co: 'colorado', ct: 'connecticut', de: 'delaware', fl: 'florida', ga: 'georgia',
  hi: 'hawaii', id: 'idaho', il: 'illinois', in: 'indiana', ia: 'iowa', ks: 'kansas',
  ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland', ma: 'massachusetts',
  mi: 'michigan', mn: 'minnesota', ms: 'mississippi', mo: 'missouri', mt: 'montana',
  ne: 'nebraska', nv: 'nevada', nh: 'new hampshire', nj: 'new jersey', nm: 'new mexico',
  ny: 'new york', nc: 'north carolina', nd: 'north dakota', oh: 'ohio', ok: 'oklahoma',
  or: 'oregon', pa: 'pennsylvania', ri: 'rhode island', sc: 'south carolina',
  sd: 'south dakota', tn: 'tennessee', tx: 'texas', ut: 'utah', vt: 'vermont',
  va: 'virginia', wa: 'washington', wv: 'west virginia', wi: 'wisconsin', wy: 'wyoming',
};

let ioRef = null;
const dripTimers = new Map();
const lastOnlineSendAt = new Map();
const ONLINE_GAP_MS = 90_000;

export function setAiCompanionDayCampaignIo(io) {
  ioRef = io;
}

function hashSeed(value) {
  return String(value || '')
    .split('')
    .reduce((n, ch) => (n * 33 + ch.charCodeAt(0)) >>> 0, 5381);
}

function dripDelayMs() {
  const min = Math.max(ONLINE_GAP_MS, Number(process.env.AI_DAY_CAMPAIGN_MIN_MS) || ONLINE_GAP_MS);
  const max = Math.max(min, Number(process.env.AI_DAY_CAMPAIGN_MAX_MS) || ONLINE_GAP_MS);
  return min + Math.floor(Math.random() * (max - min + 1));
}

function lastOnlineMessageMs(memberId, campaign) {
  const persisted = campaign?.lastOnlineMessageAt
    ? new Date(campaign.lastOnlineMessageAt).getTime()
    : 0;
  const memory = lastOnlineSendAt.get(String(memberId)) || 0;
  return Math.max(Number.isFinite(persisted) ? persisted : 0, memory);
}

function msUntilOnlineGap(memberId, campaign) {
  const last = lastOnlineMessageMs(memberId, campaign);
  if (!last) return 0;
  return Math.max(0, dripDelayMs() - (Date.now() - last));
}

function nextOnlineDelayMs(memberId, campaign, { firstPing = false } = {}) {
  const wait = msUntilOnlineGap(memberId, campaign);
  if (wait > 0) return wait;
  if (firstPing && !lastOnlineMessageMs(memberId, campaign)) {
    return Math.min(8_000, dripDelayMs());
  }
  return wait;
}

async function campaignWithLastSend(member) {
  const { campaign } = campaignState(member);
  if (campaign.lastOnlineMessageAt || lastOnlineSendAt.has(String(member.id))) return campaign;
  const last = await Message.findOne({
    where: { receiver: member.id, isDeleted: false },
    attributes: ['created_at'],
    order: [['created_at', 'DESC']],
  });
  const lastAt = last?.created_at || last?.createdAt;
  if (!lastAt) return campaign;
  return { ...campaign, lastOnlineMessageAt: new Date(lastAt).toISOString() };
}

function normalizePlace(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveMemberTimeZone(profile) {
  const loc = profile?.location && typeof profile.location === 'object' ? profile.location : {};
  const candidates = [loc.state, loc.region, loc.province, loc.city, loc.country];
  for (const raw of candidates) {
    const key = normalizePlace(raw);
    if (!key) continue;
    if (STATE_TZ[key]) return STATE_TZ[key];
    if (STATE_ABBR[key] && STATE_TZ[STATE_ABBR[key]]) return STATE_TZ[STATE_ABBR[key]];
    if (CITY_TZ[key]) return CITY_TZ[key];
    for (const [state, tz] of Object.entries(STATE_TZ)) {
      if (key.includes(state)) return tz;
    }
    for (const [city, tz] of Object.entries(CITY_TZ)) {
      if (key.includes(city)) return tz;
    }
  }
  return 'America/New_York';
}

function localClock(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: hour * 60 + Number(get('minute') || 0),
  };
}

export function offlineSlotMinutes(memberId, slotIndex) {
  const hour = OFFLINE_SLOT_HOURS[slotIndex] ?? 11;
  const jitter = (hashSeed(`${memberId}:${slotIndex}`) % 31) - 15; // -15..+15 minutes
  return Math.max(0, Math.min(23 * 60 + 59, hour * 60 + jitter));
}

function campaignState(user) {
  const settings = user?.settings && typeof user.settings === 'object' ? user.settings : {};
  const ai = settings.aiCompanions && typeof settings.aiCompanions === 'object' ? settings.aiCompanions : {};
  const campaign = ai.dayCampaign && typeof ai.dayCampaign === 'object' ? ai.dayCampaign : {};
  return { settings, ai, campaign };
}

async function saveCampaign(user, campaign) {
  const { settings, ai } = campaignState(user);
  settings.aiCompanions = { ...ai, dayCampaign: campaign };
  user.settings = settings;
  user.changed('settings', true);
  await user.save();
}

function dayBucket(campaign, day) {
  const key = String(day);
  const current = campaign.days && typeof campaign.days === 'object' ? campaign.days[key] : null;
  return {
    onlineSent: Number(current?.onlineSent) || 0,
    offlineSent: Number(current?.offlineSent) || 0,
    usedCompanionIds: Array.isArray(current?.usedCompanionIds) ? current.usedCompanionIds.map(String) : [],
    slotsSent: current?.slotsSent && typeof current.slotsSent === 'object' ? current.slotsSent : {},
    lastOfflineAt: current?.lastOfflineAt || null,
  };
}

function writeDayBucket(campaign, day, bucket) {
  return {
    ...campaign,
    days: {
      ...(campaign.days || {}),
      [String(day)]: bucket,
    },
  };
}

async function openerFor(companion, memberId) {
  const usedLines = await inboundLinesForMember(memberId);
  return openerLineFor(companion, memberId, '', usedLines);
}

async function loadMember(memberId) {
  return User.findByPk(memberId, {
    include: [{ model: Profile, as: 'profile' }],
  });
}

function isOfflineGroupCompanion(companion) {
  const day = companion?.aiPersona?.onlineDay;
  return day == null || day === '' || !Number.isFinite(Number(day));
}

/**
 * @param {'online' | 'offline'} mode
 * - online: prefer Day-N companions for the member's campaign day
 * - offline: prefer offline-group companions for newly joined members who are offline
 */
async function pickUnusedCompanions(member, usedIds, limit, mode = 'online') {
  if (!member?.profile || limit <= 0) return [];
  const seeking = member.profile.preferences?.seeking || member.profile.preferences?.lookingFor || null;
  let genderFilter = null;
  if (seeking === 'male' || seeking === 'men') genderFilter = 'male';
  if (seeking === 'female' || seeking === 'women') genderFilter = 'female';
  if (!genderFilter && member.profile.gender === 'male') genderFilter = 'female';
  if (!genderFilter && member.profile.gender === 'female') genderFilter = 'male';

  const companions = await User.findAll({
    where: {
      isAiCompanion: true,
      isActive: true,
      registrationComplete: true,
      id: usedIds.length ? { [Op.notIn]: usedIds } : { [Op.ne]: member.id },
    },
    include: [
      {
        model: AiCompanionPersona,
        as: 'aiPersona',
        where: { isActive: true, welcomeEnabled: true },
        required: true,
      },
      {
        model: Profile,
        as: 'profile',
        where: genderFilter ? { gender: genderFilter } : undefined,
        required: true,
      },
    ],
    limit: 120,
  });

  const day = memberCampaignDayNumber(member.createdAt) || 1;
  let preferred;
  let others;
  if (mode === 'offline') {
    preferred = companions.filter((c) => isOfflineGroupCompanion(c));
    others = companions.filter((c) => !isOfflineGroupCompanion(c));
  } else {
    preferred = companions.filter((c) => Number(c.aiPersona?.onlineDay) === day);
    others = companions.filter((c) => Number(c.aiPersona?.onlineDay) !== day);
  }
  return [...preferred.sort(() => Math.random() - 0.5), ...others.sort(() => Math.random() - 0.5)].slice(0, limit);
}

async function previouslyMessagedCompanionIds(memberId) {
  const rows = await Message.findAll({
    where: { receiver: memberId, isDeleted: false },
    attributes: ['sender'],
    raw: true,
  });
  return [...new Set(rows.map((r) => String(r.sender)).filter(Boolean))];
}

async function sendOneCampaignMessage(member, companion) {
  const content = await openerFor(companion, member.id);
  return createCompanionOutboundMessage({
    companionId: companion.id,
    memberId: member.id,
    content,
    io: ioRef,
  });
}

function clearDrip(memberId) {
  const key = String(memberId);
  const timer = dripTimers.get(key);
  if (timer) clearTimeout(timer);
  dripTimers.delete(key);
}

async function sendNextOnlineMessage(memberId) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return { more: false };

  const member = await loadMember(memberId);
  if (!member?.profile || member.userType !== 'regular' || member.isAiCompanion) return { more: false };
  if (member.registrationComplete === false) return { more: false };
  if (!member.profile.isOnline) return { more: false };

  const day = memberCampaignDayNumber(member.createdAt);
  if (!day) return { more: false };

  const campaign = await campaignWithLastSend(member);
  const wait = msUntilOnlineGap(member.id, campaign);
  if (wait > 0) return { more: true, delayMs: wait };

  const bucket = dayBucket(campaign, day);
  const quota = ONLINE_QUOTA[day] || 0;
  if (bucket.onlineSent >= quota) return { more: false };

  const used = [...new Set([...(campaign.usedCompanionIds || []).map(String), ...bucket.usedCompanionIds])];
  const already = await previouslyMessagedCompanionIds(member.id);
  const [companion] = await pickUnusedCompanions(member, [...new Set([...used, ...already])], 1, 'online');
  if (!companion) return { more: false };

  const sentAt = Date.now();
  lastOnlineSendAt.set(String(member.id), sentAt);
  await sendOneCampaignMessage(member, companion);
  bucket.onlineSent += 1;
  bucket.usedCompanionIds = [...bucket.usedCompanionIds, String(companion.id)];
  const nextCampaign = writeDayBucket(
    {
      ...campaign,
      startedAt: campaign.startedAt || new Date().toISOString(),
      lastOnlineMessageAt: new Date(sentAt).toISOString(),
      usedCompanionIds: [...new Set([...(campaign.usedCompanionIds || []).map(String), String(companion.id)])],
    },
    day,
    bucket
  );
  await saveCampaign(member, nextCampaign);
  return { more: bucket.onlineSent < quota, delayMs: dripDelayMs() };
}

function scheduleDrip(memberId, delayMs = dripDelayMs()) {
  const key = String(memberId);
  clearDrip(key);
  const timer = setTimeout(() => {
    dripTimers.delete(key);
    sendNextOnlineMessage(key)
      .then((result) => {
        if (result?.more) scheduleDrip(key, result.delayMs ?? dripDelayMs());
      })
      .catch((err) => console.error('[AI day campaign] drip error:', err.message));
  }, Math.max(0, delayMs));
  dripTimers.set(key, timer);
}

export async function startMemberDayCampaign(memberId, io = null) {
  if (io) ioRef = io;
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return { started: false };

  const member = await loadMember(memberId);
  if (!member?.profile || member.userType !== 'regular' || member.isAiCompanion) {
    return { started: false };
  }
  if (member.registrationComplete === false) return { started: false, reason: 'registration-incomplete' };
  const day = memberCampaignDayNumber(member.createdAt);
  if (!day) return { started: false, reason: 'campaign-ended' };

  const { campaign } = campaignState(member);
  if (!campaign.startedAt) {
    await saveCampaign(member, { ...campaign, startedAt: new Date().toISOString(), days: campaign.days || {} });
  }

  if (member.profile.isOnline) {
    await handleMemberCameOnline(member.id);
  }
  return { started: true, day };
}

export async function handleMemberCameOnline(memberId) {
  const member = await loadMember(memberId);
  if (!member?.profile || member.userType !== 'regular' || member.isAiCompanion) return;
  if (member.registrationComplete === false) return;
  const day = memberCampaignDayNumber(member.createdAt);
  if (!day) return;

  const { campaign } = campaignState(member);
  if (!campaign.startedAt) {
    await saveCampaign(member, { ...campaign, startedAt: new Date().toISOString(), days: campaign.days || {} });
  }

  const fresh = await loadMember(memberId);
  const latest = await campaignWithLastSend(fresh);
  const bucket = dayBucket(latest, day);
  if (bucket.onlineSent >= (ONLINE_QUOTA[day] || 0)) return;
  if (dripTimers.has(String(memberId))) return;

  // First online ping can land quickly. Every later message waits 1 minute 30 seconds,
  // even if sockets reconnect and restart this hook.
  scheduleDrip(memberId, nextOnlineDelayMs(memberId, latest, { firstPing: true }));
}

function offlineAnchorMs(member, campaign) {
  const fromSignOut = campaign?.lastWentOfflineAt
    ? new Date(campaign.lastWentOfflineAt).getTime()
    : NaN;
  if (Number.isFinite(fromSignOut)) return fromSignOut;
  const fromSignup = member?.createdAt ? new Date(member.createdAt).getTime() : NaN;
  return Number.isFinite(fromSignup) ? fromSignup : Date.now();
}

function offlineEligibleSinceMs(member, campaign) {
  return offlineAnchorMs(member, campaign) + OFFLINE_AFTER_SIGNOUT_MS;
}

export async function handleMemberWentOffline(memberId) {
  clearDrip(memberId);
  try {
    const member = await loadMember(memberId);
    if (!member?.profile || member.userType !== 'regular' || member.isAiCompanion) return;
    if (member.registrationComplete === false) return;
    const day = memberCampaignDayNumber(member.createdAt);
    if (!day) return;

    const { campaign } = campaignState(member);
    await saveCampaign(member, {
      ...campaign,
      startedAt: campaign.startedAt || new Date().toISOString(),
      lastWentOfflineAt: new Date().toISOString(),
      days: campaign.days || {},
    });
  } catch (err) {
    console.error('[AI day campaign] record sign-out:', err.message);
  }
}

async function maybeSendOfflineSlot(member) {
  const day = memberCampaignDayNumber(member.createdAt);
  if (!day) return false;

  const tz = resolveMemberTimeZone(member.profile);
  const clock = localClock(tz);
  const { campaign } = campaignState(member);
  const bucket = dayBucket(campaign, day);
  if (bucket.offlineSent >= OFFLINE_QUOTA) return false;

  // First offline-bot message only after 2h from sign-out (or signup if still signed in).
  const eligibleAt = offlineEligibleSinceMs(member, campaign);
  if (Date.now() < eligibleAt) return false;

  const lastOfflineMs = bucket.lastOfflineAt ? new Date(bucket.lastOfflineAt).getTime() : 0;
  if (lastOfflineMs && Date.now() - lastOfflineMs < OFFLINE_MIN_GAP_MS) return false;

  let slotToSend = null;
  for (let i = 0; i < OFFLINE_SLOT_HOURS.length; i += 1) {
    const slotKey = String(OFFLINE_SLOT_HOURS[i]);
    if (bucket.slotsSent[slotKey]) continue;
    if (clock.minutes >= offlineSlotMinutes(member.id, i)) {
      slotToSend = slotKey;
      break;
    }
  }
  // If local slot times haven't hit yet but the 2h delay already passed, still send
  // the next unused slot so signed-in / late-timezone members aren't stuck waiting.
  if (!slotToSend) {
    for (let i = 0; i < OFFLINE_SLOT_HOURS.length; i += 1) {
      const slotKey = String(OFFLINE_SLOT_HOURS[i]);
      if (!bucket.slotsSent[slotKey]) {
        slotToSend = slotKey;
        break;
      }
    }
  }
  if (!slotToSend) return false;

  const used = [...new Set([...(campaign.usedCompanionIds || []).map(String), ...bucket.usedCompanionIds])];
  const already = await previouslyMessagedCompanionIds(member.id);
  const [companion] = await pickUnusedCompanions(member, [...new Set([...used, ...already])], 1, 'offline');
  if (!companion) return false;

  await sendOneCampaignMessage(member, companion);
  bucket.offlineSent += 1;
  bucket.slotsSent = { ...bucket.slotsSent, [slotToSend]: true };
  bucket.lastOfflineAt = new Date().toISOString();
  bucket.usedCompanionIds = [...bucket.usedCompanionIds, String(companion.id)];
  await saveCampaign(
    member,
    writeDayBucket(
      {
        ...campaign,
        startedAt: campaign.startedAt || new Date().toISOString(),
        usedCompanionIds: [...new Set([...(campaign.usedCompanionIds || []).map(String), String(companion.id)])],
      },
      day,
      bucket
    )
  );
  return true;
}

export async function runAiCompanionDayCampaignTick() {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return { onlineResumed: 0, offlineSent: 0 };

  const since = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  const members = await User.findAll({
    where: {
      userType: 'regular',
      isActive: true,
      isAiCompanion: { [Op.or]: [false, null] },
      registrationComplete: true,
      createdAt: { [Op.gte]: since },
    },
    include: [{ model: Profile, as: 'profile', required: true }],
    limit: 200,
  });

  let onlineResumed = 0;
  let offlineSent = 0;
  for (const member of members) {
    try {
      if (!memberCampaignDayNumber(member.createdAt)) continue;
      if (member.profile?.isOnline) {
        const day = memberCampaignDayNumber(member.createdAt);
        const bucket = dayBucket(campaignState(member).campaign, day);
        if (bucket.onlineSent < (ONLINE_QUOTA[day] || 0) && !dripTimers.has(String(member.id))) {
          const campaign = await campaignWithLastSend(member);
          scheduleDrip(member.id, nextOnlineDelayMs(member.id, campaign));
          onlineResumed += 1;
        }
      }
      // Offline-bot messages: 2h after sign-out/signup, even if currently signed in.
      if (await maybeSendOfflineSlot(member)) {
        offlineSent += 1;
      }
    } catch (err) {
      console.error(`[AI day campaign] member ${member.id}:`, err.message);
    }
  }

  if (onlineResumed || offlineSent) {
    console.log(`✅ AI day campaign tick: online resumed=${onlineResumed}, offline sent=${offlineSent}`);
  }
  return { onlineResumed, offlineSent, considered: members.length };
}

export function startAiCompanionDayCampaignScheduler() {
  const expr = process.env.AI_DAY_CAMPAIGN_CRON || '*/2 * * * *';
  cron.schedule(expr, () => {
    runAiCompanionDayCampaignTick().catch((err) =>
      console.error('[AI day campaign] tick failed:', err.message)
    );
  });
  console.log(`✅ AI companion day-campaign scheduler started (${expr})`);
}

export { ONLINE_QUOTA, OFFLINE_QUOTA };
