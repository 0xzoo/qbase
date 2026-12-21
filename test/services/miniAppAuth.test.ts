/**
 * The app side of mini app sign-in (src/lib/miniAppAuth.ts): which way in is
 * taken, that the wallet is never touched unless the person asked to sign in,
 * and that no request waits on a sign-in the person has yet to answer.
 *
 * The mini app SDK is a fake host (context, its own sign-in, a wallet). The
 * worker's routes are a scripted fetch, except that both session routes check
 * what the app sends for real: a host sign-in by recovering its signer, a
 * wallet token with the verifier package. There is no Quick Auth to fake.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { recoverMessageAddress } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createSiweMessage, parseSiweMessage } from 'viem/siwe';
import { createClient } from '@farcasterorg/quick-auth';

const FID = 424_401;
const NATIVE_FID = 4_294_968_222;
const wallet = privateKeyToAccount(generatePrivateKey());

class RejectedByUser extends Error {
  override readonly name = 'SignIn.RejectedByUser';
}

const host = vi.hoisted(() => ({
  inMiniApp: true,
  fid: 0 as number | undefined,
  /** How the host answers `signIn`: signs, the person declines, the action is missing, or it never answers. */
  signIn: 'signs' as 'signs' | 'declines' | 'missing' | 'hangs',
  hasWallet: true,
  accounts: [] as string[],
  rejectSignature: false,
  calls: [] as string[],
  signMessage: (async () => '0x') as (message: string) => Promise<string>,
  signRaw: (async () => '0x') as (hex: `0x${string}`) => Promise<string>,
  address: '0x' as `0x${string}`,
}));

vi.mock('@farcasterorg/miniapp-sdk', () => ({
  sdk: {
    isInMiniApp: async () => host.inMiniApp,
    get context() {
      return Promise.resolve(host.fid ? { user: { fid: host.fid } } : undefined);
    },
    actions: {
      signIn: async ({ nonce }: { nonce: string }) => {
        host.calls.push('signIn');
        if (host.signIn === 'missing') throw new TypeError('signIn is not a function');
        if (host.signIn === 'declines') throw new RejectedByUser('Sign in rejected by user');
        if (host.signIn === 'hangs') return new Promise(() => {});
        // What a host writes: this site as the domain, Optimism as the chain, the FID as a resource.
        const message = createSiweMessage({
          domain: 'qbase.tech', uri: 'https://qbase.tech/', address: host.address, chainId: 10, nonce, version: '1',
          statement: 'Farcaster Auth', resources: [`farcaster://fid/${host.fid}`],
        });
        return { message, signature: await host.signMessage(message), authMethod: 'custody' };
      },
    },
    wallet: {
      getEthereumProvider: async () => {
        host.calls.push('wallet');
        return host.hasWallet ? {
          request: async ({ method, params }: { method: string; params?: unknown }) => {
            host.calls.push(method);
            if (method === 'eth_accounts') return host.accounts;
            if (method === 'eth_requestAccounts') return host.accounts;
            if (method === 'eth_chainId') return '0x2105';
            if (method === 'personal_sign') {
              if (host.rejectSignature) throw new Error('User rejected the request');
              return host.signRaw((params as [`0x${string}`, string])[0]);
            }
            throw new Error(`unexpected wallet call ${method}`);
          },
        } : undefined;
      },
    },
  },
}));

import { getMiniAppToken, miniAppFetch, clearMiniAppSession, resetMiniAppAuthForTests, NotSignedInError } from '../../src/lib/miniAppAuth';

/** The worker, as the app sees it. */
const worker = {
  linked: true,
  sessions: 0,
  requests: [] as string[],
  nonces: new Set<string>(),
  /** Bearers the API refuses with 401. */
  revoked: new Set<string>(),
  seen: [] as string[],
};

/** The node: the wallet is the custody address of both accounts. */
const isCustody = (fid: number, address: string) => (fid === FID || fid === NATIVE_FID) && address.toLowerCase() === wallet.address.toLowerCase();

const verifier = createClient({
  hubUrl: 'https://node.test',
  acceptQuickAuthJwt: false,
  trustedAppFids: [],
  methods: ['custody', 'authAddress'],
  fetch: (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/fidAddressType') {
      return Response.json({ is_custody: isCustody(Number(url.searchParams.get('fid')), url.searchParams.get('address') ?? ''), is_verified: false });
    }
    return Response.json({ messages: [], events: [] });
  }) as typeof fetch,
});

const storage = new Map<string, string>();
const session = (fid: number) => {
  worker.sessions += 1;
  return Response.json({ sessionToken: `session-${worker.sessions}`, expiresAt: Date.now() + 7 * 24 * 3600_000, fid });
};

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
    if (url.pathname === '/api/auth/siwe/nonce') {
      const nonce = `nonce${worker.nonces.size}abcdefgh`;
      worker.nonces.add(nonce);
      return Response.json({ nonce });
    }
    if (url.pathname === '/api/auth/miniapp/siwf') {
      const { message, signature } = JSON.parse(String(init?.body)) as { message: string; signature: `0x${string}` };
      const parsed = parseSiweMessage(message);
      const fid = Number(parsed.resources?.[0]?.slice('farcaster://fid/'.length));
      const signer = await recoverMessageAddress({ message, signature }).catch(() => '');
      const ok = parsed.domain === 'qbase.tech' && !!parsed.nonce && worker.nonces.delete(parsed.nonce)
        && signer.toLowerCase() === parsed.address?.toLowerCase() && isCustody(fid, signer);
      return ok ? session(fid) : Response.json({ error: 'not_account_address' }, { status: 403 });
    }
    if (url.pathname === '/api/auth/miniapp/link') {
      return Response.json(worker.linked ? { linked: true, method: 'custody' } : { linked: false, reason: 'unlinked' });
    }
    if (url.pathname === '/api/auth/miniapp/session') {
      const { token } = JSON.parse(String(init?.body)) as { token: string };
      try {
        return session((await verifier.verifyToken({ token, domain: 'qbase.tech' })).sub);
      } catch {
        return Response.json({ error: 'invalid_token' }, { status: 401 });
      }
    }
    if (url.pathname === '/api/thing') {
      const bearer = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      worker.seen.push(bearer);
      return worker.revoked.has(bearer) || !bearer ? new Response('no', { status: 401 }) : Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch ${url.pathname}`);
  });
}

const count = (what: string) => host.calls.filter(c => c === what).length;
const walletTouched = () => host.calls.some(c => c !== 'signIn');
/** A new page load: the module forgets that it already asked. */
const reopen = () => resetMiniAppAuthForTests();

describe('mini app sign-in, app side', () => {
  beforeEach(() => {
    storage.clear();
    reopen();
    Object.assign(host, {
      inMiniApp: true, fid: FID, signIn: 'signs', hasWallet: true, accounts: [wallet.address.toLowerCase()], rejectSignature: false, calls: [],
      address: wallet.address,
      signMessage: (message: string) => wallet.signMessage({ message }),
      signRaw: (hex: `0x${string}`) => wallet.signMessage({ message: { raw: hex } }),
    });
    Object.assign(worker, { linked: true, sessions: 0, requests: [], seen: [] });
    worker.nonces.clear();
    worker.revoked.clear();
    install();
  });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('signs in through the host when the app opens: no wallet, and silent on the next visit', async () => {
    expect(await getMiniAppToken()).toBe('session-1');
    expect(host.calls).toEqual(['signIn']);
    expect(worker.requests).toEqual(['GET /api/auth/siwe/nonce', 'POST /api/auth/miniapp/siwf']);

    // Next visit: the stored session, nothing asked of the host or the network.
    reopen();
    host.calls.length = 0;
    worker.requests.length = 0;
    expect(await getMiniAppToken()).toBe('session-1');
    expect(host.calls).toEqual([]);
    expect(worker.requests).toEqual([]);
  });

  it('asks once however many requests are waiting', async () => {
    const tokens = await Promise.all([getMiniAppToken(), getMiniAppToken(), miniAppFetch('/api/thing').then(() => worker.seen[0])]);
    expect(tokens).toEqual(['session-1', 'session-1', 'session-1']);
    expect(count('signIn')).toBe(1);
  });

  it('never touches the wallet when the app opens, whatever the host does', async () => {
    for (const answer of ['missing', 'declines'] as const) {
      reopen();
      storage.clear();
      host.signIn = answer;
      await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    }
    expect(walletTouched()).toBe(false);

    // And asks the host once per page, not once per request.
    host.signIn = 'missing';
    reopen();
    storage.clear();
    host.calls.length = 0;
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect((await miniAppFetch('/api/thing')).status).toBe(401);
    expect(host.calls).toEqual(['signIn']);
    expect(worker.seen).toEqual(['']);
  });

  it('does not ask again for a day after a decline, until the person taps sign in', async () => {
    host.signIn = 'declines';
    await expect(getMiniAppToken()).rejects.toThrow('declined');

    // Next visit, willing now: still not asked.
    reopen();
    host.signIn = 'signs';
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(count('signIn')).toBe(1);

    // They tap sign in: asked, and it lands without the wallet.
    expect(await getMiniAppToken({ interactive: true })).toBe('session-1');
    expect(count('signIn')).toBe(2);
    expect(walletTouched()).toBe(false);
  });

  it('a decline at the tap is final: the wallet is not sprung on the person', async () => {
    host.signIn = 'declines';
    await expect(getMiniAppToken({ interactive: true })).rejects.toThrow('declined');
    expect(walletTouched()).toBe(false);
  });

  it('falls back to the wallet only on a tap, in a host that cannot sign in itself', async () => {
    host.signIn = 'missing';
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(walletTouched()).toBe(false);

    expect(await getMiniAppToken({ interactive: true })).toBe('session-1');
    expect(count('personal_sign')).toBe(1);
    expect(worker.requests.slice(-2)).toEqual(['GET /api/auth/miniapp/link', 'POST /api/auth/miniapp/session']);
  });

  it('does not ask a wallet the account does not own to sign', async () => {
    host.signIn = 'missing';
    worker.linked = false;
    await expect(getMiniAppToken({ interactive: true })).rejects.toThrow('could not sign you in');
    expect(count('personal_sign')).toBe(0);

    // A wallet that signs as someone else gets no session either.
    worker.linked = true;
    const other = privateKeyToAccount(generatePrivateKey());
    host.signRaw = (hex) => other.signMessage({ message: { raw: hex } });
    await expect(getMiniAppToken({ interactive: true })).rejects.toBeInstanceOf(NotSignedInError);
    expect(worker.sessions).toBe(0);
  });

  it('refuses a host sign-in made with a key that is not the account\'s', async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    host.address = other.address;
    host.signMessage = (message) => other.signMessage({ message });
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(worker.sessions).toBe(0);
  });

  it('an account made on Hypersnap is asked nothing on open; on a tap the host signs if it can', async () => {
    host.fid = NATIVE_FID;
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(host.calls).toEqual([]);
    expect(worker.requests).toEqual([]);

    // A host that signs for such accounts (Quilcast): no wallet.
    expect(await getMiniAppToken({ interactive: true })).toBe('session-1');
    expect(host.calls).toEqual(['signIn']);
  });

  it('an account made on Hypersnap goes on to the wallet when the host will not sign for it', async () => {
    host.fid = NATIVE_FID;
    // Terminus tells the person it cannot, and the action comes back refused.
    host.signIn = 'declines';
    expect(await getMiniAppToken({ interactive: true })).toBe('session-1');
    expect(count('signIn')).toBe(1);
    expect(count('personal_sign')).toBe(1);
  });

  it('ignores a stored session that has expired or belongs to another account', async () => {
    storage.set('qbase_miniapp_session', JSON.stringify({ fid: FID, token: 'stale', expiresAt: Date.now() + 10_000 }));
    expect(await getMiniAppToken()).toBe('session-1');

    reopen();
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

  it('stays signed out after sign-out until the person taps sign in', async () => {
    expect(await getMiniAppToken()).toBe('session-1');
    clearMiniAppSession();
    await expect(getMiniAppToken()).rejects.toBeInstanceOf(NotSignedInError);
    expect(count('signIn')).toBe(1);
    expect(await getMiniAppToken({ interactive: true })).toBe('session-2');
  });

  it('sends a request signed-out rather than hold it behind a sign-in nobody has answered', async () => {
    host.signIn = 'hangs';
    const started = Date.now();
    const res = await miniAppFetch('/api/thing');
    expect(res.status).toBe(401);
    expect(worker.seen).toEqual(['']);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('is signed out when there is no host or the host names no one', async () => {
    host.inMiniApp = false;
    await expect(getMiniAppToken()).rejects.toThrow('Not in a mini app');
    host.inMiniApp = true;
    host.fid = undefined;
    await expect(getMiniAppToken()).rejects.toThrow('did not say who');
    expect(host.calls).toEqual([]);
  });
});
