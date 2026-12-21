/**
 * HypersnapDataProvider — a Hypersnap node's `/v2/farcaster` REST API as a
 * FarcasterDataProvider.
 *
 * The node derives everything here from protocol data it holds itself:
 * profiles, follower counts, registration time, verifications, address→FID,
 * by-username, channel search, recency-ranked best friends. Keyless.
 *
 * Endpoints used, and nowhere else in the worker:
 *   GET /user/bulk                 users by FID
 *   GET /user/by_username          exact fname lookup
 *   GET /user/bulk-by-address      address → FID
 *   GET /channel/search            channel search
 *   GET /user/best_friends         besties
 *
 * `fetchImpl` is injectable: production passes `hypersnapFetch(env)` so a
 * request the primary node cannot serve is replayed on the fallback nodes.
 */

import type {
  FarcasterChannel,
  FarcasterDataProvider,
  FarcasterUser,
} from './FarcasterDataProvider';
import { parseFid } from './fid';

/** The node caps `user/bulk` at 100 FIDs per call. */
const BULK_FIDS_MAX = 100;
/** The node caps `user/bulk-by-address` at 350 addresses per call. */
const BULK_ADDRESSES_MAX = 350;

export interface HypersnapDataProviderOptions {
  /** `<node>/v2/farcaster`, e.g. `https://hs1.qbase.tech/v2/farcaster`. */
  baseUrl: string;
  /** Provider label stamped on every user. Defaults to `hypersnap`. */
  name?: string;
  fetchImpl?: typeof fetch;
}

/** The subset of the node's user object we read. */
interface WireUser {
  /** A number for legacy accounts; a decimal string for native ones (>= 2^32). */
  fid: number | string;
  username?: string;
  display_name?: string;
  pfp_url?: string;
  custody_address?: string;
  registered_at?: string;
  profile?: { bio?: { text?: string } };
  follower_count?: number;
  following_count?: number;
  verified_addresses?: FarcasterUser['verified_addresses'];
}

export class HypersnapApiError extends Error {
  status: number;
  constructor(status: number, body: string, path: string, host: string) {
    super(`${host} ${status} on ${path}: ${body.slice(0, 200)}`);
    this.name = 'HypersnapApiError';
    this.status = status;
  }
}

export class HypersnapDataProvider implements FarcasterDataProvider {
  readonly name: string;
  private base: string;
  private fetchImpl: typeof fetch;

  constructor(opts: HypersnapDataProviderOptions) {
    if (!opts.baseUrl) throw new Error('HypersnapDataProvider: baseUrl is required');
    this.name = opts.name ?? 'hypersnap';
    this.base = opts.baseUrl.replace(/\/$/, '');
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async getUsers(fids: number[]): Promise<FarcasterUser[]> {
    const unique = Array.from(new Set(fids.filter(f => Number.isInteger(f) && f > 0)));
    if (unique.length === 0) return [];
    const out: FarcasterUser[] = [];
    for (let i = 0; i < unique.length; i += BULK_FIDS_MAX) {
      const batch = unique.slice(i, i + BULK_FIDS_MAX);
      const data = await this.get<{ users?: WireUser[] }>(`/user/bulk?fids=${batch.join(',')}`);
      for (const u of data.users ?? []) {
        const user = this.toUser(u);
        if (user) out.push(user);
      }
    }
    return out;
  }

  async getUserByUsername(username: string): Promise<FarcasterUser | null> {
    try {
      const data = await this.get<{ user?: WireUser }>(
        `/user/by_username?username=${encodeURIComponent(username)}`,
      );
      return data.user ? this.toUser(data.user) : null;
    } catch (err) {
      if (err instanceof HypersnapApiError && err.status === 404) return null;
      throw err;
    }
  }

  async getFidsByAddresses(addresses: string[]): Promise<number[]> {
    const unique = Array.from(new Set(addresses.map(a => a.toLowerCase())));
    if (unique.length === 0) return [];
    const fids = new Set<number>();
    for (let i = 0; i < unique.length; i += BULK_ADDRESSES_MAX) {
      const batch = unique.slice(i, i + BULK_ADDRESSES_MAX);
      const data = await this.get<Record<string, Array<{ fid?: number | string }>>>(
        `/user/bulk-by-address?addresses=${batch.join(',')}`,
      );
      for (const users of Object.values(data)) {
        if (!Array.isArray(users)) continue;
        for (const u of users) {
          const fid = parseFid(u.fid);
          if (fid !== null) fids.add(fid);
        }
      }
    }
    return Array.from(fids).sort((a, b) => a - b);
  }

  async searchChannels(query: string, limit: number): Promise<FarcasterChannel[]> {
    const data = await this.get<{ channels?: FarcasterChannel[] }>(
      `/channel/search?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(limit, 20))}`,
    );
    return data.channels ?? [];
  }

  async getBestFriends(fid: number, limit: number): Promise<number[]> {
    const data = await this.get<{ users?: Array<{ fid: number | string }> }>(
      `/user/best_friends?fid=${fid}&limit=${Math.max(1, Math.min(limit, 50))}`,
    );
    return (data.users ?? []).map(u => parseFid(u.fid)).filter((f): f is number => f !== null);
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, { headers: { accept: 'application/json' } });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new HypersnapApiError(res.status, body, path.split('?')[0], this.name);
    }
    return (await res.json()) as T;
  }

  /**
   * Null when the wire fid is not a usable FID, or the node does not hold the
   * account; callers drop the record.
   */
  private toUser(u: WireUser): FarcasterUser | null {
    const fid = parseFid(u.fid);
    if (fid === null) return null;
    // The node answers for a FID it has never seen with a hollow record
    // (custody_address "", registered_at "", username "fid:<n>", zero counts)
    // rather than leaving it out. That is every Farcaster account registered
    // on Optimism after the 2026-11-13 fork: Hypersnap does not follow those
    // registrations. An account it holds, legacy or native, has both fields.
    if (u.custody_address === '' && u.registered_at === '') return null;
    const out: FarcasterUser = { fid, provider: this.name };
    // An account with no fname comes back as the placeholder "fid:<n>". That
    // is not a name anyone can be addressed by, so it is left unset.
    if (u.username && !u.username.startsWith('fid:')) out.username = u.username;
    if (u.display_name) out.display_name = u.display_name;
    if (u.pfp_url) out.pfp_url = u.pfp_url;
    if (u.custody_address) out.custody_address = u.custody_address;
    if (u.registered_at) out.registered_at = u.registered_at;
    if (u.profile) out.profile = u.profile;
    if (typeof u.follower_count === 'number') out.follower_count = u.follower_count;
    if (typeof u.following_count === 'number') out.following_count = u.following_count;
    if (u.verified_addresses) out.verified_addresses = u.verified_addresses;
    return out;
  }
}
