import Stripe from 'stripe';

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' })
  : null;

/**
 * Cancel Stripe recurring subscription (if any) and clear local subscription fields.
 * Safe to call when user has no Stripe id or Stripe is not configured.
 */
export async function cancelUserSubscription(user, { keepCredits = true } = {}) {
  if (!user) return { cancelledStripe: false };

  let cancelledStripe = false;
  if (user.stripeSubscriptionId && stripe) {
    try {
      await stripe.subscriptions.cancel(user.stripeSubscriptionId);
      cancelledStripe = true;
    } catch (err) {
      console.error(
        'cancelUserSubscription Stripe error:',
        err?.message || err
      );
    }
  }

  const updates = {
    subscriptionPlan: 'free',
    monthlyCreditRefill: 0,
    subscriptionExpires: null,
    subscriptionCancelledAt: new Date(),
    subscriptionEndsAt: user.subscriptionExpires || user.subscriptionEndsAt || null,
    stripeSubscriptionId: null,
    stripeCustomerId: null,
  };

  if (!keepCredits) {
    updates.credits = 0;
  }

  await user.update(updates);
  return { cancelledStripe };
}
