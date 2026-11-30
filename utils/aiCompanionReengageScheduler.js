import cron from 'node-cron';
import { Op } from 'sequelize';
import { User, Profile, Message } from '../models/index.js';
import { getSiteSettings } from './siteSettings.js';
import { sendReengageMessageToMember } from './aiCompanionService.js';

let ioRef = null;

export function setAiCompanionReengageIo(io) {
  ioRef = io;
}

/**
 * Members with no chat traffic for N days (neither sent nor received),
 * excluding AI companions / staff, and respecting re-engage cooldown.
 */
async function findInactiveMembers({ inactiveDays, cooldownHours, limit }) {
  const inactiveSince = new Date();
  inactiveSince.setDate(inactiveSince.getDate() - Math.max(1, inactiveDays));

  const cooldownSince = new Date();
  cooldownSince.setHours(cooldownSince.getHours() - Math.max(1, cooldownHours));

  const recentChatUserIds = await Message.findAll({
    where: {
      isDeleted: false,
      created_at: { [Op.gte]: inactiveSince },
    },
    attributes: ['sender', 'receiver'],
    raw: true,
    limit: 20000,
  });

  const activeSet = new Set();
  for (const row of recentChatUserIds) {
    if (row.sender) activeSet.add(String(row.sender));
    if (row.receiver) activeSet.add(String(row.receiver));
  }

  const candidates = await User.findAll({
    where: {
      userType: 'regular',
      isActive: true,
      isAiCompanion: { [Op.or]: [false, null] },
      registrationComplete: true,
    },
    include: [{ model: Profile, as: 'profile', required: true }],
    attributes: ['id', 'email', 'settings', 'emailPreferences', 'createdAt'],
    order: [['updatedAt', 'ASC']],
    limit: Math.max(limit * 5, 100),
  });

  const picked = [];
  for (const user of candidates) {
    if (picked.length >= limit) break;
    if (activeSet.has(String(user.id))) continue;

    // Skip brand-new accounts (welcome wave still owns first traffic)
    const ageMs = Date.now() - new Date(user.createdAt).getTime();
    if (ageMs < inactiveDays * 24 * 60 * 60 * 1000) continue;

    const aiSettings =
      user.settings?.aiCompanions && typeof user.settings.aiCompanions === 'object'
        ? user.settings.aiCompanions
        : {};
    if (aiSettings.reengageOptOut === true) continue;
    if (aiSettings.lastReengageAt) {
      const last = new Date(aiSettings.lastReengageAt).getTime();
      if (Number.isFinite(last) && Date.now() - last < cooldownHours * 60 * 60 * 1000) {
        continue;
      }
    }

    // Prefer members who allow new-message emails (still message if unset/true)
    const prefs = user.emailPreferences || {};
    if (prefs.newMessages === false) continue;

    picked.push(user);
  }

  // Shuffle so the same users aren't always first
  return picked.sort(() => Math.random() - 0.5).slice(0, limit);
}

async function markReengaged(user) {
  const settings = { ...(user.settings || {}) };
  const aiCompanions = { ...(settings.aiCompanions || {}) };
  aiCompanions.lastReengageAt = new Date().toISOString();
  settings.aiCompanions = aiCompanions;
  user.settings = settings;
  user.changed('settings', true);
  await user.save();
}

export async function runAiCompanionReengageTick() {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false || site.aiCompanionReengageEnabled === false) {
    return { sent: 0, skipped: true };
  }

  const inactiveDays = Math.max(1, Number(site.aiCompanionReengageInactiveDays) || 2);
  const cooldownHours = Math.max(6, Number(site.aiCompanionReengageCooldownHours) || 48);
  const maxPerRun = Math.max(1, Number(site.aiCompanionReengageMaxPerRun) || 40);

  const members = await findInactiveMembers({
    inactiveDays,
    cooldownHours,
    limit: maxPerRun,
  });

  let sent = 0;
  for (const member of members) {
    try {
      const out = await sendReengageMessageToMember(member.id, ioRef);
      if (out?.message) {
        await markReengaged(member);
        sent += 1;
      }
    } catch (err) {
      console.error(`[AI reengage] member ${member.id}:`, err.message);
    }
  }

  if (sent > 0) {
    console.log(`✅ AI re-engage: sent ${sent} message(s) to inactive members`);
  }
  return { sent, considered: members.length };
}

/**
 * Cron: every 3 hours — nudge inactive members with AI chat + email.
 */
export function startAiCompanionReengageScheduler() {
  const expr = process.env.AI_COMPANION_REENGAGE_CRON || '25 */3 * * *';
  cron.schedule(expr, () => {
    runAiCompanionReengageTick().catch((err) =>
      console.error('[AI reengage] tick failed:', err.message)
    );
  });
  console.log(`✅ AI companion re-engage scheduler started (${expr})`);
}
