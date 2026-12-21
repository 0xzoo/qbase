/**
 * The mini app's bearer token: who the person is, proven by the host client
 * and checked against our own Hypersnap node. Farcaster's servers are not
 * asked: there is no Quick Auth here.
 *
 * In order:
 *   1. A qbase session from an earlier visit (localStorage, 7 days). Silent.
 *   2. The host's own sign-in, `sdk.actions.signIn`: the account's key signs a
 *      Sign In with Farcaster message over our nonce, and the worker checks
 *      that key against the node and answers with a session
 *      (`POST /api/auth/miniapp/siwf`). In Terminus this is a Face ID
 *      confirmation and no wallet opens; Quilcast signs with the custody
 *      address. Tried once when the app opens.
 *   3. The host's wallet, a protocol token (the fork's `sdk.protocolAuth`;
 *      format in `protocolToken.ts`, `POST /api/auth/miniapp/session`). Only
 *      when the person taps sign in, never when a page loads: in Terminus a
 *      wallet request opens the wallet picker or sends the person out to
 *      their wallet app. The wallet is asked to sign only after the worker
 *      has said its address belongs to the account
 *      (`GET /api/auth/miniapp/link`).
 *
 * Accounts made on Hypersnap (FID of 2^32 or more): Quilcast signs step 2
 * for them, Terminus does not and says so on screen. So such an account is
 * never asked when the app opens; when the person taps sign in, step 2 is
 * tried and a refusal moves on to step 3, where in Terminus they pick their
 * Terminus account in the wallet picker.
 *
 * A declined sign-in is not asked for again for a day unless the person taps
 * sign in. Requests made while a sign-in is waiting on the person go out
 * signed-out rather than wait for it. Host rules this follows:
 * docs.onterminus.com/mini-apps, quilcast.com/developers/mini-apps.
 */
import { sdk } from '@farcasterorg/miniapp-sdk';
import { stringToHex } from 'viem';
import { protocolMessage, encodeProtocolToken } from './protocolToken';

const SESSION_KEY = 'qbase_miniapp_session';
const DECLINED_KEY = 'qbase_miniapp_sign_declined';

/** A stored session this close to expiry is not handed out. */
const RENEW_MARGIN_MS = 60_000;
/** After a declined sign-in the person is not asked again for this long, unless they ask to sign in. */
const DECLINED_FOR_MS = 24 * 60 * 60 * 1000;
/** A host that never answers a wallet call must not hang sign-in. */
const WALLET_CALL_TIMEOUT_MS = 8_000;
/** How long the person has to answer a sign-in or signature request (a trip to a wallet app takes a while). */
const SIGN_TIMEOUT_MS = 120_000;
/** How long a request waits for a sign-in in progress before going out signed-out. */
const REQUEST_WAIT_MS = 1_500;
/** Accounts made on Hypersnap start here; they exist on no chain. */
const NATIVE_FID_MIN = 2 ** 32;

interface StoredSession {
  fid: number;
  token: string;
  expiresAt: number;
}

interface WalletProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** A way in either produced a session, was declined by the person, or could not be used. */
type Attempt = { token: string } | { declined: true } | { unavailable: true };

export interface MiniAppTokenOptions {
  /** The person asked to sign in: ask again even if they declined recently, and offer the wallet. */
  interactive?: boolean;
  /** Skip the stored session and sign in afresh. */
  force?: boolean;
}

/** Thrown when there is no session and none can be had without the person asking for it. */
export class NotSignedInError extends Error {
  constructor(message = 'Not signed in') {
    super(message);
    this.name = 'NotSignedInError';
  }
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

/** Keep the session the worker answered with, if it is one for this account. */
async function sessionFrom(res: Response, fid: number): Promise<Attempt> {
  if (!res.ok) return { unavailable: true };
  const session = await res.json() as { sessionToken?: string; expiresAt?: number; fid?: number };
  if (typeof session.sessionToken !== 'string' || typeof session.expiresAt !== 'number' || session.fid !== fid) return { unavailable: true };
  writeSession({ fid, token: session.sessionToken, expiresAt: session.expiresAt });
  return { token: session.sessionToken };
}

const postJson = (path: string, body: unknown) => fetch(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** The host's own sign-in: the account's key signs, our node is asked whose key it is. */
async function hostSignIn(fid: number): Promise<Attempt> {
  const issued = await fetch('/api/auth/siwe/nonce');
  if (!issued.ok) return { unavailable: true };
  const { nonce } = await issued.json() as { nonce?: string };
  if (typeof nonce !== 'string') return { unavailable: true };

  let signed: { message: string; signature: string };
  try {
    signed = await withTimeout(sdk.actions.signIn({ nonce, acceptAuthAddress: true }), SIGN_TIMEOUT_MS, 'sign-in');
  } catch (error) {
    // The person said no: that is an answer. Anything else (a host without
    // the action, a timeout) is not, and another way in may still work.
    return (error as { name?: string } | null)?.name === 'SignIn.RejectedByUser' ? { declined: true } : { unavailable: true };
  }
  return sessionFrom(await postJson('/api/auth/miniapp/siwf', { message: signed.message, signature: signed.signature }), fid);
}

async function walletAddress(provider: WalletProvider): Promise<`0x${string}` | null> {
  const listed = await withTimeout(provider.request({ method: 'eth_accounts' }), WALLET_CALL_TIMEOUT_MS, 'eth_accounts')
    .catch(() => []) as string[];
  // No wallet connected yet: this is where the host shows its wallet picker.
  // The person may take their time there.
  const accounts = Array.isArray(listed) && listed.length > 0
    ? listed
    : await withTimeout(provider.request({ method: 'eth_requestAccounts' }), SIGN_TIMEOUT_MS, 'eth_requestAccounts') as string[];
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

/** Sign in through the host's wallet. Only ever called because the person asked to sign in. */
async function walletSignIn(fid: number): Promise<Attempt> {
  const provider = await withTimeout(sdk.wallet.getEthereumProvider(), WALLET_CALL_TIMEOUT_MS, 'wallet')
    .catch(() => undefined) as WalletProvider | undefined;
  if (!provider) return { unavailable: true };
  let address: `0x${string}` | null;
  try {
    address = await walletAddress(provider);
  } catch {
    // Closed the wallet picker, or it never answered.
    return { declined: true };
  }
  if (!address) return { unavailable: true };

  // Ask the worker first: a wallet the account does not vouch for is never asked to sign.
  const link = await fetch(`/api/auth/miniapp/link?fid=${fid}&address=${address}`);
  if (!link.ok) return { unavailable: true };
  if (!((await link.json()) as { linked?: boolean }).linked) return { unavailable: true };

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
    return { declined: true };
  }
  return sessionFrom(await postJson('/api/auth/miniapp/session', { token: encodeProtocolToken(message, signature) }), fid);
}

let pending: Promise<string> | undefined;
/** The app-opens attempt is made once per page load; later background requests do not prompt again. */
let askedOnLoad = false;

/** Test hook: forget that this page load already asked. */
export function resetMiniAppAuthForTests(): void {
  askedOnLoad = false;
  pending = undefined;
}

async function acquire(options: MiniAppTokenOptions): Promise<string> {
  if (!(await sdk.isInMiniApp())) throw new NotSignedInError('Not in a mini app');
  const context = await sdk.context;
  const fid = context?.user?.fid;
  if (!fid) throw new NotSignedInError('The mini app host did not say who the user is');

  if (!options.force) {
    const saved = readSession(fid);
    if (saved) return saved.token;
  }

  const interactive = options.interactive === true;
  const native = fid >= NATIVE_FID_MIN;
  if (!interactive) {
    // Not every host signs in an account made on Hypersnap, and one that
    // does not says so on screen: not something to show when a page loads.
    if (askedOnLoad || native || declinedRecently(fid)) throw new NotSignedInError();
    askedOnLoad = true;
  }

  const viaHost = await hostSignIn(fid).catch((): Attempt => ({ unavailable: true }));
  if ('token' in viaHost) return viaHost.token;
  // For an account made on Hypersnap a refusal may be the host's, not the
  // person's: the wallet is still to try.
  if ('declined' in viaHost && !(native && interactive)) {
    markDeclined(fid);
    throw new NotSignedInError('Sign-in declined');
  }

  if (interactive) {
    const viaWallet = await walletSignIn(fid).catch((): Attempt => ({ unavailable: true }));
    if ('token' in viaWallet) return viaWallet.token;
    if ('declined' in viaWallet) throw new NotSignedInError('Sign-in declined');
  }

  throw new NotSignedInError(interactive ? 'This client could not sign you in' : undefined);
}

/**
 * The bearer for this mini app user. Concurrent callers share one attempt, so
 * the person is asked at most once however many requests are waiting.
 * Rejects with NotSignedInError when there is no session and none may be asked for.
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

/** The bearer if it can be had soon: a request does not sit behind a sign-in the person has yet to answer. */
function tokenSoon(): Promise<string | null> {
  const token = getMiniAppToken().catch(() => null);
  return Promise.race([token, new Promise<null>(resolve => setTimeout(() => resolve(null), REQUEST_WAIT_MS))]);
}

/**
 * `fetch` with the mini app bearer. Signed out, the request goes without one
 * and the server answers for an anonymous caller. A 401 on a stored session
 * (expired early, or revoked) drops it and tries once more with a fresh one.
 */
export async function miniAppFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const token = await tokenSoon();
  if (!token) return fetch(input, init);
  const response = await fetch(input, withBearer(init, token));
  if (response.status !== 401) return response;

  const context = await sdk.context;
  const fid = context?.user?.fid;
  if (!fid || readSession(fid)?.token !== token) return response;
  // The session died under a signed-in person: worth asking the host once more.
  clearMiniAppSession();
  askedOnLoad = false;
  const fresh = await tokenSoon();
  if (!fresh || fresh === token) return response;
  return fetch(input, withBearer(init, fresh));
}
