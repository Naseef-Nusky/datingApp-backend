/**
 * Per-member AI companion presence helpers.
 * Display: active AI companions always appear online to members.
 * Day groups (onlineDay 1–5) prefer online-member day-campaign sends.
 * Offline group (onlineDay null) prefers the 2h-after-sign-out / signup offline-bot messages.
 */

export function memberSignupDayNumber(createdAt, now = Date.now()) {
  if (!createdAt) return 1;
  const started = new Date(createdAt).getTime();
  if (!Number.isFinite(started)) return 1;
  const days = Math.max(0, Math.floor((now - started) / (24 * 60 * 60 * 1000)));
  return (days % 5) + 1;
}

/** First 5 days after signup: 1–5. After that the outreach campaign ends. */
export function memberCampaignDayNumber(createdAt, now = Date.now()) {
  if (!createdAt) return 1;
  const started = new Date(createdAt).getTime();
  if (!Number.isFinite(started)) return 1;
  const days = Math.max(0, Math.floor((now - started) / (24 * 60 * 60 * 1000)));
  if (days >= 5) return null;
  return days + 1;
}

export function companionOnlineDay(onlineDay) {
  const day = Number(onlineDay);
  if (Number.isFinite(day) && day >= 1 && day <= 5) return day;
  return null;
}

/** Member-facing online badge. AI companions are always shown online; day groups are messaging-only. */
export function resolveCompanionOnlineForViewer({
  isAiCompanion,
  onlineDay: _onlineDay,
  storedIsOnline,
  viewerCreatedAt: _viewerCreatedAt,
}) {
  if (!isAiCompanion) return !!storedIsOnline;
  return true;
}
