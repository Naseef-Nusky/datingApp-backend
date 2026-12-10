import { Op } from 'sequelize';
import {
  User,
  Profile,
  Message,
  Chat,
  GiftCatalog,
  AiCompanionPersona,
  AiGiftEvent,
} from '../models/index.js';
import { getSiteSettings } from './siteSettings.js';
import { USA_CITIES } from './aiCompanionProfileDefaults.js';
import { shouldLockReceivedChat } from './callAccess.js';

const CALL_REQUEST_PATTERNS =
  /\b(video\s*call|voice\s*call|call\s*me|facetime|face\s*time|can\s*we\s*call|phone\s*call|wanna\s*call|want\s*to\s*call|ring\s*me)\b/i;

const STOP_GIFT_PATTERNS =
  /\b(stop\s*(sending\s*)?(gift|present)s?|no\s*more\s*gifts?|don'?t\s*(want\s*)?gift\s*suggestions?)\b/i;

/** In-person meet / date asks — never agree; steer to chatting first. */
const MEET_REQUEST_PATTERNS = [
  /\b(meet\s*up|meet\s*(me|up|tomorrow|today|soon|this\s*week|next\s*week)|let'?s\s*meet|wanna\s*meet|want\s*to\s*meet|can\s*we\s*meet|we\s*should\s*meet|go\s*on\s*a\s*date|take\s*you\s*out|hang\s*out\s*in\s*person|see\s*you\s*in\s*person|coffee\s*date|dinner\s*date|come\s*over|come\s*see\s*me|visit\s*me|go\s*out\s*(with\s*me|together)|real\s*life\s*meet|grab\s*(a\s*)?(coffee|drink|dinner|lunch)|in\s*person)\b/i,
  /\b(coffee|dinner|drinks|lunch|date|hang\s*out)\b.{0,40}\b(tomorrow|tonight|today|this\s*week|weekend|with\s*me)\b/i,
  /\b(tomorrow|tonight|this\s*week|weekend)\b.{0,40}\b(coffee|dinner|drinks|lunch|date|meet|hang\s*out)\b/i,
];

function isMeetRequest(text) {
  const msg = String(text || '');
  return MEET_REQUEST_PATTERNS.some((re) => re.test(msg));
}

function meetFirstReply() {
  // Fallback only when OpenAI is unavailable — primary path is AI-generated.
  const replies = [
    `aw that's sweet, but let's get to know each other first before we go on a date 🙂`,
    `i'd rather get to know each other first before we meet, that cool?`,
    `haha slow down a bit, let's get to know each other first before we go on a date`,
    `i like chatting more first tbh, let's get to know each other before any dates`,
  ];
  return replies[Math.floor(Math.random() * replies.length)];
}

function meetDeferGuidanceBlock() {
  return `
MEET / DATE ASK (they want to meet IRL or go on a date):
- Do NOT agree to meet, set a time, pick a place, or say yes to tomorrow/tonight/this week.
- Warmly decline and say you want to get to know each other first before going on a date.
- Keep it casual and unique — vary your wording every time. One short text bubble.
- Invite them to keep chatting / ask a light follow-up so the convo continues.
- Never sound like a policy bot or copy a fixed script.`;
}

function getMemberAiSettings(user) {
  const settings = user?.settings && typeof user.settings === 'object' ? user.settings : {};
  return settings.aiCompanions && typeof settings.aiCompanions === 'object'
    ? settings.aiCompanions
    : {};
}

export async function isActiveAiCompanion(userId) {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'isAiCompanion', 'isActive', 'userType'],
    include: [{ model: AiCompanionPersona, as: 'aiPersona', required: false }],
  });
  if (!user?.isAiCompanion || !user.isActive) return null;
  if (user.aiPersona && user.aiPersona.isActive === false) return null;
  return user;
}

export async function loadCompanionContext(companionId) {
  return User.findByPk(companionId, {
    include: [
      { model: Profile, as: 'profile' },
      { model: AiCompanionPersona, as: 'aiPersona' },
    ],
  });
}

async function getRecentMessages(chatId, limit = 16) {
  if (!chatId) return [];
  const rows = await Message.findAll({
    where: { chatId, isDeleted: false },
    order: [['created_at', 'DESC']],
    limit,
    attributes: ['sender', 'receiver', 'content', 'messageType', 'created_at', 'attachments'],
  });
  return rows.reverse();
}

function humanizeDatingChat(text) {
  let s = String(text || '').trim();
  if (!s) return s;

  // Remove AI-looking dashes / formal punctuation
  s = s.replace(/[\u2014\u2013]/g, ', '); // em/en dash
  s = s.replace(/\s+-\s+/g, ', ');
  s = s.replace(/--+/g, ', ');

  // Soften common AI / bot phrases
  const swaps = [
    [/\bI hope this message finds you well\.?\s*/gi, ''],
    [/\bI'd be happy to (help|chat|assist)\b/gi, "wanna chat"],
    [/\bI'd love to (help|assist)\b/gi, "sure"],
    [/\bCertainly[!.,]?\s*/gi, ''],
    [/\bAbsolutely[!.,]?\s*/gi, 'yeah '],
    [/\bOf course[!.,]?\s*/gi, 'yeah '],
    [/\bIndeed[!.,]?\s*/gi, ''],
    [/\bFurthermore,?\s*/gi, ''],
    [/\bAdditionally,?\s*/gi, ''],
    [/\bIn conclusion,?\s*/gi, ''],
    [/\bAs an AI\b[^.!?]*[.!?]\s*/gi, ''],
    [/\bI'm an AI\b[^.!?]*[.!?]\s*/gi, ''],
    [/\bI am an AI\b[^.!?]*[.!?]\s*/gi, ''],
    [/\bas a language model\b[^.!?]*[.!?]\s*/gi, ''],
    [/\bI couldn't help but notice\b/gi, 'noticed'],
    [/\bDelve into\b/gi, 'talk about'],
    [/\bFeel free to\b/gi, 'you can'],
    [/\bDon't hesitate to\b/gi, 'just'],
    [/\bLet me know if (you need|there.?s) anything\b[^.!?]*[.!]?\s*/gi, ''],
    [/\bIt(?:'s| is) worth noting that\b/gi, ''],
    [/\bThat(?:'s| is) a great question\.?\s*/gi, 'haha '],
    [/\bI appreciate you (sharing|asking)\b/gi, 'nice'],
    [/\bHow can I (help|assist) you\??\s*/gi, "what's up?"],
  ];
  for (const [re, rep] of swaps) s = s.replace(re, rep);

  // Drop stiff quotes / labels models sometimes add
  s = s.replace(/^["'`]+|["'`]+$/g, '').replace(/^(Assistant|AI|Bot)\s*:\s*/i, '');

  s = s.replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();

  // Casual texting: lightly lowercase the first letter unless it looks like a name/I
  if (s.length > 1 && /^[A-Z][a-z]/.test(s) && !/^(I|I'm|Id|Ok|Lol|Haha)\b/.test(s)) {
    s = s.charAt(0).toLowerCase() + s.slice(1);
  }

  return s.slice(0, 280);
}

/** AI companions always present as USA-based (US city + USA), even if DB location drifts. */
function companionUsaPlace(profile) {
  const rawCity = String(profile?.location?.city || '').trim();
  const usaSet = new Set(USA_CITIES.map((c) => c.toLowerCase()));
  let city = 'New York';
  if (rawCity && usaSet.has(rawCity.toLowerCase())) {
    city = USA_CITIES.find((c) => c.toLowerCase() === rawCity.toLowerCase()) || rawCity;
  } else if (rawCity && !/^(the\s+)?(us|usa|united states|america)\b/i.test(rawCity) && !/[,\n/]/.test(rawCity)) {
    city = 'New York';
  }
  return { city, country: 'USA' };
}

/** Compact self facts so the model answers age/work/interests consistently. */
function formatCompanionSelfFacts(profile, city) {
  const lifestyle =
    profile?.lifestyle && typeof profile.lifestyle === 'object' && !Array.isArray(profile.lifestyle)
      ? profile.lifestyle
      : {};
  const interests = Array.isArray(profile?.interests)
    ? profile.interests.filter(Boolean).slice(0, 8)
    : [];
  const bits = [
    `Name: ${profile?.firstName || 'Alex'}`,
    `Lives: ${city}, USA (always — never another country)`,
    profile?.age != null ? `Age: ${profile.age}` : null,
    profile?.gender ? `Gender: ${profile.gender}` : null,
    lifestyle.work ? `Work: ${lifestyle.work}` : null,
    lifestyle.education ? `Education: ${lifestyle.education}` : null,
    lifestyle.height ? `Height: ${lifestyle.height}` : null,
    lifestyle.bodyType ? `Body: ${lifestyle.bodyType}` : null,
    lifestyle.eyes ? `Eyes: ${lifestyle.eyes}` : null,
    lifestyle.hair ? `Hair: ${lifestyle.hair}` : null,
    lifestyle.zodiac ? `Zodiac: ${lifestyle.zodiac}` : null,
    Array.isArray(lifestyle.languages) && lifestyle.languages.length
      ? `Languages: ${lifestyle.languages.join(', ')}`
      : 'Languages: English',
    lifestyle.drink ? `Drinks: ${lifestyle.drink}` : null,
    lifestyle.smoke ? `Smokes: ${lifestyle.smoke}` : null,
    lifestyle.relationship ? `Relationship: ${lifestyle.relationship}` : null,
    interests.length ? `Interests: ${interests.join(', ')}` : null,
    profile?.bio ? `Bio: ${String(profile.bio).slice(0, 160)}` : null,
  ].filter(Boolean);
  return bits.join('\n');
}

const LIFE_STORY_SHARE_RE =
  /\b(cheat(ed|ing)?|left me|passed away|died|widow|divorc|ex[- ]?(husband|wife|boyfriend|girlfriend)|heartbroken|trauma|abusive|broke my heart|lost (him|her|them)|betrayed)\b/i;

const LIFE_STORY_ANGLES = {
  woman: [
    'whether she ever lost a boyfriend or partner she really loved',
    'whether a partner ever cheated on her',
    'whether an ex husband or long term partner ever walked out on her',
  ],
  man: [
    'whether he ever lost a girlfriend or partner he really loved',
    'whether a partner ever cheated on him',
    'whether an ex wife or long term partner ever walked out on him',
  ],
  neutral: [
    'whether they ever lost a partner they really loved',
    'whether a partner ever cheated on them',
    'whether an ex or long term partner ever walked out on them',
  ],
};

function memberGenderBucket(memberProfile) {
  const g = String(memberProfile?.gender || '').toLowerCase();
  if (/\b(woman|female|girl|she|her)\b/.test(g) || g === 'f') return 'woman';
  if (/\b(man|male|boy|he|him)\b/.test(g) || g === 'm') return 'man';
  return 'neutral';
}

function memberAccountDays(member) {
  const created = member?.createdAt || member?.created_at;
  if (!created) return 0;
  const ms = Date.now() - new Date(created).getTime();
  return Math.max(0, Math.floor(ms / (24 * 3600000)));
}

function pickLifeStoryAngle(memberProfile, companionId) {
  const bucket = memberGenderBucket(memberProfile);
  const angles = LIFE_STORY_ANGLES[bucket] || LIFE_STORY_ANGLES.neutral;
  const seed = String(companionId || '')
    .split('')
    .reduce((n, ch) => n + ch.charCodeAt(0), 0);
  return angles[seed % angles.length];
}

function lifeStoryState(member, companionId) {
  const map = getMemberAiSettings(member).lifeStoryByCompanion || {};
  return map[companionId] && typeof map[companionId] === 'object' ? map[companionId] : null;
}

async function markLifeStoryPrompted(member, companionId, angle) {
  const settings = { ...(member.settings || {}) };
  const aiCompanions = { ...(settings.aiCompanions || {}) };
  const map = { ...(aiCompanions.lifeStoryByCompanion || {}) };
  map[companionId] = {
    ...(map[companionId] || {}),
    promptedAt: new Date().toISOString(),
    angle: angle || map[companionId]?.angle || null,
  };
  aiCompanions.lifeStoryByCompanion = map;
  settings.aiCompanions = aiCompanions;
  member.settings = settings;
  member.changed('settings', true);
  await member.save();
}

/**
 * After the member's first calendar day on the app, gently open a past-relationship
 * life-story topic once per companion (when rapport exists).
 */
async function resolveLifeStoryGuidance({ member, companion, memberMessage, messageCount }) {
  const companionId = companion.id;
  const accountDays = memberAccountDays(member);
  if (accountDays < 1) return { block: '', shouldMark: false, maxTokens: null };

  const existing = lifeStoryState(member, companionId);
  const memberShared = LIFE_STORY_SHARE_RE.test(String(memberMessage || ''));

  if (memberShared || existing?.sharedAt) {
    return {
      block: `
LIFE STORY MODE (they opened up):
- They may be sharing something heavy (loss, cheating, a partner who left). Lead with warmth and empathy.
- Keep it short and human. No therapist talk, no advice dump, no "have you tried".
- Never push for more details. If they change subject, follow them.
- Do NOT bring this up again later unless they do.`,
      shouldMark: false,
      maxTokens: 120,
    };
  }

  if (existing?.promptedAt) {
    return { block: '', shouldMark: false, maxTokens: null };
  }

  // Need a little rapport first (not the welcome wave)
  if (messageCount < 8) return { block: '', shouldMark: false, maxTokens: null };

  const angle = pickLifeStoryAngle(member.profile, companionId);
  return {
    block: `
SOFT LIFE STORY (member has been on the app more than 1 day — try once when it fits):
- After you answer their last message, if the vibe is calm and personal, gently ask ${angle}.
- Sound curious and caring, not nosy. One short question only. Example tone: "curious, have you ever been through something really hard with an ex?"
- Do NOT force it if they are joking, asking a practical question, or clearly not in the mood.
- Do NOT invent that YOU went through the same trauma.
- If they shut it down, drop it forever and keep chatting light.
- Never give medical/therapy advice. Never ask for money around this topic.`,
    shouldMark: true,
    angle,
    maxTokens: 110,
  };
}

function buildSystemPrompt(companion, memberProfile, lifeStoryBlock = '') {
  const persona = companion.aiPersona || {};
  const profile = companion.profile || {};
  const lengthHint =
    persona.messageLength === 'short'
      ? 'ONE short bubble, under 12 words.'
      : persona.messageLength === 'long'
        ? '1-2 short texts, max 35 words total.'
        : 'One short dating-app text. Max 20 words. Maybe one quick question.';
  const emojiHint =
    persona.emojiUse === 'none'
      ? 'No emojis.'
      : persona.emojiUse === 'frequent'
        ? 'Emoji ok if natural.'
        : 'At most one emoji.';

  const { city, country } = companionUsaPlace(profile);
  const selfFacts = formatCompanionSelfFacts(profile, city);

  return `You are ${profile.firstName || 'Alex'} texting on a dating app. You are a REAL person in this chat.
You live in ${city}, ${country}. Age ${profile.age ?? '20s'}. Gender ${profile.gender || 'unknown'}.

YOUR DETAILS (use these accurately — never invent a different city, country, age, job, or interests):
${selfFacts}

MOST IMPORTANT:
- Read the member's LAST message carefully
- ANSWER their question or react to what they said first using YOUR DETAILS when relevant
- Only then ask one short follow-up if it fits
- Do NOT ignore the question with a random topic change
- Stay consistent with YOUR DETAILS across the whole chat

HARD RULES:
- You are ALWAYS in the USA. Your home is ${city}, USA. If asked where you are from / live / based / hometown / country, say ${city}, USA (or "the US" / "USA"). NEVER claim another country or a city outside the USA.
- Always sound casual like iMessage / WhatsApp, never like ChatGPT
- Short texts only. No essays. No bullet points. No numbered lists
- Use everyday words: yeah, lol, haha, kinda, wanna, tbh
- Start lowercase often (hey / haha / oh nice)
- NO em dashes, NO en dashes, NO " - " dashes
- NO formal words: certainly, delighted, furthermore, assist, inquire, utilize
- NEVER say you are an AI, bot, assistant, or language model
- Never ask for money, banking, or to leave the app
- Keep it safe (18+)
- NEVER agree to meet in person, hang out IRL, or go on a date (tonight, tomorrow, this week, or anytime)
- If they ask to meet / go on a date / hang out in person, politely decline and say you want to get to know each other first before going on a date. Stay warm and open to keep chatting. Do NOT set a meetup time or place.
${lifeStoryBlock}

Your vibe:
${persona.characterBrief || profile.bio || 'Friendly, curious, easy to talk to.'}
Humour: ${persona.humourStyle || 'light'}
${persona.conversationHabits || 'Ask a simple follow-up.'}
${persona.systemPromptExtra || ''}

${lengthHint} ${emojiHint}

Chatting with ${memberProfile?.firstName || 'them'} (${memberProfile?.age ?? '?'}), interests: ${(memberProfile?.interests || []).slice(0, 6).join(', ') || 'unknown'}.

Output ONLY the text bubble. No quotes. No labels.`;
}

async function callOpenAiChat(systemPrompt, history, { maxTokens } = {}) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.map((m) => ({
      role: m.role,
      content: m.content,
    })),
  ];

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.OPENAI_AI_COMPANION_MODEL || 'gpt-4o-mini',
      temperature: 0.95,
      max_tokens: Math.max(90, parseInt(maxTokens, 10) || 90),
      messages,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('[AI Companion] OpenAI error:', res.status, errText.slice(0, 300));
    return null;
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  return text || null;
}

function fallbackReply(companion, memberMessage) {
  const msg = String(memberMessage || '').toLowerCase().trim();
  const humour = String(companion.aiPersona?.humourStyle || '').toLowerCase();
  const { city, country } = companionUsaPlace(companion.profile);
  const age = companion.profile?.age;
  const lifestyle =
    companion.profile?.lifestyle && typeof companion.profile.lifestyle === 'object'
      ? companion.profile.lifestyle
      : {};
  const interests = Array.isArray(companion.profile?.interests)
    ? companion.profile.interests.filter(Boolean)
    : [];
  const interest = interests[0] || 'music';

  // React to what they actually said (order matters — specific before generic)
  if (isMeetRequest(msg)) {
    return meetFirstReply();
  }
  if (/\b(where.*(from|live)|you from|are you from|which city|hometown|location|which country|what country)\b/.test(msg)) {
    return `I'm in ${city}, ${country}. you?`;
  }
  if (/\b(usa|united states|america|us)\b/.test(msg) && /\b(from|live|in|based)\b/.test(msg)) {
    return `yeah, ${city} area here in the US. where are you based?`;
  }
  if (/\b(how old|your age|age are you)\b/.test(msg) && age) {
    return `I'm ${age}. you?`;
  }
  if (/\b(what do you do|your job|where do you work|do you work)\b/.test(msg) && lifestyle.work) {
    return `I work as a ${String(lifestyle.work).toLowerCase()}. you?`;
  }
  if (/\b(how tall|your height|how high)\b/.test(msg) && lifestyle.height) {
    return `I'm about ${lifestyle.height}. you?`;
  }
  if (/\b(name)\b/.test(msg) && companion.profile?.firstName) {
    return `I'm ${companion.profile.firstName} 🙂 nice to meet you`;
  }
  if (/\b(hi|hey|hello|hii|yo)\b/.test(msg) && msg.length < 40) {
    const hellos = [
      `hey! how's your day going?`,
      `hi 🙂 what are you up to?`,
      `hey you, nice to meet you`,
      `hi! you free to chat a bit?`,
    ];
    return hellos[Math.floor(Math.random() * hellos.length)];
  }
  if (/\b(how are you|how's it going|how r u|are you ok|you ok)\b/.test(msg)) {
    return humour.includes('dry')
      ? `pretty good. you?`
      : `I'm good! just chatting. how about you?`;
  }
  if (/\b(what are you up to|wyd|what'?s up|whats up)\b/.test(msg)) {
    return `just chilling on my phone. you?`;
  }
  if (/\b(weekend|saturday|sunday)\b/.test(msg)) {
    return `weekends are my favorite. got any plans?`;
  }
  if (/\b(work|job|office)\b/.test(msg)) {
    return `work can be a lot. what do you do?`;
  }
  if (/\b(music|song|playlist)\b/.test(msg)) {
    return `oo music talk. what have you been playing lately?`;
  }
  if (/\b(travel|trip|vacation|holiday)\b/.test(msg)) {
    return `travel sounds amazing. where would you go next?`;
  }
  if (/\b(food|dinner|coffee|lunch)\b/.test(msg)) {
    return `now I'm hungry lol. what's your go to food?`;
  }
  if (/\b(football|soccer|sport|gym|workout)\b/.test(msg)) {
    return `nice, I'm into staying active too. you play a lot?`;
  }
  if (/\b(like|into|hobby|hobbies|interest)\b/.test(msg)) {
    return `I'm into ${String(interest).toLowerCase()}. what about you?`;
  }
  if (/\?/.test(msg)) {
    if (/\b(from|live|where|country)\b/.test(msg)) {
      return `I'm in ${city}, USA. you nearby?`;
    }
    return `haha fair question. for me it's ${String(interest).toLowerCase()} lately. you?`;
  }

  // Acknowledge their statement instead of ignoring it
  const snippet = msg.replace(/[^\w\s']/g, '').trim().split(/\s+/).slice(0, 6).join(' ');
  if (snippet.length > 2) {
    const options = [
      `oh nice, ${snippet}? tell me more`,
      `haha okay "${snippet}" sounds interesting. what's that like for you?`,
      `cool. so ${snippet} — how long have you been into that?`,
      `gotcha. what else are you into besides that?`,
    ];
    return options[Math.floor(Math.random() * options.length)];
  }

  const options = [
    `haha yeah I get that. what else is going on?`,
    `nice, tell me more`,
    `ok wait I'm curious now, what happened?`,
    `lol fair. so what are you usually into?`,
    `that sounds fun. how'd your day go?`,
  ];
  return options[Math.floor(Math.random() * options.length)];
}

export async function createCompanionOutboundMessage({
  companionId,
  memberId,
  content,
  attachments = null,
  io = null,
  messageType = 'text',
}) {
  let chat = await Chat.findOne({
    where: {
      [Op.or]: [
        { user1Id: companionId, user2Id: memberId },
        { user1Id: memberId, user2Id: companionId },
      ],
    },
  });
  if (!chat) {
    chat = await Chat.create({
      user1Id: companionId,
      user2Id: memberId,
      lastMessage: content,
      lastMessageAt: new Date(),
    });
  }

  const cleanContent = humanizeDatingChat(content);

  const message = await Message.create({
    chatId: chat.id,
    sender: companionId,
    receiver: memberId,
    content: cleanContent,
    messageType,
    attachments,
    creditsUsed: 0,
  });

  await chat.update({
    lastMessage: cleanContent?.slice(0, 200) || '[message]',
    lastMessageAt: new Date(),
  });
  if (chat.user1Id === memberId) await chat.increment('unreadCountUser1');
  else await chat.increment('unreadCountUser2');

  if (io) {
    const memberStr = String(memberId);
    const lockForMember = await shouldLockReceivedChat(memberId);
    let contentLocked = false;
    if (lockForMember) {
      const priorInbound = await Message.count({
        where: {
          chatId: chat.id,
          receiver: memberId,
          sender: { [Op.ne]: memberId },
          id: { [Op.ne]: message.id },
          messageType: { [Op.notIn]: ['email', 'intro', 'gift'] },
          isDeleted: { [Op.or]: [false, null] },
        },
      });
      contentLocked = priorInbound > 0;
    }
    io.to(`user-${memberStr}`).emit('new-message', {
      messageId: message.id,
      senderId: companionId,
      receiverId: memberId,
      content: cleanContent,
      messageType,
      chatId: chat.id,
      createdAt: message.createdAt,
      attachments,
      isAiCompanion: true,
      contentLocked,
      receivedChatLocked: contentLocked,
    });
    io.to(`user-${memberStr}`).emit('contact-update', {
      userId: companionId,
      chatId: chat.id,
    });
  }

  // Email + in-app notification (traffic / re-engagement)
  try {
    const companionUser = await User.findByPk(companionId, {
      include: [{ model: Profile, as: 'profile' }],
    });
    if (companionUser) {
      const { notifyNewMessage } = await import('./notificationService.js');
      await notifyNewMessage(memberId, companionUser, cleanContent, message.id);
    }
  } catch (notifyErr) {
    console.error('[AI Companion] notify email error:', notifyErr.message);
  }

  return { message, chat };
}

/** Total messages exchanged between member and companion (both sides). */
async function countMutualMessages(memberId, companionId) {
  return Message.count({
    where: {
      isDeleted: false,
      [Op.or]: [
        { sender: memberId, receiver: companionId },
        { sender: companionId, receiver: memberId },
      ],
    },
  });
}

/** Days since first mutual message (chat “active” age). */
async function mutualChatActiveDays(memberId, companionId) {
  const first = await Message.findOne({
    where: {
      isDeleted: false,
      [Op.or]: [
        { sender: memberId, receiver: companionId },
        { sender: companionId, receiver: memberId },
      ],
    },
    order: [['createdAt', 'ASC']],
    attributes: ['createdAt'],
  });
  if (!first?.createdAt) return 0;
  const ms = Date.now() - new Date(first.createdAt).getTime();
  return Math.floor(ms / (24 * 3600000));
}

export async function memberStoppedGiftSuggestions(memberId) {
  const user = await User.findByPk(memberId, { attributes: ['id', 'settings'] });
  return Boolean(getMemberAiSettings(user).stopGiftSuggestions);
}

export async function setMemberStopGiftSuggestions(memberId, stop = true) {
  const user = await User.findByPk(memberId);
  if (!user) return;
  const settings = { ...(user.settings || {}) };
  settings.aiCompanions = {
    ...(settings.aiCompanions || {}),
    stopGiftSuggestions: Boolean(stop),
  };
  user.settings = settings;
  user.changed('settings', true);
  await user.save();
  await AiGiftEvent.create({
    memberId,
    companionId: memberId,
    giftCatalogId: null,
    eventType: 'opt_out',
    meta: { stop },
  }).catch(() => {});
}

async function pickFavouriteGift(persona) {
  const ids = Array.isArray(persona?.favouriteGiftIds) ? persona.favouriteGiftIds.filter(Boolean) : [];
  const where = { isActive: true, type: { [Op.in]: ['virtual', 'both'] } };
  if (ids.length) {
    const fav = await GiftCatalog.findAll({
      where: { ...where, id: { [Op.in]: ids } },
      order: [['creditCost', 'DESC']],
      limit: 8,
    });
    if (fav.length) return fav[Math.floor(Math.random() * fav.length)];
  }
  const any = await GiftCatalog.findAll({
    where,
    order: [['creditCost', 'ASC']],
    limit: 20,
  });
  if (!any.length) return null;
  return any[Math.floor(Math.random() * any.length)];
}

export async function maybeSuggestGift({ companion, memberId, chatId, io }) {
  const persona = companion.aiPersona;
  if (!persona?.isActive) return null;
  if (await memberStoppedGiftSuggestions(memberId)) return null;

  const minMessages = Math.max(1, parseInt(persona.giftSuggestMinMessages, 10) || 50);
  const messageCount = await countMutualMessages(memberId, companion.id);
  if (messageCount < minMessages) return null;

  // Wait until the chat has been active at least N days (default 3)
  const minActiveDays = Math.max(0, parseInt(persona.giftSuggestMinActiveDays, 10) || 3);
  if (minActiveDays > 0) {
    const activeDays = await mutualChatActiveDays(memberId, companion.id);
    if (activeDays < minActiveDays) return null;
  }

  // Cooldown between suggestions (default 72h = 3 days)
  const minHours = Math.max(1, parseInt(persona.giftSuggestMinHours, 10) || 72);
  const recentSuggest = await AiGiftEvent.findOne({
    where: {
      memberId,
      companionId: companion.id,
      eventType: 'suggested',
      created_at: { [Op.gte]: new Date(Date.now() - minHours * 3600000) },
    },
  });
  if (recentSuggest) return null;

  const gift = await pickFavouriteGift(persona);
  if (!gift) return null;

  const creditCost = parseInt(gift.creditCost, 10) || 0;
  const content = `btw if you're into gifts, "${gift.name}" is kinda cute (${creditCost} credits). no pressure tho, just say if you want me to stop with gift ideas`;

  const attachments = {
    kind: 'gift_suggestion',
    giftId: gift.id,
    giftName: gift.name,
    creditCost,
    imageUrl: gift.imageUrl || null,
    dismissible: true,
  };

  const { message } = await createCompanionOutboundMessage({
    companionId: companion.id,
    memberId,
    content,
    attachments,
    io,
  });

  await AiGiftEvent.create({
    memberId,
    companionId: companion.id,
    giftCatalogId: gift.id,
    eventType: 'suggested',
    messageId: message.id,
    meta: { creditCost, chatId },
  });

  return message;
}

async function handleCallIntent({ companion, member, memberMessage, chatId, io, historyText }) {
  const memberId = member.id;
  const companionId = companion.id;
  const aiSettings = getMemberAiSettings(member);
  const callAskCount = Number(aiSettings.callAskCountByCompanion?.[companionId] || 0) + 1;

  const settings = { ...(member.settings || {}) };
  const aiCompanions = { ...(settings.aiCompanions || {}) };
  const map = { ...(aiCompanions.callAskCountByCompanion || {}) };
  map[companionId] = callAskCount;
  // Clear any old site-team callback offer so "yes" replies don't create staff tickets
  delete aiCompanions.pendingCallbackOffer;
  aiCompanions.callAskCountByCompanion = map;
  settings.aiCompanions = aiCompanions;
  member.settings = settings;
  member.changed('settings', true);
  await member.save();

  const replies =
    callAskCount <= 1
      ? [
          `I'd rather get to know you first 🙂 let's keep chatting for a bit`,
          `I'm more of a text first person. prefer to get to know you before any calls`,
        ]
      : [
          `still wanna get to know you more first. tell me something about you?`,
          `haha same answer — I prefer to get to know you first over text`,
          `calls can wait. I'd rather chat and get to know you first`,
        ];
  const reply = replies[Math.floor(Math.random() * replies.length)];

  return createCompanionOutboundMessage({
    companionId,
    memberId,
    content: reply,
    io,
  });
}

/** Legacy: site-team callback flow disabled — clear stale offers only. */
async function maybeAcceptCallback({ companion, member, memberMessage, io, historyText }) {
  const pending = getMemberAiSettings(member).pendingCallbackOffer;
  if (!pending || pending.companionId !== companion.id) return null;

  const settings = { ...(member.settings || {}) };
  const aiCompanions = { ...(settings.aiCompanions || {}) };
  delete aiCompanions.pendingCallbackOffer;
  settings.aiCompanions = aiCompanions;
  member.settings = settings;
  member.changed('settings', true);
  await member.save();
  return null;
}

/**
 * Main entry: after a member messages an AI companion.
 */
export async function handleMemberMessageToAiCompanion({
  companionId,
  memberId,
  memberMessage,
  chatId,
  io,
}) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return null;

  const companion = await loadCompanionContext(companionId);
  if (!companion?.isAiCompanion || !companion.isActive) return null;
  if (companion.aiPersona && companion.aiPersona.isActive === false) return null;

  const member = await User.findByPk(memberId, {
    include: [{ model: Profile, as: 'profile' }],
  });
  if (!member) return null;

  // Reply delay scales with member message length (short → faster, long → slower)
  const msgLen = String(memberMessage || '').trim().length;
  const typingMs = Math.min(14000, Math.max(3000, 2500 + msgLen * 75)) + Math.floor(Math.random() * 1500);
  await new Promise((r) => setTimeout(r, typingMs));

  if (STOP_GIFT_PATTERNS.test(memberMessage || '')) {
    await setMemberStopGiftSuggestions(memberId, true);
    return createCompanionOutboundMessage({
      companionId,
      memberId,
      content: `got it, no more gift ideas. we can just chat 🙂`,
      io,
    });
  }

  const recent = await getRecentMessages(chatId, 16);
  const historyText = recent
    .map((m) => `${m.sender === companionId ? 'Companion' : 'Member'}: ${m.content || ''}`)
    .join('\n');

  const accepted = await maybeAcceptCallback({
    companion,
    member,
    memberMessage,
    io,
    historyText,
  });
  if (accepted) return accepted;

  if (CALL_REQUEST_PATTERNS.test(memberMessage || '')) {
    return handleCallIntent({
      companion,
      member,
      memberMessage,
      chatId,
      io,
      historyText,
    });
  }

  const history = recent
    .filter((m) => m.content)
    .map((m) => ({
      role: m.sender === companionId ? 'assistant' : 'user',
      content: String(m.content).slice(0, 500),
    }));

  // Ensure the latest member message is always in the prompt history
  const lastUserContent = String(memberMessage || '').trim();
  if (
    lastUserContent &&
    (history.length === 0 ||
      history[history.length - 1].role !== 'user' ||
      history[history.length - 1].content !== lastUserContent.slice(0, 500))
  ) {
    history.push({ role: 'user', content: lastUserContent.slice(0, 500) });
  }

  const wantsMeet = isMeetRequest(memberMessage);
  let lifeStory = { block: '', shouldMark: false, maxTokens: null };
  try {
    const messageCount = await countMutualMessages(memberId, companionId);
    lifeStory = wantsMeet
      ? { block: '', shouldMark: false, maxTokens: 110 }
      : await resolveLifeStoryGuidance({
          member,
          companion,
          memberMessage,
          messageCount,
        });
    if (!wantsMeet && LIFE_STORY_SHARE_RE.test(lastUserContent)) {
      const settings = { ...(member.settings || {}) };
      const aiCompanions = { ...(settings.aiCompanions || {}) };
      const map = { ...(aiCompanions.lifeStoryByCompanion || {}) };
      map[companionId] = {
        ...(map[companionId] || {}),
        sharedAt: new Date().toISOString(),
      };
      aiCompanions.lifeStoryByCompanion = map;
      settings.aiCompanions = aiCompanions;
      member.settings = settings;
      member.changed('settings', true);
      await member.save();
    } else if (!wantsMeet && lifeStory.shouldMark) {
      await markLifeStoryPrompted(member, companionId, lifeStory.angle);
    }
  } catch (lifeStoryErr) {
    console.error('[AI Companion] life-story prep skipped:', lifeStoryErr?.message || lifeStoryErr);
    if (wantsMeet) lifeStory = { block: '', shouldMark: false, maxTokens: 110 };
  }

  const extraBlock = wantsMeet
    ? meetDeferGuidanceBlock()
    : lifeStory.block || '';
  const systemPrompt = buildSystemPrompt(companion, member.profile, extraBlock);
  let reply =
    (await callOpenAiChat(systemPrompt, history, {
      maxTokens: wantsMeet ? 110 : lifeStory.maxTokens,
    }).catch((err) => {
      console.error('[AI Companion] OpenAI call failed:', err?.message || err);
      return null;
    })) ||
    null;

  // If model still agrees to meet, one stronger AI retry (keep replies generative).
  const agreedToMeet =
    wantsMeet &&
    reply &&
    /\b(yes|yeah|yep|sure|ok|okay|absolutely|of course|i'?d love to|let'?s do it|see you (then|tomorrow|tonight)|meet (you )?(tomorrow|tonight|there)|i'?m free)\b/i.test(
      reply
    ) &&
    !/\b(get to know|know each other|before we (meet|go|date)|too soon|not yet|slow)\b/i.test(reply);

  if (agreedToMeet) {
    const retryPrompt = buildSystemPrompt(
      companion,
      member.profile,
      `${meetDeferGuidanceBlock()}
STRICT RETRY: Your last draft agreed to meet. Rewrite: decline warmly, say get to know each other first before a date. New wording.`
    );
    reply =
      (await callOpenAiChat(retryPrompt, history, { maxTokens: 110 }).catch(() => null)) || reply;
  }

  if (!reply) reply = wantsMeet ? meetFirstReply() : fallbackReply(companion, memberMessage);

  reply = humanizeDatingChat(
    String(reply || '')
      .replace(/^["']|["']$/g, '')
      .trim()
  );
  if (!reply) reply = wantsMeet ? meetFirstReply() : fallbackReply(companion, memberMessage);

  const outbound = await createCompanionOutboundMessage({
    companionId,
    memberId,
    content: reply,
    io,
  });

  // After normal reply, maybe suggest a gift (async, non-blocking failure)
  maybeSuggestGift({ companion, memberId, chatId, io }).catch((e) =>
    console.error('[AI Companion] gift suggest error:', e.message)
  );

  return outbound;
}

/**
 * When a member tries to call an AI companion via socket — intercept.
 */
export async function handleCallAttemptToAiCompanion({ callerId, companionId, callType, io }) {
  const companion = await isActiveAiCompanion(companionId);
  if (!companion) return false;

  const member = await User.findByPk(callerId, { include: [{ model: Profile, as: 'profile' }] });
  if (!member) return true;

  await handleCallIntent({
    companion: await loadCompanionContext(companionId),
    member,
    memberMessage: `${callType} call`,
    chatId: null,
    io,
    historyText: '',
  });
  return true;
}

function pickOne(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function interestHook(companion) {
  const interests = companion.profile?.interests;
  if (Array.isArray(interests) && interests.length) {
    return String(interests[Math.floor(Math.random() * interests.length)]).toLowerCase();
  }
  const brief = String(companion.aiPersona?.characterBrief || companion.profile?.bio || '');
  const m = brief.match(/\b(music|travel|food|coffee|hiking|books?|art|wine|fitness|gaming|sports?|cooking|movies?|festivals?|gardening)\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Persona-aware first message — jump straight into chat (no "welcome"). */
function buildWelcomeMessage(companion) {
  const name = companion.profile?.firstName || 'hey';
  const humour = String(companion.aiPersona?.humourStyle || 'warm').toLowerCase();
  const length = String(companion.aiPersona?.messageLength || 'medium').toLowerCase();
  const emojiUse = String(companion.aiPersona?.emojiUse || 'light').toLowerCase();
  const hook = interestHook(companion);
  const e = (s) => (emojiUse === 'none' ? '' : emojiUse === 'frequent' ? ` ${s}` : Math.random() > 0.45 ? ` ${s}` : '');

  const byHumour = {
    dry: [
      () => `${name} here. what's the story.`,
      () => `hi. i'm ${name}. not big on small talk — what are you into?`,
      () => `${name}. anything interesting about you.`,
    ],
    witty: [
      () => `well well — ${name} checking in. what dragged you here tonight?`,
      () => `hi, ${name}. algorithm put us here — what's your deal?`,
      () => `${name} here. if this is awkward, blame me — how's your day going?`,
    ],
    flirty: [
      () => `hey${e('😉')} ${name} here. how's your night looking?`,
      () => `hi stranger${e('✨')} i'm ${name}. tell me something fun about you.`,
      () => `${name} sliding in${e('😊')} what are you up to right now?`,
    ],
    playful: [
      () => `yoo it's ${name}${e('😄')} spill — day going okay?`,
      () => `hey hey${e('👋')} ${name} in the chat. what are you into?`,
      () => `${name} popping by${e('🙂')} how's it feeling over there?`,
    ],
    cheeky: [
      () => `kidding aside${e('😏')} i'm ${name}. hi — what are you up to?`,
      () => `${name} here. don't leave me hanging — say hi back.`,
      () => `hey you${e('😉')} ${name}. figure someone should make the first move.`,
    ],
    warm: [
      () => `hi, i'm ${name}${e('🙂')} how's your day going?`,
      () => `hey${e('💛')} ${name} here. nice to meet you — what are you up to?`,
      () => `hey${e('😊')} i'm ${name}. hope you're having a good one — anything on your mind?`,
    ],
    caring: [
      () => `hi love, it's ${name}${e('🙂')} how are you feeling today?`,
      () => `hey, i'm ${name}. i'm here if you want a friendly chat — how's your day?`,
      () => `${name} here${e('🌸')} anything on your mind tonight?`,
    ],
    thoughtful: [
      () => `hello — ${name} here. what's been on your mind lately?`,
      () => `hi, i'm ${name}. what are you hoping to find here?`,
      () => `${name}. how has your week been so far?`,
    ],
    sophisticated: [
      () => `hello, i'm ${name}. hope you're having a lovely evening — what brought you online?`,
      () => `${name} here. any favourite ${hook || 'topics'} you like talking about?`,
      () => `hi — ${name}. pleased to meet you. how has your day been?`,
    ],
    fun: [
      () => `heeey it's ${name}${e('🎉')} what's the vibe today?`,
      () => `${name} checking in${e('✨')} tell me something random.`,
      () => `hihi ${name} here${e('😄')} ready for good chat energy?`,
    ],
    shy: [
      () => `um hi... i'm ${name}${e('🙂')} thought i'd say hello. no pressure.`,
      () => `hey, ${name} here. a bit nervous messaging first — how are you?`,
      () => `hi${e('😊')} ${name}. just a quiet hello if you're around.`,
    ],
    professional: [
      () => `hi, i'm ${name}. how's your day going so far?`,
      () => `${name} here. figured i'd introduce myself — what are you looking for?`,
      () => `hello — ${name}. nice to meet you. what are you into?`,
    ],
    'laid-back': [
      () => `hey${e('🤙')} ${name} here. how's it going?`,
      () => `${name}. no rush — day treating you alright?`,
      () => `yo it's ${name}${e('🙂')} hang out whenever. what are you up to?`,
    ],
  };

  const pool = byHumour[humour] || byHumour.warm;
  let msg = pickOne(pool)();

  if (hook && !msg.toLowerCase().includes(hook) && Math.random() > 0.4) {
    const extras = {
      short: ` into ${hook}?`,
      medium: ` also — are you into ${hook} at all?`,
      long: ` by the way, i've been into ${hook} lately — you into that too, or something totally different?`,
    };
    msg = `${msg.replace(/\?$/, '')}${extras[length] || extras.medium}`;
  } else if (length === 'long' && msg.split(/\s+/).length < 18) {
    msg = `${msg} no rush to reply — just thought a friendly hello might be nice.`;
  } else if (length === 'short') {
    msg = msg
      .replace(/\s*—\s*/g, '. ')
      .replace(/\s+/g, ' ')
      .trim();
    const parts = msg.split(/(?<=[.!?])\s+/);
    if (parts.length > 2) msg = parts.slice(0, 2).join(' ');
  }

  return msg.trim();
}

async function pickWelcomeCompanions(newUserId, site) {
  const member = await User.findByPk(newUserId, {
    include: [{ model: Profile, as: 'profile' }],
  });
  if (!member?.profile || member.userType !== 'regular') return [];

  const seeking = member.profile.preferences?.seeking || member.profile.preferences?.lookingFor || null;
  let genderFilter = null;
  if (seeking === 'male' || seeking === 'men') genderFilter = 'male';
  if (seeking === 'female' || seeking === 'women') genderFilter = 'female';
  if (!genderFilter && member.profile.gender === 'male') genderFilter = 'female';
  if (!genderFilter && member.profile.gender === 'female') genderFilter = 'male';

  const companions = await User.findAll({
    where: { isAiCompanion: true, isActive: true, registrationComplete: true },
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
    limit: 30,
  });

  if (!companions.length) return [];

  const shuffled = companions.sort(() => Math.random() - 0.5);
  const max = Math.min(Number(site.aiCompanionWelcomeMax) || 10, shuffled.length);
  return shuffled.slice(0, max);
}

/**
 * Three-wave welcome timing (defaults):
 * - Wave 1: 3 msgs within 1 min
 * - Wave 2: 4 msgs within next 2 min
 * - Wave 3: 3 msgs within next 3 min
 */
function welcomeDelayMsForIndex(index, site) {
  const wave1Count = Math.max(0, Number(site.aiCompanionWelcomeWave1Count) || 3);
  const wave2Count = Math.max(0, Number(site.aiCompanionWelcomeWave2Count) || 4);
  const wave3Count = Math.max(0, Number(site.aiCompanionWelcomeWave3Count) || 3);
  const wave1WindowMs = Math.max(20_000, (Number(site.aiCompanionWelcomeWave1WindowMinutes) || 1) * 60 * 1000);
  const wave2WindowMs = Math.max(20_000, (Number(site.aiCompanionWelcomeWave2WindowMinutes) || 2) * 60 * 1000);
  const wave3WindowMs = Math.max(20_000, (Number(site.aiCompanionWelcomeWave3WindowMinutes) || 3) * 60 * 1000);

  if (index < wave1Count) {
    const slot = (index + 1) / (wave1Count + 1);
    const jitter = Math.floor(Math.random() * 8_000);
    return Math.max(5_000, Math.floor(slot * wave1WindowMs) + jitter);
  }

  if (index < wave1Count + wave2Count) {
    const i2 = index - wave1Count;
    const slot = (i2 + 1) / (Math.max(wave2Count, 1) + 1);
    const jitter = Math.floor(Math.random() * 10_000);
    return Math.floor(wave1WindowMs + slot * wave2WindowMs + jitter);
  }

  const i3 = index - wave1Count - wave2Count;
  const slot = (i3 + 1) / (Math.max(wave3Count, 1) + 1);
  const jitter = Math.floor(Math.random() * 12_000);
  return Math.floor(wave1WindowMs + wave2WindowMs + slot * wave3WindowMs + jitter);
}

/** Send all matching welcome messages immediately (used by tests / manual trigger). */
export async function sendWelcomeFromMatchingCompanions(newUserId, io = null) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return [];

  const chosen = await pickWelcomeCompanions(newUserId, site);
  const results = [];

  for (const c of chosen) {
    const out = await createCompanionOutboundMessage({
      companionId: c.id,
      memberId: newUserId,
      content: buildWelcomeMessage(c),
      io,
    });
    results.push(out);
  }
  return results;
}

/**
 * Schedule staggered welcome messages in three waves (default 10 total):
 * 3 within 1 min → 4 within next 2 min → 3 within next 3 min.
 * If the new member stays silent, schedule a second wave of different follow-ups.
 */
export async function scheduleWelcomeFromMatchingCompanions(newUserId, io = null) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false) return { scheduled: 0, delaysMs: [] };

  const wave1 = Math.max(0, Number(site.aiCompanionWelcomeWave1Count) || 3);
  const wave2 = Math.max(0, Number(site.aiCompanionWelcomeWave2Count) || 4);
  const wave3 = Math.max(0, Number(site.aiCompanionWelcomeWave3Count) || 3);
  const targetCount = Math.min(
    Number(site.aiCompanionWelcomeMax) || wave1 + wave2 + wave3,
    wave1 + wave2 + wave3
  );
  const chosen = await pickWelcomeCompanions(newUserId, {
    ...site,
    aiCompanionWelcomeMax: targetCount,
  });
  if (!chosen.length) return { scheduled: 0, delaysMs: [] };

  const delaysMs = [];

  chosen.forEach((c, i) => {
    const delayMs = welcomeDelayMsForIndex(i, site);
    delaysMs.push(delayMs);
    const name = c.profile?.firstName || 'Hey';
    const content = buildWelcomeMessage(c);

    setTimeout(() => {
      createCompanionOutboundMessage({
        companionId: c.id,
        memberId: newUserId,
        content,
        io,
      }).catch((err) =>
        console.error(`AI companion welcome (${name}):`, err.message)
      );
    }, delayMs);
  });

  // No-reply follow-ups: only if they never message back after the welcome waves.
  if (site.aiCompanionWelcomeFollowUpEnabled !== false) {
    const lastWelcomeMs = delaysMs.length ? Math.max(...delaysMs) : 0;
    const followDelayMin = Math.max(
      5,
      Number(site.aiCompanionWelcomeFollowUpDelayMinutes) || 25
    );
    const followAfterMs = lastWelcomeMs + followDelayMin * 60 * 1000;
    const companionIds = chosen.map((c) => c.id);
    setTimeout(() => {
      sendWelcomeFollowUpsIfNoReply(newUserId, {
        io,
        companionIds,
      }).catch((err) =>
        console.error('[AI Companion] welcome follow-up error:', err.message)
      );
    }, followAfterMs);
  }

  return { scheduled: chosen.length, delaysMs };
}

async function memberHasSentAnyChat(memberId) {
  const n = await Message.count({
    where: { sender: memberId, isDeleted: false },
  });
  return n > 0;
}

/** Distinct second-touch copy when a new signup ignores the first welcome. */
export function buildWelcomeFollowUpMessage(companion, variantIndex = 0) {
  const name = companion.profile?.firstName || 'hey';
  const humour = String(companion.aiPersona?.humourStyle || 'warm').toLowerCase();
  const hook = interestHook(companion);
  const pools = {
    dry: [
      () => `${name} again. still around, or did i miss you?`,
      () => `hi — ${name}. just circling back since chat went quiet.`,
      () => `${name} here. one more hello if you're free.`,
    ],
    witty: [
      () => `plot twist: ${name} again. this bubble lonely without you — say hi?`,
      () => `${name} checking in. did my first msg get lost in the void?`,
      () => `hey, ${name} back. i'll keep it short — still up for a chat?`,
    ],
    flirty: [
      () => `hey again${' 😉'} ${name} here. didn't want to leave you hanging.`,
      () => `${name} sneaking back in. free to say hi when you are?`,
      () => `missed your reply — ${name} again. how's your day looking now?`,
    ],
    playful: [
      () => `knock knock${' 😄'} ${name} again. you there?`,
      () => `hey hey — ${name} following up. don't leave me on read forever lol`,
      () => `${name} popping back. got a sec to chat?`,
    ],
    warm: [
      () => `hi again, it's ${name} 🙂 just following up — how are you?`,
      () => `hey from ${name}. thought i'd try once more in case you were busy.`,
      () => `${name} here again. would love to hear from you when you're free.`,
    ],
    caring: [
      () => `hi again, ${name} here. no pressure — just checking you got my hello.`,
      () => `${name} gently following up. hope your day's going okay.`,
      () => `hey love, ${name} again. here if you want a friendly chat.`,
    ],
  };
  const pool = pools[humour] || pools.warm;
  let msg = pool[Math.abs(variantIndex) % pool.length]();
  if (hook && Math.random() > 0.5) {
    msg = `${msg.replace(/\?$/, '')} — into ${hook} at all?`;
  }
  return msg.trim();
}

/**
 * If the new member never replied after welcome bots, each (or a capped set of)
 * companions that already messaged them sends a *different* follow-up.
 */
export async function sendWelcomeFollowUpsIfNoReply(
  memberId,
  { io = null, companionIds = null } = {}
) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false || site.aiCompanionWelcomeFollowUpEnabled === false) {
    return { sent: 0, skipped: true };
  }

  const member = await User.findByPk(memberId, {
    attributes: ['id', 'userType', 'settings', 'isActive'],
  });
  if (!member || member.userType !== 'regular' || !member.isActive) {
    return { sent: 0, skipped: true };
  }

  const aiSettings = getMemberAiSettings(member);
  if (aiSettings.welcomeFollowUpAt || aiSettings.reengageOptOut === true) {
    return { sent: 0, skipped: true, reason: 'already_followed_up_or_opt_out' };
  }

  if (await memberHasSentAnyChat(memberId)) {
    return { sent: 0, skipped: true, reason: 'member_replied' };
  }

  let ids = Array.isArray(companionIds) ? companionIds.filter(Boolean) : [];
  if (!ids.length) {
    const inbound = await Message.findAll({
      where: { receiver: memberId, isDeleted: false },
      attributes: ['sender'],
      raw: true,
      limit: 200,
    });
    ids = [...new Set(inbound.map((r) => r.sender).filter(Boolean))];
  }
  if (!ids.length) return { sent: 0, skipped: true, reason: 'no_prior_welcome' };

  const maxFollow = Math.max(1, Math.min(10, Number(site.aiCompanionWelcomeFollowUpMax) || 6));
  const companions = await User.findAll({
    where: {
      id: { [Op.in]: ids },
      isAiCompanion: true,
      isActive: true,
    },
    include: [
      { model: AiCompanionPersona, as: 'aiPersona', required: false },
      { model: Profile, as: 'profile', required: true },
    ],
  });

  const active = companions
    .filter((c) => c.aiPersona?.isActive !== false)
    .sort(() => Math.random() - 0.5)
    .slice(0, maxFollow);

  if (!active.length) return { sent: 0, skipped: true };

  const results = [];
  for (let i = 0; i < active.length; i += 1) {
    const companion = active[i];
    if (i > 0) {
      // Stagger so the inbox feels natural (15–40s between follow-ups)
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 15_000 + Math.floor(Math.random() * 25_000)));
    }
    const content = buildWelcomeFollowUpMessage(companion, i + Math.floor(Math.random() * 3));
    // eslint-disable-next-line no-await-in-loop
    const out = await createCompanionOutboundMessage({
      companionId: companion.id,
      memberId,
      content,
      io,
    });
    results.push(out);
  }

  const settings = { ...(member.settings || {}) };
  settings.aiCompanions = {
    ...(settings.aiCompanions || {}),
    welcomeFollowUpAt: new Date().toISOString(),
    welcomeFollowUpCount: results.filter((r) => r?.message).length,
  };
  member.settings = settings;
  member.changed('settings', true);
  await member.save();

  return { sent: results.filter((r) => r?.message).length, results };
}

/** Soft check-in copy for inactive members (re-engagement). */
export function buildReengageMessage(companion) {
  const name = companion.profile?.firstName || 'hey';
  const humour = String(companion.aiPersona?.humourStyle || 'warm').toLowerCase();
  const pools = {
    dry: [
      () => `${name}. been quiet around here. still around?`,
      () => `hi. ${name}. figured i'd ping you since chat went quiet.`,
    ],
    witty: [
      () => `${name} checking the pulse — inbox been lonely. how have you been?`,
      () => `well well, ${name} again. vanish act or just busy?`,
    ],
    flirty: [
      () => `hey${' 😉'} missed chatting with you. free for a little catch-up?`,
      () => `${name} here — thought of you and had to say hi again.`,
    ],
    playful: [
      () => `yoo ${name} 😄 where you been? drop me a line when you're free.`,
      () => `hey hey — ${name} popping back in. miss the banter?`,
    ],
    warm: [
      () => `hi, it's ${name} 🙂 just checking in — how are you doing?`,
      () => `hey from ${name}. hope you're well. would love to hear from you.`,
    ],
    caring: [
      () => `hi love, ${name} here. been thinking of you — everything okay?`,
      () => `${name} checking in gently. no pressure, just a hello.`,
    ],
  };
  const pool = pools[humour] || pools.warm;
  return pickOne(pool)();
}

/**
 * Send re-engagement message(s) from random AI companions (traffic / check-in).
 * Batch size from site settings — each is a different random AI.
 */
export async function sendReengageMessageToMember(memberId, io = null) {
  const site = await getSiteSettings();
  if (site.enableAiCompanions === false || site.aiCompanionReengageEnabled === false) {
    return [];
  }
  const batch = Math.max(1, Math.min(5, Number(site.aiCompanionReengageBatchSize) || 2));
  const chosen = await pickWelcomeCompanions(memberId, {
    ...site,
    aiCompanionWelcomeMax: batch,
  });
  if (!chosen.length) return [];

  const results = [];
  for (const companion of chosen) {
    const out = await createCompanionOutboundMessage({
      companionId: companion.id,
      memberId,
      content: buildReengageMessage(companion),
      io,
    });
    results.push(out);
  }
  return results;
}

export { CALL_REQUEST_PATTERNS };
