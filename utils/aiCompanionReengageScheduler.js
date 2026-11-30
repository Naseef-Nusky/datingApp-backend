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
 * Members signed up at least minAccountDays ago, who have not *sent* a chat
 * message recently (AI inbound does not count as activity — keeps traffic going).
 * Respects per-user re-engage cooldown.
 */
async function findTrafficMembers({
  minAccountDays,
  inactiveDays,
  cooldownHours,
  limit,
}) {
  const minAgeMs = Math.max(1, minAccountDays) * 24 * 60 * 60 * 1000;
  const accountCutoff = new Date(Date.now() - minAgeMs);

  const inactiveSince = new Date();
  inactiveSince.setDate(inactiveSince.getDate() - Math.max(1, inactiveDays));

  // Only member-sent messages count as "active" (not AI → member traffic)
  const recentOutbound = await Message.findAll({
    where: {
      isDeleted: false,
      created_at: { [Op.gte]: inactiveSince },
    },
    attributes: ['sender'],
    raw: true,
    limit: 30000,
  });

  const recentlyMessagedOut = new Set(
    recentOutbound.map((r) => String(r.sender)).filter(Boolean)
  );

  const candidates = await User.findAll({
    where: {
      userType: 'regular',
      isActive: true,
      isAiCompanion: { [Op.or]: [false, null] },
      registrationComplete: true,
      createdAt: { [Op.lte]: accountCutoff },
    },
    include: [{ model: Profile, as: 'profile', required: true }],
    attributes: ['id', 'email', 'settings', 'emailPreferences', 'createdAt'],
    order: [['updatedAt', 'ASC']],
    limit: Math.max(limit * 8, 120),
  });

  const picked = [];
  for (const user of candidates) {
    if (picked.length >= limit) break;

    // Quiet members (no outbound chat in inactive window) — good traffic targets
    if (recentlyMessagedOut.has(String(user.id))) continue;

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

    const prefs = user.emailPreferences || {};
    if (prefs.newMessages === false) continue;

    picked.push(user);
  }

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

  const minAccountDays = Math.max(1, Number(site.aiCompanionReengageMinAccountDays) || 2);
  const inactiveDays = Math.max(1, Number(site.aiCompanionReengageInactiveDays) || 2);
  const cooldownHours = Math.max(6, Number(site.aiCompanionReengageCooldownHours) || 24);
  const maxPerRun = Math.max(1, Number(site.aiCompanionReengageMaxPerRun) || 40);

  const members = await findTrafficMembers({
    minAccountDays,
    inactiveDays,
    cooldownHours,
    limit: maxPerRun,
  });

  let sent = 0;
  let membersReached = 0;
  for (const member of members) {
    try {
      const out = await sendReengageMessageToMember(member.id, ioRef);
      const n = Array.isArray(out) ? out.filter((x) => x?.message).length : out?.message ? 1 : 0;
      if (n > 0) {
        await markReengaged(member);
        sent += n;
        membersReached += 1;
      }
    } catch (err) {
      console.error(`[AI reengage] member ${member.id}:`, err.message);
    }
  }

  if (sent > 0) {
    console.log(
      `✅ AI traffic re-engage: ${sent} msg(s) to ${membersReached} member(s) (account ≥${minAccountDays}d)`
    );
  }
  return { sent, membersReached, considered: members.length };
}

/**
 * Cron: every 3 hours — random AI chats to members 2+ days after signup (traffic).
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
