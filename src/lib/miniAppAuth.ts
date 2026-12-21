/**
 * The mini app's bearer token: who the person is, proven without Farcaster's
 * auth server wherever the host client allows it.
 *
 * In order:
 *   1. A qbase session from an earlier visit (localStorage, 7 days). Silent.
 *   2. A protocol token: the host's wallet signs a Sign-In with Ethereum
 *      message naming the account, and the worker checks the signing address
 *      against our own Hypersnap node and trades the token for a session
 *      (`POST /api/auth/miniapp/session`). The wallet is asked only when the
 *      worker has already said this address belongs to the account
 *      (`GET /api/auth/miniapp/link`), so nobody is shown a signature request
 *      that would be refused; and not again for a day after they decline one.
 *   3. Quick Auth (`sdk.quickAuth`, Farcaster's server), so a client whose
 *      wallet is not tied to the account, or a person who declines to sign,
 *      still gets in the way they did before.
 *
 * This is farcasterorg/miniapps' `sdk.protocolAuth`, done against the SDK the
 * app already loads instead of swapping the whole SDK for the fork's; the
 * token format lives in `protocolToken.ts`.
 */
import { sdk } from '@farcaster/miniapp-sdk';
import { stringToHex } from 'viem';
import { protocolMessage, encodeProtocolToken } from './protocolToken';

const SESSION_KEY = 'qbase_miniapp_session';
const DECLINED_KEY = 'qbase_miniapp_sign_declined';

/** A stored session this close to expiry is not handed out. */
const RENEW_MARGIN_MS = 60_000;
/** After a declined (or refused) signature the wallet is not asked again for this long, unless the person asks to sign in. */
const DECLINED_FOR_MS = 24 * 60 * 60 * 1000;
/** A host that never answers a wallet call must not hang sign-in. */
const WALLET_CALL_TIMEOUT_MS = 8_000;
/** How long the person has to answer the signature request. */
const SIGN_TIMEOUT_MS = 90_000;

interface StoredSession {
  fid: number;
  token: string;
  expiresAt: number;
}

interface WalletProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

export interface MiniAppTokenOptions {
  /** The person asked to sign in: ask the wallet even if they declined recently. */
  interactive?: boolean;
  /** Skip the stored session and get a new token. */
  force?: boolean;
}

function readSession(fid: number): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<StoredSession>;
    if (s.fid !== fid || typeof s.token !== 'string' || typeof s.expiresAt !== 'number') return null;
    return s.expiresAt > Date.now() + RENEW_MARGIN_MS ? (s as StoredSession) : null;
  } catch {
    return null;
  }
}

function writeSession(session: StoredSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // Storage refused (private mode, quota): the token still works for this visit.
  }
}

/** Forget the stored session (sign-out, or the worker refused it). */
export function clearMiniAppSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // nothing stored, nothing to clear
  }
}

function declinedRecently(fid: number): boolean {
  try {
    const raw = localStorage.getItem(DECLINED_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw) as { fid?: number; at?: number };
    return d.fid === fid && typeof d.at === 'number' && Date.now() - d.at < DECLINED_FOR_MS;
  } catch {
    return false;
  }
}

function markDeclined(fid: number): void {
  try {
    localStorage.setItem(DECLINED_KEY, JSON.stringify({ fid, at: Date.now() }));
  } catch {
    // best effort
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    work.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

async function walletAddress(provider: WalletProvider): Promise<`0x${string}` | null> {
  const listed = await withTimeout(provider.request({ method: 'eth_accounts' }), WALLET_CALL_TIMEOUT_MS, 'eth_accounts')
    .catch(() => []) as string[];
  const accounts = Array.isArray(listed) && listed.length > 0
    ? listed
    : await withTimeout(provider.request({ method: 'eth_requestAccounts' }), WALLET_CALL_TIMEOUT_MS, 'eth_requestAccounts') as string[];
  const address = Array.isArray(accounts) ? accounts[0] : undefined;
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) ? (address as `0x${string}`) : null;
}

async function walletChainId(provider: WalletProvider): Promise<number> {
  try {
    const hex = await withTimeout(provider.request({ method: 'eth_chainId' }), WALLET_CALL_TIMEOUT_MS, 'eth_chainId');
    const id = Number(hex);
    return Number.isSafeInteger(id) && id > 0 ? id : 1;
  } catch {
    // The chain does not matter for a wallet signature; any valid id will do.
    return 1;
  }
}

/**
 * Sign in through the host's wallet. Null whenever that cannot work or was
 * declined: no wallet, an address the account does not vouch for, the node
 * unreachable, a refused signature. The caller falls back to Quick Auth.
 */
async function protocolSession(fid: number, interactive: boolean): Promise<string | null> {
  if (!interactive && declinedRecently(fid)) return null;

  const provider = await withTimeout(sdk.wallet.getEthereumProvider(), WALLET_CALL_TIMEOUT_MS, 'wallet')
    .catch(() => undefined) as WalletProvider | undefined;
  if (!provider) return null;
  const address = await walletAddress(provider);
  if (!address) return null;

  // Ask the worker first: a wallet the account does not vouch for is never asked to sign.
  const link = await fetch(`/api/auth/miniapp/link?fid=${fid}&address=${address}`);
  if (!link.ok) return null;
  if (!((await link.json()) as { linked?: boolean }).linked) return null;

  const message = protocolMessage({
    domain: window.location.host,
    uri: `${window.location.origin}/`,
    address,
    chainId: await walletChainId(provider),
    fid,
  });
  let signature: `0x${string}`;
  try {
    signature = await withTimeout(
      provider.request({ method: 'personal_sign', params: [stringToHex(message), address] }),
      SIGN_TIMEOUT_MS,
      'signature',
    ) as `0x${string}`;
  } catch {
    // Declined, or left unanswered: do not ask again on every visit.
    markDeclined(fid);
    return null;
  }

  const res = await fetch('/api/auth/miniapp/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: encodeProtocolToken(message, signature) }),
  });
  if (!res.ok) {
    // Signed and still refused (401): asking again would only repeat it.
    if (res.status === 401) markDeclined(fid);
    return null;
  }
  const session = await res.json() as { sessionToken?: string; expiresAt?: number; fid?: number };
  if (typeof session.sessionToken !== 'string' || typeof session.expiresAt !== 'number' || session.fid !== fid) return null;
  writeSession({ fid, token: session.sessionToken, expiresAt: session.expiresAt });
  return session.sessionToken;
}

let pending: Promise<string> | undefined;

async function acquire(options: MiniAppTokenOptions): Promise<string> {
  if (!(await sdk.isInMiniApp())) throw new Error('Not in a mini app');
  const context = await sdk.context;
  const fid = context?.user?.fid;
  if (!fid) throw new Error('The mini app host did not say who the user is');

  if (!options.force) {
    const saved = readSession(fid);
    if (saved) return saved.token;
  }

  try {
    const token = await protocolSession(fid, options.interactive === true);
    if (token) return token;
  } catch (error) {
    console.warn('[miniAppAuth] wallet sign-in unavailable, using Quick Auth:', error);
  }

  // The SDK types `force` as a string; any truthy value forces a new token.
  const { token } = await sdk.quickAuth.getToken(options.force ? { force: 'true' } : undefined);
  return token;
}

/**
 * The bearer for this mini app user. Concurrent callers share one attempt, so
 * the wallet is asked at most once however many requests are waiting.
 */
export function getMiniAppToken(options: MiniAppTokenOptions = {}): Promise<string> {
  if (!pending) {
    pending = acquire(options).finally(() => {
      pending = undefined;
    });
  }
  return pending;
}

function withBearer(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * `fetch` with the mini app bearer. A 401 on a stored session (expired early,
 * or revoked) drops it and tries once more with a fresh token.
 */
export async function miniAppFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const token = await getMiniAppToken();
  const response = await fetch(input, withBearer(init, token));
  if (response.status !== 401) return response;

  const context = await sdk.context;
  const fid = context?.user?.fid;
  if (!fid || readSession(fid)?.token !== token) return response;
  clearMiniAppSession();
  const fresh = await getMiniAppToken().catch(() => null);
  if (!fresh || fresh === token) return response;
  return fetch(input, withBearer(init, fresh));
}
