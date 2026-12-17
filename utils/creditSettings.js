import SystemSetting from '../models/SystemSetting.js';
import { normalizeRefillPackOffer } from './refillOfferCalc.js';

const SETTINGS_KEY = 'credit.settings';
export const CREDITS_CATALOG_VERSION = 2;

// Default subscription modal (Upgrade modal) – editable from CRM
const DEFAULT_SUBSCRIPTION_MODAL = {
  subscriptionModalTitle: 'Real chemistry starts with a conversation',
  subscriptionStep1Title: 'Get to know someone new or pick up where you left off with a monthly credit pack from Vantage Dating.',
  subscriptionStep2Title: 'Get to know each other better',
  subscriptionPacks: [
    { plan: 'basic', creditsLabel: '150 Credits/Mo', price: '18.75', perDay: '0.63', featuredNote: '150 credits per month' },
    { plan: 'premium', creditsLabel: '600 Credits/Mo', price: '126.00', perDay: '4.00' },
    { plan: 'vip', creditsLabel: '1500 Credits/Mo', price: '285.00', perDay: '9.10' },
  ],
  subscriptionBonuses: [
    { iconType: 'paperplane', iconBg: 'bg-vantage-purple', bold: 'Make the first move', rest: 'Spot someone you’d like to get to know? Send a message and see where it leads.' },
    { iconType: 'comment', iconBg: 'bg-vantage-purple', bold: 'Go beyond small talk', rest: 'Find out what you have in common and see if there’s a spark.' },
    { iconType: 'infinity', iconBg: 'bg-vantage-purple', bold: 'Pick up where you left off', rest: 'Keep your messages together so it’s easy to find a conversation and jump back in.' },
    { iconType: 'coins', iconBg: 'bg-vantage-purple', bold: 'Use your credits your way', rest: 'Keep chatting, send a virtual gift, or take the conversation to a video call.' },
    { iconType: 'wallet', iconBg: 'bg-vantage-purple', bold: 'Top up whenever you like', rest: 'If you need more credits, you can buy another pack whenever you’re ready.' },
  ],
  subscriptionCostLinkText: 'View credit costs',
  subscriptionDisclaimer: 'This is a recurring monthly subscription. You can cancel anytime in your profile settings.',
};

// Default one-time refill credit packs (refill popup) – editable from CRM
export const DEFAULT_REFILL_PACKS = [
  { id: 'p20', credits: 20, price: 12, saveLabel: '', offPercent: 25, offLabel: '25% OFF', wasPrice: '16.00', badge: '', imageUrl: '' },
  { id: 'p60', credits: 60, price: 33, saveLabel: '', offPercent: 25, offLabel: '25% OFF', wasPrice: '44.00', badge: '', imageUrl: '' },
  { id: 'p175', credits: 175, price: 86, saveLabel: '', offPercent: 25, offLabel: '25% OFF', wasPrice: '114.67', badge: 'POPULAR', imageUrl: '' },
  { id: 'p420', credits: 420, price: 194, saveLabel: '', offPercent: 25, offLabel: '25% OFF', wasPrice: '258.67', badge: '', imageUrl: '' },
  { id: 'p1000', credits: 1000, price: 425, saveLabel: '', offPercent: 25, offLabel: '25% OFF', wasPrice: '566.67', badge: 'BEST VALUE', imageUrl: '' },
];

// Default credit configuration used when no CRM settings are stored yet
export const DEFAULT_CREDIT_SETTINGS = {
  // Cost per regular chat message (text / media) in credits
  chatMessage: 0,
  // Cost to send one email (in-app email composer) in credits
  emailSendCredits: 0,
  // Cost per Let's Mingle action (one broadcast to matching profiles)
  mingleCredits: 0,
  // Cost per started minute of voice call in credits
  voiceCallPerMinute: 0,
  // Cost per started minute of video call in credits
  videoCallPerMinute: 0,
  // Cost to view one photo attachment in email (unlock)
  photoViewCredits: 15,
  // Cost to view one video attachment in email (unlock)
  videoViewCredits: 15,
  // Cost to listen to one voice message attachment in email (unlock)
  voiceMessageCredits: 10,
  // Credits required in last 30 days to qualify for or renew VIP (used for all users including existing VIP)
  vipCreditsRequired: 160,
  // Free (non-subscribed) users can send one chat message per profile at 0 credit cost
  allowFreeUserChatSend: true,
  // Free users: inbound chat messages are blurred until they upgrade
  lockReceivedChatForFreeUsers: true,
  // One-time refill credit packs for refill popup
  refillPacks: DEFAULT_REFILL_PACKS,
  creditsCatalogVersion: CREDITS_CATALOG_VERSION,
  creditsOfferEnabled: false,
  creditsOfferButtonText: '',
  creditsOfferShowTimer: false,
  creditsOfferEndsAt: '',
  ...DEFAULT_SUBSCRIPTION_MODAL,
};

function perDayForPack(pack) {
  if (pack?.perDay) return String(pack.perDay);
  const fallback = DEFAULT_SUBSCRIPTION_MODAL.subscriptionPacks.find(
    (item) => item.plan === pack?.plan && String(item.price) === String(pack?.price)
  );
  if (fallback?.perDay) return fallback.perDay;
  const price = Number(String(pack?.price ?? '').replace(/[^0-9.]/g, ''));
  if (Number.isFinite(price) && price > 0) return (price / 30).toFixed(2);
  return '';
}

function withPackDailyPrices(settings) {
  const packs = Array.isArray(settings.subscriptionPacks)
    ? settings.subscriptionPacks
    : DEFAULT_SUBSCRIPTION_MODAL.subscriptionPacks;
  return {
    ...settings,
    subscriptionPacks: packs.map((pack) => ({
      ...pack,
      perDay: perDayForPack(pack),
    })),
  };
}

function withRefillOfferLabels(settings) {
  const packs = Array.isArray(settings.refillPacks) ? settings.refillPacks : DEFAULT_REFILL_PACKS;
  return {
    ...settings,
    refillPacks: packs.map((pack) => normalizeRefillPackOffer(pack)),
  };
}

const BONUS_ICON_FALLBACKS = ['paperplane', 'comment', 'infinity', 'coins', 'wallet'];

function withUniqueBonusIcons(settings) {
  const bonuses = Array.isArray(settings.subscriptionBonuses)
    ? settings.subscriptionBonuses
    : DEFAULT_SUBSCRIPTION_MODAL.subscriptionBonuses;
  const seen = new Set();
  return {
    ...settings,
    subscriptionBonuses: bonuses.map((item, idx) => {
      let iconType = String(item?.iconType || BONUS_ICON_FALLBACKS[idx] || 'wallet');
      if (iconType === 'coins' && /top up/i.test(String(item?.bold || ''))) {
        iconType = 'wallet';
      }
      if (seen.has(iconType)) {
        iconType = BONUS_ICON_FALLBACKS.find((candidate) => !seen.has(candidate)) || 'wallet';
      }
      seen.add(iconType);
      return { ...item, iconType };
    }),
  };
}

function withCreditCatalog(settings) {
  return withUniqueBonusIcons(withRefillOfferLabels(withPackDailyPrices(settings)));
}

export const getCreditSettings = async () => {
  try {
    const setting = await SystemSetting.findOne({ where: { key: SETTINGS_KEY } });
    if (!setting || !setting.value || typeof setting.value !== 'object') {
      return withCreditCatalog({ ...DEFAULT_CREDIT_SETTINGS });
    }
    const stored = setting.value;
    const merged = {
      ...DEFAULT_CREDIT_SETTINGS,
      ...stored,
    };
    if (Number(stored.creditsCatalogVersion) >= CREDITS_CATALOG_VERSION) {
      return withCreditCatalog(merged);
    }
    return withCreditCatalog({
      ...merged,
      ...DEFAULT_SUBSCRIPTION_MODAL,
      refillPacks: DEFAULT_REFILL_PACKS,
      creditsCatalogVersion: CREDITS_CATALOG_VERSION,
    });
  } catch (error) {
    console.error('Error loading credit settings, using defaults:', error.message);
    return withCreditCatalog({ ...DEFAULT_CREDIT_SETTINGS });
  }
};

export const getEmailSendCost = async () => {
  try {
    const settings = await getCreditSettings();
    const cost = parseInt(settings.emailSendCredits, 10);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch (error) {
    console.error('Error getting email send credit cost:', error.message);
    return 0;
  }
};

export const getChatMessageCost = async () => {
  try {
    const settings = await getCreditSettings();
    const cost = parseInt(settings.chatMessage, 10);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch (error) {
    console.error('Error getting chat message credit cost:', error.message);
    return 0;
  }
};

export const getMingleCost = async () => {
  try {
    const settings = await getCreditSettings();
    const cost = parseInt(settings.mingleCredits, 10);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch (error) {
    console.error('Error getting mingle credit cost:', error.message);
    return 0;
  }
};

export const updateCreditSettings = async (partialSettings) => {
  const current = await getCreditSettings();
  const merged = withCreditCatalog({
    ...current,
    ...partialSettings,
    creditsCatalogVersion: CREDITS_CATALOG_VERSION,
  });

  await SystemSetting.upsert({
    key: SETTINGS_KEY,
    value: merged,
  });

  return merged;
};

