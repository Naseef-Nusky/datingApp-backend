import express from 'express';
import { Op } from 'sequelize';
import { sequelize } from '../config/database.js';
import Profile from '../models/Profile.js';
import User from '../models/User.js';
import { protect } from '../middleware/auth.js';
import { streamer, admin } from '../middleware/auth.js';
import { detectLocation } from '../utils/locationDetector.js';
import {
  buildLocationSearchConditions,
  buildCityCountrySearchConditions,
} from '../utils/locationSearch.js';
import { sendProfileViewsBatchEmail } from '../utils/emailService.js';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { uploadToSpaces, deleteFromSpaces } from '../utils/spacesUpload.js';
import {
  profileImageMulterFilter,
  normalizeProfileImageBuffer,
} from '../utils/imageUpload.js';
import { isDummyUserEmail, excludeDummyUsersEmailWhere } from '../utils/dummyUser.js';
import { normalizeZodiacKey, resolveZodiacSign, enrichLifestyle } from '../utils/zodiac.js';
import AiCompanionPersona from '../models/AiCompanionPersona.js';
import { resolveCompanionOnlineForViewer } from '../utils/aiCompanionPresence.js';
import { getSiteSettings } from '../utils/siteSettings.js';

const router = express.Router();

/** Normalize lifestyle JSON (string / snake_case) for clients. */
function normalizeLifestyleObject(raw) {
  let ls = raw;
  if (typeof ls === 'string') {
    try {
      ls = JSON.parse(ls);
    } catch {
      ls = {};
    }
  }
  if (!ls || typeof ls !== 'object' || Array.isArray(ls)) return {};
  const languages = ls.languages || ls.language || [];
  return {
    ...ls,
    zodiac: ls.zodiac || ls.zodiacSign || ls.zodiac_sign || undefined,
    work: ls.work || ls.occupation || ls.job || undefined,
    education: ls.education || undefined,
    languages: Array.isArray(languages) ? languages : languages ? [String(languages)] : [],
    relationship: ls.relationship || ls.relationshipStatus || ls.relationship_status || undefined,
    haveKids: ls.haveKids ?? ls.have_kids ?? (typeof ls.kids === 'boolean' ? ls.kids : undefined),
    smoke: ls.smoke || ls.smoking || undefined,
    drink: ls.drink || ls.drinking || undefined,
    height: ls.height || undefined,
    bodyType: ls.bodyType || ls.body_type || undefined,
    eyes: ls.eyes || ls.eyeColor || ls.eye_color || undefined,
    hair: ls.hair || ls.hairColor || ls.hair_color || undefined,
  };
}

/** AI companions often use preferences.seeking instead of lookingFor. */
function normalizePreferencesObject(raw) {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  if (!p.lookingFor && p.seeking) p.lookingFor = p.seeking;
  if (!p.seeking && p.lookingFor) p.seeking = p.lookingFor;
  return p;
}

// Pending profile viewers per profile owner: ownerId -> [ viewerId, ... ] (unique).
// When length >= 4, send "See Who Viewed Your Profile!" email with those 4, then remove them.
const pendingProfileViewers = new Map();

// Single-view email: send once per viewer->profile pair, with who viewed (one card).
const profileViewEmailCache = new Map();

function getViewerPhotoUrl(profile) {
  if (!profile?.photos || !Array.isArray(profile.photos) || profile.photos.length === 0) return null;
  const first = profile.photos[0];
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first?.url) return first.url;
  return null;
}

// Configure multer for memory storage (we'll upload directly to Spaces)
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB — align with stories route & nginx `client_max_body_size`
    fieldSize: 5 * 1024 * 1024, // text fields in the same multipart request
  },
  fileFilter: profileImageMulterFilter,
});

// @route   GET /api/profiles
// @desc    Browse profiles
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const {
      gender,
      minAge,
      maxAge,
      city,
      country,
      location,
      limit = 20,
      page = 1,
      videoChat,
      zodiacSigns,
      zodiac,
      zodiacFilter,
      interests,
      education,
      languages,
      relationship,
      kids,
      smoke,
      drink,
      minHeight,
      maxHeight,
      bodyType,
      eyes,
      hair,
      compatibleZodiacOnly,
    } = req.query;

    console.log('[Browse Search] Incoming query:', req.query);
    
    // Check if current user has a profile
    const currentUser = await Profile.findOne({ where: { userId: req.user.id } });
    
    if (!currentUser) {
      // If user doesn't have a profile yet, still return other profiles
      console.log('Current user profile not found, but continuing to fetch other profiles');
    }

    // Build where clause - exclude current user
    const where = {
      userId: {
        [Op.ne]: req.user.id
      }
    };
    
    console.log('Building query to exclude user:', req.user.id);
    
    // Gender filter: explicit ?gender=, or else match viewer's "seeking" preference (profile.preferences.lookingFor).
    // Use gender=all or gender=both to browse everyone without applying saved preference.
    if (gender) {
      const raw = String(gender).toLowerCase();
      const g = raw === 'man' ? 'male' : raw === 'woman' ? 'female' : raw;
      if (g === 'both' || g === 'all') {
        // no gender constraint
      } else if (['male', 'female', 'other'].includes(g)) {
        where.gender = g;
      }
    } else if (currentUser?.preferences?.lookingFor) {
      const rawLf = String(currentUser.preferences.lookingFor).toLowerCase();
      const lf = rawLf === 'man' ? 'male' : rawLf === 'woman' ? 'female' : rawLf;
      if (lf === 'male' || lf === 'female') {
        where.gender = lf;
      }
    }

    // Age range filter - only apply if explicitly requested
    if (minAge || maxAge) {
      where.age = {};
      if (minAge) where.age[Op.gte] = parseInt(minAge);
      if (maxAge) where.age[Op.lte] = parseInt(maxAge);
    }

    // Location filters.
    // - `location` (single input): match city, country, state, or US state city lists (CA / FL).
    // - `city` + `country`: AND unless city is a US state name (e.g. California, USA).
    if (location || city || country) {
      const locationConditions = [];

      if (location && String(location).trim()) {
        locationConditions.push(
          ...buildLocationSearchConditions(sequelize, location)
        );
      } else {
        if (city && String(city).trim()) {
          locationConditions.push(
            ...buildCityCountrySearchConditions(sequelize, city, country || '')
          );
        } else if (country && String(country).trim()) {
          locationConditions.push(
            ...buildLocationSearchConditions(sequelize, country)
          );
        }
      }

      if (locationConditions.length > 0) {
        if (where[Op.and]) {
          where[Op.and].push(...locationConditions);
        } else {
          where[Op.and] = [...locationConditions];
        }
      }
    }

    // Video chat filter: treat all profiles as video-chat available.
    // Keep query flag for compatibility, but do not exclude profiles.

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 20;
    const offset = (pageNum - 1) * limitNum;
    
    console.log('Query where clause:', JSON.stringify(where, null, 2));
    console.log('Current user ID:', req.user.id);
    console.log('Limit:', parseInt(limit), 'Offset:', offset);

    // Join with User to control which account types are visible in browse.
    // - Regular users should NEVER see admin/superadmin/moderator/viewer accounts.
    // - Regular users can see real users + streamers.
    // - Streamers/talent must only see real members (no other streamers/admins, no dummy*@example.com seeds).
    // - Admin/CRM views should still respect registrationComplete so only fully registered users appear.
    const isStreamerOrTalent = req.user.userType === 'streamer' || req.user.userType === 'talent';
    const adminRoles = ['superadmin', 'admin', 'moderator', 'viewer'];
    const site = await getSiteSettings();
    const hideAiCompanions = site.enableAiCompanions === false;

    const includeForBrowse = [
      {
        model: User,
        as: 'user',
        attributes: [],
        where: isStreamerOrTalent
          ? {
              [Op.and]: [
                { userType: 'regular' },
                { registrationComplete: true },
                { isActive: true },
                excludeDummyUsersEmailWhere(),
                ...(hideAiCompanions ? [{ isAiCompanion: { [Op.or]: [false, null] } }] : []),
              ],
            }
          : {
              userType: { [Op.notIn]: adminRoles },
              registrationComplete: true,
              isActive: true,
              ...(hideAiCompanions ? { isAiCompanion: { [Op.or]: [false, null] } } : {}),
            },
        required: true,
      },
    ];
    
    // First, let's check total profiles in database
    const totalProfiles = await Profile.count();
    console.log(`Total profiles in database: ${totalProfiles}`);
    
    const profiles = await Profile.findAll({
      where,
      include: includeForBrowse,
      order: [['createdAt', 'DESC']],
    });

    console.log(`Found ${profiles.length} total profiles matching basic criteria`);

    // -----------------------------
    // Advanced filters in Node.js
    // -----------------------------
    const normalizeText = (value) =>
      String(value || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');

    const zodiacSource = zodiacSigns || zodiac || zodiacFilter || '';
    const zodiacFilterList = zodiacSource
      ? String(zodiacSource).split(',').map((z) => normalizeText(z)).filter(Boolean)
      : [];
    const interestsFilter = interests ? interests.split(',').map((i) => normalizeText(i)).filter(Boolean) : [];
    const languagesFilter = languages ? languages.split(',').map((l) => normalizeText(l)).filter(Boolean) : [];
    console.log('[Browse Search] Parsed filters:', {
      gender,
      minAge,
      maxAge,
      city,
      country,
      location,
      videoChat,
      zodiacFilter: zodiacFilterList,
      interestsFilter,
      education,
      languagesFilter,
      relationship,
      kids,
      smoke,
      drink,
      minHeight,
      maxHeight,
      bodyType,
      eyes,
      hair,
      compatibleZodiacOnly,
      page: pageNum,
      limit: limitNum,
    });

    // Helper to map kids filter to boolean
    const mapKidsFilter = (value) => {
      if (!value) return null;
      const v = normalizeText(value);
      if (v === 'no kids') return false;
      if (v === 'have kids') return true;
      return null;
    };

    const matchesNormalized = (left, right) =>
      normalizeText(left) !== '' && normalizeText(left) === normalizeText(right);

    // Helper to match smoke/drink values from either old or new option sets.
    const matchesFrequency = (filterValue, actual) => {
      if (!filterValue) return true;
      if (!actual) return false;

      const filter = normalizeText(filterValue);
      const val = normalizeText(actual);

      const yesSet = ['yes', 'regularly', 'regular', 'daily'];
      const noSet = ['no', 'never', 'non-smoker', 'non-drinker'];
      const maybeSet = ['sometimes', 'occasionally', 'social', 'socially', 'rarely'];

      if (yesSet.includes(filter)) return yesSet.some((k) => val.includes(k));
      if (noSet.includes(filter)) return noSet.some((k) => val.includes(k));
      if (maybeSet.includes(filter)) return maybeSet.some((k) => val.includes(k));

      return matchesNormalized(filter, val);
    };

    // Zodiac compatibility map (very simple version)
    const zodiacCompatibility = {
      aries: ['leo', 'sagittarius', 'gemini', 'aquarius'],
      taurus: ['virgo', 'capricorn', 'cancer', 'pisces'],
      gemini: ['libra', 'aquarius', 'aries', 'leo'],
      cancer: ['scorpio', 'pisces', 'taurus', 'virgo'],
      leo: ['aries', 'sagittarius', 'gemini', 'libra'],
      virgo: ['taurus', 'capricorn', 'cancer', 'scorpio'],
      libra: ['gemini', 'aquarius', 'leo', 'sagittarius'],
      scorpio: ['cancer', 'pisces', 'virgo', 'capricorn'],
      sagittarius: ['aries', 'leo', 'libra', 'aquarius'],
      capricorn: ['taurus', 'virgo', 'scorpio', 'pisces'],
      aquarius: ['gemini', 'libra', 'aries', 'sagittarius'],
      pisces: ['cancer', 'scorpio', 'taurus', 'capricorn'],
    };

    const currentUserZodiac = normalizeZodiacKey(resolveZodiacSign(currentUser?.lifestyle) || '');
    const compatibleSigns = compatibleZodiacOnly === 'true' && currentUserZodiac
      ? (zodiacCompatibility[currentUserZodiac] || [])
      : null;

    const kidsBoolean = mapKidsFilter(kids);

    const parseHeightCm = (value) => {
      if (!value) return null;
      const raw = String(value).trim();
      const cmMatch = raw.match(/\((\d+)\s*cm\)/i) || raw.match(/(\d+)\s*cm/i);
      if (cmMatch) return parseInt(cmMatch[1], 10);
      const n = parseInt(raw, 10);
      return Number.isNaN(n) ? null : n;
    };

    const minHeightCm = parseHeightCm(minHeight);
    const maxHeightCm = parseHeightCm(maxHeight);

    const filteredProfiles = profiles.filter((profile) => {
      const lifestyle = profile.lifestyle || {};

      // Interests (all selected interests must be present)
      if (interestsFilter.length > 0) {
        const userInterests = Array.isArray(profile.interests) ? profile.interests : [];
        const normalizedInterests = userInterests.map((ui) => normalizeText(ui));
        const hasAllInterests = interestsFilter.every((i) => normalizedInterests.includes(i));
        if (!hasAllInterests) return false;
      }

      // Education
      if (education && lifestyle.education && !matchesNormalized(lifestyle.education, education)) {
        return false;
      } else if (education && !lifestyle.education) {
        return false;
      }

      // Languages (all selected languages must be present)
      if (languagesFilter.length > 0) {
        const userLangs = Array.isArray(lifestyle.languages) ? lifestyle.languages : [];
        const normalizedLangs = userLangs.map((l) => normalizeText(l));
        const hasAllLanguages = languagesFilter.every((l) => normalizedLangs.includes(l));
        if (!hasAllLanguages) return false;
      }

      // Relationship
      if (relationship && !matchesNormalized(lifestyle.relationship, relationship)) {
        return false;
      }

      // Kids
      if (kidsBoolean !== null) {
        if (typeof lifestyle.haveKids === 'boolean') {
          if (lifestyle.haveKids !== kidsBoolean) return false;
        } else {
          // If profile doesn't specify, treat as non-match
          return false;
        }
      }

      // Smoke / Drink
      if (smoke && !matchesFrequency(smoke, lifestyle.smoke)) {
        return false;
      }
      if (drink && !matchesFrequency(drink, lifestyle.drink)) {
        return false;
      }

      // Height range (assumes height stored like '180 cm')
      if (minHeightCm !== null || maxHeightCm !== null) {
        const h = parseHeightCm(lifestyle.height);
        if (h === null) return false;
        if (minHeightCm !== null && h < minHeightCm) return false;
        if (maxHeightCm !== null && h > maxHeightCm) return false;
      }

      // Body type / Eyes / Hair
      if (bodyType && !matchesNormalized(lifestyle.bodyType, bodyType)) return false;
      if (eyes && !matchesNormalized(lifestyle.eyes, eyes)) return false;
      if (hair && !matchesNormalized(lifestyle.hair, hair)) return false;

      // Zodiac signs explicit filter
      if (zodiacFilterList.length > 0) {
        const userZodiac = normalizeZodiacKey(resolveZodiacSign(lifestyle) || '');
        if (!zodiacFilterList.includes(userZodiac)) {
          return false;
        }
      }

      // Compatible zodiac only
      if (compatibleSigns && compatibleSigns.length > 0) {
        const userZodiac = normalizeZodiacKey(resolveZodiacSign(lifestyle) || '');
        if (!compatibleSigns.includes(userZodiac)) {
          return false;
        }
      }

      return true;
    });

    console.log(`Advanced filters reduced profiles from ${profiles.length} to ${filteredProfiles.length}`);
    
    if (filteredProfiles.length === 0 && totalProfiles > 0) {
      console.warn('No profiles returned after advanced filters but database has profiles. Filters might be too restrictive.');
    }

    // Apply pagination AFTER advanced filters so zodiac and other filters
    // are accurate across the entire matching dataset.
    const paginatedProfiles = filteredProfiles.slice(offset, offset + limitNum);

    const pageUserIds = paginatedProfiles.map((p) => p.userId).filter(Boolean);
    const [pageUsers, pagePersonas] = await Promise.all([
      pageUserIds.length
        ? User.findAll({
            where: { id: pageUserIds },
            attributes: ['id', 'email', 'userType', 'credits', 'isActive', 'isVerified', 'isFreeUser', 'isAiCompanion'],
          })
        : [],
      pageUserIds.length
        ? AiCompanionPersona.findAll({
            where: { userId: pageUserIds },
            attributes: ['userId', 'onlineDay'],
          })
        : [],
    ]);
    const usersById = new Map(pageUsers.map((u) => [String(u.id), u]));
    const personaByUserId = new Map(pagePersonas.map((p) => [String(p.userId), p]));

    // Get user details for each paginated profile
    const profilesWithUsers = paginatedProfiles.map((profile) => {
      const user = usersById.get(String(profile.userId)) || null;
      const persona = personaByUserId.get(String(profile.userId));
      const isAiCompanion = Boolean(user?.isAiCompanion);
      return {
        id: profile.id,
        userId: profile.userId,
        firstName: profile.firstName,
        lastName: profile.lastName || '',
        age: profile.age,
        gender: profile.gender,
        bio: profile.bio || '',
        photos: Array.isArray(profile.photos) ? profile.photos : [],
        coverPhoto: profile.coverPhoto || null,
        location: profile.location || {},
        interests: Array.isArray(profile.interests) ? profile.interests : [],
        lifestyle: enrichLifestyle(profile.lifestyle || {}),
        preferences: profile.preferences || {},
        wishlist: Array.isArray(profile.wishlist) ? profile.wishlist : [],
        isOnline: resolveCompanionOnlineForViewer({
          isAiCompanion,
          onlineDay: persona?.onlineDay,
          storedIsOnline: profile.isOnline,
          viewerCreatedAt: req.user?.createdAt,
        }),
        todayStatus: profile.todayStatus || null,
        isAiCompanion,
        user,
      };
    });

    res.json({
      profiles: profilesWithUsers,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: filteredProfiles.length,
        pages: Math.ceil(filteredProfiles.length / limitNum),
      },
    });
  } catch (error) {
    console.error('Browse profiles error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/profiles/me
// @desc    Get own profile
// @access  Private
router.get('/me', protect, async (req, res) => {
  try {
    let profile = await Profile.findOne({ where: { userId: req.user.id } });

    // No profile yet (new signup / deleted profile) — let client open complete-profile wizard.
    if (!profile) {
      return res.json(null);
    }

    const json = profile.toJSON();
    json.lifestyle = enrichLifestyle(json.lifestyle || {});
    res.json(json);
  } catch (error) {
    console.error('Get profile error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   GET /api/profiles/:id
// @desc    Get profile by ID (userId)
// @access  Private
router.get('/:id', protect, async (req, res) => {
  try {
    const profile = await Profile.findOne({
      where: { userId: req.params.id }
    });

    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    // Get user details
    const user = await User.findByPk(profile.userId, {
      attributes: ['id', 'email', 'userType', 'credits', 'isActive', 'isVerified', 'isFreeUser', 'isAiCompanion'],
    });

    const isStreamerOrTalent =
      req.user.userType === 'streamer' || req.user.userType === 'talent';
    if (isStreamerOrTalent && user && isDummyUserEmail(user.email)) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    const viewingOwnProfile = String(req.user.id) === String(profile.userId);
    if (!viewingOwnProfile && user && user.isActive === false) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    if (!viewingOwnProfile && user?.isAiCompanion) {
      const site = await getSiteSettings();
      if (site.enableAiCompanions === false) {
        return res.status(404).json({ message: 'Profile not found' });
      }
    }

    let companionPersona = null;
    if (user?.isAiCompanion) {
      try {
        companionPersona = await AiCompanionPersona.findOne({ where: { userId: profile.userId } });
      } catch (personaErr) {
        console.error('Load AI persona for online state error:', personaErr.message);
      }
    }
    const profileOnlineState = resolveCompanionOnlineForViewer({
      isAiCompanion: Boolean(user?.isAiCompanion),
      onlineDay: companionPersona?.onlineDay,
      storedIsOnline: profile.isOnline,
      viewerCreatedAt: req.user?.createdAt,
    });

    // Increment profile views
    profile.profileViews += 1;
    await profile.save();

    // Profile view emails: (1) single-view with who viewed (once per viewer), (2) batch when 4 viewers.
    try {
      if (user && user.email && req.user.id !== profile.userId) {
        const ownerId = profile.userId;
        const viewerId = req.user.id;
        const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
        const recipientName =
          profile.firstName || user.email.split('@')[0] || 'there';

        // Single-view: send "See who viewed your profile" with this viewer's card (once per viewer->profile).
        const cacheKey = `${ownerId}:${viewerId}`;
        if (!profileViewEmailCache.has(cacheKey)) {
          profileViewEmailCache.set(cacheKey, true);
          const viewerProfile = await Profile.findOne({
            where: { userId: viewerId },
            attributes: ['userId', 'firstName', 'age', 'photos'],
          });
          const viewerInfo = {
            id: viewerId,
            name: viewerProfile?.firstName || 'Someone',
            age: viewerProfile?.age ?? null,
            photoUrl: getViewerPhotoUrl(viewerProfile) || `${frontendUrl}/profile.png`,
            profileUrl: `${frontendUrl}/profile/${viewerId}`,
          };
          sendProfileViewsBatchEmail(user.email, recipientName, [viewerInfo]).catch((err) => {
            console.error('Profile view (single) email error:', err);
          });
        }

        // Batch: when 4 new distinct viewers, send email with 4 cards.
        let list = pendingProfileViewers.get(ownerId) || [];
        if (!list.includes(viewerId)) {
          list = [...list, viewerId];
          pendingProfileViewers.set(ownerId, list);
        }

        if (list.length >= 4) {
          const viewerIds = list.slice(0, 4);
          pendingProfileViewers.set(ownerId, list.slice(4));

          const viewerProfiles = await Profile.findAll({
            where: { userId: { [Op.in]: viewerIds } },
            attributes: ['userId', 'firstName', 'age', 'photos'],
          });
          const viewerMap = new Map(viewerProfiles.map((p) => [p.userId, p]));

          const viewers = viewerIds.map((vid) => {
            const p = viewerMap.get(vid);
            const name = p?.firstName || 'Someone';
            const photoUrl = getViewerPhotoUrl(p) || `${frontendUrl}/profile.png`;
            return {
              id: vid,
              name,
              age: p?.age ?? null,
              photoUrl,
              profileUrl: `${frontendUrl}/profile/${vid}`,
            };
          });

          sendProfileViewsBatchEmail(user.email, recipientName, viewers).catch((err) => {
            console.error('Profile views batch email error:', err);
          });
        }
      }
    } catch (emailErr) {
      console.error('Profile view email error:', emailErr);
    }

    let aiPersona = null;
    if (companionPersona) {
      aiPersona = {
        displayLabel: companionPersona.displayLabel || null,
        characterBrief: companionPersona.characterBrief || null,
        humourStyle: companionPersona.humourStyle || null,
        messageLength: companionPersona.messageLength || null,
        emojiUse: companionPersona.emojiUse || null,
      };
    }

    res.json({
      id: profile.id,
      userId: profile.userId,
      firstName: profile.firstName,
      lastName: profile.lastName || '',
      age: profile.age,
      gender: profile.gender,
      bio: profile.bio || '',
      photos: Array.isArray(profile.photos) ? profile.photos : [],
      coverPhoto: profile.coverPhoto || null,
      location: profile.location || {},
      interests: Array.isArray(profile.interests) ? profile.interests : [],
      lifestyle: enrichLifestyle(normalizeLifestyleObject(profile.lifestyle || {})),
      preferences: normalizePreferencesObject(profile.preferences || {}),
      wishlist: Array.isArray(profile.wishlist) ? profile.wishlist : [],
      isOnline: profileOnlineState,
      todayStatus: profile.todayStatus || null,
      profileViews: profile.profileViews || 0,
      isAiCompanion: Boolean(user?.isAiCompanion),
      aiPersona,
      user: user || null,
    });
  } catch (error) {
    console.error('Get profile error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/profiles/me
// @desc    Update own profile
// @access  Private
router.put('/me', protect, async (req, res) => {
  try {
    const updates = req.body;
    const currentUser = await User.findByPk(req.user.id, {
      attributes: ['id', 'userType', 'registrationComplete'],
    });
    let profile = await Profile.findOne({ where: { userId: req.user.id } });

    if (updates.gender != null && !['male', 'female'].includes(updates.gender)) {
      return res.status(400).json({ message: 'Gender must be male or female' });
    }

    // If profile is missing (legacy/incomplete account), create one during onboarding only.
    if (!profile) {
      if (!['male', 'female'].includes(updates.gender)) {
        return res.status(400).json({ message: 'Gender must be male or female' });
      }
      const safeAge = Number.isFinite(parseInt(updates.age, 10)) && parseInt(updates.age, 10) >= 18
        ? parseInt(updates.age, 10)
        : 18;
      profile = await Profile.create({
        userId: req.user.id,
        firstName: (updates.firstName || 'User').trim(),
        lastName: (updates.lastName || '').trim(),
        age: safeAge,
        gender: updates.gender,
        bio: updates.bio || '',
        location: updates.location || {},
        interests: Array.isArray(updates.interests) ? updates.interests : [],
        lifestyle: enrichLifestyle(updates.lifestyle || {}),
        preferences: updates.preferences || {},
        wishlist: Array.isArray(updates.wishlist) ? updates.wishlist : [],
      });
    }
    
    // Regular users can set location only while completing onboarding.
    // After registration is complete, only streamer/talent can update location.
    const canRegularUserSetLocationDuringOnboarding =
      req.user.userType === 'regular' && currentUser?.registrationComplete === false;

    if (
      updates.location &&
      req.user.userType === 'regular' &&
      !canRegularUserSetLocationDuringOnboarding
    ) {
      delete updates.location;
    }

    // Streamers can change location anywhere
    if (updates.location && (req.user.userType === 'streamer' || req.user.userType === 'talent')) {
      updates.location.isAutoDetected = false;
    }

    // Merge nested JSON fields so partial updates do not erase existing values
    if (updates.location && typeof updates.location === 'object' && !Array.isArray(updates.location)) {
      updates.location = {
        ...(profile.location || {}),
        ...updates.location,
      };
    }

    if (updates.lifestyle && typeof updates.lifestyle === 'object' && !Array.isArray(updates.lifestyle)) {
      updates.lifestyle = enrichLifestyle({
        ...(profile.lifestyle || {}),
        ...updates.lifestyle,
      });
    }

    if (updates.preferences && typeof updates.preferences === 'object' && !Array.isArray(updates.preferences)) {
      updates.preferences = {
        ...(profile.preferences || {}),
        ...updates.preferences,
      };
    }

    await profile.update(updates);

    res.json(profile);
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/profiles/me/photos
// @desc    Upload/Update main profile photo (replaces first photo)
// @access  Private
router.post('/me/photos', protect, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    // Step 1: Upload to DigitalOcean Spaces
    console.log('Uploading photo to DigitalOcean Spaces...');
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
    console.log('Photo uploaded to Spaces:', photoUrl);

    // Step 2: Save URL to database (replace first photo or add if none exists)
    console.log('Saving photo URL to database...');
    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    
    // Delete old first photo from Spaces if it exists
    if (photos.length > 0 && photos[0]?.url && photos[0].url.includes('digitaloceanspaces.com')) {
      try {
        console.log('Deleting old profile photo from Spaces...');
        await deleteFromSpaces(photos[0].url);
        console.log('Old profile photo deleted from Spaces');
      } catch (deleteError) {
        console.error('Error deleting old profile photo:', deleteError);
        // Continue even if deletion fails
      }
    }
    
    // Replace first photo (index 0) with new photo
    // Get isPublic from request body, default to true if not provided
    const isPublic = req.body.isPublic !== undefined ? req.body.isPublic === 'true' || req.body.isPublic === true : true;
    const newPhoto = {
      url: photoUrl,
      isPublic: isPublic,
      uploadedAt: new Date().toISOString(),
    };
    
    if (photos.length > 0) {
      photos[0] = newPhoto; // Replace first photo
    } else {
      photos.push(newPhoto); // Add as first photo if array is empty
    }

    await profile.update({ photos });
    
    // Reload profile to get the latest data
    await profile.reload();
    
    // Ensure photos is an array and properly formatted
    const updatedPhotos = Array.isArray(profile.photos) ? profile.photos : [];
    console.log('Photo URL saved to database successfully');
    console.log('Updated photos array:', JSON.stringify(updatedPhotos, null, 2));

    res.json({ 
      message: 'Photo uploaded successfully to DigitalOcean Spaces and saved to database', 
      photo: { url: photoUrl }, 
      photos: updatedPhotos // Return the updated photos from the database
    });
  } catch (error) {
    console.error('Upload photo error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/profiles/me/photos/add
// @desc    Add additional profile photo (appends to photos array, doesn't replace first)
// @access  Private
router.post('/me/photos/add', protect, upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    // Step 1: Upload to DigitalOcean Spaces
    console.log('Uploading additional photo to DigitalOcean Spaces...');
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
    console.log('Additional photo uploaded to Spaces:', photoUrl);

    // Step 2: Add to photos array (don't replace first photo)
    console.log('Adding photo URL to database...');
    // Get isPublic from request body, default to true if not provided
    const isPublic = req.body.isPublic !== undefined ? req.body.isPublic === 'true' || req.body.isPublic === true : true;
    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    photos.push({
      url: photoUrl,
      isPublic: isPublic,
      uploadedAt: new Date().toISOString(),
    });

    await profile.update({ photos });
    
    // Reload profile to get the latest data
    await profile.reload();
    
    // Ensure photos is an array and properly formatted
    const updatedPhotos = Array.isArray(profile.photos) ? profile.photos : [];
    console.log('Additional photo saved to database successfully');
    console.log('Updated photos array:', JSON.stringify(updatedPhotos, null, 2));

    res.json({ 
      message: 'Photo added successfully to DigitalOcean Spaces and saved to database', 
      photo: { url: photoUrl }, 
      photos: updatedPhotos
    });
  } catch (error) {
    console.error('Add photo error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   POST /api/profiles/me/cover-photo
// @desc    Upload cover photo to DigitalOcean Spaces
// @access  Private
router.post('/me/cover-photo', protect, upload.single('coverPhoto'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    // Delete old cover photo from Spaces if exists
    if (profile.coverPhoto && profile.coverPhoto.includes('digitaloceanspaces.com')) {
      try {
        console.log('Deleting old cover photo from Spaces...');
        await deleteFromSpaces(profile.coverPhoto);
        console.log('Old cover photo deleted from Spaces');
      } catch (deleteError) {
        console.error('Error deleting old cover photo:', deleteError);
        // Continue even if deletion fails
      }
    }

    // Step 1: Upload to DigitalOcean Spaces
    console.log('Uploading cover photo to DigitalOcean Spaces...');
    const image = await normalizeProfileImageBuffer(
      req.file.buffer,
      req.file.mimetype,
      req.file.originalname
    );
    const coverPhotoUrl = await uploadToSpaces(
      image.buffer,
      image.mimetype,
      'profiles/cover-photos',
      image.originalname
    );
    console.log('Cover photo uploaded to Spaces:', coverPhotoUrl);

    // Step 2: Save URL to database
    console.log('Saving cover photo URL to database...');
    await profile.update({ coverPhoto: coverPhotoUrl });
    
    // Reload profile to get the latest data
    await profile.reload();
    console.log('Cover photo URL saved to database successfully');

    res.json({ 
      message: 'Cover photo uploaded successfully to DigitalOcean Spaces and saved to database', 
      coverPhoto: profile.coverPhoto // Return the updated cover photo from the database
    });
  } catch (error) {
    console.error('Upload cover photo error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/profiles/me/photos/:photoIndex/privacy
// @desc    Update photo privacy (public/private)
// @access  Private
router.put('/me/photos/:photoIndex/privacy', protect, async (req, res) => {
  try {
    const photoIndex = parseInt(req.params.photoIndex);
    const { isPublic } = req.body;
    
    if (typeof isPublic !== 'boolean') {
      return res.status(400).json({ message: 'isPublic must be a boolean' });
    }

    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    if (photoIndex < 0 || photoIndex >= photos.length) {
      return res.status(400).json({ message: 'Invalid photo index' });
    }

    // Update photo privacy
    photos[photoIndex] = {
      ...photos[photoIndex],
      isPublic: isPublic,
    };

    await profile.update({ photos });
    
    // Reload profile to get the latest data
    await profile.reload();

    res.json({ 
      message: 'Photo privacy updated successfully', 
      photos: profile.photos
    });
  } catch (error) {
    console.error('Update photo privacy error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/profiles/me/photos/:photoIndex/set-thumbnail
// @desc    Set a photo as thumbnail (move to index 0)
// @access  Private
router.put('/me/photos/:photoIndex/set-thumbnail', protect, async (req, res) => {
  try {
    const photoIndex = parseInt(req.params.photoIndex);
    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    if (photoIndex < 0 || photoIndex >= photos.length) {
      return res.status(400).json({ message: 'Invalid photo index' });
    }

    // Move the selected photo to index 0 (thumbnail position)
    const selectedPhoto = photos[photoIndex];
    photos.splice(photoIndex, 1); // Remove from current position
    photos.unshift(selectedPhoto); // Add to beginning

    await profile.update({ photos });
    
    // Reload profile to get the latest data
    await profile.reload();

    res.json({ 
      message: 'Photo set as thumbnail successfully', 
      photos: profile.photos
    });
  } catch (error) {
    console.error('Set thumbnail error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   DELETE /api/profiles/me/photos/:photoIndex
// @desc    Delete a profile photo from DigitalOcean Spaces
// @access  Private
router.delete('/me/photos/:photoIndex', protect, async (req, res) => {
  try {
    const photoIndex = parseInt(req.params.photoIndex);
    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    const photos = Array.isArray(profile.photos) ? [...profile.photos] : [];
    if (photoIndex < 0 || photoIndex >= photos.length) {
      return res.status(400).json({ message: 'Invalid photo index' });
    }

    // Delete photo from DigitalOcean Spaces if it's a Spaces URL
    const photoToDelete = photos[photoIndex];
    if (photoToDelete?.url && photoToDelete.url.includes('digitaloceanspaces.com')) {
      try {
        await deleteFromSpaces(photoToDelete.url);
      } catch (deleteError) {
        console.error('Error deleting photo from Spaces:', deleteError);
        // Continue even if deletion fails
      }
    }

    photos.splice(photoIndex, 1);
    await profile.update({ photos });
    
    // Reload profile to get the latest data
    await profile.reload();

    res.json({ 
      message: 'Photo deleted successfully', 
      photos: profile.photos // Return the updated photos from the database
    });
  } catch (error) {
    console.error('Delete photo error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// @route   PUT /api/profiles/me/location
// @desc    Update location (streamer/talent only)
// @access  Private
router.put('/me/location', protect, streamer, async (req, res) => {
  try {
    const { city, country, lat, lng } = req.body;
    const profile = await Profile.findOne({ where: { userId: req.user.id } });
    
    if (!profile) {
      return res.status(404).json({ message: 'Profile not found' });
    }

    const location = {
      city,
      country,
      coordinates: lat && lng ? { lat, lng } : null,
      isAutoDetected: false,
      detectedAt: new Date(),
    };

    await profile.update({ location });

    res.json({ message: 'Location updated', location: profile.location });
  } catch (error) {
    console.error('Update location error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;

