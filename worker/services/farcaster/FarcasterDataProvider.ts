/**
 * FarcasterDataProvider — one interface for every read qbase makes from the
 * network that is not a cast (casting is `services/casting/`).
 *
 * Call sites talk to `FarcasterDataRouter`, never to a node directly, so a
 * change of node or API is a change in `initFarcasterData()`, not in fifteen
 * route handlers.
 *
 * Implementations, both on qbase's own Hypersnap node (with node failover):
 *   - HypersnapDataProvider  (`/v2/farcaster`: profiles with follower counts,
 *                             by-username, address→FID, channel search,
 *                             best friends)
 *   - HubDataProvider        (bare `/v1`: userDataByFid, verificationsByFid,
 *                             userNameProofByName, linkById)
 *
 * The user shape is the `/v2/farcaster` wire format for the fields both can
 * fill, so the client (`src/pages/ProfilePage.tsx`) and the KV profile caches
 * read one shape whichever provider answered.
 */

export interface FarcasterUser {
  fid: number;
  username?: string;
  display_name?: string;
  pfp_url?: string;
  custody_address?: string;
  /** ISO time the account was registered. `/v2` only. */
  registered_at?: string;
  profile?: { bio?: { text?: string } };
  /** `/v2` only: the bare hub API has no follower index. */
  follower_count?: number;
  following_count?: number;
  verified_addresses?: {
    eth_addresses?: string[];
    sol_addresses?: string[];
    primary?: { eth_address?: string | null; sol_address?: string | null };
  };
  /** Which provider produced this record. */
  provider: string;
}

export interface FarcasterChannel {
  id: string;
  url: string;
  name: string;
  description?: string;
  image_url?: string;
  follower_count?: number;
  lead?: { fid: number; username: string; display_name: string; pfp_url?: string };
}

/** Follow edges between two FIDs, from `fid`'s point of view. */
export interface Relationship {
  /** fid follows targetFid */
  following: boolean;
  /** targetFid follows fid */
  followed_by: boolean;
}

/**
 * A data source. `getUsers` is the only required method; the rest are
 * capabilities a provider may or may not have. The router skips providers
 * that lack a capability and moves to the next one.
 */
export interface FarcasterDataProvider {
  readonly name: string;

  /** Users by FID. Missing FIDs are simply absent from the result. */
  getUsers(fids: number[]): Promise<FarcasterUser[]>;

  /** Exact username (fname) lookup. */
  getUserByUsername?(username: string): Promise<FarcasterUser | null>;

  /** Reverse lookup: which FIDs own any of these addresses (verified or custody). */
  getFidsByAddresses?(addresses: string[]): Promise<number[]>;

  /** Channel search by free text. */
  searchChannels?(query: string, limit: number): Promise<FarcasterChannel[]>;

  /** Most recent mutual follows of a FID ("besties"). */
  getBestFriends?(fid: number, limit: number): Promise<number[]>;

  /** Follow edges between two FIDs (the hub's link messages). */
  getRelationship?(fid: number, targetFid: number): Promise<Relationship>;
}

/** Thrown by the router when no configured provider can answer a request. */
export class NoProviderError extends Error {
  constructor(capability: string) {
    super(`No Farcaster data provider can ${capability}`);
    this.name = 'NoProviderError';
  }
}
