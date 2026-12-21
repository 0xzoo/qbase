/**
 * FarCaster API Routes
 * 
 * Handles:
 * - POST /api/farcaster/cast - Publish a cast (bot via Neynar/Hypersnap, user via Neynar)
 * - GET  /api/farcaster/signer/status - Poll signer approval status
 * - GET  /api/farcaster/signer/list - List user's signers
 * - GET /api/user/:fid/avatar - Get user avatar from KV cache
 * - GET /api/channels/search - Search FarCaster channels
 * - GET /api/farcaster/conversation/:castHash - Fetch cast conversation/replies
 * - GET /api/farcaster/share-lookup - Resolve a shared cast hash to a qbase question/answer
 * - POST /api/farcaster/sync-stats - Update cached FarCaster engagement stats
 */

import { isAccountId, farcasterFidOf } from '../services/accounts/AccountService';
import { RateLimitService } from '../services/RateLimitService';
import { getCachedNeynarUser } from '../services/NeynarUserService';
import { initFarcasterData, initLoginProvider } from '../services/farcaster';
import { isSnapEligible } from '../services/farcasterShared';
// NeynarSignerService is now used via CastRouter — no direct import needed here

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

/**
 * Every signed-in route in this file is a Farcaster operation (signers,
 * casting, fid-keyed Farcaster facts), so it needs the linked fid, not the
 * person key (docs/specs/account-root.md §6.1): 401 when not signed in, 409
 * `farcaster_required` for an account with no Farcaster fid.
 */
function farcasterAuthError(auth: { authenticated: boolean }, unauthMessage: string): Response {
  return auth.authenticated
    ? Response.json({ error: 'farcaster_required' }, { status: 409 })
    : Response.json({ error: unauthMessage }, { status: 401 });
}

/**
 * Handle farcaster-related API routes
 */
/** @polls casts one signed-in person may ask for per day (a wave launch is one). */
const POLLS_BOT_DAILY_LIMIT = 20;

export async function handleFarcasterRoutes(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  // POST /api/farcaster/cast - Publish a cast
  // Body: { useAnonBot?, usePollsBot?, text, embeds?, parent?, parentAuthorFid?, entityType?, entityId?, pollId? }
  // @polls announces a question or its wave; @4n0n announces an anon question
  // for its author only; otherwise the cast is the signed-in user's own.
  // Nothing calls this on its own: every cast is someone's explicit share.
  if (pathname === "/api/farcaster/cast" && request.method === "POST") {
    try {
      const body = await request.json() as {
        useAnonBot?: boolean;       // Flag to use anon bot
        usePollsBot?: boolean;      // Flag to use polls bot (@polls, FID 3321680)
        text: string;
        embeds?: { url: string }[];
        parent?: string;            // Parent cast hash (for replies)
        parentAuthorFid?: number;   // Parent cast author FID (for replies)
        entityType?: 'query' | 'answer';  // Optional: type of entity being casted
        entityId?: string;          // Optional: ID of entity being casted
        includeSnap?: boolean;      // Optional: mark question as snap mc question (select-one only)
        pollId?: string;            // Optional: the wave this cast launches (records polls.cast_hash)
      };
      const { useAnonBot, usePollsBot, text, embeds, parent, parentAuthorFid, entityType, entityId, pollId } = body;

      if (!text) {
        return Response.json(
          { error: 'text is required' },
          { status: 400 }
        );
      }

      // Resolve the casting FID — bot or authenticated user. Every path needs a
      // signed-in requester: a bot cast is qbase speaking, so it must be
      // attributable to (and rate-limited per) the person who asked for it.
      // Any account may ask @polls to announce a wave; @4n0n (whose gates are
      // a Neynar score) and a user's own cast need the linked Farcaster fid.
      const { requireFlexibleAuth } = await import('../middleware/auth');
      const auth = await requireFlexibleAuth(request, env);
      if (!auth.authenticated || auth.userKey === undefined) {
        return Response.json({ error: 'Authentication required to cast' }, { status: 401 });
      }
      if (!usePollsBot && !auth.fid) {
        return farcasterAuthError(auth, 'Authentication required to cast');
      }
      const requesterFid = auth.fid as number;
      let casterFid: number;
      if (usePollsBot) {
        // @polls only announces a qbase question or one of its waves.
        if (entityType !== 'query' || typeof entityId !== 'string' || !entityId) {
          return Response.json({ error: '@polls casts must name the question they announce' }, { status: 400 });
        }
        const question = await env.DB.prepare('SELECT id FROM queries WHERE id = ? LIMIT 1').bind(entityId).first();
        if (!question) return Response.json({ error: 'Question not found' }, { status: 404 });
        if (typeof pollId === 'string' && pollId) {
          const poll = await env.DB.prepare('SELECT question_id FROM polls WHERE id = ? LIMIT 1').bind(pollId).first() as { question_id: string } | null;
          if (!poll || poll.question_id !== entityId) {
            return Response.json({ error: 'Poll does not belong to this question' }, { status: 400 });
          }
        }
        const pollsAllowed = await RateLimitService.fromEnv(env).checkLimit(
          String(auth.userKey), POLLS_BOT_DAILY_LIMIT, 86400, 'polls-bot-casts',
        );
        if (!pollsAllowed) {
          return Response.json(
            { error: `Daily @polls cast limit reached (${POLLS_BOT_DAILY_LIMIT}/day). Try again tomorrow.` },
            { status: 429 },
          );
        }
        casterFid = Number(env.POLLS_FID) || 3321680;
      } else if (useAnonBot) {
        // @4n0n only announces an anon question, at its author's request:
        // it is the anon author's voice, not a general-purpose bot.
        if (entityType !== 'query' || typeof entityId !== 'string' || !entityId) {
          return Response.json({ error: '@4n0n casts must name the anon question they announce' }, { status: 400 });
        }
        const anonFid = Number(env.ANON_FID) || 514282;
        const question = await env.DB.prepare('SELECT id, coiner_fid FROM queries WHERE id = ? LIMIT 1')
          .bind(entityId).first() as { id: string; coiner_fid: number | null } | null;
        if (!question) return Response.json({ error: 'Question not found' }, { status: 404 });
        const { isAuthor } = await import('../services/AnonAttributionService');
        const ownsAnonQuestion = Number(question.coiner_fid) === anonFid
          && await isAuthor(env, entityId, Number(auth.userKey), entityId, 'question').catch(() => false);
        if (!ownsAnonQuestion) {
          return Response.json({ error: 'Only the author of an anon question can share it via @4n0n' }, { status: 403 });
        }
        casterFid = anonFid;
      } else {
        casterFid = requesterFid;
      }

      // ── Anon cast gates: Neynar score + daily rate limit ──
      if (useAnonBot && !usePollsBot) {
        const ANON_SCORE_THRESHOLD = 0.6;
        const ANON_DAILY_LIMIT = 3;

        // 1. Neynar score check (cached in KV for 24h)
        const neynarUser = await getCachedNeynarUser(env, requesterFid);
        const score = neynarUser?.score ?? 0;
        if (score < ANON_SCORE_THRESHOLD) {
          return Response.json(
            { error: 'Account score too low for anonymous posting. Try posting with your identity.' },
            { status: 403 }
          );
        }

        // 2. Daily anon question rate limit (per FID)
        const rateLimitService = RateLimitService.fromEnv(env);
        const anonAllowed = await rateLimitService.checkLimit(
          String(requesterFid), ANON_DAILY_LIMIT, 86400, 'anon-questions'
        );
        if (!anonAllowed) {
          return Response.json(
            { error: `Daily anonymous question limit reached (${ANON_DAILY_LIMIT}/day). Try again tomorrow.` },
            { status: 403 }
          );
        }
      }

      // Cast via the pluggable provider router (Snapchain → Neynar → Hypersnap)
      const { initCastRouter } = await import('../services/casting');
      const router = initCastRouter(env);
      const result = await router.publish({
        fid: casterFid,
        text,
        embeds: embeds ?? [],
        parentHash: parent,
        parentAuthorFid,
      }, env);

      // Store cast hash if entity info provided
      if (entityType && entityId && result.hash) {
        try {
          const { FarcasterDBService } = await import('../services/FarcasterDBService');
          await FarcasterDBService.upsertCast(env.DB, {
            entity_type: entityType,
            entity_id: entityId,
            cast_hash: result.hash,
            cast_url: `https://farcaster.xyz/${result.author_fid}/${result.hash}`,
            caster_fid: result.author_fid,
          });

          // The cast that launched a wave is the wave's provenance.
          if (entityType === 'query' && typeof pollId === 'string' && pollId) {
            const { setPollCastHash } = await import('../services/PollService');
            await setPollCastHash(env.DB, pollId, result.hash);
          }

          // Auto-set has_snap for snap-eligible question types.
          // This skips fc:miniapp meta tag injection (snap takes precedence).
          if (entityType === 'query') {
            const snapEligible = await isSnapEligible(env.DB, entityId as string);
            if (snapEligible) {
              await env.DB.prepare(
                'UPDATE question_meta SET has_snap = 1 WHERE question_id = ?'
              ).bind(entityId).run();
              console.log(`[Farcaster Cast] Auto-set has_snap for question ${entityId}`);
            }
          }
        } catch (dbError) {
          console.error('Failed to store cast hash in database:', dbError);
        }
      }

      return Response.json({
        cast: {
          hash: result.hash,
          author: { fid: result.author_fid },
          text: result.text,
        },
      });
    } catch (e: any) {
      console.error("Error publishing cast:", e);
      return Response.json(
        { error: 'Failed to publish cast', detail: e.message, status: e.status, body: e.body },
        { status: 500 }
      );
    }
  }

  // POST /api/farcaster/signer/create - Create a new Neynar signer for the authenticated user
  // Returns signer_uuid and approval_url for the user to approve via Farcaster client
  if (pathname === "/api/farcaster/signer/create" && request.method === "POST") {
    const { requireFlexibleAuth } = await import('../middleware/auth');
    const auth = await requireFlexibleAuth(request, env);
    if (!auth.authenticated || !auth.fid) {
      return farcasterAuthError(auth, 'Authentication required');
    }

    try {
      const { createNeynarSignerService } = await import('../services/NeynarSignerService');
      const { SignerService } = await import('../services/SignerService');
      const neynarService = createNeynarSignerService(env);

      // Create signer via Neynar
      const { signer_uuid, public_key, signer_approval_url } = await neynarService.createSigner();

      // Save to D1 with provider='neynar'
      await SignerService.saveSigner(env, auth.fid, signer_uuid, public_key, 'pending_approval', 'neynar');

      console.log(`[Signer] Created Neynar signer for FID ${auth.fid}: ${signer_uuid}`);

      return Response.json({
        signer_uuid,
        public_key,
        status: 'pending_approval',
        approval_url: signer_approval_url,
      });
    } catch (error: any) {
      console.error('[Signer] Error creating signer:', error);
      return Response.json(
        { error: 'Failed to create signer', detail: error.message },
        { status: 500 }
      );
    }
  }

  // GET /api/farcaster/signer/status - Poll signer approval status
  // Query: signer_uuid
  // Updates D1 when signer moves to 'approved' state.
  if (pathname === "/api/farcaster/signer/status" && request.method === "GET") {
    const signerUuid = url.searchParams.get('signer_uuid');
    if (!signerUuid) {
      return Response.json({ error: 'signer_uuid query param required' }, { status: 400 });
    }

    try {
      const { createNeynarSignerService } = await import('../services/NeynarSignerService');
      const neynarService = createNeynarSignerService(env);
      const result = await neynarService.lookupSigner(signerUuid);

      // Update D1 status if it changed
      if (result.status === 'approved') {
        await env.DB.prepare(
          "UPDATE user_signers SET status = 'approved', fid = COALESCE(?, fid), updated_at = CURRENT_TIMESTAMP WHERE signer_uuid = ?"
        ).bind(result.fid ?? null, signerUuid).run();
      } else if (result.status === 'revoked') {
        await env.DB.prepare(
          "UPDATE user_signers SET status = 'revoked', updated_at = CURRENT_TIMESTAMP WHERE signer_uuid = ?"
        ).bind(signerUuid).run();
      }

      return Response.json(result);
    } catch (error: any) {
      console.error('[Signer] Error looking up signer:', error);
      return Response.json(
        { error: 'Failed to look up signer', detail: error.message },
        { status: 500 }
      );
    }
  }

  // GET /api/farcaster/signer/auth-url - Fetch Neynar authorization URL for redirect flow
  if (pathname === "/api/farcaster/signer/auth-url" && request.method === "GET") {
    const login = initLoginProvider(env);
    if (!login.clientConfig().client_id) {
      return Response.json({ error: 'NEYNAR_CLIENT_ID not configured' }, { status: 500 });
    }
    try {
      const redirectUri = `https://${env.HOSTNAME || 'qbase.tech'}/connect`;
      const authorization_url = await login.getAuthorizationUrl(redirectUri);
      return Response.json({ authorization_url });
    } catch (error: any) {
      console.error('[Signer] Failed to fetch auth URL:', error?.message ?? error);
      return Response.json({ error: 'Failed to fetch authorization URL' }, { status: 502 });
    }
  }

  // GET /api/farcaster/signer/siwn-config - Return the login provider's client id
  if (pathname === "/api/farcaster/signer/siwn-config" && request.method === "GET") {
    return Response.json(initLoginProvider(env).clientConfig());
  }

  // POST /api/farcaster/signer/save - Save a signer_uuid from SIWN callback
  // Body: { signer_uuid, fid }
  if (pathname === "/api/farcaster/signer/save" && request.method === "POST") {
    const { requireFlexibleAuth } = await import('../middleware/auth');
    const auth = await requireFlexibleAuth(request, env);
    if (!auth.authenticated || !auth.fid) {
      return farcasterAuthError(auth, 'Authentication required');
    }

    try {
      const body = await request.json() as { signer_uuid?: string; fid?: number };
      if (!body.signer_uuid) {
        return Response.json({ error: 'signer_uuid required' }, { status: 400 });
      }

      // A Hypersnap signer row ('hs:<key>') is written only by the gasless
      // KEY_ADD flow; saving it here would relabel it as a Neynar signer.
      if (body.signer_uuid.startsWith('hs:')) {
        return Response.json({ error: 'not_a_neynar_signer' }, { status: 400 });
      }

      const { SignerService } = await import('../services/SignerService');
      // SECURITY: the signer row is bound to the AUTHENTICATED fid. body.fid may only
      // be used as a cross-check — it was previously written straight into
      // user_signers.fid, so any signed-in caller could re-point a signer row
      // (including one belonging to someone else) at an arbitrary FID.
      if (body.fid && Number(body.fid) !== Number(auth.fid)) {
        console.warn(`[Signer/Save] FID mismatch — body=${body.fid} auth=${auth.fid} signer=${body.signer_uuid}`);
        return Response.json({ error: 'fid_mismatch' }, { status: 403 });
      }

      await SignerService.saveSigner(env, auth.fid, body.signer_uuid, '', 'approved', 'neynar');

      // A signer created while still pending can already sit under a different fid;
      // rebind it to the authenticated fid — never to a caller-supplied one.
      await env.DB.prepare(
        "UPDATE user_signers SET fid = ? WHERE signer_uuid = ? AND fid != ?"
      ).bind(auth.fid, body.signer_uuid, auth.fid).run();

      console.log(`[Signer] Saved SIWN signer for FID ${auth.fid}: ${body.signer_uuid}`);
      return Response.json({ success: true });
    } catch (error: any) {
      console.error('[Signer] Error saving signer:', error);
      return Response.json({ error: 'Failed to save signer', detail: error.message }, { status: 500 });
    }
  }

  // POST /api/farcaster/signer/connect — SIWN signer connection + auth (no prior auth required).
  // For users arriving at /connect without an existing qbase session.
  //
  // SECURITY: this endpoint mints a session token, so the FID must NOT be taken from the
  // request body. A caller could otherwise POST any {signer_uuid, fid} pair and obtain a
  // session as an arbitrary FID (account takeover). We verify the signer against Neynar and
  // derive the FID from the approved signer's on-chain owner; body.fid is accepted only as a
  // cross-check and must match. (A freshly-approved signer can briefly lag in Neynar's API —
  // the reason this lookup was previously skipped — so we retry a few times before failing.)
  if (pathname === "/api/farcaster/signer/connect" && request.method === "POST") {
    try {
      const body = await request.json() as { signer_uuid?: string; fid?: number };
      if (!body.signer_uuid) {
        return Response.json({ error: 'signer_uuid required' }, { status: 400 });
      }

      const { createNeynarSignerService } = await import('../services/NeynarSignerService');
      const neynarService = createNeynarSignerService(env);

      let verifiedFid: number | undefined;
      const MAX_ATTEMPTS = 4;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const result = await neynarService.lookupSigner(body.signer_uuid);
        if (result.status === 'approved' && result.fid) {
          verifiedFid = result.fid;
          break;
        }
        if (result.status === 'revoked') {
          return Response.json({ error: 'Signer revoked' }, { status: 403 });
        }
        // 'generated' | 'pending_approval' — wait for Neynar to settle, then retry.
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      }

      if (!verifiedFid) {
        // Signer exists but isn't approved yet (or is unknown). Tell the client to retry
        // rather than minting an unverified session.
        return Response.json(
          { error: 'Signer not yet approved', retryable: true },
          { status: 425 }
        );
      }

      // Reject a client-supplied FID that disagrees with the verified signer owner.
      if (body.fid && body.fid !== verifiedFid) {
        console.warn(`[Signer/Connect] FID mismatch — body=${body.fid} verified=${verifiedFid} signer=${body.signer_uuid}`);
        return Response.json({ error: 'FID does not match signer owner' }, { status: 403 });
      }

      const fid = verifiedFid;

      // Save the signer (now verified against Neynar).
      const { SignerService } = await import('../services/SignerService');
      await SignerService.saveSigner(env, fid, body.signer_uuid, '', 'approved', 'neynar');

      // Ensure user exists in DB with profile data from Neynar (pfp, username, display_name).
      // Without this, a user who signs in via /connect for the first time (without having
      // hit ensureUserExists via queries/follows) will have no user record and GET /api/users/me
      // returns 404, causing the client to fall back to a generic pfp and FID-based username.
      const { ensureUserExists } = await import('../middleware/userAutoCreate');
      await ensureUserExists(env, fid);

      // Issue a session token (same format as passkey/web sessions)
      const token = crypto.randomUUID();
      const sessionData = {
        fid,
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
      };
      await env.KV_USER_PROFILES.put(`session:${token}`, JSON.stringify(sessionData), {
        expirationTtl: 7 * 24 * 60 * 60,
      });

      console.log(`[Signer/Connect] Created session for verified FID ${fid}, signer ${body.signer_uuid}`);
      return Response.json({ success: true, token, fid });
    } catch (error: any) {
      console.error('[Signer/Connect] Error:', error);
      return Response.json({ error: 'Failed to connect signer', detail: error.message }, { status: 500 });
    }
  }

  // GET /api/farcaster/signer/list - List user's signers
  if (pathname === "/api/farcaster/signer/list" && request.method === "GET") {
    const { requireFlexibleAuth } = await import('../middleware/auth');
    const auth = await requireFlexibleAuth(request, env);
    if (!auth.authenticated || !auth.fid) {
      return farcasterAuthError(auth, 'Authentication required');
    }

    const signers = await env.DB.prepare(
      "SELECT signer_uuid, public_key, status, created_at, updated_at FROM user_signers WHERE fid = ? ORDER BY created_at DESC"
    ).bind(auth.fid).all();

    return Response.json({ signers: signers.results ?? [] });
  }

  // GET /api/user/:fid/avatar - Get user avatar from KV cache
  const avatarMatch = pathname.match(/^\/api\/user\/(\d+)\/avatar$/);
  if (avatarMatch && request.method === "GET") {
    const idParam = Number(avatarMatch[1]);

    if (!Number.isSafeInteger(idParam)) {
      return Response.json({ error: 'Invalid FID' }, { status: 400 });
    }

    try {
      // After the account cutover, answer rows hand the client a person key
      // (an account id) where a fid used to be: resolve it to the linked fid,
      // or to the profile's own picture when the account has no Farcaster.
      let fid = idParam;
      if (isAccountId(idParam)) {
        const linked = await farcasterFidOf(env, idParam);
        if (linked === undefined) {
          const row = await env.DB.prepare('SELECT pfp_url FROM Users WHERE fid = ?').bind(idParam).first() as { pfp_url: string | null } | null;
          return Response.json({ avatarUrl: row?.pfp_url ?? null });
        }
        fid = linked;
      }
      const cacheKey = `user_pfp:${fid}`;
      let avatarUrl = await env.KV_USER_PROFILES.get(cacheKey);

      // If not in cache, resolve through the data provider stack and cache it
      if (!avatarUrl) {
        avatarUrl = await initFarcasterData(env).getAvatarUrl(fid);

        // Cache for 24 hours
        if (avatarUrl) {
          await env.KV_USER_PROFILES.put(cacheKey, avatarUrl, {
            expirationTtl: 86400
          });
        }
      }

      return Response.json({ avatarUrl });
    } catch (error) {
      console.error(`Error fetching avatar for id ${idParam}:`, error);
      return Response.json({ avatarUrl: null }, { status: 200 }); // Return null on error, don't fail
    }
  }

  // GET /api/channels/search - Search FarCaster channels
  // Query params: q (search query), limit (default 10, max 20)
  if (pathname === "/api/channels/search" && request.method === "GET") {
    const rateLimitService = RateLimitService.fromEnv(env);
    const allowed = await rateLimitService.checkLimit(ip, 30, 60, 'channels:search'); // 30 req/min
    if (!allowed) {
      return new Response("Too Many Requests", { status: 429 });
    }

    try {
      const query = url.searchParams.get('q');
      if (!query || query.length < 1) {
        return Response.json({ channels: [] });
      }

      const limit = Math.min(parseInt(url.searchParams.get('limit') || '10'), 20);

      const channels = await initFarcasterData(env).searchChannels(query, limit);
      return Response.json({ channels });
    } catch (error) {
      console.error("Error searching channels:", error);
      return Response.json({ channels: [] });
    }
  }

  // GET /api/farcaster/conversation/:castHash - Fetch cast conversation/replies
  const conversationMatch = pathname.match(/^\/api\/farcaster\/conversation\/([a-zA-Z0-9]+)$/);
  if (conversationMatch && request.method === "GET") {
    const rateLimitService = RateLimitService.fromEnv(env);
    const allowed = await rateLimitService.checkLimit(ip, 60, 60, 'farcaster:conversation'); // 60 req/min
    if (!allowed) {
      return new Response("Too Many Requests", { status: 429 });
    }

    try {
      const castHash = conversationMatch[1];
      const limit = parseInt(url.searchParams.get('limit') || '25');

      // Fetch cast + replies + reactions counts via Hypersnap (public reads, no API key needed).
      // Reactions need a separate endpoint — Hypersnap's cast/conversation returns 0 for likes_count.
      const { createHypersnapService } = await import('../services/HypersnapService');
      const hypersnap = createHypersnapService(env);
      const [cast, replies, reactionCounts] = await Promise.all([
        hypersnap.getCastByHash(castHash),
        hypersnap.getCastRepliesByParent(castHash, Math.min(limit, 50)),
        hypersnap.getCastReactionCounts(castHash).catch(() => ({ likes_count: 0, recasts_count: 0 })),
      ]);

      // If cast is null, it was deleted on Farcaster
      if (cast === null) {
        // Clear the cast_hash from the queries table
        try {
          await env.DB.prepare(
            "UPDATE Queries SET cast_hash = NULL WHERE cast_hash = ?"
          ).bind(castHash).run();
          console.log(`[Farcaster] Cleared deleted cast_hash ${castHash} from queries table`);
        } catch (dbError) {
          console.error('Error clearing deleted cast_hash from DB:', dbError);
        }

        return Response.json({
          cast: null,
          replies: [],
          deleted: true,
          message: "This cast has been deleted on Farcaster",
        });
      }

      // Flat shape — useFarcasterReplies reads data.cast and data.replies directly.
      return Response.json({
        cast: {
          hash: cast.hash,
          text: cast.text,
          author: {
            fid: cast.author.fid,
            username: cast.author.username || '',
            display_name: cast.author.username || '4n0n',
            pfp_url: undefined,
          },
          timestamp: cast.timestamp,
          reactions: reactionCounts,
          replies: { count: replies.length },
        },
        replies: replies.map(r => ({
          hash: r.hash,
          text: r.text,
          author: {
            fid: r.author.fid,
            username: r.author.username || '',
            display_name: r.author.username || '',
            pfp_url: undefined,
          },
          timestamp: r.timestamp,
          reactions: { likes_count: 0, recasts_count: 0 },
          replies: { count: 0 },
        })),
      });
    } catch (error) {
      console.error("Error fetching cast conversation:", error);
      return Response.json(
        { error: 'Failed to fetch conversation' },
        { status: 500 }
      );
    }
  }

  // POST /api/farcaster/sync-stats - Update cached FarCaster engagement stats for a cast
  // Body: { castHash, likes_count, recasts_count, replies_count, pub_answers? }
  if (pathname === "/api/farcaster/sync-stats" && request.method === "POST") {
    const rateLimitService = RateLimitService.fromEnv(env);
    const allowed = await rateLimitService.checkLimit(ip, 30, 60, 'farcaster:sync-stats'); // 30 req/min
    if (!allowed) {
      return new Response("Too Many Requests", { status: 429 });
    }

    try {
      const body = await request.json() as {
        castHash: string;
        likes_count: number;
        recasts_count: number;
        replies_count: number;
        pub_answers?: number;
      };
      const { castHash, likes_count, recasts_count, replies_count, pub_answers } = body;

      if (!castHash) {
        return Response.json(
          { error: 'castHash is required' },
          { status: 400 }
        );
      }

      // Validate counts are non-negative numbers
      if (typeof likes_count !== 'number' || typeof recasts_count !== 'number' || typeof replies_count !== 'number') {
        return Response.json(
          { error: 'likes_count, recasts_count, and replies_count must be numbers' },
          { status: 400 }
        );
      }

      const { FarcasterDBService } = await import('../services/FarcasterDBService');
      const updated = await FarcasterDBService.updateCachedStats(env.DB, castHash, {
        likes_count: Math.max(0, likes_count),
        recasts_count: Math.max(0, recasts_count),
        replies_count: Math.max(0, replies_count),
      });

      // Also update pub_answers on the queries table if provided
      let pubAnswersUpdated = false;
      if (typeof pub_answers === 'number' && pub_answers >= 0) {
        // Look up the query ID from the cast hash
        const cast = await FarcasterDBService.getCastByHash(env.DB, castHash);
        if (cast && cast.entity_type === 'query') {
          await env.DB.prepare(
            'UPDATE queries SET pub_answers = ? WHERE id = ?'
          ).bind(Math.max(0, pub_answers), cast.entity_id).run();
          pubAnswersUpdated = true;
          console.log(`[Farcaster Stats] Updated pub_answers to ${pub_answers} for query ${cast.entity_id}`);
        }
      }

      if (!updated) {
        // Cast not found in our database, that's OK - just log it
        console.log(`[Farcaster Stats] No cast found for hash ${castHash}, skipping stats update`);
      }

      return Response.json({
        success: true,
        updated,
        pubAnswersUpdated,
        castHash,
        stats: { likes_count, recasts_count, replies_count, pub_answers }
      });
    } catch (error) {
      console.error("Error updating FarCaster stats:", error);
      return Response.json(
        { error: 'Failed to update FarCaster stats' },
        { status: 500 }
      );
    }
  }

  // POST /api/farcaster/reanchor - Re-anchor a deleted question cast
  // Auth required. Body: { questionId }
  // 4n0n publishes a new cast with the same embed URL, updates question_meta.
  if (pathname === "/api/farcaster/reanchor" && request.method === "POST") {
    const { requireFlexibleAuth } = await import('../middleware/auth');
    const auth = await requireFlexibleAuth(request, env);
    if (!auth.authenticated || !auth.fid) {
      return farcasterAuthError(auth, 'Authentication required');
    }

    try {
      const body = await request.json() as { questionId: string };
      const { questionId } = body;

      if (!questionId) {
        return Response.json({ error: 'questionId is required' }, { status: 400 });
      }

      // Look up question_meta
      const meta = await env.DB.prepare(
        'SELECT question_id, cast_hash, cast_status, author_fid FROM question_meta WHERE question_id = ?'
      ).bind(questionId).first() as { question_id: string; cast_hash: string; cast_status: string; author_fid: number } | null;

      if (!meta) {
        return Response.json({ error: 'Question not found in question_meta' }, { status: 404 });
      }

      if (meta.cast_status !== 'deleted') {
        return Response.json({ error: `Cannot re-anchor: cast_status is '${meta.cast_status}', expected 'deleted'` }, { status: 400 });
      }

      if (meta.author_fid !== auth.fid) {
        return Response.json({ error: 'Only the question author can re-anchor' }, { status: 403 });
      }

      // 4n0n publishes a new cast with the embed URL
      const anonKey: string | undefined = env.ANON_SIGNER_KEY;
      if (!anonKey) {
        return Response.json({ error: 'Anon bot signer not configured' }, { status: 500 });
      }

      const embedUrl = `https://qbase.tech/q/${questionId}`;
      const { createHypersnapService } = await import('../services/HypersnapService');
      const hypersnap = createHypersnapService(env);

      const result = await hypersnap.publishCast({
        signerKey: anonKey,
        fid: Number(env.ANON_FID) || 514282,
        text: '', // Embed-only cast; the embed carries the question URL
        embeds: [{ url: embedUrl }],
      });

      const now = Date.now();
      const oldCastHash = meta.cast_hash;

      // Update question_meta + record history
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE question_meta SET cast_hash = ?, cast_status = 'active', updated_at = ? WHERE question_id = ?`
        ).bind(result.hash, now, questionId),
        env.DB.prepare(
          `INSERT INTO question_cast_history (question_id, cast_hash, action, created_at)
           VALUES (?, ?, 'reanchored', ?)`
        ).bind(questionId, result.hash, now),
        env.DB.prepare(
          `INSERT INTO question_cast_history (question_id, cast_hash, action, created_at)
           VALUES (?, ?, 'deleted', ?)`
        ).bind(questionId, oldCastHash, now),
      ]);

      console.log(`[Reanchor] Re-anchored question ${questionId}: ${oldCastHash} → ${result.hash}`);

      return Response.json({
        success: true,
        questionId,
        oldCastHash,
        newCastHash: result.hash,
      });
    } catch (error) {
      console.error('[Reanchor] Error:', error);
      return Response.json({ error: 'Failed to re-anchor' }, { status: 500 });
    }
  }

  // GET /api/farcaster/share-lookup?castHash=0x...
  // Resolves a shared cast hash to a qbase question or answer.
  // Order: question_meta (current anchor) → question_cast_history (prior anchor) → answer_meta.
  if (pathname === "/api/farcaster/share-lookup" && request.method === "GET") {
    const rawHash = url.searchParams.get('castHash') || '';
    const castHash = rawHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{8,}$/.test(castHash)) {
      return Response.json({ error: 'invalid castHash' }, { status: 400 });
    }

    const rateLimitService = RateLimitService.fromEnv(env);
    const allowed = await rateLimitService.checkLimit(ip, 60, 60, 'farcaster:share-lookup');
    if (!allowed) {
      return new Response("Too Many Requests", { status: 429 });
    }

    try {
      const qRow = await env.DB.prepare(
        'SELECT question_id FROM question_meta WHERE cast_hash = ? LIMIT 1'
      ).bind(castHash).first() as { question_id: string } | null;
      if (qRow?.question_id) {
        return Response.json({ match: 'question', questionId: qRow.question_id });
      }

      const qHistRow = await env.DB.prepare(
        'SELECT question_id FROM question_cast_history WHERE cast_hash = ? ORDER BY transitioned_at DESC LIMIT 1'
      ).bind(castHash).first() as { question_id: string } | null;
      if (qHistRow?.question_id) {
        return Response.json({ match: 'question', questionId: qHistRow.question_id, anchor: 'historical' });
      }

      const aRow = await env.DB.prepare(
        'SELECT id, question_id FROM answer_meta WHERE reply_cast_hash = ? LIMIT 1'
      ).bind(castHash).first() as { id: string; question_id: string } | null;
      if (aRow?.id) {
        return Response.json({ match: 'answer', answerId: aRow.id, questionId: aRow.question_id });
      }

      return Response.json({ match: 'none' });
    } catch (error) {
      console.error('[ShareLookup] Error:', error);
      return Response.json({ error: 'lookup failed' }, { status: 500 });
    }
  }

  return null;
}
