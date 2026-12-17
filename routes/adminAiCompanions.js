import express from 'express';
import { body, validationResult } from 'express-validator';
import { Op } from 'sequelize';
import {
  User,
  Profile,
  Chat,
  Message,
  AiCompanionPersona,
  AiCallbackRequest,
  AiGiftEvent,
  GiftCatalog,
} from '../models/index.js';
import { protect, admin } from '../middleware/auth.js';
import { markUserVerified, markUserUnverified } from '../utils/userCompliance.js';
import { buildAiProfileDetails } from '../utils/aiCompanionProfileDefaults.js';
import { permanentlyDeleteDatingUser } from '../utils/permanentlyDeleteDatingUser.js';
import { v4 as uuidv4 } from 'uuid';

const router = express.Router();

const requireFullAdmin = [protect, admin];

function parseOnlineDay(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '' || value === 'offline' || value === false) return null;
  const n = parseInt(value, 10);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return n;
  return null;
}

const serializeCompanion = (u) => ({
  id: u.id,
  email: u.email,
  isActive: u.isActive,
  isVerified: !!u.isVerified,
  verificationStatus: u.verificationStatus,
  profile: u.profile,
  persona: u.aiPersona,
  onlineDay: u.aiPersona?.onlineDay ?? null,
  isOnline: !!u.profile?.isOnline,
  botWorking: !!u.isActive && u.aiPersona?.isActive !== false,
});

/** List AI companions */
router.get('/', ...requireFullAdmin, async (req, res) => {
  try {
    const rows = await User.findAll({
      where: { isAiCompanion: true },
      include: [
        { model: Profile, as: 'profile' },
        { model: AiCompanionPersona, as: 'aiPersona' },
      ],
      order: [['createdAt', 'DESC']],
    });
    res.json({
      companions: rows.map(serializeCompanion),
    });
  } catch (e) {
    console.error('List AI companions error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/**
 * Convert an existing dating profile (user/streamer) into an AI companion.
 * Keeps photos, bio, chats; adds AI persona + flags.
 * POST /api/admin/ai-companions/convert/:userId
 */
router.post('/convert/:userId', ...requireFullAdmin, async (req, res) => {
  try {
    const user = await User.findByPk(req.params.userId, {
      include: [
        { model: Profile, as: 'profile' },
        { model: AiCompanionPersona, as: 'aiPersona' },
      ],
    });
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.isAiCompanion) {
      return res.status(400).json({ message: 'This profile is already an AI companion' });
    }
    if (user.userType === 'admin') {
      return res.status(400).json({ message: 'Admin accounts cannot be converted to AI companions' });
    }
    if (!user.profile) {
      return res.status(400).json({ message: 'User has no profile to convert' });
    }

    const firstName = user.profile.firstName || 'Companion';
    const age = user.profile.age || 25;
    const gender = ['male', 'female', 'other'].includes(user.profile.gender)
      ? user.profile.gender
      : 'female';
    const details = buildAiProfileDetails({ firstName, age, gender });

    const {
      humourStyle = 'warm',
      messageLength = 'medium',
      emojiUse = 'light',
      characterBrief = '',
      welcomeEnabled = true,
    } = req.body || {};

    await user.update({
      isAiCompanion: true,
      isAdminCreated: true,
      userType: 'streamer',
      registrationComplete: true,
      isFreeUser: false,
      isActive: true,
    });

    const profileUpdates = {};
    // AI companions always use USA-based locations
    profileUpdates.location = details.location;
    if (!user.profile.lifestyle || !Object.keys(user.profile.lifestyle || {}).length) {
      profileUpdates.lifestyle = details.lifestyle;
    }
    if (!Array.isArray(user.profile.interests) || !user.profile.interests.length) {
      profileUpdates.interests = details.interests;
    }
    if (!user.profile.preferences?.lookingFor && !user.profile.preferences?.seeking) {
      profileUpdates.preferences = details.preferences;
    }
    profileUpdates.isOnline = true;
    profileUpdates.lastSeen = new Date();
    if (Object.keys(profileUpdates).length) {
      if (profileUpdates.location) user.profile.changed('location', true);
      if (profileUpdates.lifestyle) user.profile.changed('lifestyle', true);
      if (profileUpdates.interests) user.profile.changed('interests', true);
      if (profileUpdates.preferences) user.profile.changed('preferences', true);
      await user.profile.update(profileUpdates);
    }

    let persona = user.aiPersona;
    if (!persona) {
      persona = await AiCompanionPersona.create({
        userId: user.id,
        displayLabel: `${firstName} – AI companion`,
        characterBrief:
          characterBrief ||
          user.profile.bio ||
          `${firstName} is a warm AI companion.`,
        humourStyle,
        messageLength,
        emojiUse,
        conversationHabits: 'Stay consistent; remember member details; ask follow-ups.',
        favouriteGiftIds: [],
        giftPreferencesNotes: '',
        giftSuggestMinHours: 72,
        giftSuggestMinActiveDays: 3,
        giftSuggestMinMessages: 50,
        welcomeEnabled: Boolean(welcomeEnabled),
        isActive: true,
      });
    } else {
      await persona.update({
        isActive: true,
        welcomeEnabled: Boolean(welcomeEnabled),
        ...(characterBrief ? { characterBrief } : {}),
      });
    }

    const refreshed = await User.findByPk(user.id, {
      include: [
        { model: Profile, as: 'profile' },
        { model: AiCompanionPersona, as: 'aiPersona' },
      ],
    });

    res.json({
      message: 'Profile converted to AI companion',
      companion: serializeCompanion(refreshed),
    });
  } catch (e) {
    console.error('Convert to AI companion error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/** Create AI companion (streamer-type + persona) */
router.post(
  '/',
  ...requireFullAdmin,
  [
    body('firstName').trim().notEmpty(),
    body('gender').isIn(['male', 'female', 'other']),
    body('age').isInt({ min: 18, max: 99 }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const {
        firstName,
        lastName = '',
        gender,
        age,
        bio = '',
        interests = [],
        hometown = '',
        photos = [],
        characterBrief = '',
        humourStyle = 'light',
        messageLength = 'medium',
        emojiUse = 'light',
        conversationHabits = '',
        favouriteGiftIds = [],
        giftPreferencesNotes = '',
        giftSuggestMinHours = 72,
        giftSuggestMinActiveDays = 3,
        giftSuggestMinMessages = 50,
        displayLabel = '',
        systemPromptExtra = '',
        welcomeEnabled = true,
        isActive = true,
        isOnline = true,
        onlineDay = 1,
      } = req.body;
      const day = parseOnlineDay(onlineDay);
      const onlineFlag = typeof isOnline === 'boolean' ? isOnline : day != null;

      const email = `ai.companion.${uuidv4().slice(0, 8)}@vantagedating.internal`;
      const password = `AiComp!${uuidv4()}`;
      const ageNum = parseInt(age, 10);
      const details = buildAiProfileDetails({ firstName, age: ageNum, gender });

      const user = await User.create({
        email,
        password,
        userType: 'streamer',
        isAiCompanion: true,
        isAdminCreated: true,
        isActive: Boolean(isActive),
        registrationComplete: true,
        isVerified: false,
        verificationStatus: 'pending',
        isFreeUser: false,
      });

      const profile = await Profile.create({
        userId: user.id,
        firstName,
        lastName,
        gender,
        age: ageNum,
        bio,
        interests: Array.isArray(interests) && interests.length ? interests : details.interests,
        photos: Array.isArray(photos) ? photos : [],
        location: hometown
          ? { city: hometown, country: 'USA', isAutoDetected: false }
          : details.location,
        lifestyle: details.lifestyle,
        preferences: details.preferences,
        isOnline: onlineFlag,
        lastSeen: onlineFlag ? new Date() : new Date(Date.now() - 6 * 60 * 60 * 1000),
      });

      const persona = await AiCompanionPersona.create({
        userId: user.id,
        displayLabel: displayLabel || `${firstName} – AI companion`,
        characterBrief: characterBrief || bio || `${firstName} is a warm AI companion.`,
        humourStyle,
        messageLength,
        emojiUse,
        conversationHabits,
        favouriteGiftIds: Array.isArray(favouriteGiftIds) ? favouriteGiftIds : [],
        giftPreferencesNotes,
        giftSuggestMinHours: parseInt(giftSuggestMinHours, 10) || 72,
        giftSuggestMinActiveDays: parseInt(giftSuggestMinActiveDays, 10) || 3,
        giftSuggestMinMessages: Math.max(1, parseInt(giftSuggestMinMessages, 10) || 50),
        welcomeEnabled: Boolean(welcomeEnabled),
        isActive: Boolean(isActive),
        onlineDay: day,
        systemPromptExtra,
      });

      res.status(201).json({ user: { id: user.id, email }, profile, persona });
    } catch (e) {
      console.error('Create AI companion error:', e);
      res.status(500).json({ message: 'Server error', error: e.message });
    }
  }
);

/** Update persona + profile basics + active flags */
router.put('/:id', ...requireFullAdmin, async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id, {
      include: [
        { model: Profile, as: 'profile' },
        { model: AiCompanionPersona, as: 'aiPersona' },
      ],
    });
    if (!user?.isAiCompanion) return res.status(404).json({ message: 'AI companion not found' });

    const {
      isActive,
      isVerified,
      isOnline,
      firstName,
      lastName,
      age,
      bio,
      interests,
      photos,
      hometown,
      characterBrief,
      humourStyle,
      messageLength,
      emojiUse,
      conversationHabits,
      favouriteGiftIds,
      giftPreferencesNotes,
      giftSuggestMinHours,
      giftSuggestMinActiveDays,
      giftSuggestMinMessages,
      displayLabel,
      systemPromptExtra,
      welcomeEnabled,
      onlineDay,
    } = req.body;

    if (typeof isActive === 'boolean') {
      await user.update({ isActive });
      if (user.aiPersona) await user.aiPersona.update({ isActive });
    }

    if (typeof isVerified === 'boolean') {
      if (isVerified) {
        await markUserVerified(user, { provider: 'crm_manual' });
      } else {
        await markUserUnverified(user, 'manual_unverify');
      }
    }

    if (user.profile) {
      const p = {};
      if (firstName != null) p.firstName = firstName;
      if (lastName != null) p.lastName = lastName;
      if (age != null) p.age = parseInt(age, 10);
      if (bio != null) p.bio = bio;
      if (interests != null) p.interests = interests;
      if (photos != null) {
        p.photos = Array.isArray(photos) ? photos : [];
        user.profile.photos = p.photos;
        user.profile.changed('photos', true);
      }
      if (hometown != null) {
        p.location = {
          ...(user.profile.location || {}),
          city: hometown || 'New York',
          country: 'USA',
          isAutoDetected: false,
        };
        user.profile.changed('location', true);
      }
      if (typeof isOnline === 'boolean') {
        p.isOnline = isOnline;
        if (isOnline) p.lastSeen = new Date();
      }
      if (Object.keys(p).length) await user.profile.update(p);
    }

    if (user.aiPersona) {
      const a = {};
      if (characterBrief != null) a.characterBrief = characterBrief;
      if (humourStyle != null) a.humourStyle = humourStyle;
      if (messageLength != null) a.messageLength = messageLength;
      if (emojiUse != null) a.emojiUse = emojiUse;
      if (conversationHabits != null) a.conversationHabits = conversationHabits;
      if (favouriteGiftIds != null) a.favouriteGiftIds = favouriteGiftIds;
      if (giftPreferencesNotes != null) a.giftPreferencesNotes = giftPreferencesNotes;
      if (giftSuggestMinHours != null) a.giftSuggestMinHours = parseInt(giftSuggestMinHours, 10);
      if (giftSuggestMinActiveDays != null) {
        a.giftSuggestMinActiveDays = parseInt(giftSuggestMinActiveDays, 10);
      }
      if (giftSuggestMinMessages != null) {
        a.giftSuggestMinMessages = Math.max(1, parseInt(giftSuggestMinMessages, 10) || 50);
      }
      if (displayLabel != null) a.displayLabel = displayLabel;
      if (systemPromptExtra != null) a.systemPromptExtra = systemPromptExtra;
      if (typeof welcomeEnabled === 'boolean') a.welcomeEnabled = welcomeEnabled;
      if (onlineDay !== undefined) a.onlineDay = parseOnlineDay(onlineDay);
      if (Object.keys(a).length) await user.aiPersona.update(a);
    }

    const refreshed = await User.findByPk(user.id, {
      include: [
        { model: Profile, as: 'profile' },
        { model: AiCompanionPersona, as: 'aiPersona' },
      ],
    });
    res.json(serializeCompanion(refreshed));
  } catch (e) {
    console.error('Update AI companion error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/**
 * List chats for one AI companion (or all AI chats if no :id scope via /conversations).
 * GET /api/admin/ai-companions/:id/chats
 */
router.get('/:id/chats', ...requireFullAdmin, async (req, res) => {
  try {
    const companion = await User.findByPk(req.params.id, {
      attributes: ['id', 'email', 'isAiCompanion'],
      include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'photos'] }],
    });
    if (!companion?.isAiCompanion) {
      return res.status(404).json({ message: 'AI companion not found' });
    }

    const chats = await Chat.findAll({
      where: {
        [Op.or]: [{ user1Id: companion.id }, { user2Id: companion.id }],
        lastMessageAt: { [Op.ne]: null },
      },
      include: [
        {
          model: User,
          as: 'user1Data',
          attributes: ['id', 'email', 'userType', 'isAiCompanion'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }],
        },
        {
          model: User,
          as: 'user2Data',
          attributes: ['id', 'email', 'userType', 'isAiCompanion'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }],
        },
      ],
      order: [['lastMessageAt', 'DESC']],
      limit: 200,
    });

    const conversations = chats
      .map((c) => {
        const member =
          String(c.user1Id) === String(companion.id) ? c.user2Data : c.user1Data;
        if (!member || member.isAiCompanion) return null;
        return {
          id: c.id,
          companionId: companion.id,
          companionName: companion.profile?.firstName || 'AI',
          member: {
            id: member.id,
            email: member.email,
            userType: member.userType,
            profile: member.profile,
          },
          lastMessage: c.lastMessage,
          lastMessageAt: c.lastMessageAt,
        };
      })
      .filter(Boolean);

    res.json({ companionId: companion.id, conversations });
  } catch (e) {
    console.error('AI companion chats error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/**
 * Permanently delete ALL AI companions.
 * DELETE /api/admin/ai-companions
 */
router.delete('/', ...requireFullAdmin, async (req, res) => {
  try {
    const rows = await User.findAll({ where: { isAiCompanion: true } });
    let deleted = 0;
    const errors = [];
    for (const user of rows) {
      try {
        await permanentlyDeleteDatingUser(user);
        deleted += 1;
      } catch (err) {
        errors.push({ id: user.id, email: user.email, error: err.message });
      }
    }
    res.json({
      message: `Deleted ${deleted} AI companion(s)`,
      deleted,
      failed: errors.length,
      errors: errors.slice(0, 20),
    });
  } catch (e) {
    console.error('Delete all AI companions error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/**
 * Permanently delete an AI companion and related chats/persona data.
 * DELETE /api/admin/ai-companions/:id
 */
router.delete('/:id', ...requireFullAdmin, async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id);
    if (!user?.isAiCompanion) {
      return res.status(404).json({ message: 'AI companion not found' });
    }
    const name = user.email;
    await permanentlyDeleteDatingUser(user);
    res.json({ message: 'AI companion permanently deleted', deleted: name });
  } catch (e) {
    console.error('Delete AI companion error:', e);
    if (e.statusCode === 400) {
      return res.status(400).json({ message: e.message });
    }
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/** Callback queue */
router.get('/callbacks', ...requireFullAdmin, async (req, res) => {
  try {
    const status = req.query.status || 'open';
    const where = status === 'all' ? {} : { status };
    const rows = await AiCallbackRequest.findAll({
      where,
      include: [
        {
          model: User,
          as: 'member',
          attributes: ['id', 'email'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'age'] }],
        },
        {
          model: User,
          as: 'companion',
          attributes: ['id', 'email'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName'] }],
        },
      ],
      order: [['created_at', 'DESC']],
      limit: 200,
    });
    res.json({ callbacks: rows });
  } catch (e) {
    console.error('List AI callbacks error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

router.patch('/callbacks/:id', ...requireFullAdmin, async (req, res) => {
  try {
    const row = await AiCallbackRequest.findByPk(req.params.id);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const { status, staffNotes } = req.body;
    const updates = {};
    if (status && ['open', 'accepted', 'completed', 'cancelled'].includes(status)) {
      updates.status = status;
      if (status === 'accepted') updates.reviewedAt = new Date();
      if (status === 'completed') updates.completedAt = new Date();
    }
    if (staffNotes != null) updates.staffNotes = staffNotes;
    await row.update(updates);
    res.json(row);
  } catch (e) {
    console.error('Update AI callback error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/** Gift events log */
router.get('/gift-events', ...requireFullAdmin, async (req, res) => {
  try {
    const rows = await AiGiftEvent.findAll({
      order: [['created_at', 'DESC']],
      limit: 200,
      include: [{ model: GiftCatalog, as: 'gift', attributes: ['id', 'name', 'creditCost'] }],
    });
    res.json({ events: rows });
  } catch (e) {
    console.error('AI gift events error:', e);
    res.status(500).json({ message: 'Server error', error: e.message });
  }
});

/** Active catalog for favourite gift picker */
router.get('/gift-catalog', ...requireFullAdmin, async (req, res) => {
  try {
    const gifts = await GiftCatalog.findAll({
      where: { isActive: true, type: { [Op.in]: ['virtual', 'both'] } },
      order: [['name', 'ASC']],
    });
    res.json(gifts);
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
