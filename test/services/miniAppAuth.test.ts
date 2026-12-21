/**
 * The app side of mini app sign-in (src/lib/miniAppAuth.ts): which of the
 * three ways in is taken, and that the wallet is asked only when it should be.
 *
 * The mini app SDK is a fake host (context, wallet, Quick Auth). The worker's
 * two routes are a scripted fetch, except that the session route checks the
 * token the app sends with the real verifier, so a signature the app gets out
 * of `personal_sign` is proven to be one the worker would accept.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createClient } from '@farcasterorg/quick-auth';

const FID = 424_401;
const wallet = privateKeyToAccount(generatePrivateKey());
const QUICK_AUTH_JWT = 'quick-auth-jwt';

const host = vi.hoisted(() => ({
  inMiniApp: true,
  fid: 0 as number | undefined,
  hasWallet: true,
  accounts: [] as string[],
  rejectSignature: false,
  calls: [] as string[],
  sign: (async () => '0x') as (hex: `0x${string}`) => Promise<string>,
  quickAuthFails: false,
}));

vi.mock('@farcaster/miniapp-sdk', () => ({
  sdk: {
    isInMiniApp: async () => host.inMiniApp,
    get context() {
      return Promise.resolve(host.fid ? { user: { fid: host.fid } } : undefined);
    },
    wallet: {
      getEthereumProvider: async () => host.hasWallet ? {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          host.calls.push(method);
          if (method === 'eth_accounts') return host.accounts;
          if (method === 'eth_requestAccounts') return host.accounts;
          if (method === 'eth_chainId') return '0x2105';
          if (method === 'personal_sign') {
            if (host.rejectSignature) throw new Error('User rejected the request');
            return host.sign((params as [`0x${string}`, string])[0]);
          }
          throw new Error(`unexpected wallet call ${method}`);
        },
      } : undefined,
    },
    quickAuth: {
      getToken: async () => {
        host.calls.push('quickAuth');
        if (host.quickAuthFails) throw new Error('host cannot sign in');
        return { token: QUICK_AUTH_JWT };
      },
    },
  },
}));

import { getMiniAppToken, miniAppFetch, clearMiniAppSession } from '../../src/lib/miniAppAuth';

/** The worker, as the app sees it. */
const worker = {
  linked: true,
  linkStatus: 200,
  sessions: 0,
  requests: [] as string[],
  /** Bearers the API refuses with 401. */
  revoked: new Set<string>(),
  seen: [] as string[],
};

// The real verifier, with a node that says the wallet is the account's custody address.
const verifier = createClient({
  hubUrl: 'https://node.test',
  fetch: (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/fidAddressType') {
      return Response.json({ is_custody: url.searchParams.get('address')?.toLowerCase() === wallet.address.toLowerCase() && url.searchParams.get('fid') === String(FID), is_verified: false });
    }
    return Response.json({ messages: [], events: [] });
  }) as typeof fetch,
});

const storage = new Map<string, string>();

function install() {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  });
  vi.stubGlobal('window', { location: { host: 'qbase.tech', origin: 'https://qbase.tech' } });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://qbase.tech');
    worker.requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/api/auth/miniapp/link') {
      if (worker.linkStatus !== 200) return Response.json({ error: 'node_unavailable' }, { status: worker.linkStatus });
      return Response.json(worker.linked ? { linked: true, method: 'custody' } : { linked: false, reason: 'unlinked' });
    }
    if (url.pathname === '/api/auth/miniapp/session') {
      const { token } = JSON.parse(String(init?.body)) as { token: string };
      try {
        const payload = await verifier.verifyToken({ token, domain: 'qbase.tech' });
        worker.sessions += 1;
        return Response.json({ sessionToken: `session-${worker.sessions}`, expiresAt: Date.now() + 7 * 24 * 3600_000, fid: payload.sub });
      } catch {
        return Response.json({ error: 'invalid_token' }, { status: 401 });
      }
    }
    if (url.pathname === '/api/thing') {
      const bearer = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      worker.seen.push(bearer);
      return worker.revoked.has(bearer) ? new Response('no', { status: 401 }) : Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch ${url.pathname}`);
  });
}

const signatures = () => host.calls.filter(c => c === 'personal_sign').length;
const quickAuths = () => host.calls.filter(c => c === 'quickAuth').length;

describe('mini app sign-in, app side', () => {
  beforeEach(() => {
    storage.clear();
    Object.assign(host, {
      inMiniApp: true, fid: FID, hasWallet: true, accounts: [wallet.address.toLowerCase()], rejectSignature: false, calls: [], quickAuthFails: false,
      sign: (hex: `0x${string}`) => wallet.signMessage({ message: { raw: hex } }),
    });
    Object.assign(worker, { linked: true, linkStatus: 200, sessions: 0, requests: [], seen: [] });
    worker.revoked.clear();
    install();
  });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('asks the wallet once, gets a session the worker accepts, and is silent on the next visit', async () => {
    expect(await getMiniAppToken()).toBe('session-1');
    expect(signatures()).toBe(1);
    expect(quickAuths()).toBe(0);
    expect(worker.requests).toEqual(['GET /api/auth/miniapp/link', 'POST /api/auth/miniapp/session']);

    // Next visit: the stored session, no wallet, no network.
    host.calls.length = 0;
    worker.requests.length = 0;
    expect(await getMiniAppToken()).toBe('session-1');
    expect(host.calls).toEqual([]);
    expect(worker.requests).toEqual([]);
  });

  it('asks the wallet once however many requests are waiting', async () => {
    const tokens = await Promise.all([getMiniAppToken(), getMiniAppToken(), miniAppFetch('/api/thing').then(() => worker.seen[0])]);
    expect(tokens).toEqual(['session-1', 'session-1', 'session-1']);
    expect(signatures()).toBe(1);
  });

  it('does not ask a wallet the account does not vouch for: Quick Auth instead', async () => {
    worker.linked = false;
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(signatures()).toBe(0);
    expect(worker.requests).toEqual(['GET /api/auth/miniapp/link']);
  });

  it('falls back to Quick Auth when the person declines, and does not ask again until they ask to sign in', async () => {
    host.rejectSignature = true;
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(signatures()).toBe(1);

    // Next visit, wallet willing now: still not asked.
    host.rejectSignature = false;
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(signatures()).toBe(1);

    // They tap sign in: asked, and this time it lands.
    expect(await getMiniAppToken({ interactive: true })).toBe('session-1');
    expect(signatures()).toBe(2);
  });

  it('uses Quick Auth when the host has no wallet, and when the node cannot be asked (without giving up on the wallet)', async () => {
    host.hasWallet = false;
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(worker.requests).toEqual([]);

    host.hasWallet = true;
    worker.linkStatus = 503;
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(signatures()).toBe(0);

    // The node is back: the wallet path is tried again, nothing was remembered against it.
    worker.linkStatus = 200;
    expect(await getMiniAppToken()).toBe('session-1');
  });

  it('does not ask twice for a signature the worker refused', async () => {
    // A wallet that signs as someone else: the link check passes (it is asked about the listed address), the token does not.
    const other = privateKeyToAccount(generatePrivateKey());
    host.sign = (hex) => other.signMessage({ message: { raw: hex } });
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(await getMiniAppToken()).toBe(QUICK_AUTH_JWT);
    expect(signatures()).toBe(1);
  });

  it('ignores a stored session that has expired or belongs to another account', async () => {
    storage.set('qbase_miniapp_session', JSON.stringify({ fid: FID, token: 'stale', expiresAt: Date.now() + 10_000 }));
    expect(await getMiniAppToken()).toBe('session-1');

    storage.set('qbase_miniapp_session', JSON.stringify({ fid: FID + 1, token: 'someone-else', expiresAt: Date.now() + 3600_000 }));
    expect(await getMiniAppToken()).toBe('session-2');
  });

  it('replaces a session the worker no longer accepts, once', async () => {
    expect(await getMiniAppToken()).toBe('session-1');
    worker.revoked.add('session-1');
    const res = await miniAppFetch('/api/thing', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(worker.seen).toEqual(['session-1', 'session-2']);

    // A refusal of the fresh one is the answer: no loop.
    worker.revoked.add('session-2');
    worker.revoked.add('session-3');
    worker.seen.length = 0;
    expect((await miniAppFetch('/api/thing')).status).toBe(401);
    expect(worker.seen).toEqual(['session-2', 'session-3']);
  });

  it('forgets the session on sign-out', async () => {
    expect(await getMiniAppToken()).toBe('session-1');
    clearMiniAppSession();
    expect(await getMiniAppToken()).toBe('session-2');
    expect(signatures()).toBe(2);
  });

  it('fails outright when nothing can vouch for the person', async () => {
    host.hasWallet = false;
    host.quickAuthFails = true;
    await expect(getMiniAppToken()).rejects.toThrow('host cannot sign in');
    host.inMiniApp = false;
    await expect(getMiniAppToken()).rejects.toThrow('Not in a mini app');
    host.inMiniApp = true;
    host.fid = undefined;
    await expect(getMiniAppToken()).rejects.toThrow('did not say who');
  });
});
