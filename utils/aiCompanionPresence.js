/**
 * Per-member AI companion presence.
 * Day 1 = first 24h after signup, Day 2 = next 24h, … Day 5, then the cycle repeats.
 * Offline-group companions (onlineDay null) always appear offline.
 * Active bots still reply regardless of displayed online/offline.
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

export function resolveCompanionOnlineForViewer({
  isAiCompanion,
  onlineDay,
  storedIsOnline,
  viewerCreatedAt,
}) {
  if (!isAiCompanion) return !!storedIsOnline;
  const day = companionOnlineDay(onlineDay);
  if (day == null) return false;
  return day === memberSignupDayNumber(viewerCreatedAt);
}
