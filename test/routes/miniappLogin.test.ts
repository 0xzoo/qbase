/**
 * Mini app sign-in without Farcaster's servers. Two proofs, one check:
 *   - the host's Sign In with Farcaster message (`/api/auth/miniapp/siwf`),
 *   - a protocol token from the host's wallet (`/api/auth/miniapp/session`),
 * and for both the worker asks the node whether the signing address is the
 * account's custody or auth address, then gives a session.
 *
 * Covers each way an address can belong to an account (custody, native
 * custody, auth address), each refusal (stranger, a merely verified address
 * whichever app added it, wrong domain, expired, too long a life, replay, a
 * Quick Auth JWT), the node being down (503, never a refusal), and the token
 * used directly as a bearer.
 *
 * Real signatures from local keys; the node is a scripted global fetch. The
 * tokens are built by the app's own builder (src/lib/protocolToken.ts), which
 * is also held byte-for-byte to the verifier package's.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { createMessage, encodeToken } from '@farcasterorg/quick-auth/token';
import { protocolMessage, encodeProtocolToken, type ProtocolMessageParameters } from '../../src/lib/protocolToken';
import migration from '../../migrations/0076_accounts.sql?raw';
import { handleHypersnapRoutes } from '../../worker/routes/hypersnap';
import { handleAccountRoutes } from '../../worker/routes/account';
import { requireFlexibleAuth } from '../../worker/middleware/auth';
import { resetAuthClients } from '../../worker/services/AuthService';
import { _resetAccountCaches } from '../../worker/services/accounts/AccountService';
import { ACCOUNT_ID_MIN } from '../../worker/services/accounts/migrationSql';
import { resetHypersnapFailover } from '../../worker/services/hypersnapFailover';

const ORIGIN = 'https://qbase.tech';
const NODE = 'https://node.test';
const BACKUP = 'https://backup.test';
const FARCASTER_APP_FID = 9152;
const OTHER_APP_FID = 777_001;

const CUSTODY_FID = 424_301;
const NATIVE_FID = 4_294_968_111;
const AUTH_FID = 424_302;
const VERIFIED_FID = 424_303;
const UNTRUSTED_FID = 424_304;
const REPLAY_FID = 424_305;
const BEARER_FID = 424_306;
const DOWN_FID = 424_307;

const key = () => privateKeyToAccount(generatePrivateKey());
const custodyWallet = key();
const nativeWallet = key();
const authWallet = key();
const verifiedWallet = key();
const untrustedWallet = key();
const replayWallet = key();
const bearerWallet = key();
const downWallet = key();
const stranger = key();

type Wallet = ReturnType<typeof key>;
const lower = (w: Wallet) => w.address.toLowerCase();

/** What the scripted node knows. */
const custody = new Map<number, string>([
  [CUSTODY_FID, lower(custodyWallet)],
  [NATIVE_FID, lower(nativeWallet)],
  [REPLAY_FID, lower(replayWallet)],
  [BEARER_FID, lower(bearerWallet)],
  [DOWN_FID, lower(downWallet)],
]);
const authAddresses = new Map<number, string>([[AUTH_FID, lower(authWallet)]]);
const TRUSTED_SIGNER = `0x${'aa'.repeat(32)}`;
const UNTRUSTED_SIGNER = `0x${'bb'.repeat(32)}`;
/** fid → verified address and the signer key that added the verification. */
const verified = new Map<number, { address: string; signer: string }>([
  [VERIFIED_FID, { address: lower(verifiedWallet), signer: TRUSTED_SIGNER }],
  [UNTRUSTED_FID, { address: lower(untrustedWallet), signer: UNTRUSTED_SIGNER }],
]);
/** signer key → the app that requested it. */
const signerApp = new Map<string, number>([[TRUSTED_SIGNER, FARCASTER_APP_FID], [UNTRUSTED_SIGNER, OTHER_APP_FID]]);

/** Which nodes answer 5xx: none, the primary only, or both. */
let nodeDown: false | 'primary' | 'all' = false;
const asked: string[] = [];

const testEnv = {
  ...env,
  HYPERSNAP_ENDPOINT: NODE,
  HUB_ENDPOINT: NODE,
  HYPERSNAP_FALLBACK_ENDPOINTS: BACKUP,
  HOSTNAME: 'qbase.tech',
  FC_DATA_PROVIDER_ORDER: 'hypersnap',
};

async function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('Content-Type', 'application/json');
  headers.set('CF-Connecting-IP', `10.2.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`);
  const res = await handleHypersnapRoutes(new Request(`${ORIGIN}${path}`, { ...init, headers }), testEnv);
  return { status: res!.status, body: await res!.json().catch(() => null) as Record<string, any> };
}

/** A protocol token, built and signed the way the app does it. */
async function tokenFor(who: Wallet, fid: number, over: Partial<ProtocolMessageParameters> = {}) {
  const message = protocolMessage({ domain: 'qbase.tech', uri: `${ORIGIN}/`, address: who.address, chainId: 8453, fid, ...over });
  return encodeProtocolToken(message, await who.signMessage({ message }));
}
const link = (who: Wallet, fid: number) => call(`/api/auth/miniapp/link?fid=${fid}&address=${who.address}`);
const trade = (token: unknown) => call('/api/auth/miniapp/session', { method: 'POST', body: JSON.stringify({ token }) });

/** The host's own sign-in: a Sign In with Farcaster message over a nonce of ours, as a client writes it. */
async function hostSignIn(who: Wallet, fid: number, over: { domain?: string; nonce?: string; resources?: string[]; chainId?: number } = {}) {
  const nonce = over.nonce ?? (await (await handleAccountRoutes(new Request(`${ORIGIN}/api/auth/siwe/nonce`, { headers: { 'CF-Connecting-IP': `10.3.0.${Math.floor(Math.random() * 250)}` } }), testEnv))!.json() as { nonce: string }).nonce;
  const message = createSiweMessage({
    domain: over.domain ?? 'qbase.tech', uri: `${ORIGIN}/`, address: who.address, chainId: over.chainId ?? 10, nonce, version: '1',
    statement: 'Farcaster Auth', resources: over.resources ?? [`farcaster://fid/${fid}`],
  });
  return { message, signature: await who.signMessage({ message }) };
}
const siwf = (body: unknown) => call('/api/auth/miniapp/siwf', { method: 'POST', body: JSON.stringify(body) });
const whoAmI = (token: string) => requireFlexibleAuth(new Request(`${ORIGIN}/x`, { headers: { Authorization: `Bearer ${token}` } }), testEnv);

describe('Mini app sign-in, checked against our node', () => {
  beforeAll(async () => {
    _resetAccountCaches();
    resetHypersnapFailover();
    resetAuthClients();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== NODE && url.origin !== BACKUP) throw new Error(`unexpected fetch to ${url.origin}`);
      asked.push(`${url.origin}${url.pathname}`);
      if (nodeDown === 'all' || (nodeDown === 'primary' && url.origin === NODE)) return new Response('down', { status: 503 });

      const fid = Number(url.searchParams.get('fid'));
      if (url.pathname === '/v1/fidAddressType') {
        const address = (url.searchParams.get('address') ?? '').toLowerCase();
        return Response.json({
          is_custody: custody.get(fid) === address,
          is_auth: authAddresses.get(fid) === address,
          is_verified: verified.get(fid)?.address === address,
        });
      }
      if (url.pathname === '/v1/verificationsByFid') {
        const v = verified.get(fid);
        return Response.json({
          messages: v ? [{ data: { verificationAddAddressBody: { address: v.address, protocol: 'PROTOCOL_ETHEREUM' } }, signer: v.signer }] : [],
        });
      }
      if (url.pathname === '/v1/signer') {
        const app = signerApp.get(url.searchParams.get('signer') ?? '');
        return app === undefined ? new Response('not found', { status: 400 }) : Response.json({ signer: { requestFid: app } });
      }
      if (url.pathname === '/v1/onChainEventsByFid') {
        const a = authAddresses.get(fid);
        return Response.json({
          events: a ? [{ blockNumber: 10, logIndex: 0, signerEventBody: { key: `0x${'00'.repeat(12)}${a.slice(2)}`, keyType: 2, eventType: 'SIGNER_EVENT_TYPE_ADD' } }] : [],
        });
      }
      if (url.pathname === '/v2/farcaster/user/bulk') {
        const users = (url.searchParams.get('fids') ?? '').split(',').map(Number)
          .map(f => ({ fid: f >= 2 ** 32 ? String(f) : f, username: `user${f % 1000}`, custody_address: custody.get(f) ?? `0x${'11'.repeat(20)}`, registered_at: '2025-01-01T00:00:00Z' }));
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
    await env.DB.prepare(`INSERT INTO account_migration (id, state, rewritten_at) VALUES (1, 'rewritten', 1)`).run();
    _resetAccountCaches();
  });
  afterAll(() => { vi.unstubAllGlobals(); resetAuthClients(); resetHypersnapFailover(); });

  it('builds the same message and token as the verifier package, whatever case the wallet reports its address in', async () => {
    const fixed = { domain: 'qbase.tech', uri: `${ORIGIN}/`, chainId: 8453, fid: NATIVE_FID, issuedAt: new Date('2026-12-21T08:00:00.123Z'), expiresIn: 900, nonce: 'abcdef0123456789' };
    for (const address of [custodyWallet.address, lower(custodyWallet) as `0x${string}`]) {
      const ours = protocolMessage({ ...fixed, address });
      expect(ours).toBe(createMessage({ ...fixed, address }));
      const signature = await custodyWallet.signMessage({ message: ours });
      expect(encodeProtocolToken(ours, signature)).toBe(encodeToken({ message: ours, signature }));
    }
  });

  it('signs in with the custody wallet: one session, the account as its key, no auth server asked', async () => {
    expect(await link(custodyWallet, CUSTODY_FID)).toMatchObject({ status: 200, body: { linked: true, method: 'custody' } });

    const r = await trade(await tokenFor(custodyWallet, CUSTODY_FID));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ fid: CUSTODY_FID, method: 'custody' });
    expect(r.body.accountId).toBeGreaterThanOrEqual(ACCOUNT_ID_MIN);
    expect(r.body.expiresAt).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(await whoAmI(r.body.sessionToken)).toMatchObject({ authenticated: true, accountId: r.body.accountId, userKey: r.body.accountId, fid: CUSTODY_FID, via: 'miniapp' });

    // A second visit lands in the same account.
    expect((await trade(await tokenFor(custodyWallet, CUSTODY_FID))).body.accountId).toBe(r.body.accountId);
    // Everything went to our node.
    expect(asked.every(u => u.startsWith(NODE))).toBe(true);
  });

  it('signs a native account in (no chain, FID above 2^32)', async () => {
    const r = await trade(await tokenFor(nativeWallet, NATIVE_FID));
    expect(r).toMatchObject({ status: 200, body: { fid: NATIVE_FID, method: 'custody' } });
    expect(await whoAmI(r.body.sessionToken)).toMatchObject({ authenticated: true, fid: NATIVE_FID, via: 'miniapp' });
  });

  it('accepts an auth address the custody registered', async () => {
    expect((await link(authWallet, AUTH_FID)).body).toEqual({ linked: true, method: 'authAddress' });
    expect(await trade(await tokenFor(authWallet, AUTH_FID))).toMatchObject({ status: 200, body: { fid: AUTH_FID, method: 'authAddress' } });
  });

  it('does not sign in a merely verified address, whether the Farcaster app or another app added it', async () => {
    // Any app holding one of the account's signers can attach a wallet as
    // verified. That must not open the account, and no app is trusted with it.
    for (const [who, fid] of [[verifiedWallet, VERIFIED_FID], [untrustedWallet, UNTRUSTED_FID]] as const) {
      expect((await link(who, fid)).body).toEqual({ linked: false, reason: 'unlinked' });
      expect(await trade(await tokenFor(who, fid))).toMatchObject({ status: 401, body: { error: 'invalid_token' } });
      expect(await siwf(await hostSignIn(who, fid))).toMatchObject({ status: 403, body: { error: 'not_account_address' } });
    }
  });

  it('signs in with the host\'s own sign-in: the account key, checked against our node and nothing else', async () => {
    asked.length = 0;
    const r = await siwf(await hostSignIn(custodyWallet, CUSTODY_FID));
    expect(r).toMatchObject({ status: 200, body: { fid: CUSTODY_FID, method: 'custody' } });
    expect(await whoAmI(r.body.sessionToken)).toMatchObject({ authenticated: true, accountId: r.body.accountId, fid: CUSTODY_FID, via: 'miniapp' });
    // The same account the wallet path reaches.
    expect((await trade(await tokenFor(custodyWallet, CUSTODY_FID))).body.accountId).toBe(r.body.accountId);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(u => u.startsWith(NODE))).toBe(true);

    // An auth address the custody registered, and an account made on Hypersnap (a host that signs for those).
    expect(await siwf(await hostSignIn(authWallet, AUTH_FID))).toMatchObject({ status: 200, body: { fid: AUTH_FID, method: 'authAddress' } });
    expect(await siwf(await hostSignIn(nativeWallet, NATIVE_FID))).toMatchObject({ status: 200, body: { fid: NATIVE_FID, method: 'custody' } });
  });

  it('refuses a host sign-in that is not this account\'s, not for this site, replayed, or names no single account', async () => {
    expect(await siwf(await hostSignIn(stranger, CUSTODY_FID))).toMatchObject({ status: 403, body: { error: 'not_account_address' } });
    expect((await siwf(await hostSignIn(nativeWallet, CUSTODY_FID))).status).toBe(403);

    // Signed by one key, claiming another's address.
    const claimed = await hostSignIn(custodyWallet, CUSTODY_FID);
    expect(await siwf({ message: claimed.message, signature: await stranger.signMessage({ message: claimed.message }) })).toMatchObject({ status: 401, body: { error: 'bad_signature' } });

    expect(await siwf(await hostSignIn(custodyWallet, CUSTODY_FID, { domain: 'evil.example' }))).toMatchObject({ status: 401, body: { error: 'invalid_message' } });
    expect(await siwf(await hostSignIn(custodyWallet, CUSTODY_FID, { nonce: 'neverissued1234' }))).toMatchObject({ status: 401, body: { error: 'nonce_expired' } });

    const once = await hostSignIn(custodyWallet, CUSTODY_FID);
    expect((await siwf(once)).status).toBe(200);
    expect(await siwf(once)).toMatchObject({ status: 401, body: { error: 'nonce_expired' } });

    expect(await siwf(await hostSignIn(custodyWallet, CUSTODY_FID, { resources: [] }))).toMatchObject({ status: 400, body: { error: 'invalid_message' } });
    expect((await siwf(await hostSignIn(custodyWallet, CUSTODY_FID, { resources: [`farcaster://fid/${CUSTODY_FID}`, `farcaster://fid/${NATIVE_FID}`] }))).status).toBe(400);
    expect((await siwf(await hostSignIn(custodyWallet, CUSTODY_FID, { resources: ['farcaster://fid/abc'] }))).status).toBe(400);
    expect((await siwf({})).status).toBe(400);
  });

  it('never gives a session to a wallet the account does not vouch for', async () => {
    expect((await link(stranger, CUSTODY_FID)).body).toEqual({ linked: false, reason: 'unlinked' });
    expect(await trade(await tokenFor(stranger, CUSTODY_FID))).toMatchObject({ status: 401, body: { error: 'invalid_token' } });
    // Holding one account does not open another.
    expect((await trade(await tokenFor(nativeWallet, CUSTODY_FID))).status).toBe(401);
    // The fid in the message is what is checked: a signature for one account cannot be relabelled.
    const message = protocolMessage({ domain: 'qbase.tech', uri: `${ORIGIN}/`, address: stranger.address, chainId: 1, fid: CUSTODY_FID });
    const forged = encodeProtocolToken(message, await custodyWallet.signMessage({ message }));
    expect((await trade(forged)).status).toBe(401);
  });

  it('refuses a token for another site, an expired one, and one that asks for more than an hour', async () => {
    const elsewhere = await tokenFor(custodyWallet, CUSTODY_FID, { domain: 'evil.example', uri: 'https://evil.example/' });
    expect(await trade(elsewhere)).toMatchObject({ status: 401, body: { error: 'invalid_token' } });

    const old = await tokenFor(custodyWallet, CUSTODY_FID, { issuedAt: new Date(Date.now() - 2 * 3600_000) });
    expect((await trade(old)).status).toBe(401);

    const greedy = await tokenFor(custodyWallet, CUSTODY_FID, { expiresIn: 30 * 24 * 3600 });
    expect((await trade(greedy)).status).toBe(401);
  });

  it('trades a token once', async () => {
    const token = await tokenFor(replayWallet, REPLAY_FID);
    expect((await trade(token)).status).toBe(200);
    expect(await trade(token)).toMatchObject({ status: 401, body: { error: 'token_used' } });
  });

  it('trades only protocol tokens, and a Quick Auth JWT is nobody', async () => {
    const jwt = 'eyJhbGciOiJSUzI1NiIsImtpZCI6IngifQ.eyJzdWIiOjQyNDMwMSwiaXNzIjoiaHR0cHM6Ly9hdXRoLmZhcmNhc3Rlci54eXoiLCJhdWQiOiJxYmFzZS50ZWNoIiwiZXhwIjo0MTAyNDQ0ODAwfQ.c2ln';
    asked.length = 0;
    expect((await whoAmI(jwt)).authenticated).toBe(false);
    // Refused outright: Farcaster's key server is never asked (any fetch but the node throws here).
    expect(asked).toEqual([]);

    expect(await trade('eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOjF9.c2ln')).toMatchObject({ status: 400, body: { error: 'invalid_token' } });
    expect((await trade(undefined)).status).toBe(400);
    expect((await trade(`hqa1.${'A'.repeat(9000)}`)).status).toBe(400);
    expect(await trade('hqa1.not-base64.!!')).toMatchObject({ status: 401, body: { error: 'invalid_token' } });
    expect((await call('/api/auth/miniapp/link?fid=abc&address=0x00')).body.error).toBe('invalid_fid');
    expect((await call(`/api/auth/miniapp/link?fid=${CUSTODY_FID}&address=0x00`)).body.error).toBe('invalid_address');
  });

  it('works as a bearer on its own, for a client that sends the token itself', async () => {
    const token = await tokenFor(bearerWallet, BEARER_FID);
    expect(await whoAmI(token)).toMatchObject({ authenticated: true, fid: BEARER_FID });
    expect((await whoAmI(await tokenFor(stranger, BEARER_FID))).authenticated).toBe(false);
  });

  it('answers 503, not a refusal, when no node can be asked; and fails over when one can', async () => {
    resetHypersnapFailover();
    nodeDown = 'all';
    try {
      expect(await link(downWallet, DOWN_FID)).toMatchObject({ status: 503, body: { error: 'node_unavailable' } });
      expect(await trade(await tokenFor(downWallet, DOWN_FID))).toMatchObject({ status: 503, body: { error: 'node_unavailable' } });

      // Primary down, backup up: the answer comes from the backup.
      resetHypersnapFailover();
      nodeDown = 'primary';
      asked.length = 0;
      expect((await link(downWallet, DOWN_FID)).body).toEqual({ linked: true, method: 'custody' });
      expect(asked.some(u => u.startsWith(BACKUP))).toBe(true);
      expect(await trade(await tokenFor(downWallet, DOWN_FID))).toMatchObject({ status: 200, body: { fid: DOWN_FID } });
    } finally {
      nodeDown = false;
      resetHypersnapFailover();
    }
  });
});
