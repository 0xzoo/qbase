/**
 * HypersnapCastProvider — publishes a cast to Hypersnap as the person, with
 * the Ed25519 key they authorised by a gasless KEY_ADD
 * (services/hypersnap/GaslessSignerService.ts).
 *
 * Hypersnap is qbase's public side (DECISIONS.md 2026-11-15): a public
 * question or answer is a cast from its author's own signer. Writes go
 * through HypersnapService, so they fail over to HYPERSNAP_FALLBACK_ENDPOINTS
 * and a replayed message the node already holds counts as published.
 *
 * When the node refuses the key (it lapsed unused, or the person removed it
 * from another client) the row is reconciled before the error is rethrown, so
 * the next attempt does not find the dead key and the UI can ask for a new
 * one. The router then falls through to the next provider.
 */

import { createHypersnapService, HypersnapError } from '../HypersnapService';
import type { CastProvider, CastPayload, CastResult } from './CastProvider';

type SignerLookup = (fid: number, env: any) => Promise<{ key: string; fid: number } | null>;

export class HypersnapCastProvider implements CastProvider {
  readonly name = 'hypersnap';

  private signerLookup: SignerLookup;
  private onSignerRejected?: (fid: number, env: any) => Promise<unknown>;

  constructor(opts: {
    signerLookup: SignerLookup;
    /** Called when the node says the key is not a signer for the account. */
    onSignerRejected?: (fid: number, env: any) => Promise<unknown>;
  }) {
    this.signerLookup = opts.signerLookup;
    this.onSignerRejected = opts.onSignerRejected;
  }

  async canPublish(fid: number, env: any): Promise<boolean> {
    return !!(await this.signerLookup(fid, env));
  }

  async publish(payload: CastPayload, env: any): Promise<CastResult> {
    const signer = await this.signerLookup(payload.fid, env);
    if (!signer) {
      throw new Error(`No Hypersnap signer registered for FID ${payload.fid}`);
    }

    try {
      const result = await createHypersnapService(env).publishCast({
        signerKey: signer.key,
        fid: payload.fid,
        text: payload.text,
        embeds: payload.embeds,
        parentHash: payload.parentHash,
        parentAuthorFid: payload.parentAuthorFid,
      });
      return { ...result, provider: this.name };
    } catch (err) {
      if (err instanceof HypersnapError && isSignerRefusal(err) && this.onSignerRejected) {
        await this.onSignerRejected(payload.fid, env).catch(() => undefined);
      }
      throw err;
    }
  }
}

/** The node's ways of saying "this key does not sign for this account". */
function isSignerRefusal(err: HypersnapError): boolean {
  return err.isSignerRevoked || (err.status === 400 && /missing signer|out of scope|unknown signer/i.test(err.body));
}
