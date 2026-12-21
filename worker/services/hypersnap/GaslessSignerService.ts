/**
 * User signers on Hypersnap: an Ed25519 key qbase holds for a person, added
 * to their account by a gasless KEY_ADD their custody wallet authorises.
 * This is what lets a public question or answer be cast as the person
 * (DECISIONS.md 2026-11-15).
 *
 * Flow:
 *   begin     the worker generates the key, seals the private half, reads the
 *             account's custody address and nonce from the node, and returns
 *             what the custody wallet must sign;
 *   complete  the browser sends back two signatures; the worker checks both
 *             recover the custody address, submits the KEY_ADD, waits for the
 *             node to list the key, and stores the row.
 *
 * The custody key itself never reaches the worker: only its two signatures
 * do, and each is bound to one key, one account, one nonce.
 *
 * Scope is the least qbase needs: write and delete casts, add and remove
 * reactions. The key cannot follow, edit the profile, or touch other keys.
 *
 * `user_signers.fid` is the Farcaster/Hypersnap FID (never a qbase account
 * id); a row here has provider 'hypersnap', signer_uuid `hs:<public key>`
 * and the sealed private key in `sealed_key` (migration 0083).
 */

import { ed25519 } from '@noble/curves/ed25519';
import type { Hex } from 'viem';
import { SecretBox } from '../secret/SecretBox';
import { hypersnapFetch } from '../hypersnapFailover';
import { createHypersnapService, HypersnapError } from '../HypersnapService';
import { parseFid } from '../farcaster/fid';
import {
  makeKeyAddMessage,
  MessageType,
  getFarcasterTime,
  hexToBytes,
  bytesToHex,
  FARCASTER_EPOCH,
} from '../FarcasterHubWriter';
import {
  MAX_KEY_TTL_SECONDS,
  asSignature,
  encodeKeyRequestMetadata,
  recoverKeyAddSigner,
  recoverKeyRequestSigner,
  type KeyAddRequest,
} from './gaslessKey';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

export const USER_SIGNER_SCOPES: readonly number[] = [
  MessageType.CAST_ADD,
  MessageType.CAST_REMOVE,
  MessageType.REACTION_ADD,
  MessageType.REACTION_REMOVE,
];
/** Sliding window: it restarts each time the key signs a merged message. */
export const USER_SIGNER_TTL_SECONDS = MAX_KEY_TTL_SECONDS;
/** How long a person has to sign a request before it is void. */
export const REQUEST_WINDOW_SECONDS = 10 * 60;

const PROVIDER = 'hypersnap';
const pendingKey = (fid: number, key: string) => `hs_signer_req:${fid}:${key}`;
const sealCtx = (fid: number, key: string) => `user_signers:hypersnap|${fid}|${key}`;
const signerUuid = (key: string) => `hs:${key}`;
const HEX_KEY = /^0x[0-9a-f]{64}$/;

export class SignerRequestError extends Error {
  code: string;
  status: number;
  detail?: string;
  constructor(code: string, status = 400, detail?: string) {
    super(code);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** What the custody wallet is asked to sign, and enough to show the person what it is. */
export interface SignerRequest extends KeyAddRequest {
  /** Lower-cased custody address of the account, as the node has it. */
  custodyAddress: string;
  /** The account that vouches for the key: the person's own. */
  requestFid: number;
  /** Unix ms; the worker refuses the signatures after this. */
  expiresAt: number;
}

interface PendingRequest {
  sealedKey: string;
  custody: string;
  nonce: number;
  deadline: number;
  scopes: number[];
  ttl: number;
}

export type SignerState =
  | { status: 'none' }
  | { status: 'pending'; key: string }
  | { status: 'active'; key: string; expiresAt: number | null };

function nodeBase(env: Env): string {
  return String(env?.HYPERSNAP_ENDPOINT || 'https://hs1.qbase.tech').replace(/\/+$/, '');
}

async function nodeJson(env: Env, path: string): Promise<{ status: number; body: any }> {
  let res: Response;
  try {
    res = await hypersnapFetch(env)(`${nodeBase(env)}${path}`, { headers: { accept: 'application/json' } });
  } catch (e) {
    throw new SignerRequestError('node_unavailable', 503, e instanceof Error ? e.message : String(e));
  }
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

/** Lower-cased custody address of an account, legacy or native; null when the node has no such account. */
export async function custodyAddressOf(env: Env, fid: number): Promise<string | null> {
  const { status, body } = await nodeJson(env, `/v2/farcaster/user/bulk?fids=${fid}`);
  if (status >= 500) throw new SignerRequestError('node_unavailable', 503, `user lookup ${status}`);
  const user = Array.isArray(body?.users) ? body.users.find((u: any) => parseFid(u?.fid) === fid) : null;
  const custody = typeof user?.custody_address === 'string' ? user.custody_address.toLowerCase() : null;
  return custody && /^0x[0-9a-f]{40}$/.test(custody) ? custody : null;
}

/**
 * The accounts an address is the custody address of. Usually one; an address
 * can hold a legacy account and have registered a native one as well.
 *
 * Not `/v1/fidByAddress`: for an address with no account the node scans for
 * 13–19 s before answering "not found" (hs1 and Haatz, 0.17.23), past the
 * read timeout on both, so a person who connected the wrong wallet was told
 * the node was down. `/v2/farcaster/user/custody-address` answers in ~0.2 s
 * either way. It also matches a verified address, so the custody address it
 * returns is compared with the one asked about.
 */
export async function fidsOfCustody(env: Env, address: string): Promise<number[]> {
  const addr = address.toLowerCase();
  const [holder, native] = await Promise.all([
    nodeJson(env, `/v2/farcaster/user/custody-address?custody_address=${addr}`),
    nodeJson(env, `/v1/nativeAccount?custody=${addr}`),
  ]);
  if (holder.status >= 500 && native.status >= 500) throw new SignerRequestError('node_unavailable', 503);
  const fids = new Set<number>();
  if (holder.status === 200 && String(holder.body?.user?.custody_address ?? '').toLowerCase() === addr) {
    const fid = parseFid(holder.body.user.fid);
    if (fid !== null) fids.add(fid);
  }
  if (native.status === 200 && String(native.body?.custodyAddress ?? '').toLowerCase() === addr) {
    const fid = parseFid(native.body?.fid);
    if (fid !== null) fids.add(fid);
  }
  return [...fids].sort((a, b) => a - b);
}

/** The account's key-management nonce; the next KEY_ADD must carry a higher one. */
async function currentUserNonce(env: Env, fid: number): Promise<number> {
  const { status, body } = await nodeJson(env, `/v1/signersByFid?fid=${fid}&page_size=1`);
  if (status !== 200) throw new SignerRequestError('node_unavailable', 503, `signer list ${status}`);
  const n = Number(body?.currentUserNonce ?? 0);
  if (!Number.isSafeInteger(n) || n < 0) throw new SignerRequestError('node_unavailable', 503, 'unreadable nonce');
  return n;
}

/** The node's record of one key on one account: its expiry (unix ms, null = none), or false when it is not active. */
async function nodeSignerExpiry(env: Env, fid: number, key: string): Promise<number | null | false> {
  const { status, body } = await nodeJson(env, `/v1/signer?fid=${fid}&signer=${key}`);
  if (status === 200) {
    const signer = body?.signer ?? body;
    if (String(signer?.key ?? '').toLowerCase() !== key) return false;
    const exp = Number(signer?.expiresAt);
    if (Number.isFinite(exp) && exp > 0) return exp * 1000 > Date.now() ? exp * 1000 : false;
    return null;
  }
  if (status === 400 || status === 404) return false;
  throw new SignerRequestError('node_unavailable', 503, `signer lookup ${status}`);
}

/**
 * Start a signer request: a fresh key, sealed, and the payload the custody
 * wallet signs. Nothing is on the network yet and nothing is in D1.
 */
export async function beginSignerRequest(env: Env, fid: number): Promise<SignerRequest> {
  if (!(await SecretBox.isReady(env))) throw new SignerRequestError('signers_unavailable', 503);
  const custody = await custodyAddressOf(env, fid);
  if (!custody) throw new SignerRequestError('account_not_found', 404);
  const nonce = (await currentUserNonce(env, fid)) + 1;

  const priv = ed25519.utils.randomPrivateKey();
  const key = bytesToHex(ed25519.getPublicKey(priv)) as Hex;
  const deadline = getFarcasterTime() + REQUEST_WINDOW_SECONDS;
  const pending: PendingRequest = {
    sealedKey: await SecretBox.sealText(env, bytesToHex(priv), sealCtx(fid, key)),
    custody,
    nonce,
    deadline,
    scopes: [...USER_SIGNER_SCOPES],
    ttl: USER_SIGNER_TTL_SECONDS,
  };
  await env.KV_USER_PROFILES.put(pendingKey(fid, key), JSON.stringify(pending), {
    expirationTtl: REQUEST_WINDOW_SECONDS + 60,
  });

  return {
    fid,
    key,
    scopes: pending.scopes,
    ttl: pending.ttl,
    nonce,
    deadline,
    custodyAddress: custody,
    requestFid: fid,
    expiresAt: FARCASTER_EPOCH + deadline * 1000,
  };
}

/**
 * Finish a signer request with the two custody signatures. Returns the
 * signer's state: `active` once the node lists the key, `pending` when the
 * node accepted the message but had not merged it when we stopped waiting.
 */
export async function completeSignerRequest(
  env: Env,
  fid: number,
  input: { key?: unknown; keyAddSignature?: unknown; requestSignature?: unknown },
  opts: { confirmAttempts?: number; confirmDelayMs?: number } = {},
): Promise<SignerState> {
  const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
  const keyAddSignature = asSignature(input.keyAddSignature);
  const requestSignature = asSignature(input.requestSignature);
  if (!HEX_KEY.test(key) || !keyAddSignature || !requestSignature) throw new SignerRequestError('invalid_request');

  const raw = await env.KV_USER_PROFILES.get(pendingKey(fid, key));
  if (!raw) throw new SignerRequestError('request_expired', 410);
  const pending = JSON.parse(raw) as PendingRequest;
  // The node does not hold a KeyAdd to its deadline, so this check is ours.
  if (getFarcasterTime() > pending.deadline) throw new SignerRequestError('request_expired', 410);

  const keyAdd: KeyAddRequest = {
    fid,
    key: key as Hex,
    scopes: pending.scopes,
    ttl: pending.ttl,
    nonce: pending.nonce,
    deadline: pending.deadline,
  };
  const request = { requestFid: fid, key: key as Hex, deadline: pending.deadline };
  const [addSigner, requestSigner] = await Promise.all([
    recoverKeyAddSigner(keyAdd, keyAddSignature),
    recoverKeyRequestSigner(request, requestSignature),
  ]);
  if (addSigner !== pending.custody || requestSigner !== pending.custody) {
    throw new SignerRequestError('not_custody_signature', 403);
  }

  const privHex = await SecretBox.openText(env, pending.sealedKey, sealCtx(fid, key));
  const message = makeKeyAddMessage(
    {
      key: hexToBytes(key),
      custodySignature: hexToBytes(keyAddSignature),
      deadline: pending.deadline,
      nonce: pending.nonce,
      metadata: hexToBytes(encodeKeyRequestMetadata({
        requestFid: fid,
        requestSigner: pending.custody as Hex,
        signature: requestSignature,
        deadline: pending.deadline,
      })),
      scopes: pending.scopes,
      ttl: pending.ttl,
    },
    { fid, network: 1 },
    privHex,
  );

  try {
    await createHypersnapService(env).submitMessage(message);
  } catch (e) {
    if (e instanceof HypersnapError && e.status >= 400 && e.status < 500) {
      // Another key was added or removed for this account since the request
      // was issued: the nonce moved on and these signatures are spent.
      const stale = /nonce/i.test(e.message);
      throw new SignerRequestError(stale ? 'request_stale' : 'node_rejected', stale ? 409 : 422, e.message.slice(0, 300));
    }
    throw new SignerRequestError('node_unavailable', 503, e instanceof Error ? e.message : String(e));
  }

  const attempts = opts.confirmAttempts ?? 6;
  const delay = opts.confirmDelayMs ?? 700;
  let expiry: number | null | false = false;
  for (let i = 0; i < attempts && expiry === false; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, delay));
    expiry = await nodeSignerExpiry(env, fid, key).catch(() => false as const);
  }
  const active = expiry !== false;

  await saveRow(env, fid, key, pending.sealedKey, active ? 'approved' : 'pending_approval');
  await env.KV_USER_PROFILES.delete(pendingKey(fid, key));
  return active ? { status: 'active', key, expiresAt: expiry as number | null } : { status: 'pending', key };
}

async function saveRow(env: Env, fid: number, key: string, sealedKey: string, status: 'approved' | 'pending_approval'): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_signers (fid, signer_uuid, public_key, status, provider, sealed_key, updated_at)
     VALUES (?, ?, ?, ?, '${PROVIDER}', ?, CURRENT_TIMESTAMP)
     ON CONFLICT(signer_uuid) DO UPDATE SET status = excluded.status, updated_at = CURRENT_TIMESTAMP`,
  ).bind(fid, signerUuid(key), key, status, sealedKey).run();
  if (status === 'approved') await retireOthers(env, fid, key);
}

/**
 * One qbase key per account. An older key is dropped here only: on the node
 * it stays valid until its window lapses unused, and qbase no longer holds
 * anything that would use it.
 */
async function retireOthers(env: Env, fid: number, key: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE user_signers SET status = 'revoked', sealed_key = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE fid = ? AND provider = '${PROVIDER}' AND signer_uuid != ? AND status != 'revoked'`,
  ).bind(fid, signerUuid(key)).run();
}

interface SignerRow { public_key: string; status: string; sealed_key: string | null }

async function latestRow(env: Env, fid: number): Promise<SignerRow | null> {
  return await env.DB.prepare(
    `SELECT public_key, status, sealed_key FROM user_signers
     WHERE fid = ? AND provider = '${PROVIDER}' AND status != 'revoked'
     ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, id DESC LIMIT 1`,
  ).bind(fid).first() as SignerRow | null;
}

/**
 * The account's signer as the node sees it now. Promotes a row the node has
 * since merged, and retires one the node no longer lists (expired unused, or
 * removed by the person from another client).
 */
export async function signerState(env: Env, fid: number): Promise<SignerState> {
  const row = await latestRow(env, fid);
  if (!row) return { status: 'none' };
  const key = row.public_key;
  const expiry = await nodeSignerExpiry(env, fid, key);
  if (expiry === false) {
    if (row.status === 'approved') {
      await env.DB.prepare(
        `UPDATE user_signers SET status = 'revoked', sealed_key = NULL, updated_at = CURRENT_TIMESTAMP WHERE signer_uuid = ?`,
      ).bind(signerUuid(key)).run();
      return { status: 'none' };
    }
    return { status: 'pending', key };
  }
  if (row.status !== 'approved') {
    await env.DB.prepare(
      `UPDATE user_signers SET status = 'approved', updated_at = CURRENT_TIMESTAMP WHERE signer_uuid = ?`,
    ).bind(signerUuid(key)).run();
    await retireOthers(env, fid, key);
  }
  return { status: 'active', key, expiresAt: expiry };
}

/**
 * The private key that signs hub messages for a person, or null when they
 * have not authorised one. Reads D1 only: a key the node has dropped fails at
 * submit, and the caller reconciles with `signerState`.
 */
export async function userSignerKey(env: Env, fid: number): Promise<{ key: string; fid: number } | null> {
  let row: SignerRow | null;
  try {
    row = await env.DB.prepare(
      `SELECT public_key, status, sealed_key FROM user_signers
       WHERE fid = ? AND provider = '${PROVIDER}' AND status = 'approved' AND sealed_key IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    ).bind(fid).first() as SignerRow | null;
  } catch (e) {
    // Before migration 0083 the column does not exist: no user signers yet.
    console.warn('[GaslessSigner] signer lookup failed:', e instanceof Error ? e.message : e);
    return null;
  }
  if (!row?.sealed_key) return null;
  try {
    return { key: await SecretBox.openText(env, row.sealed_key, sealCtx(fid, row.public_key)), fid };
  } catch (e) {
    console.error(`[GaslessSigner] could not open the signer key for ${fid}:`, e instanceof Error ? e.message : e);
    return null;
  }
}
