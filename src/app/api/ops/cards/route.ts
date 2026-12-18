import { bearer, callRpc, json } from '@/lib/ops/door';
import { parseCardOp, parseStatusFilter, refusalStatus } from '@/lib/ops/cards';

/**
 * The kanban board's agent door (migration 023; ticket cortex-kanban).
 *
 * Same shape as the other token-only doors: no session, only the ingest bearer
 * token, checked in the database by every ops_card* RPC. Scott's own writes
 * (create a card, set a priority) do NOT come through here — the browser calls
 * ops_card_create / ops_card_set_priority as himself.
 *
 * POST { op: create|move|ask|answer|link|told, ... } (see lib/ops/cards.ts)
 *   → 200 { ok, card } · 400 not JSON · 401 · 404 · 409 (a guard said no:
 *     not told, no priority, closed…) · 413 · 422 · 503 database_unreachable.
 * GET ?status= → 200 { ok, cards } oldest-priority first · 401 · 422 · 503.
 */

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 8 * 1024;

type RpcCard = { ok: boolean; error?: string; detail?: string; card?: unknown };

export async function POST(request: Request) {
  const token = bearer(request);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, { ok: false, error: 'too_large' });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { ok: false, error: 'not JSON' });
  }

  const parsed = parseCardOp(body);
  if (!parsed.ok) return json(422, { ok: false, errors: parsed.errors });

  const r = await callRpc<RpcCard>(parsed.call.rpc, { p_token: token, ...parsed.call.args });
  if (!r.ok) return r.response;
  if (r.data.ok) return json(200, { ok: true, card: r.data.card });
  return json(refusalStatus(r.data.error), { ok: false, error: r.data.error, detail: r.data.detail });
}

export async function GET(request: Request) {
  const token = bearer(request);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const f = parseStatusFilter(new URL(request.url).searchParams.get('status'));
  if (!f.ok) return json(422, { ok: false, errors: [f.error] });

  const r = await callRpc<unknown[] | { ok: false; error?: string }>('ops_cards_list', { p_token: token, p_status: f.status });
  if (!r.ok) return r.response;
  if (Array.isArray(r.data)) return json(200, { ok: true, cards: r.data });
  return json(refusalStatus(r.data.error), { ok: false, error: r.data.error });
}
