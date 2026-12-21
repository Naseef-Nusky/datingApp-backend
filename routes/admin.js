import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import multer from 'multer';
import {
  profileImageMulterFilter,
  normalizeProfileImageBuffer,
} from '../utils/imageUpload.js';
import { v4 as uuidv4 } from 'uuid';
import { body, validationResult } from 'express-validator';
import {
  sequelize,
  User,
  Profile,
  Report,
  WishlistCategory,
  WishlistProduct,
  GiftCatalog,
  Gift,
  Notification,
  PresentCategory,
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
import { protect, admin, superadmin, notCrmStreamerStaff } from '../middleware/auth.js';
import {
  excludeDummyUsersEmailWhere,
  isDummyUserEmail,
  onlyDummyUsersEmailWhere,
} from '../utils/dummyUser.js';
import { recordCrmNewUserEvent, sanitizeCrmEventForClient } from '../utils/crmEvents.js';
import { parseLocalDateQuery } from '../utils/dateQuery.js';
import CrmEvent from '../models/CrmEvent.js';
import { Op } from 'sequelize';
import bcrypt from 'bcryptjs';
import {
  CRM_SYSTEM_USER_TYPES,
  findCrmStaffByEmail,
  findRegularMemberByEmail,
  findStreamerByEmail,
  duplicateEmailMessage,
  normalizeEmail,
} from '../utils/userEmailScope.js';

const duplicateEmailResponse = (error, res) => {
  const isDuplicate =
    error?.name === 'SequelizeUniqueConstraintError' || error?.original?.code === '23505';
  if (!isDuplicate) return null;
  const detail = String(error?.original?.detail || error?.message || '');
  if (/email/i.test(detail) || error?.fields?.email) {
    return res.status(400).json({
      message:
        'This email is already registered for this account type. Please use a different email.',
    });
  }
  return res.status(400).json({
    message: 'A record with these details already exists.',
  });
};
import { uploadToSpaces, deleteFromSpaces } from '../utils/spacesUpload.js';
import { getCreditSettings, updateCreditSettings } from '../utils/creditSettings.js';
import {
  getSiteSettings,
  updateSiteSettings,
  DEFAULT_SITE_SETTINGS,
} from '../utils/siteSettings.js';
import { sendLoginLinkEmail } from '../utils/emailService.js';
import { scheduleNewUserStreamerEmail } from '../utils/newUserStreamerEmail.js';
import { getEmailFrontendUrl } from '../utils/frontendUrl.js';
import { buildLoginCallbackUrl } from '../utils/universalLinks.js';
import { markUserVerified, markUserUnverified } from '../utils/userCompliance.js';
import {
  formatDuration,
  secondsToHours,
} from '../utils/engagementTracking.js';
import { permanentlyDeleteDatingUser } from '../utils/permanentlyDeleteDatingUser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();

/** Create dating profiles: Super Admin, Admin, or Viewer (create + view only). */
const canCreateDatingUsers = (req) => {
  const role = req.user?.userType;
  return role === 'superadmin' || role === 'admin' || role === 'viewer';
};

/** Edit / delete / verify / online / activate: Super Admin + Admin only. */
const canManageDatingUsers = (req) => {
  const role = req.user?.userType;
  return role === 'superadmin' || role === 'admin';
};

const canPermanentlyDeleteDatingUsers = (req) => canManageDatingUsers(req);

const sendCrmCreatedUserLoginLink = async (userId, email, firstName, req = null) => {
  try {
    const normalizedEmail = String(email || '').toLowerCase().trim();
    if (!normalizedEmail) {
      return { sent: false, error: 'Missing email' };
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');

    await User.update(
      { loginLinkToken: hashedToken, loginLinkExpires: null },
      { where: { id: userId } }
    );

    let loginUrl;
    try {
      loginUrl = buildLoginCallbackUrl(rawToken, {
        linkDelivery: 'web',
        webFallbackBase: getEmailFrontendUrl(),
      });
    } catch {
      loginUrl = null;
    }
    if (!loginUrl) {
      loginUrl = `${getEmailFrontendUrl()}/auth/login-callback?token=${encodeURIComponent(rawToken)}`;
    }
    const displayName = firstName || normalizedEmail.split('@')[0] || 'User';
    const emailResult = await sendLoginLinkEmail(normalizedEmail, displayName, loginUrl, userId, {
      isNewUser: true,
    });

    if (!emailResult.success) {
      if (process.env.NODE_ENV !== 'production' && emailResult.error === 'SMTP not configured') {
        console.log('\n📧 [DEV][CRM] SMTP not configured — use this login link:');
        console.log(loginUrl);
        console.log('');
        return { sent: false, error: emailResult.error, devLoginLink: loginUrl };
      }
      return { sent: false, error: emailResult.error || 'Email send failed' };
    }

    return { sent: true };
  } catch (error) {
    return { sent: false, error: error.message || 'Login email flow failed' };
  }
};

// Multer for product/gift images: memory for Spaces, disk fallback
const wishlistStorage = multer.memoryStorage();
const wishlistUpload = multer({
  storage: wishlistStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'), false);
  },
});
const giftImageUpload = wishlistUpload; // same config, folder set in saveGiftImage
const refillPackImageUpload = wishlistUpload; // same config, folder set in saveRefillPackImage

// Multer for admin profile photo upload (memory for Spaces)
const profilePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: profileImageMulterFilter,
});

// ============================================
// Admin Users Routes (for managing admin accounts)
// ============================================

// @route   GET /api/admin/admins
// @desc    Get all admin users (superadmin, admin, moderator, viewer)
// @access  Admin only
router.get('/admins', protect, admin, notCrmStreamerStaff, async (req, res) => {
  try {
    const admins = await User.findAll({
      where: {
        userType: {
          [Op.in]: CRM_SYSTEM_USER_TYPES,
        },
      },
      include: [
        {
          model: Profile,
          as: 'profile',
          attributes: ['firstName', 'lastName', 'age', 'gender'],
          required: false, // Left join - include users even without profile
        },
      ],
      attributes: ['id', 'email', 'userType', 'isActive', 'isVerified', 'createdAt', 'lastLogin'],
      order: [['createdAt', 'DESC']],
    });

    // Format response to handle cases where profile might be null
    const formattedAdmins = admins.map(admin => ({
      id: admin.id,
      email: admin.email,
      userType: admin.userType,
      isActive: admin.isActive,
      isVerified: admin.isVerified,
      createdAt: admin.createdAt,
      lastLogin: admin.lastLogin,
      profile: admin.profile ? {
        firstName: admin.profile.firstName,
        lastName: admin.profile.lastName,
        age: admin.profile.age,
        gender: admin.profile.gender,
      } : null,
    }));

    res.json({ admins: formattedAdmins });
  } catch (error) {
    console.error('Error fetching admin users:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/admin/admins
// @desc    Create a new admin user
// @access  Superadmin only
router.post(
  '/admins',
  protect,
  superadmin,
  notCrmStreamerStaff,
  [
    body('email')
      .trim()
      .isEmail()
      .withMessage('Enter a valid email address (e.g. staff@yourcompany.com)')
      .normalizeEmail(),
    body('password')
      .trim()
      .notEmpty()
      .withMessage('Password is required')
      .isLength({ min: 6 })
      .withMessage('Password must be at least 6 characters'),
    body('firstName').optional({ values: 'falsy' }).trim(),
    body('lastName').optional({ values: 'falsy' }).trim(),
    body('role')
      .default('admin')
      .isIn(['superadmin', 'admin', 'moderator', 'viewer', 'crm_streamer'])
      .withMessage('Select a valid role'),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const details = errors.array().map((e) => e.msg).join('; ');
        return res.status(400).json({ message: details, errors: errors.array() });
      }

      const { email, password, firstName, lastName, role } = req.body;
      const emailNormalized = email.toLowerCase().trim();
      const displayFirstName =
        (firstName && String(firstName).trim()) ||
        emailNormalized.split('@')[0] ||
        'Admin';
      const passwordToSet = (password && typeof password === 'string' && password.trim().length >= 6)
        ? password.trim()
        : crypto.randomBytes(24).toString('hex');

      const existingCrmStaff = await findCrmStaffByEmail(User, emailNormalized);
      if (existingCrmStaff) {
        return res.status(400).json({
          message: 'A CRM system user with this email already exists. Choose another role or edit the existing account.',
        });
      }

      // Create admin user
      const adminUser = await User.create({
        email: emailNormalized,
        password: passwordToSet, // Will be hashed by User model hooks
        userType: role || 'admin',
        isVerified: true,
        isActive: true,
      });

      // Create profile
      await Profile.create({
        userId: adminUser.id,
        firstName: displayFirstName.trim(),
        lastName: lastName?.trim() || '',
        age: 30,
        gender: 'other',
        bio: 'Administrator',
      });

      res.status(201).json({
        message: 'Admin user created successfully',
        admin: {
          id: adminUser.id,
          email: adminUser.email,
          userType: adminUser.userType,
        },
      });
    } catch (error) {
      console.error('Error creating admin user:', error);
      if (error?.name === 'SequelizeUniqueConstraintError') {
        return res.status(400).json({ message: 'Email address already registered' });
      }
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   PUT /api/admin/admins/:id
// @desc    Update an admin user
// @access  Superadmin only
router.put(
  '/admins/:id',
  protect,
  superadmin,
  [
    body('email').optional().isEmail().normalizeEmail(),
    body('password').optional().isLength({ min: 6 }),
    body('firstName').optional().trim().notEmpty(),
    body('role').optional().isIn(['superadmin', 'admin', 'moderator', 'viewer', 'crm_streamer']),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const details = errors.array().map((e) => e.msg).join('; ');
        return res.status(400).json({ message: details, errors: errors.array() });
      }

      const { id } = req.params;
      const { email, password, firstName, lastName, role } = req.body;

      const adminUser = await User.findByPk(id, {
        include: [{ model: Profile, as: 'profile' }],
      });

      if (!adminUser) {
        return res.status(404).json({ message: 'Admin user not found' });
      }

      if (!CRM_SYSTEM_USER_TYPES.includes(adminUser.userType)) {
        return res.status(400).json({ message: 'User is not a system user' });
      }

      // Update user fields
      if (email) adminUser.email = email.toLowerCase().trim();
      if (password) adminUser.password = password; // Will be hashed by User model hooks
      if (role) adminUser.userType = role;

      await adminUser.save();

      // Update profile if provided
      if (adminUser.profile) {
        if (firstName) adminUser.profile.firstName = firstName.trim();
        if (lastName !== undefined) adminUser.profile.lastName = lastName?.trim() || '';
        await adminUser.profile.save();
      } else if (firstName) {
        // Create profile if it doesn't exist
        await Profile.create({
          userId: adminUser.id,
          firstName: firstName.trim(),
          lastName: lastName?.trim() || '',
          age: 30,
          gender: 'other',
          bio: 'Administrator',
        });
      }

      res.json({
        message: 'Admin user updated successfully',
        admin: {
          id: adminUser.id,
          email: adminUser.email,
          userType: adminUser.userType,
        },
      });
    } catch (error) {
      console.error('Error updating admin user:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   DELETE /api/admin/admins/:id
// @desc    Delete an admin user
// @access  Superadmin only
router.delete('/admins/:id', protect, superadmin, async (req, res) => {
  try {
    const { id } = req.params;

    // Prevent deleting yourself
    if (req.user.id === id) {
      return res.status(400).json({ message: 'You cannot delete your own account' });
    }

    const adminUser = await User.findByPk(id);

    if (!adminUser) {
      return res.status(404).json({ message: 'Admin user not found' });
    }

    if (!CRM_SYSTEM_USER_TYPES.includes(adminUser.userType)) {
      return res.status(400).json({ message: 'User is not a system user' });
    }

    if (adminUser.userType === 'superadmin') {
      return res.status(400).json({ message: 'Super Admin accounts cannot be deleted' });
    }

    // Delete profile first (if exists)
    await Profile.destroy({ where: { userId: id } });

    // Delete user
    await adminUser.destroy();

    res.json({ message: 'Admin user deleted successfully' });
  } catch (error) {
    console.error('Error deleting admin user:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Regular Users Routes (for managing regular users)
// ============================================

// @route   GET /api/admin/crm-events
router.get('/crm-events', protect, admin, async (req, res) => {
  try {
    const unreadOnly = req.query.unreadOnly === '1' || req.query.unreadOnly === 'true';
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const where = unreadOnly ? { readAt: null } : {};
    const events = await CrmEvent.findAll({
      where,
      order: [['createdAt', 'DESC']],
      limit,
    });
    const unreadCount = await CrmEvent.count({ where: { readAt: null } });
    res.json({
      events: events.map(sanitizeCrmEventForClient),
      unreadCount,
    });
  } catch (error) {
    console.error('Error fetching CRM events:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.patch('/crm-events/:id/read', protect, admin, async (req, res) => {
  try {
    const event = await CrmEvent.findByPk(req.params.id);
    if (!event) return res.status(404).json({ message: 'Event not found' });
    event.readAt = new Date();
    await event.save();
    res.json({ event: sanitizeCrmEventForClient(event) });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.post('/crm-events/read-all', protect, admin, async (req, res) => {
  try {
    await CrmEvent.update({ readAt: new Date() }, { where: { readAt: null } });
    res.json({ message: 'All marked as read' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/users
// @desc    Get users. type: all|real|streamers. filter: all|active|inactive|verified|unverified|neverSpent|noSpend7d|noSpend30d
// @access  Superadmin or Viewer
router.get('/users', protect, admin, async (req, res) => {
  try {
    if (req.user.userType === 'crm_streamer') {
      req.query.type = 'real';
      req.query.excludeDummy = '1';
      req.query.registrationComplete = '1';
      req.query.organicOnly = '1';
    }

    const {
      filter,
      type,
      gender,
      createdFrom,
      createdTo,
      newUsers,
      excludeDummy,
      dummyOnly,
      organicOnly,
      registrationComplete,
    } = req.query;

    const isDummyOnly = dummyOnly === '1' || dummyOnly === 'true';

    const andParts = [];
    if (isDummyOnly) {
      andParts.push({ userType: 'regular' });
      andParts.push(onlyDummyUsersEmailWhere());
    } else {
      andParts.push({
        userType: type === 'streamers'
          ? { [Op.in]: ['streamer', 'talent'] }
          : type === 'real'
            ? 'regular'
            : { [Op.notIn]: ['superadmin', 'admin', 'moderator', 'viewer', 'crm_streamer'] },
      });

      // AI companions are managed under AI Companions — keep them out of Streamers
      if (type === 'streamers') {
        andParts.push({ isAiCompanion: { [Op.or]: [false, null] } });
      }

      const skipDummy =
        excludeDummy !== '0' && excludeDummy !== 'false' && (type === 'real' || type === 'all' || !type);
      if (skipDummy) {
        andParts.push(excludeDummyUsersEmailWhere());
      }
    }

    if (organicOnly === '1' || organicOnly === 'true') {
      andParts.push({ isAdminCreated: false });
    }

    // Real users (CRM): hide login-link-only accounts until onboarding is finished
    if (
      !isDummyOnly &&
      (type === 'real' ||
        registrationComplete === '1' ||
        registrationComplete === 'true')
    ) {
      andParts.push({ registrationComplete: true });
    }

    const createdAtFilter = {};
    if (newUsers === '1' || newUsers === 'true') {
      const since = new Date();
      since.setDate(since.getDate() - 7);
      createdAtFilter[Op.gte] = since;
    }
    if (createdFrom) {
      const from = parseLocalDateQuery(createdFrom, false);
      if (from) {
        createdAtFilter[Op.gte] = createdAtFilter[Op.gte]
          ? new Date(Math.max(createdAtFilter[Op.gte].getTime(), from.getTime()))
          : from;
      }
    }
    if (createdTo) {
      const to = parseLocalDateQuery(createdTo, true);
      if (to) {
        createdAtFilter[Op.lte] = to;
      }
    }
    if (createdAtFilter[Op.gte] != null || createdAtFilter[Op.lte] != null) {
      andParts.push({ createdAt: createdAtFilter });
    }
    if (filter === 'active') {
      andParts.push({ isActive: true });
    } else if (filter === 'inactive') {
      andParts.push({ isActive: false });
    } else if (filter === 'verified') {
      andParts.push({ isVerified: true });
    } else if (filter === 'unverified') {
      andParts.push({ isVerified: false });
    } else if (filter === 'neverSpent') {
      andParts.push({
        [Op.or]: [
          { totalCreditsSpent: 0 },
          { totalCreditsSpent: null },
        ],
      });
    } else if (filter === 'noSpend7d') {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      andParts.push({
        [Op.or]: [
          { lastCreditSpentAt: null },
          { lastCreditSpentAt: { [Op.lt]: sevenDaysAgo } },
        ],
      });
    } else if (filter === 'noSpend30d') {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      andParts.push({
        [Op.or]: [
          { lastCreditSpentAt: null },
          { lastCreditSpentAt: { [Op.lt]: thirtyDaysAgo } },
        ],
      });
    }

    const whereClause = andParts.length > 1 ? { [Op.and]: andParts } : andParts[0];

    const profileInclude = {
      model: Profile,
      as: 'profile',
      attributes: ['firstName', 'lastName', 'age', 'gender', 'photos', 'isOnline', 'lastSeen'],
    };

    const normalizedGender = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
    if (['male', 'female', 'other'].includes(normalizedGender)) {
      profileInclude.where = { gender: normalizedGender };
      // When filtering by gender, require a matching profile row.
      profileInclude.required = true;
    }

    const users = await User.findAll({
      where: whereClause,
      include: [
        profileInclude,
      ],
      attributes: [
        'id', 'email', 'userType', 'isActive', 'isVerified', 'isAdminCreated', 'isAiCompanion', 'registrationComplete',
        'createdAt', 'updatedAt', 'lastLogin', 'credits',
        'totalCreditsSpent', 'lastCreditSpentAt', 'vipActive', 'vipExpiresAt', 'subscriptionPlan',
        'subscriptionExpires', 'subscriptionCancelledAt', 'subscriptionEndsAt', 'monthlyCreditRefill',
        'verificationStatus', 'verifiedAt', 'verificationExpiresAt', 'reverifyRequiredAt', 'verificationProvider',
      ],
      order: [['createdAt', 'DESC']],
    });

    res.json({ users });
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

const parseCrmInterests = (raw) => {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const p = JSON.parse(String(raw));
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
};

const CRM_GENDERS = new Set(['male', 'female']);
const CRM_SEEKING = new Set(['male', 'female', 'both']);

/** CRM multipart/JSON: trim, lowercase, first duplicate field, buffers; map common aliases. */
const normalizeCrmGender = (raw) => {
  if (raw == null || raw === '') return null;
  const first = Array.isArray(raw) ? raw[0] : raw;
  const s = Buffer.isBuffer(first)
    ? first.toString('utf8').trim().toLowerCase()
    : String(first).trim().toLowerCase();
  if (CRM_GENDERS.has(s)) return s;
  if (s === 'man' || s === 'm' || s === 'guy') return 'male';
  if (s === 'woman' || s === 'w' || s === 'girl' || s === 'lady') return 'female';
  return null;
};

const normalizeCrmSeeking = (raw) => {
  if (raw == null || raw === '') return null;
  const first = Array.isArray(raw) ? raw[0] : raw;
  const s = Buffer.isBuffer(first)
    ? first.toString('utf8').trim().toLowerCase()
    : String(first).trim().toLowerCase();
  if (CRM_SEEKING.has(s)) return s;
  if (s === 'man') return 'male';
  if (s === 'woman') return 'female';
  return null;
};

// @route   POST /api/admin/check-email
// @desc    CRM: check if email is already registered for the selected account type
// @access  Admin
router.post(
  '/check-email',
  protect,
  admin,
  [
    body('email').isEmail().withMessage('Valid email is required'),
    body('accountType')
      .isIn(['member', 'streamer', 'crm'])
      .withMessage('accountType must be member, streamer, or crm'),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0]?.msg || 'Invalid request' });
      }

      const email = normalizeEmail(req.body.email);
      const { accountType } = req.body;

      let existing = null;
      let intent = 'account';
      if (accountType === 'member') {
        existing = await findRegularMemberByEmail(User, email);
        intent = 'member';
      } else if (accountType === 'streamer') {
        existing = await findStreamerByEmail(User, email);
        intent = 'streamer';
      } else if (accountType === 'crm') {
        existing = await findCrmStaffByEmail(User, email);
        intent = 'crm';
      }

      if (existing) {
        return res.status(200).json({
          exists: true,
          message: duplicateEmailMessage(existing, intent),
        });
      }

      return res.status(200).json({
        exists: false,
        message: 'Email is available',
      });
    } catch (error) {
      console.error('Error checking email:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/admin/users/with-photo
// @desc    CRM: create regular user + profile + main photo in one transaction, then send login email (no orphan users without photo).
// @access  Superadmin or Viewer
router.post(
  '/users/with-photo',
  protect,
  admin,
  profilePhotoUpload.single('photo'),
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to create users' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'Profile photo is required' });
      }

      const email = String(req.body.email || '').toLowerCase().trim();
      const firstName = String(req.body.firstName || '').trim();
      const lastName = String(req.body.lastName || '').trim();
      const age = parseInt(req.body.age, 10);
      const gender = normalizeCrmGender(req.body.gender);
      const seeking = normalizeCrmSeeking(req.body.seeking) || 'both';
      const hometown = req.body.hometown || '';
      const bio = typeof req.body.bio === 'string' ? req.body.bio : '';
      const idealPartner = typeof req.body.idealPartner === 'string' ? req.body.idealPartner : '';
      const interests = parseCrmInterests(req.body.interests);

      if (!email || !email.includes('@')) {
        return res.status(400).json({ message: 'Valid email is required' });
      }
      if (!firstName) {
        return res.status(400).json({ message: 'First name is required' });
      }
      if (!Number.isInteger(age) || age < 18) {
        return res.status(400).json({ message: 'Age must be 18 or older' });
      }
      if (!gender) {
        return res.status(400).json({ message: 'Valid gender is required' });
      }

      const passwordRaw = req.body.password;
      const passwordToSet =
        passwordRaw && typeof passwordRaw === 'string' && passwordRaw.trim().length >= 6
          ? passwordRaw.trim()
          : crypto.randomBytes(24).toString('hex');

      const existingMember = await findRegularMemberByEmail(User, email);
      const duplicateMemberMsg = duplicateEmailMessage(existingMember, 'member');
      if (duplicateMemberMsg) {
        return res.status(400).json({ message: duplicateMemberMsg });
      }

      const city = typeof hometown === 'string' ? (hometown.split(',')[0] || '').trim() : '';
      const country = typeof hometown === 'string' ? (hometown.split(',')[1] || '').trim() : '';

      let user;
      let profile;
      await sequelize.transaction(async (t) => {
        user = await User.create(
          {
            email,
            password: passwordToSet,
            userType: 'regular',
            isVerified: false,
            isActive: true,
            isAdminCreated: true,
            registrationComplete: true,
          },
          { transaction: t }
        );
        profile = await Profile.create(
          {
            userId: user.id,
            firstName,
            lastName: lastName || '',
            age,
            gender,
            bio,
            interests,
            location: { city, country },
            preferences: {
              lookingFor: seeking || 'both',
              description: idealPartner,
            },
            photos: [],
          },
          { transaction: t }
        );
        const image = await normalizeProfileImageBuffer(
          req.file.buffer,
          req.file.mimetype,
          req.file.originalname
        );
        const photoUrl = await uploadToSpaces(
          image.buffer,
          image.mimetype,
          'profiles/photos',
          image.originalname
        );
        const newPhoto = {
          url: photoUrl,
          isPublic: true,
          uploadedAt: new Date().toISOString(),
        };
        await profile.update({ photos: [newPhoto] }, { transaction: t });
      });

      const loginEmail = await sendCrmCreatedUserLoginLink(user.id, user.email, profile.firstName, req);
      await recordCrmNewUserEvent(user, { source: 'crm', profile });
      const streamerWelcomeEmail = await scheduleNewUserStreamerEmail(user, profile);

      res.status(201).json({
        message: loginEmail.sent
          ? 'User created successfully. Login email sent.'
          : 'User created successfully, but login email could not be sent.',
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
        },
        profile: {
          firstName: profile.firstName,
          lastName: profile.lastName,
          age: profile.age,
        },
        loginEmailSent: loginEmail.sent,
        loginEmailError: loginEmail.sent ? null : loginEmail.error,
        streamerWelcomeEmail,
        ...(loginEmail.devLoginLink ? { _devLoginLink: loginEmail.devLoginLink } : {}),
      });
    } catch (error) {
      console.error('Error creating user with photo:', error);
      if (duplicateEmailResponse(error, res)) return;
      const msg = String(error?.message || '');
      if (/heic|image|photo/i.test(msg)) {
        return res.status(400).json({ message: msg });
      }
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/admin/streamers/with-photo
// @desc    CRM: create streamer + profile + main photo in one transaction, then send login email.
// @access  Superadmin or Viewer
router.post(
  '/streamers/with-photo',
  protect,
  admin,
  profilePhotoUpload.single('photo'),
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to create streamers' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'Profile photo is required' });
      }

      const email = String(req.body.email || '').toLowerCase().trim();
      const firstName = String(req.body.firstName || '').trim();
      const lastName = String(req.body.lastName || '').trim();
      const age = req.body.age != null && req.body.age !== '' ? parseInt(req.body.age, 10) : 18;
      const gender = normalizeCrmGender(req.body.gender);
      const seeking = normalizeCrmSeeking(req.body.seeking) || 'both';
      const hometown = req.body.hometown || '';
      const bio = typeof req.body.bio === 'string' ? req.body.bio : '';
      const idealPartner = typeof req.body.idealPartner === 'string' ? req.body.idealPartner : '';
      const interests = parseCrmInterests(req.body.interests);

      if (!email || !email.includes('@')) {
        return res.status(400).json({ message: 'Valid email is required' });
      }
      if (!firstName) {
        return res.status(400).json({ message: 'First name is required' });
      }
      if (!Number.isInteger(age) || age < 18) {
        return res.status(400).json({ message: 'Age must be 18 or older' });
      }
      if (!gender) {
        return res.status(400).json({ message: 'Valid gender is required' });
      }

      const passwordRaw = req.body.password;
      const passwordToSet =
        passwordRaw && typeof passwordRaw === 'string' && passwordRaw.trim().length >= 6
          ? passwordRaw.trim()
          : crypto.randomBytes(24).toString('hex');

      const existingStreamer = await findStreamerByEmail(User, email);
      const duplicateStreamerMsg = duplicateEmailMessage(existingStreamer, 'streamer');
      if (duplicateStreamerMsg) {
        return res.status(400).json({ message: duplicateStreamerMsg });
      }

      const city = typeof hometown === 'string' ? (hometown.split(',')[0] || '').trim() : '';
      const country = typeof hometown === 'string' ? (hometown.split(',')[1] || '').trim() : '';

      let user;
      let profile;
      await sequelize.transaction(async (t) => {
        user = await User.create(
          {
            email,
            password: passwordToSet,
            userType: 'streamer',
            isVerified: false,
            isActive: true,
            isAdminCreated: true,
            registrationComplete: true,
          },
          { transaction: t }
        );
        profile = await Profile.create(
          {
            userId: user.id,
            firstName,
            lastName: lastName || '',
            age,
            gender,
            bio,
            interests,
            location: { city, country },
            preferences: {
              lookingFor: seeking || 'both',
              description: idealPartner,
              videoChat: false,
            },
            photos: [],
          },
          { transaction: t }
        );
        const image = await normalizeProfileImageBuffer(
          req.file.buffer,
          req.file.mimetype,
          req.file.originalname
        );
        const photoUrl = await uploadToSpaces(
          image.buffer,
          image.mimetype,
          'profiles/photos',
          image.originalname
        );
        const newPhoto = {
          url: photoUrl,
          isPublic: true,
          uploadedAt: new Date().toISOString(),
        };
        await profile.update({ photos: [newPhoto] }, { transaction: t });
      });

      const loginEmail = await sendCrmCreatedUserLoginLink(user.id, user.email, profile.firstName, req);

      res.status(201).json({
        message: loginEmail.sent
          ? 'Streamer created successfully. Login email sent.'
          : 'Streamer created successfully, but login email could not be sent.',
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
        },
        profile: {
          firstName: profile.firstName,
          lastName: profile.lastName,
          age: profile.age,
        },
        loginEmailSent: loginEmail.sent,
        loginEmailError: loginEmail.sent ? null : loginEmail.error,
        ...(loginEmail.devLoginLink ? { _devLoginLink: loginEmail.devLoginLink } : {}),
      });
    } catch (error) {
      console.error('Error creating streamer with photo:', error);
      if (duplicateEmailResponse(error, res)) return;
      const msg = String(error?.message || '');
      if (/heic|image|photo/i.test(msg)) {
        return res.status(400).json({ message: msg });
      }
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/admin/users
// @desc    Create a new regular user
// @access  Superadmin or Viewer
router.post(
  '/users',
  protect,
  admin,
  [
    body('email').isEmail().normalizeEmail(),
    body('password').optional().isLength({ min: 6 }),
    body('firstName').trim().notEmpty(),
    body('age').isInt({ min: 18 }),
    body('gender')
      .custom((v) => normalizeCrmGender(v) !== null)
      .withMessage('Gender must be male, female, or other'),
    body('seeking')
      .optional({ checkFalsy: true })
      .custom((v) => normalizeCrmSeeking(v) !== null)
      .withMessage('Seeking must be male, female, or both'),
  ],
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to create users' });
      }

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { email, password, firstName, lastName, age, hometown, bio, interests, idealPartner } = req.body;
      const gender = normalizeCrmGender(req.body.gender);
      const seeking = normalizeCrmSeeking(req.body.seeking) || 'both';
      const passwordToSet = (password && typeof password === 'string' && password.trim().length >= 6)
        ? password.trim()
        : crypto.randomBytes(24).toString('hex');

      const emailNorm = normalizeEmail(email);
      const existingMember = await findRegularMemberByEmail(User, emailNorm);
      if (existingMember) {
        return res.status(400).json({ message: 'A member account with this email already exists' });
      }

      // Create user
      const user = await User.create({
        email: emailNorm,
        password: passwordToSet, // Will be hashed by User model hooks
        userType: 'regular',
        // Real users should also start unverified unless explicitly verified later.
        isVerified: false,
        isActive: true,
        isAdminCreated: true,
        registrationComplete: true,
      });

      const city = typeof hometown === 'string' ? (hometown.split(',')[0] || '').trim() : '';
      const country = typeof hometown === 'string' ? (hometown.split(',')[1] || '').trim() : '';

      // Create profile
      const profile = await Profile.create({
        userId: user.id,
        firstName: firstName.trim(),
        lastName: lastName?.trim() || '',
        age: parseInt(age),
        gender: gender,
        bio: typeof bio === 'string' ? bio : '',
        interests: Array.isArray(interests) ? interests : [],
        location: { city, country },
        preferences: {
          lookingFor: seeking,
          description: typeof idealPartner === 'string' ? idealPartner : '',
        },
      });

      const loginEmail = await sendCrmCreatedUserLoginLink(user.id, user.email, profile.firstName, req);
      await recordCrmNewUserEvent(user, { source: 'crm', profile });
      const streamerWelcomeEmail = await scheduleNewUserStreamerEmail(user, profile);

      res.status(201).json({
        message: loginEmail.sent
          ? 'User created successfully. Login email sent.'
          : 'User created successfully, but login email could not be sent.',
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
        },
        profile: {
          firstName: profile.firstName,
          lastName: profile.lastName,
          age: profile.age,
        },
        loginEmailSent: loginEmail.sent,
        loginEmailError: loginEmail.sent ? null : loginEmail.error,
        streamerWelcomeEmail,
        ...(loginEmail.devLoginLink ? { _devLoginLink: loginEmail.devLoginLink } : {}),
      });
    } catch (error) {
      console.error('Error creating user:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/admin/streamers
// @desc    Create a new streamer (talent) user from CRM
// @access  Superadmin or Viewer
router.post(
  '/streamers',
  protect,
  admin,
  [
    body('email').isEmail().normalizeEmail(),
    body('password').optional().isLength({ min: 6 }),
    body('firstName').trim().notEmpty(),
    body('age').optional().isInt({ min: 18 }),
    body('gender')
      .custom((v) => normalizeCrmGender(v) !== null)
      .withMessage('Gender must be male, female, or other'),
    body('seeking')
      .optional({ checkFalsy: true })
      .custom((v) => normalizeCrmSeeking(v) !== null)
      .withMessage('Seeking must be male, female, or both'),
  ],
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to create streamers' });
      }
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
      const { email, password, firstName, lastName, age, hometown, bio, interests, idealPartner } = req.body;
      const gender = normalizeCrmGender(req.body.gender);
      const seeking = normalizeCrmSeeking(req.body.seeking) || 'both';
      const passwordToSet = (password && typeof password === 'string' && password.trim().length >= 6)
        ? password.trim()
        : crypto.randomBytes(24).toString('hex');
      const emailNorm = normalizeEmail(email);
      const existingStreamer = await findStreamerByEmail(User, emailNorm);
      if (existingStreamer) {
        return res.status(400).json({ message: 'A streamer account with this email already exists' });
      }
      const user = await User.create({
        email: emailNorm,
        password: passwordToSet,
        userType: 'streamer',
        // New streamers should not be auto-verified.
        // Verification must be granted explicitly from CRM moderation flow.
        isVerified: false,
        isActive: true,
        isAdminCreated: true,
        registrationComplete: true,
      });

      const city = typeof hometown === 'string' ? (hometown.split(',')[0] || '').trim() : '';
      const country = typeof hometown === 'string' ? (hometown.split(',')[1] || '').trim() : '';
      const profile = await Profile.create({
        userId: user.id,
        firstName: firstName.trim(),
        lastName: (lastName && String(lastName).trim()) || '',
        age: age != null ? parseInt(age, 10) : 18,
        gender,
        bio: typeof bio === 'string' ? bio : '',
        interests: Array.isArray(interests) ? interests : [],
        location: { city, country },
        preferences: {
          lookingFor: seeking,
          description: typeof idealPartner === 'string' ? idealPartner : '',
          // Streamers are created with video chat off by default from CRM.
          videoChat: false,
        },
      });

      const loginEmail = await sendCrmCreatedUserLoginLink(user.id, user.email, profile.firstName, req);

      res.status(201).json({
        message: loginEmail.sent
          ? 'Streamer created successfully. Login email sent.'
          : 'Streamer created successfully, but login email could not be sent.',
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
        },
        profile: {
          firstName: profile.firstName,
          lastName: profile.lastName,
          age: profile.age,
        },
        loginEmailSent: loginEmail.sent,
        loginEmailError: loginEmail.sent ? null : loginEmail.error,
        ...(loginEmail.devLoginLink ? { _devLoginLink: loginEmail.devLoginLink } : {}),
      });
    } catch (error) {
      console.error('Error creating streamer:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   PUT /api/admin/users/:id/toggle-active
// @desc    Toggle user active status
// @access  Superadmin or Admin
router.put('/users/:id/toggle-active', protect, admin, notCrmStreamerStaff, async (req, res) => {
  try {
    if (!canManageDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to update users' });
    }

    const { id } = req.params;
    const { isActive } = req.body;

    const user = await User.findByPk(id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Prevent toggling admin users
    const adminRoles = ['superadmin', 'admin', 'moderator', 'viewer'];
    if (adminRoles.includes(user.userType)) {
      return res.status(400).json({ message: 'Cannot toggle status of admin users' });
    }

    user.isActive = isActive !== undefined ? isActive : !user.isActive;
    await user.save();

    res.json({
      message: 'User status updated successfully',
      user: {
        id: user.id,
        isActive: user.isActive,
      },
    });
  } catch (error) {
    console.error('Error toggling user status:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/users/:id/toggle-verified
// @desc    Toggle user verified status
// @access  Superadmin or Admin
router.put('/users/:id/toggle-verified', protect, admin, notCrmStreamerStaff, async (req, res) => {
  try {
    if (!canManageDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to toggle verification' });
    }

    const { id } = req.params;
    const { isVerified } = req.body;

    const user = await User.findByPk(id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Prevent toggling admin users
    const adminRoles = ['superadmin', 'admin', 'moderator', 'viewer'];
    if (adminRoles.includes(user.userType)) {
      return res.status(400).json({ message: 'Cannot toggle verification of admin users' });
    }

    const shouldVerify = isVerified !== undefined ? Boolean(isVerified) : !user.isVerified;
    if (shouldVerify) {
      await markUserVerified(user, { provider: 'crm_manual' });
    } else {
      await markUserUnverified(user, 'manual_unverify');
    }

    res.json({
      message: 'User verification status updated successfully',
      user: {
        id: user.id,
        isVerified: user.isVerified,
        verificationStatus: user.verificationStatus,
        verifiedAt: user.verifiedAt,
        verificationExpiresAt: user.verificationExpiresAt,
      },
    });
  } catch (error) {
    console.error('Error toggling user verification:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/admin/users/purge-email
// @desc    Permanently delete a dating user by email (recovery when email still blocked after remove)
// @access  Superadmin or Viewer
router.post(
  '/users/purge-email',
  protect,
  admin,
  [
    body('email').isEmail().withMessage('Valid email is required'),
    body('accountType')
      .isIn(['member', 'streamer'])
      .withMessage('accountType must be member or streamer'),
  ],
  async (req, res) => {
    try {
      if (!canPermanentlyDeleteDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to delete users' });
      }

      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0]?.msg || 'Invalid request' });
      }

      const email = normalizeEmail(req.body.email);
      const { accountType } = req.body;

      const user =
        accountType === 'streamer'
          ? await findStreamerByEmail(User, email)
          : await findRegularMemberByEmail(User, email);

      if (!user) {
        return res.status(404).json({
          message: `No ${accountType} account found with this email`,
        });
      }

      await permanentlyDeleteDatingUser(user);

      return res.json({
        message: 'User and all related data permanently deleted',
        deletedEmail: email,
        accountType,
      });
    } catch (error) {
      console.error('Error purging user by email:', error);
      if (error.statusCode === 400) {
        return res.status(400).json({ message: error.message });
      }
      return res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   DELETE /api/admin/users/:id
// @desc    Permanently delete a dating user (member or streamer) and all related data
// @access  Superadmin or Viewer
router.delete('/users/:id', protect, admin, async (req, res) => {
  try {
    if (!canPermanentlyDeleteDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to delete users' });
    }

    const { id } = req.params;

    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.isAiCompanion) {
      return res.status(400).json({
        message: 'AI companions cannot be deleted from CRM. Deactivate them instead.',
      });
    }

    await permanentlyDeleteDatingUser(user);

    res.json({
      message: 'User and all related data permanently deleted',
      deletedEmail: user.email,
    });
  } catch (error) {
    console.error('Error deleting user:', error);
    if (error.statusCode === 400) {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   DELETE /api/admin/users
// @desc    Permanently delete all dating users (optionally by type: all|real|streamers)
// @access  Superadmin only
router.delete('/users', protect, superadmin, async (req, res) => {
  try {
    const { type = 'all' } = req.query;

    const where = {
      userType:
        type === 'streamers'
          ? { [Op.in]: ['streamer', 'talent'] }
          : type === 'real'
            ? 'regular'
            : { [Op.notIn]: ['superadmin', 'admin', 'moderator', 'viewer', 'crm_streamer'] },
    };
    if (type === 'streamers') {
      where.isAiCompanion = { [Op.or]: [false, null] };
    }

    const users = await User.findAll({
      where,
      attributes: ['id', 'userType', 'email'],
    });

    if (users.length === 0) {
      return res.json({ message: 'No users matched the selected type', deletedCount: 0 });
    }

    let deletedCount = 0;
    const failures = [];
    for (const user of users) {
      try {
        await permanentlyDeleteDatingUser(user);
        deletedCount++;
      } catch (err) {
        failures.push({ id: user.id, email: user.email, error: err.message });
      }
    }

    return res.json({
      message: `Permanently deleted ${deletedCount} user(s)`,
      deletedCount,
      failures,
    });
  } catch (error) {
    console.error('Error deleting users in bulk:', error);
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/profiles
// @desc    List profiles for CRM (regular users + streamers). filter: all|verified|unverified|active|inactive. gender: male|female|other (optional)
// @access  Admin only
router.get('/profiles', protect, admin, async (req, res) => {
  try {
    const { filter, gender } = req.query;
    const whereUser = {
      userType: { [Op.in]: ['regular', 'streamer', 'talent'] },
    };
    if (filter === 'active') whereUser.isActive = true;
    else if (filter === 'inactive') whereUser.isActive = false;
    else if (filter === 'verified') whereUser.isVerified = true;
    else if (filter === 'unverified') whereUser.isVerified = false;

    const normalizedGender = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
    const profileWhere = {};
    if (['male', 'female', 'other'].includes(normalizedGender)) {
      profileWhere.gender = normalizedGender;
    }

    const users = await User.findAll({
      where: whereUser,
      include: [
        {
          model: Profile,
          as: 'profile',
          required: true,
          ...(Object.keys(profileWhere).length > 0 && { where: profileWhere }),
          attributes: ['userId', 'firstName', 'lastName', 'age', 'gender', 'photos', 'bio', 'location', 'isOnline', 'lastSeen'],
        },
      ],
      attributes: ['id', 'email', 'userType', 'isActive', 'isVerified', 'credits', 'subscriptionPlan', 'subscriptionExpires', 'subscriptionCancelledAt', 'subscriptionEndsAt', 'monthlyCreditRefill', 'createdAt'],
      order: [['createdAt', 'DESC']],
    });
    const profiles = users.map((u) => ({
      ...u.profile?.toJSON?.(),
      id: u.profile?.id,
      userId: u.id,
      user: {
        id: u.id,
        email: u.email,
        userType: u.userType,
        isActive: u.isActive,
        isVerified: u.isVerified,
        credits: u.credits,
        subscriptionPlan: u.subscriptionPlan,
        subscriptionExpires: u.subscriptionExpires,
        monthlyCreditRefill: u.monthlyCreditRefill,
        createdAt: u.createdAt,
      },
    }));
    res.json({ profiles });
  } catch (error) {
    console.error('Error fetching profiles:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/profiles/:userId
// @desc    Get single profile by userId for CRM (includes subscription so CRM reflects cancel)
// @access  Admin only
router.get('/profiles/:userId', protect, admin, async (req, res) => {
  try {
    const userId = req.params.userId;
    const user = await User.findByPk(userId, {
      include: [{ model: Profile, as: 'profile', required: false }],
      attributes: ['id', 'email', 'userType', 'isActive', 'isVerified', 'credits', 'subscriptionPlan', 'subscriptionExpires', 'subscriptionCancelledAt', 'subscriptionEndsAt', 'monthlyCreditRefill', 'createdAt'],
    });
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!user.profile && !['superadmin', 'admin', 'moderator', 'viewer'].includes(user.userType)) {
      return res.status(404).json({ message: 'Profile not found' });
    }
    const profile = user.profile ? user.profile.toJSON() : {};
    profile.userId = user.id;
    profile.user = {
      id: user.id,
      email: user.email,
      userType: user.userType,
      isActive: user.isActive,
      isVerified: user.isVerified,
      credits: user.credits,
      subscriptionPlan: user.subscriptionPlan,
      subscriptionExpires: user.subscriptionExpires,
      subscriptionCancelledAt: user.subscriptionCancelledAt,
      subscriptionEndsAt: user.subscriptionEndsAt,
      monthlyCreditRefill: user.monthlyCreditRefill,
      createdAt: user.createdAt,
    };
    res.json({ profile });
  } catch (error) {
    console.error('Error fetching profile:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/admin/profiles/:userId/photo
// @desc    Upload profile photo for a user (CRM create user flow)
// @access  Admin only
router.post(
  '/profiles/:userId/photo',
  protect,
  admin,
  profilePhotoUpload.single('photo'),
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to upload photos' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }
      const userId = req.params.userId;
      if (!userId) {
        return res.status(400).json({ message: 'Invalid user ID' });
      }
      const profile = await Profile.findOne({ where: { userId } });
      if (!profile) {
        return res.status(404).json({ message: 'Profile not found' });
      }
      const image = await normalizeProfileImageBuffer(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname
      );
      const photoUrl = await uploadToSpaces(
        image.buffer,
        image.mimetype,
        'profiles/photos',
        image.originalname
      );
      const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
      if (photos.length > 0 && photos[0]?.url && photos[0].url.includes('digitaloceanspaces.com')) {
        try {
          await deleteFromSpaces(photos[0].url);
        } catch (e) {
          // continue
        }
      }
      const newPhoto = {
        url: photoUrl,
        isPublic: true,
        uploadedAt: new Date().toISOString(),
      };
      if (photos.length > 0) photos[0] = newPhoto;
      else photos.push(newPhoto);
      await profile.update({ photos });
      res.json({ message: 'Photo uploaded successfully', photo: { url: photoUrl }, photos });
    } catch (error) {
      console.error('Admin profile photo upload error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/admin/profiles/:userId/photos/add
// @desc    Add gallery photo for a user (CRM registration wizard)
// @access  Admin only
router.post(
  '/profiles/:userId/photos/add',
  protect,
  admin,
  profilePhotoUpload.single('photo'),
  async (req, res) => {
    try {
      if (!canCreateDatingUsers(req)) {
        return res.status(403).json({ message: 'You do not have permission to upload photos' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }
      const userId = req.params.userId;
      const profile = await Profile.findOne({ where: { userId } });
      if (!profile) {
        return res.status(404).json({ message: 'Profile not found' });
      }
      const image = await normalizeProfileImageBuffer(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname
      );
      const photoUrl = await uploadToSpaces(
        image.buffer,
        image.mimetype,
        'profiles/photos',
        image.originalname
      );
      const isPublic =
        req.body.isPublic !== undefined
          ? req.body.isPublic === 'true' || req.body.isPublic === true
          : true;
      const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
      photos.push({
        url: photoUrl,
        isPublic,
        uploadedAt: new Date().toISOString(),
      });
      await profile.update({ photos });
      await profile.reload();
      res.json({
        message: 'Gallery photo added successfully',
        photo: { url: photoUrl },
        photos: profile.photos,
      });
    } catch (error) {
      console.error('Admin gallery photo upload error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   DELETE /api/admin/profiles/:userId/photo
// @desc    Delete profile photo (first/main photo) for a user
// @access  Admin only
router.delete('/profiles/:userId/photo', protect, admin, async (req, res) => {
  try {
    if (!canManageDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to delete photos' });
    }
    const userId = req.params.userId;
    const profile = await Profile.findOne({ where: { userId } });
    if (!profile) return res.status(404).json({ message: 'Profile not found' });
    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    if (photos.length === 0) return res.json({ message: 'No photo to delete', photos: [] });
    const first = photos[0];
    if (first?.url && first.url.includes('digitaloceanspaces.com')) {
      try { await deleteFromSpaces(first.url); } catch (e) { /* ignore */ }
    }
    const updated = photos.slice(1);
    await profile.update({ photos: updated });
    res.json({ message: 'Photo deleted', photos: updated });
  } catch (error) {
    console.error('Admin delete profile photo error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/profiles/:userId/online
// @desc    Set profile online status (for CRM: show user as online/offline)
// @access  Admin only
router.put('/profiles/:userId/online', protect, admin, notCrmStreamerStaff, async (req, res) => {
  try {
    if (!canManageDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to update profiles' });
    }

    const userId = req.params.userId;
    const { isOnline } = req.body;
    const profile = await Profile.findOne({ where: { userId } });
    if (!profile) return res.status(404).json({ message: 'Profile not found' });
    const value = isOnline === true || isOnline === 'true';
    await profile.update({
      isOnline: value,
      lastSeen: value ? new Date() : profile.lastSeen,
    });
    await profile.reload();
    res.json({ message: 'Online status updated', isOnline: profile.isOnline, lastSeen: profile.lastSeen });
  } catch (error) {
    console.error('Admin set online error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/profiles/:userId
// @desc    Update profile data (CRM edit streamer profile)
// @access  Admin only
router.put('/profiles/:userId', protect, admin, async (req, res) => {
  try {
    if (!canManageDatingUsers(req)) {
      return res.status(403).json({ message: 'You do not have permission to update profiles' });
    }

    const userId = req.params.userId;
    const { firstName, lastName, age, gender, bio, location } = req.body;
    const profile = await Profile.findOne({ where: { userId } });
    if (!profile) return res.status(404).json({ message: 'Profile not found' });
    const updates = {};
    if (firstName != null) updates.firstName = String(firstName).trim();
    if (lastName != null) updates.lastName = String(lastName || '').trim();
    if (age != null) updates.age = parseInt(age, 10) || 18;
    if (gender != null) {
      if (!['male', 'female'].includes(gender)) {
        return res.status(400).json({ message: 'Gender must be male or female' });
      }
      updates.gender = gender;
    }
    if (bio != null) updates.bio = String(bio).trim().slice(0, 1000);
    if (location != null && typeof location === 'object') {
      updates.location = {
        ...(profile.location || {}),
        city: location.city != null ? String(location.city).trim() : (profile.location?.city),
        country: location.country != null ? String(location.country).trim() : (profile.location?.country),
      };
    }
    await profile.update(updates);
    await profile.reload();
    res.json({ message: 'Profile updated', profile });
  } catch (error) {
    console.error('Admin update profile error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Admin: View all conversations (monitor users & streamers)
// ============================================

const CRM_DATING_USER_TYPES = ['regular', 'streamer', 'talent'];

const isSystemContactMessageContent = (content) => {
  const raw = String(content || '').toLowerCase().trim();
  return raw.includes('added you to my contacts') || raw.includes('removed you from my contacts');
};

const isCrmCountableMessage = (message) => {
  if (!message?.chatId) return false;
  if (isSystemContactMessageContent(message.content)) return false;
  if (String(message.content || '').trim()) return true;
  if (message.mediaUrl) return true;
  return false;
};

const isCrmEligibleConversationUser = (user) => {
  if (!user || !CRM_DATING_USER_TYPES.includes(user.userType)) return false;
  const profile = user.profile;
  if (!profile || !String(profile.firstName || '').trim()) return false;
  // AI companions are visible in CRM conversation watch
  if (user.isAiCompanion) return true;
  if (isDummyUserEmail(user.email)) return false;
  if (user.registrationComplete === false) return false;
  return true;
};

const serializeCrmConversationUser = (u) =>
  u
    ? {
        id: u.id,
        email: u.email,
        userType: u.userType,
        isAiCompanion: !!u.isAiCompanion,
        registrationComplete: u.registrationComplete,
        profile: u.profile,
      }
    : null;

// @route   GET /api/admin/conversations
// @desc    List chats with real messages between completed dating profiles only
// @access  Admin only
router.get('/conversations', protect, admin, async (req, res) => {
  try {
    const { type, aiId } = req.query; // optional: 'real', 'streamers', 'ai', and optional ai companion id

    const candidateMessages = await Message.findAll({
      attributes: ['chatId', 'content', 'mediaUrl'],
      where: { isDeleted: false, chatId: { [Op.ne]: null } },
    });
    const chatIdsWithMessages = [
      ...new Set(candidateMessages.filter(isCrmCountableMessage).map((m) => m.chatId)),
    ];

    if (chatIdsWithMessages.length === 0) {
      return res.json({ conversations: [] });
    }

    const chats = await Chat.findAll({
      where: { id: { [Op.in]: chatIdsWithMessages } },
      include: [
        {
          model: User,
          as: 'user1Data',
          attributes: ['id', 'email', 'userType', 'isAiCompanion', 'registrationComplete'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }],
        },
        {
          model: User,
          as: 'user2Data',
          attributes: ['id', 'email', 'userType', 'isAiCompanion', 'registrationComplete'],
          include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }],
        },
      ],
      order: [['lastMessageAt', 'DESC']],
    });
    let list = chats.map((c) => ({
      id: c.id,
      user1Id: c.user1Id,
      user2Id: c.user2Id,
      user1: serializeCrmConversationUser(c.user1Data),
      user2: serializeCrmConversationUser(c.user2Data),
      lastMessageAt: c.lastMessageAt,
      lastMessage: c.lastMessage,
      unreadCountUser1: c.unreadCountUser1,
      unreadCountUser2: c.unreadCountUser2,
    }));

    list = list.filter(
      (c) => isCrmEligibleConversationUser(c.user1) && isCrmEligibleConversationUser(c.user2)
    );

    if (type === 'real') {
      list = list.filter(
        (c) =>
          c.user1?.userType === 'regular' &&
          c.user2?.userType === 'regular' &&
          !c.user1?.isAiCompanion &&
          !c.user2?.isAiCompanion
      );
    } else if (type === 'streamers') {
      list = list.filter(
        (c) =>
          (!c.user1?.isAiCompanion &&
            !c.user2?.isAiCompanion &&
            (['streamer', 'talent'].includes(c.user1?.userType) ||
              ['streamer', 'talent'].includes(c.user2?.userType)))
      );
    } else if (type === 'ai') {
      list = list.filter((c) => c.user1?.isAiCompanion || c.user2?.isAiCompanion);
      if (aiId) {
        const id = String(aiId);
        list = list.filter((c) => String(c.user1Id) === id || String(c.user2Id) === id);
      }
    }

    res.json({ conversations: list });
  } catch (error) {
    console.error('Admin conversations error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/conversations/:chatId/messages
// @desc    Get full message history for a chat. Admin read-only watch.
// @access  Admin only
router.get('/conversations/:chatId/messages', protect, admin, async (req, res) => {
  try {
    const { chatId } = req.params;
    const chat = await Chat.findByPk(chatId, {
      include: [
        { model: User, as: 'user1Data', attributes: ['id', 'email', 'userType', 'isAiCompanion'], include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }] },
        { model: User, as: 'user2Data', attributes: ['id', 'email', 'userType', 'isAiCompanion'], include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName', 'photos'] }] },
      ],
    });
    if (!chat) return res.status(404).json({ message: 'Conversation not found' });
    let messages = await Message.findAll({
      where: { chatId, isDeleted: false },
      include: [
        { model: User, as: 'senderData', attributes: ['id', 'email', 'userType', 'isAiCompanion'], include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName'] }] },
        { model: User, as: 'receiverData', attributes: ['id', 'email', 'userType', 'isAiCompanion'], include: [{ model: Profile, as: 'profile', attributes: ['firstName', 'lastName'] }] },
      ],
      // Use raw DB column name because Message model uses created_at
      order: [['created_at', 'ASC']],
    });

    // Hide system add/remove-contact messages from CRM conversation view
    messages = messages.filter((m) => {
      const raw = (m.content || '').toLowerCase().trim();
      if (!raw) return true;
      if (raw.includes('added you to my contacts') || raw.includes('removed you from my contacts')) {
        return false;
      }
      return true;
    });
    res.json({
      chat: {
        id: chat.id,
        user1: chat.user1Data,
        user2: chat.user2Data,
      },
      messages: messages.map((m) => ({
        id: m.id,
        sender: m.sender,
        receiver: m.receiver,
        senderData: m.senderData,
        receiverData: m.receiverData,
        content: m.content,
        mediaUrl: m.mediaUrl,
        messageType: m.messageType,
        isRead: m.isRead,
        createdAt: m.createdAt,
      })),
    });
  } catch (error) {
    console.error('Admin conversation messages error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Stats Routes
// ============================================

// @route   GET /api/admin/users/stats
// @desc    Get user statistics
// @access  Admin only
router.get('/users/stats', protect, admin, async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const NON_ADMIN_USER_TYPES = ['superadmin', 'admin', 'moderator', 'viewer'];

    const totalUsers = await User.count({
      where: {
        userType: {
          [Op.notIn]: NON_ADMIN_USER_TYPES,
        },
      },
    });

    const activeUsers = await User.count({
      where: {
        userType: {
          [Op.notIn]: NON_ADMIN_USER_TYPES,
        },
        isActive: true,
      },
    });

    const verifiedUsers = await User.count({
      where: {
        userType: {
          [Op.notIn]: NON_ADMIN_USER_TYPES,
        },
        isVerified: true,
      },
    });

    const newUsersToday = await User.count({
      where: {
        userType: {
          [Op.notIn]: NON_ADMIN_USER_TYPES,
        },
        createdAt: {
          [Op.gte]: today,
        },
      },
    });

    // Profile gender split (profiles are 1:1 with users via userId)
    const maleProfiles = await Profile.count({
      where: { gender: 'male' },
      include: [
        {
          model: User,
          as: 'user',
          required: true,
          attributes: [],
          where: {
            userType: { [Op.notIn]: NON_ADMIN_USER_TYPES },
          },
        },
      ],
    });
    const femaleProfiles = await Profile.count({
      where: { gender: 'female' },
      include: [
        {
          model: User,
          as: 'user',
          required: true,
          attributes: [],
          where: {
            userType: { [Op.notIn]: NON_ADMIN_USER_TYPES },
          },
        },
      ],
    });

    res.json({
      totalUsers,
      activeUsers,
      verifiedUsers,
      newUsersToday,
      maleProfiles,
      femaleProfiles,
    });
  } catch (error) {
    console.error('Error fetching user stats:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/reports/stats
// @desc    Get reports statistics
// @access  Admin only
router.get('/reports/stats', protect, admin, async (req, res) => {
  try {
    const totalReports = await Report.count();
    const pendingReports = await Report.count({
      where: {
        status: 'pending',
      },
    });

    res.json({
      totalReports,
      pendingReports,
    });
  } catch (error) {
    console.error('Error fetching report stats:', error);
    res.json({
      totalReports: 0,
      pendingReports: 0,
    });
  }
});

// ============================================
// Wishlist Categories (for CRM category + product management)
// ============================================

router.get('/wishlist-categories', protect, admin, async (req, res) => {
  try {
    const categories = await WishlistCategory.findAll({
      order: [['sortOrder', 'ASC'], ['name', 'ASC']],
    });
    res.json({ categories });
  } catch (error) {
    console.error('Error fetching wishlist categories:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.post(
  '/wishlist-categories',
  protect,
  admin,
  [body('name').trim().notEmpty(), body('slug').trim().notEmpty()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const { name, slug, sortOrder } = req.body;
      const cat = await WishlistCategory.create({
        name: name.trim(),
        slug: (slug || name).trim().toLowerCase().replace(/\s+/g, '-'),
        sortOrder: sortOrder != null ? parseInt(sortOrder, 10) : 0,
      });
      res.status(201).json({ category: cat });
    } catch (error) {
      console.error('Error creating wishlist category:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

router.put(
  '/wishlist-categories/:id',
  protect,
  admin,
  [body('name').optional().trim().notEmpty(), body('slug').optional().trim().notEmpty()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const cat = await WishlistCategory.findByPk(req.params.id);
      if (!cat) return res.status(404).json({ message: 'Category not found' });
      if (req.body.name) cat.name = req.body.name.trim();
      if (req.body.slug) cat.slug = req.body.slug.trim().toLowerCase().replace(/\s+/g, '-');
      if (req.body.sortOrder != null) cat.sortOrder = parseInt(req.body.sortOrder, 10);
      if (req.body.isActive != null) cat.isActive = !!req.body.isActive;
      await cat.save();
      res.json({ category: cat });
    } catch (error) {
      console.error('Error updating wishlist category:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

router.delete('/wishlist-categories/:id', protect, admin, async (req, res) => {
  try {
    const cat = await WishlistCategory.findByPk(req.params.id);
    if (!cat) return res.status(404).json({ message: 'Category not found' });
    await WishlistProduct.destroy({ where: { categoryId: cat.id } });
    await cat.destroy();
    res.json({ message: 'Category deleted' });
  } catch (error) {
    console.error('Error deleting wishlist category:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Wishlist Products (with image upload)
// ============================================

router.get('/wishlist-products', protect, admin, async (req, res) => {
  try {
    const { categoryId } = req.query;
    const where = {};
    if (categoryId) where.categoryId = categoryId;
    const products = await WishlistProduct.findAll({
      where,
      include: [{ model: WishlistCategory, as: 'category', attributes: ['id', 'name', 'slug'] }],
      order: [['sortOrder', 'ASC'], ['name', 'ASC']],
    });
    res.json({ products });
  } catch (error) {
    console.error('Error fetching wishlist products:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

/**
 * Upload wishlist product image to DigitalOcean Spaces (folder: wishlist/).
 * When DO_SPACES_* env vars are set, always uses Spaces. Falls back to local disk only when Spaces is not configured.
 */
async function saveProductImage(req, file) {
  if (!file || !file.buffer) return null;

  const spacesConfigured = !!(
    process.env.DO_SPACES_ENDPOINT &&
    process.env.DO_SPACES_KEY &&
    process.env.DO_SPACES_SECRET &&
    process.env.DO_SPACES_NAME
  );

  if (spacesConfigured) {
    // Always save wishlist product images in DigitalOcean Spaces under wishlist/ folder
    const url = await uploadToSpaces(file.buffer, file.mimetype, 'wishlist', file.originalname || '');
    return url;
  }

  // Fallback to local uploads/wishlist only when Spaces is not configured
  const ext = (file.originalname || '').split('.').pop() || 'jpg';
  const filename = `${uuidv4()}.${ext}`;
  const dir = path.join(__dirname, '..', 'uploads', 'wishlist');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), file.buffer);
  const base = req.protocol + '://' + req.get('host');
  return `${base}/uploads/wishlist/${filename}`;
}

/** Save gift catalog image to Spaces (folder: gifts/) or local uploads/gifts */
async function saveGiftImage(req, file) {
  if (!file || !file.buffer) return null;
  const spacesConfigured = !!(
    process.env.DO_SPACES_ENDPOINT &&
    process.env.DO_SPACES_KEY &&
    process.env.DO_SPACES_SECRET &&
    process.env.DO_SPACES_NAME
  );
  if (spacesConfigured) {
    return await uploadToSpaces(file.buffer, file.mimetype, 'gifts', file.originalname || '');
  }
  const ext = (file.originalname || '').split('.').pop() || 'jpg';
  const filename = `${uuidv4()}.${ext}`;
  const dir = path.join(__dirname, '..', 'uploads', 'gifts');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), file.buffer);
  const base = req.protocol + '://' + req.get('host');
  return `${base}/uploads/gifts/${filename}`;
}

/** Save present category image to Spaces (folder: present-categories/) or local uploads/present-categories */
async function saveCategoryImage(req, file) {
  if (!file || !file.buffer) return null;
  const spacesConfigured = !!(
    process.env.DO_SPACES_ENDPOINT &&
    process.env.DO_SPACES_KEY &&
    process.env.DO_SPACES_SECRET &&
    process.env.DO_SPACES_NAME
  );
  if (spacesConfigured) {
    return await uploadToSpaces(file.buffer, file.mimetype, 'present-categories', file.originalname || '');
  }
  const ext = (file.originalname || '').split('.').pop() || 'jpg';
  const filename = `${uuidv4()}.${ext}`;
  const dir = path.join(__dirname, '..', 'uploads', 'present-categories');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), file.buffer);
  const base = req.protocol + '://' + req.get('host');
  return `${base}/uploads/present-categories/${filename}`;
}

// ============================================
// Refill pack images (for CRM refill popup)
// ============================================

// @route   POST /api/admin/refill-pack-image
// @desc    Upload image for a refill pack and return public URL
// @access  Admin only
router.post(
  '/refill-pack-image',
  protect,
  admin,
  refillPackImageUpload.single('image'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
      }
      const url = await saveRefillPackImage(req, req.file);
      if (!url) {
        return res.status(500).json({ message: 'Failed to save image' });
      }
      res.json({ url });
    } catch (error) {
      console.error('Refill pack image upload error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

/** Save refill pack image to Spaces (folder: refill-packs/) or local uploads/refill-packs */
async function saveRefillPackImage(req, file) {
  if (!file || !file.buffer) return null;
  const spacesConfigured = !!(
    process.env.DO_SPACES_ENDPOINT &&
    process.env.DO_SPACES_KEY &&
    process.env.DO_SPACES_SECRET &&
    process.env.DO_SPACES_NAME
  );
  if (spacesConfigured) {
    return await uploadToSpaces(file.buffer, file.mimetype, 'refill-packs', file.originalname || '');
  }
  const ext = (file.originalname || '').split('.').pop() || 'jpg';
  const filename = `${uuidv4()}.${ext}`;
  const dir = path.join(__dirname, '..', 'uploads', 'refill-packs');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), file.buffer);
  const base = req.protocol + '://' + req.get('host');
  return `${base}/uploads/refill-packs/${filename}`;
}

// ============================================
// Virtual Gifts (Gift Catalog) – admin CRUD
// ============================================

router.get('/gift-catalog', protect, admin, async (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === '1';
    const gifts = await GiftCatalog.findAll({
      where: includeInactive ? {} : { isActive: true },
      order: [['creditCost', 'ASC'], ['name', 'ASC']],
    });
    res.json({ gifts });
  } catch (error) {
    console.error('Error fetching gift catalog:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.post(
  '/gift-catalog',
  protect,
  admin,
  giftImageUpload.single('image'),
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('category').trim().notEmpty().withMessage('Category is required'),
    body('type').optional().isIn(['virtual', 'physical', 'both']),
    body('creditCost').optional().isInt({ min: 0 }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const { name, description, category, type, creditCost, isActive } = req.body;
      let imageUrl = (req.body.imageUrl && req.body.imageUrl.trim()) || null;
      if (req.file) {
        const url = await saveGiftImage(req, req.file);
        if (url) imageUrl = url;
      }
      const gift = await GiftCatalog.create({
        name: name.trim(),
        description: (description || '').trim() || null,
        category: category || 'other',
        type: type || 'virtual',
        imageUrl,
        creditCost: creditCost != null ? parseInt(creditCost, 10) : 0,
        isActive: isActive !== undefined ? !!isActive : true,
      });
      res.status(201).json({ gift });
    } catch (error) {
      console.error('Error creating gift:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

router.put(
  '/gift-catalog/:id',
  protect,
  admin,
  giftImageUpload.single('image'),
  [
    body('name').optional().trim().notEmpty(),
    body('category').optional().trim().notEmpty(),
    body('type').optional().isIn(['virtual', 'physical', 'both']),
    body('creditCost').optional().isInt({ min: 0 }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const gift = await GiftCatalog.findByPk(req.params.id);
      if (!gift) return res.status(404).json({ message: 'Gift not found' });
      if (req.body.name) gift.name = req.body.name.trim();
      if (req.body.description !== undefined) gift.description = (req.body.description || '').trim() || null;
      if (req.body.category) gift.category = req.body.category;
      if (req.body.type) gift.type = req.body.type;
      if (req.body.creditCost != null) gift.creditCost = parseInt(req.body.creditCost, 10);
      if (req.body.isActive !== undefined) gift.isActive = !!req.body.isActive;
      if (req.file) {
        const url = await saveGiftImage(req, req.file);
        if (url) gift.imageUrl = url;
      } else if (req.body.imageUrl !== undefined) {
        gift.imageUrl = (req.body.imageUrl || '').trim() || null;
      }
      await gift.save();
      res.json({ gift });
    } catch (error) {
      console.error('Error updating gift:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// Do NOT use destroy() – gift_catalogs is referenced by gifts table (sent gift history).
// Soft delete only: set isActive = false so it disappears from catalog but history stays valid.
router.delete('/gift-catalog/:id', protect, admin, async (req, res) => {
  try {
    const gift = await GiftCatalog.findByPk(req.params.id);
    if (!gift) return res.status(404).json({ message: 'Gift not found' });
    gift.set('isActive', false);
    await gift.save();
    res.json({ message: 'Gift removed from catalog' });
  } catch (error) {
    console.error('Error deleting gift:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Gift Orders (physical presents)
// ============================================

// @route   GET /api/admin/gift-orders
// @desc    List physical gift orders (presents) for delivery handling
// @access  Admin
router.get('/gift-orders', protect, admin, async (req, res) => {
  try {
    const { status } = req.query;
    const where = { giftType: 'physical' };
    const allowedStatuses = ['pending', 'processing', 'delivered', 'cancelled'];
    if (status && allowedStatuses.includes(status)) {
      where.deliveryStatus = status;
    }

    const orders = await Gift.findAll({
      where,
      include: [
        {
          model: User,
          as: 'senderData',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'age', 'gender', 'location'],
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
              attributes: ['firstName', 'lastName', 'age', 'gender', 'location'],
            },
          ],
        },
        {
          model: GiftCatalog,
          as: 'giftItemData',
          attributes: ['id', 'name', 'imageUrl', 'creditCost', 'category', 'type'],
        },
      ],
      order: [['createdAt', 'DESC']],
    });

    res.json({ orders });
  } catch (error) {
    console.error('Error fetching gift orders:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/gift-orders/:id/status
// @desc    Update delivery status / address for a physical gift order
// @access  Admin
router.put(
  '/gift-orders/:id/status',
  protect,
  admin,
  [
    body('deliveryStatus')
      .optional()
      .isIn(['pending', 'processing', 'delivered', 'cancelled']),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const gift = await Gift.findByPk(req.params.id, {
        include: [{ model: GiftCatalog, as: 'giftItemData', attributes: ['id', 'name'] }],
      });
      if (!gift) return res.status(404).json({ message: 'Order not found' });
      if (gift.giftType !== 'physical') {
        return res.status(400).json({ message: 'Only physical presents can be updated via this endpoint' });
      }

      const { deliveryStatus, deliveryAddress } = req.body;

      if (deliveryStatus) {
        gift.deliveryStatus = deliveryStatus;
        if (deliveryStatus === 'delivered') {
          gift.isDelivered = true;
          gift.deliveredAt = new Date();
        } else if (deliveryStatus === 'pending') {
          gift.isDelivered = false;
          gift.deliveredAt = null;
        }
      }

      if (deliveryAddress !== undefined) {
        // Allow either JSON object or JSON string
        if (typeof deliveryAddress === 'string') {
          try {
            gift.deliveryAddress = JSON.parse(deliveryAddress);
          } catch {
            gift.deliveryAddress = { raw: deliveryAddress };
          }
        } else {
          gift.deliveryAddress = deliveryAddress;
        }
      }

      await gift.save();

      // Notify receiver about status change
      if (deliveryStatus) {
        const title = 'Present delivery update';
        const giftName = gift.giftItemData?.name || 'your present';
        const prettyStatus = deliveryStatus.charAt(0).toUpperCase() + deliveryStatus.slice(1);
        await Notification.create({
          userId: gift.receiver,
          type: 'system',
          title,
          message: `${giftName} is now ${prettyStatus.toLowerCase()}.`,
          relatedId: gift.id,
          relatedType: 'gift',
        });
      }

      const updated = await Gift.findByPk(gift.id, {
        include: [
          { model: User, as: 'senderData', attributes: ['id', 'email'] },
          { model: User, as: 'receiverData', attributes: ['id', 'email'] },
          { model: GiftCatalog, as: 'giftItemData', attributes: ['id', 'name', 'imageUrl', 'creditCost', 'category', 'type'] },
        ],
      });

      res.json({ order: updated });
    } catch (error) {
      console.error('Error updating gift order status:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// ============================================
// Wishlist (categories & products)
// ============================================

router.post(
  '/wishlist-products',
  protect,
  admin,
  wishlistUpload.single('image'),
  [
    body('name').trim().notEmpty(),
    body('categoryId').trim().notEmpty().isUUID(),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const { name, description, categoryId, sortOrder } = req.body;
      const category = await WishlistCategory.findByPk(categoryId);
      if (!category) return res.status(400).json({ message: 'Category not found' });
      let imageUrl = (req.body.imageUrl && req.body.imageUrl.trim()) || null;
      if (req.file) {
        const url = await saveProductImage(req, req.file);
        if (url) imageUrl = url;
      }
      const product = await WishlistProduct.create({
        name: name.trim(),
        description: (description || '').trim() || null,
        categoryId,
        imageUrl,
        sortOrder: sortOrder != null ? parseInt(sortOrder, 10) : 0,
      });
      const withCategory = await WishlistProduct.findByPk(product.id, {
        include: [{ model: WishlistCategory, as: 'category', attributes: ['id', 'name', 'slug'] }],
      });
      res.status(201).json({ product: withCategory });
    } catch (error) {
      console.error('Error creating wishlist product:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// ============================================
// Present Categories (for physical presents)
// ============================================

// @route   GET /api/admin/present-categories
// @desc    Get all present categories
// @access  Admin
router.get('/present-categories', protect, admin, async (req, res) => {
  try {
    const categories = await PresentCategory.findAll({
      order: [['sortOrder', 'ASC'], ['name', 'ASC']],
    });
    res.json({ categories });
  } catch (error) {
    console.error('Error fetching present categories:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/admin/present-categories
// @desc    Create a new present category (optional image)
// @access  Admin
router.post(
  '/present-categories',
  protect,
  admin,
  wishlistUpload.single('image'),
  [
    body('name').trim().notEmpty(),
    body('slug').optional().trim(),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const { name, slug, sortOrder } = req.body;
      const finalSlug = (slug || name).toLowerCase().replace(/\s+/g, '-');

      const existing = await PresentCategory.findOne({ where: { slug: finalSlug } });
      if (existing) {
        return res.status(400).json({ message: 'Slug already in use' });
      }

      let imageUrl = (req.body.imageUrl && req.body.imageUrl.trim()) || null;
      if (req.file) {
        const url = await saveCategoryImage(req, req.file);
        if (url) imageUrl = url;
      }

      const category = await PresentCategory.create({
        name: name.trim(),
        slug: finalSlug,
        imageUrl,
        sortOrder: sortOrder != null ? parseInt(sortOrder, 10) : 0,
      });

      res.status(201).json({ category });
    } catch (error) {
      console.error('Error creating present category:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   PUT /api/admin/present-categories/:id
// @desc    Update a present category (optional image)
// @access  Admin
router.put(
  '/present-categories/:id',
  protect,
  admin,
  wishlistUpload.single('image'),
  [
    body('name').optional().trim().notEmpty(),
    body('slug').optional().trim().notEmpty(),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

      const category = await PresentCategory.findByPk(req.params.id);
      if (!category) return res.status(404).json({ message: 'Category not found' });

      const { name, slug, sortOrder, isActive } = req.body;
      if (name) category.name = name.trim();
      if (slug) category.slug = slug.trim().toLowerCase().replace(/\s+/g, '-');
      if (sortOrder != null) category.sortOrder = parseInt(sortOrder, 10) || 0;
      if (isActive !== undefined) category.isActive = !!isActive;

      if (req.file) {
        const url = await saveCategoryImage(req, req.file);
        if (url) category.imageUrl = url;
      } else if (req.body.imageUrl !== undefined) {
        category.imageUrl = (req.body.imageUrl || '').trim() || null;
      }

      await category.save();
      res.json({ category });
    } catch (error) {
      console.error('Error updating present category:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   DELETE /api/admin/present-categories/:id
// @desc    Delete a present category (only if not used by any present)
// @access  Admin
router.delete('/present-categories/:id', protect, admin, async (req, res) => {
  try {
    const category = await PresentCategory.findByPk(req.params.id);
    if (!category) return res.status(404).json({ message: 'Category not found' });

    // Prevent delete if any present uses this category name
    const inUseCount = await GiftCatalog.count({ where: { category: category.name } });
    if (inUseCount > 0) {
      return res.status(400).json({
        message: 'Cannot delete category while presents are using it.',
      });
    }

    await category.destroy();
    res.json({ message: 'Category deleted' });
  } catch (error) {
    console.error('Error deleting present category:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.put(
  '/wishlist-products/:id',
  protect,
  admin,
  wishlistUpload.single('image'),
  [
    body('name').optional().trim().notEmpty(),
    body('categoryId').optional().trim().isUUID(),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
      const product = await WishlistProduct.findByPk(req.params.id, {
        include: [{ model: WishlistCategory, as: 'category' }],
      });
      if (!product) return res.status(404).json({ message: 'Product not found' });
      if (req.body.name) product.name = req.body.name.trim();
      if (req.body.description !== undefined) product.description = (req.body.description || '').trim() || null;
      if (req.body.categoryId) {
        const cat = await WishlistCategory.findByPk(req.body.categoryId);
        if (!cat) return res.status(400).json({ message: 'Category not found' });
        product.categoryId = req.body.categoryId;
      }
      if (req.body.sortOrder != null) product.sortOrder = parseInt(req.body.sortOrder, 10);
      if (req.body.isActive != null) product.isActive = !!req.body.isActive;
      if (req.file) {
        const url = await saveProductImage(req, req.file);
        if (url) product.imageUrl = url;
      } else if (req.body.imageUrl !== undefined) {
        product.imageUrl = (req.body.imageUrl || '').trim() || null;
      }
      await product.save();
      const updated = await WishlistProduct.findByPk(product.id, {
        include: [{ model: WishlistCategory, as: 'category', attributes: ['id', 'name', 'slug'] }],
      });
      res.json({ product: updated });
    } catch (error) {
      console.error('Error updating wishlist product:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

router.delete('/wishlist-products/:id', protect, admin, async (req, res) => {
  try {
    const product = await WishlistProduct.findByPk(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });
    await product.destroy();
    res.json({ message: 'Product deleted' });
  } catch (error) {
    console.error('Error deleting wishlist product:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// ============================================
// Credit Settings (chat, voice, video) - managed via CRM
// ============================================

// @route   GET /api/admin/payments
// @desc    List subscription and refill payments for CRM (from CreditTransaction)
// @access  Admin
router.get('/payments', protect, admin, async (req, res) => {
  try {
    const { filter, limit = 500, userId } = req.query; // filter: all | subscription | refill; userId: optional filter by user
    let txWhere = filter === 'subscription'
      ? { type: 'subscription' }
      : filter === 'refill'
        ? { type: 'purchase', description: { [Op.iLike]: '%refill%' } }
        : {
            [Op.or]: [
              { type: 'subscription' },
              { type: 'purchase', description: { [Op.iLike]: '%refill%' } },
            ],
          };
    const whereClause = userId ? { [Op.and]: [txWhere, { userId }] } : txWhere;
    const transactions = await CreditTransaction.findAll({
      where: whereClause,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'email'],
          include: [{ model: Profile, as: 'profile', required: false, attributes: ['firstName', 'lastName'] }],
        },
      ],
      order: [['createdAt', 'DESC']],
      limit: Math.min(parseInt(limit, 10) || 500, 1000),
    });
    const payments = transactions.map((t) => {
      const u = t.user;
      const paymentType = t.type === 'subscription' ? 'subscription' : 'refill';
      return {
        id: t.id,
        userId: t.userId,
        type: paymentType,
        amount: t.amount,
        description: t.description,
        relatedTo: t.relatedTo,
        createdAt: t.createdAt,
        user: u ? {
          id: u.id,
          email: u.email,
          firstName: u.profile?.firstName,
          lastName: u.profile?.lastName,
        } : null,
      };
    });
    let subscription = null;
    if (userId) {
      const u = await User.findByPk(userId, {
        attributes: ['subscriptionPlan', 'subscriptionExpires', 'subscriptionCancelledAt', 'subscriptionEndsAt'],
      });
      if (u) {
        subscription = {
          plan: u.subscriptionPlan || 'free',
          expires: u.subscriptionExpires,
          cancelledAt: u.subscriptionCancelledAt,
          endsAt: u.subscriptionEndsAt,
        };
      }
    }
    res.json({ payments, subscription });
  } catch (error) {
    console.error('Error fetching payments:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/mobile-db-settings
// @desc    Read MOBILE_DB_* from shared .env (RN mobile DB)
// @access  Admin
router.get('/mobile-db-settings', protect, admin, async (req, res) => {
  try {
    const { getMobileDbSettings } = await import('../utils/mobileDbEnv.js');
    res.json({ settings: getMobileDbSettings() });
  } catch (error) {
    console.error('Error fetching mobile DB settings:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/mobile-db-settings
// @desc    Update MOBILE_DB_MODE (and optional MOBILE_DB_*) — restart mobile process after save
// @access  Admin
router.put(
  '/mobile-db-settings',
  protect,
  admin,
  [
    body('mode').optional().isString().trim().isIn(['common', 'separate', 'shared', 'website', 'mobile']),
    body('mobilePort').optional().isString().trim(),
    body('host').optional().isString().trim().isLength({ max: 255 }),
    body('port').optional().isString().trim(),
    body('name').optional().isString().trim().isLength({ max: 120 }),
    body('user').optional().isString().trim().isLength({ max: 120 }),
    body('password').optional().isString(),
    body('ssl').optional().isString().trim(),
    body('sslCa').optional().isString().trim().isLength({ max: 500 }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
      const { updateMobileDbSettings, normalizeMobileDbMode } = await import(
        '../utils/mobileDbEnv.js'
      );
      const settings = updateMobileDbSettings(req.body || {});
      const mode = normalizeMobileDbMode(settings.mode);
      res.json({
        settings,
        message:
          mode === 'common'
            ? 'Mobile app will use the common DB.'
            : 'Mobile app will use the mobile DB.',
      });
    } catch (error) {
      console.error('Error updating mobile DB settings:', error);
      res.status(500).json({ message: error.message || 'Server error' });
    }
  }
);

// @route   POST /api/admin/mobile-db-settings/test
// @desc    Test connection to MOBILE_DB_*
// @access  Admin
router.post('/mobile-db-settings/test', protect, admin, async (req, res) => {
  try {
    const { testMobileDbConnection } = await import('../utils/mobileDbEnv.js');
    const result = await testMobileDbConnection(req.body || {});
    res.json(result);
  } catch (error) {
    console.error('Mobile DB test failed:', error);
    res.status(400).json({
      ok: false,
      message: error.message || 'Connection failed',
    });
  }
});

// @route   GET /api/admin/site-settings
// @desc    Site-wide flags (maintenance, registrations, etc.)
// @access  Admin
router.get('/site-settings', protect, admin, async (req, res) => {
  try {
    const settings = await getSiteSettings();
    res.json({ settings });
  } catch (error) {
    console.error('Error fetching site settings:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/site-settings
// @access  Admin
router.put(
  '/site-settings',
  protect,
  admin,
  [
    body('siteName').optional().isString().trim().isLength({ max: 200 }),
    body('maintenanceMode').optional().isBoolean(),
    body('allowRegistrations').optional().isBoolean(),
    body('maxUploadSize').optional().isInt({ min: 1, max: 500 }),
    body('enableNotifications').optional().isBoolean(),
    body('maintenanceMessage').optional().isString().trim().isLength({ max: 2000 }),
    body('enableNewUserStreamerEmail').optional().isBoolean(),
    body('newUserStreamerEmailDelayMinutes').optional().isInt({ min: 1, max: 1440 }),
    body('enableAiCompanions').optional().isBoolean(),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
      const partial = {};
      if (req.body.siteName != null) partial.siteName = String(req.body.siteName).trim();
      if (req.body.maintenanceMode != null) partial.maintenanceMode = Boolean(req.body.maintenanceMode);
      if (req.body.allowRegistrations != null) {
        partial.allowRegistrations = Boolean(req.body.allowRegistrations);
      }
      if (req.body.maxUploadSize != null) {
        partial.maxUploadSize = parseInt(req.body.maxUploadSize, 10) || DEFAULT_SITE_SETTINGS.maxUploadSize;
      }
      if (req.body.enableNotifications != null) {
        partial.enableNotifications = Boolean(req.body.enableNotifications);
      }
      if (req.body.maintenanceMessage != null) {
        partial.maintenanceMessage = String(req.body.maintenanceMessage).trim().slice(0, 2000);
      }
      if (req.body.enableNewUserStreamerEmail != null) {
        partial.enableNewUserStreamerEmail = Boolean(req.body.enableNewUserStreamerEmail);
      }
      if (req.body.newUserStreamerEmailDelayMinutes != null) {
        partial.newUserStreamerEmailDelayMinutes =
          parseInt(req.body.newUserStreamerEmailDelayMinutes, 10) ||
          DEFAULT_SITE_SETTINGS.newUserStreamerEmailDelayMinutes;
      }
      if (req.body.enableAiCompanions != null) {
        partial.enableAiCompanions = Boolean(req.body.enableAiCompanions);
      }
      const settings = await updateSiteSettings(partial);
      res.json({ settings });
    } catch (error) {
      console.error('Error updating site settings:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   GET /api/admin/credit-settings
// @desc    Get current credit costs for chat messages and calls
// @access  Admin
router.get('/credit-settings', protect, admin, async (req, res) => {
  try {
    const settings = await getCreditSettings();
    res.json({ settings });
  } catch (error) {
    console.error('Error fetching credit settings:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/admin/credit-settings
// @desc    Update credit costs for chat messages and calls
// @access  Admin
router.put(
  '/credit-settings',
  protect,
  admin,
  [
    body('chatMessage').optional().isInt({ min: 0 }).withMessage('chatMessage must be a non-negative integer'),
    body('emailSendCredits').optional().isInt({ min: 0 }).withMessage('emailSendCredits must be a non-negative integer'),
    body('mingleCredits').optional().isInt({ min: 0 }).withMessage('mingleCredits must be a non-negative integer'),
    body('voiceCallPerMinute').optional().isInt({ min: 0 }).withMessage('voiceCallPerMinute must be a non-negative integer'),
    body('videoCallPerMinute').optional().isInt({ min: 0 }).withMessage('videoCallPerMinute must be a non-negative integer'),
    body('photoViewCredits').optional().isInt({ min: 0 }).withMessage('photoViewCredits must be a non-negative integer'),
    body('videoViewCredits').optional().isInt({ min: 0 }).withMessage('videoViewCredits must be a non-negative integer'),
    body('voiceMessageCredits').optional().isInt({ min: 0 }).withMessage('voiceMessageCredits must be a non-negative integer'),
    body('vipCreditsRequired').optional().isInt({ min: 1 }).withMessage('vipCreditsRequired must be a positive integer'),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const partial = {};
      if (req.body.chatMessage != null) {
        partial.chatMessage = parseInt(req.body.chatMessage, 10) || 0;
      }
      if (req.body.emailSendCredits != null) {
        partial.emailSendCredits = parseInt(req.body.emailSendCredits, 10) || 0;
      }
      if (req.body.mingleCredits != null) {
        partial.mingleCredits = parseInt(req.body.mingleCredits, 10) || 0;
      }
      if (req.body.voiceCallPerMinute != null) {
        partial.voiceCallPerMinute = parseInt(req.body.voiceCallPerMinute, 10) || 0;
      }
      if (req.body.videoCallPerMinute != null) {
        partial.videoCallPerMinute = parseInt(req.body.videoCallPerMinute, 10) || 0;
      }
      if (req.body.photoViewCredits != null) {
        partial.photoViewCredits = parseInt(req.body.photoViewCredits, 10) || 0;
      }
      if (req.body.videoViewCredits != null) {
        partial.videoViewCredits = parseInt(req.body.videoViewCredits, 10) || 0;
      }
      if (req.body.voiceMessageCredits != null) {
        partial.voiceMessageCredits = parseInt(req.body.voiceMessageCredits, 10) || 0;
      }
      if (req.body.vipCreditsRequired != null) {
        partial.vipCreditsRequired = Math.max(1, parseInt(req.body.vipCreditsRequired, 10) || 160);
      }
      if (req.body.allowFreeUserChatSend != null) {
        partial.allowFreeUserChatSend = Boolean(req.body.allowFreeUserChatSend);
      }
      if (req.body.lockReceivedChatForFreeUsers != null) {
        partial.lockReceivedChatForFreeUsers = Boolean(req.body.lockReceivedChatForFreeUsers);
      }
      // Subscription modal (Upgrade modal) – editable from CRM
      if (req.body.subscriptionModalTitle != null) partial.subscriptionModalTitle = String(req.body.subscriptionModalTitle);
      if (req.body.subscriptionStep1Title != null) partial.subscriptionStep1Title = String(req.body.subscriptionStep1Title);
      if (req.body.subscriptionStep2Title != null) partial.subscriptionStep2Title = String(req.body.subscriptionStep2Title);
      if (Array.isArray(req.body.subscriptionPacks)) partial.subscriptionPacks = req.body.subscriptionPacks;
      if (Array.isArray(req.body.subscriptionBonuses)) partial.subscriptionBonuses = req.body.subscriptionBonuses;
      if (req.body.subscriptionCostLinkText != null) partial.subscriptionCostLinkText = String(req.body.subscriptionCostLinkText);
      if (req.body.subscriptionDisclaimer != null) partial.subscriptionDisclaimer = String(req.body.subscriptionDisclaimer);
      // Refill credit packs (refill popup)
      if (Array.isArray(req.body.refillPacks)) partial.refillPacks = req.body.refillPacks;
      if (req.body.creditsOfferEnabled != null) partial.creditsOfferEnabled = Boolean(req.body.creditsOfferEnabled);
      if (req.body.creditsOfferButtonText != null) {
        const nextText = String(req.body.creditsOfferButtonText).trim();
        if (nextText) partial.creditsOfferButtonText = nextText;
      }
      if (req.body.creditsOfferShowTimer != null) partial.creditsOfferShowTimer = Boolean(req.body.creditsOfferShowTimer);
      if (req.body.creditsOfferEndsAt != null) {
        const nextEndsAt = String(req.body.creditsOfferEndsAt).trim();
        if (nextEndsAt) partial.creditsOfferEndsAt = nextEndsAt;
      }

      const settings = await updateCreditSettings(partial);
      const io = req.io || req.app?.get?.('io');
      if (io) io.emit('credit-settings-updated', { at: Date.now() });
      res.json({ settings });
    } catch (error) {
      console.error('Error updating credit settings:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   GET /api/admin/streamer-engagement/summary
// @desc    Payroll summary: hours per streamer (chat, video, voice)
// @access  Admin
router.get('/streamer-engagement/summary', protect, admin, async (req, res) => {
  try {
    const { from, to, streamerId } = req.query;
    const where = { status: 'completed' };

    if (streamerId) {
      where.streamerId = streamerId;
    }

    if (from || to) {
      where.startedAt = {};
      if (from) where.startedAt[Op.gte] = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        where.startedAt[Op.lte] = end;
      }
    }

    const sessions = await EngagementSession.findAll({
      where,
      attributes: [
        'streamerId',
        'sessionType',
        'durationSeconds',
      ],
    });

    const byStreamer = new Map();

    for (const s of sessions) {
      const id = s.streamerId;
      if (!byStreamer.has(id)) {
        byStreamer.set(id, {
          streamerId: id,
          chatSeconds: 0,
          videoSeconds: 0,
          voiceSeconds: 0,
          chatSessionCount: 0,
          videoSessionCount: 0,
          voiceSessionCount: 0,
          sessionCount: 0,
        });
      }
      const row = byStreamer.get(id);
      const dur = s.durationSeconds || 0;
      row.sessionCount += 1;
      if (s.sessionType === 'chat') {
        row.chatSeconds += dur;
        row.chatSessionCount += 1;
      } else if (s.sessionType === 'video') {
        row.videoSeconds += dur;
        row.videoSessionCount += 1;
      } else if (s.sessionType === 'voice') {
        row.voiceSeconds += dur;
        row.voiceSessionCount += 1;
      }
    }

    const streamerIds = [...byStreamer.keys()];
    const streamers =
      streamerIds.length > 0
        ? await User.findAll({
            where: { id: streamerIds },
            attributes: ['id', 'email', 'userType'],
            include: [
              {
                model: Profile,
                as: 'profile',
                attributes: ['firstName', 'lastName'],
                required: false,
              },
            ],
          })
        : [];

    const streamerMap = Object.fromEntries(streamers.map((u) => [u.id, u]));

    const summary = [...byStreamer.values()]
      .map((row) => {
        const u = streamerMap[row.streamerId];
        const totalSeconds =
          row.chatSeconds + row.videoSeconds + row.voiceSeconds;
        return {
          ...row,
          email: u?.email || null,
          firstName: u?.profile?.firstName || null,
          lastName: u?.profile?.lastName || null,
          userType: u?.userType || null,
          totalSeconds,
          totalHours: secondsToHours(totalSeconds),
          chatHours: secondsToHours(row.chatSeconds),
          videoHours: secondsToHours(row.videoSeconds),
          voiceHours: secondsToHours(row.voiceSeconds),
          chatFormatted: formatDuration(row.chatSeconds),
          videoFormatted: formatDuration(row.videoSeconds),
          voiceFormatted: formatDuration(row.voiceSeconds),
          totalFormatted: formatDuration(totalSeconds),
        };
      })
      .sort((a, b) => b.totalSeconds - a.totalSeconds);

    res.json({ summary, from: from || null, to: to || null });
  } catch (error) {
    console.error('streamer-engagement summary error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/streamer-engagement/sessions
// @desc    Session log for one streamer (payroll detail)
// @access  Admin
router.get('/streamer-engagement/sessions', protect, admin, async (req, res) => {
  try {
    const {
      streamerId,
      from,
      to,
      type,
      page = 1,
      limit = 50,
    } = req.query;

    if (!streamerId) {
      return res.status(400).json({ message: 'streamerId is required' });
    }

    const where = { streamerId, status: 'completed' };

    if (type && ['chat', 'video', 'voice'].includes(type)) {
      where.sessionType = type;
    }

    if (from || to) {
      where.startedAt = {};
      if (from) where.startedAt[Op.gte] = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        where.startedAt[Op.lte] = end;
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const { count, rows } = await EngagementSession.findAndCountAll({
      where,
      order: [['started_at', 'DESC']],
      limit: limitNum,
      offset,
      include: [
        {
          model: User,
          as: 'member',
          attributes: ['id', 'email'],
          include: [
            {
              model: Profile,
              as: 'profile',
              attributes: ['firstName', 'lastName', 'age'],
              required: false,
            },
          ],
        },
      ],
    });

    const sessions = rows.map((s) => ({
      id: s.id,
      sessionType: s.sessionType,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      durationSeconds: s.durationSeconds,
      durationFormatted: formatDuration(s.durationSeconds),
      member: {
        id: s.member?.id,
        email: s.member?.email,
        firstName: s.member?.profile?.firstName,
        lastName: s.member?.profile?.lastName,
        age: s.member?.profile?.age,
      },
      chatId: s.chatId,
      callRequestId: s.callRequestId,
    }));

    res.json({
      sessions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: count,
        pages: Math.ceil(count / limitNum),
      },
    });
  } catch (error) {
    console.error('streamer-engagement sessions error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/admin/streamer-engagement/streamers
// @desc    List streamers for filter dropdown
// @access  Admin
router.get('/streamer-engagement/streamers', protect, admin, async (req, res) => {
  try {
    const streamers = await User.findAll({
      where: {
        userType: { [Op.in]: ['streamer', 'talent'] },
        isActive: true,
        isAiCompanion: { [Op.or]: [false, null] },
      },
      attributes: ['id', 'email', 'userType'],
      include: [
        {
          model: Profile,
          as: 'profile',
          attributes: ['firstName', 'lastName'],
          required: false,
        },
      ],
      order: [[{ model: Profile, as: 'profile' }, 'firstName', 'ASC']],
    });

    res.json({
      streamers: streamers.map((u) => ({
        id: u.id,
        email: u.email,
        userType: u.userType,
        firstName: u.profile?.firstName,
        lastName: u.profile?.lastName,
      })),
    });
  } catch (error) {
    console.error('streamer-engagement streamers error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

export default router;
