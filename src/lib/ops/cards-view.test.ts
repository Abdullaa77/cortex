import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { groupCards, reorderBand, compareCards, type BoardCard } from './cards-view.ts';

const card = (over: Partial<BoardCard>): BoardCard => ({
  id: 'x', seq: 1, title: 't', body: null, priority: null, rank: 0, status: 'inbox',
  question: null, wave_slug: null, created_by: 'scott', updated_at: '2026-12-18T10:00:00Z', ...over,
});

describe('groupCards', () => {
  test('six columns in order, empty ones kept', () => {
    const cols = groupCards([]);
    assert.deepEqual(cols.map((c) => c.status), ['inbox', 'prioritized', 'building', 'waiting', 'shipping', 'done']);
    assert.ok(cols.every((c) => c.cards.length === 0));
  });
  test('counts per column and order by priority then rank then seq', () => {
    const cols = groupCards([
      card({ id: 'a', seq: 1, status: 'prioritized', priority: 2, rank: 0 }),
      card({ id: 'b', seq: 2, status: 'prioritized', priority: 1, rank: 5 }),
      card({ id: 'c', seq: 3, status: 'prioritized', priority: 2, rank: -1 }),
      card({ id: 'd', seq: 4, status: 'inbox' }),
    ]);
    assert.deepEqual(cols[1].cards.map((c) => c.id), ['b', 'c', 'a']);
    assert.equal(cols[0].cards.length, 1);
  });
  test('done is newest first', () => {
    const cols = groupCards([
      card({ id: 'old', status: 'done', updated_at: '2026-12-01T00:00:00Z' }),
      card({ id: 'new', status: 'done', updated_at: '2026-12-10T00:00:00Z' }),
    ]);
    assert.deepEqual(cols[5].cards.map((c) => c.id), ['new', 'old']);
  });
  test('a card with an unknown status is dropped, not shown in a wrong column', () => {
    const cols = groupCards([card({ status: 'weird' as never })]);
    assert.equal(cols.reduce((n, c) => n + c.cards.length, 0), 0);
  });
});

describe('reorderBand', () => {
  const tied = [{ id: 'a', rank: 0 }, { id: 'b', rank: 0 }, { id: 'c', rank: 0 }];
  test('equal ranks are renumbered so the drop sticks', () => {
    const ch = reorderBand(tied, 'c', 1); // a, c, b
    const order = tied.map((t) => ({ ...t, rank: ch.find((x) => x.id === t.id)?.rank ?? t.rank })).sort((x, y) => x.rank - y.rank);
    assert.equal(order[1].id, 'c');
    assert.equal(new Set(order.map((o) => o.rank)).size, 3);
  });
  test('dropping where it already is changes nothing once ranks are 0..n-1', () => {
    assert.deepEqual(reorderBand([{ id: 'a', rank: 0 }, { id: 'b', rank: 1 }], 'a', 0), []);
  });
  test('top and bottom, out-of-range index clamped, unknown id ignored', () => {
    const b = [{ id: 'a', rank: 0 }, { id: 'b', rank: 1 }, { id: 'c', rank: 2 }];
    assert.deepEqual(reorderBand(b, 'c', 0), [{ id: 'c', rank: 0 }, { id: 'a', rank: 1 }, { id: 'b', rank: 2 }]);
    assert.deepEqual(reorderBand(b, 'a', 99), [{ id: 'b', rank: 0 }, { id: 'c', rank: 1 }, { id: 'a', rank: 2 }]);
    assert.deepEqual(reorderBand(b, 'zzz', 0), []);
  });
});

test('compareCards: no priority sorts last', () => {
  assert.ok(compareCards(card({ priority: 4 }), card({ priority: null })) < 0);
});
