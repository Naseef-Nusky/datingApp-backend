import express from 'express';
import Stripe from 'stripe';
import User from '../models/User.js';
import CreditTransaction from '../models/CreditTransaction.js';
import SystemSetting from '../models/SystemSetting.js';
import { protect } from '../middleware/auth.js';
import { getCreditSettings, DEFAULT_REFILL_PACKS } from '../utils/creditSettings.js';
import { checkCanStartCall, checkCanSendChat, checkCanSendEmail, checkCanSendMingle } from '../utils/callAccess.js';
import { buildStripeCheckoutRedirectUrl } from '../utils/universalLinks.js';

const STRIPE_PRICES_KEY = 'stripe.credit_pack_prices';
const STRIPE_SUBSCRIPTION_PRICES_KEY = 'stripe.subscription_prices'; // recurring monthly
const STRIPE_REFILL_PRICES_KEY = 'stripe.refill_pack_prices';

const router = express.Router();
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' }) : null;

// Keys returned for the upgrade subscription modal (public, no auth)
const SUBSCRIPTION_MODAL_KEYS = [
  'subscriptionModalTitle', 'subscriptionStep1Title', 'subscriptionStep2Title',
  'subscriptionPacks', 'subscriptionBonuses', 'subscriptionCostLinkText', 'subscriptionDisclaimer',
];

// Subscription plans (fallback when CRM pack has no credits)
const SUBSCRIPTION_PLANS = {
  free: { credits: 0, price: 0 },
  basic: { credits: 150, price: 18.75 },
  premium: { credits: 600, price: 126 },
  vip: { credits: 1500, price: 285 },
};

// Parse credits number from CRM creditsLabel (e.g. "150 Credits/Mo" -> 150)
function parseCreditsFromLabel(creditsLabel) {
  if (!creditsLabel) return null;
  const match = String(creditsLabel).match(/^(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

// Get credits for a plan: CRM pack config overrides SUBSCRIPTION_PLANS
function getCreditsForPlan(plan, packConfig) {
  const parsed = parseCreditsFromLabel(packConfig?.creditsLabel);
  if (parsed != null && parsed > 0) return parsed;
  const planDetails = SUBSCRIPTION_PLANS[plan];
  return planDetails?.credits ?? 0;
}

// Get or create Stripe Price for a plan – reuse if amount and label match, else create new (avoids many products in Dashboard)
async function getOrCreateStripePrice(plan, displayLabel, credits, amountCents) {
  const setting = await SystemSetting.findByPk(STRIPE_PRICES_KEY);
  const stored = (setting?.value && setting.value[plan]) || {};
  const { priceId, amountCents: storedAmount, displayLabel: storedLabel } = stored;

  if (priceId && storedAmount === amountCents && storedLabel === displayLabel) {
    try {
      const price = await stripe.prices.retrieve(priceId);
      if (price.unit_amount === amountCents && price.currency === 'usd') {
        return priceId;
      }
    } catch {
      // Price deleted or invalid, create new
    }
  }

  const product = await stripe.products.create({
    name: displayLabel,
    description: `${credits} credits per month`,
  });
  const price = await stripe.prices.create({
    product: product.id,
    currency: 'usd',
    unit_amount: amountCents,
  });

  const updated = { ...(setting?.value || {}), [plan]: { priceId: price.id, amountCents, displayLabel } };
  await SystemSetting.upsert({ key: STRIPE_PRICES_KEY, value: updated });
  return price.id;
}

// Get or create Stripe Price for recurring monthly subscription (used for auto-renewal)
async function getOrCreateStripeSubscriptionPrice(plan, displayLabel, credits, amountCents) {
  const setting = await SystemSetting.findByPk(STRIPE_SUBSCRIPTION_PRICES_KEY);
  const stored = (setting?.value && setting.value[plan]) || {};
  const { priceId, amountCents: storedAmount, displayLabel: storedLabel } = stored;

  if (priceId && storedAmount === amountCents && storedLabel === displayLabel) {
    try {
      const price = await stripe.prices.retrieve(priceId);
      if (price.unit_amount === amountCents && price.currency === 'usd' && price.recurring?.interval === 'month') {
        return priceId;
      }
    } catch {
      // Price deleted or invalid, create new
    }
  }

  const product = await stripe.products.create({
    name: displayLabel,
    description: `${credits} credits per month (recurring)`,
  });
  const price = await stripe.prices.create({
    product: product.id,
    currency: 'usd',
    unit_amount: amountCents,
    recurring: { interval: 'month' },
  });

  const updated = { ...(setting?.value || {}), [plan]: { priceId: price.id, amountCents, displayLabel } };
  await SystemSetting.upsert({ key: STRIPE_SUBSCRIPTION_PRICES_KEY, value: updated });
  return price.id;
}

// Get or create Stripe Price for a refill pack – reuse if amount and label match, else create new
async function getOrCreateStripeRefillPrice(packId, displayLabel, credits, amountCents) {
  const key = STRIPE_REFILL_PRICES_KEY;
  const setting = await SystemSetting.findByPk(key);
  const stored = (setting?.value && setting.value[packId]) || {};
  const { priceId, amountCents: storedAmount, displayLabel: storedLabel } = stored;

  if (priceId && storedAmount === amountCents && storedLabel === displayLabel) {
    try {
      const price = await stripe.prices.retrieve(priceId);
      if (price.unit_amount === amountCents && price.currency === 'usd') {
        return priceId;
      }
    } catch {
      // Price deleted or invalid, create new
    }
  }

  const product = await stripe.products.create({
    name: displayLabel,
    description: `${credits} one-time credits`,
  });
  const price = await stripe.prices.create({
    product: product.id,
    currency: 'usd',
    unit_amount: amountCents,
  });

  const updated = { ...(setting?.value || {}), [packId]: { priceId: price.id, amountCents, displayLabel } };
  await SystemSetting.upsert({ key, value: updated });
  return price.id;
}

// @route   GET /api/credits/subscription-modal
// @desc    Get subscription modal content (title, packs, bonuses, footer) – editable from CRM
// @access  Public
router.get('/subscription-modal', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getCreditSettings();
    const modal = {};
    SUBSCRIPTION_MODAL_KEYS.forEach((key) => {
      if (settings[key] !== undefined) modal[key] = settings[key];
    });
    res.json(modal);
  } catch (error) {
    console.error('Get subscription modal error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/offer-banner
// @desc    Header credits offer button (text, timer) – editable from CRM
// @access  Public
router.get('/offer-banner', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getCreditSettings();
    const buttonText = String(settings.creditsOfferButtonText || '').trim();
    res.json({
      enabled: settings.creditsOfferEnabled === true && Boolean(buttonText),
      buttonText,
      showTimer: settings.creditsOfferShowTimer === true,
      endsAt: settings.creditsOfferEndsAt || '',
    });
  } catch (error) {
    console.error('Get offer banner error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/call-access
// @desc    Check if user can start a video/voice call (subscription + credits)
// @access  Private
router.get('/call-access', protect, async (req, res) => {
  try {
    const callType = req.query.callType === 'voice' ? 'voice' : 'video';
    const result = await checkCanStartCall(req.user.id, callType);
    res.json(result);
  } catch (error) {
    console.error('Call access check error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/chat-access
// @desc    Check if user can open/send chat (credits for at least one message)
// @access  Private
router.get('/chat-access', protect, async (req, res) => {
  try {
    const result = await checkCanSendChat(req.user.id, {
      receiverId: req.query.receiverId || undefined,
      forOpen: true,
    });
    res.json(result);
  } catch (error) {
    console.error('Chat access check error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/email-access
// @desc    Check if user can send an email
// @access  Private
router.get('/email-access', protect, async (req, res) => {
  try {
    const result = await checkCanSendEmail(req.user.id);
    res.json(result);
  } catch (error) {
    console.error('Email access check error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/mingle-access
// @desc    Check if user can send a Let's Mingle message
// @access  Private
router.get('/mingle-access', protect, async (req, res) => {
  try {
    const result = await checkCanSendMingle(req.user.id);
    res.json(result);
  } catch (error) {
    console.error('Mingle access check error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/service-costs
// @desc    Credit costs for chat, email send, email attachment unlocks (CRM-configured)
// @access  Private
router.get('/service-costs', protect, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getCreditSettings();
    res.json({
      chatMessage: settings.chatMessage ?? 0,
      emailSendCredits: settings.emailSendCredits ?? 0,
      mingleCredits: settings.mingleCredits ?? 0,
      photoViewCredits: settings.photoViewCredits ?? 15,
      videoViewCredits: settings.videoViewCredits ?? settings.photoViewCredits ?? 15,
      voiceMessageCredits: settings.voiceMessageCredits ?? 10,
      voiceCallPerMinute: settings.voiceCallPerMinute ?? 0,
      videoCallPerMinute: settings.videoCallPerMinute ?? 0,
    });
  } catch (error) {
    console.error('Get service costs error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/refill-packs
// @desc    Get one-time refill credit packs for refill popup – editable from CRM
// @access  Private (user must be logged in to see refill packs)
router.get('/refill-packs', protect, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const settings = await getCreditSettings();
    const packs = Array.isArray(settings.refillPacks) && settings.refillPacks.length
      ? settings.refillPacks
      : DEFAULT_REFILL_PACKS;
    res.json({ packs });
  } catch (error) {
    console.error('Get refill packs error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/credits/refill-checkout-session
// @desc    Create Stripe Checkout Session for one-time refill pack purchase
// @access  Private
router.post('/refill-checkout-session', protect, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ message: 'Stripe is not configured. Set STRIPE_SECRET_KEY in .env' });
    }
    const { packId, returnPath, platform } = req.body;
    if (platform === 'mobile') req.clientPlatform = 'mobile';
    if (!packId) {
      return res.status(400).json({ message: 'Missing refill pack id' });
    }

    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.userType === 'streamer' || user.userType === 'talent') {
      return res.status(403).json({ message: 'Streamers cannot purchase credits' });
    }

    const settings = await getCreditSettings();
    const packs = Array.isArray(settings.refillPacks) && settings.refillPacks.length
      ? settings.refillPacks
      : DEFAULT_REFILL_PACKS;
    const pack = packs.find((p) => String(p.id || '') === String(packId));
    if (!pack) {
      return res.status(400).json({ message: 'Invalid refill pack' });
    }

    const credits = parseInt(pack.credits, 10) || 0;
    if (!credits || credits <= 0) {
      return res.status(400).json({ message: 'Invalid credits for this pack' });
    }
    const priceUsd = pack.price != null ? parseFloat(String(pack.price).replace(/[^0-9.]/g, '')) : 0;
    const amountCents = Math.round((priceUsd || 0) * 100);
    if (amountCents < 50) {
      return res.status(400).json({ message: 'Invalid price for this pack' });
    }

    const displayLabel = `${credits} Credits`;
    const priceId = await getOrCreateStripeRefillPrice(String(pack.id || packId), displayLabel, credits, amountCents);
    const getSafeReturnPath = () => {
      if (typeof returnPath !== 'string' || !returnPath.startsWith('/')) {
        return '/dashboard';
      }
      // Do not allow protocol-relative paths such as //evil-site.com
      if (returnPath.startsWith('//')) {
        return '/dashboard';
      }
      return returnPath;
    };
    const safeReturnPath = getSafeReturnPath();
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      success_url: buildStripeCheckoutRedirectUrl(req, {
        returnPath: safeReturnPath,
        flow: 'refill',
        status: 'success',
      }),
      cancel_url: buildStripeCheckoutRedirectUrl(req, {
        returnPath: safeReturnPath,
        flow: 'refill',
        status: 'cancelled',
      }),
      client_reference_id: String(req.user.id),
      metadata: {
        userId: String(req.user.id),
        type: 'refill',
        packId: String(pack.id || packId),
        credits: String(credits),
      },
    });

    console.info('[Stripe] Refill checkout session created', {
      userId: req.user.id,
      sessionId: session.id,
      packId: pack.id || packId,
      credits,
      successUrl: session.success_url,
    });

    res.json({ url: session.url, sessionId: session.id, successUrl: session.success_url });
  } catch (error) {
    console.error('Create refill checkout session error:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// @route   GET /api/credits/balance
// @desc    Get credit balance
// @access  Private
router.get('/balance', protect, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, { attributes: ['credits', 'subscriptionPlan', 'subscriptionExpires', 'monthlyCreditRefill'] });
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({
      credits: user.credits ?? 0,
      subscriptionPlan: user.subscriptionPlan,
      subscriptionExpires: user.subscriptionExpires,
      monthlyCreditRefill: user.monthlyCreditRefill ?? 0,
    });
  } catch (error) {
    console.error('Get balance error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   GET /api/credits/transactions
// @desc    Get credit transactions
// @access  Private
router.get('/transactions', protect, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const offset = (page - 1) * limit;

    const { count, rows: transactions } = await CreditTransaction.findAndCountAll({
      where: { userId: req.user.id },
      order: [['createdAt', 'DESC']],
      limit,
      offset,
    });

    res.json({
      transactions,
      pagination: {
        page,
        limit,
        total: count,
        pages: Math.ceil(count / limit),
      },
    });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Helper: grant subscription to a user (used by direct subscribe, confirm-payment, and Stripe webhook)
// creditsOverride: when set (e.g. from Stripe metadata), use instead of SUBSCRIPTION_PLANS
async function grantSubscription(userId, plan, creditsOverride) {
  const planDetails = SUBSCRIPTION_PLANS[plan];
  if (!planDetails) return null;
  const credits = creditsOverride != null && creditsOverride > 0 ? creditsOverride : planDetails.credits;
  const user = await User.findByPk(userId);
  if (!user) return null;
  const expires = new Date();
  expires.setMonth(expires.getMonth() + 1);
  await user.update({
    subscriptionPlan: plan,
    monthlyCreditRefill: credits,
    subscriptionExpires: expires,
    subscriptionCancelledAt: null,
    subscriptionEndsAt: null, // clear when (re)subscribing
    credits: (user.credits || 0) + credits,
  });
  await CreditTransaction.create({
    userId,
    type: 'subscription',
    amount: credits,
    description: `Subscription: ${plan}`,
    relatedTo: 'subscription',
  });
  return { ...planDetails, credits };
}

// @route   POST /api/credits/create-checkout-session
// @desc    Create Stripe Checkout Session for upgrade (monthly credit pack). Redirects user to Stripe to pay.
// @access  Private
router.post('/create-checkout-session', protect, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ message: 'Stripe is not configured. Set STRIPE_SECRET_KEY in .env' });
    }
    const { plan, returnPath, platform } = req.body;
    if (platform === 'mobile') req.clientPlatform = 'mobile';
    if (!SUBSCRIPTION_PLANS[plan]) {
      return res.status(400).json({ message: 'Invalid subscription plan' });
    }

    const user = await User.findByPk(req.user.id, { attributes: ['id', 'userType', 'stripeSubscriptionId'] });
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.userType === 'streamer' || user.userType === 'talent') {
      return res.status(403).json({ message: 'Streamers do not need subscriptions' });
    }

    // If changing plan: cancel existing Stripe subscription so user is not double-charged
    if (user.stripeSubscriptionId) {
      try {
        await stripe.subscriptions.cancel(user.stripeSubscriptionId);
      } catch (err) {
        console.warn('Cancel existing subscription (change plan):', err.message);
      }
    }

    const planDetails = SUBSCRIPTION_PLANS[plan];
    const settings = await getCreditSettings();
    const packs = settings.subscriptionPacks || [];
    const packConfig = packs.find((p) => p.plan === plan);
    const priceUsd = packConfig?.price != null ? parseFloat(String(packConfig.price).replace(/[^0-9.]/g, '')) : planDetails.price;
    const amountCents = Math.round((priceUsd || 0) * 100);
    if (amountCents < 50) {
      return res.status(400).json({ message: 'Invalid price for this plan' });
    }

    const credits = getCreditsForPlan(plan, packConfig);
    const displayLabel = packConfig?.creditsLabel?.trim() || `${credits} Credits/Mo`;
    const priceId = await getOrCreateStripeSubscriptionPrice(plan, displayLabel, credits, amountCents);
    const safeReturnPath =
      typeof returnPath === 'string' && returnPath.startsWith('/') && !returnPath.startsWith('//')
        ? returnPath
        : '/dashboard';
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      success_url: buildStripeCheckoutRedirectUrl(req, {
        returnPath: safeReturnPath,
        flow: 'upgrade',
        status: 'success',
      }),
      cancel_url: buildStripeCheckoutRedirectUrl(req, {
        returnPath: safeReturnPath,
        flow: 'upgrade',
        status: 'cancelled',
      }),
      client_reference_id: String(req.user.id),
      metadata: {
        userId: String(req.user.id),
        plan,
        credits: String(credits),
      },
      subscription_data: {
        metadata: {
          userId: String(req.user.id),
          plan,
          credits: String(credits),
        },
      },
    });

    console.info('[Stripe] Subscription checkout session created', {
      userId: req.user.id,
      sessionId: session.id,
      plan,
      credits,
      successUrl: session.success_url,
    });

    res.json({ url: session.url, sessionId: session.id, successUrl: session.success_url });
  } catch (error) {
    console.error('Create checkout session error:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// @route   POST /api/credits/confirm-payment
// @desc    After Stripe redirect: verify session, store subscription/customer ids (for recurring), grant first month.
// @access  Private
router.post('/confirm-payment', protect, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ message: 'Stripe is not configured' });
    }
    const { session_id: sessionId } = req.body;
    console.info('[Stripe] Confirm subscription payment request', {
      userId: req.user.id,
      sessionId,
    });
    if (!sessionId) {
      return res.status(400).json({ message: 'Missing session_id' });
    }
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription'] });
    if (session.payment_status !== 'paid') {
      return res.status(400).json({ message: 'Payment not completed' });
    }
    const userId = session.metadata?.userId || session.client_reference_id;
    if (String(userId) !== String(req.user.id)) {
      return res.status(403).json({ message: 'Session does not belong to this user' });
    }
    const plan = session.metadata?.plan;
    if (!plan || !SUBSCRIPTION_PLANS[plan]) {
      return res.status(400).json({ message: 'Invalid session plan' });
    }
    const creditsOverride = session.metadata?.credits ? parseInt(session.metadata.credits, 10) : undefined;
    const fulfilled = await SystemSetting.findByPk('stripe.fulfilled_sessions');
    const ids = (fulfilled?.value && fulfilled.value.sessionIds) || [];
    if (ids.includes(sessionId)) {
      const updated = await User.findByPk(req.user.id, { attributes: ['credits', 'subscriptionPlan'] });
      return res.json({ message: 'Already applied', subscriptionPlan: updated?.subscriptionPlan, totalCredits: updated?.credits ?? 0 });
    }
    await grantSubscription(req.user.id, plan, creditsOverride);
    // Store Stripe subscription & customer so we can cancel later and so webhooks can find user for renewals
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (subscriptionId || customerId) {
      await User.update(
        {
          ...(subscriptionId && { stripeSubscriptionId: subscriptionId }),
          ...(customerId && { stripeCustomerId: customerId }),
        },
        { where: { id: req.user.id } }
      );
    }
    await SystemSetting.upsert({
      key: 'stripe.fulfilled_sessions',
      value: { sessionIds: [...ids.slice(-999), sessionId] },
    });
    const updated = await User.findByPk(req.user.id, { attributes: ['credits', 'subscriptionPlan'] });
    console.info('[Stripe] Subscription payment success', {
      userId: req.user.id,
      sessionId,
      plan,
      subscriptionPlan: updated?.subscriptionPlan,
      totalCredits: updated?.credits ?? 0,
    });
    res.json({
      message: 'Subscription activated',
      subscriptionPlan: updated.subscriptionPlan,
      totalCredits: updated.credits ?? 0,
    });
  } catch (error) {
    console.error('Confirm payment error:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// @route   POST /api/credits/confirm-refill-payment
// @desc    After Stripe redirect: verify session with Stripe and add one-time refill credits (no subscription)
// @access  Private
router.post('/confirm-refill-payment', protect, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ message: 'Stripe is not configured' });
    }
    const { session_id: sessionId } = req.body;
    console.info('[Stripe] Confirm refill payment request', {
      userId: req.user.id,
      sessionId,
    });
    if (!sessionId) {
      return res.status(400).json({ message: 'Missing session_id' });
    }
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== 'paid') {
      return res.status(400).json({ message: 'Payment not completed' });
    }
    const userId = session.metadata?.userId || session.client_reference_id;
    if (String(userId) !== String(req.user.id)) {
      return res.status(403).json({ message: 'Session does not belong to this user' });
    }
    if (session.metadata?.type !== 'refill') {
      return res.status(400).json({ message: 'Not a refill session' });
    }
    const credits = session.metadata?.credits ? parseInt(session.metadata.credits, 10) : 0;
    if (!credits || credits <= 0) {
      return res.status(400).json({ message: 'Invalid credits in session' });
    }

    const fulfilled = await SystemSetting.findByPk('stripe.refill_fulfilled_sessions');
    const ids = (fulfilled?.value && fulfilled.value.sessionIds) || [];
    if (ids.includes(sessionId)) {
      const updated = await User.findByPk(req.user.id, { attributes: ['credits'] });
      return res.json({
        message: 'Already applied',
        totalCredits: updated?.credits ?? 0,
        creditsAdded: 0,
      });
    }

    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const newCredits = (user.credits || 0) + credits;
    await user.update({ credits: newCredits });
    await CreditTransaction.create({
      userId: req.user.id,
      type: 'purchase',
      amount: credits,
      description: 'Credit refill via Stripe',
      relatedTo: 'other',
    });
    await SystemSetting.upsert({
      key: 'stripe.refill_fulfilled_sessions',
      value: { sessionIds: [...ids.slice(-999), sessionId] },
    });

    console.info('[Stripe] Refill payment success', {
      userId: req.user.id,
      sessionId,
      creditsAdded: credits,
      totalCredits: newCredits,
    });

    res.json({
      message: 'Refill credits added',
      creditsAdded: credits,
      totalCredits: newCredits,
    });
  } catch (error) {
    console.error('Confirm refill payment error:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
});

// @route   POST /api/credits/subscribe
// @desc    Subscribe to a plan. When Stripe is configured, credits are only granted via Stripe webhook after payment – this endpoint does nothing.
// @access  Private
router.post('/subscribe', protect, async (req, res) => {
  try {
    if (stripe) {
      return res.status(400).json({
        message: 'Subscription requires payment. Please use the upgrade flow to complete payment with Stripe.',
      });
    }
    const { plan } = req.body;
    if (!SUBSCRIPTION_PLANS[plan]) {
      return res.status(400).json({ message: 'Invalid subscription plan' });
    }
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.userType === 'streamer' || user.userType === 'talent') {
      return res.status(403).json({ message: 'Streamers do not need subscriptions' });
    }
    const settings = await getCreditSettings();
    const packs = settings.subscriptionPacks || [];
    const packConfig = packs.find((p) => p.plan === plan);
    const creditsOverride = getCreditsForPlan(plan, packConfig);
    const planDetails = await grantSubscription(req.user.id, plan, creditsOverride);
    if (!planDetails) return res.status(500).json({ message: 'Failed to grant subscription' });
    const updated = await User.findByPk(req.user.id, { attributes: ['credits', 'subscriptionPlan'] });
    res.json({
      message: 'Subscription activated',
      subscriptionPlan: updated.subscriptionPlan,
      creditsAdded: planDetails.credits,
      totalCredits: updated.credits ?? 0,
    });
  } catch (error) {
    console.error('Subscribe error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Stripe webhook handler (must be used with express.raw for body). Export for use in server.js.
// Handles: checkout.session.completed (store ids + grant first month if not from confirm-payment),
//          invoice.paid (subscription_cycle = grant monthly credits), customer.subscription.deleted (set plan free).
export async function handleStripeWebhook(req, res) {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).send('Stripe webhook not configured');
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Recurring: subscription cancelled – set user plan to free
  if (event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object;
    const subId = subscription.id;
    try {
      const user = await User.findOne({ where: { stripeSubscriptionId: subId } });
      if (user) {
        await user.update({
          subscriptionPlan: 'free',
          monthlyCreditRefill: 0,
          subscriptionExpires: null,
          subscriptionCancelledAt: new Date(),
          subscriptionEndsAt: user.subscriptionExpires || null, // keep ending date for CRM
          stripeSubscriptionId: null,
          stripeCustomerId: null,
        });
        console.log(`Stripe: subscription cancelled for user ${user.id}`);
      }
    } catch (err) {
      console.error('Stripe webhook subscription.deleted error:', err);
      return res.status(500).json({ received: false });
    }
    return res.json({ received: true });
  }

  // Recurring: monthly invoice paid – grant credits for this billing cycle
  if (event.type === 'invoice.paid') {
    const invoice = event.data.object;
    if (invoice.billing_reason !== 'subscription_cycle') {
      return res.json({ received: true }); // first payment handled by confirm-payment
    }
    const subId = invoice.subscription;
    if (!subId) return res.json({ received: true });
    try {
      const user = await User.findOne({ where: { stripeSubscriptionId: subId } });
      if (!user || !user.subscriptionPlan || user.subscriptionPlan === 'free') {
        return res.json({ received: true });
      }
      const plan = user.subscriptionPlan;
      const planDetails = SUBSCRIPTION_PLANS[plan];
      const credits = (user.monthlyCreditRefill > 0 ? user.monthlyCreditRefill : planDetails?.credits) ?? 0;
      if (credits <= 0) return res.json({ received: true });
      const expires = new Date();
      expires.setMonth(expires.getMonth() + 1);
      await user.update({
        credits: (user.credits || 0) + credits,
        subscriptionExpires: expires,
      });
      await CreditTransaction.create({
        userId: user.id,
        type: 'subscription',
        amount: credits,
        description: `Subscription renewal: ${plan}`,
        relatedTo: 'subscription',
      });
      console.log(`Stripe: subscription renewal credits granted for user ${user.id} plan ${plan} (+${credits})`);
    } catch (err) {
      console.error('Stripe webhook invoice.paid error:', err);
      return res.status(500).json({ received: false });
    }
    return res.json({ received: true });
  }

  // Checkout completed (subscription): store subscription/customer on user, grant first month if not already done
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const userId = session.metadata?.userId || session.client_reference_id;
    const plan = session.metadata?.plan;
    if (!userId || !plan || !SUBSCRIPTION_PLANS[plan]) {
      console.error('Stripe webhook: missing or invalid metadata');
      return res.status(400).json({ received: false });
    }
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
    try {
      const user = await User.findByPk(userId);
      if (user && (subscriptionId || customerId)) {
        await user.update({
          ...(subscriptionId && { stripeSubscriptionId: subscriptionId }),
          ...(customerId && { stripeCustomerId: customerId }),
        });
      }
      const fulfilled = await SystemSetting.findByPk('stripe.fulfilled_sessions');
      const ids = (fulfilled?.value && fulfilled.value.sessionIds) || [];
      if (!ids.includes(session.id)) {
        const creditsOverride = session.metadata?.credits ? parseInt(session.metadata.credits, 10) : undefined;
        await grantSubscription(userId, plan, creditsOverride);
        await SystemSetting.upsert({
          key: 'stripe.fulfilled_sessions',
          value: { sessionIds: [...ids.slice(-999), session.id] },
        });
        console.log(`Stripe: subscription granted for user ${userId} plan ${plan}`);
      }
    } catch (err) {
      console.error('Stripe webhook grant error:', err);
      return res.status(500).json({ received: false });
    }
    return res.json({ received: true });
  }

  res.json({ received: true });
}

// @route   POST /api/credits/cancel-subscription
// @desc    Cancel subscription (Stripe recurring + local state)
// @access  Private
router.post('/cancel-subscription', protect, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const { cancelUserSubscription } = await import('../utils/cancelUserSubscription.js');
    await cancelUserSubscription(user, { keepCredits: true });
    res.json({ message: 'Subscription cancelled' });
  } catch (error) {
    console.error('Cancel subscription error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// @route   POST /api/credits/purchase
// @desc    Purchase credits directly (or refill pack: amount = credits to add)
// @access  Private
router.post('/purchase', protect, async (req, res) => {
  try {
    const amount = parseInt(req.body.amount, 10);
    const paymentMethod = req.body.paymentMethod || 'refill';

    if (!amount || amount <= 0) {
      return res.status(400).json({ message: 'Invalid amount' });
    }

    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Block streamers/talents from using direct credit purchase/refill
    if (user.userType === 'streamer' || user.userType === 'talent') {
      return res.status(403).json({ message: 'Streamers cannot purchase credits' });
    }
    const newCredits = (user.credits || 0) + amount;
    await user.update({ credits: newCredits });

    await CreditTransaction.create({
      userId: req.user.id,
      type: 'purchase',
      amount,
      description: `Credit purchase via ${paymentMethod}`,
      relatedTo: 'other',
    });

    res.json({
      message: 'Credits purchased',
      creditsAdded: amount,
      totalCredits: newCredits,
    });
  } catch (error) {
    console.error('Purchase credits error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;













