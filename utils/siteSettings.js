import SystemSetting from '../models/SystemSetting.js';

const SETTINGS_KEY = 'site.settings';

export const DEFAULT_SITE_SETTINGS = {
  siteName: 'Vantage Dating',
  maintenanceMode: false,
  allowRegistrations: true,
  maxUploadSize: 10,
  enableNotifications: true,
  maintenanceMessage: '',
  /** After a new member registers, queue an email from a random streamer ("ready to chat"). */
  enableNewUserStreamerEmail: true,
  /** Minutes to wait before sending (default 2). */
  newUserStreamerEmailDelayMinutes: 60,
  /** AI companion chatbot profiles (auto-reply, welcome, gift tips). */
  enableAiCompanions: true,
  /** Max AI companions that may welcome a new user (wave1 + wave2 + wave3). */
  aiCompanionWelcomeMax: 10,
  /** First wave: msgs within first window (default 3 within 1 min). */
  aiCompanionWelcomeWave1Count: 3,
  aiCompanionWelcomeWave1WindowMinutes: 1,
  /** Second wave: msgs within next window (default 4 within next 2 min). */
  aiCompanionWelcomeWave2Count: 4,
  aiCompanionWelcomeWave2WindowMinutes: 2,
  /** Third wave: msgs within next window (default 3 within next 3 min). */
  aiCompanionWelcomeWave3Count: 3,
  aiCompanionWelcomeWave3WindowMinutes: 3,
  /**
   * If a new signup never replies to welcome bots, send a second wave of
   * different follow-up messages to boost engagement.
   */
  aiCompanionWelcomeFollowUpEnabled: true,
  /** Minutes after the last welcome wave before follow-ups (if still silent). */
  aiCompanionWelcomeFollowUpDelayMinutes: 25,
  /** Max different AI companions that may send a no-reply follow-up. */
  aiCompanionWelcomeFollowUpMax: 6,
  /** After signup, keep sending random AI chats for traffic (members 2+ days old). */
  aiCompanionReengageEnabled: true,
  /** Only target accounts at least this many days old (welcome wave owns day 0–1). */
  aiCompanionReengageMinAccountDays: 2,
  /** No member-sent chat in this many days → eligible for AI traffic msgs. */
  aiCompanionReengageInactiveDays: 2,
  /** Hours between AI traffic batches per member. */
  aiCompanionReengageCooldownHours: 24,
  /** Max members processed per cron tick. */
  aiCompanionReengageMaxPerRun: 40,
  /** How many different random AIs message each member per tick. */
  aiCompanionReengageBatchSize: 2,
};

let cache = { value: null, at: 0 };
const TTL_MS = 3000;

export const invalidateSiteSettingsCache = () => {
  cache = { value: null, at: 0 };
};

/**
 * Site-wide flags (maintenance, registration, etc.). Cached briefly to limit DB reads.
 */
export const getSiteSettings = async () => {
  const now = Date.now();
  if (cache.value && now - cache.at < TTL_MS) {
    return cache.value;
  }
  try {
    const row = await SystemSetting.findOne({ where: { key: SETTINGS_KEY } });
    const merged = {
      ...DEFAULT_SITE_SETTINGS,
      ...(row?.value && typeof row.value === 'object' ? row.value : {}),
    };
    delete merged.requireEmailVerification;
    cache = { value: merged, at: now };
    return merged;
  } catch (e) {
    console.error('getSiteSettings error:', e.message);
    return { ...DEFAULT_SITE_SETTINGS };
  }
};

export const updateSiteSettings = async (partial) => {
  const current = await getSiteSettings();
  const merged = {
    ...current,
    ...partial,
  };
  delete merged.requireEmailVerification;
  await SystemSetting.upsert({
    key: SETTINGS_KEY,
    value: merged,
  });
  invalidateSiteSettingsCache();
  return merged;
};
