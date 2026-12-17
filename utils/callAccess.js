import { Op } from 'sequelize';
import User from '../models/User.js';
import Message from '../models/Message.js';
import { getCreditSettings, getChatMessageCost, getEmailSendCost, getMingleCost } from './creditSettings.js';

export function hasActiveSubscription(user) {
  if (!user) return false;
  const plan = user.subscriptionPlan;
  if (!plan || plan === 'free') return false;

  const now = new Date();
  if (user.subscriptionEndsAt) {
    return new Date(user.subscriptionEndsAt) > now;
  }
  const expires = user.subscriptionExpires;
  if (!expires) return true;
  return new Date(expires) > now;
}

/**
 * Free (non-subscribed) users may still send chat messages. Inbound replies
 * after the first free receive are blurred until upgrade — CRM: lockReceivedChatForFreeUsers.
 */
export async function shouldLockReceivedChat(userOrId) {
  const user =
    typeof userOrId === 'object' && userOrId?.id
      ? userOrId
      : await User.findByPk(userOrId, {
          attributes: [
            'id',
            'userType',
            'subscriptionPlan',
            'subscriptionExpires',
            'subscriptionEndsAt',
          ],
        });

  if (!user) return true;
  if (user.userType === 'streamer' || user.userType === 'talent') return false;

  try {
    const settings = await getCreditSettings();
    if (settings.lockReceivedChatForFreeUsers === false) return false;
  } catch (_) {
    /* default lock on */
  }

  return !hasActiveSubscription(user);
}

/** Placeholder so blurred bubbles still look like real messages. */
export function maskChatTextForBlur(text) {
  const len = Math.max(28, Math.min(String(text || '').length || 40, 140));
  return '█'.repeat(len);
}

export function getCallCostPerMinute(settings, callType) {
  const raw =
    callType === 'video' ? settings.videoCallPerMinute : settings.voiceCallPerMinute;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * @param {import('../models/User.js').default | string} userOrId
 * @param {'video'|'voice'} callType
 */
export async function checkCanStartCall(userOrId, callType) {
  const user =
    typeof userOrId === 'object' && userOrId?.id
      ? userOrId
      : await User.findByPk(userOrId, {
          attributes: [
            'id',
            'userType',
            'credits',
            'subscriptionPlan',
            'subscriptionExpires',
            'subscriptionEndsAt',
          ],
        });

  if (!user) {
    return { allowed: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (user.userType === 'streamer' || user.userType === 'talent') {
    return { allowed: true, waived: true, balance: user.credits || 0 };
  }

  const normalizedType = callType === 'voice' ? 'voice' : 'video';
  const settings = await getCreditSettings();
  const costPerMinute = getCallCostPerMinute(settings, normalizedType);

  if (costPerMinute <= 0) {
    return { allowed: true, costPerMinute: 0, balance: user.credits || 0 };
  }

  if (!hasActiveSubscription(user)) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_REQUIRED',
      message: 'Upgrade your plan to start video and audio calls.',
      costPerMinute,
      balance: user.credits || 0,
    };
  }

  const balance = user.credits || 0;
  if (balance < costPerMinute) {
    return {
      allowed: false,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Insufficient credits',
      required: costPerMinute,
      balance,
      costPerMinute,
    };
  }

  return { allowed: true, costPerMinute, balance };
}

async function loadUserForAccess(userOrId) {
  return typeof userOrId === 'object' && userOrId?.id
    ? userOrId
    : await User.findByPk(userOrId, {
        attributes: [
          'id',
          'userType',
          'credits',
          'subscriptionPlan',
          'subscriptionExpires',
          'subscriptionEndsAt',
        ],
      });
}

function isFreeTrialCountableMessage(row) {
  const json = typeof row?.toJSON === 'function' ? row.toJSON() : row || {};
  if (json.isIntroMessage) return false;
  const type = String(json.messageType || json.message_type || 'text').toLowerCase();
  if (type === 'email' || type === 'intro' || type === 'gift') return false;
  const text = String(json.content || json.message_text || '').toLowerCase();
  if (text.includes('added you to my contacts') || text.includes('removed you from my contacts')) {
    return false;
  }
  return true;
}

/**
 * Count chargeable chat messages this sender already sent to one profile.
 * Contact add/remove, intros, emails, and gifts do not consume the free trial.
 */
export async function countFreeTrialChatSends(senderId, receiverId) {
  if (!senderId || !receiverId) return 0;
  const rows = await Message.findAll({
    where: {
      sender: senderId,
      receiver: receiverId,
      messageType: { [Op.notIn]: ['email', 'intro', 'gift'] },
    },
    attributes: ['id', 'content', 'messageType', 'isIntroMessage'],
  });
  return rows.filter((row) => isFreeTrialCountableMessage(row)).length;
}

/**
 * @param {import('../models/User.js').default | string} userOrId
 * @param {{ receiverId?: string, waiveSubscription?: boolean, forOpen?: boolean } } [options]
 *        waiveSubscription — e.g. messaging an AI companion (engagement); credits still apply when cost > 0
 *        forOpen — allow free users to open/read a chat after the one free send is used
 *
 * Free (non-subscribed) users may send one chat message per profile at 0 credits
 * while CRM allowFreeUserChatSend is on. Later sends to that profile require upgrade.
 * First inbound reply is free to read; later inbound replies blur when lockReceivedChatForFreeUsers is on.
 */
export async function checkCanSendChat(userOrId, options = {}) {
  const user = await loadUserForAccess(userOrId);
  if (!user) {
    return { allowed: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (user.userType === 'streamer' || user.userType === 'talent') {
    return { allowed: true, waived: true, balance: user.credits || 0 };
  }

  let waiveSubscription = Boolean(options.waiveSubscription);
  if (!waiveSubscription && options.receiverId) {
    try {
      const receiver = await User.findByPk(options.receiverId, {
        attributes: ['id', 'isAiCompanion', 'userType'],
      });
      if (receiver?.isAiCompanion) waiveSubscription = true;
    } catch {
      /* ignore */
    }
  }

  const settings = await getCreditSettings();
  const costPerMessage = await getChatMessageCost();
  const subscribed = hasActiveSubscription(user);
  const allowFreeSend = settings.allowFreeUserChatSend !== false;
  const receivedChatLocked = settings.lockReceivedChatForFreeUsers !== false;

  // Free users: one 0-credit message per profile when CRM free-chat is on.
  if (!subscribed && allowFreeSend && costPerMessage > 0) {
    const freeTrialBase = {
      balance: user.credits || 0,
      receivedChatLocked,
      subscriptionWaived: waiveSubscription,
    };

    if (!options.receiverId) {
      return {
        allowed: true,
        costPerMessage: 0,
        freeTrialSend: true,
        ...freeTrialBase,
      };
    }

    const sentCount = await countFreeTrialChatSends(user.id, options.receiverId);
    if (sentCount >= 1) {
      if (options.forOpen) {
        return {
          allowed: true,
          costPerMessage,
          freeTrialSend: false,
          freeTrialUsed: true,
          ...freeTrialBase,
        };
      }
      return {
        allowed: false,
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'Upgrade your plan to send more than one message to this profile.',
        costPerMessage,
        freeTrialUsed: true,
        ...freeTrialBase,
      };
    }

    return {
      allowed: true,
      costPerMessage: 0,
      freeTrialSend: true,
      freeTrialUsed: false,
      ...freeTrialBase,
    };
  }

  if (costPerMessage <= 0) {
    return {
      allowed: true,
      costPerMessage: 0,
      balance: user.credits || 0,
      subscriptionWaived: waiveSubscription,
    };
  }

  if (!waiveSubscription && !subscribed) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_REQUIRED',
      message: 'Upgrade your plan to send chat messages.',
      costPerMessage,
      balance: user.credits || 0,
    };
  }

  const balance = user.credits || 0;
  if (balance < costPerMessage) {
    return {
      allowed: false,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Insufficient credits',
      required: costPerMessage,
      balance,
      costPerMessage,
    };
  }

  return { allowed: true, costPerMessage, balance, subscriptionWaived: waiveSubscription };
}

/**
 * @param {import('../models/User.js').default | string} userOrId
 */
export async function checkCanSendEmail(userOrId) {
  const user = await loadUserForAccess(userOrId);
  if (!user) {
    return { allowed: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (user.userType === 'streamer' || user.userType === 'talent') {
    return { allowed: true, waived: true, balance: user.credits || 0 };
  }

  const emailCost = await getEmailSendCost();
  if (emailCost <= 0) {
    return { allowed: true, emailCost: 0, balance: user.credits || 0 };
  }

  if (!hasActiveSubscription(user)) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_REQUIRED',
      message: 'Upgrade your plan to send emails.',
      emailCost,
      balance: user.credits || 0,
    };
  }

  const balance = user.credits || 0;
  if (balance < emailCost) {
    return {
      allowed: false,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Insufficient credits',
      required: emailCost,
      balance,
      emailCost,
    };
  }

  return { allowed: true, emailCost, balance };
}

/**
 * @param {import('../models/User.js').default | string} userOrId
 */
export async function checkCanSendMingle(userOrId) {
  const user = await loadUserForAccess(userOrId);
  if (!user) {
    return { allowed: false, code: 'USER_NOT_FOUND', message: 'User not found' };
  }

  if (user.userType === 'streamer' || user.userType === 'talent') {
    return { allowed: true, waived: true, balance: user.credits || 0 };
  }

  const mingleCost = await getMingleCost();
  if (mingleCost <= 0) {
    return { allowed: true, mingleCost: 0, balance: user.credits || 0 };
  }

  if (!hasActiveSubscription(user)) {
    return {
      allowed: false,
      code: 'SUBSCRIPTION_REQUIRED',
      message: 'Upgrade your plan to use Let\'s Mingle.',
      mingleCost,
      balance: user.credits || 0,
    };
  }

  const balance = user.credits || 0;
  if (balance < mingleCost) {
    return {
      allowed: false,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Insufficient credits',
      required: mingleCost,
      balance,
      mingleCost,
    };
  }

  return { allowed: true, mingleCost, balance };
}
