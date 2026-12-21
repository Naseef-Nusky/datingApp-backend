import express from 'express';
import { Op } from 'sequelize';
import Chat from '../models/Chat.js';
import Message from '../models/Message.js';
import ChatRequest from '../models/ChatRequest.js';
import CallRequest from '../models/CallRequest.js';
import User from '../models/User.js';
import Profile from '../models/Profile.js';
import Match from '../models/Match.js';
import CreditTransaction from '../models/CreditTransaction.js';
import Notification from '../models/Notification.js';
import Block from '../models/Block.js';
import { protect } from '../middleware/auth.js';
import multer from 'multer';
import { uploadToSpaces } from '../utils/spacesUpload.js';
import { sendEmail as sendSmtpEmail, sendAddedToContactsEmail } from '../utils/emailService.js';
import { sendEmail as sendGridEmail, getMessageNotificationTemplate } from '../utils/sendgridService.js';
import { notifyNewMessage } from '../utils/notificationService.js';
import { getCreditSettings, getEmailSendCost, getMingleCost } from '../utils/creditSettings.js';
import {
  checkCanSendChat,
  checkCanSendEmail,
  checkCanSendMingle,
  shouldLockReceivedChat,
} from '../utils/callAccess.js';
import { updateUserSpendAndVip } from '../utils/vip.js';
import { checkFreeToFreeRestriction } from '../utils/userCompliance.js';
import { isDummyUserEmail } from '../utils/dummyUser.js';
import { recordChatEngagement } from '../utils/engagementTracking.js';
import { getEmailFrontendUrl, getFrontendUrl } from '../utils/frontendUrl.js';
import { getSiteSettings } from '../utils/siteSettings.js';

const router = express.Router();

// Configure multer for memory storage
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const ext = (file.originalname || '').toLowerCase().match(/\.[^.]+$/)?.[0] || '';
    const audioExts = ['.m4a', '.mp4', '.webm', '.mp3', '.aac', '.wav', '.ogg', '.caf'];

    if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
      cb(null, true);
    } else if (
      (mime === 'application/octet-stream' || mime === '') &&
      audioExts.includes(ext)
    ) {
      cb(null, true);
    } else {
      cb(new Error('Only image, video, and audio files are allowed'), false);
    }
  },
});

// Helper to get current chat message credit cost (managed via CRM)
const getChatMessageCost = async () => {
  try {
    const settings = await getCreditSettings();
    return settings.chatMessage || 0;
  } catch (error) {
    console.error('Error getting chat message credit cost:', error.message);
    return 0;
  }
};

const CHAT_MEDIA_TYPES = new Set(['image', 'photo', 'video', 'voice', 'audio']);

function isChatMediaType(type) {
  return CHAT_MEDIA_TYPES.has(String(type || '').toLowerCase());
}

function normalizeChatMediaType(type) {
  const t = String(type || '').toLowerCase();
  if (t === 'photo') return 'image';
  if (t === 'audio') return 'voice';
  return t;
}

function chatMediaUnlockDesc(messageId) {
  return `chat_media:${messageId}`;
}

function getChatMediaViewCost(messageType, creditSettings) {
  const t = normalizeChatMediaType(messageType);
  if (t === 'voice') return creditSettings.voiceMessageCredits ?? 10;
  if (t === 'video') return creditSettings.videoViewCredits ?? creditSettings.photoViewCredits ?? 15;
  return creditSettings.photoViewCredits ?? 15;
}

function toPlainMessage(m) {
  if (!m) return m;
  if (typeof m.toJSON === 'function') return m.toJSON();
  if (typeof m.get === 'function') return m.get({ plain: true });
  return { ...m };
}

/** Regular chat msgs that count toward the free first-inbound tease (not email/gift/system). */
function isTrialCountableMessage(json) {
  const type = normalizeChatMediaType(json.messageType || json.message_type || 'text');
  if (type === 'email' || type === 'intro' || type === 'gift') return false;
  const text = String(json.content || json.message_text || '').toLowerCase();
  if (text.includes('added you to my contacts') || text.includes('removed you from my contacts')) {
    return false;
  }
  return true;
}

function messageCreatedAt(json) {
  return new Date(json.createdAt || json.created_at || 0).getTime();
}

/**
 * True when this inbound message is the first countable reply in the chat (or pair).
 * Free users may read that first receive for free; later inbound msgs blur.
 */
async function isFirstInboundForReceiver(receiverId, { chatId, senderId, excludeMessageId } = {}) {
  const where = {
    receiver: receiverId,
    isDeleted: { [Op.or]: [false, null] },
    messageType: { [Op.notIn]: ['email', 'intro', 'gift'] },
  };
  if (excludeMessageId) where.id = { [Op.ne]: excludeMessageId };
  if (chatId) {
    where.chatId = chatId;
  } else if (senderId) {
    where.sender = senderId;
  } else {
    where.sender = { [Op.ne]: receiverId };
  }

  const prior = await Message.findAll({
    where,
    attributes: ['id', 'content', 'messageType', 'message_type', 'message_text'],
    limit: 5,
    order: [['created_at', 'ASC']],
  });
  const countable = prior.filter((m) => isTrialCountableMessage(toPlainMessage(m)));
  return countable.length === 0;
}

/**
 * Mask chat media URLs until unlocked, and blur inbound text for free users
 * (lockReceivedChatForFreeUsers) until they upgrade — except the first inbound (free tease).
 */
async function maskChatMessagesForViewer(messages, viewer) {
  const viewerId = viewer?.id;
  if (!viewerId || !Array.isArray(messages) || !messages.length) {
    return (messages || []).map((m) => {
      const json = toPlainMessage(m);
      if (isChatMediaType(json.messageType || json.message_type)) {
        return { ...json, mediaLocked: false, contentLocked: false };
      }
      return { ...json, contentLocked: false };
    });
  }

  const isStreamer = viewer.userType === 'streamer' || viewer.userType === 'talent';
  const lockReceivedText = !isStreamer && (await shouldLockReceivedChat(viewer));
  const lockedCandidates = [];

  for (const m of messages) {
    const json = toPlainMessage(m);
    const type = normalizeChatMediaType(json.messageType || json.message_type);
    if (!isChatMediaType(type)) continue;
    if (String(json.sender) === String(viewerId)) continue;
    if (String(json.receiver) !== String(viewerId)) continue;
    lockedCandidates.push(json);
  }

  let unlockedSet = new Set();
  if (!isStreamer && lockedCandidates.length) {
    const unlocks = await CreditTransaction.findAll({
      where: {
        userId: viewerId,
        relatedTo: 'other',
        description: { [Op.in]: lockedCandidates.map((m) => chatMediaUnlockDesc(m.id)) },
      },
      attributes: ['description'],
    });
    unlockedSet = new Set(unlocks.map((u) => u.description));
  }

  // First countable inbound stays readable; later inbound msgs lock (full text; client blurs)
  let firstInboundId = null;
  if (lockReceivedText) {
    const inbounds = messages
      .map((m) => toPlainMessage(m))
      .filter((json) => {
        const isInbound =
          String(json.receiver) === String(viewerId) && String(json.sender) !== String(viewerId);
        return isInbound && isTrialCountableMessage(json);
      })
      .sort((a, b) => messageCreatedAt(a) - messageCreatedAt(b));
    if (inbounds.length) firstInboundId = String(inbounds[0].id);
  }

  return messages.map((m) => {
    const json = toPlainMessage(m);
    const type = normalizeChatMediaType(json.messageType || json.message_type);
    const isInbound = String(json.receiver) === String(viewerId) && String(json.sender) !== String(viewerId);
    const isOwn = String(json.sender) === String(viewerId);

    const contentLocked = Boolean(
      lockReceivedText &&
        isInbound &&
        isTrialCountableMessage(json) &&
        String(json.id) !== firstInboundId
    );

    // Own / non-media messages — keep full text; client applies CSS blur when contentLocked
    if (!isChatMediaType(type)) {
      if (!contentLocked) {
        return { ...json, contentLocked: false, mediaLocked: false };
      }
      return {
        ...json,
        contentLocked: true,
        mediaLocked: false,
        receivedChatLocked: true,
      };
    }

    // Media
    if (isOwn || isStreamer) {
      return { ...json, mediaLocked: false, contentLocked: false };
    }
    if (!isInbound) {
      return { ...json, mediaLocked: false, contentLocked: false };
    }

    // Free-user text lock forces media lock too (upgrade to view)
    if (contentLocked) {
      const keepPreview = type === 'image';
      const previewUrl = keepPreview ? (json.mediaUrl || json.media_url || null) : null;
      return {
        ...json,
        mediaUrl: previewUrl,
        media_url: previewUrl,
        mediaLocked: true,
        contentLocked: true,
        receivedChatLocked: true,
      };
    }

    // First inbound is free (text + media readable)
    if (lockReceivedText && isInbound && firstInboundId && String(json.id) === firstInboundId) {
      return { ...json, mediaLocked: false, contentLocked: false };
    }

    const unlocked = unlockedSet.has(chatMediaUnlockDesc(json.id));
    if (unlocked) {
      return { ...json, mediaLocked: false, contentLocked: false };
    }

    const keepPreview = type === 'image';
    const previewUrl = keepPreview ? (json.mediaUrl || json.media_url || null) : null;
    return {
      ...json,
      mediaUrl: previewUrl,
      media_url: previewUrl,
      mediaLocked: true,
      contentLocked: false,
    };
  });
}

/** Create or refresh a pending chat request (email, mingle, manual invite). */
async function upsertPendingChatRequest({
  senderId,
  receiverId,
  firstMessage,
  sourceType = 'chat',
  relatedMessageId = null,
  io = null,
}) {
  const preview = String(firstMessage || '').trim().slice(0, 500);
  if (!preview) return null;

  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  let request = await ChatRequest.findOne({
    where: { senderId, receiverId, status: 'pending' },
  });

  const updatePayload = {
    firstMessage: preview,
    expiresAt,
    sourceType,
    relatedMessageId: relatedMessageId || null,
  };

  if (request) {
    await request.update(updatePayload);
  } else {
    request = await ChatRequest.create({
      senderId,
      receiverId,
      firstMessage: preview,
      status: 'pending',
      expiresAt,
      sourceType,
      relatedMessageId: relatedMessageId || null,
    });
  }

  try {
    await Notification.create({
      userId: receiverId,
      type: 'chat_request',
      title: sourceType === 'email' ? 'New Email' : 'New Chat Request',
      message:
        sourceType === 'email'
          ? 'You have a new email'
          : 'You have a new chat request',
      relatedId: request.id,
      relatedType: sourceType === 'email' ? 'email' : 'chat_request',
    });
  } catch (notifError) {
    console.error('Error creating chat request notification:', notifError);
  }

  if (io) {
    try {
      const receiverIdStr = String(receiverId);
      io.to(`user-${receiverIdStr}`).emit('new-chat-request', {
        requestId: request.id,
        senderId,
        receiverId,
        firstMessage: preview,
        sourceType,
        relatedMessageId: relatedMessageId || null,
        createdAt: request.createdAt,
      });
    } catch (socketError) {
      console.error('Error emitting new-chat-request:', socketError);
    }
  }

  return request;
}

// Block sharing direct contact details in chat-like messages.
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_LIKE_RE = /(?:\+?\d[\d\s().-]{6,}\d)/g;

function hasBlockedContactInfo(text) {
  const input = String(text || '');
  if (!input.trim()) return false;

  if (EMAIL_RE.test(input)) return true;

  const phoneMatches = input.match(PHONE_LIKE_RE) || [];
  for (const raw of phoneMatches) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 8) return true;
  }

  return false;
}

function validateNoContactInfoOrReject(res, textValue) {
  if (!hasBlockedContactInfo(textValue)) return false;
  res.status(400).json({
    message: 'Sharing phone numbers or email addresses is not allowed in chat.',
    code: 'CONTACT_INFO_BLOCKED',
  });
  return true;
}

// Helper function to find or create chat between two users
const findOrCreateChat = async (user1Id, user2Id) => {
  // Ensure consistent ordering (smaller ID first)
  const [user1, user2] = [user1Id, user2Id].sort();
  
  let chat = await Chat.findOne({
    where: {
      [Op.or]: [
        { user1Id: user1, user2Id: user2 },
        { user1Id: user2, user2Id: user1 },
      ],
    },
  });

  if (!chat) {
    chat = await Chat.create({
      user1Id: user1,
      user2Id: user2,
    });
  }

  return chat;
};

// @route   POST /api/messages
// @desc    Send a message (only if chat exists and is accepted)
// @access  Private
router.post('/', protect, async (req, res) => {
  try {
    const { receiverId, content, messageType = 'text', chatId, mediaUrl } = req.body;

    // Allow messages with just mediaUrl (for attachments) or just content (for text)
    if (!receiverId) {
      return res.status(400).json({ message: 'Receiver ID is required' });
    }
    
    // Allow empty content if mediaUrl is provided (for media-only messages)
    if (!content && !mediaUrl) {
      return res.status(400).json({ message: 'Content or media URL is required' });
    }

    // Block direct contact details for chat-style messages, including media captions.
    if (validateNoContactInfoOrReject(res, content)) {
      return;
    }

    // Check if users are blocked
    const isBlocked = await Block.findOne({
      where: {
        [Op.or]: [
          { blocker: req.user.id, blocked: receiverId },
          { blocker: receiverId, blocked: req.user.id },
        ],
      },
    });

    if (isBlocked) {
      return res.status(403).json({ message: 'Cannot send message: User is blocked' });
    }

    const receiverUser = await User.findByPk(receiverId, {
      attributes: ['id', 'isAiCompanion', 'isActive'],
    });
    if (!receiverUser || receiverUser.isActive === false) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (receiverUser.isAiCompanion) {
      const site = await getSiteSettings();
      if (site.enableAiCompanions === false) {
        return res.status(404).json({ message: 'User not found' });
      }
    }

    const restriction = await checkFreeToFreeRestriction(req.user.id, receiverId);
    if (!restriction.allowed) {
      return res.status(403).json({ message: restriction.message });
    }

    // Find or create chat - allow direct messaging without request
    let chat;
    try {
      if (chatId) {
        chat = await Chat.findByPk(chatId);
        if (!chat) {
          return res.status(404).json({ message: 'Chat not found' });
        }
        // Verify user is part of this chat
        if (chat.user1Id !== req.user.id && chat.user2Id !== req.user.id) {
          return res.status(403).json({ message: 'Not authorized for this chat' });
        }
      } else {
        // Try to find existing chat
        chat = await Chat.findOne({
          where: {
            [Op.or]: [
              { user1Id: req.user.id, user2Id: receiverId },
              { user1Id: receiverId, user2Id: req.user.id },
            ],
          },
        });

        // If chat doesn't exist, create it automatically (no request needed)
        if (!chat) {
          try {
            chat = await findOrCreateChat(req.user.id, receiverId);
            console.log(`✅ Auto-created chat: ${chat.id} for users ${req.user.id} and ${receiverId}`);
          } catch (createError) {
            console.error('Error creating chat:', createError.message);
            // Continue without chat if table doesn't exist (backward compatibility)
            chat = null;
          }
        }
      }
    } catch (chatError) {
      console.error('Chat error:', chatError.message);
      // Continue without chat if table doesn't exist (backward compatibility)
      chat = null;
    }

    // Credit handling for regular chat messages (configured via CRM)
    // IMPORTANT: Streamers/talents should NOT be charged credits – only real users pay.
    let creditsUsed = 0;

    const contentTrimmedForCharge = typeof content === 'string' ? content.trim() : '';
    const isAddToContactMessage =
      contentTrimmedForCharge === 'Added you to my contacts.' ||
      contentTrimmedForCharge === 'Added you to my contacts' ||
      contentTrimmedForCharge.toLowerCase().includes('added you to my contacts');
    const isRemoveFromContactMessage =
      contentTrimmedForCharge === 'Removed you from my contacts.' ||
      contentTrimmedForCharge === 'Removed you from my contacts' ||
      contentTrimmedForCharge.toLowerCase().includes('removed you from my contacts');

    // Charge credits only for interactive chat messages (not emails, intros, gifts, add/remove-contact, etc.)
    const nonChargeableTypes = ['email', 'intro', 'gift'];
    const effectiveType = messageType === 'chat' ? 'text' : messageType;
    const isChargeableChat =
      !nonChargeableTypes.includes(effectiveType) &&
      !isAddToContactMessage &&
      !isRemoveFromContactMessage;
    const isStreamerSender = req.user.userType === 'streamer' || req.user.userType === 'talent';

    if (isChargeableChat && !isStreamerSender) {
      // AI companions: allow chat without active subscription (credits still charged when cost > 0)
      const access = await checkCanSendChat(req.user.id, { receiverId });
      if (!access.allowed) {
        const status = access.code === 'SUBSCRIPTION_REQUIRED' ? 403 : 400;
        return res.status(status).json({
          message: access.message,
          code: access.code,
          required: access.required ?? access.costPerMessage,
          balance: access.balance,
          costPerMessage: access.costPerMessage,
        });
      }

      const costPerMessage = access.costPerMessage ?? (await getChatMessageCost());
      if (costPerMessage > 0) {
        const user = await User.findByPk(req.user.id, { attributes: ['id', 'credits'] });
        if (!user) {
          return res.status(404).json({ message: 'User not found' });
        }

        const currentCredits = user.credits || 0;
        if (currentCredits < costPerMessage) {
          return res.status(400).json({
            message: 'Insufficient credits',
            code: 'INSUFFICIENT_CREDITS',
            required: costPerMessage,
            balance: currentCredits,
          });
        }

        await user.decrement('credits', { by: costPerMessage });
        creditsUsed = costPerMessage;
      }
    }

    // Create message
    // For media messages, don't put placeholder text in content - keep it empty or use actual text if provided
    const messageData = {
      sender: req.user.id,
      receiver: receiverId,
      content: mediaUrl ? (content || '') : content, // Only use content if it's not a media message, or if user provided text with media
      mediaUrl: mediaUrl || null,
      messageType: effectiveType,
      // Store how many credits were actually used for this message (0 when feature is free)
      creditsUsed,
    };

    // Only add chatId if chat exists
    if (chat && chat.id) {
      messageData.chatId = chat.id;
      console.log(`💾 Creating message with chatId: ${chat.id}`);
    } else {
      console.log(`💾 Creating message without chatId (Chat table may not exist)`);
    }

    const message = await Message.create(messageData);
    console.log(`✅ Message created with ID: ${message.id}, sender: ${message.sender}, receiver: ${message.receiver}`);

    try {
      await recordChatEngagement({
        senderId: req.user.id,
        receiverId,
        chatId: chat?.id || null,
      });
    } catch (engErr) {
      console.error('recordChatEngagement error:', engErr.message);
    }

    // When user "adds to contact" (star on profile), send "X has added you to favorites" email to the receiver
    if (isAddToContactMessage) {
      try {
        const [senderProfile, receiverUser] = await Promise.all([
          Profile.findOne({ where: { userId: req.user.id }, attributes: ['firstName', 'age', 'photos'] }),
          User.findByPk(receiverId, { attributes: ['id', 'email'], include: [{ model: Profile, as: 'profile', attributes: ['firstName'], required: false }] }),
        ]);
        if (!receiverUser) {
          console.warn('Add to contacts email: receiver user not found for id', receiverId);
        } else if (!receiverUser.email) {
          console.warn('Add to contacts email: receiver has no email', receiverId);
        } else {
          const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
          const firstPhoto = senderProfile?.photos && Array.isArray(senderProfile.photos) && senderProfile.photos[0];
          const photoUrl =
            (typeof firstPhoto === 'string' ? firstPhoto : firstPhoto?.url) || `${frontendUrl}/profile.png`;
          console.log('Sending add-to-contacts email to', receiverUser.email);
          sendAddedToContactsEmail(
            receiverUser.email,
            receiverUser.profile?.firstName || receiverUser.email.split('@')[0] || 'there',
            {
              id: req.user.id,
              name: senderProfile?.firstName || 'Someone',
              age: senderProfile?.age ?? null,
              photoUrl,
              profileUrl: `${frontendUrl}/profile/${req.user.id}`,
            }
          ).catch((err) => console.error('Added to contacts email error:', err));
        }
      } catch (addToContactEmailErr) {
        console.error('Added to contacts email setup error:', addToContactEmailErr);
      }
    }

    // Record credit transaction if any credits were used
    if (creditsUsed > 0) {
      try {
        await CreditTransaction.create({
          userId: req.user.id,
          type: 'usage',
          amount: -creditsUsed,
          description: 'Chat message',
          relatedTo: 'message',
          relatedId: message.id,
        });
        await updateUserSpendAndVip(req.user.id, creditsUsed);
      } catch (txError) {
        console.error('Error creating credit transaction for message:', txError);
      }
    }

    // Update chat's last message and timestamp (if chat exists)
    if (chat && chat.id) {
      try {
        const contentTrimmed = typeof content === 'string' ? content.trim() : '';
        let lastMessagePreview = contentTrimmed;
        if (!lastMessagePreview) {
          const mt = String(effectiveType || messageType || '').toLowerCase();
          if (mt === 'video') lastMessagePreview = '🎥 Video';
          else if (mt === 'voice' || mt === 'audio') lastMessagePreview = '🎤 Voice message';
          else if (mt === 'image' || mt === 'photo' || mediaUrl) lastMessagePreview = '📷 Photo';
          else if (mt === 'email') lastMessagePreview = '✉ Email';
        }
        await chat.update({
          lastMessage: lastMessagePreview,
          lastMessageAt: new Date(),
        });

        // Update unread count for receiver
        if (chat.user1Id === receiverId) {
          await chat.increment('unreadCountUser1');
        } else {
          await chat.increment('unreadCountUser2');
        }
      } catch (chatUpdateError) {
        console.error('Error updating chat:', chatUpdateError.message);
        // Non-critical, continue
      }
    }

    // Create notification with sender info
    try {
      const senderUser = await User.findByPk(req.user.id, {
        attributes: ['id', 'email'],
        include: [{
          model: Profile,
          as: 'profile',
          attributes: ['firstName'],
        }],
      });
      
      // Use notification service which handles email sending
      await notifyNewMessage(receiverId, senderUser, content, message.id);
    } catch (notifError) {
      console.error('Error creating notification:', notifError);
      // Non-critical, continue
    }

    // Emit socket event for real-time message notification
    if (req.io) {
      try {
        const receiverIdStr = String(receiverId);
        const emitType = normalizeChatMediaType(effectiveType || messageType);
        let emitMediaUrl = mediaUrl || null;
        let mediaLocked = false;
        let contentLocked = false;
        // Free users: first inbound readable; later inbound msgs blur (full text kept)
        const lockForReceiver = await shouldLockReceivedChat(receiverId);
        const firstInboundFree =
          lockForReceiver &&
          (await isFirstInboundForReceiver(receiverId, {
            chatId: chat?.id || null,
            senderId: req.user.id,
            excludeMessageId: message.id,
          }));
        if (lockForReceiver && !firstInboundFree) {
          contentLocked = true;
          if (isChatMediaType(emitType) && emitMediaUrl) {
            mediaLocked = true;
            if (emitType !== 'image') emitMediaUrl = null;
          }
        } else if (!firstInboundFree && isChatMediaType(emitType) && emitMediaUrl) {
          // Receiver pays to view chat media (same as email attachments)
          mediaLocked = true;
          if (emitType !== 'image') emitMediaUrl = null;
        }
        req.io.to(`user-${receiverIdStr}`).emit('new-message', {
          messageId: message.id,
          senderId: req.user.id,
          receiverId: receiverId,
          content: content,
          mediaUrl: emitMediaUrl,
          mediaLocked,
          contentLocked,
          receivedChatLocked: contentLocked,
          messageType: effectiveType || messageType,
          chatId: chat?.id || null,
          createdAt: message.createdAt,
        });
        console.log(`📨 Emitted new-message event to user-${receiverIdStr}`);
        
        // Also emit contact-update to receiver and sender so both contact lists refresh in real time
        req.io.to(`user-${receiverIdStr}`).emit('contact-update', {
          userId: req.user.id,
          chatId: chat?.id || null,
        });
        const senderIdStr = String(req.user.id);
        req.io.to(`user-${senderIdStr}`).emit('contact-update', {
          userId: receiverId,
          chatId: chat?.id || null,
        });
      } catch (socketError) {
        console.error('Error emitting socket event:', socketError);
        // Non-critical, continue
      }
    }

    // Include chat and user data in response
    const messageWithDetails = await Message.findByPk(message.id, {
      include: [
        {
          model: Chat,
          as: 'chat',
        },
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
        },
      ],
    });

    const responsePayload = messageWithDetails?.toJSON
      ? messageWithDetails.toJSON()
      : { ...(messageWithDetails.get ? messageWithDetails.get({ plain: true }) : messageWithDetails) };
    if (creditsUsed > 0) {
      const senderAfter = await User.findByPk(req.user.id, { attributes: ['credits'] });
      responsePayload.creditsUsed = creditsUsed;
      responsePayload.senderCreditsBalance = senderAfter?.credits ?? null;
      if (req.io && senderAfter) {
        req.io.to(`user-${req.user.id}`).emit('credits-updated', {
          credits: senderAfter.credits ?? 0,
          creditsUsed,
        });
      }
    }

    res.status(201).json(responsePayload);

    // AI companion auto-reply (non-blocking)
    try {
      const { isActiveAiCompanion, handleMemberMessageToAiCompanion } = await import(
        '../utils/aiCompanionService.js'
      );
      const aiReceiver = await isActiveAiCompanion(receiverId);
      if (aiReceiver && req.user.userType === 'regular' && effectiveType === 'text') {
        setImmediate(() => {
          handleMemberMessageToAiCompanion({
            companionId: receiverId,
            memberId: req.user.id,
            memberMessage: content || '',
            chatId: chat?.id || null,
            io: req.io,
          }).catch((err) => console.error('[AI Companion] reply error:', err.message));
        });
      }
    } catch (aiHookErr) {
      console.error('[AI Companion] hook error:', aiHookErr.message);
    }
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/messages
// @desc    Get messages by chat_id or userId (backward compatible)
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const { chatId, userId } = req.query;

    let chat;

    // If chatId provided, use it
    if (chatId) {
      try {
        chat = await Chat.findByPk(chatId);
        if (!chat) {
          return res.status(404).json({ message: 'Chat not found' });
        }
        // Verify user is part of this chat
        if (chat.user1Id !== req.user.id && chat.user2Id !== req.user.id) {
          return res.status(403).json({ message: 'Not authorized for this chat' });
        }
        // Streamers may only view chats where the other party is a real user (not other streamers)
        const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
        if (isStreamer) {
          const otherUserId = chat.user1Id === req.user.id ? chat.user2Id : chat.user1Id;
          const otherUser = await User.findByPk(otherUserId, {
            attributes: ['id', 'userType', 'email'],
          });
          if (
            !otherUser ||
            otherUser.userType !== 'regular' ||
            isDummyUserEmail(otherUser.email)
          ) {
            return res.status(403).json({ message: 'Not authorized to view this conversation' });
          }
        }
      } catch (chatError) {
        // Chat table might not exist yet, fall back to userId method
        console.log('Chat table may not exist, using userId method:', chatError.message);
        chat = null;
      }
    } 
    // If userId provided (backward compatibility), find or create chat
    if (userId && !chat) {
      // Streamers may only load messages with real users (not other streamers)
      const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
      if (isStreamer) {
        const otherUser = await User.findByPk(userId, { attributes: ['id', 'userType', 'email'] });
        if (
          !otherUser ||
          otherUser.userType !== 'regular' ||
          isDummyUserEmail(otherUser.email)
        ) {
          return res.status(403).json({ message: 'Not authorized to view this conversation' });
        }
      }
      try {
        const [sortedUser1, sortedUser2] = [req.user.id, userId].sort();
        chat = await Chat.findOne({
          where: {
            [Op.or]: [
              { user1Id: sortedUser1, user2Id: sortedUser2 },
              { user1Id: sortedUser2, user2Id: sortedUser1 },
            ],
          },
        });
      } catch (chatError) {
        console.log('Chat table may not exist, continuing without chat:', chatError.message);
        chat = null;
      }
    }

    if (!chatId && !userId) {
      return res.status(400).json({ message: 'Chat ID or User ID required' });
    }

    // Get messages for this chat (excluding deleted messages)
    // If chat exists, use chatId; otherwise fall back to sender/receiver matching
    let whereClause;
    if (chat && chat.id) {
      whereClause = { chatId: chat.id, isDeleted: false };
      console.log(`🔍 Loading messages for chatId: ${chat.id}`);
    } else {
      whereClause = {
        [Op.or]: [
          { sender: req.user.id, receiver: userId },
          { sender: userId, receiver: req.user.id },
        ],
        isDeleted: { [Op.or]: [false, null] }, // Also include messages where isDeleted is null (old messages)
      };
      console.log(`🔍 Loading messages between ${req.user.id} and ${userId} (no chatId)`);
    }

    let messages = await Message.findAll({
      where: whereClause,
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
        },
      ],
      order: [['created_at', 'ASC']], // Use snake_case to match database column
    });

    // Hide system add/remove-contact messages from chat consumers
    messages = messages.filter((msg) => {
      const raw = (msg.content || msg.message_text || '').toLowerCase().trim();
      if (!raw) return true;
      if (raw.includes('added you to my contacts') || raw.includes('removed you from my contacts')) {
        return false;
      }
      return true;
    });

    console.log(`📨 Found ${messages.length} messages in database`);

    // Mark messages as read (messages sent to current user)
    const unreadMessages = messages.filter(
      msg => msg.receiver === req.user.id && !msg.isRead
    );

    if (unreadMessages.length > 0) {
      await Message.update(
        {
          isRead: true,
          readAt: new Date(),
        },
        {
          where: {
            id: { [Op.in]: unreadMessages.map(m => m.id) },
          },
        }
      );

      // Reset unread count for current user (only if chat exists)
      if (chat && chat.id) {
        try {
          if (chat.user1Id === req.user.id) {
            await chat.update({ unreadCountUser1: 0 });
          } else {
            await chat.update({ unreadCountUser2: 0 });
          }
        } catch (chatUpdateError) {
          console.log('Note: Could not update chat unread count:', chatUpdateError.message);
        }
      }
    }

    console.log(`✅ Returning ${messages.length} messages for user ${req.user.id}`);
    const masked = await maskChatMessagesForViewer(messages, req.user);
    res.json(masked);
  } catch (error) {
    console.error('Get messages error:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/messages/:messageId/unlock-media
// @desc    Unlock a chat media message (photo/video/voice); deduct credits and return URL
// @access  Private
router.post('/:messageId/unlock-media', protect, async (req, res) => {
  try {
    const { messageId } = req.params;
    const message = await Message.findByPk(messageId);
    if (!message) {
      return res.status(404).json({ message: 'Message not found' });
    }

    if (String(message.receiver) !== String(req.user.id)) {
      return res.status(403).json({ message: 'Only the receiver can unlock this media' });
    }

    const mediaType = normalizeChatMediaType(message.messageType);
    if (!isChatMediaType(mediaType) || !message.mediaUrl) {
      return res.status(400).json({ message: 'Message has no unlockable media' });
    }

    // Sender always has access; streamers/talent view free
    const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
    if (String(message.sender) === String(req.user.id) || isStreamer) {
      return res.json({
        url: message.mediaUrl,
        messageType: mediaType,
        alreadyUnlocked: true,
        creditsUsed: 0,
      });
    }

    const desc = chatMediaUnlockDesc(message.id);
    const existing = await CreditTransaction.findOne({
      where: {
        userId: req.user.id,
        relatedTo: 'other',
        description: desc,
      },
    });
    if (existing) {
      return res.json({
        url: message.mediaUrl,
        messageType: mediaType,
        alreadyUnlocked: true,
        creditsUsed: 0,
      });
    }

    const creditSettings = await getCreditSettings();
    const cost = getChatMediaViewCost(mediaType, creditSettings);
    if (cost <= 0) {
      return res.json({
        url: message.mediaUrl,
        messageType: mediaType,
        alreadyUnlocked: false,
        creditsUsed: 0,
      });
    }

    const user = await User.findByPk(req.user.id, { attributes: ['id', 'credits'] });
    if (!user) return res.status(401).json({ message: 'User not found' });
    const balance = user.credits ?? 0;
    if (balance < cost) {
      return res.status(400).json({
        code: 'INSUFFICIENT_CREDITS',
        message: 'Insufficient credits',
        required: cost,
        balance,
      });
    }

    await user.decrement('credits', { by: cost });
    await CreditTransaction.create({
      userId: req.user.id,
      type: 'usage',
      amount: -cost,
      description: desc,
      relatedTo: 'other',
      relatedId: message.id,
    });
    await updateUserSpendAndVip(req.user.id, cost);

    const senderAfter = await User.findByPk(req.user.id, { attributes: ['credits'] });
    if (req.io && senderAfter) {
      req.io.to(`user-${req.user.id}`).emit('credits-updated', {
        credits: senderAfter.credits ?? 0,
        creditsUsed: cost,
      });
    }
    res.json({
      url: message.mediaUrl,
      messageType: mediaType,
      alreadyUnlocked: false,
      creditsUsed: cost,
      senderCreditsBalance: senderAfter?.credits ?? null,
    });
  } catch (error) {
    console.error('Unlock chat media error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   PUT /api/messages/:messageId/read
// @desc    Mark message as read
// @access  Private
router.put('/:messageId/read', protect, async (req, res) => {
  try {
    const { messageId } = req.params;

    const message = await Message.findByPk(messageId, {
      include: [
        {
          model: Chat,
          as: 'chat',
        },
      ],
    });

    if (!message) {
      return res.status(404).json({ message: 'Message not found' });
    }

    // Verify user is the receiver
    if (message.receiver !== req.user.id) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Mark as read
    await message.update({
      isRead: true,
      readAt: new Date(),
    });

    // Update chat unread count
    const chat = message.chat;
    if (chat.user1Id === req.user.id) {
      await chat.update({ unreadCountUser1: Math.max(0, chat.unreadCountUser1 - 1) });
    } else {
      await chat.update({ unreadCountUser2: Math.max(0, chat.unreadCountUser2 - 1) });
    }

    res.json(message);
  } catch (error) {
    console.error('Mark message read error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   DELETE /api/messages/:messageId
// @desc    Soft delete a message
// @access  Private
router.delete('/:messageId', protect, async (req, res) => {
  try {
    const { messageId } = req.params;

    const message = await Message.findByPk(messageId);

    if (!message) {
      return res.status(404).json({ message: 'Message not found' });
    }

    // Verify user is sender or receiver
    if (message.sender !== req.user.id && message.receiver !== req.user.id) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    // Soft delete
    await message.update({
      isDeleted: true,
      deletedAt: new Date(),
    });

    res.json({ message: 'Message deleted successfully' });
  } catch (error) {
    console.error('Delete message error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/messages/chats
// @desc    Get all chats for current user. Streamers only see chats with real users (server-controlled).
// @access  Private
router.get('/chats', protect, async (req, res) => {
  try {
    const chats = await Chat.findAll({
      where: {
        [Op.or]: [
          { user1Id: req.user.id },
          { user2Id: req.user.id },
        ],
      },
      include: [
        {
          model: User,
          as: 'user1Data',
          attributes: ['id', 'email', 'userType'],
        },
        {
          model: User,
          as: 'user2Data',
          attributes: ['id', 'email', 'userType'],
        },
      ],
      order: [['last_message_at', 'DESC']], // Use snake_case to match database column
    });

    // Get unread counts and last messages for each chat
    let chatsWithDetails = await Promise.all(
      chats.map(async (chat) => {
        const otherUser = chat.user1Id === req.user.id
          ? chat.user2Data
          : chat.user1Data;

        const unreadCount = chat.user1Id === req.user.id
          ? chat.unreadCountUser1
          : chat.unreadCountUser2;

        const lastMessage = await Message.findOne({
          where: {
            chatId: chat.id,
            isDeleted: false,
          },
          order: [['created_at', 'DESC']], // Use snake_case to match database column
          include: [
            {
              model: User,
              as: 'senderData',
              attributes: ['id', 'email'],
            },
          ],
        });

        return {
          chatId: chat.id,
          otherUser,
          lastMessage,
          unreadCount,
          lastMessageAt: chat.lastMessageAt,
          createdAt: chat.createdAt,
        };
      })
    );

    // Streamers see ONLY chats where the other party is a real user (no other streamers)
    const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
    if (isStreamer) {
      chatsWithDetails = chatsWithDetails.filter(
        (c) =>
          c.otherUser &&
          c.otherUser.userType === 'regular' &&
          !isDummyUserEmail(c.otherUser.email)
      );
    }

    res.json(chatsWithDetails);
  } catch (error) {
    console.error('Get chats error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/messages/conversations
// @desc    Get all conversations (backward compatible)
// @access  Private
router.get('/conversations', protect, async (req, res) => {
  try {
    let chats = [];
    
    // Try to get chats from Chat table
    try {
      chats = await Chat.findAll({
        where: {
          [Op.or]: [
            { user1Id: req.user.id },
            { user2Id: req.user.id },
          ],
        },
        include: [
          {
            model: User,
            as: 'user1Data',
            attributes: ['id', 'email', 'userType', 'isAiCompanion'],
            include: [{
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            }],
          },
          {
            model: User,
            as: 'user2Data',
            attributes: ['id', 'email', 'userType', 'isAiCompanion'],
            include: [{
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            }],
          },
        ],
        order: [['last_message_at', 'DESC']],
      });
    } catch (chatError) {
      // Chat table might not exist, fall back to messages-based approach
      console.log('Chat table may not exist, using messages-based approach:', chatError.message);
      chats = [];
    }

    // If we have chats, process them
    if (chats.length > 0) {
      const site = await getSiteSettings();
      const hideAiCompanions = site.enableAiCompanions === false;
      let conversations = await Promise.all(
        chats.map(async (chat) => {
          const otherUser = chat.user1Id === req.user.id
            ? chat.user2Data
            : chat.user1Data;

          const unreadCount = chat.user1Id === req.user.id
            ? chat.unreadCountUser1
            : chat.unreadCountUser2;

          const lastMessage = await Message.findOne({
            where: {
              chatId: chat.id,
              isDeleted: false,
            },
            order: [['created_at', 'DESC']],
          });

          let lastMessageMasked = lastMessage;
          if (lastMessage) {
            // Mask with full chat inbound order so "first receive free" is correct
            const chatMsgs = await Message.findAll({
              where: { chatId: chat.id, isDeleted: false },
              order: [['created_at', 'ASC']],
            });
            const maskedAll = await maskChatMessagesForViewer(chatMsgs, req.user);
            lastMessageMasked =
              maskedAll.find((m) => String(m.id) === String(lastMessage.id)) ||
              toPlainMessage(lastMessage);
          }

          return {
            userId: otherUser.id,
            user: {
              id: otherUser.id,
              email: otherUser.email,
              profile: otherUser.profile,
              isAiCompanion: !!otherUser.isAiCompanion,
            },
            otherUserRole: otherUser.userType,
            lastMessage: lastMessageMasked,
            chatPreview: chat.lastMessage || null,
            lastMessageAt: chat.lastMessageAt || lastMessage?.createdAt || lastMessage?.created_at || null,
            unreadCount,
          };
        })
      );

      if (hideAiCompanions) {
        conversations = conversations.filter((c) => !c.user?.isAiCompanion);
      }

      // Streamers see ONLY conversations with real users (no other streamers)
      const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
      if (isStreamer) {
        conversations = conversations.filter(
          (c) =>
            c.otherUserRole === 'regular' && !isDummyUserEmail(c.user?.email)
        );
        conversations.forEach((c) => {
          delete c.otherUserRole;
        });
      }

      return res.json(conversations);
    }

    // Fallback: Get conversations from messages (if Chat table doesn't exist)
    const allMessages = await Message.findAll({
      where: {
        [Op.or]: [
          { sender: req.user.id },
          { receiver: req.user.id },
        ],
        isDeleted: false,
      },
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email', 'userType'],
          include: [{
            model: Profile,
            as: 'profile',
            attributes: ['firstName', 'lastName', 'photos'],
          }],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email', 'userType'],
          include: [{
            model: Profile,
            as: 'profile',
            attributes: ['firstName', 'lastName', 'photos'],
          }],
        },
      ],
      order: [['created_at', 'DESC']],
    });

    // Group by conversation partner
    const conversationsMap = new Map();
    const isStreamer = req.user.userType === 'streamer' || req.user.userType === 'talent';
    
    for (const message of allMessages) {
      const otherUserId = message.sender === req.user.id 
        ? message.receiver 
        : message.sender;
      
      const otherUser = message.sender === req.user.id
        ? message.receiverData
        : message.senderData;

      if (isStreamer) {
        if (otherUser.userType !== 'regular' || isDummyUserEmail(otherUser.email)) continue;
      }

      if (!conversationsMap.has(otherUserId)) {
        conversationsMap.set(otherUserId, {
          userId: otherUserId,
          user: {
            id: otherUser.id,
            email: otherUser.email,
            profile: otherUser.profile,
          },
          lastMessage: message,
          unreadCount: 0,
        });
      }
      
      const conv = conversationsMap.get(otherUserId);
      
      // Update unread count
      if (message.receiver === req.user.id && !message.isRead) {
        conv.unreadCount++;
      }
      
      // Update last message if this is more recent
      if (!conv.lastMessage || new Date(message.createdAt) > new Date(conv.lastMessage.createdAt)) {
        conv.lastMessage = message;
      }
    }

    let conversations = Array.from(conversationsMap.values());
    res.json(conversations);
  } catch (error) {
    console.error('❌ [GET CONVERSATIONS] Error:', error);
    console.error('❌ [GET CONVERSATIONS] Error message:', error.message);
    console.error('❌ [GET CONVERSATIONS] Error stack:', error.stack);
    res.status(500).json({ 
      message: 'Server error', 
      error: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// @route   POST /api/messages/intro
// @desc    Send introductory message to multiple users
// @access  Private
router.post('/intro', protect, async (req, res) => {
  try {
    const { receiverIds, content } = req.body;

    if (!receiverIds || !Array.isArray(receiverIds) || receiverIds.length === 0) {
      return res.status(400).json({ message: 'Receiver IDs array required' });
    }

    if (!content) {
      return res.status(400).json({ message: 'Content required' });
    }

    if (validateNoContactInfoOrReject(res, content)) {
      return;
    }

    // Anti-spam limit (max 10 intro messages at once)
    if (receiverIds.length > 10) {
      return res.status(400).json({ message: 'Maximum 10 intro messages at once' });
    }

    // Credit check removed - intro messages are now free

    // Send messages to all receivers
    const messages = await Promise.all(
      receiverIds.map(async (receiverId) => {
        // Find or create chat for each receiver
        const chat = await findOrCreateChat(req.user.id, receiverId);
        
        const message = await Message.create({
          chatId: chat.id,
          sender: req.user.id,
          receiver: receiverId,
          content,
          messageType: 'intro',
          isIntroMessage: true,
          creditsUsed: 0, // Intro messages are now free
        });

        // Update chat
        await chat.update({
          lastMessage: content,
          lastMessageAt: new Date(),
        });

        // Update unread count
        if (chat.user1Id === receiverId) {
          await chat.increment('unreadCountUser1');
        } else {
          await chat.increment('unreadCountUser2');
        }

        // Create notification
        await Notification.create({
          userId: receiverId,
          type: 'new_message',
          title: 'New Intro Message',
          message: `You have a new intro message`,
          relatedId: message.id,
          relatedType: 'message',
        });

        return message;
      })
    );

    // Credit transaction removed - intro messages are now free

    res.status(201).json({ messages, creditsUsed: 0 });
  } catch (error) {
    console.error('Send intro messages error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/messages/chat-requests
// @desc    Create a chat request
// @access  Private
router.post('/chat-requests', protect, async (req, res) => {
  try {
    const { receiverId, firstMessage } = req.body;

    if (!receiverId || !firstMessage) {
      return res.status(400).json({ message: 'Receiver ID and first message required' });
    }

    if (validateNoContactInfoOrReject(res, firstMessage)) {
      return;
    }

    if (receiverId === req.user.id) {
      return res.status(400).json({ message: 'Cannot send chat request to yourself' });
    }

    // Check if users are blocked
    const isBlocked = await Block.findOne({
      where: {
        [Op.or]: [
          { blocker: req.user.id, blocked: receiverId },
          { blocker: receiverId, blocked: req.user.id },
        ],
      },
    });

    if (isBlocked) {
      return res.status(403).json({ message: 'Cannot send chat request: User is blocked' });
    }

    const receiverUser = await User.findByPk(receiverId, {
      attributes: ['id', 'email', 'userType'],
    });
    if (!receiverUser) {
      return res.status(404).json({ message: 'User not found' });
    }
    const isStreamerSender =
      req.user.userType === 'streamer' || req.user.userType === 'talent';
    if (
      isStreamerSender &&
      (receiverUser.userType !== 'regular' || isDummyUserEmail(receiverUser.email))
    ) {
      return res.status(403).json({ message: 'Streamers can only contact real members.' });
    }

    const restriction = await checkFreeToFreeRestriction(req.user.id, receiverId);
    if (!restriction.allowed) {
      return res.status(403).json({ message: restriction.message });
    }

    // Check if chat already exists
    const existingChat = await Chat.findOne({
      where: {
        [Op.or]: [
          { user1Id: req.user.id, user2Id: receiverId },
          { user1Id: receiverId, user2Id: req.user.id },
        ],
      },
    });

    if (existingChat) {
      return res.status(400).json({ message: 'Chat already exists. You can send messages directly.' });
    }

    // Check if pending request already exists
    const existingRequest = await ChatRequest.findOne({
      where: {
        senderId: req.user.id,
        receiverId: receiverId,
        status: 'pending',
      },
    });

    if (existingRequest) {
      return res.status(400).json({ message: 'Chat request already sent. Please wait for response.' });
    }

    // Create chat request
    const chatRequest = await ChatRequest.create({
      senderId: req.user.id,
      receiverId: receiverId,
      firstMessage: firstMessage,
      status: 'pending',
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days from now
    });

    // Include sender data in response
    const requestWithSender = await ChatRequest.findByPk(chatRequest.id, {
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
        },
      ],
    });

    // Create notification for receiver
    try {
      await Notification.create({
        userId: receiverId,
        type: 'chat_request',
        title: 'New Chat Request',
        message: `You have a new chat request`,
        relatedId: chatRequest.id,
        relatedType: 'chat_request',
      });
    } catch (notifError) {
      console.error('Error creating notification:', notifError);
      // Non-critical, continue
    }

    // Emit socket event for real-time chat request notification
    if (req.io) {
      try {
        const receiverIdStr = String(receiverId);
        req.io.to(`user-${receiverIdStr}`).emit('new-chat-request', {
          requestId: chatRequest.id,
          senderId: req.user.id,
          receiverId: receiverId,
          firstMessage: firstMessage,
          senderData: requestWithSender.senderData,
          createdAt: chatRequest.createdAt,
        });
        console.log(`📬 Emitted new-chat-request event to user-${receiverIdStr}`);
      } catch (socketError) {
        console.error('Error emitting socket event:', socketError);
        // Non-critical, continue
      }
    }

    res.status(201).json(requestWithSender);
  } catch (error) {
    console.error('Create chat request error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/messages/chat-requests
// @desc    Get chat requests (pending requests for current user)
// @access  Private
router.get('/chat-requests', protect, async (req, res) => {
  try {
    console.log('📧 [GET CHAT REQUESTS] Fetching for user:', req.user.id);
    
    const requests = await ChatRequest.findAll({
      where: {
        receiverId: req.user.id,
        status: 'pending',
        [Op.or]: [
          { expiresAt: null },
          { expiresAt: { [Op.gt]: new Date() } },
        ],
      },
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['id', 'firstName', 'lastName', 'photos'],
            },
          ],
        },
      ],
      order: [['created_at', 'DESC']],
      limit: 50,
    });

    console.log('✅ [GET CHAT REQUESTS] Found', requests.length, 'requests');
    const viewerIsStreamer =
      req.user.userType === 'streamer' || req.user.userType === 'talent';
    const payload = viewerIsStreamer
      ? requests.filter((r) => !isDummyUserEmail(r.senderData?.email))
      : requests;
    res.json(payload);
  } catch (error) {
    console.error('❌ [GET CHAT REQUESTS] Error:', error);
    console.error('❌ [GET CHAT REQUESTS] Error message:', error.message);
    console.error('❌ [GET CHAT REQUESTS] Error stack:', error.stack);
    res.status(500).json({ 
      message: 'Server error', 
      error: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// @route   PUT /api/messages/chat-requests/:requestId/accept
// @desc    Accept a chat request
// @access  Private
router.put('/chat-requests/:requestId/accept', protect, async (req, res) => {
  try {
    const { requestId } = req.params;

    const chatRequest = await ChatRequest.findByPk(requestId, {
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
        },
      ],
    });

    if (!chatRequest) {
      return res.status(404).json({ message: 'Chat request not found' });
    }

    if (chatRequest.receiverId !== req.user.id) {
      return res.status(403).json({ message: 'Not authorized to accept this request' });
    }

    if (chatRequest.status !== 'pending') {
      return res.status(400).json({ message: `Chat request is already ${chatRequest.status}` });
    }

    const acceptorIsStreamer =
      req.user.userType === 'streamer' || req.user.userType === 'talent';
    if (acceptorIsStreamer && isDummyUserEmail(chatRequest.senderData?.email)) {
      return res.status(403).json({ message: 'Cannot accept requests from demo accounts.' });
    }

    const isEmailRequest = chatRequest.sourceType === 'email';

    // Check if chat already exists
    let chat = await Chat.findOne({
      where: {
        [Op.or]: [
          { user1Id: chatRequest.senderId, user2Id: chatRequest.receiverId },
          { user1Id: chatRequest.receiverId, user2Id: chatRequest.senderId },
        ],
      },
    });

    // Create chat if it doesn't exist
    if (!chat) {
      chat = await Chat.create({
        user1Id: chatRequest.senderId,
        user2Id: chatRequest.receiverId,
        lastMessage: chatRequest.firstMessage,
        lastMessageAt: new Date(),
      });
    }

    // Update chat request status
    await chatRequest.update({
      status: 'accepted',
    });

    // Email requests already have a Message row — do not duplicate on accept
    if (!isEmailRequest) {
      try {
        await Message.create({
          sender: chatRequest.senderId,
          receiver: chatRequest.receiverId,
          content: chatRequest.firstMessage,
          messageType: 'text',
          chatId: chat.id,
          isRead: false,
        });
      } catch (msgError) {
        console.error('Error creating initial message:', msgError);
      }
    } else if (chatRequest.relatedMessageId) {
      try {
        await Message.update(
          { isRead: true },
          { where: { id: chatRequest.relatedMessageId, receiver: req.user.id } }
        );
      } catch (readErr) {
        console.error('Error marking email read on accept:', readErr);
      }
    }

    // Create notification for sender
    try {
      await Notification.create({
        userId: chatRequest.senderId,
        type: isEmailRequest ? 'email_read' : 'chat_request_accepted',
        title: isEmailRequest ? 'Email opened' : 'Chat Request Accepted',
        message: isEmailRequest
          ? 'Your email was opened'
          : 'Your chat request has been accepted',
        relatedId: isEmailRequest ? chatRequest.relatedMessageId || chat.id : chat.id,
        relatedType: isEmailRequest ? 'email' : 'chat',
      });
    } catch (notifError) {
      console.error('Error creating notification:', notifError);
      // Non-critical, continue
    }

    // Emit socket events for real-time updates
    if (req.io) {
      try {
        const senderIdStr = String(chatRequest.senderId);
        const receiverIdStr = String(chatRequest.receiverId);
        
        // Notify sender that their request was accepted
        req.io.to(`user-${senderIdStr}`).emit('chat-request-accepted', {
          requestId: chatRequest.id,
          chatId: chat.id,
          receiverId: chatRequest.receiverId,
        });
        
        // Notify receiver to update their contacts
        req.io.to(`user-${receiverIdStr}`).emit('contact-update', {
          userId: chatRequest.senderId,
          chatId: chat.id,
        });
        
        // Also notify sender to update their contacts
        req.io.to(`user-${senderIdStr}`).emit('contact-update', {
          userId: chatRequest.receiverId,
          chatId: chat.id,
        });
        
        console.log(`✅ Emitted chat-request-accepted and contact-update events`);
      } catch (socketError) {
        console.error('Error emitting socket event:', socketError);
        // Non-critical, continue
      }
    }

    res.json({
      message: isEmailRequest ? 'Email request accepted' : 'Chat request accepted',
      chatId: chat.id,
      chat: chat,
      sourceType: chatRequest.sourceType || 'chat',
      emailMessageId: isEmailRequest ? chatRequest.relatedMessageId : null,
      senderId: chatRequest.senderId,
    });
  } catch (error) {
    console.error('Accept chat request error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   PUT /api/messages/chat-requests/:requestId/reject
// @desc    Reject a chat request
// @access  Private
router.put('/chat-requests/:requestId/reject', protect, async (req, res) => {
  try {
    const { requestId } = req.params;

    const chatRequest = await ChatRequest.findByPk(requestId);

    if (!chatRequest) {
      return res.status(404).json({ message: 'Chat request not found' });
    }

    if (chatRequest.receiverId !== req.user.id) {
      return res.status(403).json({ message: 'Not authorized to reject this request' });
    }

    if (chatRequest.status !== 'pending') {
      return res.status(400).json({ message: `Chat request is already ${chatRequest.status}` });
    }

    // Update status to rejected
    await chatRequest.update({
      status: 'rejected',
    });

    // Create notification for sender
    try {
      await Notification.create({
        userId: chatRequest.senderId,
        type: 'chat_request_rejected',
        title: 'Chat Request Rejected',
        message: `Your chat request was rejected`,
        relatedId: chatRequest.id,
        relatedType: 'chat_request',
      });
    } catch (notifError) {
      console.error('Error creating notification:', notifError);
      // Non-critical, continue
    }

    res.json({ message: 'Chat request rejected' });
  } catch (error) {
    console.error('Reject chat request error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/messages/mingle
// @desc    Send mingle message to multiple matching profiles
// @access  Private
router.post('/mingle', protect, async (req, res) => {
  try {
    const { gender, ageMin, ageMax, message } = req.body;

    console.log('📧 Mingle request received:', { gender, ageMin, ageMax, messageLength: message?.length, userId: req.user.id });

    if (!message || !message.trim()) {
      return res.status(400).json({ message: 'Message is required' });
    }

    if (validateNoContactInfoOrReject(res, message)) {
      return;
    }

    // Build query to find matching profiles
    const where = {
      userId: {
        [Op.ne]: req.user.id, // Exclude current user
      },
    };

    // Gender filter - normalize any frontend value to DB values (female/male)
    if (gender && String(gender).toLowerCase() !== 'both') {
      const rawGender = String(gender).trim().toLowerCase();
      if (['woman', 'women', 'female', 'f'].includes(rawGender)) {
        where.gender = 'female';
      } else if (['man', 'men', 'male', 'm'].includes(rawGender)) {
        where.gender = 'male';
      } else {
        where.gender = rawGender; // fallback
      }
    }

    console.log('🔍 Searching profiles with criteria:', where);

    // Age range filter - use numeric checks so strings like "20" work correctly
    const minAgeNum = ageMin !== undefined && ageMin !== null && ageMin !== '' 
      ? parseInt(ageMin, 10) 
      : null;
    const maxAgeNum = ageMax !== undefined && ageMax !== null && ageMax !== '' 
      ? parseInt(ageMax, 10) 
      : null;

    if (!Number.isNaN(minAgeNum) && minAgeNum !== null || !Number.isNaN(maxAgeNum) && maxAgeNum !== null) {
      where.age = {};
      if (!Number.isNaN(minAgeNum) && minAgeNum !== null) {
        where.age[Op.gte] = minAgeNum;
      }
      if (!Number.isNaN(maxAgeNum) && maxAgeNum !== null) {
        where.age[Op.lte] = maxAgeNum;
      }
    }

    // Find matching profiles (limit to 50 to avoid overwhelming)
    const matchingProfiles = await Profile.findAll({
      where,
      limit: 50,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'email'],
        },
      ],
    });

    console.log(`✅ Found ${matchingProfiles.length} matching profiles`);

    if (matchingProfiles.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No matching profiles found',
        matchedProfiles: [],
        sentCount: 0,
      });
    }

    // Pre-check credits for Let's Mingle (regular users only — streamers/talent are free)
    let creditsUsed = 0;
    let mingleCost = 0;
    const isStreamerSender =
      req.user.userType === 'streamer' || req.user.userType === 'talent';

    if (!isStreamerSender) {
      const access = await checkCanSendMingle(req.user.id);
      if (!access.allowed) {
        const status = access.code === 'SUBSCRIPTION_REQUIRED' ? 403 : 400;
        return res.status(status).json({
          message: access.message,
          code: access.code,
          required: access.required ?? access.mingleCost,
          balance: access.balance,
          mingleCost: access.mingleCost,
        });
      }
      mingleCost = access.mingleCost ?? (await getMingleCost());
    }

    // Send chat requests to all matching profiles
    const sentRequests = [];
    const failedRequests = [];

    for (const profile of matchingProfiles) {
      try {
        // Check if users are blocked
        const isBlocked = await Block.findOne({
          where: {
            [Op.or]: [
              { blocker: req.user.id, blocked: profile.userId },
              { blocker: profile.userId, blocked: req.user.id },
            ],
          },
        });

        if (isBlocked) {
          failedRequests.push({ profileId: profile.userId, reason: 'blocked' });
          continue;
        }

        // Check if chat already exists
        const existingChat = await Chat.findOne({
          where: {
            [Op.or]: [
              { user1Id: req.user.id, user2Id: profile.userId },
              { user1Id: profile.userId, user2Id: req.user.id },
            ],
          },
        });

        if (existingChat) {
          // Requested behavior: mingle should stay as a CHAT REQUEST only,
          // and should not create direct chat messages / contact updates.
          let requestForExistingChat = await ChatRequest.findOne({
            where: {
              senderId: req.user.id,
              receiverId: profile.userId,
              status: 'pending',
            },
          });
          const hadPendingRequest = !!requestForExistingChat;

          if (requestForExistingChat) {
            await requestForExistingChat.update({
              firstMessage: message.trim(),
              expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            });
          } else {
            requestForExistingChat = await ChatRequest.create({
              senderId: req.user.id,
              receiverId: profile.userId,
              firstMessage: message.trim(),
              status: 'pending',
              expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            });
          }

          // Notify receiver about chat request only
          try {
            await Notification.create({
              userId: profile.userId,
              type: 'chat_request',
              title: 'New Chat Request',
              message: 'You have a new chat request',
              relatedId: requestForExistingChat.id,
              relatedType: 'chat_request',
            });
          } catch (notifError) {
            console.error('Error creating notification for existing chat mingle request:', notifError);
          }

          if (req.io) {
            try {
              const receiverIdStr = String(profile.userId);
              req.io.to(`user-${receiverIdStr}`).emit('new-chat-request', {
                requestId: requestForExistingChat.id,
                senderId: req.user.id,
                receiverId: profile.userId,
                firstMessage: message.trim(),
                createdAt: requestForExistingChat.createdAt,
              });
            } catch (socketError) {
              console.error('Error emitting mingle chat-request socket event:', socketError);
            }
          }

          sentRequests.push({
            id: profile.id,
            userId: profile.userId,
            firstName: profile.firstName,
            photos: profile.photos || [],
            deliveryType: hadPendingRequest ? 'request-updated' : 'request',
          });
          continue;
        }

        // Check if pending request already exists
        const existingRequest = await ChatRequest.findOne({
          where: {
            senderId: req.user.id,
            receiverId: profile.userId,
            status: 'pending',
          },
        });

        if (existingRequest) {
          // Pending request already exists: refresh its message + expiry so mingle feels re-sent.
          await existingRequest.update({
            firstMessage: message.trim(),
            expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          });

          sentRequests.push({
            id: profile.id,
            userId: profile.userId,
            firstName: profile.firstName,
            photos: profile.photos || [],
            deliveryType: 'request-updated',
          });
          continue;
        }

        // Create chat request
        const chatRequest = await ChatRequest.create({
          senderId: req.user.id,
          receiverId: profile.userId,
          firstMessage: message.trim(),
          status: 'pending',
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        });

        // Create notification for receiver
        try {
          await Notification.create({
            userId: profile.userId,
            type: 'chat_request',
            title: 'New Chat Request',
            message: `You have a new chat request`,
            relatedId: chatRequest.id,
            relatedType: 'chat_request',
          });
        } catch (notifError) {
          console.error('Error creating notification:', notifError);
        }

        // Emit socket event for real-time notification
        if (req.io) {
          try {
            const receiverIdStr = String(profile.userId);
            req.io.to(`user-${receiverIdStr}`).emit('new-chat-request', {
              requestId: chatRequest.id,
              senderId: req.user.id,
              receiverId: profile.userId,
              firstMessage: message.trim(),
              createdAt: chatRequest.createdAt,
            });
          } catch (socketError) {
            console.error('Error emitting socket event:', socketError);
          }
        }

        sentRequests.push({
          id: profile.id,
          userId: profile.userId,
          firstName: profile.firstName,
          photos: profile.photos || [],
        });
      } catch (error) {
        console.error(`Error sending mingle to profile ${profile.userId}:`, error);
        failedRequests.push({ profileId: profile.userId, reason: error.message });
      }
    }

    console.log(`✅ Mingle completed: ${sentRequests.length} sent, ${failedRequests.length} failed`);

    if (!isStreamerSender && mingleCost > 0 && sentRequests.length > 0) {
      const senderForCredits = await User.findByPk(req.user.id, {
        attributes: ['id', 'credits'],
      });
      if (senderForCredits) {
        await senderForCredits.decrement('credits', { by: mingleCost });
        creditsUsed = mingleCost;
      }
    }

    if (creditsUsed > 0) {
      try {
        await CreditTransaction.create({
          userId: req.user.id,
          type: 'usage',
          amount: -creditsUsed,
          description: "Let's Mingle",
          relatedTo: 'mingle',
          relatedId: null,
        });
        await updateUserSpendAndVip(req.user.id, creditsUsed);
      } catch (txError) {
        console.error('Error creating credit transaction for mingle:', txError);
      }
    }

    const responsePayload = {
      success: true,
      message: `Sent mingle message to ${sentRequests.length} profile(s)`,
      matchedProfiles: sentRequests,
      sentCount: sentRequests.length,
      failedCount: failedRequests.length,
      creditsUsed,
    };
    if (creditsUsed > 0) {
      const senderAfter = await User.findByPk(req.user.id, { attributes: ['credits'] });
      responsePayload.senderCreditsBalance = senderAfter?.credits ?? null;
      if (req.io && senderAfter) {
        req.io.to(`user-${req.user.id}`).emit('credits-updated', {
          credits: senderAfter.credits ?? 0,
          creditsUsed,
        });
      }
    }

    res.status(200).json(responsePayload);
  } catch (error) {
    console.error('❌ Mingle error:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/messages/upload
// @desc    Upload a file (image, video, or audio) for a message
// @access  Private
router.post('/upload', protect, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const { receiverId, messageType } = req.body;

    if (!receiverId) {
      return res.status(400).json({ message: 'Receiver ID is required' });
    }

    // Determine message type from file if not provided
    let finalMessageType = messageType;
    if (!finalMessageType) {
      if (req.file.mimetype.startsWith('image/')) {
        finalMessageType = 'image';
      } else if (req.file.mimetype.startsWith('video/')) {
        finalMessageType = 'video';
      } else if (req.file.mimetype.startsWith('audio/')) {
        finalMessageType = 'voice';
      } else {
        finalMessageType = 'text';
      }
    }

    // Upload to DigitalOcean Spaces
    console.log('Uploading message file to DigitalOcean Spaces...');
    const fileUrl = await uploadToSpaces(
      req.file.buffer,
      req.file.mimetype,
      'messages',
      req.file.originalname
    );
    console.log('Message file uploaded to Spaces:', fileUrl);

    res.status(200).json({
      url: fileUrl,
      messageType: finalMessageType,
      fileName: req.file.originalname,
    });
  } catch (error) {
    console.error('Upload message file error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/messages/call-requests
// @desc    Get call requests (missed calls and call history for current user)
// @access  Private
router.get('/call-requests', protect, async (req, res) => {
  try {
    // Query for call requests where user is involved (as caller or receiver)
    // Only get statuses that exist in enum: 'pending', 'accepted', 'rejected', 'missed', 'completed'
    const requests = await CallRequest.findAll({
      where: {
        [Op.or]: [
          { receiverId: req.user.id },
          { callerId: req.user.id },
        ],
        // Only get statuses relevant for contact section: missed calls and completed calls
        status: { [Op.in]: ['missed', 'completed'] },
      },
      include: [
        {
          model: User,
          as: 'callerData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            },
          ],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            },
          ],
        },
      ],
      order: [['created_at', 'DESC']],
      limit: 100, // Get enough call history
    });

    console.log(`✅ [API] Found ${requests.length} call requests for user ${req.user.id}`);
    const viewerIsStreamer =
      req.user.userType === 'streamer' || req.user.userType === 'talent';
    const payload = viewerIsStreamer
      ? requests.filter((r) => {
          const other =
            r.receiverId === req.user.id ? r.callerData : r.receiverData;
          return other && !isDummyUserEmail(other.email);
        })
      : requests;
    res.json(payload);
  } catch (error) {
    console.error('❌ [API] Get call requests error:', error);
    console.error('Error details:', error.message);
    // Return empty array instead of error to prevent frontend crashes
    res.json([]);
  }
});


// ==================== EMAIL ROUTES ====================

// @route   GET /api/messages/emails
// @desc    Get all emails (messageType='email') for current user
// @access  Private
router.get('/emails', protect, async (req, res) => {
  try {
    const { filter = 'all' } = req.query; // 'all', 'unread', 'read'

    const whereClause = {
      [Op.or]: [
        { sender: req.user.id },
        { receiver: req.user.id },
      ],
      messageType: 'email',
      isDeleted: { [Op.or]: [false, null] },
    };

    if (filter === 'unread') {
      whereClause.isRead = false;
      whereClause.receiver = req.user.id; // Only unread emails received by user
    } else if (filter === 'read') {
      // "Read & Unanswered" - emails that are read but haven't been replied to
      // This means: emails received by user, marked as read, and no reply exists
      whereClause.isRead = true;
      whereClause.receiver = req.user.id; // Only emails received by user
      
      // We'll filter out emails that have replies in the frontend
      // Or we can check in the backend if there's a reply message
    }

    const emails = await Message.findAll({
      where: whereClause,
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            },
          ],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'photos'],
            },
          ],
        },
      ],
      order: [['created_at', 'DESC']],
    });

    res.json(emails);
  } catch (error) {
    console.error('❌ [GET EMAILS] Error:', error);
    console.error('❌ [GET EMAILS] Error message:', error.message);
    console.error('❌ [GET EMAILS] Error stack:', error.stack);
    res.status(500).json({ 
      message: 'Server error', 
      error: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// @route   GET /api/messages/emails/:emailId
// @desc    Get single email by ID
// @access  Private
router.get('/emails/:emailId', protect, async (req, res) => {
  try {
    const { emailId } = req.params;

    const email = await Message.findOne({
      where: {
        id: emailId,
        messageType: 'email',
        isDeleted: { [Op.or]: [false, null] },
        [Op.or]: [
          { sender: req.user.id },
          { receiver: req.user.id },
        ],
      },
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['id', 'firstName', 'lastName', 'photos', 'age', 'location'],
            },
          ],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['id', 'firstName', 'lastName', 'photos', 'age', 'location'],
            },
          ],
        },
      ],
    });

    if (!email) {
      return res.status(404).json({ message: 'Email not found' });
    }

    // For receiver: mask attachment URLs until unlocked (return locked/unlocked per index)
    if (email.receiver === req.user.id && Array.isArray(email.attachments) && email.attachments.length) {
      const masked = [];
      for (let i = 0; i < email.attachments.length; i++) {
        const a = email.attachments[i];
        const desc = `email_attachment:${email.id}:${i}`;
        const unlocked = await CreditTransaction.findOne({
          where: { userId: req.user.id, relatedTo: 'other', description: desc },
        });
        // For locked photos, send url so frontend can show blurred preview; for voice keep null until unlocked
        masked.push({
          type: a.type,
          url: unlocked ? a.url : (a.type === 'photo' ? a.url : null),
          locked: !unlocked,
          index: i,
        });
      }
      email.setDataValue('attachments', masked);
    }

    // Mark as read if current user is receiver
    if (email.receiver === req.user.id && !email.isRead) {
      await email.update({
        isRead: true,
        readAt: new Date(),
      });
      
      // Emit socket event for real-time read status update
      if (req.io) {
        try {
          req.io.to(`user-${req.user.id}`).emit('email-read', {
            emailId: email.id,
            readAt: new Date(),
          });
        } catch (socketError) {
          console.error('Error emitting email-read socket event:', socketError);
        }
      }
    }

    const creditCosts = await getCreditSettings();
    const payload = email.toJSON ? email.toJSON() : { ...(email.get ? email.get({ plain: true }) : email) };
    payload.creditCosts = {
      emailSendCredits: creditCosts.emailSendCredits ?? 0,
      photoViewCredits: creditCosts.photoViewCredits,
      videoViewCredits: creditCosts.videoViewCredits ?? creditCosts.photoViewCredits,
      voiceMessageCredits: creditCosts.voiceMessageCredits,
    };
    res.json(payload);
  } catch (error) {
    console.error('Get email error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/messages/send-email
// @desc    Send email (internal message + actual email notification)
// @access  Private
router.post('/send-email', protect, upload.single('media'), async (req, res) => {
  try {
    const { receiverId, subject, content, mediaUrl, attachments: attachmentsRaw, frontendUrl: bodyFrontendUrl } = req.body;
    const frontendUrl = bodyFrontendUrl || getFrontendUrl(req) || getEmailFrontendUrl(req);
    let uploadedMediaUrl = mediaUrl || null;
    let attachments = null;
    if (attachmentsRaw) {
      try {
        const parsed = typeof attachmentsRaw === 'string' ? JSON.parse(attachmentsRaw) : attachmentsRaw;
        if (Array.isArray(parsed) && parsed.length) {
          attachments = parsed.filter((a) => a && (a.type === 'photo' || a.type === 'voice' || a.type === 'video') && a.url);
        }
      } catch (_) {}
    }
    
    // Handle file upload if present
    if (req.file) {
      try {
        console.log('📧 [SEND EMAIL] Uploading media file...');
        uploadedMediaUrl = await uploadToSpaces(
          req.file.buffer,
          req.file.mimetype,
          `emails/${Date.now()}-${req.file.originalname}`,
          req.file.originalname
        );
        console.log('✅ [SEND EMAIL] Media uploaded:', uploadedMediaUrl);
      } catch (uploadError) {
        console.error('❌ [SEND EMAIL] Error uploading media:', uploadError);
        return res.status(500).json({ message: 'Error uploading media file', error: uploadError.message });
      }
    }

    console.log('📧 [SEND EMAIL] Request received:', { receiverId, hasContent: !!content, hasSubject: !!subject });

    if (!receiverId) {
      return res.status(400).json({ message: 'Receiver ID is required' });
    }

    // Allow empty content if media is provided
    if (!content && !req.file && !mediaUrl) {
      return res.status(400).json({ message: 'Email content or media is required' });
    }

    // Get receiver user with profile
    let receiver;
    try {
      receiver = await User.findByPk(receiverId, {
        include: [
          {
            model: Profile,
            as: 'profile',
          },
        ],
      });
    } catch (dbError) {
      console.error('❌ [SEND EMAIL] Database error finding receiver:', dbError);
      return res.status(500).json({ message: 'Error finding receiver user', error: dbError.message });
    }

    if (!receiver) {
      console.warn('⚠️ [SEND EMAIL] Receiver not found:', receiverId);
      return res.status(404).json({ message: 'Receiver not found' });
    }

    console.log('✅ [SEND EMAIL] Receiver found:', receiver.email);
    console.log('✅ [SEND EMAIL] Receiver has profile:', !!receiver.profile);
    console.log('✅ [SEND EMAIL] Receiver email valid:', receiver.email && receiver.email.includes('@'));

    // Check if users are blocked
    const isBlocked = await Block.findOne({
      where: {
        [Op.or]: [
          { blocker: req.user.id, blocked: receiverId },
          { blocker: receiverId, blocked: req.user.id },
        ],
      },
    });

    if (isBlocked) {
      return res.status(403).json({ message: 'Cannot send email: User is blocked' });
    }

    const restriction = await checkFreeToFreeRestriction(req.user.id, receiverId);
    if (!restriction.allowed) {
      return res.status(403).json({ message: restriction.message });
    }

    // Charge credits to send email (regular users only — streamers/talent are free)
    let creditsUsed = 0;
    const isStreamerSender =
      req.user.userType === 'streamer' || req.user.userType === 'talent';

    if (!isStreamerSender) {
      const access = await checkCanSendEmail(req.user.id);
      if (!access.allowed) {
        const status = access.code === 'SUBSCRIPTION_REQUIRED' ? 403 : 400;
        return res.status(status).json({
          message: access.message,
          code: access.code,
          required: access.required ?? access.emailCost,
          balance: access.balance,
          emailCost: access.emailCost,
        });
      }

      const emailCost = access.emailCost ?? (await getEmailSendCost());
      if (emailCost > 0) {
        const senderForCredits = await User.findByPk(req.user.id, {
          attributes: ['id', 'credits'],
        });
        if (!senderForCredits) {
          return res.status(404).json({ message: 'User not found' });
        }
        const balance = senderForCredits.credits || 0;
        if (balance < emailCost) {
          return res.status(400).json({
            message: 'Insufficient credits',
            code: 'INSUFFICIENT_CREDITS',
            required: emailCost,
            balance,
          });
        }
        await senderForCredits.decrement('credits', { by: emailCost });
        creditsUsed = emailCost;
      }
    }

    // Get sender user with profile for email notification
    let sender;
    try {
      sender = await User.findByPk(req.user.id, {
        include: [
          {
            model: Profile,
            as: 'profile',
          },
        ],
      });
    } catch (dbError) {
      console.error('❌ [SEND EMAIL] Database error finding sender:', dbError);
      return res.status(500).json({ message: 'Error finding sender user', error: dbError.message });
    }

    if (!sender) {
      console.error('❌ [SEND EMAIL] Sender not found:', req.user.id);
      return res.status(500).json({ message: 'Sender user not found' });
    }

    // Find or create chat thread for email conversation (REQUIRED - chat_id is NOT NULL)
    let chat;
    try {
      chat = await findOrCreateChat(req.user.id, receiverId);
      console.log('✅ [SEND EMAIL] Chat thread found/created:', chat.id);
    } catch (chatError) {
      console.error('❌ [SEND EMAIL] Database error finding/creating chat:', chatError);
      return res.status(500).json({ message: 'Error creating chat thread', error: chatError.message });
    }

    // Create internal message record WITH chat_id (REQUIRED - fixes NOT NULL constraint)
    const messageData = {
      chatId: chat.id,
      sender: req.user.id,
      receiver: receiverId,
      content: content,
      mediaUrl: uploadedMediaUrl || null,
      messageType: 'email',
      creditsUsed,
      attachments: attachments || null,
    };

    let message;
    try {
      message = await Message.create(messageData);
      console.log('✅ [SEND EMAIL] Message created with chat_id:', message.id, 'chat:', chat.id);

      const emailPreview =
        (subject && String(subject).trim()) ||
        (content && String(content).trim().slice(0, 200)) ||
        'New email';
      try {
        await upsertPendingChatRequest({
          senderId: req.user.id,
          receiverId,
          firstMessage: emailPreview,
          sourceType: 'email',
          relatedMessageId: message.id,
          io: req.io,
        });
      } catch (crError) {
        console.error('Error upserting email chat request:', crError);
      }

      if (creditsUsed > 0) {
        try {
          await CreditTransaction.create({
            userId: req.user.id,
            type: 'usage',
            amount: -creditsUsed,
            description: 'Email sent',
            relatedTo: 'email',
            relatedId: message.id,
          });
          await updateUserSpendAndVip(req.user.id, creditsUsed);
        } catch (txError) {
          console.error('Error creating credit transaction for email:', txError);
        }
      }
    } catch (dbError) {
      console.error('❌ [SEND EMAIL] Database error creating message:', dbError);
      return res.status(500).json({ message: 'Error creating message', error: dbError.message });
    }

    // Send actual email notification to receiver's email address IMMEDIATELY
    // Note: Email sending is optional - if it fails, the message is still saved
    // But we send it synchronously to ensure immediate delivery
    const emailStartTime = Date.now();
    try {
      const emailSubject = subject || `New email from ${sender.profile?.firstName || sender.email?.split('@')[0] || 'Someone'}`;
      console.log('📧 [SEND EMAIL] ========== STARTING EMAIL SEND ==========');
      console.log('📧 [SEND EMAIL] Timestamp:', new Date().toISOString());
      console.log('📧 [SEND EMAIL] Receiver email:', receiver.email);
      console.log('📧 [SEND EMAIL] Sender:', sender.email);
      console.log('📧 [SEND EMAIL] Message ID:', message.id);
      
      let emailResult;
      
      // Build common HTML content (same template for SendGrid + SMTP)
      const creditCosts = await getCreditSettings();
      const userNameForTemplate =
        receiver.profile?.firstName || receiver.email?.split('@')[0] || 'User';
      const htmlContent = getMessageNotificationTemplate(
        userNameForTemplate,
        sender,
        content || '',
        message.id,
        uploadedMediaUrl,
        {
          attachments: Array.isArray(message.attachments) && message.attachments.length > 0 ? message.attachments : (attachments || undefined),
          creditCosts: {
            emailSendCredits: creditCosts.emailSendCredits ?? 0,
            photoViewCredits: creditCosts.photoViewCredits,
            videoViewCredits: creditCosts.videoViewCredits ?? creditCosts.photoViewCredits,
            voiceMessageCredits: creditCosts.voiceMessageCredits,
          },
          senderId: sender.id,
          frontendUrl,
        }
      );

      if (process.env.SENDGRID_API_KEY) {
        console.log('📧 [SEND EMAIL] Using SendGrid (IMMEDIATE SEND)...');
        emailResult = await sendGridEmail(
          receiver.email,
          emailSubject,
          htmlContent,
          null,
          { notificationType: 'new_message', userId: receiver.id, messageId: message.id }
        );
      } else {
        console.log('📧 [SEND EMAIL] Using SMTP (nodemailer) (IMMEDIATE SEND)...');
        emailResult = await sendSmtpEmail(
          receiver.email,
          emailSubject,
          htmlContent
        );
      }
      
      if (emailResult && emailResult.success) {
        const totalTime = Date.now() - emailStartTime;
        console.log('✅ [SEND EMAIL] ========== EMAIL SENT SUCCESSFULLY ==========');
        console.log('✅ [SEND EMAIL] Total time:', totalTime, 'ms');
        console.log('✅ [SEND EMAIL] Email notification sent successfully to:', receiver.email);
        console.log('✅ [SEND EMAIL] Message ID:', emailResult.messageId);
        console.log('✅ [SEND EMAIL] Status Code:', emailResult.statusCode);
        console.log('✅ [SEND EMAIL] Sent at:', emailResult.sentAt || new Date().toISOString());
        console.log('✅ [SEND EMAIL] Email should arrive within 1-5 seconds');
        console.log('✅ [SEND EMAIL] Check SendGrid Activity: https://app.sendgrid.com/activity');
      } else {
        console.error('❌ [SEND EMAIL] ========== EMAIL SEND FAILED ==========');
        console.error('❌ [SEND EMAIL] Error:', emailResult?.error || 'Unknown error');
        console.error('❌ [SEND EMAIL] Details:', emailResult?.details || 'No details');
        console.error('❌ [SEND EMAIL] Help URL:', emailResult?.helpUrl || 'N/A');
        console.error('❌ [SEND EMAIL] Full result:', JSON.stringify(emailResult, null, 2));
        // Still return success for the API call, but log the email failure
      }
    } catch (emailError) {
      const totalTime = Date.now() - emailStartTime;
      console.error('❌ [SEND EMAIL] ========== EXCEPTION DURING EMAIL SEND ==========');
      console.error('❌ [SEND EMAIL] Total time before error:', totalTime, 'ms');
      console.error('❌ [SEND EMAIL] Error:', emailError);
      console.error('❌ [SEND EMAIL] Error message:', emailError.message);
      console.error('❌ [SEND EMAIL] Error stack:', emailError.stack);
      // Don't fail the request if email sending fails - message is already saved
      // This allows the system to work even if email service is not configured
    }

    // Emit socket event for real-time notification
    if (req.io) {
      try {
        const receiverIdStr = String(receiverId);
        req.io.to(`user-${receiverIdStr}`).emit('new-email', {
          messageId: message.id,
          senderId: req.user.id,
          receiverId: receiverId,
          subject: subject || 'New email',
          createdAt: message.createdAt,
        });
      } catch (socketError) {
        console.error('Error emitting socket event:', socketError);
      }
    }

    // Return message with user details
    const messageWithDetails = await Message.findByPk(message.id, {
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['id', 'firstName', 'lastName', 'photos'], // Use 'photos' instead of 'profileImage'
            },
          ],
        },
        {
          model: User,
          as: 'receiverData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['id', 'firstName', 'lastName', 'photos'], // Use 'photos' instead of 'profileImage'
            },
          ],
        },
      ],
    });

    const responsePayload = messageWithDetails?.toJSON
      ? messageWithDetails.toJSON()
      : { ...(messageWithDetails.get ? messageWithDetails.get({ plain: true }) : messageWithDetails) };
    responsePayload.creditsUsed = creditsUsed;
    if (creditsUsed > 0) {
      const senderAfter = await User.findByPk(req.user.id, { attributes: ['credits'] });
      responsePayload.senderCreditsBalance = senderAfter?.credits ?? null;
      if (req.io && senderAfter) {
        req.io.to(`user-${req.user.id}`).emit('credits-updated', {
          credits: senderAfter.credits ?? 0,
          creditsUsed,
        });
      }
    }

    res.status(201).json(responsePayload);
  } catch (error) {
    console.error('❌ [SEND EMAIL] Error:', error);
    console.error('❌ [SEND EMAIL] Error stack:', error.stack);
    res.status(500).json({ 
      message: 'Server error', 
      error: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// @route   POST /api/messages/emails/:emailId/unlock-attachment
// @desc    Unlock one email attachment (photo or voice); deduct credits and return URL
// @access  Private
router.post('/emails/:emailId/unlock-attachment', protect, async (req, res) => {
  try {
    const { emailId } = req.params;
    const { index } = req.body;
    const idx = parseInt(index, 10);
    if (Number.isNaN(idx) || idx < 0) {
      return res.status(400).json({ message: 'Invalid attachment index' });
    }

    const email = await Message.findOne({
      where: {
        id: emailId,
        messageType: 'email',
        receiver: req.user.id,
      },
    });
    if (!email) {
      return res.status(404).json({ message: 'Email not found' });
    }

    const attachments = Array.isArray(email.attachments) ? email.attachments : [];
    const attachment = attachments[idx];
    if (!attachment || !attachment.url) {
      return res.status(404).json({ message: 'Attachment not found' });
    }

    const desc = `email_attachment:${emailId}:${idx}`;
    const existing = await CreditTransaction.findOne({
      where: {
        userId: req.user.id,
        relatedTo: 'other',
        description: desc,
      },
    });
    if (existing) {
      return res.json({ url: attachment.url, type: attachment.type, alreadyUnlocked: true });
    }

    const creditSettings = await getCreditSettings();
    const cost = attachment.type === 'voice'
      ? (creditSettings.voiceMessageCredits ?? 10)
      : attachment.type === 'video'
        ? (creditSettings.videoViewCredits ?? creditSettings.photoViewCredits ?? 15)
        : (creditSettings.photoViewCredits ?? 15);
    if (cost <= 0) {
      return res.json({ url: attachment.url, type: attachment.type, alreadyUnlocked: false });
    }

    const user = await User.findByPk(req.user.id, { attributes: ['id', 'credits'] });
    if (!user) return res.status(401).json({ message: 'User not found' });
    const balance = user.credits ?? 0;
    if (balance < cost) {
      return res.status(400).json({
        code: 'INSUFFICIENT_CREDITS',
        message: 'Insufficient credits',
        required: cost,
        balance,
      });
    }

    await user.decrement('credits', { by: cost });
    await CreditTransaction.create({
      userId: req.user.id,
      type: 'usage',
      amount: -cost,
      description: desc,
      relatedTo: 'other',
      relatedId: email.id,
    });
    await updateUserSpendAndVip(req.user.id, cost);

    const senderAfter = await User.findByPk(req.user.id, { attributes: ['credits'] });
    if (req.io && senderAfter) {
      req.io.to(`user-${req.user.id}`).emit('credits-updated', {
        credits: senderAfter.credits ?? 0,
        creditsUsed: cost,
      });
    }
    res.json({
      url: attachment.url,
      type: attachment.type,
      alreadyUnlocked: false,
      creditsUsed: cost,
      senderCreditsBalance: senderAfter?.credits ?? null,
    });
  } catch (error) {
    console.error('Unlock attachment error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   PUT /api/messages/emails/:emailId/read
// @desc    Mark email as read
// @access  Private
router.put('/emails/:emailId/read', protect, async (req, res) => {
  try {
    const { emailId } = req.params;

    const email = await Message.findOne({
      where: {
        id: emailId,
        messageType: 'email',
        receiver: req.user.id, // Only receiver can mark as read
      },
    });

    if (!email) {
      return res.status(404).json({ message: 'Email not found' });
    }

    await email.update({
      isRead: true,
      readAt: new Date(),
    });

    // Emit socket event for real-time read status update
    if (req.io) {
      try {
        req.io.to(`user-${req.user.id}`).emit('email-read', {
          emailId: email.id,
          readAt: new Date(),
        });
      } catch (socketError) {
        console.error('Error emitting email-read socket event:', socketError);
      }
    }

    res.json(email);
  } catch (error) {
    console.error('Mark email as read error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   DELETE /api/messages/emails/:emailId
// @desc    Delete email (soft delete)
// @access  Private
router.delete('/emails/:emailId', protect, async (req, res) => {
  try {
    const { emailId } = req.params;

    const email = await Message.findOne({
      where: {
        id: emailId,
        messageType: 'email',
        [Op.or]: [
          { sender: req.user.id },
          { receiver: req.user.id },
        ],
      },
    });

    if (!email) {
      return res.status(404).json({ message: 'Email not found' });
    }

    await email.update({
      isDeleted: true,
      deletedAt: new Date(),
    });

    res.json({ message: 'Email deleted successfully' });
  } catch (error) {
    console.error('Delete email error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});


// @route   POST /api/messages/test-email
// @desc    Test email sending (for debugging)
// @access  Private
router.post('/test-email', protect, async (req, res) => {
  try {
    const { testEmail } = req.body;
    
    if (!testEmail) {
      return res.status(400).json({ message: 'testEmail is required' });
    }

    console.log('🧪 [TEST EMAIL] Testing email delivery to:', testEmail);
    
    // Get current user
    const user = await User.findByPk(req.user.id, {
      include: [{ model: Profile, as: 'profile' }],
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Create a test sender object
    const testSender = {
      id: user.id,
      email: user.email,
      profile: user.profile,
    };

    // Create a test receiver object
    const testReceiver = {
      id: 'test-receiver-id',
      email: testEmail,
      profile: {
        firstName: 'Test',
        lastName: 'User',
        photos: user.profile?.photos || [],
      },
    };

    const testContent = 'This is a test email to verify immediate delivery. Sent at: ' + new Date().toISOString();
    const testMessageId = 'test-' + Date.now();

    console.log('🧪 [TEST EMAIL] Sending test email...');
    const startTime = Date.now();

    let emailResult;
    if (process.env.SENDGRID_API_KEY) {
      emailResult = await sendMessageNotification(testReceiver, testSender, testContent, testMessageId);
    } else {
      emailResult = await sendEmailNotification(testReceiver, testSender, testContent, 'email');
    }

    const duration = Date.now() - startTime;

    if (emailResult && emailResult.success) {
      console.log('✅ [TEST EMAIL] Test email sent successfully in', duration, 'ms');
      res.json({
        success: true,
        message: 'Test email sent successfully',
        duration: duration + 'ms',
        messageId: emailResult.messageId,
        sentAt: new Date().toISOString(),
        expectedDelivery: '1-5 seconds',
      });
    } else {
      console.error('❌ [TEST EMAIL] Test email failed:', emailResult);
      res.status(500).json({
        success: false,
        message: 'Test email failed',
        error: emailResult?.error || 'Unknown error',
        details: emailResult?.details,
      });
    }
  } catch (error) {
    console.error('❌ [TEST EMAIL] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Test email error',
      error: error.message,
    });
  }
});

export default router;
