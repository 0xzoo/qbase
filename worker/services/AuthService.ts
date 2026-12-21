// Mini app sign-in. A mini app proves who its user is with one of two tokens:
//
//   - a protocol token (`hqa1.…`): a Sign-In with Ethereum message naming the
//     FID, signed by a wallet in the host client. It is checked here and
//     against our own Hypersnap node: is the signing address the account's
//     custody address, an auth address, or a verified address a trusted app
//     added? No third party is asked. This is the fork's own scheme
//     (`@farcasterorg/quick-auth`, farcasterorg/miniapps) and it covers native
//     accounts.
//   - a classic Quick Auth JWT, issued by Farcaster's server
//     (auth.farcaster.xyz) and checked against that server's keys. Kept so a
//     host client that cannot sign a protocol token is not locked out.
//
// The app trades a protocol token for a qbase session at
// POST /api/auth/miniapp/session (routes/hypersnap.ts), so the node is asked
// once per sign-in, not once per request.
//
// Web sign-in does not come through here (Sign in with Hypersnap, passkey,
// Ethereum, World ID each have their own routes); Sign in with Farcaster, with
// its relay and Optimism RPC, was removed 2026-12-21.
import {
  createClient,
  createHub,
  resolveLink,
  HubError,
  InvalidTokenError,
  ALL_LINK_METHODS,
  DEFAULT_TRUSTED_APP_FIDS,
  type Client,
  type Hub,
  type Link,
  type LinkMethod,
} from '@farcasterorg/quick-auth';
import { hypersnapFetch, hypersnapPrimaries, hypersnapFallbacks } from './hypersnapFailover';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

const DEFAULT_NODE = 'https://hs1.qbase.tech';

/** Which addresses may sign in for an account. The verifier's defaults, named so both paths share them. */
const LINK_POLICY = { trustedAppFids: DEFAULT_TRUSTED_APP_FIDS, methods: ALL_LINK_METHODS };

export interface MiniAppTokenResult {
  valid: boolean;
  fid?: number;
  /** Which kind of token it was. */
  kind?: 'protocol' | 'quickAuth';
  /** Protocol tokens: how the signing address belongs to the account. */
  method?: LinkMethod;
  error?: string;
  /** The node (or, for a JWT, Farcaster's key server) could not be asked: neither accepted nor refused. */
  unavailable?: boolean;
}

interface NodeClients {
  client: Client;
  hub: Hub;
}

/**
 * One verifier per node configuration per isolate: it caches address↔account
 * answers for a minute, which a per-request instance would throw away.
 */
const clients = new Map<string, NodeClients>();

function nodeClients(env: Env): NodeClients {
  const primaries = hypersnapPrimaries(env);
  const key = `${primaries.join(',')}|${hypersnapFallbacks(env).join(',')}`;
  let hit = clients.get(key);
  if (!hit) {
    const hubUrl = primaries[0] ?? DEFAULT_NODE;
    const failover = hypersnapFetch(primaries.length > 0 ? env : { ...env, HYPERSNAP_ENDPOINT: DEFAULT_NODE });
    // The verifier hands every request one timeout signal. Dropped here, so
    // each node gets its own per-attempt timeout from the failover fetch
    // instead of the second node inheriting a signal that already fired.
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const rest = { ...(init ?? {}) };
      delete rest.signal;
      return failover(input instanceof Request ? input : String(input), rest);
    }) as typeof fetch;
    const options = { hubUrl, fetch: fetchImpl };
    hit = { client: createClient({ ...options, ...LINK_POLICY }), hub: createHub(options) };
    clients.set(key, hit);
  }
  return hit;
}

/** Test hook: forget the cached verifiers (and their link caches). */
export function resetAuthClients(): void {
  clients.clear();
}

export class AuthService {
  private env: Env;
  private hostname: string;

  constructor(hostname: string, env: Env = {}) {
    this.hostname = hostname;
    this.env = env;
  }

  static fromEnv(env: Env, requestUrl?: string): AuthService {
    // Prefer actual hostname from request, fall back to config
    let hostname = env.HOSTNAME || 'localhost:5173';

    // If request URL provided, use it for preview URLs
    if (requestUrl) {
      try {
        const url = new URL(requestUrl);
        // Use request hostname for workers.dev domains (handles preview URLs)
        if (url.hostname.includes('.workers.dev')) {
          hostname = url.hostname;
        }
      } catch {
        // Fall back to configured hostname
      }
    }

    return new AuthService(hostname, env);
  }

  /**
   * The domains a token may be for. On a workers.dev preview the host signs
   * for the base domain (e.g. "qbase-v2.z00.workers.dev" under
   * "abc123.qbase-v2-dev.z00.workers.dev"), so that is tried second.
   */
  private domains(): string[] {
    if (!this.hostname.includes('.workers.dev')) return [this.hostname];
    const base = this.hostname.split('.').slice(-3).join('.');
    return base === this.hostname ? [this.hostname] : [this.hostname, base];
  }

  /**
   * Verify a mini app bearer: a protocol token or a Quick Auth JWT.
   * `unavailable` means the check could not be made; callers that can answer
   * 503 should, rather than tell a signed-in person they are not.
   */
  async verifyMiniAppToken(token: string): Promise<MiniAppTokenResult> {
    const { client } = nodeClients(this.env);
    let failure: unknown;
    for (const domain of this.domains()) {
      try {
        const payload = await client.verifyToken({ token, domain });
        return payload.method === 'quickAuthServer'
          ? { valid: true, fid: payload.sub, kind: 'quickAuth' }
          : { valid: true, fid: payload.sub, kind: 'protocol', method: payload.method };
      } catch (e) {
        failure = e;
        // Only a refusal is worth a second domain; an outage is not.
        if (!(e instanceof InvalidTokenError)) break;
      }
    }

    if (failure instanceof InvalidTokenError) {
      // Expected for session tokens, which the middleware tries next: not logged.
      return { valid: false, error: 'Invalid token' };
    }
    if (failure instanceof HubError) {
      console.warn('[Auth] mini app token could not be checked:', failure.message);
      return { valid: false, error: 'node_unavailable', unavailable: true };
    }
    console.error('[Auth] mini app token verification failed:', failure);
    return { valid: false, error: 'Token verification failed' };
  }

  /**
   * Whether `address` may sign in as `fid`, by the same rule a protocol token
   * is held to. Lets the app find out before it asks the wallet to sign.
   * Throws HubError when the node cannot be asked.
   */
  async linkOf(fid: number, address: `0x${string}`): Promise<Link> {
    return resolveLink(nodeClients(this.env).hub, fid, address, LINK_POLICY);
  }

  /**
   * Middleware helper to extract and verify Bearer token from Authorization header
   */
  async verifyAuthHeader(authHeader: string | null): Promise<MiniAppTokenResult> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { valid: false, error: 'Missing or invalid Authorization header' };
    }

    const token = authHeader.split(' ')[1];
    return this.verifyMiniAppToken(token);
  }
}

export { HubError as MiniAppNodeError };
