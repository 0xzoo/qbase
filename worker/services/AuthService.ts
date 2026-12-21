// Mini app sign-in, checked against our own Hypersnap node. Nothing here
// asks Farcaster's servers: no Quick Auth (auth.farcaster.xyz), no relay, no
// Optimism RPC.
//
// A mini app proves who its user is in one of two ways, and trades either for
// a qbase session (routes/hypersnap.ts):
//
//   - Sign In with Farcaster from the host (`sdk.actions.signIn`): a SIWE
//     message naming the FID, signed by the account's own key. The usual
//     verifier checks the key against Optimism; `linkOf` asks our node
//     instead (custody address or auth address). This is what a Hypersnap
//     client such as Terminus asks mini apps to use: the person confirms with
//     Face ID and no wallet opens.
//   - a protocol token (`hqa1.…`, the fork's `sdk.protocolAuth`,
//     `@farcasterorg/quick-auth`): a SIWE message naming the FID, signed by a
//     wallet that is the account's custody or auth address. The way in for
//     native accounts where the host will not sign a Sign In with Farcaster
//     message for them.
//
// Web sign-in does not come through here (Sign in with Hypersnap, passkey,
// Ethereum, World ID each have their own routes).
import {
  createClient,
  createHub,
  resolveLink,
  HubError,
  InvalidTokenError,
  type Client,
  type Hub,
  type Link,
  type LinkMethod,
} from '@farcasterorg/quick-auth';
import { hypersnapFetch, hypersnapPrimaries, hypersnapFallbacks } from './hypersnapFailover';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

const DEFAULT_NODE = 'https://hs1.qbase.tech';

/**
 * Which addresses may sign in for an account: its custody address, or an
 * auth address the custody registered. Not a verified address. Any app
 * holding one of the account's signers can attach a wallet of its own as
 * "verified", so that link is only as good as the app that made it, and the
 * verifier's default is to trust the Farcaster app's signers (fid 9152),
 * which every account that ever used that app still carries. qbase trusts no
 * app with that.
 */
const LINK_POLICY: { trustedAppFids: readonly number[]; methods: readonly LinkMethod[] } = {
  trustedAppFids: [],
  methods: ['custody', 'authAddress'],
};

export interface MiniAppTokenResult {
  valid: boolean;
  fid?: number;
  /** How the signing address belongs to the account. */
  method?: LinkMethod;
  error?: string;
  /** The node could not be asked: neither accepted nor refused. */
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
    // Quick Auth JWTs are refused: accepting one means trusting Farcaster's key server.
    hit = { client: createClient({ ...options, ...LINK_POLICY, acceptQuickAuthJwt: false }), hub: createHub(options) };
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
   * Verify a protocol token. `unavailable` means the check could not be made;
   * callers that can answer 503 should, rather than tell a signed-in person
   * they are not.
   */
  async verifyMiniAppToken(token: string): Promise<MiniAppTokenResult> {
    const { client } = nodeClients(this.env);
    let failure: unknown;
    for (const domain of this.domains()) {
      try {
        const payload = await client.verifyToken({ token, domain });
        // Cannot happen with JWTs refused; said so the type narrows.
        if (payload.method === 'quickAuthServer') return { valid: false, error: 'Invalid token' };
        return { valid: true, fid: payload.sub, method: payload.method };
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
   * is held to: the host's Sign In with Farcaster message is checked with
   * it, and the app asks before it has a wallet sign.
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
