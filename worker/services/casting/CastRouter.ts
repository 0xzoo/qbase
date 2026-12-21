/**
 * CastRouter — selects and dispatches to the right CastProvider.
 *
 * Replaces the if/else branching in farcaster.ts with a priority-ordered
 * provider list. The first provider that canPublish() wins.
 *
 * One provider today: HypersnapCastProvider (qbase's node: a bot's own key,
 * or the gasless signer a person authorised at /hypersnap). Hypersnap is the
 * only network qbase writes to.
 *
 * Every key is one qbase holds itself. An account with no key here cannot be
 * cast for: the route answers "no signer" and the client offers /hypersnap.
 *
 * Adding a new provider = add it to the list + register in initCastRouter().
 * No route handler changes needed.
 */

import type { CastProvider, CastPayload, CastResult } from './CastProvider';
import { HypersnapCastProvider } from './HypersnapCastProvider';
import { hubSignerLookup } from './hubSignerLookup';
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
   * Node-to-node failover already happens inside each provider.
   *
   * If false, throws immediately on the first provider's failure.
   * Use false when you want strict provider pinning.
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

  // 1. Hypersnap — bots sign with their own keys (wrangler secrets), people
  //    with the signer they authorised by a gasless KEY_ADD.
  if (env.HYPERSNAP_ENDPOINT || env.HUB_ENDPOINT) {
    providers.push(
      new HypersnapCastProvider({
        signerLookup: hubSignerLookup,
        onSignerRejected: (fid, e) => signerState(e, fid),
      })
    );
  }

  if (providers.length === 0) {
    throw new Error('No cast providers configured. Set HYPERSNAP_ENDPOINT.');
  }

  return new CastRouter(providers, { fallbackToNext: true });
}
