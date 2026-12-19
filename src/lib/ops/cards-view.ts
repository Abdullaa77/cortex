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
 * A drop inside one priority band. `band` is that band in display order, the
 * dragged card included; `index` is its new place among the OTHER cards.
 * Ranks start equal (0), so a midpoint would tie: the whole band is numbered
 * 0..n-1 in the new order and only the cards whose rank changes are returned.
 */
export function reorderBand(band: Pick<BoardCard, 'id' | 'rank'>[], movedId: string, index: number): { id: string; rank: number }[] {
  const moved = band.find((c) => c.id === movedId);
  if (!moved) return [];
  const others = band.filter((c) => c.id !== movedId);
  const at = Math.max(0, Math.min(index, others.length));
  const next = [...others.slice(0, at), moved, ...others.slice(at)];
  return next.map((c, i) => ({ id: c.id, rank: i })).filter((c, i) => band.find((b) => b.id === c.id)!.rank !== i);
}
