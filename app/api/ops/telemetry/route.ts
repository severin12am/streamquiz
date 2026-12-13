// ============================================================
// GET /api/ops/telemetry?range=30  (or ?check=1 to verify secret only)
// Private ops stats. Requires OPS_DASHBOARD_SECRET via header
// X-Ops-Dashboard-Secret or Authorization: Bearer …
// ============================================================

import { NextRequest, NextResponse } from 'next/server';
import {
  authorizeOpsDashboard,
  isOpsDashboardConfigured,
} from '@/lib/ops-dashboard-auth';
import { enforce, rateLimitHeaders } from '@/lib/rate-limit';
import { isAdminConfigured } from '@/lib/supabase-admin';
import {
  buildTelemetryDashboardStats,
  type DashboardRangeDays,
} from '@/lib/telemetry-dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const rl = enforce(req, { name: 'ops-telemetry', limit: 30, windowMs: 60_000 });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: rateLimitHeaders(rl) },
    );
  }

  if (!isOpsDashboardConfigured()) {
    return NextResponse.json(
      { error: 'Ops dashboard not configured' },
      { status: 404, headers: rateLimitHeaders(rl) },
    );
  }
  if (!authorizeOpsDashboard(req)) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: rateLimitHeaders(rl) },
    );
  }

  // Lightweight secret-verification mode for /ops/studio (no DB scan needed).
  if (req.nextUrl.searchParams.get('check') === '1') {
    return NextResponse.json(
      { ok: true },
      { headers: { 'Cache-Control': 'no-store', ...rateLimitHeaders(rl) } },
    );
  }

  if (!isAdminConfigured) {
    return NextResponse.json(
      { error: 'SUPABASE_SERVICE_ROLE_KEY is not configured in this environment' },
      { status: 503, headers: rateLimitHeaders(rl) },
    );
  }

  const raw = req.nextUrl.searchParams.get('range') ?? '30';
  const rangeDays = (raw === '7' || raw === '30' || raw === '90' ? Number(raw) : 30) as DashboardRangeDays;

  try {
    const stats = await buildTelemetryDashboardStats(rangeDays);
    return NextResponse.json(stats, {
      headers: { 'Cache-Control': 'no-store', ...rateLimitHeaders(rl) },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load telemetry';
    console.error('[ops/telemetry] Failed:', message);
    const missingTable = /telemetry_events|schema cache|does not exist/i.test(message);
    return NextResponse.json(
      {
        error: 'Failed to load telemetry',
        hint: missingTable
          ? 'Run supabase/migration-v14-telemetry.sql once in the Supabase SQL Editor.'
          : undefined,
      },
      { status: 500, headers: rateLimitHeaders(rl) },
    );
  }
}
