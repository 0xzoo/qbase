/**
 * User Auto-Creation Middleware
 * 
 * Automatically creates user records when authenticated users don't exist in DB.
 * This is especially useful for web users who authenticate via SIWF but don't
 * have a way to explicitly call the user creation endpoint.
 */

import { UserService } from '../services/UserService';
import { initFarcasterData } from '../services/farcaster';
import { userKeyForFid } from '../services/accounts/AccountService';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

/**
 * Ensure a Farcaster user's profile row exists, creating if necessary.
 * Refreshes the name and picture from the node on each call.
 *
 * The profile row is keyed by the person key (the fid before the account
 * cutover, the account id after; docs/specs/account-root.md); the Farcaster
 * profile is fetched by fid.
 *
 * @param env - Cloudflare environment
 * @param fid - Farcaster ID from authentication
 * @param username - Optional username (resolved via the Farcaster data providers if not provided)
 * @returns `id` = the person key (what person-key columns carry), `fid` = the Farcaster fid
 */
export async function ensureUserExists(
  env: Env, 
  fid: number, 
  username?: string
): Promise<{ id: number; fid: number; fname: string } | null> {
  try {
    const key = await userKeyForFid(env, fid);
    // Check if user exists
    let user = await UserService.getByFid(env, key);
    const isNewUser = !user;
    
    if (isNewUser) {
      console.log(`[AUTO-CREATE] User with FID ${fid} not found, fetching profile...`);
    }

    // Fetch the profile from the node. Pro subscription status is not
    // protocol data and has no source any more: `Users.pro_status` keeps
    // whatever it last held and is never set for a new account.
    let fname = username;
    let displayName: string | undefined;
    let pfpUrl: string | undefined;

    try {
      const fcUser = await initFarcasterData(env).getUser(fid);
      if (fcUser) {
        fname = fname || fcUser.username;
        displayName = fcUser.display_name;
        pfpUrl = fcUser.pfp_url;
        console.log(`[AUTO-CREATE] Fetched profile for ${fname} (via ${fcUser.provider})`);
      }
    } catch (error) {
      console.error('[AUTO-CREATE] Failed to fetch profile:', error);
    }

    // Fallback to FID-based username if still not available
    if (!fname) {
      fname = `fid-${fid}`;
      console.warn(`[AUTO-CREATE] Using fallback username: ${fname}`);
    }
    
    // Create or update the profile row
    user = await UserService.upsert(env, {
      fid: key,
      fname,
      displayName,
      pfpUrl,
    });
    
    if (isNewUser) {
      console.log(`[AUTO-CREATE] ✅ Created user ${fname} (FID: ${fid}, ID: ${user.id})`);
    }
    
    return {
      id: key,
      fid,
      fname: user.fname,
    };
  } catch (error) {
    console.error('[AUTO-CREATE] Error ensuring user exists:', error);
    return null;
  }
}

