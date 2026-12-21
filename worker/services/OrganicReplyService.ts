/**
 * OrganicReplyService — public Farcaster replies to a question's cast,
 * ingested as public text answers.
 *
 * The data-layer model (docs/hypersnap/data-layer.md) says a public answer's
 * content IS the reply cast: qbase's own public text answers are replies
 * posted through a signer, and an organic reply is the same object made in
 * another client. This service closes that gap for TEXT questions only. A
 * free-text reply to an mc / scale / checkbox cast is conversation, not a
 * selection; those stay a read-only overlay on the question page.
 *
 * Attribution follows the cast that was replied to, never a time window
 * (question-wave-attribution invariant 2): a reply to the question's own cast
 * lands with poll_id NULL in the global set; a reply to a wave's cast attaches
 * to that wave.
 *
 * Only accounts in standing are ingested (StandingService: the same bar anon
 * posting uses, and what replaced the reputation score). An account made on
 * Hypersnap has none until it holds a World ID credential.
 *
 * Rows written per reply: Answers (audience Public, answer_source
 * 'farcaster', user_id = the author's person key), answer_meta (reply_cast_hash = the reply), farcaster_casts
 * (entity 'answer', so the read path exposes `casthash` and the page overlay
 * dedupes it), queries.pub_answers + 1, and a best-effort AINDEX vector.
 * Never: points, $QQ, airdrop eligibility.
 *
 * Deleted replies are removed on the next sweep of their parent (confirmed by
 * a hub lookup), or on a cast.deleted webhook when one is delivered.
 *
 * Entry points:
 *   ingestForCastHash()   — opportunistic, from the conversation read the
 *                           question page already performs.
 *   sweepOrganicReplies() — cron; rotates through every text question and
 *                           text-question wave that has a cast (KV cursor).
 *   ingestOrganicReply()  — one cast; the reconciler uses it for webhook rows.
 */

import type { HypersnapCast, HypersnapService } from './HypersnapService';
import { accountStanding } from './StandingService';
import { ensureUserExists } from '../middleware/userAutoCreate';
import { VectorService } from './VectorService';
import { castUrl } from '../../src/lib/castLinks';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

/**
 * A reply from an account without standing is not re-checked for a day
 * (standing can change: a World ID credential, or passing the follower floor).
 */
const SKIP_TTL_SECONDS = 24 * 3600;
const SKIP_KEY_PREFIX = 'organic_skip:';
const CURSOR_KEY = 'organic_sweep:cursor';
/** Direct replies fetched per parent; Hypersnap's conversation cap. */
export const REPLIES_PER_PARENT = 50;
export const DEFAULT_SWEEP_LIMIT = 20;
/** Answers.answer_source for rows this service writes. */
export const ORGANIC_SOURCE = 'farcaster';

export interface OrganicTarget {
  question_id: string;
  cast_hash: string;
  /** The wave the cast launched, or null for the question's own cast. */
  poll_id: string | null;
  stem?: string | null;
}

export interface OrganicDeps {
  /** The author's standing; 'unknown' when the node could not be asked. */
  standing?: (env: Env, fid: number) => Promise<AuthorStanding>;
  /** Make sure a profile row exists for the author; returns the person key, or null when it could not. */
  ensureUser?: (env: Env, fid: number, username?: string) => Promise<number | null>;
  /** Index the answer in AINDEX (default true; off in tests). */
  indexVector?: boolean;
  now?: () => number;
}

export type AuthorStanding = 'ok' | 'refused' | 'unknown';
export type IngestStatus = 'ingested' | 'exists' | 'skipped';
export type SkipReason =
  | 'empty' | 'bot' | 'summon' | 'wrong_parent'
  | 'no_standing' | 'no_standing_cached'
  /** Nothing decided: the node or the database could not answer. Try again next pass. */
  | 'standing_unknown' | 'user_unavailable';

/** True for a skip that should be retried, not recorded as a decision. */
export function isRetryableSkip(reason: SkipReason | undefined): boolean {
  return reason === 'standing_unknown' || reason === 'user_unavailable';
}

export interface IngestResult {
  status: IngestStatus;
  reason?: SkipReason;
  answerId?: string;
}

export interface IngestStats {
  ingested: number;
  existing: number;
  skipped: number;
  removed: number;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

/**
 * Which question / wave a cast hash is the surface of, or null when it is not
 * a text question's cast. `reason` explains a null so callers can log it.
 */
export async function resolveTarget(
  env: Env,
  castHash: string,
): Promise<{ target: OrganicTarget | null; reason?: 'unknown_cast' | 'non_text' }> {
  const meta = await env.DB.prepare(
    `SELECT qm.question_id, qm.cast_hash, q.type, q.stem
       FROM question_meta qm JOIN queries q ON q.id = qm.question_id
      WHERE qm.cast_hash = ? AND qm.cast_status = 'active' LIMIT 1`,
  ).bind(castHash).first() as { question_id: string; cast_hash: string; type: string; stem: string } | null;
  if (meta) {
    if (meta.type !== 'text') return { target: null, reason: 'non_text' };
    return { target: { question_id: meta.question_id, cast_hash: meta.cast_hash, poll_id: null, stem: meta.stem } };
  }

  const poll = await env.DB.prepare(
    `SELECT p.id, p.question_id, p.cast_hash, q.type, q.stem
       FROM polls p JOIN queries q ON q.id = p.question_id
      WHERE p.cast_hash = ? LIMIT 1`,
  ).bind(castHash).first() as { id: string; question_id: string; cast_hash: string; type: string; stem: string } | null;
  if (poll) {
    if (poll.type !== 'text') return { target: null, reason: 'non_text' };
    return { target: { question_id: poll.question_id, cast_hash: poll.cast_hash, poll_id: poll.id, stem: poll.stem } };
  }

  // Older questions have a farcaster_casts row but no question_meta row.
  const legacy = await env.DB.prepare(
    `SELECT fc.entity_id AS question_id, fc.cast_hash, q.type, q.stem
       FROM farcaster_casts fc JOIN queries q ON q.id = fc.entity_id
      WHERE fc.entity_type = 'query' AND fc.cast_hash = ? AND fc.is_active = 1 LIMIT 1`,
  ).bind(castHash).first() as { question_id: string; cast_hash: string; type: string; stem: string } | null;
  if (legacy) {
    if (legacy.type !== 'text') return { target: null, reason: 'non_text' };
    return { target: { question_id: legacy.question_id, cast_hash: legacy.cast_hash, poll_id: null, stem: legacy.stem } };
  }

  return { target: null, reason: 'unknown_cast' };
}

/** Every text question cast and text-question wave cast, in a stable order. */
export async function listOrganicTargets(env: Env): Promise<OrganicTarget[]> {
  const { results } = await env.DB.prepare(
    `SELECT qm.question_id AS question_id, qm.cast_hash AS cast_hash, NULL AS poll_id, q.stem AS stem
       FROM question_meta qm JOIN queries q ON q.id = qm.question_id
      WHERE q.type = 'text' AND qm.cast_hash IS NOT NULL AND qm.cast_status = 'active'
     UNION ALL
     SELECT fc.entity_id, fc.cast_hash, NULL, q.stem
       FROM farcaster_casts fc JOIN queries q ON q.id = fc.entity_id
       LEFT JOIN question_meta qm ON qm.question_id = q.id
      WHERE fc.entity_type = 'query' AND fc.is_active = 1 AND q.type = 'text' AND qm.cast_hash IS NULL
     UNION ALL
     SELECT p.question_id, p.cast_hash, p.id, q.stem
       FROM polls p JOIN queries q ON q.id = p.question_id
      WHERE q.type = 'text' AND p.cast_hash IS NOT NULL
     ORDER BY cast_hash ASC`,
  ).all();
  return (results as OrganicTarget[]) ?? [];
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/** Signers that never author an answer: 4n0n, Q, @polls and the council models. */
export function botFids(env: Env): number[] {
  const raw = [
    env.ANON_FID ?? 514282,
    env.QGENT_FID ?? 975961,
    env.POLLS_FID ?? 3321680,
    env.QLAUDE_FID,
    env.QEMINI_FID,
    env.CHATQPT_FID,
  ];
  return raw.map(Number).filter(n => Number.isFinite(n) && n > 0);
}

/** Why a reply is not an answer, or null when it is a candidate. */
export function classifyReply(
  cast: Pick<HypersnapCast, 'text' | 'author' | 'parent_hash'>,
  target: Pick<OrganicTarget, 'cast_hash'>,
  bots: number[],
): SkipReason | null {
  if (cast.parent_hash && cast.parent_hash.toLowerCase() !== target.cast_hash.toLowerCase()) return 'wrong_parent';
  const text = (cast.text ?? '').trim();
  if (!text) return 'empty';
  if (bots.includes(Number(cast.author?.fid))) return 'bot';
  // "@qgent council …" summons the oracle council; the mention is stripped
  // from cast text, so the keyword at the head of the reply is the tell.
  if (/^council\b/i.test(text)) return 'summon';
  return null;
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

/** Ingest one reply cast as a public text answer on `target`. Idempotent. */
export async function ingestOrganicReply(
  env: Env,
  target: OrganicTarget,
  cast: HypersnapCast,
  deps: OrganicDeps = {},
): Promise<IngestResult> {
  const reason = classifyReply(cast, target, botFids(env));
  if (reason) return { status: 'skipped', reason };

  const existing = await env.DB.prepare(
    'SELECT id FROM answer_meta WHERE reply_cast_hash = ? LIMIT 1',
  ).bind(cast.hash).first() as { id: string } | null;
  if (existing) return { status: 'exists', answerId: existing.id };

  const fid = Number(cast.author.fid);
  const kv = env.KV_USER_PROFILES;
  const skipKey = `${SKIP_KEY_PREFIX}${cast.hash}`;
  if (kv) {
    try {
      if (await kv.get(skipKey)) return { status: 'skipped', reason: 'no_standing_cached' };
    } catch { /* KV read failure: fall through to a fresh check */ }
  }

  const standing = await (deps.standing ?? defaultStanding)(env, fid);
  if (standing === 'unknown') return { status: 'skipped', reason: 'standing_unknown' };
  if (standing === 'refused') {
    if (kv) {
      try { await kv.put(skipKey, '1', { expirationTtl: SKIP_TTL_SECONDS }); } catch { /* best effort */ }
    }
    return { status: 'skipped', reason: 'no_standing' };
  }

  // Answers.user_id is the person key (the account), not the fid.
  const userKey = await (deps.ensureUser ?? defaultEnsureUser)(env, fid, cast.author.username);
  if (userKey === null) return { status: 'skipped', reason: 'user_unavailable' };

  const now = (deps.now ?? Date.now)();
  const castMs = Date.parse(cast.timestamp ?? '');
  const createdMs = Number.isFinite(castMs) ? castMs : now;
  const createdIso = new Date(createdMs).toISOString();
  const text = cast.text.trim();
  const answerId = crypto.randomUUID();

  // The answer_meta insert is the claim on the cast hash: a concurrent ingest
  // (page view + sweep) loses here instead of writing a second Answers row.
  const claim = await env.DB.prepare(
    `INSERT INTO answer_meta (id, question_id, reply_cast_hash, replied_to_hash, responder_fid, privacy_tier, primary_value, pending, created_at)
     SELECT ?, ?, ?, ?, ?, 'public', ?, 0, ?
      WHERE NOT EXISTS (SELECT 1 FROM answer_meta WHERE reply_cast_hash = ?)`,
  ).bind(answerId, target.question_id, cast.hash, target.cast_hash, fid, text, createdMs, cast.hash).run();
  if (!claim?.meta || Number(claim.meta.changes) === 0) {
    const winner = await env.DB.prepare(
      'SELECT id FROM answer_meta WHERE reply_cast_hash = ? LIMIT 1',
    ).bind(cast.hash).first() as { id: string } | null;
    return { status: 'exists', answerId: winner?.id };
  }

  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO Answers (id, q_id, user_id, value, answer_type_id, audience, created_at, poll_id, answer_source)
         VALUES (?, ?, ?, ?, '1', 'Public', ?, ?, ?)`,
      ).bind(answerId, target.question_id, userKey, text, createdIso, target.poll_id, ORGANIC_SOURCE),
      env.DB.prepare(
        `INSERT INTO farcaster_casts (id, entity_type, entity_id, cast_hash, cast_url, caster_fid, created_at, is_active)
         VALUES (?, 'answer', ?, ?, ?, ?, ?, 1)
         ON CONFLICT (entity_type, entity_id) DO NOTHING`,
      ).bind(crypto.randomUUID(), answerId, cast.hash, castUrl(cast.hash), fid, now),
      env.DB.prepare('UPDATE queries SET pub_answers = pub_answers + 1 WHERE id = ?').bind(target.question_id),
    ]);
  } catch (err) {
    // Release the claim so the next pass can retry cleanly.
    await env.DB.prepare('DELETE FROM answer_meta WHERE id = ?').bind(answerId).run().catch(() => {});
    throw err;
  }

  if (deps.indexVector !== false) await indexAnswer(env, target, answerId, userKey, text);

  console.log(`[OrganicReply] Ingested ${cast.hash} → question ${target.question_id}${target.poll_id ? ` wave ${target.poll_id}` : ''} as ${answerId}`);
  return { status: 'ingested', answerId };
}

/**
 * Ingest a fetched conversation for one target, then drop organic answers
 * whose reply cast is gone. Deletion is confirmed by a hub lookup, never
 * inferred from absence in a capped page.
 */
export async function ingestOrganicReplies(
  env: Env,
  target: OrganicTarget,
  replies: HypersnapCast[],
  opts: { deps?: OrganicDeps; hypersnap?: Pick<HypersnapService, 'getCastByHash'> | null } = {},
): Promise<IngestStats> {
  const stats: IngestStats = { ingested: 0, existing: 0, skipped: 0, removed: 0 };
  const seen = new Set<string>();
  for (const reply of replies) {
    seen.add(reply.hash.toLowerCase());
    const r = await ingestOrganicReply(env, target, reply, opts.deps);
    if (r.status === 'ingested') stats.ingested++;
    else if (r.status === 'exists') stats.existing++;
    else stats.skipped++;
  }
  if (opts.hypersnap) {
    stats.removed = await reconcileDeletions(env, target, seen, opts.hypersnap, opts.deps);
  }
  return stats;
}

/**
 * Opportunistic ingest from a conversation read. Returns null when the cast
 * is not a text question's (or text-question wave's) surface.
 */
export async function ingestForCastHash(
  env: Env,
  castHash: string,
  replies: HypersnapCast[],
  opts: { deps?: OrganicDeps; hypersnap?: Pick<HypersnapService, 'getCastByHash'> | null } = {},
): Promise<IngestStats | null> {
  const { target } = await resolveTarget(env, castHash);
  if (!target) return null;
  return ingestOrganicReplies(env, target, replies, opts);
}

// ---------------------------------------------------------------------------
// Deletion
// ---------------------------------------------------------------------------

/** Organic answers under `target` whose reply cast was not in `seen` and no longer exists on the hub. */
export async function reconcileDeletions(
  env: Env,
  target: Pick<OrganicTarget, 'cast_hash' | 'question_id'>,
  seen: Set<string>,
  hypersnap: Pick<HypersnapService, 'getCastByHash'>,
  deps: OrganicDeps = {},
): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT a.id AS id, am.reply_cast_hash AS reply_cast_hash
       FROM answer_meta am JOIN Answers a ON a.id = am.id
      WHERE am.replied_to_hash = ? AND a.answer_source = ?`,
  ).bind(target.cast_hash, ORGANIC_SOURCE).all();
  let removed = 0;
  for (const row of (results as Array<{ id: string; reply_cast_hash: string }>) ?? []) {
    if (seen.has(row.reply_cast_hash.toLowerCase())) continue;
    let gone = false;
    try {
      gone = (await hypersnap.getCastByHash(row.reply_cast_hash)) === null;
    } catch (err) {
      console.warn(`[OrganicReply] Lookup failed for ${row.reply_cast_hash}; keeping answer ${row.id}`, err);
      continue;
    }
    if (gone && await removeOrganicAnswer(env, row.id, target.question_id, deps)) removed++;
  }
  return removed;
}

/** The organic answer for a deleted reply cast, if any. */
export async function findOrganicAnswerByCast(
  env: Env,
  replyCastHash: string,
): Promise<{ id: string; question_id: string } | null> {
  return await env.DB.prepare(
    `SELECT a.id AS id, a.q_id AS question_id
       FROM answer_meta am JOIN Answers a ON a.id = am.id
      WHERE am.reply_cast_hash = ? AND a.answer_source = ? LIMIT 1`,
  ).bind(replyCastHash, ORGANIC_SOURCE).first() as { id: string; question_id: string } | null;
}

/** Remove an organic answer and everything hanging off it. False when it was not one. */
export async function removeOrganicAnswer(
  env: Env,
  answerId: string,
  questionId: string,
  deps: OrganicDeps = {},
): Promise<boolean> {
  const del = await env.DB.prepare(
    'DELETE FROM Answers WHERE id = ? AND answer_source = ?',
  ).bind(answerId, ORGANIC_SOURCE).run();
  if (!del?.meta || Number(del.meta.changes) === 0) return false;

  await env.DB.batch([
    env.DB.prepare('DELETE FROM answer_likes WHERE answer_id = ?').bind(answerId),
    env.DB.prepare('DELETE FROM answer_meta WHERE id = ?').bind(answerId),
    env.DB.prepare("DELETE FROM farcaster_casts WHERE entity_type = 'answer' AND entity_id = ?").bind(answerId),
    env.DB.prepare('UPDATE queries SET pub_answers = MAX(0, pub_answers - 1) WHERE id = ?').bind(questionId),
  ]);

  if (deps.indexVector !== false) {
    try {
      await VectorService.fromEnv(env).deleteVectors([answerId], 'a');
    } catch { /* best effort */ }
  }

  console.log(`[OrganicReply] Removed answer ${answerId} (reply cast deleted) from question ${questionId}`);
  return true;
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export interface SweepStats extends IngestStats {
  targets: number;
  processed: number;
  errors: number;
}

/**
 * One cron pass. Walks `limit` targets past the KV cursor (wrapping at the
 * end), fetches each conversation, ingests, and reconciles deletions.
 * `all: true` walks every target in one pass (backfill / admin).
 */
export async function sweepOrganicReplies(
  env: Env,
  opts: {
    hypersnap: Pick<HypersnapService, 'getCastByHash' | 'getCastRepliesByParent'>;
    limit?: number;
    all?: boolean;
    questionId?: string;
    deps?: OrganicDeps;
  },
): Promise<SweepStats> {
  const stats: SweepStats = { targets: 0, processed: 0, ingested: 0, existing: 0, skipped: 0, removed: 0, errors: 0 };
  let targets = await listOrganicTargets(env);
  if (opts.questionId) targets = targets.filter(t => t.question_id === opts.questionId);
  stats.targets = targets.length;
  if (!targets.length) return stats;

  const kv = env.KV_USER_PROFILES;
  let batch: OrganicTarget[];
  if (opts.all || opts.questionId) {
    batch = targets;
  } else {
    const limit = Math.max(1, opts.limit ?? DEFAULT_SWEEP_LIMIT);
    let cursor = '';
    if (kv) {
      try { cursor = (await kv.get(CURSOR_KEY)) ?? ''; } catch { cursor = ''; }
    }
    const after = targets.filter(t => t.cast_hash > cursor);
    batch = after.slice(0, limit);
    if (batch.length < limit) batch = batch.concat(targets.slice(0, limit - batch.length));
    const wrapped = after.length <= limit;
    const next = wrapped ? '' : batch[batch.length - 1].cast_hash;
    if (kv) {
      try { await kv.put(CURSOR_KEY, next); } catch { /* best effort */ }
    }
  }

  for (const target of batch) {
    stats.processed++;
    try {
      const replies = await opts.hypersnap.getCastRepliesByParent(target.cast_hash, REPLIES_PER_PARENT);
      const r = await ingestOrganicReplies(env, target, replies, { deps: opts.deps, hypersnap: opts.hypersnap });
      stats.ingested += r.ingested;
      stats.existing += r.existing;
      stats.skipped += r.skipped;
      stats.removed += r.removed;
    } catch (err) {
      stats.errors++;
      console.error(`[OrganicReply] Sweep failed for cast ${target.cast_hash} (question ${target.question_id}):`, err);
    }
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Defaults + helpers
// ---------------------------------------------------------------------------

async function defaultStanding(env: Env, fid: number): Promise<AuthorStanding> {
  const standing = await accountStanding(env, fid);
  if (standing.ok) return 'ok';
  return standing.reason === 'unknown' ? 'unknown' : 'refused';
}

/** The author's profile row and account (created on first sight, like a snap answer). */
async function defaultEnsureUser(env: Env, fid: number, username?: string): Promise<number | null> {
  const user = await ensureUserExists(env, fid, username);
  return user ? user.id : null;
}

async function indexAnswer(env: Env, target: OrganicTarget, answerId: string, userKey: number, text: string): Promise<void> {
  try {
    let stem = target.stem ?? null;
    if (!stem) {
      const q = await env.DB.prepare('SELECT stem FROM queries WHERE id = ?').bind(target.question_id).first() as { stem: string } | null;
      stem = q?.stem ?? '';
    }
    const vectorService = VectorService.fromEnv(env);
    const vector = await vectorService.vectorize(`Question: ${stem} Answer: ${text}`);
    await vectorService.addVectors([{
      id: answerId,
      values: vector,
      metadata: { q_id: target.question_id, user_id: userKey, audience: 'Public', answer_type_id: 1, answer_source: ORGANIC_SOURCE },
    }], 'a');
  } catch (err) {
    console.error(`[OrganicReply] Vector index failed for ${answerId}:`, err);
  }
}
