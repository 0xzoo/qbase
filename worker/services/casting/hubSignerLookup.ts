/**
 * hubSignerLookup — which Ed25519 key signs hub messages for a FID.
 *
 * Bots: wrangler secrets, one per account (the same map the queue consumer and
 * the agents use). Users: the key they authorised with a gasless KEY_ADD
 * (services/hypersnap/GaslessSignerService.ts), sealed in `user_signers`
 * with `provider = 'hypersnap'`. A person without one has no signer: nothing
 * can be cast or liked as them until they authorise a key at /hypersnap.
 *
 * A bot needs no D1 row: the key is on the account (on-chain via
 * scripts/register-anon-signer.ts, or a gasless KEY_ADD via
 * scripts/register-bot-signer.ts) and the node rejects an unregistered signer
 * with 400 "invalid signer", which the routers surface as a failure.
 * A bot whose secret is not set resolves to null here.
 */

import { userSignerKey } from '../hypersnap/GaslessSignerService';

export interface HubSigner {
  key: string;
  fid: number;
}

export async function hubSignerLookup(fid: number, env: any): Promise<HubSigner | null> {
  const botKeys: Record<number, string | undefined> = {
    [Number(env.ANON_FID) || 514282]: env.ANON_SIGNER_KEY,
    [Number(env.QGENT_FID) || 975961]: env.QGENT_SIGNER_KEY,
    [Number(env.POLLS_FID) || 3321680]: env.POLLS_SIGNER_KEY,
    [Number(env.QLAUDE_FID) || 1729350]: env.QLAUDE_SIGNER_KEY,
    [Number(env.QEMINI_FID) || 1729476]: env.QEMINI_SIGNER_KEY,
    [Number(env.CHATQPT_FID) || 1729438]: env.CHATQPT_SIGNER_KEY,
  };

  const key = botKeys[fid];
  if (key) return { key, fid };

  return userSignerKey(env, fid);
}

