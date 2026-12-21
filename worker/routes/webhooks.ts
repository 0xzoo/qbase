/**
 * Webhooks Routes
 *
 * Handles:
 * - POST /webhooks/miniapp   — mini-app lifecycle events. The manifest's
 *     `webhookUrl` points directly at this URL, so events arrive as JFS-signed
 *     messages (`{header, payload, signature}`) from the client itself.
 *     (`/webhooks/neynar` is the same handler under the path older manifests
 *     named; clients that cached one keep posting there.) Verification =
 *     Ed25519 over the
 *     base64url-encoded `${header}.${payload}` against the user's app signer
 *     key, then a Farcaster Hub lookup to confirm the key is registered to the
 *     claimed FID. Hub response is cached in KV (1h positive / 5min negative)
 *     to keep webhook latency low and avoid hammering HUB_ENDPOINT.
 * - POST /webhooks/hypersnap — Hypersnap Farcaster events (cast.created, …).
 *     Body is raw JSON; HMAC-SHA512 over the raw bytes is passed in
 *     `X-Hypersnap-Signature` as lowercase hex. See
 *     docs/hypersnap/data-layer.md § Indexer & Reconciliation Pipeline.
 */

import { ed25519 } from '@noble/curves/ed25519';
import { parseFid } from '../services/farcaster/fid';
import { hypersnapFetch } from '../services/hypersnapFailover';

type Env = any;

const EMBED_HOST_DEFAULT = 'qbase.tech';
const EMBED_PATH_PREFIX = '/q/';
const DEDUPE_TTL_SECONDS = 60 * 60 * 24; // 24h — webhook replays past this are harmless re-ingest
/**
 * The path the mini-app manifest named before 2026-12: the events were always
 * sent by the client, never relayed, but the path carried a vendor's name.
 * Kept as an alias because clients cache the manifest.
 */
const LEGACY_MINIAPP_PATH = '/webhooks/neynar';

export async function handleWebhookRoutes(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if ((pathname === '/webhooks/miniapp' || pathname === LEGACY_MINIAPP_PATH) && request.method === 'POST') {
    return handleMiniappLifecycle(request, env);
  }

  if (pathname === '/webhooks/hypersnap' && request.method === 'POST') {
    return handleHypersnap(request, env);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Mini-app lifecycle
// ---------------------------------------------------------------------------

async function handleMiniappLifecycle(request: Request, env: Env): Promise<Response> {
  let body: { header?: string; payload?: string; signature?: string };
  try {
    body = await request.json();
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }
  if (!body.header || !body.payload || !body.signature) {
    return new Response('Missing JFS fields', { status: 400 });
  }

  // Decode header + payload from base64url. Header carries fid + signing key;
  // payload carries the actual event.
  let headerObj: { fid: number | string; type: string; key: string };
  let payloadObj: { event: string; notificationDetails?: { url: string; token: string } };
  try {
    headerObj = JSON.parse(b64urlToString(body.header));
    payloadObj = JSON.parse(b64urlToString(body.payload));
  } catch {
    return new Response('Invalid JFS encoding', { status: 400 });
  }

  // A native Hypersnap account's fid may arrive as a decimal string.
  const fid = parseFid(headerObj.fid);
  if (headerObj.type !== 'app_key' || fid === null || typeof headerObj.key !== 'string') {
    return new Response('Unsupported JFS header', { status: 400 });
  }

  // Ed25519 verify signature over `${header}.${payload}` (the raw base64url
  // pieces, joined by a dot — matches the JFS spec).
  const message = new TextEncoder().encode(`${body.header}.${body.payload}`);
  let publicKey: Uint8Array;
  let signature: Uint8Array;
  try {
    publicKey = hexToBytes(stripHexPrefix(headerObj.key));
    signature = b64urlToBytes(body.signature);
  } catch {
    return new Response('Invalid key/signature encoding', { status: 400 });
  }

  let sigValid = false;
  try {
    sigValid = ed25519.verify(signature, message, publicKey);
  } catch (err) {
    console.warn('[Webhook/Miniapp] ed25519.verify threw:', err);
  }
  if (!sigValid) {
    console.warn(`[Webhook/Miniapp] Signature invalid for fid=${fid}`);
    return new Response('Bad signature', { status: 401 });
  }

  // Confirm the signing key is currently registered to the claimed FID
  // via the Farcaster key registry (Hub).
  const authorized = await isFidSigner(env, fid, headerObj.key);
  if (!authorized) {
    console.warn(`[Webhook/Miniapp] Key ${headerObj.key.substring(0, 14)}… not registered to FID ${fid}`);
    return new Response('Key not authorized', { status: 401 });
  }

  // Map JFS event names → KV keys used by the rest of the app.
  // Accept both the modern (miniapp_*) and any older (frame_*, miniapp.*) names
  // so a Farcaster client that has not yet rotated naming still wires up.
  const event = payloadObj.event;
  console.log(`[Webhook/Miniapp] event=${event} fid=${fid}`);
  switch (event) {
    case 'miniapp_added':
    case 'frame_added':
    case 'miniapp.add':
      await env.KV_USER_PROFILES.put(`miniapp_added:${fid}`, 'true');
      // Some clients ship notification details with the add event itself.
      if (payloadObj.notificationDetails) {
        await env.KV_USER_PROFILES.put(`notifications_enabled:${fid}`, 'true');
      }
      break;
    case 'miniapp_removed':
    case 'frame_removed':
    case 'miniapp.remove':
      await env.KV_USER_PROFILES.put(`miniapp_added:${fid}`, 'false');
      break;
    case 'notifications_enabled':
    case 'notifications.enabled':
      await env.KV_USER_PROFILES.put(`notifications_enabled:${fid}`, 'true');
      break;
    case 'notifications_disabled':
    case 'notifications.disabled':
      await env.KV_USER_PROFILES.put(`notifications_enabled:${fid}`, 'false');
      break;
    default:
      console.log(`[Webhook/Miniapp] Ignored unknown event type: ${event}`);
  }
  return Response.json({ success: true });
}

/**
 * Confirm `key` is an active signer for `fid` on the node at HUB_ENDPOINT
 * (failing over to HYPERSNAP_FALLBACK_ENDPOINTS). Cached in KV: 1h on HIT,
 * 5min on MISS so a freshly added signer recovers within a few minutes.
 *
 * Asks `/v1/signer?fid=&signer=`, which answers for both kinds of key: the
 * OP KeyRegistry ones and the gasless ones a custody address adds with
 * KEY_ADD (FIP-266), the only kind a native account has. A hub that does not
 * route `/v1/signer` (404) is asked for its on-chain event log instead.
 */
export async function isFidSigner(env: Env, fid: number, keyHexInput: string): Promise<boolean> {
  const keyNorm = '0x' + stripHexPrefix(keyHexInput).toLowerCase();
  const cacheKey = `signer:${fid}:${keyNorm}`;
  const cached = await env.KV_USER_PROFILES.get(cacheKey);
  if (cached === '1') return true;
  if (cached === '0') return false;

  const hub: string | undefined = env.HUB_ENDPOINT;
  if (!hub) {
    console.error('[Webhook/Miniapp] HUB_ENDPOINT not configured — cannot verify signer');
    return false;
  }

  const base = hub.replace(/\/$/, '');
  const nodeFetch = hypersnapFetch(env);
  let active = false;
  try {
    const res = await nodeFetch(`${base}/v1/signer?fid=${fid}&signer=${keyNorm}`);
    if (res.ok) {
      const data = await res.json() as { signer?: { key?: string; expiresAt?: number | string } };
      const found = data.signer?.key ? '0x' + stripHexPrefix(data.signer.key).toLowerCase() : null;
      // Gasless keys carry a sliding expiry (unix seconds); on-chain keys carry none.
      const expiresAt = Number(data.signer?.expiresAt ?? 0);
      const expired = expiresAt > 0 && expiresAt <= Math.floor(Date.now() / 1000);
      active = found === keyNorm && !expired;
    } else if (res.status === 400) {
      // The node's "Active signer not found" (gRPC NotFound, served as 400).
      // Any other 400 is a request we built wrong: do not cache it as a miss.
      const body = await res.text().catch(() => '');
      if (!/not\s*found/i.test(body)) {
        console.warn(`[Webhook/Miniapp] Hub signer lookup 400 for fid=${fid}: ${body.slice(0, 160)}`);
        return false;
      }
      active = false;
    } else if (res.status === 404) {
      const legacy = await onChainSignerActive(nodeFetch, base, fid, keyNorm);
      if (legacy === null) return false;
      active = legacy;
    } else {
      console.warn(`[Webhook/Miniapp] Hub signer lookup ${res.status} for fid=${fid}`);
      // Don't cache transient failures — let the next request retry.
      return false;
    }
  } catch (err) {
    console.error('[Webhook/Miniapp] Hub signer lookup threw:', err);
    return false;
  }

  try {
    await env.KV_USER_PROFILES.put(cacheKey, active ? '1' : '0', {
      expirationTtl: active ? 3600 : 300,
    });
  } catch {
    // KV pressure — don't fail the verification path.
  }
  return active;
}

/**
 * Pre-fork path, for a hub without `/v1/signer`: replay the OP KeyRegistry
 * event log (last event per key wins). Null on a transient failure.
 */
async function onChainSignerActive(
  nodeFetch: typeof fetch,
  base: string,
  fid: number,
  keyNorm: string,
): Promise<boolean | null> {
  const res = await nodeFetch(`${base}/v1/onChainSignersByFid?fid=${fid}`);
  if (!res.ok) {
    console.warn(`[Webhook/Miniapp] Hub on-chain signer lookup ${res.status} for fid=${fid}`);
    return null;
  }
  const data = await res.json() as {
    events?: Array<{ signerEventBody?: { key?: string; eventType?: string } }>;
  };
  const state = new Map<string, boolean>();
  for (const ev of data.events ?? []) {
    const k = ev.signerEventBody?.key;
    if (!k) continue;
    const norm = '0x' + stripHexPrefix(k).toLowerCase();
    state.set(norm, ev.signerEventBody?.eventType !== 'SIGNER_EVENT_TYPE_REMOVE');
  }
  return state.get(keyNorm) === true;
}

function stripHexPrefix(s: string): string {
  return s.startsWith('0x') || s.startsWith('0X') ? s.slice(2) : s;
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('invalid hex');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToString(s: string): string {
  return new TextDecoder().decode(b64urlToBytes(s));
}

// ---------------------------------------------------------------------------
// Hypersnap events
// ---------------------------------------------------------------------------

async function handleHypersnap(request: Request, env: Env): Promise<Response> {
  // Accept secrets from both webhooks (cast_created + cast_deleted may have
  // separate secrets if registered individually). Comma-separated or single.
  const secretsRaw: string | undefined = env.HYPERSNAP_WEBHOOK_SECRET;
  if (!secretsRaw) {
    console.error('[Webhook/Hypersnap] HYPERSNAP_WEBHOOK_SECRET not configured');
    return new Response('Not configured', { status: 503 });
  }
  const secrets = secretsRaw.split(',').map(s => s.trim()).filter(Boolean);

  const raw = await request.text();
  const signature = request.headers.get('x-hypersnap-signature');
  if (!signature) return new Response('Missing signature', { status: 401 });

  let verified = false;
  for (const secret of secrets) {
    if (await verifyHmacSha512(secret, raw, signature)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    console.warn('[Webhook/Hypersnap] HMAC mismatch (tried all secrets)');
    return new Response('Bad signature', { status: 401 });
  }

  let event: HypersnapEvent;
  try {
    event = JSON.parse(raw) as HypersnapEvent;
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  const dedupeKey = buildDedupeKey(event);
  if (dedupeKey) {
    const seen = await env.KV_FRAME_NOTIFICATIONS.get(dedupeKey);
    if (seen) {
      console.log(`[Webhook/Hypersnap] dedupe hit ${dedupeKey}`);
      return Response.json({ success: true, dedupe: true });
    }
    await env.KV_FRAME_NOTIFICATIONS.put(dedupeKey, '1', { expirationTtl: DEDUPE_TTL_SECONDS });
  }

  try {
    switch (event.type) {
      case 'cast.created':
        await onCastCreated(event as CastCreatedEvent, env);
        break;
      case 'cast.deleted':
        await onCastDeleted(event as CastDeletedEvent, env);
        break;
      default:
        console.log(`[Webhook/Hypersnap] ignored type=${(event as any).type}`);
    }
    return Response.json({ success: true });
  } catch (error) {
    console.error('[Webhook/Hypersnap] handler error', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

async function onCastCreated(event: CastCreatedEvent, env: Env): Promise<void> {
  // Hypersnap may deliver the cast nested under data.cast or flat as data.
  const cast = (((event.data as any)?.cast) ?? event.data) as CastPayload;
  // A native account's fid arrives as a decimal string; everything below
  // compares, binds and signs with numbers.
  if (cast?.author) cast.author.fid = parseFid(cast.author.fid) ?? 0;
  const embedHost: string = env.QBASE_EMBED_HOST ?? EMBED_HOST_DEFAULT;

  // Oracle council: "@qgent council" as a reply to a question cast summons all models.
  // Checked before relevance so it works even when the parent is a tracked qbase question.
  if (isCouncilSummon(cast)) {
    console.log('[Webhook/Hypersnap] Council summon on parent', cast.parent_hash);
    await dispatchCouncil(cast, env);
    return;
  }

  // A cast that mentions Q and is not a council summon is addressed to Q.
  // Off unless Q_MENTION_REPLIES is "1": Q answering strangers in public is
  // switched on deliberately, not by a deploy.
  if (env.Q_MENTION_REPLIES === '1' && mentionsQ(cast, env)) {
    await forwardMentionToQ(cast, env);
  }

  const parentHash = cast.parent_hash ?? null;
  const questionIdFromEmbed = extractQuestionId(cast, embedHost);

  // A cast is relevant if either:
  //   - it carries a qbase.tech/q/<id> embed (itself a question candidate or bot pointer)
  //   - it is a reply to a cast we already track in question_meta (answer-side)
  let relevant = !!questionIdFromEmbed;
  if (!relevant && parentHash) {
    const parent = await env.DB.prepare(
      'SELECT question_id FROM question_meta WHERE cast_hash = ? LIMIT 1',
    ).bind(parentHash).first();
    relevant = !!parent;
  }
  if (!relevant) {
    return;
  }

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO pending_cast_index
       (cast_hash, question_id, author_fid, cast_text, parent_hash, first_seen_at, reconciled)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(cast_hash) DO NOTHING`,
  ).bind(
    cast.hash,
    questionIdFromEmbed,
    cast.author?.fid ?? 0,
    cast.text ?? '',
    parentHash,
    now,
  ).run();
}

async function onCastDeleted(event: CastDeletedEvent, env: Env): Promise<void> {
  const castHash = event.data.hash;
  const now = Date.now();

  const question = await env.DB.prepare(
    'SELECT question_id, author_fid FROM question_meta WHERE cast_hash = ? LIMIT 1',
  ).bind(castHash).first() as { question_id: string; author_fid: number } | null;

  if (!question) {
    // Not a tracked question. If it was an organic reply we ingested as a
    // public text answer, the answer goes with the cast.
    const { findOrganicAnswerByCast, removeOrganicAnswer } = await import('../services/OrganicReplyService');
    const organic = await findOrganicAnswerByCast(env, castHash);
    if (organic) {
      await removeOrganicAnswer(env, organic.id, organic.question_id);
      console.log('[Webhook/Hypersnap] Removed organic answer for deleted reply', castHash);
    }
    return;
  }

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO question_cast_history (question_id, cast_hash, author_fid, status, transitioned_at)
       VALUES (?, ?, ?, 'deleted', ?)
       ON CONFLICT(question_id, cast_hash) DO NOTHING`,
    ).bind(question.question_id, castHash, question.author_fid, now),
    env.DB.prepare(
      `UPDATE question_meta SET cast_status = 'deleted', updated_at = ?
       WHERE question_id = ? AND cast_hash = ?`,
    ).bind(now, question.question_id, castHash),
  ]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildDedupeKey(event: HypersnapEvent): string | null {
  if (event.type === 'cast.created' || event.type === 'cast.deleted') {
    return `hs_dedup:${event.type}:${(event as CastCreatedEvent | CastDeletedEvent).data.hash}`;
  }
  return null;
}

function extractQuestionId(cast: CastPayload, embedHost: string): string | null {
  const embeds = cast.embeds ?? [];
  for (const e of embeds) {
    if (!e.url) continue;
    const id = parseQuestionIdFromUrl(e.url, embedHost);
    if (id) return id;
  }
  // Cast text fallback — pasted URL without embed parse
  if (cast.text) {
    const match = cast.text.match(new RegExp(`https?://${escapeRegex(embedHost)}/q/([A-Za-z0-9_-]+)`));
    if (match) return match[1];
  }
  return null;
}

function parseQuestionIdFromUrl(urlStr: string, embedHost: string): string | null {
  try {
    const u = new URL(urlStr);
    if (u.hostname !== embedHost) return null;
    if (!u.pathname.startsWith(EMBED_PATH_PREFIX)) return null;
    const id = u.pathname.slice(EMBED_PATH_PREFIX.length).split('/')[0];
    return id || null;
  } catch {
    return null;
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function hmacSha512Hex(keyBytes: Uint8Array, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return bufToHex(mac);
}

function tryHexDecode(s: string): Uint8Array | null {
  const t = s.startsWith('0x') ? s.slice(2) : s;
  if (t.length < 2 || t.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(t)) return null;
  const out = new Uint8Array(t.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(t.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function tryBase64Decode(s: string): Uint8Array | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.length ? out : null;
  } catch { return null; }
}

// Hypersnap webhook secrets may be a raw string, hex, or base64 — try each as the
// HMAC key. Logs which encoding matched so we can lock it in once known.
async function verifyHmacSha512(secret: string, body: string, sigHex: string): Promise<boolean> {
  const sig = sigHex.toLowerCase();
  const candidates: Array<[string, Uint8Array]> = [['utf8', new TextEncoder().encode(secret)]];
  const hexBytes = tryHexDecode(secret);
  if (hexBytes) candidates.push(['hex', hexBytes]);
  const b64Bytes = tryBase64Decode(secret);
  if (b64Bytes) candidates.push(['base64', b64Bytes]);

  for (const [enc, keyBytes] of candidates) {
    if (timingSafeEqualHex(await hmacSha512Hex(keyBytes, body), sig)) {
      console.log(`[Webhook/Hypersnap] HMAC ok (secret encoding=${enc})`);
      return true;
    }
  }
  console.warn(
    `[Webhook/Hypersnap] HMAC no-match. recv=${sig.slice(0, 12)} ` +
    `utf8=${(await hmacSha512Hex(candidates[0][1], body)).slice(0, 12)} ` +
    `bodyLen=${body.length}`,
  );
  return false;
}

function bufToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when the delivery names Q among the cast's mentions. */
export function mentionsQ(cast: CastPayload, env: Env): boolean {
  const qFid = Number(env.QGENT_FID) || 975961;
  const fids = [
    ...(cast.mentioned_fids ?? []),
    ...(cast.mentioned_profiles ?? []).map(p => p?.fid),
  ];
  return cast.author?.fid !== qFid && fids.some(f => parseFid(f) === qFid);
}

/**
 * Hand a mention to Q's durable object. The node's signature on the delivery
 * was checked by handleHypersnap; the object takes it on the admin secret,
 * which nothing outside the worker holds.
 */
async function forwardMentionToQ(cast: CastPayload, env: Env): Promise<void> {
  if (!env.QGENT || !env.QGENT_ADMIN_SECRET) {
    console.warn('[Webhook/Hypersnap] Q mention not forwarded: QGENT binding or QGENT_ADMIN_SECRET missing');
    return;
  }
  try {
    const stub = env.QGENT.get(env.QGENT.idFromName('Q'));
    const res = await stub.fetch(new Request('https://internal/mention', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.QGENT_ADMIN_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'cast.created',
        data: {
          hash: cast.hash,
          parent_hash: cast.parent_hash ?? null,
          author: { fid: cast.author.fid, username: cast.author.username, display_name: cast.author.display_name },
          text: cast.text ?? '',
          mentioned_profiles: [{ fid: Number(env.QGENT_FID) || 975961 }],
        },
      }),
    }));
    console.log(`[Webhook/Hypersnap] Q mention ${cast.hash} → ${res.status}`);
  } catch (e) {
    console.error('[Webhook/Hypersnap] Q mention forward failed:', e);
  }
}

/**
 * Detect an oracle-council summon: a reply ("@qgent council …") to a question cast.
 * This webhook is subscribed to @qgent mentions only (mentioned_fids:[975961]), and
 * Farcaster strips the @mention out of cast.text — so we match the "council" keyword
 * on a reply, not the literal "@qgent" (which never appears in the text).
 */
function isCouncilSummon(cast: CastPayload): boolean {
  if (!cast.parent_hash) return false;
  return /\bcouncil\b/i.test(cast.text ?? '');
}

/**
 * Summon the oracle council from a cast. The question is the PARENT cast's
 * text; each model answers as itself replying to that original question cast.
 * The stake check, the deduction and the replay rule live in CouncilService
 * (shared with the web trigger); this function only resolves the cast into a
 * summon and casts Q's short refusal when the summoner has no stake.
 */
async function dispatchCouncil(cast: CastPayload, env: any): Promise<void> {
  const questionCastHash = cast.parent_hash;
  const summonerFid = cast.author?.fid;
  if (!questionCastHash || !summonerFid) return;

  // The question is the parent (question) cast's text; its author is needed so
  // the models' replies can address the cast on the hub (fid + hash).
  const { createHypersnapService } = await import('../services/HypersnapService');
  const hub = createHypersnapService(env);
  let questionText: string | undefined;
  let parentAuthorFid: number | undefined;
  try {
    const parent = await hub.getCastByHash(questionCastHash);
    questionText = parent?.text?.trim();
    parentAuthorFid = parent?.author?.fid || undefined;
  } catch (error) {
    console.error('[Webhook/Hypersnap] Council: failed to fetch parent cast', error);
    return;
  }
  if (!questionText || !parentAuthorFid) {
    console.log('[Webhook/Hypersnap] Council: no question text or author in parent', questionCastHash);
    return;
  }

  const { summon, questionIdForCast } = await import('../services/CouncilService');
  const questionId = await questionIdForCast(env, questionCastHash);

  console.log('[Webhook/Hypersnap] Council summon:', JSON.stringify({
    question: questionText.substring(0, 60),
    questionId,
    parentHash: questionCastHash,
    summonHash: cast.hash,
    summoner: summonerFid,
  }));

  const result = await summon(env, {
    questionId: questionId ?? undefined,
    fid: summonerFid,
    username: cast.author?.username,
    source: 'cast',
    summonCastHash: cast.hash,
    parentCastHash: questionCastHash,
    parentAuthorFid,
    questionText,
  });

  if (result.ok) {
    console.log('[Webhook/Hypersnap] Council result:', result.status, result.summonId, `${result.responses.length} responses`);
    if (result.status === 'already_answered' && questionId) {
      await replyAsQ(hub, env, cast, `The council already answered this one: https://qbase.tech/question/${questionId}`);
    }
    return;
  }

  console.warn('[Webhook/Hypersnap] Council refused:', result.code, result.message);
  if (result.code === 'stake_required') {
    await replyAsQ(hub, env, cast,
      `Summoning the council costs ${result.price} $QQ from your stake. Stake at https://qbase.tech${result.stake_url}`);
  }
}

/** A short reply from Q to the summon cast (best effort; needs QGENT_SIGNER_KEY). */
async function replyAsQ(
  hub: { publishCast: (p: { signerKey: string; fid: number; text: string; parentHash: string; parentAuthorFid: number }) => Promise<{ hash: string }> },
  env: any,
  summonCast: CastPayload,
  text: string,
): Promise<void> {
  if (!env.QGENT_SIGNER_KEY) {
    console.warn('[Webhook/Hypersnap] Council: QGENT_SIGNER_KEY unset, cannot reply');
    return;
  }
  try {
    const { hash } = await hub.publishCast({
      signerKey: env.QGENT_SIGNER_KEY,
      fid: Number(env.QGENT_FID) || 975961,
      text,
      parentHash: summonCast.hash,
      parentAuthorFid: summonCast.author.fid,
    });
    console.log('[Webhook/Hypersnap] Council: Q replied', hash);
  } catch (error) {
    console.error('[Webhook/Hypersnap] Council: Q reply failed', error);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CastAuthor {
  fid: number;
  username?: string;
  display_name?: string;
}

interface CastEmbed {
  url?: string;
  cast_id?: { fid: number; hash: string };
}

interface CastPayload {
  hash: string;
  author: CastAuthor;
  text?: string;
  parent_hash?: string | null;
  embeds?: CastEmbed[];
  timestamp?: string;
  /** How a mention arrives depends on the node release: bare FIDs or profile stubs. */
  mentioned_fids?: Array<number | string>;
  mentioned_profiles?: Array<{ fid?: number | string }>;
}

interface CastCreatedEvent {
  type: 'cast.created';
  data: CastPayload;
}

interface CastDeletedEvent {
  type: 'cast.deleted';
  data: { hash: string };
}

type HypersnapEvent =
  | CastCreatedEvent
  | CastDeletedEvent
  | { type: string; data: unknown };
