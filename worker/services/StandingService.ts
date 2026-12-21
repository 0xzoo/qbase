/**
 * Account standing — qbase's own answer to "is this an established account?",
 * from what its node and its own tables hold (DECISIONS.md 2026-12-15). It
 * gates anonymous posting and Q's replies to strangers.
 *
 * An account is in good standing when either holds:
 *   - the person's qbase account carries a World ID credential; or
 *   - the Hypersnap account predates the fork (FID < 2^32, so it was
 *     registered on-chain and cost something) and has at least
 *     STANDING_MIN_FOLLOWERS followers.
 *
 * A native account is free to create and so are its followers: follower
 * count is not evidence for one, and it qualifies through World ID only.
 *
 * A FID below 2^32 is not always on Hypersnap: the network stopped following
 * Farcaster's on-chain registrations at the fork (2026-11-13), so an account
 * created on Farcaster since then is one the node has never seen. It has no
 * followers here to count and qualifies through World ID only.
 *
 * This is a floor against throwaway accounts, not an identity-cost model.
 * Nothing that moves money may rely on `established`: the quiz airdrops ask
 * for `via: 'world'` and are switched off until identity cost is designed.
 */

import { initFarcasterData } from './farcaster';
import type { FarcasterUser } from './farcaster/FarcasterDataProvider';
import { isNativeFid } from './farcaster/fid';
import { lookupUserKeyForFid, isAccountId } from './accounts/AccountService';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

export const STANDING_MIN_FOLLOWERS = 25;

export type Standing =
  | { ok: true; via: 'world' | 'established' }
  /**
   * `unknown`: the node could not be asked, so the account is neither cleared
   * nor refused. Callers fail closed and say "try again", never "too new".
   */
  | { ok: false; reason: 'native_account' | 'few_followers' | 'not_on_hypersnap' | 'unknown' };

const OK_TTL_SECONDS = 6 * 60 * 60;
/** Short: a refused person may verify with World ID or pass the floor soon after. */
const REFUSED_TTL_SECONDS = 10 * 60;
const cacheKey = (fid: number) => `standing:${fid}`;

/** True when the qbase account behind this FID holds a World ID credential. */
export async function hasWorldCredential(env: Env, fid: number): Promise<boolean> {
  const accountId = await lookupUserKeyForFid(env, fid);
  if (accountId === undefined || !isAccountId(accountId)) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM account_credentials WHERE kind = 'world' AND account_id = ? LIMIT 1`,
  ).bind(accountId).first();
  return !!row;
}

async function compute(env: Env, fid: number): Promise<Standing> {
  try {
    if (await hasWorldCredential(env, fid)) return { ok: true, via: 'world' };
  } catch (e) {
    console.warn('[Standing] credential lookup failed:', e instanceof Error ? e.message : e);
    return { ok: false, reason: 'unknown' };
  }
  if (isNativeFid(fid)) return { ok: false, reason: 'native_account' };

  let user: FarcasterUser | null;
  try {
    user = await initFarcasterData(env).findUser(fid);
  } catch (e) {
    console.warn('[Standing] profile lookup failed:', e instanceof Error ? e.message : e);
    return { ok: false, reason: 'unknown' };
  }
  // The node answered and holds no such account: a decided refusal, not a retry.
  if (!user) return { ok: false, reason: 'not_on_hypersnap' };
  // Only the node's /v2 layer counts followers; without it there is no answer.
  const followers = user.follower_count;
  if (typeof followers !== 'number') return { ok: false, reason: 'unknown' };
  return followers >= STANDING_MIN_FOLLOWERS
    ? { ok: true, via: 'established' }
    : { ok: false, reason: 'few_followers' };
}

/** The account's standing, cached in KV (6 h when good, 10 min when refused, never when unknown). */
export async function accountStanding(env: Env, fid: number): Promise<Standing> {
  if (!Number.isSafeInteger(fid) || fid <= 0) return { ok: false, reason: 'unknown' };
  const kv = env.KV_USER_PROFILES;
  try {
    const cached = await kv?.get(cacheKey(fid), 'json') as Standing | null;
    if (cached && typeof cached === 'object' && 'ok' in cached) return cached;
  } catch {
    // KV read failure: compute.
  }
  const standing = await compute(env, fid);
  if (standing.ok || standing.reason !== 'unknown') {
    try {
      await kv?.put(cacheKey(fid), JSON.stringify(standing), {
        expirationTtl: standing.ok ? OK_TTL_SECONDS : REFUSED_TTL_SECONDS,
      });
    } catch (e) {
      console.warn('[Standing] cache write failed:', e instanceof Error ? e.message : e);
    }
  }
  return standing;
}

/** What to tell a person whose standing does not allow an action. */
export function standingRefusal(standing: Standing): string {
  if (standing.ok) return '';
  if (standing.reason === 'unknown') return 'Could not check your account just now. Try again in a minute.';
  if (standing.reason === 'not_on_hypersnap') {
    return 'This Farcaster account is not on Hypersnap (accounts created after the November 2026 fork are not). Verify with World ID to post anonymously, or post with your identity.';
  }
  return `Anonymous posting needs an established account: verify with World ID, or post with your identity.`;
}
