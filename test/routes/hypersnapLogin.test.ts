/**
 * Sign in with Hypersnap: a SIWE message signed by an account's custody
 * address, checked against the node. Covers a legacy and a native account,
 * the refusals (not the custody address, replayed nonce, unknown account),
 * and linking an account to an existing qbase account.
 *
 * Real signatures from local keys; the node is a scripted global fetch.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import migration from '../../migrations/0076_accounts.sql?raw';
import { handleHypersnapRoutes } from '../../worker/routes/hypersnap';
import { handleAccountRoutes } from '../../worker/routes/account';
import { requireFlexibleAuth } from '../../worker/middleware/auth';
import { setSiweDepsForTests } from '../../worker/services/accounts/SiweLogin';
import { _resetAccountCaches } from '../../worker/services/accounts/AccountService';
import { ACCOUNT_ID_MIN } from '../../worker/services/accounts/migrationSql';
import { resetHypersnapFailover } from '../../worker/services/hypersnapFailover';

const ORIGIN = 'https://qbase.tech';
const NODE = 'https://node.test';
const LEGACY_FID = 424_242;
const NATIVE_FID = 4_294_967_999;
const legacy = privateKeyToAccount(generatePrivateKey());
const native = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const custody = new Map<number, string>([
  [LEGACY_FID, legacy.address.toLowerCase()],
  [NATIVE_FID, native.address.toLowerCase()],
]);
const testEnv = { ...env, HYPERSNAP_ENDPOINT: NODE, HUB_ENDPOINT: NODE, HOSTNAME: 'qbase.tech', FC_DATA_PROVIDER_ORDER: 'hypersnap', NEYNAR_API_KEY: '' };

async function call(handler: typeof handleHypersnapRoutes, path: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  headers.set('CF-Connecting-IP', `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`);
  const res = await handler(new Request(`${ORIGIN}${path}`, { ...init, headers }), testEnv);
  return { status: res!.status, body: await res!.json().catch(() => null) as Record<string, any> };
}

async function siweBody(who: typeof legacy) {
  const nonce = (await call(handleAccountRoutes, '/api/auth/siwe/nonce')).body.nonce;
  const message = createSiweMessage({
    address: who.address, chainId: 1, domain: 'qbase.tech', nonce, uri: ORIGIN, version: '1',
    statement: 'Sign in to qbase with your Hypersnap account.',
    issuedAt: new Date(), expirationTime: new Date(Date.now() + 5 * 60_000),
  });
  return { message, signature: await who.signMessage({ message }) };
}
const verify = async (who: typeof legacy, fid: unknown, extra: Record<string, unknown> = {}, token?: string) =>
  call(handleHypersnapRoutes, '/api/auth/hypersnap/verify', { method: 'POST', body: JSON.stringify({ ...(await siweBody(who)), fid, ...extra }) }, token);
const whoAmI = (token: string) => requireFlexibleAuth(new Request(`${ORIGIN}/x`, { headers: { Authorization: `Bearer ${token}` } }), testEnv);

describe('Sign in with Hypersnap', () => {
  beforeAll(async () => {
    _resetAccountCaches();
    resetHypersnapFailover();
    setSiweDepsForTests({ resolveEnsName: async () => { throw new Error('ENS must not be consulted'); }, verifyViaRpc: async () => false });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== NODE) throw new Error(`unexpected fetch to ${url.origin}`);
      if (url.pathname === '/v2/farcaster/user/bulk') {
        const users = (url.searchParams.get('fids') ?? '').split(',').map(Number).filter(f => custody.has(f))
          .map(f => ({ fid: f >= 2 ** 32 ? String(f) : f, username: f >= 2 ** 32 ? `fid:${f}` : 'legacyuser', custody_address: custody.get(f) }));
        return Response.json({ users });
      }
      return new Response('nope', { status: 404 });
    });

    await env.DB.batch(['Users', 'accounts', 'account_credentials', 'account_migration', 'account_rewrite_log'].map(t => env.DB.prepare(`DROP TABLE IF EXISTS ${t}`)));
    await env.DB.prepare(`CREATE TABLE Users (fid INTEGER PRIMARY KEY, fname TEXT, display_name TEXT, profile_source TEXT, quil_address TEXT)`).run();
    for (const t of [
      `CREATE TABLE IF NOT EXISTS Answers (id TEXT PRIMARY KEY, q_id TEXT, user_id INTEGER, audience TEXT)`,
      `CREATE TABLE IF NOT EXISTS quiz_completions (id TEXT PRIMARY KEY, user_id INTEGER)`,
      `CREATE TABLE IF NOT EXISTS queries (id TEXT PRIMARY KEY, owner_id INTEGER, coiner_fid INTEGER)`,
      `CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, author_fid INTEGER)`,
      `CREATE TABLE IF NOT EXISTS anon_attributions (id TEXT PRIMARY KEY, public_id TEXT, author_tag TEXT, type TEXT)`,
    ]) await env.DB.prepare(t).run();
    for (const stmt of migration.replace(/--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
  });
  afterAll(() => { setSiweDepsForTests(null); vi.unstubAllGlobals(); });

  it('is refused before the account cutover', async () => {
    const r = await call(handleHypersnapRoutes, '/api/auth/hypersnap/verify', { method: 'POST', body: JSON.stringify({ message: 'x', signature: '0x00', fid: LEGACY_FID }) });
    expect(r).toMatchObject({ status: 503, body: { error: 'accounts_not_ready' } });
  });

  it('signs a legacy account in: qbase account id as the key, the FID as its credential', async () => {
    await env.DB.prepare(`INSERT INTO account_migration (id, state, rewritten_at) VALUES (1, 'rewritten', 1)`).run();
    _resetAccountCaches();

    const r = await verify(legacy, LEGACY_FID);
    expect(r.status).toBe(200);
    expect(r.body.fid).toBe(LEGACY_FID);
    expect(r.body.accountId).toBeGreaterThanOrEqual(ACCOUNT_ID_MIN);
    expect(await whoAmI(r.body.sessionToken)).toMatchObject({ authenticated: true, accountId: r.body.accountId, userKey: r.body.accountId, fid: LEGACY_FID, via: 'hypersnap' });
    expect(await env.DB.prepare(`SELECT value FROM account_credentials WHERE kind = 'farcaster' AND account_id = ?`).bind(r.body.accountId).first()).toEqual({ value: String(LEGACY_FID) });

    // The same custody address again lands in the same account.
    expect((await verify(legacy, LEGACY_FID)).body.accountId).toBe(r.body.accountId);
  });

  it('signs a native account in (no chain, FID above 2^32, sent by the node as a string)', async () => {
    const r = await verify(native, NATIVE_FID);
    expect(r.status).toBe(200);
    expect(await whoAmI(r.body.sessionToken)).toMatchObject({ authenticated: true, fid: NATIVE_FID, via: 'hypersnap' });
    // A decimal string for the fid is accepted too: that is how the node spells it.
    expect((await verify(native, String(NATIVE_FID))).body.accountId).toBe(r.body.accountId);
  });

  it('never gives a session to an address that is not the custody address of the claimed account', async () => {
    const r = await verify(stranger, LEGACY_FID);
    expect(r).toMatchObject({ status: 403, body: { error: 'not_custody_address' } });
    // Holding one account does not open another.
    expect((await verify(native, LEGACY_FID)).body.error).toBe('not_custody_address');
    expect((await verify(legacy, 31_337)).body.error).toBe('account_not_found');
    expect((await verify(legacy, 'abc')).body.error).toBe('invalid_fid');
    expect((await verify(legacy, 2 ** 41)).body.error).toBe('invalid_fid');
  });

  it('rejects a replayed message and a forged signature', async () => {
    const body = { ...(await siweBody(legacy)), fid: LEGACY_FID };
    const post = () => call(handleHypersnapRoutes, '/api/auth/hypersnap/verify', { method: 'POST', body: JSON.stringify(body) });
    expect((await post()).status).toBe(200);
    expect((await post()).body.error).toBe('nonce_expired');

    const forged = { ...(await siweBody(legacy)), fid: LEGACY_FID };
    forged.signature = await stranger.signMessage({ message: forged.message });
    expect((await call(handleHypersnapRoutes, '/api/auth/hypersnap/verify', { method: 'POST', body: JSON.stringify(forged) })).body.error).toBe('bad_signature');
  });

  it('links a Hypersnap account to a qbase account that signed in another way', async () => {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const fid = 555_001;
    custody.set(fid, wallet.address.toLowerCase());
    setSiweDepsForTests({ resolveEnsName: async () => null, verifyViaRpc: async () => false });
    const eth = await call(handleAccountRoutes, '/api/auth/siwe/verify', { method: 'POST', body: JSON.stringify(await siweBody(stranger)) });
    expect(eth.status).toBe(200);
    expect((await whoAmI(eth.body.sessionToken)).fid).toBeUndefined();

    expect((await verify(wallet, fid, { link: true })).status).toBe(401); // linking needs a session
    const linked = await verify(wallet, fid, { link: true }, eth.body.sessionToken);
    expect(linked.body).toEqual({ linked: 'farcaster', fid });
    _resetAccountCaches();
    expect(await whoAmI(eth.body.sessionToken)).toMatchObject({ accountId: eth.body.accountId, fid });

    // And signing in with that custody address now opens the same account.
    expect((await verify(wallet, fid)).body.accountId).toBe(eth.body.accountId);
  });
});
