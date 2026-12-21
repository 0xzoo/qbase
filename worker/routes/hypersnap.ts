/**
 * Hypersnap as qbase's identity and public side (DECISIONS.md 2026-11-15).
 *
 *   GET  /api/hypersnap/accounts?address=0x…   accounts an address is the custody address of
 *   POST /api/auth/hypersnap/verify            { message, signature, fid, link? } → session, or link the fid
 *   GET  /api/auth/miniapp/link?fid=&address=  may this wallet sign in as this account? (asked before the wallet is)
 *   POST /api/auth/miniapp/siwf                { message, signature } the host's Sign In with Farcaster → session
 *   POST /api/auth/miniapp/session             { token } protocol token from the host's wallet → session
 *   GET  /api/hypersnap/signer                 the signed-in person's signer, as the node sees it
 *   POST /api/hypersnap/signer/request         start a signer request → what the custody wallet signs
 *   POST /api/hypersnap/signer/complete        { key, keyAddSignature, requestSignature } → signer state
 *
 * Sign in with Hypersnap is a SIWE message (nonce from /api/auth/siwe/nonce)
 * signed by the account's custody address. The worker recovers the signer
 * and asks its own node whether that address is the custody address of the
 * claimed account. No relay, no Optimism RPC, and it covers native accounts,
 * which exist on no chain. The account id stays the row key; the FID is
 * attached as the `farcaster` credential.
 *
 * In the mini app the host client signs (services/AuthService.ts): either its
 * own Sign In with Farcaster, with the account's key, or a protocol token
 * from the wallet it offers. Both are the same check against the node (the
 * signing address is the account's custody or auth address) and both are
 * traded here for the same kind of session, so the person is asked once a
 * week, not once a visit. No Quick Auth: Farcaster's servers are not part of
 * any of it.
 *
 * The custody key never reaches these routes: only its signatures do.
 */

import { RateLimitService } from '../services/RateLimitService';
import { requireFlexibleAuth } from '../middleware/auth';
import { isRewritten, resolveFarcaster, linkCredential, AccountError } from '../services/accounts/AccountService';
import { verifySiwe, SiweError } from '../services/accounts/SiweLogin';
import { parseSiweMessage } from 'viem/siwe';
import { parseFid, isNativeFid } from '../services/farcaster/fid';
import { createAccountSession } from './account';
import { AuthService, MiniAppNodeError } from '../services/AuthService';
import { isToken as isProtocolToken } from '@farcasterorg/quick-auth';
import {
  beginSignerRequest,
  completeSignerRequest,
  custodyAddressOf,
  fidsOfCustody,
  signerState,
  SignerRequestError,
} from '../services/hypersnap/GaslessSignerService';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A token is a short SIWE message and a signature; a contract wallet's signature can run longer. */
const MAX_TOKEN_LENGTH = 8192;
const FID_RESOURCE = 'farcaster://fid/';
/** How long a traded token is remembered: its longest life (1 h) plus the verifier's clock allowance. */
const TOKEN_MEMORY_S = 3600 + 600;

async function rateGate(request: Request, env: Env, endpoint: string, limit: number): Promise<Response | null> {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const allowed = await RateLimitService.fromEnv(env).checkLimit(ip, limit, 60, endpoint);
  return allowed ? null : new Response('Too Many Requests', { status: 429 });
}

function errorResponse(e: unknown): Response {
  if (e instanceof SignerRequestError) {
    if (e.detail) console.warn(`[hypersnap] ${e.code}: ${e.detail}`);
    return Response.json({ error: e.code }, { status: e.status });
  }
  if (e instanceof AccountError) return Response.json({ error: e.code }, { status: e.status });
  if (e instanceof SiweError) return Response.json({ error: e.code }, { status: 401 });
  if (e instanceof MiniAppNodeError) {
    console.warn(`[hypersnap] node_unavailable: ${e.message}`);
    return Response.json({ error: 'node_unavailable' }, { status: 503 });
  }
  console.error('[hypersnap] failed:', e);
  return Response.json({ error: 'internal_error' }, { status: 500 });
}

/** The account a Sign In with Farcaster message names: its one `farcaster://fid/<n>` resource. */
function fidOfSignInMessage(message: string): number | null {
  let resources: readonly string[] | undefined;
  try {
    resources = parseSiweMessage(message).resources;
  } catch {
    return null;
  }
  const named = (resources ?? []).filter(r => r.startsWith(FID_RESOURCE));
  return named.length === 1 ? parseFid(named[0].slice(FID_RESOURCE.length)) : null;
}

export async function handleHypersnapRoutes(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  try {
    // ── Which account does this custody address hold? ───────────────────────
    if (pathname === '/api/hypersnap/accounts' && method === 'GET') {
      const limited = await rateGate(request, env, 'hypersnap:accounts', 30);
      if (limited) return limited;
      const address = url.searchParams.get('address') ?? '';
      if (!ADDRESS.test(address)) return Response.json({ error: 'invalid_address' }, { status: 400 });
      const fids = await fidsOfCustody(env, address);
      return Response.json({ accounts: fids.map(fid => ({ fid, native: isNativeFid(fid) })) });
    }

    // ── Sign in with Hypersnap ──────────────────────────────────────────────
    if (pathname === '/api/auth/hypersnap/verify' && method === 'POST') {
      const limited = await rateGate(request, env, 'auth:hypersnap:verify', 10);
      if (limited) return limited;
      if (!(await isRewritten(env))) return Response.json({ error: 'accounts_not_ready' }, { status: 503 });

      const body = await request.json().catch(() => ({})) as { message?: string; signature?: `0x${string}`; fid?: unknown; link?: boolean };
      const fid = parseFid(body.fid);
      if (fid === null) return Response.json({ error: 'invalid_fid' }, { status: 400 });

      const { address } = await verifySiwe(env, request.url, body.message ?? '', body.signature ?? '0x', { ens: false });
      const custody = await custodyAddressOf(env, fid);
      if (!custody) return Response.json({ error: 'account_not_found' }, { status: 404 });
      if (custody !== address) return Response.json({ error: 'not_custody_address' }, { status: 403 });

      if (body.link) {
        const auth = await requireFlexibleAuth(request, env);
        if (!auth.authenticated || auth.accountId === undefined) return Response.json({ error: 'unauthorized' }, { status: 401 });
        await linkCredential(env, auth.accountId, 'farcaster', fid);
        return Response.json({ linked: 'farcaster', fid });
      }

      // First sight of this account creates its qbase account and profile row.
      const { ensureUserExists } = await import('../middleware/userAutoCreate');
      await ensureUserExists(env, fid);
      const accountId = await resolveFarcaster(env, fid);
      const session = await createAccountSession(env, accountId, 'hypersnap');
      return Response.json({ ...session, accountId, fid });
    }

    // ── Mini app: may this wallet sign in as this account? ──────────────────
    // Public protocol state, asked before the wallet is, so nobody is shown a
    // signature request that would be refused.
    if (pathname === '/api/auth/miniapp/link' && method === 'GET') {
      const limited = await rateGate(request, env, 'auth:miniapp:link', 30);
      if (limited) return limited;
      const fid = parseFid(url.searchParams.get('fid'));
      if (fid === null) return Response.json({ error: 'invalid_fid' }, { status: 400 });
      const address = url.searchParams.get('address') ?? '';
      if (!ADDRESS.test(address)) return Response.json({ error: 'invalid_address' }, { status: 400 });
      const link = await AuthService.fromEnv(env, request.url).linkOf(fid, address as `0x${string}`);
      return Response.json(link.linked ? { linked: true, method: link.method } : { linked: false, reason: link.reason });
    }

    // ── Mini app: the host's Sign In with Farcaster → session ───────────────
    // The message is the standard one (nonce from /api/auth/siwe/nonce, this
    // site as its domain, `farcaster://fid/<n>` as its resource). What differs
    // is who is asked whether the key belongs to the account: our node.
    if (pathname === '/api/auth/miniapp/siwf' && method === 'POST') {
      const limited = await rateGate(request, env, 'auth:miniapp:siwf', 10);
      if (limited) return limited;
      if (!(await isRewritten(env))) return Response.json({ error: 'accounts_not_ready' }, { status: 503 });

      const body = await request.json().catch(() => ({})) as { message?: unknown; signature?: unknown };
      const message = typeof body.message === 'string' && body.message.length <= MAX_TOKEN_LENGTH ? body.message : '';
      const fid = fidOfSignInMessage(message);
      if (fid === null) return Response.json({ error: 'invalid_message' }, { status: 400 });

      const { address } = await verifySiwe(env, request.url, message, (typeof body.signature === 'string' ? body.signature : '0x') as `0x${string}`, { ens: false, anyChain: true });
      const link = await AuthService.fromEnv(env, request.url).linkOf(fid, address);
      if (!link.linked) return Response.json({ error: 'not_account_address' }, { status: 403 });

      const { ensureUserExists } = await import('../middleware/userAutoCreate');
      await ensureUserExists(env, fid);
      const accountId = await resolveFarcaster(env, fid);
      const session = await createAccountSession(env, accountId, 'miniapp');
      return Response.json({ ...session, accountId, fid, method: link.method });
    }

    // ── Mini app: protocol token → session ──────────────────────────────────
    if (pathname === '/api/auth/miniapp/session' && method === 'POST') {
      const limited = await rateGate(request, env, 'auth:miniapp:session', 10);
      if (limited) return limited;
      if (!(await isRewritten(env))) return Response.json({ error: 'accounts_not_ready' }, { status: 503 });

      const body = await request.json().catch(() => ({})) as { token?: unknown };
      const token = typeof body.token === 'string' && body.token.length <= MAX_TOKEN_LENGTH ? body.token : '';
      if (!isProtocolToken(token)) return Response.json({ error: 'invalid_token' }, { status: 400 });

      const verified = await AuthService.fromEnv(env, request.url).verifyMiniAppToken(token);
      if (verified.unavailable) return Response.json({ error: 'node_unavailable' }, { status: 503 });
      if (!verified.valid || !verified.fid) {
        return Response.json({ error: 'invalid_token' }, { status: 401 });
      }
      const fid = verified.fid;

      // One session per signature. The token is itself a bearer for its hour;
      // this stops a copied one from being turned into a week.
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const usedKey = `miniapp-token:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
      if (await env.KV_USER_PROFILES.get(usedKey)) return Response.json({ error: 'token_used' }, { status: 401 });
      await env.KV_USER_PROFILES.put(usedKey, '1', { expirationTtl: TOKEN_MEMORY_S });

      const { ensureUserExists } = await import('../middleware/userAutoCreate');
      await ensureUserExists(env, fid);
      const accountId = await resolveFarcaster(env, fid);
      const session = await createAccountSession(env, accountId, 'miniapp');
      return Response.json({ ...session, accountId, fid, method: verified.method });
    }

    // ── The person's own signer ─────────────────────────────────────────────
    if (pathname === '/api/hypersnap/signer' || pathname === '/api/hypersnap/signer/request' || pathname === '/api/hypersnap/signer/complete') {
      const auth = await requireFlexibleAuth(request, env);
      if (!auth.authenticated) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (!auth.fid) return Response.json({ error: 'farcaster_required' }, { status: 409 });
      const fid = Number(auth.fid);

      if (pathname === '/api/hypersnap/signer' && method === 'GET') {
        return Response.json({ fid, signer: await signerState(env, fid) });
      }
      if (pathname === '/api/hypersnap/signer/request' && method === 'POST') {
        const limited = await rateGate(request, env, 'hypersnap:signer:request', 10);
        if (limited) return limited;
        return Response.json({ request: await beginSignerRequest(env, fid) });
      }
      if (pathname === '/api/hypersnap/signer/complete' && method === 'POST') {
        const limited = await rateGate(request, env, 'hypersnap:signer:complete', 10);
        if (limited) return limited;
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        return Response.json({ fid, signer: await completeSignerRequest(env, fid, body) });
      }
    }

    return null;
  } catch (e) {
    return errorResponse(e);
  }
}
