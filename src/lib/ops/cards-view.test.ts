import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { groupCards, rankAt, compareCards, type BoardCard } from './cards-view.ts';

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

describe('rankAt', () => {
  test('midpoint, ends, and empty', () => {
    const o = [{ rank: 1 }, { rank: 3 }];
    assert.equal(rankAt(o, 1), 2);
    assert.equal(rankAt(o, 0), 0);
    assert.equal(rankAt(o, 2), 4);
    assert.equal(rankAt([], 0), 0);
  });
  test('index out of range is clamped', () => {
    assert.equal(rankAt([{ rank: 1 }], 9), 2);
    assert.equal(rankAt([{ rank: 1 }], -3), 0);
  });
});

test('compareCards: no priority sorts last', () => {
  assert.ok(compareCards(card({ priority: 4 }), card({ priority: null })) < 0);
});
