/**
 * Pure helpers for the /board screen (ticket cortex-kanban). No I/O, no clock.
 * The database owns every rule; this only groups and orders what it returned.
 */
import { CARD_STATUSES, type CardStatus } from './cards.ts';

export type BoardCard = {
  id: string;
  seq: number;
  title: string;
  body: string | null;
  priority: number | null;
  rank: number;
  status: CardStatus;
  question: string | null;
  wave_slug: string | null;
  created_by: string;
  updated_at: string;
};

export const COLUMN_LABEL: Record<CardStatus, string> = {
  inbox: 'Inbox',
  prioritized: 'Prioritized',
  building: 'Building',
  waiting: 'Waiting',
  shipping: 'Shipping',
  done: 'Done',
};

export type Column = { status: CardStatus; label: string; cards: BoardCard[] };

/** Priority first (P1 top; none last), then rank, then seq. Stable and total. */
export function compareCards(a: BoardCard, b: BoardCard): number {
  return (a.priority ?? 99) - (b.priority ?? 99) || a.rank - b.rank || a.seq - b.seq;
}

/** Every status gets a column, empty or not; unknown statuses are dropped, not guessed. */
export function groupCards(cards: BoardCard[]): Column[] {
  return CARD_STATUSES.map((status) => {
    const mine = cards.filter((c) => c.status === status);
    // Done reads newest-first; the rest read by priority.
    mine.sort(status === 'done' ? (a, b) => b.updated_at.localeCompare(a.updated_at) : compareCards);
    return { status, label: COLUMN_LABEL[status], cards: mine };
  });
}

/**
 * The rank for a card dropped at `index` in `others` (the column without the
 * dragged card, in display order). Midpoint of its neighbours; ±1 at the ends.
 */
export function rankAt(others: Pick<BoardCard, 'rank'>[], index: number): number {
  const i = Math.max(0, Math.min(index, others.length));
  const before = others[i - 1]?.rank;
  const after = others[i]?.rank;
  if (before === undefined && after === undefined) return 0;
  if (before === undefined) return after! - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}
