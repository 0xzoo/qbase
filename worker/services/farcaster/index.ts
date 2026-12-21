/**
 * farcaster/ — pluggable *read* providers over qbase's Hypersnap node
 * (casting lives in casting/).
 *
 * Usage:
 *   import { initFarcasterData } from '../services/farcaster';
 *   const user = await initFarcasterData(env).getUser(fid);      // profile
 *   const fids = await initFarcasterData(env).getFidsByAddresses(addrs);
 *
 * Provider order is `FC_DATA_PROVIDER_ORDER` (default `hypersnap,hub`).
 * Adding a provider: implement FarcasterDataProvider, register it in
 * initFarcasterData(). No route handler changes.
 */

export type {
  FarcasterUser,
  FarcasterChannel,
  FarcasterDataProvider,
  Relationship,
} from './FarcasterDataProvider';
export { NoProviderError } from './FarcasterDataProvider';
export { HypersnapDataProvider, HypersnapApiError } from './HypersnapDataProvider';
export { HubDataProvider } from './HubDataProvider';
export { FarcasterDataRouter, initFarcasterData } from './FarcasterDataRouter';
