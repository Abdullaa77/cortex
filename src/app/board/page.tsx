'use client';

import AppShell from '@/components/layout/AppShell';
import BoardView from '@/components/board/BoardView';

/** The kanban window (ticket cortex-kanban): Scott creates and ranks; agents move. */
export default function BoardPage() {
  return (
    <AppShell>
      <BoardView />
    </AppShell>
  );
}
