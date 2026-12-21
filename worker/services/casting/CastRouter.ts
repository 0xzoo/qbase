/**
 * CastRouter — selects and dispatches to the right CastProvider.
 *
 * Replaces the if/else branching in farcaster.ts with a priority-ordered
 * provider list. The first provider that canPublish() wins.
 *
 * Priority:
 *   1. HypersnapCastProvider  (a person's own gasless signer on Hypersnap)
 *   2. SnapchainCastProvider  (bots, when SNAPCHAIN_HUB_ENDPOINT is set)
 *   3. NeynarCastProvider     (fallback — grandfathered Neynar signers, bots)
 *
 * Adding a new provider = add it to the list + register in initCastRouter().
 * No route handler changes needed.
 */

import type { CastProvider, CastPayload, CastResult } from './CastProvider';
import { NeynarCastProvider } from './NeynarCastProvider';
import { SnapchainCastProvider, snapchainSignerLookup } from './SnapchainCastProvider';
import { HypersnapCastProvider } from './HypersnapCastProvider';
import { userHubSignerLookup } from './hubSignerLookup';
import { signerState } from '../hypersnap/GaslessSignerService';

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export class CastRouter {
  private providers: CastProvider[];
  private fallbackToNext: boolean;

  constructor(providers: CastProvider[], opts?: { fallbackToNext?: boolean }) {
    this.providers = providers;
    this.fallbackToNext = opts?.fallbackToNext ?? true;
  }

  /**
   * Publish a cast using the first available provider.
   *
   * If fallbackToNext is true (default), tries the next provider on failure.
   * This gives resilience — if Snapchain hub is down, Neynar catches it.
   *
   * If false, throws immediately on the first provider's failure.
   * Use false when you want strict provider pinning (e.g. "this user MUST
   * go through Snapchain").
   */
  async publish(payload: CastPayload, env: any): Promise<CastResult> {
    const errors: Array<{ provider: string; error: string }> = [];

    for (const provider of this.providers) {
      try {
        const can = await provider.canPublish(payload.fid, env);
        if (!can) {
          errors.push({ provider: provider.name, error: 'cannot publish (no signer)' });
          continue;
        }

        console.log(`[CastRouter] Publishing via ${provider.name} for FID ${payload.fid}`);
        const result = await provider.publish(payload, env);

        if (errors.length > 0) {
          console.log(
            `[CastRouter] ${provider.name} succeeded after ${errors.length} skipped:`,
            errors.map(e => e.provider).join(', ')
          );
        }

        return result;
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.warn(`[CastRouter] ${provider.name} failed for FID ${payload.fid}: ${msg}`);
        errors.push({ provider: provider.name, error: msg });

        if (!this.fallbackToNext) {
          throw err;
        }
      }
    }

    // All providers exhausted.
    const summary = errors.map(e => `${e.provider}: ${e.error}`).join('; ');
    throw new Error(`All cast providers failed: ${summary}`);
  }

  /**
   * List registered providers (for debugging/admin).
   */
  listProviders(): string[] {
    return this.providers.map(p => p.name);
  }
}

// ---------------------------------------------------------------------------
// Factory — called once in the route handler
// ---------------------------------------------------------------------------

/**
 * Initialize the CastRouter with the current provider stack.
 *
 * Swap provider order or add/remove providers here. The route handler
 * calls this and then router.publish() — it doesn't know or care which
 * backend is active.
 */
export function initCastRouter(env: any): CastRouter {
  const providers: CastProvider[] = [];

  // 1. Hypersnap — a person's own signer. People only: the bot accounts keep
  //    their existing path below until a bot cast through hs1 has been seen
  //    to reach the Snapchain side.
  if (env.HYPERSNAP_ENDPOINT) {
    providers.push(
      new HypersnapCastProvider({
        signerLookup: userHubSignerLookup,
        onSignerRejected: (fid, e) => signerState(e, fid),
      })
    );
  }

  // 2. Snapchain — bot accounts with a Snapchain-registered key.
  //    Uses FarcasterHubWriter + Snapchain hub endpoint.
  const snapchainEndpoint = env.SNAPCHAIN_HUB_ENDPOINT;
  if (snapchainEndpoint) {
    providers.push(
      new SnapchainCastProvider({
        hubEndpoint: snapchainEndpoint,
        signerLookup: snapchainSignerLookup,
      })
    );
  }

  // 3. Neynar — fallback for grandfathered signers.
  if (env.NEYNAR_API_KEY) {
    providers.push(new NeynarCastProvider());
  }

  if (providers.length === 0) {
    throw new Error('No cast providers configured. Set HYPERSNAP_ENDPOINT, SNAPCHAIN_HUB_ENDPOINT or NEYNAR_API_KEY.');
  }

  return new CastRouter(providers, { fallbackToNext: true });
}
