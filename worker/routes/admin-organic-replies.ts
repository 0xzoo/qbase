/**
 * admin-organic-replies — run the organic reply sweep on demand
 * (worker/services/OrganicReplyService.ts).
 *
 * POST /api/admin/organic-replies/sweep
 *   { all?: boolean, limit?: number, question_id?: string }
 *   → SweepStats { targets, processed, ingested, existing, skipped, removed, errors }
 *
 * `all: true` walks every text question / wave cast in one pass (the backfill);
 * `question_id` walks one question's casts; otherwise it is one cron-sized step
 * (`limit`, default 20) past the KV cursor. The 10-minute cron (`*\/10 * * * *`
 * in wrangler.jsonc) does the same step on its own. Auth: X-Admin-Secret.
 */

import { sweepOrganicReplies } from '../services/OrganicReplyService';
import { createHypersnapService } from '../services/HypersnapService';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

export async function handleAdminOrganicReplies(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/admin/organic-replies/sweep' || request.method !== 'POST') return null;
  if (request.headers.get('X-Admin-Secret') !== env.QBASE_ADMIN_SECRET) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  let body: { all?: boolean; limit?: number; question_id?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }
  try {
    const stats = await sweepOrganicReplies(env, {
      hypersnap: createHypersnapService(env),
      all: body.all === true,
      limit: Number.isFinite(Number(body.limit)) && Number(body.limit) > 0 ? Number(body.limit) : undefined,
      questionId: typeof body.question_id === 'string' && body.question_id ? body.question_id : undefined,
    });
    return Response.json(stats);
  } catch (e) {
    console.error('[organic-replies] sweep failed:', e);
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
