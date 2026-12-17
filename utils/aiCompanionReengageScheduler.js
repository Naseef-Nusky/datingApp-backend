import cron from 'node-cron';
import { Op } from 'sequelize';
import { User, Profile, Message } from '../models/index.js';
import { getSiteSettings } from './siteSettings.js';
import {
  sendReengageMessageToMember,
  sendWelcomeFollowUpsIfNoReply,
} from './aiCompanionService.js';
import { memberCampaignDayNumber } from './aiCompanionPresence.js';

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
    if (memberCampaignDayNumber(user.createdAt)) continue;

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
 * New signups who got welcome AI messages but never replied — durable follow-up
 * (covers cases where in-process setTimeout was lost on restart).
 */
export async function runWelcomeFollowUpTick() {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false || site.aiCompanionWelcomeFollowUpEnabled === false) {
    return { sent: 0, skipped: true };
  }

  const followDelayMin = Math.max(5, Number(site.aiCompanionWelcomeFollowUpDelayMinutes) || 25);
  const signupSince = new Date(Date.now() - 48 * 60 * 60 * 1000); // last 48h signups
  const welcomeSettledBefore = new Date(Date.now() - followDelayMin * 60 * 1000);

  const candidates = await User.findAll({
    where: {
      userType: 'regular',
      isActive: true,
      isAiCompanion: { [Op.or]: [false, null] },
      registrationComplete: true,
      createdAt: { [Op.gte]: signupSince, [Op.lte]: welcomeSettledBefore },
    },
    attributes: ['id', 'settings', 'createdAt'],
    order: [['createdAt', 'ASC']],
    limit: 60,
  });

  let membersReached = 0;
  let sent = 0;
  for (const member of candidates) {
    const aiSettings =
      member.settings?.aiCompanions && typeof member.settings.aiCompanions === 'object'
        ? member.settings.aiCompanions
        : {};
    if (aiSettings.welcomeFollowUpAt || aiSettings.reengageOptOut === true) continue;
    if (memberCampaignDayNumber(member.createdAt)) continue;

    try {
      const out = await sendWelcomeFollowUpsIfNoReply(member.id, { io: ioRef });
      if (out?.sent > 0) {
        membersReached += 1;
        sent += out.sent;
      }
    } catch (err) {
      console.error(`[AI welcome follow-up] member ${member.id}:`, err.message);
    }
  }

  if (sent > 0) {
    console.log(
      `✅ AI welcome follow-ups: ${sent} msg(s) to ${membersReached} silent new member(s)`
    );
  }
  return { sent, membersReached, considered: candidates.length };
}

/**
 * Cron: every 3 hours — random AI chats to members 2+ days after signup (traffic).
 * Also every 20 min — no-reply follow-ups for fresh signups.
 */
export function startAiCompanionReengageScheduler() {
  const expr = process.env.AI_COMPANION_REENGAGE_CRON || '25 */3 * * *';
  cron.schedule(expr, () => {
    runAiCompanionReengageTick().catch((err) =>
      console.error('[AI reengage] tick failed:', err.message)
    );
  });

  const followExpr = process.env.AI_COMPANION_WELCOME_FOLLOWUP_CRON || '7,27,47 * * * *';
  cron.schedule(followExpr, () => {
    runWelcomeFollowUpTick().catch((err) =>
      console.error('[AI welcome follow-up] tick failed:', err.message)
    );
  });

  console.log(`✅ AI companion re-engage scheduler started (${expr})`);
  console.log(`✅ AI welcome no-reply follow-up scheduler started (${followExpr})`);
}
