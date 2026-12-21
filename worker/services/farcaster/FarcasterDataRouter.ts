/**
 * FarcasterDataRouter — priority-ordered fan-out over FarcasterDataProviders.
 *
 *   getUsers: asks providers in order; each fills the FIDs the previous ones
 *             missed. A provider that throws is logged and skipped.
 *   getFidsByAddresses: the UNION over every provider that implements it —
 *             a holder-gate snapshot wants the most complete FID set.
 *   other capabilities (by-username, channel search, besties, follow edges):
 *             first provider that implements the method and does not throw
 *             wins.
 *
 * Order comes from `FC_DATA_PROVIDER_ORDER`; default `hypersnap,hub`. Both
 * providers read qbase's own Hypersnap node and fail over node-to-node
 * (`HYPERSNAP_FALLBACK_ENDPOINTS`) underneath the provider order.
 */

import {
  type Relationship,
  NoProviderError,
  type FarcasterChannel,
  type FarcasterDataProvider,
  type FarcasterUser,
} from './FarcasterDataProvider';
import { HypersnapDataProvider } from './HypersnapDataProvider';
import { HubDataProvider } from './HubDataProvider';
import { hypersnapFetch } from '../hypersnapFailover';

export const DEFAULT_PROVIDER_ORDER = 'hypersnap,hub';

export class FarcasterDataRouter {
  private providers: FarcasterDataProvider[];

  constructor(providers: FarcasterDataProvider[]) {
    this.providers = providers;
  }

  listProviders(): string[] {
    return this.providers.map(p => p.name);
  }

  async getUsers(fids: number[]): Promise<FarcasterUser[]> {
    let remaining = Array.from(new Set(fids.filter(f => Number.isInteger(f) && f > 0)));
    const found = new Map<number, FarcasterUser>();
    for (const p of this.providers) {
      if (remaining.length === 0) break;
      try {
        for (const u of await p.getUsers(remaining)) {
          if (!found.has(u.fid)) found.set(u.fid, u);
        }
        remaining = remaining.filter(f => !found.has(f));
      } catch (err) {
        console.warn(`[FarcasterData] ${p.name}.getUsers failed: ${(err as Error)?.message ?? err}`);
      }
    }
    return Array.from(found.values());
  }

  async getUser(fid: number): Promise<FarcasterUser | null> {
    const users = await this.getUsers([fid]);
    return users.find(u => u.fid === fid) ?? null;
  }

  /**
   * One account, telling "the node does not hold it" (null) apart from "the
   * node could not be asked" (throws). `getUser` folds both into null, which
   * is right for display and wrong for a decision about the person.
   *
   * Null only when every provider answered and none has the account: a FID
   * that is not on Hypersnap (a Farcaster account registered after the fork).
   */
  async findUser(fid: number): Promise<FarcasterUser | null> {
    let lastErr: unknown = null;
    let failed = 0;
    for (const p of this.providers) {
      try {
        const user = (await p.getUsers([fid])).find(u => u.fid === fid);
        if (user) return user;
      } catch (err) {
        failed++;
        lastErr = err;
        console.warn(`[FarcasterData] ${p.name}.getUsers failed: ${(err as Error)?.message ?? err}`);
      }
    }
    if (failed > 0 || this.providers.length === 0) throw lastErr ?? new NoProviderError('getUsers');
    return null;
  }

  /** `pfp_url` for a FID, or null. The most common question the app asks. */
  async getAvatarUrl(fid: number): Promise<string | null> {
    return (await this.getUser(fid))?.pfp_url ?? null;
  }

  /** Exact username lookup from the first capable provider. */
  async getUserByUsername(username: string): Promise<FarcasterUser | null> {
    // `return await` (not bare `return`): workerd flags a promise that rejects
    // before the async wrapper adopts it as an unhandled rejection.
    return await this.first('getUserByUsername', p => p.getUserByUsername!(username), null);
  }

  /** Union of every provider's answer; throws only if all of them fail. */
  async getFidsByAddresses(addresses: string[]): Promise<number[]> {
    if (addresses.length === 0) return [];
    const capable = this.providers.filter(p => typeof p.getFidsByAddresses === 'function');
    if (capable.length === 0) throw new NoProviderError('getFidsByAddresses');
    const fids = new Set<number>();
    let ok = 0;
    let lastErr: unknown = null;
    for (const p of capable) {
      try {
        for (const f of await p.getFidsByAddresses!(addresses)) fids.add(f);
        ok++;
      } catch (err) {
        lastErr = err;
        console.warn(`[FarcasterData] ${p.name}.getFidsByAddresses failed: ${(err as Error)?.message ?? err}`);
      }
    }
    if (ok === 0) throw lastErr;
    return Array.from(fids).sort((a, b) => a - b);
  }

  async searchChannels(query: string, limit = 10): Promise<FarcasterChannel[]> {
    return await this.first('searchChannels', p => p.searchChannels!(query, limit), []);
  }

  async getBestFriends(fid: number, limit = 50): Promise<number[]> {
    return await this.first('getBestFriends', p => p.getBestFriends!(fid, limit));
  }

  /** Follow edges between two FIDs, from the hub's link messages. */
  async getRelationship(fid: number, targetFid: number): Promise<Relationship> {
    return await this.first('getRelationship', p => p.getRelationship!(fid, targetFid));
  }

  /**
   * Run `fn` on the first provider that has `capability`; on failure try the
   * next. With a `fallback`, exhausting providers returns it; without one it
   * throws (the last error, or NoProviderError when nobody had the capability).
   */
  private async first<T>(
    capability: keyof FarcasterDataProvider,
    fn: (p: FarcasterDataProvider) => Promise<T>,
    fallback?: T,
  ): Promise<T> {
    let lastErr: unknown = null;
    let tried = 0;
    for (const p of this.providers) {
      if (typeof p[capability] !== 'function') continue;
      tried++;
      try {
        return await fn(p);
      } catch (err) {
        lastErr = err;
        console.warn(`[FarcasterData] ${p.name}.${String(capability)} failed: ${(err as Error)?.message ?? err}`);
      }
    }
    if (fallback !== undefined) return fallback;
    if (tried === 0 || lastErr === null) throw new NoProviderError(String(capability));
    throw lastErr;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface InitFarcasterDataOptions {
  fetchImpl?: typeof fetch;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

/**
 * Build the router from env. Order: `FC_DATA_PROVIDER_ORDER` (comma list of
 * `hypersnap` / `hub`), default `hypersnap,hub`.
 *   hypersnap — the node's `/v2/farcaster` API at `HYPERSNAP_ENDPOINT` (falls
 *               back to `HUB_ENDPOINT`), keyless.
 *   hub       — the node's bare `/v1/*` API at `HUB_ENDPOINT`: profiles and
 *               follow edges when the `/v2` layer is down or missing.
 * Requests fail over to `HYPERSNAP_FALLBACK_ENDPOINTS`. A provider whose
 * config is missing is skipped. Throws when nothing is configured — every
 * deployment must be able to resolve a FID to a profile.
 */
export function initFarcasterData(env: Env, opts: InitFarcasterDataOptions = {}): FarcasterDataRouter {
  const order = String(env?.FC_DATA_PROVIDER_ORDER ?? DEFAULT_PROVIDER_ORDER)
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const providers: FarcasterDataProvider[] = [];
  const nodeFetch = opts.fetchImpl ?? hypersnapFetch(env ?? {});
  for (const name of order) {
    if (name === 'hypersnap') {
      const endpoint: string | undefined = env?.HYPERSNAP_ENDPOINT ?? env?.HUB_ENDPOINT;
      if (endpoint) {
        providers.push(new HypersnapDataProvider({
          baseUrl: `${String(endpoint).replace(/\/$/, '')}/v2/farcaster`,
          fetchImpl: nodeFetch,
        }));
      }
    } else if (name === 'hub') {
      const hubEndpoint: string | undefined = env?.HUB_ENDPOINT ?? env?.HYPERSNAP_ENDPOINT;
      if (hubEndpoint) providers.push(new HubDataProvider({ hubEndpoint, fetchImpl: nodeFetch }));
    } else {
      console.warn(`[FarcasterData] unknown provider "${name}" in FC_DATA_PROVIDER_ORDER`);
    }
  }
  if (providers.length === 0) {
    throw new Error('No Farcaster data providers configured. Set HYPERSNAP_ENDPOINT / HUB_ENDPOINT.');
  }
  return new FarcasterDataRouter(providers);
}
