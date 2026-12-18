import { updateSession } from '@/lib/supabase/middleware';
import type { NextRequest } from 'next/server';

export async function middleware(request: NextRequest) {
  return await updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon)
     * - manifest.json (fetched with credentials omitted — a redirect here
     *   makes the app uninstallable as a PWA)
     * - sw.js (service worker script + its scope)
     * - offline (the offline fallback page must render without a session)
     * - api/version (the build stamp. A commit SHA of a public repo is not a
     *   secret, and scripts/check-deployed.mjs has no session to offer — a
     *   redirect to /login here would make "what is deployed" unanswerable,
     *   which is the question that cost a day)
     * - api/ops/ingest (the Command Centre's write door. Its callers are
     *   scripts with a bearer token and no session; the token is checked in
     *   the database by ops_ingest, migration 013)
     * - api/ops/intents (the dev-box daemon's read + confirm pair. Same
     *   bearer token, no session; checked in the database by
     *   ops_intents_pending / ops_intent_applied, migration 015)
     * - api/ops/cards (the kanban board's agent door. Same bearer token, no
     *   session; checked in the database by the ops_card* RPCs, migration 023)
     * - api/telegram/webhook (Telegram has no cookie. Guarded by the secret
     *   header, the owner-id check and the database token, migration 021)
     * - api/telegram/cron (pg_cron/pg_net, bearer secret, no session)
     * - unreachable (says the database did not answer. It must render
     *   without a session, because the session is what could not be checked)
     * - public assets (svg, png, jpg, etc.)
     */
    '/((?!_next/static|_next/image|favicon.ico|manifest.json|sw.js|offline|unreachable|api/version|api/ops/ingest|api/ops/intents|api/ops/cards|api/telegram/webhook|api/telegram/cron|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
