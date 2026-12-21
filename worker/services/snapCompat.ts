/**
 * snapCompat — snap requests, with the tapper checked against our own
 * Hypersnap node, and a compatibility shim for legacy/Frames-style POSTs.
 *
 * Who tapped. A snap request carries a JFS envelope signed by one of the
 * account's app keys. `@farcaster/snap`'s own check asks a hub Farcaster runs
 * (`rho.farcaster.xyz`, not configurable through `parseRequest`) for the
 * account's on-chain keys. That is wrong for qbase twice over: it is not our
 * node, and Hypersnap clients (Terminus, Quilcast) sign with gasless keys,
 * which no on-chain list holds; an account made on Hypersnap has no other
 * kind. So the signature is checked here (`verifySnapSigner`: ed25519 over
 * the envelope, then `/v1/signer` on our node, which knows both kinds of key)
 * and the package is used only to parse and validate what was signed.
 *
 * Legacy shape. Clients like Quorum POST a Frames-style payload (top-level
 * `fid` + `button_index`, empty `inputs`, no `user`/`audience`/`surface`)
 * that the current schema rejects. The signature is still good, so a minimal
 * POST action is rebuilt from the envelope with the fid of the verified
 * signer, never from unsigned input.
 *
 * Forced-choice answers ride on the `?choice=` URL param, so they work as-is;
 * slider/text answers depend on the client populating `inputs` (logged on the
 * compat path so we can confirm which clients do).
 */

import { parseRequest, parseJfs, decodePayload } from '@farcaster/snap/server';
import { ed25519 } from '@noble/curves/ed25519';
import { parseFid } from './farcaster/fid';
import { hypersnapFetch, hypersnapPrimaries } from './hypersnapFailover';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

type ParsedRequest = Awaited<ReturnType<typeof parseRequest>>;
type SnapAction = Extract<ParsedRequest, { success: true }>['action'];

const DEFAULT_NODE = 'https://hs1.qbase.tech';
/** The GET header that carries the viewer's envelope (`SNAP_PAYLOAD_HEADER` in the package). */
const SNAP_PAYLOAD_HEADER = 'X-Snap-Payload';

export type SnapSigner =
  | { ok: true; fid: number }
  /** `unavailable`: the node could not be asked, so the key was neither accepted nor refused. */
  | { ok: false; message: string; unavailable?: boolean };

function base64UrlBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

/**
 * Whose key signed a snap envelope: the signature is checked, then our node
 * is asked whether that key is an active signer of the account the envelope
 * names. On-chain and gasless keys both count.
 */
export async function verifySnapSigner(jfsText: string, env: Env): Promise<SnapSigner> {
  const parsed = parseJfs(jfsText);
  if (!parsed.ok) return { ok: false, message: parsed.error };
  const { header: headerText, payload, signature } = parsed.jfs;

  let fid: number | null = null;
  let key = '';
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlBytes(headerText))) as { fid?: unknown; type?: unknown; key?: unknown };
    if (header.type !== 'app_key') return { ok: false, message: 'envelope is not signed by an app key' };
    fid = parseFid(header.fid);
    key = typeof header.key === 'string' ? header.key.toLowerCase() : '';
    if (fid === null || !/^0x[0-9a-f]{64}$/.test(key)) return { ok: false, message: 'invalid envelope header' };
    const signed = ed25519.verify(base64UrlBytes(signature), new TextEncoder().encode(`${headerText}.${payload}`), Uint8Array.from(key.slice(2).match(/../g)!, h => parseInt(h, 16)));
    if (!signed) return { ok: false, message: 'invalid signature' };
  } catch {
    return { ok: false, message: 'invalid signature' };
  }

  const node = hypersnapPrimaries(env)[0] ?? DEFAULT_NODE;
  let res: Response;
  try {
    res = await hypersnapFetch(env)(`${node}/v1/signer?fid=${fid}&signer=${key}`, { headers: { Accept: 'application/json' } });
  } catch {
    return { ok: false, message: 'node unavailable', unavailable: true };
  }
  // The node answers 400 "Active signer not found" for a key it does not hold for the account.
  if (res.status === 400 || res.status === 404) return { ok: false, message: 'key is not an active signer of the account' };
  if (!res.ok) return { ok: false, message: 'node unavailable', unavailable: true };
  const held = (await res.json().catch(() => null) as { signer?: { key?: unknown; fid?: unknown; keyType?: unknown; expiresAt?: unknown } } | null)?.signer;
  if (!held || typeof held.key !== 'string' || held.key.toLowerCase() !== key || parseFid(held.fid) !== fid || (held.keyType !== undefined && held.keyType !== 1)) {
    return { ok: false, message: 'key is not an active signer of the account' };
  }
  // Gasless keys lapse when unused (`expiresAt`, seconds).
  if (typeof held.expiresAt === 'number' && held.expiresAt * 1000 <= Date.now()) return { ok: false, message: 'signer key has expired' };
  return { ok: true, fid };
}

const refused = (message: string): ParsedRequest => ({ success: false, error: { type: 'signature', message } }) as ParsedRequest;

/**
 * Drop-in replacement for `parseRequest(request)`: the same parsing and
 * validation, the signer checked against our node, and legacy snap POST
 * payloads accepted via the compat shim.
 */
export async function parseSnapRequestCompat(request: Request, env: Env): Promise<ParsedRequest> {
  // Local dev only: `SNAP_SKIP_JFS=1` trusts the claimed fid.
  const skip = env.SNAP_SKIP_JFS === '1';
  // Capture the body before parseRequest consumes it (POST only).
  const rawBody = request.method === 'POST'
    ? await request.clone().text().catch(() => null)
    : null;
  const envelope = request.method === 'POST' ? rawBody : request.method === 'GET' ? request.headers.get(SNAP_PAYLOAD_HEADER)?.trim() : null;

  let signer: number | null = null;
  if (!skip && envelope) {
    const checked = await verifySnapSigner(envelope, env);
    if (!checked.ok) {
      if (checked.unavailable) console.warn('[snap] signer could not be checked: node unavailable');
      return refused(checked.message);
    }
    signer = checked.fid;
  }

  // The package validates shape, clock skew and audience; who signed was settled above.
  const parsed = await parseRequest(request, { skipJFSVerification: true });
  if (parsed.success) {
    const claimed = (parsed.action as { user?: { fid?: unknown } }).user;
    if (!skip && claimed && (signer === null || parseFid(claimed.fid) !== signer)) {
      return refused('envelope signer does not match user.fid');
    }
    return parsed;
  }
  // The shim is for a payload of the old shape, which fails the schema. A
  // well-formed payload refused for being stale or made for another site
  // stays refused.
  if (!rawBody || parsed.error.type !== 'validation') return parsed;

  const action = compatParsePostAction(rawBody, skip ? null : signer, skip);
  if (action) return { success: true, action };
  return parsed;
}

function compatParsePostAction(rawBody: string, signer: number | null, skip: boolean): SnapAction | null {
  const parsed = parseJfs(rawBody);
  if (!parsed.ok) return null;
  const jfs = parsed.jfs;

  let fid: number | null = signer;
  if (skip) {
    // Local dev only — trust the claimed fid without verification.
    try {
      const p = decodePayload(jfs.payload) as { fid?: number; user?: { fid?: number } };
      fid = p.user?.fid ?? p.fid ?? null;
    } catch { /* ignore */ }
  }
  if (fid == null) return null;

  let inputs: Record<string, unknown> = {};
  let timestamp = Math.floor(Date.now() / 1000);
  try {
    const p = decodePayload(jfs.payload) as { inputs?: Record<string, unknown>; timestamp?: number };
    if (p.inputs && typeof p.inputs === 'object') inputs = p.inputs;
    if (typeof p.timestamp === 'number') timestamp = p.timestamp;
  } catch { /* ignore */ }

  console.log(`[snap-compat] accepted legacy snap POST payload (fid=${fid})`);
  return {
    type: 'post',
    user: { fid },
    inputs: inputs as Record<string, string | number | boolean | string[]>,
    timestamp,
    audience: 'public',
    surface: { type: 'standalone' },
  } as SnapAction;
}
