import { Op } from 'sequelize';
import {
  sequelize,
  User,
  Profile,
  Report,
  Gift,
  Notification,
  Chat,
  Message,
  Match,
  ChatRequest,
  CallRequest,
  EngagementSession,
  NewUserStreamerEmail,
  Story,
  CreditTransaction,
  Block,
  Compatibility,
  AiCallbackRequest,
  AiGiftEvent,
  AiCompanionPersona,
} from '../models/index.js';
import CrmEvent from '../models/CrmEvent.js';
import { deleteFromSpaces } from './spacesUpload.js';
import { cancelUserSubscription } from './cancelUserSubscription.js';

const purgeOpts = (transaction) => (transaction ? { transaction } : {});

/** Remove rows that reference a user before hard-deleting the user record. */
export const purgeUserRelatedRecords = async (userId, transaction = null) => {
  const opts = purgeOpts(transaction);

  const profile = await Profile.findOne({ where: { userId }, ...opts });
  if (profile?.photos?.length) {
    for (const photo of profile.photos) {
      if (!photo?.url) continue;
      try {
        await deleteFromSpaces(photo.url);
      } catch (spacesErr) {
        console.warn('Could not delete profile photo from storage:', spacesErr.message);
      }
    }
  }

  const userChats = await Chat.findAll({
    where: { [Op.or]: [{ user1Id: userId }, { user2Id: userId }] },
    attributes: ['id'],
    ...opts,
  });
  const chatIds = userChats.map((c) => c.id);
  if (chatIds.length) {
    await Message.destroy({ where: { chatId: { [Op.in]: chatIds } }, ...opts });
  }
  await Message.destroy({
    where: { [Op.or]: [{ sender: userId }, { receiver: userId }] },
    ...opts,
  });

  await EngagementSession.destroy({
    where: { [Op.or]: [{ streamerId: userId }, { memberId: userId }] },
    ...opts,
  });
  await ChatRequest.destroy({
    where: { [Op.or]: [{ senderId: userId }, { receiverId: userId }] },
    ...opts,
  });
  await CallRequest.destroy({
    where: { [Op.or]: [{ callerId: userId }, { receiverId: userId }] },
    ...opts,
  });
  await Gift.destroy({
    where: { [Op.or]: [{ sender: userId }, { receiver: userId }] },
    ...opts,
  });
  await CreditTransaction.destroy({ where: { userId }, ...opts });
  await Notification.destroy({ where: { userId }, ...opts });

  await Report.update(
    { reviewedBy: null, reviewedAt: null },
    { where: { reviewedBy: userId }, ...opts }
  );
  await Report.destroy({
    where: { [Op.or]: [{ reporter: userId }, { reportedUser: userId }] },
    ...opts,
  });
  await Block.destroy({
    where: { [Op.or]: [{ blocker: userId }, { blocked: userId }] },
    ...opts,
  });
  await Match.destroy({
    where: { [Op.or]: [{ user1: userId }, { user2: userId }] },
    ...opts,
  });
  await Story.destroy({ where: { userId }, ...opts });
  await Chat.destroy({
    where: { [Op.or]: [{ user1Id: userId }, { user2Id: userId }] },
    ...opts,
  });
  await CrmEvent.destroy({ where: { userId }, ...opts });
  await NewUserStreamerEmail.destroy({
    where: { [Op.or]: [{ newUserId: userId }, { streamerUserId: userId }] },
    ...opts,
  });
  await Compatibility.destroy({
    where: { [Op.or]: [{ userLowId: userId }, { userHighId: userId }] },
    ...opts,
  });
  await AiGiftEvent.destroy({
    where: { [Op.or]: [{ memberId: userId }, { companionId: userId }] },
    ...opts,
  });
  await AiCallbackRequest.destroy({
    where: { [Op.or]: [{ memberId: userId }, { companionId: userId }] },
    ...opts,
  });
  await AiCompanionPersona.destroy({ where: { userId }, ...opts });
  await Profile.destroy({ where: { userId }, ...opts });
};

/**
 * Hard-delete a dating member/streamer/AI companion and related rows.
 * Rejects CRM/admin staff accounts.
 */
export const permanentlyDeleteDatingUser = async (user) => {
  const adminRoles = ['superadmin', 'admin', 'moderator', 'viewer', 'crm_streamer'];
  if (adminRoles.includes(user.userType)) {
    const err = new Error('Cannot delete admin or CRM staff users via this endpoint');
    err.statusCode = 400;
    throw err;
  }

  try {
    await cancelUserSubscription(user, { keepCredits: true });
  } catch (err) {
    console.error('permanentlyDeleteDatingUser subscription cancel:', err?.message || err);
  }

  await sequelize.transaction(async (t) => {
    await purgeUserRelatedRecords(user.id, t);
    await user.destroy({ transaction: t });
  });
};
