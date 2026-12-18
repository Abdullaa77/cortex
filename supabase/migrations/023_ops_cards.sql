-- @sentinel: table ops_cards
-- ============================================
-- CORTEX — the kanban board (ops_cards, 023)
-- ============================================
-- Ticket cortex-kanban (2026-12-18). Plan: Brain/04-Claude/Attachments/cortex-kanban/plan.md.
--
-- Scott creates a card on his phone; every card is a task that gets resolved,
-- and Scott's priority is the one gate out of Inbox. Agents move cards with the
-- ingest token; Scott never moves one by hand (he only creates and ranks).
--
-- Purely additive: 013–022 are not touched. Re-uses ops_private.token_user()
-- from 015 and the append-only pattern of ops_intents.
--
--  1. ops_cards        — one row per card. Statuses (fixed):
--                        inbox → prioritized → building ⇄ waiting → shipping → done.
--  2. ops_card_events  — append-only history. UPDATE and DELETE raise, for every role.
--  3. Guards, in the database (not in the UI):
--       - a card leaves inbox only with a priority set;
--       - `done` needs ops_card_told() first AND a note;
--       - `waiting` is entered only through ops_card_ask() (question required),
--         left only through ops_card_answer() (question moves into the history);
--       - a done card never moves again.
--  4. Writers: Scott in the browser (auth.uid() RPCs: create, set_priority) and
--     agents with the bearer token (move, ask, answer, link, told, list, agent_create).
--     Tables are select-only under RLS; nobody writes a table directly.
--  5. Privacy: agent-supplied text (title, question, note, answer, words) is
--     capped at 240 characters, as ops_intents. Scott's own typed body is allowed.
--
-- Every RPC returns JSONB: {ok:true, card:{…}} or {ok:false, error, detail}.
-- Idempotent as far as CREATE … IF NOT EXISTS / OR REPLACE allow; paste once
-- into the SQL editor.

CREATE SEQUENCE IF NOT EXISTS public.ops_cards_seq;

CREATE TABLE IF NOT EXISTS public.ops_cards (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq         INT NOT NULL UNIQUE DEFAULT nextval('public.ops_cards_seq'),
  user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL CHECK (title !~ '^\s*$' AND char_length(title) <= 200),
  body        TEXT CHECK (char_length(body) <= 4000),
  priority    SMALLINT CHECK (priority BETWEEN 1 AND 4),
  rank        NUMERIC NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'inbox'
              CHECK (status IN ('inbox', 'prioritized', 'building', 'waiting', 'shipping', 'done')),
  -- Where a waiting card returns to when answered.
  prev_status TEXT CHECK (prev_status IN ('inbox', 'prioritized', 'building', 'shipping')),
  wave_slug   TEXT CHECK (char_length(wave_slug) <= 200),
  mrs         TEXT[] NOT NULL DEFAULT '{}',
  question    TEXT CHECK (char_length(question) <= 1000),
  created_by  TEXT NOT NULL CHECK (created_by = 'scott' OR created_by ~ '^agent:[A-Za-z0-9._-]{1,64}$'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  told_at     TIMESTAMPTZ,
  closed_at   TIMESTAMPTZ,
  CONSTRAINT ops_cards_waiting_has_question CHECK ((status = 'waiting') = (question IS NOT NULL)),
  CONSTRAINT ops_cards_closed_iff_done CHECK ((status = 'done') = (closed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS ops_cards_board ON public.ops_cards (user_id, status, priority, rank, seq);

CREATE TABLE IF NOT EXISTS public.ops_card_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_id     UUID NOT NULL REFERENCES public.ops_cards(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  actor       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  from_status TEXT,
  to_status   TEXT,
  note        TEXT CHECK (char_length(note) <= 4000)
);

CREATE INDEX IF NOT EXISTS ops_card_events_card ON public.ops_card_events (card_id, id);

ALTER TABLE public.ops_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_card_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ops_cards readable by owner" ON public.ops_cards;
CREATE POLICY "ops_cards readable by owner" ON public.ops_cards
  FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "ops_card_events readable by owner" ON public.ops_card_events;
CREATE POLICY "ops_card_events readable by owner" ON public.ops_card_events
  FOR SELECT USING (auth.uid() = user_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.ops_cards FROM anon, authenticated';
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.ops_card_events FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON SEQUENCE public.ops_cards_seq FROM anon, authenticated';
  END IF;
END $$;

-- The history is append-only, against every role (the SECURITY DEFINER owner too).
CREATE OR REPLACE FUNCTION ops_private.ops_card_events_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'ops_card_events is append-only: history is never edited or deleted'
    USING ERRCODE = 'check_violation';
END
$$;

DROP TRIGGER IF EXISTS ops_card_events_append_only ON public.ops_card_events;
CREATE TRIGGER ops_card_events_append_only
  BEFORE UPDATE OR DELETE ON public.ops_card_events
  FOR EACH ROW EXECUTE FUNCTION ops_private.ops_card_events_guard();

-- 015 defines this; restated so 023 stands alone if 015 is ever re-read first.
CREATE OR REPLACE FUNCTION ops_private.token_user(p_token TEXT)
RETURNS UUID
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  SELECT t.user_id
    FROM ops_private.ingest_tokens t
   WHERE p_token IS NOT NULL AND length(p_token) >= 32
     AND t.token_hash = pg_catalog.sha256(convert_to(p_token, 'UTF8'))
     AND t.revoked_at IS NULL
$$;

-- ── small helpers (private) ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ops_private.card_err(p_error TEXT, p_detail TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_detail IS NULL
              THEN jsonb_build_object('ok', false, 'error', p_error)
              ELSE jsonb_build_object('ok', false, 'error', p_error, 'detail', p_detail) END
$$;

CREATE OR REPLACE FUNCTION ops_private.card_event(
  p_card UUID, p_user UUID, p_actor TEXT, p_kind TEXT, p_from TEXT, p_to TEXT, p_note TEXT)
RETURNS VOID
LANGUAGE sql
SET search_path = ''
AS $$
  INSERT INTO public.ops_card_events (card_id, user_id, actor, kind, from_status, to_status, note)
  VALUES (p_card, p_user, p_actor, p_kind, p_from, p_to, p_note)
$$;

-- Agent text: 1–240 characters, not blank (the privacy cap, as ops_intents).
CREATE OR REPLACE FUNCTION ops_private.card_text_ok(p_text TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_text IS NOT NULL AND p_text !~ '^\s*$' AND char_length(p_text) <= 240
$$;

-- ── Scott (browser, signed in) ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.ops_card_create(p_title TEXT, p_body TEXT, p_priority SMALLINT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_card public.ops_cards;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF p_title IS NULL OR p_title ~ '^\s*$' OR char_length(p_title) > 200 THEN
    RETURN ops_private.card_err('invalid', 'title: 1–200 characters');
  END IF;
  IF p_body IS NOT NULL AND char_length(p_body) > 4000 THEN
    RETURN ops_private.card_err('invalid', 'body: at most 4000 characters');
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT BETWEEN 1 AND 4 THEN
    RETURN ops_private.card_err('invalid', 'priority: 1–4');
  END IF;

  INSERT INTO public.ops_cards (user_id, title, body, priority, status, created_by)
  VALUES (v_user, btrim(p_title), p_body, p_priority, 'inbox', 'scott')
  RETURNING * INTO v_card;
  PERFORM ops_private.card_event(v_card.id, v_user, 'scott', 'created', NULL, 'inbox', NULL);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

-- Scott's priority is the one gate out of Inbox: on an inbox card it also
-- moves the card to prioritized. Elsewhere it only re-ranks.
CREATE OR REPLACE FUNCTION public.ops_card_set_priority(p_id UUID, p_priority SMALLINT, p_rank NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_card public.ops_cards;
  v_from TEXT;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF p_priority IS NULL OR p_priority NOT BETWEEN 1 AND 4 THEN
    RETURN ops_private.card_err('invalid', 'priority: 1–4');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;

  v_from := v_card.status;
  UPDATE public.ops_cards
     SET priority   = p_priority,
         rank       = coalesce(p_rank, rank),
         status     = CASE WHEN status = 'inbox' THEN 'prioritized' ELSE status END,
         updated_at = now()
   WHERE id = p_id
   RETURNING * INTO v_card;

  IF v_from = 'inbox' THEN
    PERFORM ops_private.card_event(p_id, v_user, 'scott', 'prioritized', 'inbox', 'prioritized', 'P' || p_priority);
  ELSE
    PERFORM ops_private.card_event(p_id, v_user, 'scott', 'priority', NULL, NULL, 'P' || p_priority);
  END IF;
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

-- ── Agents (dev box, ingest token) ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.ops_card_agent_create(
  p_token TEXT, p_title TEXT, p_priority SMALLINT, p_created_by TEXT, p_wave_slug TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF NOT ops_private.card_text_ok(p_title) THEN
    RETURN ops_private.card_err('invalid', 'title: 1–240 characters');
  END IF;
  IF p_created_by IS NULL OR p_created_by !~ '^agent:[A-Za-z0-9._-]{1,64}$' THEN
    RETURN ops_private.card_err('invalid', 'created_by: agent:<name>');
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT BETWEEN 1 AND 4 THEN
    RETURN ops_private.card_err('invalid', 'priority: 1–4');
  END IF;

  BEGIN
    INSERT INTO public.ops_cards (user_id, title, priority, status, created_by, wave_slug)
    VALUES (v_user, btrim(p_title), p_priority, 'inbox', p_created_by, p_wave_slug)
    RETURNING * INTO v_card;
  EXCEPTION
    WHEN check_violation THEN
      RETURN ops_private.card_err('invalid', SQLERRM);
  END;
  PERFORM ops_private.card_event(v_card.id, v_user, p_created_by, 'created', NULL, 'inbox', NULL);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

CREATE OR REPLACE FUNCTION public.ops_card_move(p_token TEXT, p_id UUID, p_status TEXT, p_note TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
  v_from TEXT;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('inbox', 'prioritized', 'building', 'waiting', 'shipping', 'done') THEN
    RETURN ops_private.card_err('invalid', 'status');
  END IF;
  IF p_status = 'waiting' THEN
    RETURN ops_private.card_err('use_ask', 'waiting is entered with ops_card_ask (a question is required)');
  END IF;
  IF p_note IS NOT NULL AND char_length(p_note) > 240 THEN
    RETURN ops_private.card_err('invalid', 'note: at most 240 characters');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;
  v_from := v_card.status;
  IF v_from = 'done' THEN
    RETURN ops_private.card_err('closed', 'a done card does not move again');
  END IF;
  IF v_from = 'waiting' THEN
    RETURN ops_private.card_err('use_answer', 'a waiting card leaves with ops_card_answer');
  END IF;
  IF v_from = p_status THEN
    RETURN ops_private.card_err('invalid', 'already ' || p_status);
  END IF;
  IF v_from = 'inbox' AND v_card.priority IS NULL THEN
    RETURN ops_private.card_err('needs_priority', 'Scott sets the priority before a card leaves the inbox');
  END IF;
  IF p_status = 'done' THEN
    IF v_card.told_at IS NULL THEN
      RETURN ops_private.card_err('not_told', 'done needs ops_card_told first: Scott must have been told');
    END IF;
    IF p_note IS NULL OR p_note ~ '^\s*$' THEN
      RETURN ops_private.card_err('needs_note', 'done needs a note');
    END IF;
  END IF;

  UPDATE public.ops_cards
     SET status     = p_status,
         closed_at  = CASE WHEN p_status = 'done' THEN now() END,
         updated_at = now()
   WHERE id = p_id
   RETURNING * INTO v_card;
  PERFORM ops_private.card_event(p_id, v_user, 'agent', 'moved', v_from, p_status, p_note);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

CREATE OR REPLACE FUNCTION public.ops_card_ask(p_token TEXT, p_id UUID, p_question TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
  v_from TEXT;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF NOT ops_private.card_text_ok(p_question) THEN
    RETURN ops_private.card_err('invalid', 'question: 1–240 characters');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;
  v_from := v_card.status;
  IF v_from IN ('done', 'waiting') THEN
    RETURN ops_private.card_err('invalid', 'cannot ask on a ' || v_from || ' card');
  END IF;

  UPDATE public.ops_cards
     SET status = 'waiting', prev_status = v_from, question = p_question, updated_at = now()
   WHERE id = p_id
   RETURNING * INTO v_card;
  PERFORM ops_private.card_event(p_id, v_user, 'agent', 'asked', v_from, 'waiting', p_question);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

CREATE OR REPLACE FUNCTION public.ops_card_answer(p_token TEXT, p_id UUID, p_answer TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
  v_to   TEXT;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF NOT ops_private.card_text_ok(p_answer) THEN
    RETURN ops_private.card_err('invalid', 'answer: 1–240 characters');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;
  IF v_card.status <> 'waiting' THEN
    RETURN ops_private.card_err('invalid', 'card is not waiting');
  END IF;

  v_to := coalesce(v_card.prev_status, 'building');
  UPDATE public.ops_cards
     SET status = v_to, prev_status = NULL, question = NULL, updated_at = now()
   WHERE id = p_id
   RETURNING * INTO v_card;
  PERFORM ops_private.card_event(p_id, v_user, 'agent', 'answered', 'waiting', v_to, p_answer);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

CREATE OR REPLACE FUNCTION public.ops_card_link(p_token TEXT, p_id UUID, p_wave_slug TEXT, p_mr TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF p_wave_slug IS NOT NULL AND (p_wave_slug ~ '^\s*$' OR char_length(p_wave_slug) > 200) THEN
    RETURN ops_private.card_err('invalid', 'wave_slug: 1–200 characters');
  END IF;
  IF p_mr IS NOT NULL AND (p_mr ~ '^\s*$' OR char_length(p_mr) > 200) THEN
    RETURN ops_private.card_err('invalid', 'mr: 1–200 characters');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;

  UPDATE public.ops_cards
     SET wave_slug  = coalesce(p_wave_slug, wave_slug),
         mrs        = CASE WHEN p_mr IS NULL OR p_mr = ANY (mrs) THEN mrs ELSE array_append(mrs, p_mr) END,
         updated_at = now()
   WHERE id = p_id
   RETURNING * INTO v_card;
  PERFORM ops_private.card_event(p_id, v_user, 'agent', 'linked', NULL, NULL,
    nullif(concat_ws(' ', p_wave_slug, p_mr), ''));
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

-- "Scott was told": the one thing `done` waits for. Stamps told_at and keeps his words in the history.
CREATE OR REPLACE FUNCTION public.ops_card_told(p_token TEXT, p_id UUID, p_words TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
  v_card public.ops_cards;
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  IF NOT ops_private.card_text_ok(p_words) THEN
    RETURN ops_private.card_err('invalid', 'words: 1–240 characters');
  END IF;

  SELECT * INTO v_card FROM public.ops_cards WHERE id = p_id AND user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RETURN ops_private.card_err('not_found');
  END IF;

  UPDATE public.ops_cards SET told_at = now(), updated_at = now() WHERE id = p_id RETURNING * INTO v_card;
  PERFORM ops_private.card_event(p_id, v_user, 'agent', 'told', NULL, NULL, p_words);
  RETURN jsonb_build_object('ok', true, 'card', to_jsonb(v_card));
END
$$;

-- The board for the agents: a JSONB array of the token user's cards, or
-- {ok:false,error} on a bad token.
CREATE OR REPLACE FUNCTION public.ops_cards_list(p_token TEXT, p_status TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user UUID := ops_private.token_user(p_token);
BEGIN
  IF v_user IS NULL THEN
    RETURN ops_private.card_err('unauthorized');
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(to_jsonb(c) ORDER BY c.priority NULLS LAST, c.rank, c.seq)
      FROM public.ops_cards c
     WHERE c.user_id = v_user AND (p_status IS NULL OR c.status = p_status)
  ), '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION ops_private.ops_card_events_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_private.card_err(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_private.card_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_private.card_text_ok(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_private.token_user(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_create(TEXT, TEXT, SMALLINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_set_priority(UUID, SMALLINT, NUMERIC) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_agent_create(TEXT, TEXT, SMALLINT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_move(TEXT, UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_ask(TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_answer(TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_link(TEXT, UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_card_told(TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ops_cards_list(TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    -- Scott's two RPCs need a signed-in user; anon gets nothing (REVOKE … FROM
    -- PUBLIC does not undo Supabase's default grant to anon — measured in 015).
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.ops_card_create(TEXT, TEXT, SMALLINT) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.ops_card_set_priority(UUID, SMALLINT, NUMERIC) FROM anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_create(TEXT, TEXT, SMALLINT) TO authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_set_priority(UUID, SMALLINT, NUMERIC) TO authenticated';
    -- The dev box holds the anon key + the ingest token, like the other producers.
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_agent_create(TEXT, TEXT, SMALLINT, TEXT, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_move(TEXT, UUID, TEXT, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_ask(TEXT, UUID, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_answer(TEXT, UUID, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_link(TEXT, UUID, TEXT, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_card_told(TEXT, UUID, TEXT) TO anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.ops_cards_list(TEXT, TEXT) TO anon, authenticated';
  END IF;
END $$;
