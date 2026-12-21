/**
 * Account standing: qbase's own "is this an established account?" check, and
 * the two things it gates. It replaced a third-party reputation score
 * (DECISIONS.md 2026-12-15), so the rules pinned here are the whole rule:
 *
 *   - a World ID credential on the qbase account passes, whatever the account;
 *   - otherwise a pre-fork account (FID < 2^32) with 25+ followers passes;
 *   - a native account never passes on followers: both are free to create;
 *   - when the node cannot be asked the answer is `unknown`: refused for now,
 *     never cached, and never reported as "not established".
 *
 * The quiz airdrops ask for the World ID credential alone.
 */

import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
  STANDING_MIN_FOLLOWERS,
  accountStanding,
  hasWorldCredential,
  standingRefusal,
} from '../../worker/services/StandingService';
import { _resetAccountCaches } from '../../worker/services/accounts/AccountService';
import { resetHypersnapFailover } from '../../worker/services/hypersnapFailover';
import { initCastRouter } from '../../worker/services/casting';
import { hubSignerLookup } from '../../worker/services/casting/hubSignerLookup';
import { mentionsQ } from '../../worker/routes/webhooks';

const NODE = 'https://node.test';
const ACCOUNT = 2 ** 40;
const NATIVE = 2 ** 32;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Followers the fake node reports per fid; `null` = the node does not know the account. */
const followers = new Map<number, number | null>();
/** FIDs neither API holds: /v2 answers with its hollow record, /v1 with no messages. */
const absent = new Set<number>();
let nodeUp = true;
let calls: string[] = [];

const testEnv = () => ({
  DB: env.DB,
  KV_USER_PROFILES: env.KV_USER_PROFILES,
  HYPERSNAP_ENDPOINT: NODE,
  HUB_ENDPOINT: NODE,
});

describe('account standing', () => {
  beforeAll(async () => {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS account_credentials (account_id INTEGER, kind TEXT, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS account_migration (id INTEGER PRIMARY KEY, state TEXT, rewritten_at INTEGER)`,
      `INSERT OR REPLACE INTO account_migration (id, state, rewritten_at) VALUES (1, 'rewritten', 1)`,
      `DELETE FROM account_credentials`,
      // 101: a pre-fork account whose owner verified with World ID.
      `INSERT INTO account_credentials (account_id, kind, value) VALUES (${ACCOUNT + 1}, 'farcaster', '101'), (${ACCOUNT + 1}, 'world', 'nullifier-101')`,
      // A native account whose owner verified with World ID.
      `INSERT INTO account_credentials (account_id, kind, value) VALUES (${ACCOUNT + 2}, 'farcaster', '${NATIVE + 5}'), (${ACCOUNT + 2}, 'world', 'nullifier-native')`,
      // 102: on qbase, signed in with Farcaster and a passkey, no World ID.
      `INSERT INTO account_credentials (account_id, kind, value) VALUES (${ACCOUNT + 3}, 'farcaster', '102'), (${ACCOUNT + 3}, 'passkey', 'zQmPasskey')`,
    ]) await env.DB.prepare(sql).run();
  });

  beforeEach(async () => {
    _resetAccountCaches();
    resetHypersnapFailover();
    followers.clear();
    absent.clear();
    nodeUp = true;
    calls = [];
    for (const { name } of (await env.KV_USER_PROFILES.list({ prefix: 'standing:' })).keys) {
      await env.KV_USER_PROFILES.delete(name);
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      calls.push(url.pathname);
      if (url.origin !== NODE) throw new Error(`unexpected host ${url.origin}`);
      if (!nodeUp) return new Response('down', { status: 503 });
      if (url.pathname === '/v2/farcaster/user/bulk') {
        const asked = url.searchParams.get('fids')!.split(',').map(Number);
        const users: unknown[] = asked
          .filter(f => followers.get(f) !== undefined && followers.get(f) !== null)
          .map(f => ({ object: 'user', fid: f >= NATIVE ? String(f) : f, username: `u${f}`, follower_count: followers.get(f) }));
        // What hs1 returns for a FID it has never seen (measured 2026-12-21).
        for (const f of asked.filter(f => absent.has(f))) {
          users.push({ object: 'user', fid: f, username: `fid:${f}`, custody_address: '', registered_at: '', profile: { bio: { text: '' } }, follower_count: 0, following_count: 0 });
        }
        return json({ users });
      }
      // The bare hub API knows the profile but counts no followers.
      if (url.pathname === '/v1/userDataByFid') {
        const fid = Number(url.searchParams.get('fid'));
        if (absent.has(fid)) return json({ messages: [], nextPageToken: '' });
        return json({ messages: [{ data: { type: 'MESSAGE_TYPE_USER_DATA_ADD', fid, userDataBody: { type: 'USER_DATA_TYPE_USERNAME', value: `u${fid}` } } }] });
      }
      if (url.pathname === '/v1/verificationsByFid') return json({ messages: [] });
      return new Response('not found', { status: 404 });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a World ID credential passes without asking the node, for a native account too', async () => {
    expect(await hasWorldCredential(testEnv(), 101)).toBe(true);
    expect(await accountStanding(testEnv(), 101)).toEqual({ ok: true, via: 'world' });
    expect(await accountStanding(testEnv(), NATIVE + 5)).toEqual({ ok: true, via: 'world' });
    expect(calls).toEqual([]);
  });

  it('other credentials are not World ID', async () => {
    expect(await hasWorldCredential(testEnv(), 102)).toBe(false);
    expect(await hasWorldCredential(testEnv(), 999_999)).toBe(false); // not on qbase at all
  });

  it('a pre-fork account passes at the follower floor and fails one below it', async () => {
    followers.set(102, STANDING_MIN_FOLLOWERS);
    followers.set(103, STANDING_MIN_FOLLOWERS - 1);
    expect(STANDING_MIN_FOLLOWERS).toBe(25);
    expect(await accountStanding(testEnv(), 102)).toEqual({ ok: true, via: 'established' });
    expect(await accountStanding(testEnv(), 103)).toEqual({ ok: false, reason: 'few_followers' });
  });

  it('a native account does not pass on followers, however many, and the node is not asked', async () => {
    followers.set(NATIVE + 9, 50_000);
    expect(await accountStanding(testEnv(), NATIVE + 9)).toEqual({ ok: false, reason: 'native_account' });
    expect(calls).toEqual([]);
  });

  it('is unknown, and not cached, when the node is down; the next call asks again', async () => {
    followers.set(104, 400);
    nodeUp = false;
    expect(await accountStanding(testEnv(), 104)).toEqual({ ok: false, reason: 'unknown' });
    expect(await env.KV_USER_PROFILES.get('standing:104')).toBeNull();
    nodeUp = true;
    resetHypersnapFailover();
    expect(await accountStanding(testEnv(), 104)).toEqual({ ok: true, via: 'established' });
  });

  it('is unknown when only the hub API answers: a profile without a follower count clears nobody', async () => {
    followers.set(105, null); // /v2 returns no such user; /v1 still has the profile
    expect(await accountStanding(testEnv(), 105)).toEqual({ ok: false, reason: 'unknown' });
    expect(calls).toContain('/v1/userDataByFid');
    expect(await env.KV_USER_PROFILES.get('standing:105')).toBeNull();
  });

  it('a Farcaster account the node has never seen is refused as not on Hypersnap, not asked to retry', async () => {
    absent.add(3_400_000); // registered on Farcaster after the fork
    expect(await accountStanding(testEnv(), 3_400_000)).toEqual({ ok: false, reason: 'not_on_hypersnap' });
    expect(JSON.parse((await env.KV_USER_PROFILES.get('standing:3400000'))!)).toEqual({ ok: false, reason: 'not_on_hypersnap' });
    expect(standingRefusal({ ok: false, reason: 'not_on_hypersnap' })).toMatch(/not on Hypersnap/);
    expect(standingRefusal({ ok: false, reason: 'not_on_hypersnap' })).toMatch(/World ID/);
  });

  it('an absent account is still unknown while the node is down: absence needs an answer', async () => {
    absent.add(3_400_001);
    nodeUp = false;
    expect(await accountStanding(testEnv(), 3_400_001)).toEqual({ ok: false, reason: 'unknown' });
    expect(await env.KV_USER_PROFILES.get('standing:3400001')).toBeNull();
  });

  it('caches a decided answer and serves it without the node', async () => {
    followers.set(106, 30);
    followers.set(107, 2);
    await accountStanding(testEnv(), 106);
    await accountStanding(testEnv(), 107);
    expect(JSON.parse((await env.KV_USER_PROFILES.get('standing:106'))!)).toEqual({ ok: true, via: 'established' });
    expect(JSON.parse((await env.KV_USER_PROFILES.get('standing:107'))!)).toEqual({ ok: false, reason: 'few_followers' });
    calls = [];
    followers.set(106, 0);
    expect(await accountStanding(testEnv(), 106)).toEqual({ ok: true, via: 'established' });
    expect(calls).toEqual([]);
  });

  it('refuses a value that is not a fid', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(await accountStanding(testEnv(), bad)).toEqual({ ok: false, reason: 'unknown' });
    }
    expect(calls).toEqual([]);
  });

  it('tells a refused person what to do, and an unchecked one to retry', () => {
    expect(standingRefusal({ ok: true, via: 'world' })).toBe('');
    expect(standingRefusal({ ok: false, reason: 'unknown' })).toMatch(/try again/i);
    expect(standingRefusal({ ok: false, reason: 'few_followers' })).toMatch(/World ID/);
    expect(standingRefusal({ ok: false, reason: 'native_account' })).toMatch(/World ID/);
  });
});

describe('bot accounts cast with their own keys', () => {
  const KEY = '0x' + '33'.repeat(32);
  const POLLS = 3321680;

  beforeAll(async () => {
    await env.DB.exec(
      "CREATE TABLE IF NOT EXISTS user_signers (id INTEGER PRIMARY KEY AUTOINCREMENT, fid INTEGER NOT NULL, signer_uuid TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_approval', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, provider TEXT NOT NULL DEFAULT 'neynar', sealed_key TEXT)",
    );
    // What prod holds for every bot and person today: a row from the retired signer service.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user_signers (fid, signer_uuid, public_key, status, provider) VALUES (?, 'retired-uuid-polls', '0xpk', 'approved', 'neynar')`,
    ).bind(POLLS).run();
  });

  beforeEach(() => resetHypersnapFailover());
  afterEach(() => vi.restoreAllMocks());

  it('@polls publishes through the node, signed by POLLS_SIGNER_KEY', async () => {
    const submitted: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      submitted.push(url.href);
      return json({ hash: '0xpollcast' });
    });
    const e = { DB: env.DB, HYPERSNAP_ENDPOINT: NODE, HUB_ENDPOINT: NODE, POLLS_SIGNER_KEY: KEY };
    const router = initCastRouter(e);
    expect(router.listProviders()).toEqual(['hypersnap']);
    const result = await router.publish({ fid: POLLS, text: 'New poll: which one?' }, e);
    expect(result).toMatchObject({ provider: 'hypersnap', author_fid: POLLS });
    expect(submitted).toEqual([`${NODE}/v1/submitMessage`]);
  });

  it('without its key a bot has no signer: a row from the retired signer service does not count', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ hash: '0xnever' }));
    const e = { DB: env.DB, HYPERSNAP_ENDPOINT: NODE, HUB_ENDPOINT: NODE };
    expect(await hubSignerLookup(POLLS, e)).toBeNull();
    const err = await initCastRouter(e).publish({ fid: POLLS, text: 'New poll' }, e).catch(x => x);
    expect(String(err.message)).toMatch(/no signer/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a left-over third-party key adds no provider', () => {
    const e = { HYPERSNAP_ENDPOINT: NODE, NEYNAR_API_KEY: 'left-over', NEYNAR_ANON_BOT_SIGNER_UUID: 'left-over' };
    expect(initCastRouter(e).listProviders()).toEqual(['hypersnap']);
    expect(() => initCastRouter({ NEYNAR_API_KEY: 'left-over' })).toThrow(/No cast providers/);
  });
});

describe('a cast that mentions Q', () => {
  const Q = 975961;
  const cast = (over: Record<string, unknown>) =>
    ({ hash: '0xabc', text: 'hey', author: { fid: 7, username: 'seven' }, ...over }) as Parameters<typeof mentionsQ>[0];
  const e = { QGENT_FID: String(Q) } as Parameters<typeof mentionsQ>[1];

  it('is recognised from mentioned_fids or mentioned_profiles, number or string', () => {
    expect(mentionsQ(cast({ mentioned_fids: [3, Q] }), e)).toBe(true);
    expect(mentionsQ(cast({ mentioned_fids: [String(Q)] }), e)).toBe(true);
    expect(mentionsQ(cast({ mentioned_profiles: [{ fid: Q, username: 'qgent' }] }), e)).toBe(true);
  });

  it('is not a mention when Q is absent, or when Q wrote the cast', () => {
    expect(mentionsQ(cast({}), e)).toBe(false);
    expect(mentionsQ(cast({ mentioned_fids: [3, 4] }), e)).toBe(false);
    expect(mentionsQ(cast({ mentioned_fids: [Q], author: { fid: Q, username: 'qgent' } }), e)).toBe(false);
  });
});
