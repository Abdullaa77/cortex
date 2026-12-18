import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

/**
 * 023, executed: the kanban board of cards. 013 → 014 → 015 → 016 → 017 → 018
 * → 019 → 020 → 023 run in order in PGlite (same harness and same exception to
 * the suite's no-database convention as ops-intents.db.test.ts / ops-tickets.db.test.ts).
 *
 * Roles are exercised the way PostgREST does it: `SET ROLE authenticated` + the
 * JWT sub GUC for Scott in the browser, `SET ROLE anon` + the ingest bearer
 * token for agents.
 *
 * "Rejected" means: the call raises, OR it returns an ok:false / error result.
 * The spec does not say which; both are a refusal and neither changes a row.
 * Every refusal test also checks the row did not change (a refusal for the
 * wrong reason, or no refusal, is caught by that check).
 *
 * What this cannot prove: that 023 is applied to the live database. The
 * sentinel in the migration makes `npm run check:migrations` see that.
 */

const read = (f: string) => readFileSync(new URL(`../../../supabase/migrations/${f}`, import.meta.url), 'utf8');
const MIGRATIONS = [
  '013_ops_ingest.sql',
  '014_ops_intents_kind.sql',
  '015_ops_intents.sql',
  '016_ops_intents_decisions.sql',
  '017_ops_intent_parks.sql',
  '018_ops_intent_resolutions.sql',
  '019_ops_job_status.sql',
  '020_ops_tickets.sql',
  '023_ops_cards.sql',
];

const SCOTT = '00000000-0000-0000-0000-0000000000aa';
const OTHER = '00000000-0000-0000-0000-0000000000bb';
const TOKEN = 'k'.repeat(43);
const OTHER_TOKEN = 'o'.repeat(43);
const REVOKED = 'r'.repeat(43);

const STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id UUID PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated;
  GRANT USAGE ON SCHEMA public TO anon, authenticated;
  -- Supabase's default privileges: every new public table and function is open
  -- to the API roles. The fixture mirrors that, so "direct writes are denied"
  -- is proved against RLS / REVOKEs in 023 itself, not against a missing grant.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
  INSERT INTO auth.users (id) VALUES ('${SCOTT}'), ('${OTHER}');
  CREATE FUNCTION update_updated_at() RETURNS TRIGGER AS $$
  BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;
`;

const ready = (async () => {
  const db = await PGlite.create();
  await db.exec(STUB);
  for (const f of MIGRATIONS) await db.exec(read(f));
  await db.query(
    `INSERT INTO ops_private.ingest_tokens (token_hash, user_id, label, revoked_at) VALUES
       (sha256(convert_to($1, 'UTF8')), $4, 'dev box', NULL),
       (sha256(convert_to($2, 'UTF8')), $5, 'other', NULL),
       (sha256(convert_to($3, 'UTF8')), $4, 'old', now())`,
    [TOKEN, OTHER_TOKEN, REVOKED, SCOTT, OTHER]
  );
  return db;
})();
after(async () => (await ready).close());

type R = Record<string, any>;

async function as<T>(role: 'anon' | 'authenticated', sub: string | null, fn: (db: PGlite) => Promise<T>): Promise<T> {
  const db = await ready;
  await db.exec(`SET ROLE ${role}`);
  await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [sub ?? '']);
  try {
    return await fn(db);
  } finally {
    await db.exec('RESET ROLE');
    await db.query(`SELECT set_config('request.jwt.claim.sub', '', false)`);
  }
}

/** A card row out of whatever the RPC returned (the row itself, or {card: row}). */
const cardOf = (r: R): R => (r && typeof r.card === 'object' && r.card ? r.card : r);

/** Run `SELECT to_jsonb(<call>) AS r` — works whether the RPC returns a row or jsonb. */
async function call(role: 'anon' | 'authenticated', sub: string | null, callSql: string, params: unknown[]): Promise<R> {
  return as(role, sub, async (db) => (await db.query<{ r: R }>(`SELECT to_jsonb(${callSql}) AS r`, params)).rows[0].r);
}

/** Expect a refusal: it raises, or returns ok:false / an error. */
async function refused(p: Promise<R>, why: string) {
  let r: R;
  try {
    r = await p;
  } catch {
    return;
  }
  assert.ok(r && (r.ok === false || r.error), `${why}: expected a refusal, got ${JSON.stringify(r)}`);
}

// ── browser RPCs (Scott, signed in) ─────────────────────────────────────────
const create = (title: string | null, body: string | null = null, prio: number | null = null, sub: string | null = SCOTT) =>
  call('authenticated', sub, 'public.ops_card_create($1::text, $2::text, $3::smallint)', [title, body, prio]);
const setPriority = (id: string, prio: number | null, rank: number | null = 1, sub: string | null = SCOTT) =>
  call('authenticated', sub, 'public.ops_card_set_priority($1::uuid, $2::smallint, $3::numeric)', [id, prio, rank]);

// ── agent RPCs (daemon, bearer token) ───────────────────────────────────────
const agentCreate = (
  title: string | null,
  prio: number | null = null,
  by = 'agent:builder',
  wave: string | null = null,
  token: string | null = TOKEN
) =>
  call('anon', null, 'public.ops_card_agent_create($1::text, $2::text, $3::smallint, $4::text, $5::text)', [
    token,
    title,
    prio,
    by,
    wave,
  ]);
const move = (id: string, status: string | null, note: string | null = null, token: string | null = TOKEN) =>
  call('anon', null, 'public.ops_card_move($1::text, $2::uuid, $3::text, $4::text)', [token, id, status, note]);
const ask = (id: string, q: string | null, token: string | null = TOKEN) =>
  call('anon', null, 'public.ops_card_ask($1::text, $2::uuid, $3::text)', [token, id, q]);
const answer = (id: string, a: string | null, token: string | null = TOKEN) =>
  call('anon', null, 'public.ops_card_answer($1::text, $2::uuid, $3::text)', [token, id, a]);
const link = (id: string, wave: string | null, mr: string | null, token: string | null = TOKEN) =>
  call('anon', null, 'public.ops_card_link($1::text, $2::uuid, $3::text, $4::text)', [token, id, wave, mr]);
const told = (id: string, words: string | null, token: string | null = TOKEN) =>
  call('anon', null, 'public.ops_card_told($1::text, $2::uuid, $3::text)', [token, id, words]);
async function list(status: string | null = null, token: string | null = TOKEN): Promise<R[]> {
  return as('anon', null, async (db) => {
    const res =
      status === null
        ? await db.query<{ r: R }>('SELECT to_jsonb(t) AS r FROM public.ops_cards_list($1::text) t', [token])
        : await db.query<{ r: R }>('SELECT to_jsonb(t) AS r FROM public.ops_cards_list($1::text, $2::text) t', [token, status]);
    // tolerate a function that returns one jsonb array
    return res.rows.length === 1 && Array.isArray(res.rows[0].r) ? (res.rows[0].r as unknown as R[]) : res.rows.map((x) => x.r);
  });
}

// ── direct reads, as the table owner (bypasses RLS: the ground truth) ───────
async function row(id: string): Promise<R> {
  const db = await ready;
  const res = await db.query<R>('SELECT * FROM public.ops_cards WHERE id = $1', [id]);
  assert.equal(res.rows.length, 1, `card ${id} should exist`);
  return res.rows[0];
}
async function events(id: string): Promise<R[]> {
  const db = await ready;
  return (await db.query<R>('SELECT * FROM public.ops_card_events WHERE card_id = $1 ORDER BY ts, ctid', [id])).rows;
}
/** from>to for every event that changed status. */
const transitions = (evs: R[]) =>
  evs.filter((e) => e.to_status && e.from_status !== e.to_status).map((e) => `${e.from_status ?? ''}>${e.to_status}`);

/** A card Scott created, with priority 2 (so it is prioritized). Returns id. */
async function prioritizedCard(title = 'card'): Promise<string> {
  const c = cardOf(await create(title, null, null));
  await setPriority(c.id, 2, 1);
  assert.equal((await row(c.id)).status, 'prioritized');
  return c.id;
}
/** An agent card with a priority, still in inbox. */
async function inboxCard(prio: number | null = 2): Promise<string> {
  const c = cardOf(await agentCreate('agent card', prio));
  assert.equal(c.status, 'inbox');
  return c.id;
}
/** A card in `building` (priority set), ready for ask / told / done. */
async function buildingCard(): Promise<string> {
  const id = await inboxCard(2);
  const r = await move(id, 'building', 'start');
  assert.ok(!r.error && r.ok !== false, JSON.stringify(r));
  assert.equal((await row(id)).status, 'building');
  return id;
}

const s = (n: number) => 'x'.repeat(n);

// ────────────────────────────────────────────────────────────────────────────

describe('023: ops_card_create (Scott, browser)', () => {
  test('creates an inbox card owned by Scott, created_by scott, with an event', async () => {
    const c = cardOf(await create('Fix the roof', 'details', null));
    assert.equal(c.status, 'inbox');
    assert.equal(c.title, 'Fix the roof');
    assert.equal(c.body, 'details');
    assert.equal(c.created_by, 'scott');
    assert.equal(c.user_id, SCOTT);
    assert.equal(c.priority, null);
    assert.ok(Number.isInteger(c.seq));
    assert.ok(c.created_at);
    const evs = await events(c.id);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].to_status, 'inbox');
    assert.equal(evs[0].actor, 'scott');
  });

  test('seq (the C-n number) auto-increments', async () => {
    const a = cardOf(await create('first'));
    const b = cardOf(await create('second'));
    assert.equal(b.seq, a.seq + 1);
  });

  test('a priority given at creation is stored', async () => {
    const c = cardOf(await create('with priority', null, 3));
    assert.equal((await row(c.id)).priority, 3);
  });

  test('empty, blank, null and too-long (>200) titles are rejected; 200 is fine', async () => {
    await refused(create(''), 'empty title');
    await refused(create('   \n\t '), 'blank title');
    await refused(create(null), 'null title');
    await refused(create(s(201)), '201-char title');
    assert.equal(cardOf(await create(s(200))).title, s(200));
  });

  test('body over 4000 is rejected; 4000 is fine', async () => {
    await refused(create('t', s(4001)), '4001-char body');
    assert.equal(cardOf(await create('t', s(4000))).body, s(4000));
  });

  test('an out-of-range priority at creation is rejected', async () => {
    await refused(create('t', null, 0), 'priority 0');
    await refused(create('t', null, 5), 'priority 5');
  });

  test('unauthenticated (no JWT sub, or the anon role) is rejected and creates nothing', async () => {
    const db = await ready;
    const before = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM public.ops_cards')).rows[0].n;
    await refused(create('ghost', null, null, null), 'authenticated role, no sub');
    await refused(
      call('anon', null, 'public.ops_card_create($1::text, $2::text, $3::smallint)', ['ghost', null, null]),
      'anon role'
    );
    const after = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM public.ops_cards')).rows[0].n;
    assert.equal(after, before);
  });
});

describe('023: ops_card_set_priority (Scott, browser)', () => {
  test('on an inbox card it sets priority + rank and moves it to prioritized (event actor scott)', async () => {
    const c = cardOf(await create('needs a priority'));
    await setPriority(c.id, 2, 7.5);
    const r = await row(c.id);
    assert.equal(r.status, 'prioritized');
    assert.equal(r.priority, 2);
    assert.equal(Number(r.rank), 7.5);
    const move = (await events(c.id)).find((e) => e.from_status === 'inbox' && e.to_status === 'prioritized');
    assert.ok(move, 'an inbox>prioritized event');
    assert.equal(move.actor, 'scott');
  });

  test('on a non-inbox card it changes only priority and rank, not the status', async () => {
    const id = await buildingCard();
    await setPriority(id, 1, 3);
    const r = await row(id);
    assert.equal(r.status, 'building');
    assert.equal(r.priority, 1);
    assert.equal(Number(r.rank), 3);
  });

  test('priority outside 1..4 is rejected and the card is untouched', async () => {
    const c = cardOf(await create('guarded'));
    for (const p of [0, 5, -1, 100]) await refused(setPriority(c.id, p), `priority ${p}`);
    const r = await row(c.id);
    assert.equal(r.status, 'inbox');
    assert.equal(r.priority, null);
    for (const p of [1, 2, 3, 4]) await setPriority(c.id, p);
    assert.equal((await row(c.id)).priority, 4);
  });

  test('another user’s card is not found / rejected, and not changed', async () => {
    const c = cardOf(await create('Scott only'));
    await refused(setPriority(c.id, 1, 1, OTHER), 'other user');
    const r = await row(c.id);
    assert.equal(r.status, 'inbox');
    assert.equal(r.priority, null);
  });

  test('unauthenticated is rejected', async () => {
    const c = cardOf(await create('anon-proof'));
    await refused(setPriority(c.id, 1, 1, null), 'no sub');
    await refused(
      call('anon', null, 'public.ops_card_set_priority($1::uuid, $2::smallint, $3::numeric)', [c.id, 1, 1]),
      'anon role'
    );
    assert.equal((await row(c.id)).priority, null);
  });
});

describe('023: ops_card_agent_create', () => {
  test('creates an inbox card for the token’s user with the agent as created_by, an optional wave and priority', async () => {
    const c = cardOf(await agentCreate('From an agent', 3, 'agent:wave-runner', 'kanban'));
    assert.equal(c.status, 'inbox');
    assert.equal(c.created_by, 'agent:wave-runner');
    assert.equal(c.user_id, SCOTT);
    assert.equal(c.wave_slug, 'kanban');
    assert.equal(c.priority, 3);
    const evs = await events(c.id);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].to_status, 'inbox');
  });

  test('the other user’s token creates cards for that user, not for Scott', async () => {
    const c = cardOf(await agentCreate('theirs', null, 'agent:x', null, OTHER_TOKEN));
    assert.equal(c.user_id, OTHER);
  });

  test('created_by must start with agent:', async () => {
    for (const by of ['scott', 'Scott', 'builder', '', 'agent', 'xagent:builder']) {
      await refused(agentCreate('t', null, by), `created_by ${JSON.stringify(by)}`);
    }
  });

  test('blank / null titles rejected', async () => {
    await refused(agentCreate(''), 'empty');
    await refused(agentCreate('  '), 'blank');
    await refused(agentCreate(null), 'null');
  });

  test('privacy cap: agent titles over 240 are rejected (200 is fine)', async () => {
    await refused(agentCreate(s(241)), '241 chars');
    await refused(agentCreate(s(500)), '500 chars');
    assert.equal(cardOf(await agentCreate(s(200))).title, s(200));
  });

  test('out-of-range priority rejected', async () => {
    await refused(agentCreate('t', 0), 'priority 0');
    await refused(agentCreate('t', 5), 'priority 5');
  });

  test('bad, short, null and revoked tokens are rejected', async () => {
    for (const t of ['z'.repeat(43), 'short', '', null, REVOKED]) {
      await refused(agentCreate('t', null, 'agent:b', null, t), `token ${String(t).slice(0, 5)}`);
    }
  });
});

describe('023: ops_card_move', () => {
  test('a card cannot leave inbox without a priority (any target), and stays put', async () => {
    const id = await inboxCard(null);
    for (const to of ['prioritized', 'building', 'shipping']) await refused(move(id, to, 'n'), `null priority → ${to}`);
    assert.equal((await row(id)).status, 'inbox');
    assert.deepEqual(transitions(await events(id)), ['>inbox']);
  });

  test('an inbox card with a priority can go to prioritized or building; the move writes an event with from/to/note', async () => {
    const a = await inboxCard(2);
    await move(a, 'prioritized', 'looks good');
    assert.equal((await row(a)).status, 'prioritized');
    const ev = (await events(a)).find((e) => e.to_status === 'prioritized');
    assert.ok(ev);
    assert.equal(ev.from_status, 'inbox');
    assert.equal(ev.note, 'looks good');

    const b = await inboxCard(1);
    await move(b, 'building', 'straight in');
    assert.equal((await row(b)).status, 'building');
    const ev2 = (await events(b)).find((e) => e.to_status === 'building');
    assert.ok(ev2);
    assert.equal(ev2.from_status, 'inbox');
    assert.equal(ev2.note, 'straight in');
  });

  test('moves between the working statuses work and each writes one event', async () => {
    const id = await buildingCard();
    await move(id, 'shipping', 'MR up');
    await move(id, 'building', 'review found a bug');
    await move(id, 'prioritized', 'parked');
    assert.deepEqual(transitions(await events(id)), [
      '>inbox',
      'inbox>building',
      'building>shipping',
      'shipping>building',
      'building>prioritized',
    ]);
  });

  test('moving to waiting through move is rejected (must use ask)', async () => {
    const id = await buildingCard();
    await refused(move(id, 'waiting', 'need input'), 'waiting via move');
    const r = await row(id);
    assert.equal(r.status, 'building');
    assert.equal(r.question, null);
  });

  test('unknown, blank and null statuses are rejected', async () => {
    const id = await buildingCard();
    for (const st of ['archived', 'Done', 'BUILDING', '', null]) await refused(move(id, st, 'n'), `status ${st}`);
    assert.equal((await row(id)).status, 'building');
  });

  test('done is rejected unless ops_card_told ran first AND the note is non-blank', async () => {
    const id = await buildingCard();
    await refused(move(id, 'done', 'finished'), 'done before told');
    assert.equal((await row(id)).status, 'building');

    await told(id, 'Scott said: ship it');
    for (const note of [null, '', '   ']) await refused(move(id, 'done', note), `done with note ${JSON.stringify(note)}`);
    assert.equal((await row(id)).status, 'building');
    assert.equal((await row(id)).closed_at, null);

    await move(id, 'done', 'shipped in !12');
    const r = await row(id);
    assert.equal(r.status, 'done');
    assert.ok(r.closed_at, 'done sets closed_at');
    const ev = (await events(id)).find((e) => e.to_status === 'done');
    assert.ok(ev);
    assert.equal(ev.from_status, 'building');
    assert.equal(ev.note, 'shipped in !12');
  });

  test('told on one card does not unlock done on another', async () => {
    const a = await buildingCard();
    const b = await buildingCard();
    await told(a, 'told about a');
    await refused(move(b, 'done', 'finished'), 'done on b');
    assert.equal((await row(b)).status, 'building');
  });

  test('a done card cannot be moved again, to anything', async () => {
    const id = await buildingCard();
    await told(id, 'told');
    await move(id, 'done', 'fin');
    const closed = (await row(id)).closed_at;
    for (const to of ['building', 'prioritized', 'shipping', 'done']) await refused(move(id, to, 'again'), `done → ${to}`);
    const r = await row(id);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.closed_at, closed);
  });

  test('non-done statuses leave closed_at null', async () => {
    const id = await buildingCard();
    await move(id, 'shipping', 'x');
    assert.equal((await row(id)).closed_at, null);
  });

  test('privacy cap: a note over 240 chars is rejected (240 is fine)', async () => {
    const id = await inboxCard(2);
    await refused(move(id, 'building', s(241)), '241-char note');
    assert.equal((await row(id)).status, 'inbox');
    await move(id, 'building', s(240));
    assert.equal((await row(id)).status, 'building');
  });

  test('an unknown card id is rejected', async () => {
    await refused(move('99999999-9999-4999-8999-999999999999', 'building', 'n'), 'unknown id');
  });
});

describe('023: ops_card_ask / ops_card_answer', () => {
  test('ask sets waiting + question and keeps the previous status; answer returns to it, clears the question, keeps both in events', async () => {
    const id = await buildingCard();
    await ask(id, 'Which database?');
    let r = await row(id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.question, 'Which database?');

    await answer(id, 'The main one');
    r = await row(id);
    assert.equal(r.status, 'building');
    assert.equal(r.question, null);

    const notes = (await events(id)).map((e) => e.note ?? '');
    const qi = notes.findIndex((n) => n.includes('Which database?'));
    const ai = notes.findIndex((n) => n.includes('The main one'));
    assert.ok(qi >= 0, 'the question is kept in an event');
    assert.ok(ai > qi, 'the answer is kept in a later event');
    assert.deepEqual(transitions(await events(id)).slice(-2), ['building>waiting', 'waiting>building']);
  });

  test('it returns to whatever the previous status was (prioritized, shipping)', async () => {
    const p = await prioritizedCard();
    await ask(p, 'q1');
    await answer(p, 'a1');
    assert.equal((await row(p)).status, 'prioritized');

    const sh = await buildingCard();
    await move(sh, 'shipping', 'x');
    await ask(sh, 'q2');
    await answer(sh, 'a2');
    assert.equal((await row(sh)).status, 'shipping');
  });

  test('ask from inbox returns to inbox on answer', async () => {
    const id = await inboxCard(null);
    await ask(id, 'What is this about?');
    assert.equal((await row(id)).status, 'waiting');
    await answer(id, 'Roof');
    assert.equal((await row(id)).status, 'inbox');
  });

  test('blank / null / over-length questions are rejected', async () => {
    const id = await buildingCard();
    for (const q of ['', '   ', null, s(241), s(1001)]) await refused(ask(id, q), `question ${q === null ? 'null' : q.length}`);
    const r = await row(id);
    assert.equal(r.status, 'building');
    assert.equal(r.question, null);
  });

  test('privacy cap: a 240-char question is fine', async () => {
    const id = await buildingCard();
    await ask(id, s(240));
    assert.equal((await row(id)).question, s(240));
  });

  test('answer is only valid on a waiting card', async () => {
    const id = await buildingCard();
    await refused(answer(id, 'unprompted'), 'answer on a building card');
    assert.equal((await row(id)).status, 'building');

    await ask(id, 'q');
    await answer(id, 'a');
    await refused(answer(id, 'again'), 'answer twice');
    assert.equal((await row(id)).status, 'building');
  });

  test('blank / null / over-240 answers are rejected and the card keeps waiting', async () => {
    const id = await buildingCard();
    await ask(id, 'q');
    for (const a of ['', '   ', null, s(241)]) await refused(answer(id, a), `answer ${a === null ? 'null' : a.length}`);
    const r = await row(id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.question, 'q');
  });

  test('a waiting card cannot be moved out by move()… except through answer', async () => {
    const id = await buildingCard();
    await ask(id, 'q');
    // moving a waiting card to done is already barred (no told); to building must not bypass answer
    await refused(move(id, 'waiting', 'again'), 'waiting via move');
    assert.equal((await row(id)).status, 'waiting');
  });
});

describe('023: ops_card_link', () => {
  test('sets wave_slug and appends the MR, no duplicates; a null argument leaves that field alone', async () => {
    const id = await buildingCard();
    await link(id, 'kanban', 'main-backend!10');
    let r = await row(id);
    assert.equal(r.wave_slug, 'kanban');
    assert.deepEqual(r.mrs, ['main-backend!10']);

    await link(id, null, 'main-backend!11');
    r = await row(id);
    assert.equal(r.wave_slug, 'kanban', 'null wave keeps the slug');
    assert.deepEqual(r.mrs, ['main-backend!10', 'main-backend!11']);

    await link(id, null, 'main-backend!10');
    assert.deepEqual((await row(id)).mrs, ['main-backend!10', 'main-backend!11'], 'no duplicate MR');

    await link(id, 'kanban-v2', null);
    r = await row(id);
    assert.equal(r.wave_slug, 'kanban-v2');
    assert.deepEqual(r.mrs, ['main-backend!10', 'main-backend!11'], 'null MR keeps the list');
  });

  test('a fresh card’s mrs starts empty (or null) and the first link fills it', async () => {
    const id = await inboxCard(1);
    assert.ok((await row(id)).mrs === null || (await row(id)).mrs.length === 0);
    await link(id, null, 'repo!1');
    assert.deepEqual((await row(id)).mrs, ['repo!1']);
  });
});

describe('023: ops_card_told', () => {
  test('sets told_at and writes an event carrying the words', async () => {
    const id = await buildingCard();
    assert.equal((await row(id)).told_at, null);
    await told(id, 'Told Scott: it is live on the phone');
    assert.ok((await row(id)).told_at, 'told_at set');
    const ev = (await events(id)).find((e) => (e.note ?? '').includes('Told Scott: it is live on the phone'));
    assert.ok(ev, 'an event with the words');
  });

  test('blank / null words are rejected and told_at stays null', async () => {
    const id = await buildingCard();
    for (const w of ['', '   ', null]) await refused(told(id, w), `words ${JSON.stringify(w)}`);
    assert.equal((await row(id)).told_at, null);
  });

  test('privacy cap: words over 240 are rejected', async () => {
    const id = await buildingCard();
    await refused(told(id, s(241)), '241-char words');
    assert.equal((await row(id)).told_at, null);
  });
});

describe('023: ops_cards_list', () => {
  test('returns only the token’s user’s cards, optionally filtered by status', async () => {
    const mine = await buildingCard();
    const theirs = cardOf(await agentCreate('their card', 1, 'agent:o', null, OTHER_TOKEN)).id;

    const all = await list();
    assert.ok(all.some((c) => c.id === mine));
    assert.ok(!all.some((c) => c.id === theirs), 'never another user’s card');
    assert.ok(all.every((c) => c.user_id === SCOTT));

    const building = await list('building');
    assert.ok(building.length > 0);
    assert.ok(building.every((c) => c.status === 'building'));
    assert.ok(building.some((c) => c.id === mine));

    const inbox = await list('inbox');
    assert.ok(inbox.every((c) => c.status === 'inbox'));
    assert.ok(!inbox.some((c) => c.id === mine));

    const theirList = await list(null, OTHER_TOKEN);
    assert.ok(theirList.some((c) => c.id === theirs));
    assert.ok(theirList.every((c) => c.user_id === OTHER));
  });

  test('ordered by priority (nulls last), then rank, then seq', async () => {
    const mk = async (title: string, prio: number | null, rank: number | null) => {
      const c = cardOf(await create(title));
      if (prio !== null) await setPriority(c.id, prio, rank);
      return c.id;
    };
    const noPrio = await mk('no priority', null, null);
    const p3a = await mk('p3 first', 3, 1);
    const p3b = await mk('p3 second (same rank, higher seq)', 3, 1);
    const p2r9 = await mk('p2 rank 9', 2, 9);
    const p1r5 = await mk('p1 rank 5', 1, 5);
    const p1r2 = await mk('p1 rank 2', 1, 2);
    const noPrio2 = await mk('no priority, later', null, null);

    const ours = new Set([noPrio, p3a, p3b, p2r9, p1r5, p1r2, noPrio2]);
    const got = (await list()).filter((c) => ours.has(c.id)).map((c) => c.id);
    assert.deepEqual(got, [p1r2, p1r5, p2r9, p3a, p3b, noPrio, noPrio2]);
  });

  test('bad / revoked / null tokens are rejected (and return nothing)', async () => {
    for (const t of ['z'.repeat(43), 'short', null, REVOKED]) {
      let rows: R[] = [];
      let threw = false;
      try {
        rows = await list(null, t);
      } catch {
        threw = true;
      }
      assert.ok(threw || rows.length === 0 || rows.every((r) => r.error || r.ok === false), `token ${String(t).slice(0, 5)}`);
      if (!threw) assert.ok(!rows.some((r) => r.user_id), 'no cards for a bad token');
    }
  });
});

describe('023: tokens guard every agent RPC', () => {
  test('bad / short / null / revoked tokens are rejected and change nothing', async () => {
    const id = await buildingCard();
    await ask(id, 'q');
    for (const t of ['z'.repeat(43), 'short', null, REVOKED]) {
      const label = String(t).slice(0, 5);
      await refused(move(id, 'shipping', 'n', t), `move ${label}`);
      await refused(ask(id, 'q2', t), `ask ${label}`);
      await refused(answer(id, 'a', t), `answer ${label}`);
      await refused(link(id, 'w', 'r!1', t), `link ${label}`);
      await refused(told(id, 'words', t), `told ${label}`);
    }
    const r = await row(id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.question, 'q');
    assert.equal(r.wave_slug, null);
    assert.equal(r.told_at, null);
  });

  test('one user’s token cannot touch another user’s card (any RPC), and nothing changes', async () => {
    const id = await buildingCard(); // Scott's
    await refused(move(id, 'shipping', 'n', OTHER_TOKEN), 'move');
    await refused(ask(id, 'q', OTHER_TOKEN), 'ask');
    await refused(link(id, 'w', 'r!1', OTHER_TOKEN), 'link');
    await refused(told(id, 'words', OTHER_TOKEN), 'told');
    let r = await row(id);
    assert.equal(r.status, 'building');
    assert.equal(r.wave_slug, null);
    assert.equal(r.told_at, null);

    await ask(id, 'q'); // Scott's own token
    await refused(answer(id, 'a', OTHER_TOKEN), 'answer');
    r = await row(id);
    assert.equal(r.status, 'waiting');
    assert.equal(r.question, 'q');

    // …and the reverse: Scott's token on the other user's card
    const theirs = cardOf(await agentCreate('theirs', 1, 'agent:o', null, OTHER_TOKEN)).id;
    await refused(move(theirs, 'building', 'n'), 'reverse move');
    assert.equal((await row(theirs)).status, 'inbox');
  });
});

describe('023: tables — RLS and append-only events', () => {
  test('the owner can read their cards and events; another user and anon see nothing', async () => {
    const c = cardOf(await create('visible to Scott only'));
    const read = (role: 'anon' | 'authenticated', sub: string | null) =>
      as(role, sub, async (db) => ({
        cards: (await db.query<R>('SELECT id FROM public.ops_cards WHERE id = $1', [c.id])).rows.length,
        events: (await db.query<R>('SELECT id FROM public.ops_card_events WHERE card_id = $1', [c.id])).rows.length,
      }));
    const mine = await read('authenticated', SCOTT);
    assert.equal(mine.cards, 1);
    assert.ok(mine.events >= 1);
    assert.deepEqual(await read('authenticated', OTHER), { cards: 0, events: 0 });
    assert.deepEqual(await read('anon', null), { cards: 0, events: 0 });
    assert.deepEqual(await read('authenticated', null), { cards: 0, events: 0 });
  });

  test('direct INSERT / UPDATE / DELETE by an authenticated user is denied on both tables', async () => {
    const c = cardOf(await create('hands off'));
    const before = await row(c.id);
    const evCount = (await events(c.id)).length;

    // INSERT must raise
    await assert.rejects(
      as('authenticated', SCOTT, (db) =>
        db.query(
          `INSERT INTO public.ops_cards (id, seq, user_id, title, rank, status, created_by)
           VALUES (gen_random_uuid(), 880001, $1, 'sneaky', 0, 'inbox', 'scott')`,
          [SCOTT]
        )
      ),
      'direct card insert'
    );
    await assert.rejects(
      as('authenticated', SCOTT, (db) =>
        db.query(`INSERT INTO public.ops_card_events (card_id, actor, kind, to_status) VALUES ($1, 'scott', 'forged', 'done')`, [
          c.id,
        ])
      ),
      'direct event insert'
    );

    // UPDATE / DELETE may raise or hit 0 rows (RLS hides them) — either way nothing changes
    const attempt = (sqlText: string, params: unknown[]) =>
      as('authenticated', SCOTT, (db) => db.query(sqlText, params)).catch(() => undefined);
    await attempt(`UPDATE public.ops_cards SET status = 'done', title = 'hacked' WHERE id = $1`, [c.id]);
    await attempt(`DELETE FROM public.ops_cards WHERE id = $1`, [c.id]);
    await attempt(`UPDATE public.ops_card_events SET note = 'hacked' WHERE card_id = $1`, [c.id]);
    await attempt(`DELETE FROM public.ops_card_events WHERE card_id = $1`, [c.id]);

    const after = await row(c.id);
    assert.equal(after.title, before.title);
    assert.equal(after.status, before.status);
    assert.equal((await events(c.id)).length, evCount);
    const db = await ready;
    assert.equal((await db.query('SELECT 1 FROM public.ops_cards WHERE seq = 880001')).rows.length, 0);
    assert.equal((await db.query(`SELECT 1 FROM public.ops_card_events WHERE kind = 'forged'`)).rows.length, 0);
  });

  test('ops_card_events: UPDATE and DELETE raise, even for the table owner; the rows survive', async () => {
    const db = await ready;
    const c = cardOf(await create('immutable history'));
    await assert.rejects(db.query(`UPDATE public.ops_card_events SET note = 'edited' WHERE card_id = $1`, [c.id]));
    await assert.rejects(db.query(`DELETE FROM public.ops_card_events WHERE card_id = $1`, [c.id]));
    const evs = await events(c.id);
    assert.equal(evs.length, 1);
    assert.notEqual(evs[0].note, 'edited');
  });

  test('table checks: status and priority are constrained, and a valid control row inserts (so the refusals are for the check)', async () => {
    const db = await ready;
    const ins = (seq: number, status: string, priority: number | null) =>
      db.query(
        `INSERT INTO public.ops_cards (id, seq, user_id, title, rank, status, priority, created_by)
         VALUES (gen_random_uuid(), $1, $2, 'direct', 0, $3, $4, 'scott')`,
        [seq, SCOTT, status, priority]
      );
    await ins(990001, 'inbox', 1); // control
    await assert.rejects(ins(990002, 'bogus', 1), 'status check');
    await assert.rejects(ins(990003, 'inbox', 0), 'priority 0');
    await assert.rejects(ins(990004, 'inbox', 5), 'priority 5');
    await assert.rejects(ins(990001, 'inbox', 1), 'seq unique');
  });
});

describe('023: end to end', () => {
  test('create → prioritize → building → ask → answer → shipping → done refused → told → done; the events tell the whole story in order', async () => {
    const c = cardOf(await create('Ship the board', 'on the phone', null));
    const id = c.id;
    assert.equal(c.status, 'inbox');

    await setPriority(id, 1, 1);
    assert.equal((await row(id)).status, 'prioritized');

    await move(id, 'building', 'starting');
    assert.equal((await row(id)).status, 'building');

    await ask(id, 'Dark mode too?');
    assert.equal((await row(id)).status, 'waiting');

    await answer(id, 'Yes, dark mode too');
    const afterAnswer = await row(id);
    assert.equal(afterAnswer.status, 'building');
    assert.equal(afterAnswer.question, null);

    await move(id, 'shipping', 'MR !30 open');
    assert.equal((await row(id)).status, 'shipping');

    await refused(move(id, 'done', 'all done'), 'done before told');
    assert.equal((await row(id)).status, 'shipping');

    await told(id, 'Told Scott on Telegram: board is live');
    await move(id, 'done', 'merged and told');
    const fin = await row(id);
    assert.equal(fin.status, 'done');
    assert.ok(fin.closed_at);
    assert.ok(fin.told_at);

    const evs = await events(id);
    assert.deepEqual(transitions(evs), [
      '>inbox',
      'inbox>prioritized',
      'prioritized>building',
      'building>waiting',
      'waiting>building',
      'building>shipping',
      'shipping>done',
    ]);

    const notes = evs.map((e) => e.note ?? '');
    const at = (needle: string) => notes.findIndex((n) => n.includes(needle));
    const order = ['starting', 'Dark mode too?', 'Yes, dark mode too', 'MR !30 open', 'Telegram: board is live', 'merged and told'].map(at);
    assert.ok(order.every((i) => i >= 0), `every note is in the history: ${JSON.stringify(order)}`);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'notes are in the order they happened');
    assert.ok(evs[0].actor === 'scott' && evs.some((e) => e.actor === 'scott' && e.to_status === 'prioritized'));
  });
});
