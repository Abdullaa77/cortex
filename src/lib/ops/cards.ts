/**
 * The kanban door's request validator (migration 023, ticket cortex-kanban).
 *
 * POST /api/ops/cards takes ONE JSON object { op, ... } and turns it into one
 * token-checked RPC call. STRICT: an unknown key is an error, and every
 * problem is listed at once (same rule as contract.ts). The database re-checks
 * every guard (023) — a token holder can call the RPC without coming through
 * here — so this layer only shapes input and gives readable 422s.
 *
 * Privacy: agent-supplied text is capped at 240 characters, as ops_intents.
 */

export const CARD_STATUSES = ['inbox', 'prioritized', 'building', 'waiting', 'shipping', 'done'] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

export const AGENT_TEXT_CAP = 240;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREATED_BY = /^agent:[A-Za-z0-9._-]{1,64}$/;

export type CardCall = { rpc: string; args: Record<string, unknown> };
export type ParsedCardOp = { ok: true; call: CardCall } | { ok: false; errors: string[] };

type Spec = Record<string, { required?: boolean; check: (v: unknown) => string | null }>;

const text = (cap = AGENT_TEXT_CAP) => (v: unknown) =>
  typeof v !== 'string' || /^\s*$/.test(v) ? 'must be a non-blank string' : v.length > cap ? `at most ${cap} characters` : null;
const uuid = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? null : 'must be a uuid');
const status = (v: unknown) => (typeof v === 'string' && (CARD_STATUSES as readonly string[]).includes(v) ? null : `one of ${CARD_STATUSES.join(', ')}`);
// Scott alone sets priority (lead decision 12-18): an agent that sends one is refused, never ignored.
const noPriority = () => 'agents cannot set priority — Scott does';
const createdBy = (v: unknown) => (typeof v === 'string' && CREATED_BY.test(v) ? null : 'agent:<name>');

const OPS: Record<string, { rpc: string; spec: Spec; params: Record<string, string> }> = {
  create: {
    rpc: 'ops_card_agent_create',
    spec: { title: { required: true, check: text() }, priority: { check: noPriority }, created_by: { required: true, check: createdBy }, wave_slug: { check: text(200) } },
    params: { title: 'p_title', priority: 'p_priority', created_by: 'p_created_by', wave_slug: 'p_wave_slug' },
  },
  move: {
    rpc: 'ops_card_move',
    spec: { id: { required: true, check: uuid }, status: { required: true, check: status }, note: { check: text() } },
    params: { id: 'p_id', status: 'p_status', note: 'p_note' },
  },
  ask: {
    rpc: 'ops_card_ask',
    spec: { id: { required: true, check: uuid }, question: { required: true, check: text() } },
    params: { id: 'p_id', question: 'p_question' },
  },
  answer: {
    rpc: 'ops_card_answer',
    spec: { id: { required: true, check: uuid }, answer: { required: true, check: text() } },
    params: { id: 'p_id', answer: 'p_answer' },
  },
  link: {
    rpc: 'ops_card_link',
    spec: { id: { required: true, check: uuid }, wave_slug: { check: text(200) }, mr: { check: text(200) } },
    params: { id: 'p_id', wave_slug: 'p_wave_slug', mr: 'p_mr' },
  },
  told: {
    rpc: 'ops_card_told',
    spec: { id: { required: true, check: uuid }, words: { required: true, check: text() } },
    params: { id: 'p_id', words: 'p_words' },
  },
};

export const CARD_OPS = Object.keys(OPS);

export function parseCardOp(body: unknown): ParsedCardOp {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, errors: ['$: must be an object'] };
  const b = body as Record<string, unknown>;
  const def = typeof b.op === 'string' && Object.hasOwn(OPS, b.op) ? OPS[b.op] : null;
  if (!def) return { ok: false, errors: [`$.op: one of ${CARD_OPS.join(', ')}`] };

  const errors: string[] = [];
  for (const k of Object.keys(b)) {
    if (k !== 'op' && !Object.hasOwn(def.spec, k)) errors.push(`$.${k}: unknown key`);
  }
  const args: Record<string, unknown> = {};
  for (const [k, rule] of Object.entries(def.spec)) {
    const v = b[k];
    if (v === undefined) {
      if (rule.required) errors.push(`$.${k}: required`);
      args[def.params[k]] = null;
      continue;
    }
    const why = rule.check(v);
    if (why) errors.push(`$.${k}: ${why}`);
    args[def.params[k]] = v;
  }
  if (b.op === 'link' && b.wave_slug === undefined && b.mr === undefined) errors.push('$: link needs wave_slug or mr');
  return errors.length ? { ok: false, errors } : { ok: true, call: { rpc: def.rpc, args } };
}

/** GET ?status= — absent means all; anything else must be a known status. */
export function parseStatusFilter(raw: string | null): { ok: true; status: CardStatus | null } | { ok: false; error: string } {
  if (raw === null || raw === '') return { ok: true, status: null };
  return (CARD_STATUSES as readonly string[]).includes(raw)
    ? { ok: true, status: raw as CardStatus }
    : { ok: false, error: `status: one of ${CARD_STATUSES.join(', ')}` };
}

/** How a database refusal maps to HTTP. Unknown refusals are 422. */
export function refusalStatus(error: string | undefined): number {
  if (error === 'unauthorized') return 401;
  if (error === 'not_found') return 404;
  if (error && ['closed', 'use_ask', 'use_answer', 'needs_priority', 'not_told', 'needs_note'].includes(error)) return 409;
  return 422;
}
