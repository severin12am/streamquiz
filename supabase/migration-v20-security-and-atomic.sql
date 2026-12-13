-- ============================================================
-- WhoSmarter — Migration v20: security hardening & atomic RPCs
-- ============================================================
-- Run this ONCE in your Supabase SQL Editor. Safe to re-run (idempotent).
--
-- WHAT THIS FIXES:
--   1. Private `game_sources` table (service-role only) for PDF excerpts so
--      uploaded PDF text is never exposed via `games_select` RLS. Migrates
--      existing non-null `games.source_text` rows and clears `games.source_text`.
--   2. `stripe_webhook_events` table (service-role only) for idempotent
--      Stripe webhook processing (prevents duplicate emails/telemetry).
--   3. Atomic `consume_create_quota` and `refund_create_quota` RPCs
--      (row-locked via FOR UPDATE; service-role execute only).
--   4. Host/slot integrity on `players` so guests cannot insert a second
--      `role = 'host'` row on slots 1..5.
--   5. Revokes public/anon/authenticated EXECUTE on `cleanup_old_games()`
--      and prunes old `stripe_webhook_events`.
-- ============================================================

-- -------------------------------------------------------
-- 1. Private PDF source storage (service role only)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS game_sources (
  game_id     UUID PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  source_text TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE game_sources ENABLE ROW LEVEL SECURITY;
-- No anon/authenticated policies: service role only.

COMMENT ON TABLE game_sources IS
  'Extracted PDF document excerpts for quiz rematches. Service role only (never exposed to browser clients).';

-- Migrate any existing games.source_text rows into game_sources and clear public column.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'games' AND column_name = 'source_text'
  ) THEN
    INSERT INTO game_sources (game_id, source_text)
    SELECT id, source_text
    FROM games
    WHERE source_text IS NOT NULL AND btrim(source_text) <> ''
    ON CONFLICT (game_id) DO NOTHING;

    IF EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = 'games_lock_setup_columns_trg' AND tgrelid = 'public.games'::regclass
    ) THEN
      ALTER TABLE games DISABLE TRIGGER games_lock_setup_columns_trg;
      UPDATE games SET source_text = NULL WHERE source_text IS NOT NULL;
      ALTER TABLE games ENABLE TRIGGER games_lock_setup_columns_trg;
    ELSE
      UPDATE games SET source_text = NULL WHERE source_text IS NOT NULL;
    END IF;
  END IF;
END $$;

-- -------------------------------------------------------
-- 2. Stripe webhook idempotency table (service role only)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id   TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS stripe_webhook_events_created_at_idx
  ON stripe_webhook_events (created_at DESC);

ALTER TABLE stripe_webhook_events ENABLE ROW LEVEL SECURITY;
-- No anon/authenticated policies: service role only.

-- -------------------------------------------------------
-- 3. Atomic creator quota RPCs (service role only)
-- -------------------------------------------------------
CREATE OR REPLACE FUNCTION consume_create_quota(
  p_quota_key TEXT,
  p_month_key TEXT,
  p_is_paid   BOOLEAN,
  p_limit     INTEGER
)
RETURNS TABLE(allowed BOOLEAN, used INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row creator_quota%ROWTYPE;
  v_next INTEGER;
BEGIN
  INSERT INTO creator_quota (quota_key, free_used, monthly_used, month_key, updated_at)
  VALUES (p_quota_key, 0, 0, p_month_key, NOW())
  ON CONFLICT (quota_key) DO NOTHING;

  SELECT * INTO v_row
  FROM creator_quota
  WHERE quota_key = p_quota_key
  FOR UPDATE;

  IF p_is_paid THEN
    IF v_row.month_key <> p_month_key THEN
      v_row.monthly_used := 0;
      v_row.month_key := p_month_key;
    END IF;
    IF v_row.monthly_used >= p_limit THEN
      RETURN QUERY SELECT FALSE, v_row.monthly_used;
      RETURN;
    END IF;
    v_next := v_row.monthly_used + 1;
    UPDATE creator_quota
    SET monthly_used = v_next,
        month_key    = p_month_key,
        updated_at   = NOW()
    WHERE quota_key = p_quota_key;
    RETURN QUERY SELECT TRUE, v_next;
  ELSE
    IF v_row.free_used >= p_limit THEN
      RETURN QUERY SELECT FALSE, v_row.free_used;
      RETURN;
    END IF;
    v_next := v_row.free_used + 1;
    UPDATE creator_quota
    SET free_used  = v_next,
        month_key  = p_month_key,
        monthly_used = CASE WHEN v_row.month_key = p_month_key THEN v_row.monthly_used ELSE 0 END,
        updated_at = NOW()
    WHERE quota_key = p_quota_key;
    RETURN QUERY SELECT TRUE, v_next;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION consume_create_quota(TEXT, TEXT, BOOLEAN, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION consume_create_quota(TEXT, TEXT, BOOLEAN, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION refund_create_quota(
  p_quota_key TEXT,
  p_month_key TEXT,
  p_is_paid   BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row creator_quota%ROWTYPE;
BEGIN
  SELECT * INTO v_row
  FROM creator_quota
  WHERE quota_key = p_quota_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF p_is_paid THEN
    IF v_row.month_key = p_month_key AND v_row.monthly_used > 0 THEN
      UPDATE creator_quota
      SET monthly_used = GREATEST(0, v_row.monthly_used - 1),
          updated_at   = NOW()
      WHERE quota_key = p_quota_key;
    END IF;
  ELSE
    IF v_row.free_used > 0 THEN
      UPDATE creator_quota
      SET free_used  = GREATEST(0, v_row.free_used - 1),
          updated_at = NOW()
      WHERE quota_key = p_quota_key;
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION refund_create_quota(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION refund_create_quota(TEXT, TEXT, BOOLEAN) TO service_role;

-- -------------------------------------------------------
-- 4. Players host/slot integrity (prevents multi-host DoS)
-- -------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'players_role_slot_check' AND conrelid = 'public.players'::regclass
  ) THEN
    -- NOT VALID enforces on all new inserts/updates without failing on any legacy row.
    ALTER TABLE players
      ADD CONSTRAINT players_role_slot_check
      CHECK ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
      NOT VALID;
  END IF;
END $$;

DROP POLICY IF EXISTS "players_insert" ON players;
CREATE POLICY "players_insert" ON players FOR INSERT
  WITH CHECK (
    ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
    AND char_length(name) BETWEEN 1 AND 40
    AND score = 0
  );

DROP POLICY IF EXISTS "players_update" ON players;
CREATE POLICY "players_update" ON players FOR UPDATE
  USING (true)
  WITH CHECK (
    ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
    AND char_length(name) BETWEEN 1 AND 40
  );

-- -------------------------------------------------------
-- 5. Lock down SECURITY DEFINER cleanup_old_games() RPC
-- -------------------------------------------------------
CREATE OR REPLACE FUNCTION cleanup_old_games()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM games
  WHERE created_at < NOW() - INTERVAL '24 hours'
     OR (status = 'ended' AND created_at < NOW() - INTERVAL '3 hours');
  GET DIAGNOSTICS removed = ROW_COUNT;

  -- Prune Stripe webhook dedup IDs older than 30 days.
  DELETE FROM stripe_webhook_events
  WHERE created_at < NOW() - INTERVAL '30 days';

  -- Keep v14 90-day product telemetry retention intact.
  IF to_regclass('public.telemetry_events') IS NOT NULL THEN
    DELETE FROM telemetry_events
    WHERE created_at < NOW() - INTERVAL '90 days';
  END IF;

  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION cleanup_old_games() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cleanup_old_games() TO service_role;
