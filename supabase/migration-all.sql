-- ============================================================
-- WhoSmarter — RUN-ALL catch-up migration (v1 through v20, idempotent)
-- ============================================================
-- Safe to run multiple times on any existing WhoSmarter database.
-- Brings `games`, `players`, `game_bans`, `telemetry_events`,
-- `creator_quota`, `web_subscriptions`, `game_sources`,
-- `stripe_webhook_events`, constraints, triggers, RLS, and atomic RPCs
-- fully up to date with schema.sql (v20).
-- ============================================================

-- ---- games columns & constraints (v2..v19) ----
ALTER TABLE games ADD COLUMN IF NOT EXISTS answer_correct  BOOLEAN     DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS mc_answer_index INTEGER     DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS phase_deadline  TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS is_steal        BOOLEAN     DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS first_answerer  TEXT        DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS streak_host     INTEGER     DEFAULT 0;
ALTER TABLE games ADD COLUMN IF NOT EXISTS streak_player   INTEGER     DEFAULT 0;
ALTER TABLE games ADD COLUMN IF NOT EXISTS last_points     INTEGER     DEFAULT 0;
ALTER TABLE games ADD COLUMN IF NOT EXISTS last_scorer     TEXT        DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS game_mode       TEXT        DEFAULT 'regular';
ALTER TABLE games ADD COLUMN IF NOT EXISTS host_mc_index   INTEGER     DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS player_mc_index INTEGER     DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS rematch_host    BOOLEAN     DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS rematch_player  BOOLEAN     DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS host_transcript   TEXT      DEFAULT '';
ALTER TABLE games ADD COLUMN IF NOT EXISTS player_transcript TEXT      DEFAULT '';
ALTER TABLE games ADD COLUMN IF NOT EXISTS host_correct      BOOLEAN   DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS player_correct    BOOLEAN   DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS host_done         BOOLEAN   DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS player_done       BOOLEAN   DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS cameras_enabled   BOOLEAN   DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS host_user_id      UUID      DEFAULT NULL;
ALTER TABLE games ADD COLUMN IF NOT EXISTS is_public         BOOLEAN   NOT NULL DEFAULT FALSE;
ALTER TABLE games ADD COLUMN IF NOT EXISTS answer_seconds    INTEGER   NOT NULL DEFAULT 20;
ALTER TABLE games ADD COLUMN IF NOT EXISTS source_text       TEXT      DEFAULT NULL;

ALTER TABLE games DROP CONSTRAINT IF EXISTS games_game_mode_check;
ALTER TABLE games ADD CONSTRAINT games_game_mode_check
  CHECK (game_mode IN ('regular', 'hardcore', 'think', 'classic'));

ALTER TABLE games DROP CONSTRAINT IF EXISTS games_num_questions_check;
ALTER TABLE games ADD CONSTRAINT games_num_questions_check
  CHECK (num_questions BETWEEN 3 AND 250);

ALTER TABLE games DROP CONSTRAINT IF EXISTS games_answer_seconds_check;
ALTER TABLE games ADD CONSTRAINT games_answer_seconds_check
  CHECK (answer_seconds BETWEEN 5 AND 30);

ALTER TABLE games DROP CONSTRAINT IF EXISTS games_phase_check;
ALTER TABLE games ADD CONSTRAINT games_phase_check
  CHECK (phase IN (
    'waiting','thinking','question','buzzing',
    'answering','checking','judging','result','ended'
  ));

CREATE INDEX IF NOT EXISTS games_created_at_idx ON games (created_at DESC);
CREATE INDEX IF NOT EXISTS games_public_waiting_idx
  ON games (created_at DESC)
  WHERE is_public = TRUE AND status = 'waiting';

-- ---- games RLS & immutable setup trigger (v11 + v15 + v17 + v19) ----
ALTER TABLE games ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow full anonymous access" ON games;
DROP POLICY IF EXISTS "games_select" ON games;
DROP POLICY IF EXISTS "games_update" ON games;
CREATE POLICY "games_select" ON games FOR SELECT USING (true);
CREATE POLICY "games_update" ON games FOR UPDATE USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION games_lock_setup_columns()
RETURNS TRIGGER AS $$
BEGIN
  IF  NEW.id              IS DISTINCT FROM OLD.id
   OR NEW.created_at      IS DISTINCT FROM OLD.created_at
   OR NEW.topic           IS DISTINCT FROM OLD.topic
   OR NEW.difficulty      IS DISTINCT FROM OLD.difficulty
   OR NEW.num_questions   IS DISTINCT FROM OLD.num_questions
   OR NEW.mc_mode         IS DISTINCT FROM OLD.mc_mode
   OR NEW.game_mode       IS DISTINCT FROM OLD.game_mode
   OR NEW.cameras_enabled IS DISTINCT FROM OLD.cameras_enabled
   OR NEW.host_user_id    IS DISTINCT FROM OLD.host_user_id
   OR NEW.answer_seconds  IS DISTINCT FROM OLD.answer_seconds
   OR NEW.source_text     IS DISTINCT FROM OLD.source_text
  THEN
    RAISE EXCEPTION 'Cannot modify immutable game setup columns';
  END IF;
  IF NEW.is_public IS DISTINCT FROM OLD.is_public THEN
    IF NOT (OLD.is_public = TRUE AND NEW.is_public = FALSE) THEN
      RAISE EXCEPTION 'Cannot modify is_public except to unlist (true → false)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS games_lock_setup_columns_trg ON games;
CREATE TRIGGER games_lock_setup_columns_trg
  BEFORE UPDATE ON games
  FOR EACH ROW EXECUTE FUNCTION games_lock_setup_columns();

-- ---- players table, RLS & triggers (v8 + v11 + v15 + v20) ----
CREATE TABLE IF NOT EXISTS players (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  game_id     UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  client_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('host', 'player')),
  slot        INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 5),
  score       INTEGER NOT NULL DEFAULT 0,
  mc_index    INTEGER DEFAULT NULL,
  transcript  TEXT NOT NULL DEFAULT '',
  correct     BOOLEAN DEFAULT NULL,
  done        BOOLEAN NOT NULL DEFAULT FALSE,
  answered_at TIMESTAMPTZ DEFAULT NULL,
  rematch     BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (game_id, slot),
  UNIQUE (game_id, client_id)
);

ALTER TABLE players ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ DEFAULT NULL;
CREATE INDEX IF NOT EXISTS players_game_id_idx ON players (game_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'players_role_slot_check' AND conrelid = 'public.players'::regclass
  ) THEN
    ALTER TABLE players
      ADD CONSTRAINT players_role_slot_check
      CHECK ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
      NOT VALID;
  END IF;
END $$;

ALTER TABLE players ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow full anonymous access to players" ON players;
DROP POLICY IF EXISTS "players_select" ON players;
DROP POLICY IF EXISTS "players_insert" ON players;
DROP POLICY IF EXISTS "players_update" ON players;
CREATE POLICY "players_select" ON players FOR SELECT USING (true);
CREATE POLICY "players_insert" ON players FOR INSERT
  WITH CHECK (
    ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
    AND char_length(name) BETWEEN 1 AND 40
    AND score = 0
  );
CREATE POLICY "players_update" ON players FOR UPDATE
  USING (true)
  WITH CHECK (
    ((role = 'host' AND slot = 0) OR (role = 'player' AND slot BETWEEN 1 AND 5))
    AND char_length(name) BETWEEN 1 AND 40
  );

CREATE OR REPLACE FUNCTION players_lock_identity_columns()
RETURNS TRIGGER AS $$
BEGIN
  IF  NEW.id         IS DISTINCT FROM OLD.id
   OR NEW.created_at IS DISTINCT FROM OLD.created_at
   OR NEW.game_id    IS DISTINCT FROM OLD.game_id
   OR NEW.client_id  IS DISTINCT FROM OLD.client_id
   OR NEW.slot       IS DISTINCT FROM OLD.slot
   OR NEW.role       IS DISTINCT FROM OLD.role
  THEN
    RAISE EXCEPTION 'Cannot modify immutable player columns';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS players_lock_identity_columns_trg ON players;
CREATE TRIGGER players_lock_identity_columns_trg
  BEFORE UPDATE ON players
  FOR EACH ROW EXECUTE FUNCTION players_lock_identity_columns();

-- ---- game_bans (v15) ----
CREATE TABLE IF NOT EXISTS game_bans (
  game_id              UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  client_id            TEXT NOT NULL,
  banned_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  banned_by_player_id  UUID NULL,
  PRIMARY KEY (game_id, client_id)
);
CREATE INDEX IF NOT EXISTS game_bans_game_id_idx ON game_bans (game_id);
ALTER TABLE game_bans ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION players_reject_banned()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM game_bans b
    WHERE b.game_id = NEW.game_id AND b.client_id = NEW.client_id
  ) THEN
    RAISE EXCEPTION 'banned_from_game' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS players_reject_banned_trg ON players;
CREATE TRIGGER players_reject_banned_trg
  BEFORE INSERT ON players
  FOR EACH ROW EXECUTE FUNCTION players_reject_banned();

-- ---- Realtime publication (idempotent) ----
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'games'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE games;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND tablename = 'players'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE players;
  END IF;
END $$;

-- ---- telemetry_events (v14) ----
CREATE TABLE IF NOT EXISTS telemetry_events (
  id           BIGSERIAL PRIMARY KEY,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event        TEXT NOT NULL,
  game_ref     TEXT,
  platform     TEXT,
  locale       TEXT,
  difficulty   TEXT,
  game_mode    TEXT,
  mc_mode      BOOLEAN,
  cameras_on   BOOLEAN,
  num_questions SMALLINT,
  player_count  SMALLINT,
  is_public    BOOLEAN,
  status       TEXT,
  webrtc_pairs_total     SMALLINT,
  webrtc_pairs_p2p       SMALLINT,
  webrtc_pairs_relay     SMALLINT,
  webrtc_pairs_failed    SMALLINT,
  relay_provider         TEXT,
  bytes_sent_total       BIGINT,
  bytes_recv_total       BIGINT,
  cameras_enabled_mesh   BOOLEAN,
  meta         JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS telemetry_events_created_at_idx ON telemetry_events (created_at DESC);
CREATE INDEX IF NOT EXISTS telemetry_events_event_idx ON telemetry_events (event, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS telemetry_game_created_uniq
  ON telemetry_events (game_ref)
  WHERE event = 'game_created' AND game_ref IS NOT NULL;
ALTER TABLE telemetry_events ENABLE ROW LEVEL SECURITY;

-- ---- creator_quota & web_subscriptions (v18) ----
CREATE TABLE IF NOT EXISTS creator_quota (
  quota_key    TEXT PRIMARY KEY,
  free_used    INTEGER NOT NULL DEFAULT 0,
  monthly_used INTEGER NOT NULL DEFAULT 0,
  month_key    TEXT NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE creator_quota ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS web_subscriptions (
  user_id                UUID PRIMARY KEY,
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT,
  tier                   TEXT NOT NULL DEFAULT 'free'
                           CHECK (tier IN ('free', 'basic', 'premium')),
  status                 TEXT NOT NULL DEFAULT 'none',
  current_period_end     TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS web_subscriptions_customer_idx
  ON web_subscriptions (stripe_customer_id);
ALTER TABLE web_subscriptions ENABLE ROW LEVEL SECURITY;

-- ---- v20: private game_sources, stripe_webhook_events, atomic RPCs, locked cleanup ----
CREATE TABLE IF NOT EXISTS game_sources (
  game_id     UUID PRIMARY KEY REFERENCES games(id) ON DELETE CASCADE,
  source_text TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE game_sources ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  INSERT INTO game_sources (game_id, source_text)
  SELECT id, source_text
  FROM games
  WHERE source_text IS NOT NULL AND btrim(source_text) <> ''
  ON CONFLICT (game_id) DO NOTHING;

  ALTER TABLE games DISABLE TRIGGER games_lock_setup_columns_trg;
  UPDATE games SET source_text = NULL WHERE source_text IS NOT NULL;
  ALTER TABLE games ENABLE TRIGGER games_lock_setup_columns_trg;
END $$;

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id   TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS stripe_webhook_events_created_at_idx
  ON stripe_webhook_events (created_at DESC);
ALTER TABLE stripe_webhook_events ENABLE ROW LEVEL SECURITY;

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

  SELECT * INTO v_row FROM creator_quota WHERE quota_key = p_quota_key FOR UPDATE;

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
    SET monthly_used = v_next, month_key = p_month_key, updated_at = NOW()
    WHERE quota_key = p_quota_key;
    RETURN QUERY SELECT TRUE, v_next;
  ELSE
    IF v_row.free_used >= p_limit THEN
      RETURN QUERY SELECT FALSE, v_row.free_used;
      RETURN;
    END IF;
    v_next := v_row.free_used + 1;
    UPDATE creator_quota
    SET free_used = v_next,
        month_key = p_month_key,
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
  SELECT * INTO v_row FROM creator_quota WHERE quota_key = p_quota_key FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_is_paid THEN
    IF v_row.month_key = p_month_key AND v_row.monthly_used > 0 THEN
      UPDATE creator_quota
      SET monthly_used = GREATEST(0, v_row.monthly_used - 1), updated_at = NOW()
      WHERE quota_key = p_quota_key;
    END IF;
  ELSE
    IF v_row.free_used > 0 THEN
      UPDATE creator_quota
      SET free_used = GREATEST(0, v_row.free_used - 1), updated_at = NOW()
      WHERE quota_key = p_quota_key;
    END IF;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION refund_create_quota(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION refund_create_quota(TEXT, TEXT, BOOLEAN) TO service_role;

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

  DELETE FROM stripe_webhook_events
  WHERE created_at < NOW() - INTERVAL '30 days';

  IF to_regclass('public.telemetry_events') IS NOT NULL THEN
    DELETE FROM telemetry_events
    WHERE created_at < NOW() - INTERVAL '90 days';
  END IF;

  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION cleanup_old_games() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cleanup_old_games() TO service_role;
