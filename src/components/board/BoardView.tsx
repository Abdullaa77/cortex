'use client';

import { useMemo, useRef, useState } from 'react';
import { GripVertical, Plus } from 'lucide-react';
import { useCards } from '@/hooks/useCards';
import { groupCards, reorderBand, type BoardCard, type Column } from '@/lib/ops/cards-view';
import type { CardStatus } from '@/lib/ops/cards';

const AMBER = '#F59E0B';
const CHIPS = [1, 2, 3, 4];

function PriorityChips({ card, onPick }: { card: BoardCard; onPick: (p: number) => void }) {
  return (
    <div className="mt-1.5 flex gap-1.5">
      {CHIPS.map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onPick(p)}
          aria-label={`Priority ${p}`}
          aria-pressed={card.priority === p}
          className={`min-h-[36px] min-w-[44px] rounded-md border px-2 text-[12px] ${
            card.priority === p ? 'border-[#00FF88] text-[#00FF88]' : 'border-border text-text-muted'
          }`}
        >
          P{p}
        </button>
      ))}
    </div>
  );
}

function CardView({
  card,
  canRank,
  onPick,
  onDragStart,
}: {
  card: BoardCard;
  canRank: boolean;
  onPick: (p: number) => void;
  onDragStart?: (e: React.PointerEvent) => void;
}) {
  const waiting = card.status === 'waiting';
  return (
    <div
      data-card={card.id}
      data-priority={card.priority ?? ''}
      className="min-w-0 rounded-md border bg-surface px-3 py-2"
      style={{ borderColor: waiting ? AMBER : undefined }}
    >
      <div className="flex items-start gap-2">
        {onDragStart && (
          <button
            type="button"
            aria-label="Drag to re-order"
            onPointerDown={onDragStart}
            className="-ml-1 mt-0.5 flex min-h-[32px] min-w-[28px] touch-none items-center justify-center text-text-muted"
          >
            <GripVertical size={16} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-sans text-[14px] leading-snug text-text-primary">
            <span className="mr-1.5 text-[11px] text-text-muted">#{card.seq}</span>
            {card.title}
          </p>
          {waiting && card.question && (
            <p className="mt-1 font-sans text-[13px] leading-snug" style={{ color: AMBER }}>
              ? {card.question}
            </p>
          )}
          <p className="mt-1 text-[10px] text-text-muted/70">
            {card.priority ? `P${card.priority}` : 'no priority'}
            {card.wave_slug && ` · ${card.wave_slug}`}
          </p>
        </div>
      </div>
      {canRank && <PriorityChips card={card} onPick={onPick} />}
    </div>
  );
}

function ColumnView({
  col,
  onPick,
  onReorder,
}: {
  col: Column;
  onPick: (c: BoardCard, p: number) => void;
  onReorder: (band: BoardCard[], moved: BoardCard, index: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const ranked = col.status === 'inbox' || col.status === 'prioritized';

  // Pointer-event drag, vertical only. The drop index comes from where the
  // pointer ends relative to the other cards' midpoints.
  const startDrag = (card: BoardCard) => (e: React.PointerEvent) => {
    const list = listRef.current;
    if (!list) return;
    e.preventDefault();
    setDragging(card.id);
    const done = (ev: PointerEvent) => {
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', cancel);
      setDragging(null);
      // Only within the card's own priority band: the column sorts by priority first.
      const band = col.cards.filter((c) => c.priority === card.priority);
      const els = Array.from(list.querySelectorAll<HTMLElement>('[data-card]')).filter(
        (el) => el.dataset.card !== card.id && el.dataset.priority === String(card.priority),
      );
      let index = els.findIndex((el) => {
        const r = el.getBoundingClientRect();
        return ev.clientY < r.top + r.height / 2;
      });
      if (index === -1) index = els.length;
      onReorder(band, card, index);
    };
    const cancel = () => {
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', cancel);
      setDragging(null);
    };
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', cancel);
  };

  return (
    <div ref={listRef} className="flex min-w-0 flex-col gap-2" data-column={col.status} style={{ opacity: dragging ? 0.95 : 1 }}>
      {col.cards.length === 0 && <p className="px-1 text-[12px] italic text-text-muted/60">Nothing here.</p>}
      {col.cards.map((c) => (
        <CardView
          key={c.id}
          card={c}
          canRank={ranked}
          onPick={(p) => onPick(c, p)}
          onDragStart={col.status === 'prioritized' ? startDrag(c) : undefined}
        />
      ))}
    </div>
  );
}

export default function BoardView() {
  const { cards, loading, error, create, setPriority } = useCards();
  const cols = useMemo(() => groupCards(cards), [cards]);
  const [tab, setTab] = useState<CardStatus>('inbox');
  const [sheet, setSheet] = useState(false);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const err = await create(title.trim());
    setBusy(false);
    if (err) setMsg(err);
    else {
      setMsg(null);
      setTitle('');
      setSheet(false);
      setTab('inbox');
    }
  };
  const reorderAll = async (band: BoardCard[], card: BoardCard, index: number) => {
    for (const ch of reorderBand(band, card.id, index)) {
      const err = await setPriority(ch.id, band[0].priority ?? 4, ch.rank);
      if (err) return err;
    }
    return null;
  };
  const act = async (p: Promise<string | null>) => setMsg(await p);

  return (
    <div className="mx-auto max-w-[1400px] px-3 pb-24 pt-3">
      <div className="mb-2 flex items-center justify-between">
        <h1 className="text-[12px] uppercase tracking-[2px] text-text-muted">Board</h1>
        <button
          type="button"
          onClick={() => setSheet(true)}
          className="flex min-h-[44px] items-center gap-1 rounded-md border border-[#00FF88] px-3 text-[13px] text-[#00FF88]"
        >
          <Plus size={16} /> Card
        </button>
      </div>

      {error && <p className="mb-2 text-[12px]" style={{ color: AMBER }}>Could not read the board: {error}</p>}
      {msg && <p className="mb-2 text-[12px]" style={{ color: AMBER }}>{msg}</p>}

      {/* Phone: one column at a time. */}
      <div role="tablist" className="mb-2 flex gap-1 overflow-x-auto lg:hidden">
        {cols.map((c) => (
          <button
            key={c.status}
            role="tab"
            aria-selected={tab === c.status}
            onClick={() => setTab(c.status)}
            className={`min-h-[44px] shrink-0 rounded-md border px-3 text-[12px] ${
              tab === c.status ? 'border-[#00FF88] text-text-primary' : 'border-border text-text-muted'
            }`}
          >
            {c.label} <span className="text-text-primary">{c.cards.length}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <p className="text-[12px] text-text-muted">Loading…</p>
      ) : (
        <div className="lg:grid lg:grid-cols-6 lg:gap-3">
          {cols.map((c) => (
            <div key={c.status} className={tab === c.status ? 'block' : 'hidden lg:block'}>
              <h3 className="mb-1.5 hidden text-[10px] uppercase tracking-[2px] text-text-muted lg:block">
                {c.label} <span className="text-text-primary">{c.cards.length}</span>
              </h3>
              <ColumnView
                col={c}
                onPick={(card, p) => act(setPriority(card.id, p, null))}
                onReorder={(band, card, index) => act(reorderAll(band, card, index))}
              />
            </div>
          ))}
        </div>
      )}

      {sheet && (
        <div className="fixed inset-0 z-50 flex items-end bg-black/60" onClick={() => setSheet(false)}>
          <div className="w-full rounded-t-xl border-t border-border bg-surface p-4" onClick={(e) => e.stopPropagation()}>
            <label className="mb-1 block text-[11px] uppercase tracking-[2px] text-text-muted" htmlFor="card-title">
              New card
            </label>
            <input
              id="card-title"
              autoFocus
              value={title}
              maxLength={200}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && submit()}
              placeholder="What needs doing?"
              className="min-h-[44px] w-full rounded-md border border-border bg-transparent px-3 text-[16px] text-text-primary"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" onClick={() => setSheet(false)} className="min-h-[44px] px-3 text-[13px] text-text-muted">
                Cancel
              </button>
              <button
                type="button"
                disabled={!title.trim() || busy}
                onClick={submit}
                className="min-h-[44px] rounded-md border border-[#00FF88] px-4 text-[13px] text-[#00FF88] disabled:opacity-40"
              >
                {busy ? 'Adding…' : 'Add'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
