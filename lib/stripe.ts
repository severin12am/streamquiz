// ============================================================
// WhoSmarter — Stripe client (SERVER ONLY)
//
// Lazily-created singleton, same pattern as lib/supabase-admin.ts.
//
// ⚠️ NEVER import this from a client component. STRIPE_SECRET_KEY has
//    full (or restricted-key) access to the merchant account.
//
// SET UP (.env.local + host env vars):
//   STRIPE_SECRET_KEY=rk_test_...   (rk_live_... in production)
//
// IP RESTRICTION NOTE:
//   The merchant provider locked the secret key to four fixed AWS IPs,
//   but Netlify functions egress from dynamic IPs. If Stripe rejects
//   requests because of that, set STRIPE_HTTP_PROXY to a static-IP
//   HTTPS proxy (e.g. http://user:pass@proxy-host:port) and all Stripe
//   API calls will be routed through it — no code changes needed.
// ============================================================

import Stripe from 'stripe';
import { HttpsProxyAgent } from 'https-proxy-agent';

let stripe: Stripe | null = null;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) {
    throw new Error(
      'Stripe is not configured. Set STRIPE_SECRET_KEY in your environment.',
    );
  }
  if (!stripe) {
    const proxy = process.env.STRIPE_HTTP_PROXY?.trim();
    stripe = new Stripe(key, {
      // Netlify functions are short-lived; keep retries snappy.
      maxNetworkRetries: 2,
      timeout: 20_000,
      ...(proxy ? { httpAgent: new HttpsProxyAgent(proxy) } : {}),
    });
  }
  return stripe;
}

export const isStripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY);

/**
 * True when a Stripe error means the referenced customer/subscription id
 * doesn't exist under the CURRENT key's mode — typically a customer id that
 * was created under a TEST key and cached in our DB, then the account
 * switched STRIPE_SECRET_KEY to LIVE (or vice-versa). Callers should treat
 * this the same as "no Stripe customer on file" and self-heal (clear the
 * stale id) instead of surfacing a raw 500.
 */
export function isStaleModeCustomerError(err: unknown): boolean {
  if (!(err instanceof Stripe.errors.StripeError)) return false;
  return (
    err.code === 'resource_missing' &&
    typeof err.message === 'string' &&
    (err.message.includes('a similar object exists in') ||
      err.message.includes('No such customer'))
  );
}

export function isDeletedStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): boolean {
  return Boolean((customer as { deleted?: boolean }).deleted);
}

/**
 * Trusted origin for Stripe Checkout/Portal redirect URLs.
 * Never trusts an arbitrary Host header in production if NEXT_PUBLIC_SITE_URL is unset.
 */
export function trustedSiteOrigin(req: Request): string {
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  try {
    const parsed = new URL(req.url);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return parsed.origin;
    }
  } catch {
    // Fall through to canonical production origin.
  }
  return 'https://whosmarter.com';
}
