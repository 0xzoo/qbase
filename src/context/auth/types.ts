/**
 * Shared types for AuthContext and the per-mode hooks under src/context/auth/.
 */

export interface User {
  username?: string;
  fid?: number;
  pfpUrl?: string;
  displayName?: string;
  bio?: string; // Native profile bio
  profileSource?: string; // 'farcaster' | 'native' | 'passkey'
  quickAuthToken?: string; // the mini app bearer: a qbase session from the host wallet's signature, else a Quick Auth JWT (src/lib/miniAppAuth.ts)
  sessionToken?: string; // qbase session token (web: Hypersnap, passkey, Ethereum or World ID sign-in)
  passkeyAddress?: string; // Quilibrium passkey address (for passkey auth)
}
