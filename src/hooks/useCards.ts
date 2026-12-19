'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSupabase } from '@/components/providers/SupabaseProvider';
import type { BoardCard } from '@/lib/ops/cards-view';

const POLL_MS = 15_000;
const COLS = 'id, seq, title, body, priority, rank, status, question, wave_slug, created_by, updated_at';

type RpcResult = { ok: boolean; error?: string; detail?: string };

/**
 * The board's data. Reads ops_cards (RLS: own rows). The only two writes
 * Scott's browser may make are the RPCs ops_card_create and ops_card_set_priority;
 * every other move is an agent's, through the door.
 */
export function useCards() {
  const { supabase, session } = useSupabase();
  const userId = session?.user?.id ?? null;
  const [cards, setCards] = useState<BoardCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    if (!userId) {
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    const { data, error: err } = await supabase.from('ops_cards').select(COLS).order('seq', { ascending: false }).limit(1000);
    if (mine !== seq.current) return;
    if (err) setError(err.message);
    else {
      setError(null);
      setCards((data ?? []).map((c) => ({ ...c, rank: Number(c.rank) })) as BoardCard[]);
    }
    setLoading(false);
  }, [supabase, userId]);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const id = setInterval(refresh, POLL_MS);
    const live = seq;
    return () => {
      clearTimeout(first);
      clearInterval(id);
      live.current++;
    };
  }, [refresh]);

  /** Runs one RPC, then re-reads. Returns an error line, or null on success. */
  const call = useCallback(
    async (fn: string, args: Record<string, unknown>): Promise<string | null> => {
      const { data, error: err } = await supabase.rpc(fn, args);
      if (err) return err.message;
      const r = data as RpcResult;
      if (!r?.ok) return r?.detail ?? r?.error ?? 'failed';
      await refresh();
      return null;
    },
    [supabase, refresh],
  );

  const create = (title: string) => call('ops_card_create', { p_title: title, p_body: null, p_priority: null });
  const setPriority = (id: string, priority: number, rank: number | null) =>
    call('ops_card_set_priority', { p_id: id, p_priority: priority, p_rank: rank });

  return { cards, loading, error, create, setPriority };
}
