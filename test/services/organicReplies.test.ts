/**
 * OrganicReplyService — public replies to a text question's cast become
 * public text answers. Runs against the pool's local D1 with a minimal
 * schema; Hypersnap is a stub, trust scores are injected.
 */

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  classifyReply,
  ingestOrganicReply,
  ingestOrganicReplies,
  ingestForCastHash,
  listOrganicTargets,
  resolveTarget,
  removeOrganicAnswer,
  sweepOrganicReplies,
  ORGANIC_SOURCE,
  type OrganicDeps,
} from '../../worker/services/OrganicReplyService';
import type { HypersnapCast } from '../../worker/services/HypersnapService';

const Q_TEXT = 'q-org-text';
const Q_MC = 'q-org-mc';
const Q_LEGACY = 'q-org-legacy';
const CAST_TEXT = '0xaaaa000000000000000000000000000000000001';
const CAST_MC = '0xbbbb000000000000000000000000000000000002';
const CAST_LEGACY = '0xcccc000000000000000000000000000000000003';
const CAST_WAVE = '0xdddd000000000000000000000000000000000004';
const POLL_ID = 'poll-org-1';
const ANON = 514282;
const ACCOUNT_BASE = 2 ** 40;
const QGENT = 975961;

const deps: OrganicDeps = {
  standing: async (_env, fid) => (fid === 666 ? 'refused' : fid === 777 ? 'unknown' : 'ok'),
  // The person key is the account id, never the fid: rows must carry this, not the fid.
  ensureUser: async (e, fid, username) => {
    if (fid === 888) return null;
    await e.DB.prepare('INSERT OR IGNORE INTO Users (fid, fname) VALUES (?, ?)').bind(fid, username ?? `user-${fid}`).run();
    return ACCOUNT_BASE + fid;
  },
  indexVector: false,
};

function reply(hash: string, parent: string, fid: number, text: string, extra: Partial<HypersnapCast> = {}): HypersnapCast {
  return {
    hash, text, parent_hash: parent, parent_url: null, embeds: [],
    author: { fid, username: `u${fid}` },
    timestamp: '2026-09-23T01:02:03.000Z',
    ...extra,
  };
}

function hubWith(existing: Set<string>, replies: Record<string, HypersnapCast[]> = {}) {
  return {
    async getCastByHash(hash: string) {
      return existing.has(hash) ? reply(hash, CAST_TEXT, 1, 'x') : null;
    },
    async getCastRepliesByParent(parent: string) {
      return replies[parent] ?? [];
    },
  };
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...binds).first() as { n: number } | null;
  return Number(row?.n ?? 0);
}

describe('OrganicReplyService', () => {
  beforeAll(async () => {
    const ddl = [
      `CREATE TABLE IF NOT EXISTS queries (id TEXT PRIMARY KEY, stem TEXT, type TEXT, a_options TEXT, pub_answers INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS question_meta (question_id TEXT PRIMARY KEY, cast_hash TEXT, cast_status TEXT, author_fid INTEGER, is_anon INTEGER, answer_type_id TEXT, value_schema TEXT, topic_id TEXT, canonical_id TEXT, created_at INTEGER, updated_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, question_id TEXT NOT NULL, closes_at TEXT NOT NULL, eligibility_gate TEXT, options_config TEXT, author_fid INTEGER, cast_hash TEXT, channel_id TEXT, kind TEXT NOT NULL DEFAULT 'measure', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS Answers (id TEXT PRIMARY KEY, q_id TEXT NOT NULL, user_id INTEGER NOT NULL, value TEXT NOT NULL, answer_type_id TEXT NOT NULL, audience TEXT NOT NULL, created_at TEXT NOT NULL, poll_id TEXT, answer_source TEXT NOT NULL DEFAULT 'human')`,
      `CREATE TABLE IF NOT EXISTS answer_meta (id TEXT PRIMARY KEY, question_id TEXT NOT NULL, reply_cast_hash TEXT, replied_to_hash TEXT, responder_fid INTEGER, privacy_tier TEXT NOT NULL, storage_ref TEXT, primary_value TEXT, answer_index INTEGER, pending INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS farcaster_casts (id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, cast_hash TEXT NOT NULL, cast_url TEXT NOT NULL, caster_fid INTEGER NOT NULL, is_active INTEGER DEFAULT 1, last_checked_at INTEGER, created_at INTEGER NOT NULL, UNIQUE(entity_type, entity_id))`,
      `CREATE TABLE IF NOT EXISTS Users (fid INTEGER PRIMARY KEY, fname TEXT, display_name TEXT, pfp_url TEXT)`,
      `CREATE TABLE IF NOT EXISTS answer_likes (answer_id TEXT, user_id INTEGER)`,
    ];
    for (const sql of ddl) await env.DB.prepare(sql).run();
  });

  beforeEach(async () => {
    for (const t of ['Answers', 'answer_meta', 'farcaster_casts', 'answer_likes', 'polls', 'question_meta', 'Users']) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.prepare(`DELETE FROM queries WHERE id IN (?, ?, ?)`).bind(Q_TEXT, Q_MC, Q_LEGACY).run();
    await env.DB.prepare(
      `INSERT INTO queries (id, stem, type, pub_answers) VALUES (?, 'text q', 'text', 0), (?, 'mc q', 'mc', 0), (?, 'legacy text q', 'text', 0)`,
    ).bind(Q_TEXT, Q_MC, Q_LEGACY).run();
    await env.DB.prepare(
      `INSERT INTO question_meta (question_id, cast_hash, cast_status, author_fid, is_anon, answer_type_id, created_at, updated_at)
       VALUES (?, ?, 'active', 10, 0, 'text', 1, 1), (?, ?, 'active', 10, 0, 'mc', 1, 1)`,
    ).bind(Q_TEXT, CAST_TEXT, Q_MC, CAST_MC).run();
    await env.DB.prepare(
      `INSERT INTO farcaster_casts (id, entity_type, entity_id, cast_hash, cast_url, caster_fid, created_at) VALUES ('fc-legacy', 'query', ?, ?, 'u', 10, 1)`,
    ).bind(Q_LEGACY, CAST_LEGACY).run();
    await env.DB.prepare(
      `INSERT INTO polls (id, question_id, closes_at, cast_hash, created_at) VALUES (?, ?, '2030-01-01T00:00:00Z', ?, '2026-09-23T00:00:00Z')`,
    ).bind(POLL_ID, Q_TEXT, CAST_WAVE).run();
    try { await env.KV_USER_PROFILES.delete('organic_sweep:cursor'); } catch { /* absent */ }
  });

  it('classifies replies: empty, bot, summon, wrong parent', () => {
    const t = { cast_hash: CAST_TEXT };
    const bots = [ANON, QGENT];
    expect(classifyReply(reply('0x1', CAST_TEXT, 42, '   '), t, bots)).toBe('empty');
    expect(classifyReply(reply('0x1', CAST_TEXT, ANON, 'anon relay'), t, bots)).toBe('bot');
    expect(classifyReply(reply('0x1', CAST_TEXT, 42, 'council please'), t, bots)).toBe('summon');
    expect(classifyReply(reply('0x1', CAST_MC, 42, 'hi'), t, bots)).toBe('wrong_parent');
    expect(classifyReply(reply('0x1', CAST_TEXT, 42, 'the council of elders'), t, bots)).toBeNull();
    expect(classifyReply(reply('0x1', CAST_TEXT.toUpperCase(), 42, 'a real answer'), t, bots)).toBeNull();
  });

  it('resolves text question casts, wave casts and legacy farcaster_casts rows; refuses non-text', async () => {
    expect((await resolveTarget(env, CAST_TEXT)).target).toMatchObject({ question_id: Q_TEXT, poll_id: null });
    expect((await resolveTarget(env, CAST_WAVE)).target).toMatchObject({ question_id: Q_TEXT, poll_id: POLL_ID });
    expect((await resolveTarget(env, CAST_LEGACY)).target).toMatchObject({ question_id: Q_LEGACY, poll_id: null });
    expect(await resolveTarget(env, CAST_MC)).toMatchObject({ target: null, reason: 'non_text' });
    expect(await resolveTarget(env, '0xnope')).toMatchObject({ target: null, reason: 'unknown_cast' });
    const targets = await listOrganicTargets(env);
    expect(targets.map(t => t.cast_hash).sort()).toEqual([CAST_TEXT, CAST_LEGACY, CAST_WAVE].sort());
  });

  it('ingests a reply as a public text answer with every companion row', async () => {
    const target = (await resolveTarget(env, CAST_TEXT)).target!;
    const r = await ingestOrganicReply(env, target, reply('0xr1', CAST_TEXT, 42, '  my answer  '), deps);
    expect(r.status).toBe('ingested');

    const a = await env.DB.prepare('SELECT * FROM Answers WHERE id = ?').bind(r.answerId).first() as Record<string, unknown>;
    expect(a).toMatchObject({
      q_id: Q_TEXT, user_id: ACCOUNT_BASE + 42, value: 'my answer', answer_type_id: '1', audience: 'Public',
      poll_id: null, answer_source: ORGANIC_SOURCE, created_at: '2026-09-23T01:02:03.000Z',
    });
    const m = await env.DB.prepare('SELECT * FROM answer_meta WHERE id = ?').bind(r.answerId).first() as Record<string, unknown>;
    expect(m).toMatchObject({ question_id: Q_TEXT, reply_cast_hash: '0xr1', replied_to_hash: CAST_TEXT, responder_fid: 42, privacy_tier: 'public', primary_value: 'my answer', pending: 0 });
    const fc = await env.DB.prepare("SELECT * FROM farcaster_casts WHERE entity_type = 'answer' AND entity_id = ?").bind(r.answerId).first() as Record<string, unknown>;
    expect(fc).toMatchObject({ cast_hash: '0xr1', caster_fid: 42, cast_url: 'https://forkcaster.xyz/~/conversations/0xr1' });
    expect(await count('SELECT pub_answers AS n FROM queries WHERE id = ?', Q_TEXT)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM Users WHERE fid = 42')).toBe(1);
  });

  it('is idempotent and honours the qbase write path claim on a cast hash', async () => {
    const target = (await resolveTarget(env, CAST_TEXT)).target!;
    const first = await ingestOrganicReply(env, target, reply('0xr2', CAST_TEXT, 42, 'once'), deps);
    const again = await ingestOrganicReply(env, target, reply('0xr2', CAST_TEXT, 42, 'once'), deps);
    expect(again).toMatchObject({ status: 'exists', answerId: first.answerId });
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(1);
    expect(await count('SELECT pub_answers AS n FROM queries WHERE id = ?', Q_TEXT)).toBe(1);

    // A reply cast qbase itself posted for a public answer is already in answer_meta.
    await env.DB.prepare(
      `INSERT INTO answer_meta (id, question_id, reply_cast_hash, replied_to_hash, responder_fid, privacy_tier, created_at) VALUES ('own-1', ?, '0xown', ?, 42, 'public', 1)`,
    ).bind(Q_TEXT, CAST_TEXT).run();
    const own = await ingestOrganicReply(env, target, reply('0xown', CAST_TEXT, 42, 'from qbase'), deps);
    expect(own).toMatchObject({ status: 'exists', answerId: 'own-1' });
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(1);
  });

  it('skips bots, summons, authors without standing and undecided checks without writing', async () => {
    const target = (await resolveTarget(env, CAST_TEXT)).target!;
    expect((await ingestOrganicReply(env, target, reply('0xb', CAST_TEXT, ANON, 'relay'), deps)).reason).toBe('bot');
    expect((await ingestOrganicReply(env, target, reply('0xc', CAST_TEXT, 42, 'council'), deps)).reason).toBe('summon');
    expect((await ingestOrganicReply(env, target, reply('0xl', CAST_TEXT, 666, 'spam'), deps)).reason).toBe('no_standing');
    expect((await ingestOrganicReply(env, target, reply('0xl', CAST_TEXT, 666, 'spam'), deps)).reason).toBe('no_standing_cached');
    expect((await ingestOrganicReply(env, target, reply('0xu', CAST_TEXT, 777, 'later'), deps)).reason).toBe('standing_unknown');
    // An undecided check leaves no marker: the same reply is taken once the node answers.
    expect((await ingestOrganicReply(env, target, reply('0xu', CAST_TEXT, 777, 'later'), deps)).reason).toBe('standing_unknown');
    expect((await ingestOrganicReply(env, target, reply('0xn', CAST_TEXT, 888, 'no row'), deps)).reason).toBe('user_unavailable');
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM answer_meta')).toBe(0);
    expect(await count('SELECT pub_answers AS n FROM queries WHERE id = ?', Q_TEXT)).toBe(0);
  });

  it('attaches a reply to a wave cast to that wave, and ignores mc casts', async () => {
    const wave = await ingestForCastHash(env, CAST_WAVE, [reply('0xw1', CAST_WAVE, 42, 'wave answer')], { deps });
    expect(wave).toMatchObject({ ingested: 1 });
    const a = await env.DB.prepare('SELECT poll_id, q_id FROM Answers').first() as Record<string, unknown>;
    expect(a).toMatchObject({ poll_id: POLL_ID, q_id: Q_TEXT });
    expect(await ingestForCastHash(env, CAST_MC, [reply('0xm1', CAST_MC, 42, 'yes')], { deps })).toBeNull();
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(1);
  });

  it('removes an organic answer whose reply cast is gone, confirmed by hub lookup', async () => {
    const target = (await resolveTarget(env, CAST_TEXT)).target!;
    const keep = reply('0xk', CAST_TEXT, 42, 'keep');
    const gone = reply('0xg', CAST_TEXT, 43, 'gone');
    const unseen = reply('0xs', CAST_TEXT, 44, 'still there, just past the page');
    await ingestOrganicReplies(env, target, [keep, gone, unseen], { deps });
    expect(await count('SELECT pub_answers AS n FROM queries WHERE id = ?', Q_TEXT)).toBe(3);

    const hub = hubWith(new Set(['0xk', '0xs']));
    const r = await ingestOrganicReplies(env, target, [keep], { deps, hypersnap: hub });
    expect(r).toMatchObject({ ingested: 0, existing: 1, removed: 1 });
    const left = await env.DB.prepare('SELECT value FROM Answers ORDER BY value').all();
    expect(left.results.map(x => x.value)).toEqual(['keep', 'still there, just past the page']);
    expect(await count('SELECT COUNT(*) AS n FROM answer_meta')).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM farcaster_casts WHERE entity_type = 'answer'")).toBe(2);
    expect(await count('SELECT pub_answers AS n FROM queries WHERE id = ?', Q_TEXT)).toBe(2);
  });

  it('removeOrganicAnswer never touches a qbase-native answer', async () => {
    await env.DB.prepare(
      `INSERT INTO Answers (id, q_id, user_id, value, answer_type_id, audience, created_at) VALUES ('native', ?, 42, 'mine', '1', 'Public', 'now')`,
    ).bind(Q_TEXT).run();
    expect(await removeOrganicAnswer(env, 'native', Q_TEXT, deps)).toBe(false);
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(1);
  });

  it('sweeps targets past a cursor and wraps, walking every cast with all: true', async () => {
    const hub = hubWith(new Set(), {
      [CAST_TEXT]: [reply('0xt1', CAST_TEXT, 42, 'a'), reply('0xt2', CAST_TEXT, 43, 'b')],
      [CAST_LEGACY]: [reply('0xl1', CAST_LEGACY, 44, 'c')],
      [CAST_WAVE]: [reply('0xw9', CAST_WAVE, 45, 'd')],
    });
    const all = await sweepOrganicReplies(env, { hypersnap: hub, all: true, deps });
    expect(all).toMatchObject({ targets: 3, processed: 3, ingested: 4, errors: 0 });
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(4);

    // Cron-sized steps: two per pass, cursor in KV, wrap after the end.
    const one = await sweepOrganicReplies(env, { hypersnap: hub, limit: 2, deps });
    expect(one).toMatchObject({ processed: 2, ingested: 0, existing: expect.any(Number) });
    const two = await sweepOrganicReplies(env, { hypersnap: hub, limit: 2, deps });
    expect(two.processed).toBe(2);
    expect(await count('SELECT COUNT(*) AS n FROM Answers')).toBe(4);

    const only = await sweepOrganicReplies(env, { hypersnap: hub, questionId: Q_LEGACY, deps });
    expect(only).toMatchObject({ targets: 1, processed: 1 });
  });
});
