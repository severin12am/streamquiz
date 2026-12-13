// ============================================================
// API Route: GET /api/time
//
// Same-origin millisecond clock endpoint used by lib/supabase.ts
// `syncServerClock()`. Replaces the old cross-origin HEAD request to
// Supabase PostgREST whose `Date` header was hidden by CORS in browsers.
// ============================================================

import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json(
    { now: Date.now() },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      },
    },
  );
}
