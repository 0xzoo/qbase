/**
 * ReactionRouter — selects and dispatches to the right ReactionProvider.
 *
 * Mirror of CastRouter for likes / recasts. One provider today:
 *   1. HubReactionProvider  (qbase's node: bot keys, and the gasless signer
 *                            a person authorised at /hypersnap)
 *
 * The first provider whose canReact() is true handles the reaction; on
 * failure the next one, if any, is tried.
 */

import type { ReactionPayload, ReactionProvider, ReactionResult } from './ReactionProvider';
import { HubReactionProvider } from './HubReactionProvider';
import { hubSignerLookup } from './hubSignerLookup';
import { hypersnapFetch } from '../hypersnapFailover';

export class ReactionRouter {
  private providers: ReactionProvider[];

  constructor(providers: ReactionProvider[]) {
    this.providers = providers;
  }

  /** True when at least one provider can react for this FID. */
  async canReact(fid: number, env: any): Promise<boolean> {
    for (const p of this.providers) {
      if (await p.canReact(fid, env)) return true;
    }
    return false;
  }

  add(payload: ReactionPayload, env: any): Promise<ReactionResult> {
    return this.dispatch('add', payload, env);
  }

  remove(payload: ReactionPayload, env: any): Promise<ReactionResult> {
    return this.dispatch('remove', payload, env);
  }

  listProviders(): string[] {
    return this.providers.map(p => p.name);
  }

  private async dispatch(op: 'add' | 'remove', payload: ReactionPayload, env: any): Promise<ReactionResult> {
    const errors: Array<{ provider: string; error: string }> = [];

    for (const provider of this.providers) {
      try {
        if (!(await provider.canReact(payload.fid, env))) {
          errors.push({ provider: provider.name, error: 'cannot react (no signer)' });
          continue;
        }
        console.log(`[ReactionRouter] ${op} ${payload.type} via ${provider.name} for FID ${payload.fid}`);
        return await provider[op](payload, env);
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.warn(`[ReactionRouter] ${provider.name} failed for FID ${payload.fid}: ${msg}`);
        errors.push({ provider: provider.name, error: msg });
      }
    }

    const summary = errors.map(e => `${e.provider}: ${e.error}`).join('; ');
    throw new Error(`All reaction providers failed: ${summary}`);
  }
}

/**
 * Initialize the ReactionRouter with the current provider stack.
 * The node at HUB_ENDPOINT (else HYPERSNAP_ENDPOINT), with node failover.
 */
export function initReactionRouter(env: any): ReactionRouter {
  const providers: ReactionProvider[] = [];

  const hubEndpoint = env.HUB_ENDPOINT || env.HYPERSNAP_ENDPOINT;
  if (hubEndpoint) {
    providers.push(new HubReactionProvider({ hubEndpoint, signerLookup: hubSignerLookup, fetchImpl: hypersnapFetch(env) }));
  }

  if (providers.length === 0) {
    throw new Error('No reaction providers configured. Set HUB_ENDPOINT.');
  }

  return new ReactionRouter(providers);
}
