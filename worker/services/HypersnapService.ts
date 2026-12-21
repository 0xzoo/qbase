/**
 * HypersnapService — Farcaster reads via public Hypersnap API + writes via hub protocol.
 *
 * Reads: unauthenticated GETs against Hypersnap (our node hs1.qbase.tech; Haatz as failover).
 * Writes: protobuf-signed CastAdd/CastRemove messages submitted to the hub's /v1/submitMessage.
 *
 * Signer keys are Ed25519 private keys (0x-prefixed hex) stored as wrangler secrets.
 * Hub writes use FarcasterHubWriter (minimal, Worker-safe) instead of @farcaster/core,
 * which triggers module-level randomBytes that breaks in Cloudflare Workers.
 *
 * See docs/hypersnap/data-layer.md, docs/hypersnap/roadmap.md.
 */

import {
  makeCastAddMessage,
  makeCastRemoveMessage,
  makeReactionAddMessage,
  makeReactionRemoveMessage,
  bytesToHex,
} from './FarcasterHubWriter';
import { parseFid } from './farcaster/fid';
import { hypersnapFetch } from './hypersnapFailover';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HypersnapCast {
  hash: string;
  author: { fid: number; username?: string };
  text: string;
  parent_hash: string | null;
  parent_url: string | null;
  embeds: Array<{ url?: string; cast_id?: { fid: number; hash: string } }>;
  timestamp: string;
}

export interface PublishCastParams {
  signerKey: string;        // 0x-prefixed Ed25519 private key
  fid: number;              // FID that owns the signer
  text: string;
  embeds?: Array<{ url: string }>;
  parentHash?: string;      // reply-to cast hash
  parentAuthorFid?: number; // reply-to author FID (required when parentHash is set)
  parentUrl?: string;       // channel cast: the channel's parent_url (top-level casts only)
}

export interface PublishCastResult {
  hash: string;
  author_fid: number;
  text: string;
}

export interface ReactionParams {
  signerKey: string;        // 0x-prefixed Ed25519 private key
  fid: number;              // FID reacting
  type: 'like' | 'recast';
  targetHash: string;       // cast being reacted to
  targetAuthorFid: number;  // its author (the hub addresses casts by fid + hash)
}

export interface HypersnapChannel {
  id: string;
  url: string;
  parent_url: string;
  name?: string;
}

export interface HypersnapServiceOptions {
  endpoint: string;       // e.g. https://hs1.qbase.tech
  hubEndpoint?: string;   // defaults to endpoint (same host acts as hub)
  fetchImpl?: typeof fetch;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class HypersnapService {
  private endpoint: string;
  private hubEndpoint: string;
  private fetchImpl: typeof fetch;

  constructor(opts: HypersnapServiceOptions) {
    this.endpoint = opts.endpoint.replace(/\/$/, '');
    this.hubEndpoint = (opts.hubEndpoint ?? opts.endpoint).replace(/\/$/, '');
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  // -----------------------------------------------------------------------
  // Writes — hub protocol via FarcasterHubWriter (no @farcaster/core)
  // -----------------------------------------------------------------------

  async publishCast(params: PublishCastParams): Promise<PublishCastResult> {
    const encoded = makeCastAddMessage(
      {
        text: params.text,
        embeds: params.embeds,
        parentHash: params.parentHash,
        parentAuthorFid: params.parentAuthorFid,
        parentUrl: params.parentUrl,
      },
      { fid: params.fid, network: 1 }, // 1 = MAINNET
      params.signerKey,
    );

    const json = await this.submit(encoded);

    return {
      hash: extractHash(json, encoded),
      author_fid: params.fid,
      text: params.text,
    };
  }

  async deleteCast(params: { signerKey: string; fid: number; castHash: string }): Promise<void> {
    const encoded = makeCastRemoveMessage(
      { targetHash: params.castHash },
      { fid: params.fid, network: 1 }, // 1 = MAINNET
      params.signerKey,
    );
    await this.submit(encoded);
  }

  /** Like or recast a cast as `fid`. Returns the reaction message hash. */
  async publishReaction(params: ReactionParams): Promise<{ hash: string }> {
    const encoded = makeReactionAddMessage(
      { type: params.type, targetHash: params.targetHash, targetAuthorFid: params.targetAuthorFid },
      { fid: params.fid, network: 1 },
      params.signerKey,
    );
    const json = await this.submit(encoded);
    return { hash: extractHash(json, encoded) };
  }

  /** Remove a like or recast previously published by `fid` on the target cast. */
  async removeReaction(params: ReactionParams): Promise<void> {
    const encoded = makeReactionRemoveMessage(
      { type: params.type, targetHash: params.targetHash, targetAuthorFid: params.targetAuthorFid },
      { fid: params.fid, network: 1 },
      params.signerKey,
    );
    await this.submit(encoded);
  }

  /** POST a signed hub message; throws HypersnapError on a non-2xx reply. */
  /** Submit an already-signed hub message (a KEY_ADD built elsewhere). */
  async submitMessage(encoded: Uint8Array): Promise<void> {
    await this.submit(encoded);
  }

  private async submit(encoded: Uint8Array): Promise<any> {
    const res = await this.fetchImpl(`${this.hubEndpoint}/v1/submitMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: encoded,
    });

    if (!res.ok) {
      const body = await res.text();
      // The node already holds this exact message (same bytes, same hash):
      // a retry after a lost reply, or a failover replay of a write that did
      // land. That is the outcome the caller asked for, not a failure.
      if (res.status === 400 && /bad_request\.duplicate|already been merged|already in the mempool/i.test(body)) {
        return {};
      }
      throw new HypersnapError(res.status, body);
    }

    return res.json();
  }

  // -----------------------------------------------------------------------
  // Reads — public Hypersnap API (no auth)
  // -----------------------------------------------------------------------

  async getCastByHash(castHash: string): Promise<HypersnapCast | null> {
    const res = await this.get(`/v2/farcaster/cast?identifier=${encodeURIComponent(castHash)}&type=hash`);
    if (!res || !res.cast) return null;
    return normalizeCast(res.cast);
  }

  /** Channel by id — the `parent_url` is what a channel cast carries on the hub. */
  async getChannel(channelId: string): Promise<HypersnapChannel | null> {
    const res = await this.get(`/v2/farcaster/channel?id=${encodeURIComponent(channelId)}`);
    const c = res?.channel;
    if (!c?.id) return null;
    return {
      id: c.id,
      url: c.url ?? c.parent_url ?? '',
      parent_url: c.parent_url ?? c.url ?? '',
      name: c.name,
    };
  }

  async getReplies(castHash: string, limit = 25): Promise<HypersnapCast[]> {
    const res = await this.get(
      `/v2/farcaster/cast/conversation?identifier=${encodeURIComponent(castHash)}&type=hash&reply_depth=1&limit=${limit}`,
    );
    return directReplies(res);
  }

  async getCastRepliesByParent(parentHash: string, limit = 50): Promise<HypersnapCast[]> {
    const res = await this.get(
      `/v2/farcaster/cast/conversation?identifier=${encodeURIComponent(parentHash)}&type=hash&reply_depth=1&limit=${limit}`,
    );
    return directReplies(res);
  }

  // Hypersnap's cast/conversation and cast?type=hash endpoints return
  // reactions.likes_count = 0 for individual cast lookups (only the
  // feed/user/casts endpoint serves aggregated counts). Get accurate
  // counts by listing reactions and counting. Capped at 100 per type;
  // beyond that we'd need to paginate.
  async getCastReactionCounts(
    castHash: string,
  ): Promise<{ likes_count: number; recasts_count: number }> {
    const res = await this.get(
      `/v2/farcaster/reactions/cast?hash=${encodeURIComponent(castHash)}&types=likes,recasts&limit=100`,
    );
    const reactions: any[] = res?.reactions ?? [];
    let likes = 0;
    let recasts = 0;
    for (const r of reactions) {
      if (r.reaction_type === 'like') likes++;
      else if (r.reaction_type === 'recast') recasts++;
    }
    return { likes_count: likes, recasts_count: recasts };
  }

  // -----------------------------------------------------------------------
  // HTTP helpers
  // -----------------------------------------------------------------------

  private async get(path: string): Promise<any> {
    const res = await this.fetchImpl(`${this.endpoint}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new HypersnapError(res.status, await res.text());
    return res.json();
  }
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

/**
 * The direct replies in a `/v2/farcaster/cast/conversation` answer. The node
 * nests them under the root cast (`conversation.cast.direct_replies`); a
 * top-level `replies` list is read too, for a node that answers that way.
 */
function directReplies(res: any): HypersnapCast[] {
  const list = res?.conversation?.cast?.direct_replies ?? res?.replies ?? [];
  return Array.isArray(list) ? list.map((r: any) => normalizeCast(r.cast ?? r)) : [];
}

/**
 * Cast hashes as qbase stores them: lowercase with `0x`. The node's /v2 layer
 * returns them bare, and a bare hash never equals a stored one.
 */
function normalizeHash(h: unknown): string {
  if (typeof h !== 'string' || !h) return '';
  const hex = h.toLowerCase();
  return hex.startsWith('0x') ? hex : `0x${hex}`;
}

function normalizeCast(c: any): HypersnapCast {
  return {
    hash: normalizeHash(c.hash),
    // Native accounts' FIDs arrive as decimal strings; keep them numbers here.
    author: { fid: parseFid(c.author?.fid) ?? 0, username: c.author?.username },
    text: c.text ?? '',
    parent_hash: c.parent_hash ? normalizeHash(c.parent_hash) : null,
    parent_url: c.parent_url ?? null,
    embeds: c.embeds ?? [],
    timestamp: c.timestamp ?? '',
  };
}

/** The hub echoes the message; take its hash, else read it out of the bytes we sent. */
function extractHash(json: any, encoded: Uint8Array): string {
  return json?.hash
    ?? (json?.data?.hashBytes ? bufToHex(json.data.hashBytes) : null)
    ?? messageHashHex(encoded);
}

/**
 * The `hash` field (2, length-delimited) of an encoded hub Message. Used when
 * the node does not echo the message back, e.g. on a duplicate submit.
 */
export function messageHashHex(encoded: Uint8Array): string {
  let i = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 0;
    for (;;) {
      if (i >= encoded.length) throw new Error('truncated hub message');
      const b = encoded[i++];
      value += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return value;
      shift += 7;
    }
  };
  while (i < encoded.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 2) {
      const len = varint();
      if (field === 2) return bytesToHex(encoded.slice(i, i + len));
      i += len;
    } else if (wire === 0) {
      varint();
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 5) {
      i += 4;
    } else {
      break;
    }
  }
  throw new Error('hub message has no hash field');
}

function bufToHex(bytes: number[] | Uint8Array | string): string {
  if (typeof bytes === 'string') return bytes;
  return '0x' + Array.from(bytes as Uint8Array)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class HypersnapError extends Error {
  status: number;
  body: string;

  constructor(status: number, body: string) {
    super(`Hypersnap ${status}: ${body.slice(0, 200)}`);
    this.name = 'HypersnapError';
    this.status = status;
    this.body = body;
  }

  /**
   * True when the hub rejected the cast because the signer credential
   * isn't valid for the claimed FID. Catches both observed shapes:
   *
   *   403 + "signer revoked"
   *   400 + "invalid signer"        (gRPC InvalidArgument via /v1/submitMessage)
   *
   * Both mean the same operationally — retrying won't help until the
   * Ed25519 signer is re-registered for the FID. The queue consumer
   * uses this to drop the message instead of cycling it through retries
   * + DLQ.
   */
  get isSignerRevoked(): boolean {
    if (this.status === 403 && /signer.*revoked/i.test(this.body)) return true;
    if (this.status === 400 && /invalid\s+signer/i.test(this.body)) return true;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createHypersnapService(env: {
  HYPERSNAP_ENDPOINT?: string;
  HUB_ENDPOINT?: string;
  HYPERSNAP_FALLBACK_ENDPOINTS?: string;
}): HypersnapService {
  const endpoint = env.HYPERSNAP_ENDPOINT;
  if (!endpoint) throw new Error('HYPERSNAP_ENDPOINT not configured');
  return new HypersnapService({
    endpoint,
    hubEndpoint: env.HUB_ENDPOINT,
    // Reads and submitMessage fail over to HYPERSNAP_FALLBACK_ENDPOINTS.
    fetchImpl: hypersnapFetch(env),
  });
}
