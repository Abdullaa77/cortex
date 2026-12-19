import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseCardOp, parseStatusFilter, refusalStatus } from './cards.ts';

const ID = '11111111-1111-4111-8111-111111111111';

describe('parseCardOp', () => {
  test('create → ops_card_agent_create with p_ args, absent optionals as null', () => {
    const r = parseCardOp({ op: 'create', title: 'Fix it', created_by: 'agent:lead' });
    assert.ok(r.ok);
    assert.equal(r.call.rpc, 'ops_card_agent_create');
    assert.deepEqual(r.call.args, { p_title: 'Fix it', p_priority: null, p_created_by: 'agent:lead', p_wave_slug: null });
  });

  test('every op maps to its RPC', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ op: 'move', id: ID, status: 'building', note: 'go' }, 'ops_card_move'],
      [{ op: 'ask', id: ID, question: 'Which one?' }, 'ops_card_ask'],
      [{ op: 'answer', id: ID, answer: 'That one' }, 'ops_card_answer'],
      [{ op: 'link', id: ID, wave_slug: 'w', mr: 'r!1' }, 'ops_card_link'],
      [{ op: 'told', id: ID, words: 'told on Telegram' }, 'ops_card_told'],
    ];
    for (const [body, rpc] of cases) {
      const r = parseCardOp(body);
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(r.call.rpc, rpc);
    }
  });

  test('refuses non-objects, unknown ops (incl. prototype names) and unknown keys', () => {
    for (const b of [null, 'x', 5, [], {}, { op: 'drop' }, { op: 'toString' }, { op: '__proto__' }]) {
      assert.equal(parseCardOp(b).ok, false, JSON.stringify(b));
    }
    const r = parseCardOp({ op: 'move', id: ID, status: 'building', body: 'sneaky' });
    assert.ok(!r.ok);
    assert.ok(r.errors.some((e) => e.includes('$.body: unknown key')));
  });

  test('lists every problem at once', () => {
    const r = parseCardOp({ op: 'move', id: 'nope', status: 'bogus', note: 'x'.repeat(241) });
    assert.ok(!r.ok);
    assert.equal(r.errors.length, 3);
  });

  test('required fields, blank text, null values and cap', () => {
    assert.ok(!parseCardOp({ op: 'ask', id: ID }).ok);
    assert.ok(!parseCardOp({ op: 'ask', id: ID, question: '  \n ' }).ok);
    assert.ok(!parseCardOp({ op: 'ask', id: ID, question: null }).ok);
    assert.ok(parseCardOp({ op: 'ask', id: ID, question: 'x'.repeat(240) }).ok);
    assert.ok(!parseCardOp({ op: 'ask', id: ID, question: 'x'.repeat(241) }).ok);
  });

  test('an agent create with ANY priority is refused (Scott alone sets it); created_by must be agent:<name>', () => {
    for (const p of [0, 1, 4, 5, 1.5, '2', null]) {
      const r = parseCardOp({ op: 'create', title: 't', created_by: 'agent:a', priority: p });
      assert.ok(!r.ok, String(p));
      assert.match(r.errors.join(), /Scott does/);
    }
    for (const by of ['scott', 'agent', 'agent:', 'agent:a b']) assert.ok(!parseCardOp({ op: 'create', title: 't', created_by: by }).ok, by);
  });

  test('move cannot name waiting-less nonsense, but waiting itself is left to the database to refuse with use_ask', () => {
    assert.ok(parseCardOp({ op: 'move', id: ID, status: 'waiting' }).ok);
  });

  test('link needs a wave or an MR', () => {
    assert.ok(!parseCardOp({ op: 'link', id: ID }).ok);
    assert.ok(parseCardOp({ op: 'link', id: ID, mr: 'r!1' }).ok);
  });
});

describe('parseStatusFilter / refusalStatus', () => {
  test('filter', () => {
    assert.deepEqual(parseStatusFilter(null), { ok: true, status: null });
    assert.deepEqual(parseStatusFilter('waiting'), { ok: true, status: 'waiting' });
    assert.equal(parseStatusFilter('nope').ok, false);
  });
  test('refusals map to HTTP', () => {
    assert.equal(refusalStatus('unauthorized'), 401);
    assert.equal(refusalStatus('not_found'), 404);
    for (const e of ['not_told', 'needs_priority', 'closed', 'use_ask', 'use_answer', 'needs_note']) assert.equal(refusalStatus(e), 409);
    assert.equal(refusalStatus('invalid'), 422);
    assert.equal(refusalStatus(undefined), 422);
  });
});
