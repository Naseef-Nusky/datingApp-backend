import express from 'express';
import { body, validationResult } from 'express-validator';
import { User, Profile, Chat, Message } from '../models/index.js';
import CallRequest from '../models/CallRequest.js';
import { Op } from 'sequelize';
import generateToken from '../utils/generateToken.js';
import { protect } from '../middleware/auth.js';
import { detectLocation, getClientIP } from '../utils/locationDetector.js';
import {
  sendEmail,
  sendLoginLinkEmail,
  sendPasswordResetEmail,
  sendUserOnlineNotificationEmail,
} from '../utils/emailService.js';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { ensureVerificationStateForUser } from '../utils/userCompliance.js';
import * as jose from 'jose';
import jwt from 'jsonwebtoken';
import { touchMobileAppUser } from '../utils/mobileAppUser.js';
import { getSiteSettings } from '../utils/siteSettings.js';
import { recordCrmNewUserEvent } from '../utils/crmEvents.js';
import { scheduleNewUserStreamerEmail } from '../utils/newUserStreamerEmail.js';
import { getFrontendUrl, getEmailFrontendUrl } from '../utils/frontendUrl.js';

function kickDayCampaignOnline(user) {
  if (!user?.id || user.userType !== 'regular' || user.isAiCompanion) return;
  if (user.registrationComplete === false) return;
  import('../utils/aiCompanionDayCampaign.js')
    .then(({ handleMemberCameOnline }) => handleMemberCameOnline(user.id))
    .catch((err) => console.error('[AI day campaign] login online hook:', err.message));
}
import {
  buildLoginCallbackUrl,
  buildNativeLoginDeepLink,
  getMobileAppWebBase,
} from '../utils/universalLinks.js';
import {
  findCrmStaffByEmail,
  findAppDatingUserByEmail,
  findDatingUserByEmailAndPassword,
  findRegularMemberByEmail,
  findStreamerByEmail,
  isCrmSystemUser,
  normalizeEmail,
} from '../utils/userEmailScope.js';

const router = express.Router();

const STAFF_USER_TYPES = ['admin', 'superadmin', 'moderator', 'viewer'];

const frontendLoginForbiddenMessage =
  'This account is for CRM staff only. Please sign in at the CRM admin panel.';

async function assertAllowRegistrations(res) {
  const site = await getSiteSettings();
  if (site.allowRegistrations !== false) return true;
  res.status(403).json({
    message: 'New registrations are temporarily disabled.',
    code: 'REGISTRATION_CLOSED',
  });
  return false;
}

// @route   GET /api/auth/site-status
// @desc    Public status for maintenance screen (staff JWT bypasses appInMaintenance)
// @access  Public
router.get('/site-status', async (req, res) => {
  try {
    const site = await getSiteSettings();
    const maintenance = site.maintenanceMode === true;
    let appInMaintenance = maintenance;

    if (maintenance) {
      const auth = req.headers.authorization;
      if (auth && auth.startsWith('Bearer ')) {
        try {
          const token = auth.split(' ')[1];
          const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key');
          const staffUser = await User.findByPk(decoded.id, {
            attributes: ['userType', 'isActive'],
          });
          if (
            staffUser?.isActive &&
            STAFF_USER_TYPES.includes(staffUser.userType)
          ) {
            appInMaintenance = false;
          }
        } catch {
          /* invalid or expired token */
        }
      }
    }

    res.json({
      maintenanceMode: maintenance,
      appInMaintenance,
      siteName: site.siteName || 'Vantage Dating',
      maintenanceMessage: site.maintenanceMessage || '',
      allowRegistrations: site.allowRegistrations !== false,
    });
  } catch (error) {
    console.error('site-status error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

const getPrimaryPhotoUrl = (profile) => {
  const first = Array.isArray(profile?.photos) ? profile.photos[0] : null;
  if (!first) return null;
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first?.url) return first.url;
  return null;
};

const getContactUserIdsForOnlineAlert = async (userId) => {
  const ids = new Set();

  const chats = await Chat.findAll({
    where: { [Op.or]: [{ user1Id: userId }, { user2Id: userId }] },
    attributes: ['user1Id', 'user2Id'],
  });
  chats.forEach((c) => {
    if (c.user1Id && c.user1Id !== userId) ids.add(c.user1Id);
    if (c.user2Id && c.user2Id !== userId) ids.add(c.user2Id);
  });

  const messagePeers = await Message.findAll({
    where: { [Op.or]: [{ sender: userId }, { receiver: userId }] },
    attributes: ['sender', 'receiver'],
  });
  messagePeers.forEach((m) => {
    if (m.sender && m.sender !== userId) ids.add(m.sender);
    if (m.receiver && m.receiver !== userId) ids.add(m.receiver);
  });

  // Include users who have had a call (or missed call) with this user
  const callRequests = await CallRequest.findAll({
    where: { [Op.or]: [{ callerId: userId }, { receiverId: userId }] },
    attributes: ['callerId', 'receiverId'],
  });
  callRequests.forEach((c) => {
    if (c.callerId && c.callerId !== userId) ids.add(c.callerId);
    if (c.receiverId && c.receiverId !== userId) ids.add(c.receiverId);
  });

  return Array.from(ids);
};

const notifyContactsWhenUserComesOnline = async (onlineUser, onlineProfile) => {
  try {
    const contactIds = await getContactUserIdsForOnlineAlert(onlineUser.id);
    if (!contactIds.length) return;

    // Cap batch size to avoid bursts on large accounts.
    const recipientIds = contactIds.slice(0, 50);
    const recipients = await User.findAll({
      where: {
        id: { [Op.in]: recipientIds },
        isActive: true,
        userType: { [Op.notIn]: ['superadmin', 'admin', 'moderator', 'viewer'] },
      },
      include: [{ model: Profile, as: 'profile', attributes: ['firstName'], required: false }],
      attributes: ['id', 'email'],
    });

    const frontendUrl = getFrontendUrl();
    const onlineName =
      onlineProfile?.firstName ||
      onlineUser?.email?.split('@')[0] ||
      'Someone';
    const photoUrl = getPrimaryPhotoUrl(onlineProfile);
    const chatUrl = `${frontendUrl}/profile/${onlineUser.id}`;

    await Promise.allSettled(
      recipients
        .filter((r) => r.email && r.id !== onlineUser.id)
        .map((recipient) =>
          sendUserOnlineNotificationEmail(
            recipient.email,
            recipient.profile?.firstName || recipient.email.split('@')[0] || 'there',
            { id: onlineUser.id, firstName: onlineName, photoUrl },
            chatUrl
          )
        )
    );
  } catch (err) {
    console.error('Online alert email error:', err);
  }
};

// @route   POST /api/auth/register
// @desc    Register a new user (always regular). Streamers and admins are created only via admin CRM.
// @access  Public
router.post(
  '/register',
  [
    body('email').isEmail().normalizeEmail(),
    body('password').isLength({ min: 6 }),
    body('age').isInt({ min: 18 }),
    body('firstName').trim().notEmpty(),
    body('gender').isIn(['male', 'female']),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      if (!(await assertAllowRegistrations(res))) return;

      const { email, password, firstName, lastName, age, gender, lifestyle, bio, interests, preferences } =
        req.body;

      // Normalize email to lowercase for case-insensitive check
      const normalizedEmail = email.toLowerCase().trim();

      const memberExists = await findRegularMemberByEmail(User, normalizedEmail);

      // Age restriction
      if (age < 18) {
        return res.status(400).json({ message: 'Must be 18 or older to register' });
      }

      const clientIP = getClientIP(req);
      const location = await detectLocation(clientIP);
      const lifestyleData =
        lifestyle && typeof lifestyle === 'object' && !Array.isArray(lifestyle) ? lifestyle : {};
      const prefs = preferences && typeof preferences === 'object' ? preferences : {};
      const profileFields = {
        firstName,
        lastName: lastName || '',
        age,
        gender,
        bio: bio || null,
        interests: Array.isArray(interests) ? interests : [],
        preferences: {
          lookingFor: prefs.lookingFor || null,
          description: prefs.description || '',
        },
        location,
        lifestyle: lifestyleData,
      };

      // Resume signup started via magic link — account exists but profile not finished
      if (memberExists && memberExists.registrationComplete === false) {
        memberExists.password = password;
        await memberExists.save();

        let profile = await Profile.findOne({ where: { userId: memberExists.id } });
        if (profile) {
          await profile.update({
            ...profileFields,
            chatRegisteredAt: profile.chatRegisteredAt || new Date(),
          });
        } else {
          profile = await Profile.create({
            userId: memberExists.id,
            ...profileFields,
            chatRegisteredAt: new Date(),
          });
        }

        const token = generateToken(memberExists.id, memberExists.userType);
        return res.status(201).json({
          token,
          resumed: true,
          registrationComplete: false,
          user: {
            id: memberExists.id,
            email: memberExists.email,
            userType: memberExists.userType,
          },
          profile: {
            firstName: profile.firstName,
            age: profile.age,
            location: profile.location,
          },
        });
      }

      if (memberExists) {
        return res.status(400).json({
          message: 'Email address already registered for a member account',
          field: 'email',
        });
      }

      // Frontend registration = real users only. Finish wizard + PUT registration-complete marks done.
      const user = await User.create({
        email: normalizedEmail,
        password,
        userType: 'regular',
        isAdminCreated: false,
        registrationComplete: false,
      });

      const profile = await Profile.create({
        userId: user.id,
        ...profileFields,
        chatRegisteredAt: new Date(),
      });

      const token = generateToken(user.id, user.userType);

      res.status(201).json({
        token,
        registrationComplete: false,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
        },
        profile: {
          firstName: profile.firstName,
          age: profile.age,
          location: profile.location,
        },
      });
    } catch (error) {
      console.error('Registration error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/auth/check-email
// @desc    Check if email already exists
// @access  Public
router.post(
  '/check-email',
  [body('email').isEmail().normalizeEmail()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ 
          exists: false,
          message: 'Invalid email format',
          errors: errors.array() 
        });
      }

      const { email } = req.body;
      
      // Normalize email to lowercase for case-insensitive check
      const normalizedEmail = email.toLowerCase().trim();

      const memberExists = await findRegularMemberByEmail(User, normalizedEmail);
      if (memberExists) {
        return res.status(200).json({
          exists: true,
          registrationComplete: memberExists.registrationComplete !== false,
          message:
            memberExists.registrationComplete === false
              ? 'Account started — you can finish registration or use the login link from your email'
              : 'Email address already registered for a member account',
        });
      }

      return res.status(200).json({
        exists: false,
        message: 'Email is available'
      });
    } catch (error) {
      console.error('Check email error:', error);
      res.status(500).json({ 
        exists: false,
        message: 'Server error', 
        error: error.message 
      });
    }
  }
);

// @route   POST /api/auth/admin-login
// @desc    Login for CRM admin panel (username + password; username is email or login id)
// @access  Public
router.post(
  '/admin-login',
  [body('username').trim().notEmpty(), body('password').exists()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { username, password } = req.body;
      const loginId = String(username).toLowerCase().trim();

      const user = await findCrmStaffByEmail(User, loginId);
      if (!user) {
        return res.status(401).json({ message: 'Invalid username or password' });
      }
      await ensureVerificationStateForUser(user);

      const isMatch = await user.matchPassword(password);
      if (!isMatch) {
        return res.status(401).json({ message: 'Invalid username or password' });
      }

      user.lastLogin = new Date();
      await user.save();

      const token = generateToken(user.id, user.userType);
      return res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
        },
      });
    } catch (error) {
      console.error('Admin login error:', error);
      return res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/auth/user-login
// @desc    Login for dating app (regular users only). Streamers/admins use their own login.
// @access  Public
router.post(
  '/user-login',
  [body('email').isEmail().normalizeEmail(), body('password').exists()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
      const normalizedEmail = normalizeEmail(req.body.email);
      const user = await findRegularMemberByEmail(User, normalizedEmail);
      if (!user) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      await ensureVerificationStateForUser(user);
      const isMatch = await user.matchPassword(req.body.password);
      if (!isMatch) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      user.lastLogin = new Date();
      await user.save();
      const profile = await Profile.findOne({ where: { userId: user.id } });
      if (profile) {
        const wasOnline = !!profile.isOnline;
        profile.isOnline = true;
        profile.lastSeen = new Date();
        await profile.save();
        if (!wasOnline) {
          notifyContactsWhenUserComesOnline(user, profile);
        }
      }
      kickDayCampaignOnline(user);
      const token = generateToken(user.id, user.userType);
      if (req.clientPlatform === 'mobile') {
        touchMobileAppUser(user.id).catch(() => {});
      }
      res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
          isVerified: user.isVerified,
          verificationStatus: user.verificationStatus,
          verificationExpiresAt: user.verificationExpiresAt,
        },
      });
    } catch (error) {
      console.error('User login error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/auth/streamer-login
// @desc    Login for streamers/talent only
// @access  Public
router.post(
  '/streamer-login',
  [body('email').isEmail().normalizeEmail(), body('password').exists()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const normalizedEmail = normalizeEmail(req.body.email);
      const user = await findStreamerByEmail(User, normalizedEmail);
      if (!user) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      await ensureVerificationStateForUser(user);

      const isMatch = await user.matchPassword(req.body.password);
      if (!isMatch) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }

      user.lastLogin = new Date();
      await user.save();

      const profile = await Profile.findOne({ where: { userId: user.id } });
      if (profile) {
        const wasOnline = !!profile.isOnline;
        profile.isOnline = true;
        profile.lastSeen = new Date();
        await profile.save();
        if (!wasOnline) {
          notifyContactsWhenUserComesOnline(user, profile);
        }
      }
      kickDayCampaignOnline(user);

      const token = generateToken(user.id, user.userType);
      return res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
          isVerified: user.isVerified,
          verificationStatus: user.verificationStatus,
          verificationExpiresAt: user.verificationExpiresAt,
        },
      });
    } catch (error) {
      console.error('Streamer login error:', error);
      return res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/auth/login
// @desc    Login (any dating-app role). Same email may exist as member + streamer — password picks the account.
// @access  Public
router.post(
  '/login',
  [body('email').isEmail().normalizeEmail(), body('password').exists()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { email, password } = req.body;

      const normalizedEmail = normalizeEmail(email);

      const user = await findDatingUserByEmailAndPassword(User, normalizedEmail, password);
      if (!user) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      if (isCrmSystemUser(user.userType)) {
        return res.status(403).json({ message: frontendLoginForbiddenMessage });
      }
      await ensureVerificationStateForUser(user);

      // Update last login
      user.lastLogin = new Date();
      await user.save();

      // Update profile online status
      const profile = await Profile.findOne({ where: { userId: user.id } });
      if (profile) {
        const wasOnline = !!profile.isOnline;
        profile.isOnline = true;
        profile.lastSeen = new Date();
        await profile.save();
        if (!wasOnline) {
          notifyContactsWhenUserComesOnline(user, profile);
        }
      }
      kickDayCampaignOnline(user);

      const token = generateToken(user.id, user.userType);

      res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
          isVerified: user.isVerified,
          verificationStatus: user.verificationStatus,
          verificationExpiresAt: user.verificationExpiresAt,
        },
      });
    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
);

// @route   POST /api/auth/password-reset
// @desc    Request password reset
// @access  Public
router.post('/password-reset', [body('email').isEmail().normalizeEmail()], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }

    const normalizedEmail = normalizeEmail(req.body.email);
    const user = await findRegularMemberByEmail(User, normalizedEmail);

    // Always return the same success message to avoid email enumeration.
    const okMessage =
      'If an account exists for that email, we sent password reset instructions. Check your inbox and spam folder.';

    if (!user) {
      return res.json({ message: okMessage });
    }

    if (!user.password) {
      return res.status(400).json({
        message:
          'This account uses email sign-in / social login and has no password. Use Continue with email or Google / Apple instead.',
      });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await user.save();

    const resetUrl = `${getEmailFrontendUrl(req)}/reset-password/${resetToken}`;
    const profile = await Profile.findOne({
      where: { userId: user.id },
      attributes: ['firstName'],
    });
    const firstName = profile?.firstName || user.email?.split('@')[0] || 'there';

    const emailResult = await sendPasswordResetEmail(user.email, firstName, resetUrl, user.id);
    if (!emailResult?.success) {
      console.error('Password reset email failed:', emailResult?.error || emailResult);
      return res.status(503).json({
        message: 'Could not send reset email right now. Please try again in a few minutes.',
      });
    }

    res.json({ message: okMessage });
  } catch (error) {
    console.error('Password reset error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/auth/password-reset/:token
// @desc    Reset password with token
// @access  Public
router.post('/password-reset/:token', [body('password').isLength({ min: 6 })], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: 'Password must be at least 6 characters' });
    }

    const hashedToken = crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex');
    const user = await User.findOne({
      where: {
        passwordResetToken: hashedToken,
        passwordResetExpires: { [Op.gt]: new Date() },
      },
    });

    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired reset link. Please request a new one.' });
    }

    user.password = req.body.password;
    user.passwordResetToken = null;
    user.passwordResetExpires = null;
    await user.save();

    res.json({ message: 'Password reset successful' });
  } catch (error) {
    console.error('Password reset error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/auth/location
// @desc    Detect city/country from request IP (for registration etc.)
// @access  Public
router.get('/location', async (req, res) => {
  try {
    const clientIP = getClientIP(req);
    const location = await detectLocation(clientIP);
    res.json({
      city: location.city || '',
      country: location.country || '',
      region: location.region || location.state || '',
      state: location.state || location.region || '',
    });
  } catch (error) {
    console.error('Location detection error:', error);
    res.status(500).json({ city: '', country: '' });
  }
});

// @route   GET /api/auth/me
// @desc    Get current user
// @access  Private
router.get('/me', protect, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    await ensureVerificationStateForUser(user);
    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    res.json({
      user: {
        id: user.id,
        email: user.email,
        userType: user.userType,
        credits: user.credits,
        subscriptionPlan: user.subscriptionPlan,
        subscriptionExpires: user.subscriptionExpires,
        subscriptionEndsAt: user.subscriptionEndsAt,
        isVerified: user.isVerified,
        verificationStatus: user.verificationStatus,
        verifiedAt: user.verifiedAt,
        verificationExpiresAt: user.verificationExpiresAt,
      },
      profile,
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   PUT /api/auth/me/registration-complete
// @desc    Mark registration/onboarding as complete (after completing "about you" wizard)
// @access  Private
router.put('/me/registration-complete', protect, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const wasIncomplete = user.registrationComplete === false;
    await user.update({ registrationComplete: true });

    // Magic-link signups finish onboarding here (not via POST /register).
    if (wasIncomplete && user.userType === 'regular') {
      const profile = await Profile.findOne({ where: { userId: user.id } });
      await recordCrmNewUserEvent(user, { source: 'registration', profile });
      scheduleNewUserStreamerEmail(user, profile).catch((err) =>
        console.error('scheduleNewUserStreamerEmail:', err.message)
      );
      // Staggered AI companion welcome messages (different companions at different times)
      import('../utils/aiCompanionService.js')
        .then(({ scheduleWelcomeFromMatchingCompanions }) =>
          scheduleWelcomeFromMatchingCompanions(
            user.id,
            req.io || req.app?.get?.('io') || null
          )
        )
        .catch((err) => console.error('AI companion welcome schedule:', err.message));
    }

    res.json({ registrationComplete: true });
  } catch (error) {
    console.error('Registration complete error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/auth/resend-verification
// @desc    Resend verification email
// @access  Public
router.post('/resend-verification', [body('email').isEmail().normalizeEmail()], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }

    const user = await findRegularMemberByEmail(User, req.body.email);
    if (!user) {
      return res.json({ message: 'If an account exists for that email, we sent a verification link.' });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    user.verificationToken = crypto.createHash('sha256').update(rawToken).digest('hex');
    await user.save();

    const verificationUrl = `${getEmailFrontendUrl(req)}/verify-email/${rawToken}`;
    const emailResult = await sendEmail(
      user.email,
      'Verify your Vantage Dating account',
      `
        <h2>Welcome to Vantage Dating</h2>
        <p>Please verify your email address by clicking the link below:</p>
        <p><a href="${verificationUrl}">${verificationUrl}</a></p>
        <p>This link will expire in 24 hours.</p>
      `,
      `Verify your Vantage Dating account: ${verificationUrl}`,
      [],
      { trackingData: { notificationType: 'password_reset', userId: user.id } }
    );

    if (!emailResult?.success) {
      console.error('Verification email failed:', emailResult?.error || emailResult);
      return res.status(503).json({
        message: 'Could not send verification email right now. Please try again in a few minutes.',
      });
    }

    res.json({ message: 'Verification email sent' });
  } catch (error) {
    console.error('Resend verification error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/auth/open-login-link?token=
// @desc    Email-friendly bridge: redirects custom-scheme deep link into the native app
// @access  Public
router.get('/open-login-link', (req, res) => {
  try {
    const token = String(req.query.token || '').trim();
    if (!token) {
      return res.status(400).type('html').send('<p>Missing login token.</p>');
    }
    const deep = buildNativeLoginDeepLink(token);
    const safeDeep = deep.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    // Prefer a clear tap target — many mail clients block automatic custom-scheme redirects.
    return res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Open Vantage Dating</title>
</head>
<body style="font-family: system-ui, sans-serif; padding: 32px 24px; text-align: center; background:#f8fafc; color:#0f172a;">
  <h1 style="font-size:22px;margin:0 0 8px;">Open Vantage Dating</h1>
  <p style="color:#64748b;margin:0 0 24px;">Tap the button to continue signing in.</p>
  <p>
    <a href="${safeDeep}"
       style="display:inline-block;background:#131926;color:#fff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:12px;">
      Open app
    </a>
  </p>
  <script>
    // Best-effort handoff; button above is the reliable path.
    try { window.location.replace(${JSON.stringify(deep)}); } catch (e) {}
  </script>
</body>
</html>`);
  } catch (e) {
    console.error('open-login-link error:', e);
    return res.status(500).type('html').send(`<p>${e.message || 'Could not open login link.'}</p>`);
  }
});

// @route   POST /api/auth/send-login-link
// @desc    Send magic login link to email (email-based signup/login, no password)
// @access  Public
router.post(
  '/send-login-link',
  [
    // Trim first — iOS keyboards often leave trailing spaces / NBSP and isEmail() then 400s.
    body('email')
      .customSanitizer((v) =>
        String(v ?? '')
          .replace(/[\u200B-\u200D\uFEFF]/g, '')
          .trim()
      )
      .isEmail()
      .withMessage('Please enter a valid email address')
      .normalizeEmail(),
    body('linkDelivery')
      .optional({ values: 'falsy' })
      .customSanitizer((v) => {
        const s = String(v ?? '')
          .trim()
          .toLowerCase();
        if (s === 'ios-native' || s === 'ios' || s === 'native' || s === 'mobile') return 'ios-native';
        if (s === 'web' || s === 'browser') return 'web';
        return undefined;
      }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        const first = errors.array()[0];
        return res.status(400).json({
          message: first?.msg || 'Please enter a valid email address',
          errors: errors.array(),
        });
      }

      const normalizedEmail = String(req.body.email || '')
        .toLowerCase()
        .trim();
      const linkDelivery = req.body.linkDelivery === 'ios-native' ? 'ios-native' : 'web';
      const frontendUrl =
        linkDelivery === 'ios-native' ? getFrontendUrl(req) : getEmailFrontendUrl(req);

      let isNewUser = false;
      let user = await findRegularMemberByEmail(User, normalizedEmail);
      if (user) {
        const profile = await Profile.findOne({
          where: { userId: user.id },
          attributes: ['firstName'],
        });
        user.profile = profile;
      }

      if (!user) {
        if (!(await assertAllowRegistrations(res))) return;

        isNewUser = true;
        const randomPassword = crypto.randomBytes(12).toString('hex');
        const hashed = await bcrypt.hash(randomPassword, 10);
        user = await User.create({
          email: normalizedEmail,
          password: hashed,
          userType: 'regular',
          registrationComplete: false,
        });
        const firstName = normalizedEmail.split('@')[0] || 'User';
        user.profile = { firstName: firstName.charAt(0).toUpperCase() + firstName.slice(1).toLowerCase() };
      }

      const rawToken = crypto.randomBytes(32).toString('hex');
      const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
      await User.update(
        { loginLinkToken: hashedToken, loginLinkExpires: null },
        { where: { id: user.id } }
      );

      let loginUrl;
      try {
        loginUrl = buildLoginCallbackUrl(rawToken, {
          linkDelivery,
          webFallbackBase: frontendUrl,
        });
      } catch (schemeErr) {
        return res.status(500).json({ message: schemeErr.message || 'Invalid login link configuration' });
      }
      if (!loginUrl) {
        return res.status(500).json({ message: 'Could not build login link URL' });
      }
      const firstName = user.profile?.firstName || user.email.split('@')[0] || 'User';

      const emailResult = await sendLoginLinkEmail(normalizedEmail, firstName, loginUrl, user.id, {
        isNewUser,
      });

      if (!emailResult.success) {
        // In development, allow testing without SMTP: log the link and still return success
        const isDev = process.env.NODE_ENV !== 'production';
        if (isDev && emailResult.error === 'SMTP not configured') {
          console.log('\n📧 [DEV] SMTP not configured — use this login link:');
          console.log(loginUrl);
          console.log('');
          return res.status(200).json({
            message: 'Login link sent',
            email: normalizedEmail,
            loginUrl,
            _devLoginLink: loginUrl,
          });
        }
        console.error('Login link email failed:', emailResult.error);
        return res.status(500).json({ message: 'Failed to send login email. Please try again.' });
      }

      // Always return loginUrl for native clients so RN can open the link in-app
      // (custom schemes in email apps are often not tappable).
      const payload = {
        message: 'Login link sent',
        email: normalizedEmail,
      };
      if (linkDelivery === 'ios-native') {
        payload.loginUrl = loginUrl;
      }
      res.status(200).json(payload);
    } catch (error) {
      console.error('Send login link error:', error);
      res.status(500).json({ message: 'Server error' });
    }
  }
);

// @route   POST /api/auth/verify-login-link
// @desc    Exchange one-time token for JWT (called by frontend after user clicks link in email)
// @access  Public
router.post(
  '/verify-login-link',
  [body('token').trim().notEmpty()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: 'Invalid token' });
      }

      const hashedToken = crypto.createHash('sha256').update(req.body.token.trim()).digest('hex');

      const user = await User.findOne({
        where: { loginLinkToken: hashedToken },
      });

      if (!user) {
        if (process.env.NODE_ENV !== 'production') {
          console.warn('Login link verify failed: no user found for token (link may be already used or invalid).');
        }
        return res.status(400).json({ message: 'Invalid login link. Request a new one.' });
      }
      await ensureVerificationStateForUser(user);

      if (user.userType !== 'regular') {
        return res.status(403).json({
          message: isCrmSystemUser(user.userType)
            ? frontendLoginForbiddenMessage
            : 'Use the correct login for your account type.',
        });
      }

      // Do not clear loginLinkToken: same link can be used multiple times. It is invalidated only when a new link is requested (send-login-link or Google).
      user.lastLogin = new Date();
      await user.save();

      const profile = await Profile.findOne({ where: { userId: user.id } });
      if (profile) {
        const wasOnline = !!profile.isOnline;
        profile.isOnline = true;
        profile.lastSeen = new Date();
        await profile.save();
        if (!wasOnline) {
          notifyContactsWhenUserComesOnline(user, profile);
        }
      }
      kickDayCampaignOnline(user);

      const token = generateToken(user.id, user.userType);
      // Force profile completion flow when user is flagged incomplete,
      // profile record is missing, or profile data is still onboarding-level.
      const hasPhoto = Array.isArray(profile?.photos) && profile.photos.length > 0;
      const hasLookingFor = Boolean(profile?.preferences?.lookingFor);
      const hasBasicProfile =
        Boolean(profile?.firstName) &&
        Boolean(profile?.gender) &&
        Number(profile?.age || 0) >= 18;
      const profileLooksIncomplete = !profile || !hasBasicProfile || !hasLookingFor || !hasPhoto;
      const needsProfileCompletion = user.registrationComplete === false || profileLooksIncomplete;

      res.json({
        token,
        registrationComplete: !needsProfileCompletion,
        needsProfileCompletion,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
          isVerified: user.isVerified,
          verificationStatus: user.verificationStatus,
          verificationExpiresAt: user.verificationExpiresAt,
        },
        profile: profile ? {
          firstName: profile.firstName,
          lastName: profile.lastName,
          age: profile.age,
          gender: profile.gender,
        } : null,
      });
    } catch (error) {
      console.error('Verify login link error:', error);
      res.status(500).json({ message: 'Server error' });
    }
  }
);

// --- Sign in with Apple (native identity token) ---
// Apple: enable "Sign In with Apple" for App ID; Xcode capability; verify aud = bundle id (and optional Services ID).
const APPLE_ISSUER = 'https://appleid.apple.com';
const appleJwks = jose.createRemoteJWKSet(new URL(`${APPLE_ISSUER}/auth/keys`));

async function verifyAppleIdentityToken(identityToken) {
  const bundleId = (process.env.APPLE_BUNDLE_ID || 'com.vantagedating.app').trim();
  const servicesId = (process.env.APPLE_SERVICES_ID || '').trim();
  const audiences = [bundleId, servicesId].filter(Boolean);
  const { payload } = await jose.jwtVerify(identityToken, appleJwks, {
    issuer: APPLE_ISSUER,
    audience: audiences.length ? audiences : [bundleId],
  });
  return payload;
}

// @route   POST /api/auth/apple
// @desc    Sign in / register with Apple identityToken (iOS Capacitor). Guideline 4.8 companion to Google.
// @access  Public
router.post(
  '/apple',
  [body('identityToken').trim().notEmpty()],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ message: 'Missing identity token' });
      }

      const identityToken = req.body.identityToken.trim();
      let payload;
      try {
        payload = await verifyAppleIdentityToken(identityToken);
      } catch (e) {
        console.error('Apple token verify failed:', e.message || e);
        return res.status(401).json({ message: 'Invalid Apple sign-in' });
      }

      const sub = String(payload.sub || '').trim();
      if (!sub) {
        return res.status(401).json({ message: 'Invalid Apple token' });
      }

      const emailFromToken = (payload.email || '').toLowerCase().trim();
      const given = (req.body.givenName || '').trim();
      const family = (req.body.familyName || '').trim();
      const displayFirst =
        given ||
        (emailFromToken ? emailFromToken.split('@')[0] : '') ||
        'Member';

      let user = await User.findOne({ where: { appleSub: sub, userType: 'regular' } });
      if (!user && emailFromToken) {
        user = await findRegularMemberByEmail(User, emailFromToken);
      }

      if (!user) {
        if (!emailFromToken) {
          return res.status(400).json({
            message:
              'Apple did not return an email for this sign-in. Use “Share My Email” once, or sign in with email/password.',
          });
        }
        const randomPassword = crypto.randomBytes(16).toString('hex');
        const hashed = await bcrypt.hash(randomPassword, 10);
        user = await User.create({
          email: emailFromToken,
          password: hashed,
          appleSub: sub,
          userType: 'regular',
          registrationComplete: false,
        });
        user.profile = { firstName: displayFirst };
      } else {
        if (!user.appleSub) {
          user.appleSub = sub;
          await user.save();
        }
      }

      await ensureVerificationStateForUser(user);

      if (user.userType !== 'regular') {
        return res.status(403).json({
          message: isCrmSystemUser(user.userType)
            ? frontendLoginForbiddenMessage
            : 'Use the correct login for your account type.',
        });
      }

      user.lastLogin = new Date();
      await user.save();

      const profile = await Profile.findOne({ where: { userId: user.id } });
      if (profile) {
        const wasOnline = !!profile.isOnline;
        profile.isOnline = true;
        profile.lastSeen = new Date();
        if (given && !profile.firstName) profile.firstName = given;
        if (family && !profile.lastName) profile.lastName = family;
        await profile.save();
        if (!wasOnline) {
          notifyContactsWhenUserComesOnline(user, profile);
        }
      }
      kickDayCampaignOnline(user);

      const token = generateToken(user.id, user.userType);
      if (req.clientPlatform === 'mobile') {
        touchMobileAppUser(user.id).catch(() => {});
      }

      const hasPhoto = Array.isArray(profile?.photos) && profile.photos.length > 0;
      const hasLookingFor = Boolean(profile?.preferences?.lookingFor);
      const hasBasicProfile =
        Boolean(profile?.firstName) &&
        Boolean(profile?.gender) &&
        Number(profile?.age || 0) >= 18;
      const profileLooksIncomplete = !profile || !hasBasicProfile || !hasLookingFor || !hasPhoto;
      const needsProfileCompletion = user.registrationComplete === false || profileLooksIncomplete;

      res.json({
        token,
        registrationComplete: !needsProfileCompletion,
        needsProfileCompletion,
        user: {
          id: user.id,
          email: user.email,
          userType: user.userType,
          credits: user.credits,
          isVerified: user.isVerified,
          verificationStatus: user.verificationStatus,
          verificationExpiresAt: user.verificationExpiresAt,
        },
        profile: profile
          ? {
              firstName: profile.firstName,
              lastName: profile.lastName,
              age: profile.age,
              gender: profile.gender,
            }
          : null,
      });
    } catch (error) {
      console.error('Apple sign-in error:', error);
      res.status(500).json({ message: 'Server error' });
    }
  }
);

// --- Google OAuth ---
// In Google Cloud Console: "Authorized JavaScript origins" = base URL only, no path, no trailing slash (e.g. http://localhost:3000).
// "Authorized redirect URIs" = full callback URL (e.g. http://localhost:5000/api/auth/google/callback — same port as API).
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const getBackendUrl = () => (process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/$/, '');

// @route   GET /api/auth/google
// @desc    Redirect to Google OAuth consent screen
// @access  Public
router.get('/google', (req, res) => {
  if (!GOOGLE_CLIENT_ID) {
    console.warn('Google OAuth: GOOGLE_CLIENT_ID not set');
    const frontendUrl = getFrontendUrl(req);
    return res.redirect(`${frontendUrl}/?error=google_not_configured`);
  }
  const backendUrl = getBackendUrl();
  const redirectUri = `${backendUrl}/api/auth/google/callback`;
  const scope = 'email profile';
  const state = crypto.randomBytes(16).toString('hex');
  const url = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(GOOGLE_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scope)}&state=${state}&access_type=offline&prompt=consent`;
  res.redirect(url);
});

// @route   GET /api/auth/google/callback
// @desc    Handle Google OAuth callback: exchange code for user, create/find user, redirect to frontend with token
// @access  Public
router.get('/google/callback', async (req, res) => {
  const frontendUrl = getMobileAppWebBase() || getFrontendUrl(req);
  const errorRedirect = (msg) => res.redirect(`${frontendUrl}/?error=${encodeURIComponent(msg)}`);

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return errorRedirect('Google sign-in is not configured');
  }

  const { code, error: oauthError } = req.query;
  if (oauthError) {
    return errorRedirect(oauthError === 'access_denied' ? 'Sign-in was cancelled' : oauthError);
  }
  if (!code) {
    return errorRedirect('Missing authorization code');
  }

  try {
    const backendUrl = getBackendUrl();
    const redirectUri = `${backendUrl}/api/auth/google/callback`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error('Google token exchange failed:', tokenRes.status, errText);
      return errorRedirect('Sign-in failed');
    }

    const tokens = await tokenRes.json();
    const accessToken = tokens.access_token;
    if (!accessToken) {
      return errorRedirect('Sign-in failed');
    }

    const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!userInfoRes.ok) {
      console.error('Google userinfo failed:', userInfoRes.status);
      return errorRedirect('Sign-in failed');
    }
    const googleUser = await userInfoRes.json();
    const email = (googleUser.email || '').toLowerCase().trim();
    const firstName = (googleUser.given_name || googleUser.name || email.split('@')[0] || 'User').trim();
    if (!email) {
      return errorRedirect('Google account has no email');
    }

    let isNewUser = false;
    let user = await findRegularMemberByEmail(User, email);
    if (user) {
      const profile = await Profile.findOne({
        where: { userId: user.id },
        attributes: ['firstName'],
      });
      user.profile = profile;
    }

    if (!user) {
      isNewUser = true;
      const randomPassword = crypto.randomBytes(12).toString('hex');
      const hashed = await bcrypt.hash(randomPassword, 10);
      user = await User.create({
        email,
        password: hashed,
        userType: 'regular',
        registrationComplete: false,
      });
      user.profile = { firstName: firstName.charAt(0).toUpperCase() + firstName.slice(1).toLowerCase() };
    }

    // Send login link email (same flow as magic link): user must click link in email to sign in
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
    await User.update(
      { loginLinkToken: hashedToken, loginLinkExpires: null },
      { where: { id: user.id } }
    );

    let loginUrl;
    try {
      loginUrl = buildLoginCallbackUrl(rawToken, {
        linkDelivery: 'web',
        webFallbackBase: getEmailFrontendUrl(),
      });
    } catch {
      loginUrl = `${getEmailFrontendUrl()}/auth/login-callback?token=${encodeURIComponent(rawToken)}`;
    }
    if (!loginUrl) {
      loginUrl = `${getEmailFrontendUrl()}/auth/login-callback?token=${encodeURIComponent(rawToken)}`;
    }
    const displayName = user.profile?.firstName || firstName || email.split('@')[0] || 'User';
    const emailResult = await sendLoginLinkEmail(email, displayName, loginUrl, user.id, {
      isNewUser,
    });

    if (!emailResult.success && process.env.NODE_ENV !== 'production') {
      console.log('\n📧 [DEV] Google sign-in: SMTP not configured — use this login link:');
      console.log(loginUrl);
      console.log('');
    }

    // Redirect to frontend: "check your email" (no token; user logs in via email link)
    const params = new URLSearchParams({ email, login_link_sent: '1' });
    res.redirect(`${frontendUrl}/auth/google-callback?${params.toString()}`);
  } catch (err) {
    console.error('Google OAuth callback error:', err);
    return errorRedirect('Sign-in failed');
  }
});

export default router;

