// ============================================================
// API Route: POST /api/stripe/webhook
//
// Receives Stripe events and keeps `web_subscriptions` in sync. This is
// the ONLY writer of subscription state after checkout; the quota path
// reads the cached tier from the table (no Stripe call per create).
//
// Handled events (register these with the merchant provider):
//   • checkout.session.completed   — payment done, activate the tier
//   • customer.subscription.updated — renewals, plan changes, cancellations scheduled
//   • customer.subscription.deleted — subscription fully ended
//   • invoice.payment_failed        — mark past_due (grace until period end)
//
// Signature verification uses STRIPE_WEBHOOK_SECRET (whsec_...). The raw
// request body is required — do not parse JSON before verifying.
// ============================================================

import { after, NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getStripe } from '@/lib/stripe';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { PLANS } from '@/lib/billing-plans';
import {
  getWebSubscription,
  isActiveStatus,
  isEntitledStatus,
  periodEndIsoFromSubscription,
  planFromStripeSubscription,
  tierFromSubscription,
  upsertWebSubscription,
} from '@/lib/web-subscriptions';
import { sendSubscriptionActivatedEmail } from '@/lib/email';
import { insertTelemetryEvent } from '@/lib/telemetry-server';

export const dynamic = 'force-dynamic';

// In-memory fallback dedup when `stripe_webhook_events` table isn't created yet.
const seenEventsFallback = new Set<string>();
const MAX_FALLBACK_EVENTS = 2_000;

async function claimWebhookEvent(
  admin: SupabaseClient,
  eventId: string,
): Promise<{ claimed: boolean; persistedInDb: boolean }> {
  try {
    const { error } = await admin
      .from('stripe_webhook_events')
      .insert({ event_id: eventId });
    if (!error) return { claimed: true, persistedInDb: true };
    if (error.code === '23505') return { claimed: false, persistedInDb: true };
    // Missing table before v20 migration is applied → fall back to in-memory set.
    if (error.code === '42P01' || error.code === 'PGRST205') {
      if (seenEventsFallback.has(eventId)) return { claimed: false, persistedInDb: false };
      if (seenEventsFallback.size >= MAX_FALLBACK_EVENTS) {
        const first = seenEventsFallback.values().next().value;
        if (first !== undefined) seenEventsFallback.delete(first);
      }
      seenEventsFallback.add(eventId);
      return { claimed: true, persistedInDb: false };
    }
    throw error;
  } catch (err) {
    console.warn('[stripe/webhook] Idempotency table check failed, proceeding:', err);
    if (seenEventsFallback.has(eventId)) return { claimed: false, persistedInDb: false };
    seenEventsFallback.add(eventId);
    return { claimed: true, persistedInDb: false };
  }
}

async function releaseWebhookEvent(
  admin: SupabaseClient,
  eventId: string,
  persistedInDb: boolean,
): Promise<void> {
  seenEventsFallback.delete(eventId);
  if (!persistedInDb) return;
  try {
    await admin.from('stripe_webhook_events').delete().eq('event_id', eventId);
  } catch {
    // Best-effort cleanup so Stripe retry can reprocess on failure.
  }
}

function customerIdOf(sub: Stripe.Subscription): string | null {
  return typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? null;
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const parentSub = (
    invoice as unknown as {
      parent?: { subscription_details?: { subscription?: string | { id?: string } | null } | null };
      subscription?: string | { id?: string } | null;
    }
  ).parent?.subscription_details?.subscription;
  const legacySub = (invoice as unknown as { subscription?: string | { id?: string } | null })
    .subscription;
  const raw = parentSub ?? legacySub ?? null;
  if (typeof raw === 'string') return raw;
  return raw?.id ?? null;
}

async function userIdForCustomer(
  admin: SupabaseClient,
  customerId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from('web_subscriptions')
    .select('user_id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (error) throw error;
  return (data as { user_id: string } | null)?.user_id ?? null;
}

/** Write the subscription's current state into web_subscriptions. */
async function applySubscription(
  admin: SupabaseClient,
  sub: Stripe.Subscription,
  userIdHint?: string | null,
): Promise<boolean> {
  const customerId = customerIdOf(sub);
  let userId = sub.metadata?.whosmarter_user_id || userIdHint || null;
  if (!userId && customerId) userId = await userIdForCustomer(admin, customerId);
  if (!userId) {
    console.error('[stripe/webhook] No user for subscription', sub.id);
    return false;
  }

  // Protect a newer active subscription from being overwritten by a late
  // update/deletion of an older/test subscription on the same customer.
  const existing = await getWebSubscription(admin, userId);
  if (
    existing?.stripe_subscription_id &&
    existing.stripe_subscription_id !== sub.id &&
    tierFromSubscription(existing) !== 'free' &&
    !isEntitledStatus(sub.status)
  ) {
    console.warn(
      `[stripe/webhook] Ignoring ${sub.status} for older sub ${sub.id}; active sub is ${existing.stripe_subscription_id}`,
    );
    return false;
  }

  const plan = planFromStripeSubscription(sub);
  await upsertWebSubscription(admin, {
    user_id: userId,
    stripe_customer_id: customerId,
    stripe_subscription_id: sub.id,
    // Keep the plan on record even while canceled/past_due; the effective
    // tier is computed from status + period end (lib/web-subscriptions.ts).
    tier: plan ?? 'free',
    status: sub.status,
    current_period_end: periodEndIsoFromSubscription(sub),
  });
  return true;
}

export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error('[stripe/webhook] STRIPE_WEBHOOK_SECRET is not set');
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 });
  }

  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  }

  const stripe = getStripe();
  let event: Stripe.Event;
  try {
    const rawBody = await req.text();
    event = await stripe.webhooks.constructEventAsync(rawBody, signature, secret);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[stripe/webhook] Signature verification failed:', message);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const claim = await claimWebhookEvent(admin, event.id);
  if (!claim.claimed) {
    return NextResponse.json({ received: true, duplicate: true });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode !== 'subscription' || !session.subscription) break;
        const subId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription.id;
        const sub = await stripe.subscriptions.retrieve(subId);
        await applySubscription(
          admin,
          sub,
          session.client_reference_id ?? session.metadata?.whosmarter_user_id,
        );

        // Only send activation email + telemetry if the subscription is actually
        // active/trialing (not incomplete/unpaid awaiting 3DS/bank confirmation).
        if (isActiveStatus(sub.status)) {
          const email = session.customer_details?.email ?? session.customer_email;
          const paidPlan = planFromStripeSubscription(sub);
          if (email) {
            await sendSubscriptionActivatedEmail(email, paidPlan ? PLANS[paidPlan].name : null);
          }
          after(() =>
            insertTelemetryEvent({
              event: 'checkout_completed',
              platform: 'web',
              status: paidPlan ?? 'unknown',
            }),
          );
        }
        break;
      }

      case 'customer.subscription.updated': {
        await applySubscription(admin, event.data.object);
        break;
      }

      case 'customer.subscription.deleted': {
        const applied = await applySubscription(admin, event.data.object);
        if (applied) {
          after(() =>
            insertTelemetryEvent({
              event: 'billing_canceled',
              platform: 'web',
              status: 'canceled',
            }),
          );
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        // Initial checkout failure (`subscription_create`) must NEVER flip an
        // unpaid/incomplete row into `past_due` (which grants a paid grace tier).
        if (invoice.billing_reason === 'subscription_create') break;

        const customerId =
          typeof invoice.customer === 'string'
            ? invoice.customer
            : invoice.customer?.id ?? null;
        if (!customerId) break;
        const userId = await userIdForCustomer(admin, customerId);
        if (!userId) break;

        const subId = invoiceSubscriptionId(invoice);
        let q = admin
          .from('web_subscriptions')
          .update({ status: 'past_due', updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .in('status', ['active', 'trialing']);
        if (subId) q = q.eq('stripe_subscription_id', subId);
        const { error } = await q;
        if (error) throw error;
        after(() =>
          insertTelemetryEvent({
            event: 'billing_failed',
            platform: 'web',
            status: 'past_due',
          }),
        );
        break;
      }

      default:
        // Unsubscribed event type — acknowledge and ignore.
        break;
    }
  } catch (err) {
    await releaseWebhookEvent(admin, event.id, claim.persistedInDb);
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[stripe/webhook] Failed to handle ${event.type}:`, message);
    // Non-2xx → Stripe retries with backoff, which is what we want here.
    return NextResponse.json({ error: 'Handler failed' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
