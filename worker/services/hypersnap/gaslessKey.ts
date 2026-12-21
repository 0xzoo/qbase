/**
 * Gasless signer authorisation (FIP-266 `KEY_ADD`): the two EIP-712 payloads,
 * their verification, and the metadata blob the node expects.
 *
 * A KEY_ADD carries two custody signatures on one domain:
 *   - `SignedKeyRequest {requestFid, key, deadline}` from the requesting
 *     account, ABI-encoded into `metadata` with its signer and deadline;
 *   - `KeyAdd {fid, key, keyType, scopes, ttl, nonce, deadline}` from the
 *     account receiving the key.
 * qbase has no app account whose custody key the worker holds, so the user's
 * account is its own requester: both signatures come from the same custody
 * address. Hypersnap accepts that (the first native account did it).
 *
 * Checked against farcasterorg/hypersnap `src/core/validations/key.rs` and
 * `src/storage/store/account/gasless_key_merge.rs` at c13620f. Two things the
 * node does that the names do not suggest:
 *   - every deadline is in Farcaster-epoch seconds, not Unix seconds;
 *   - only the request deadline is compared with the clock. The `KeyAdd`
 *     deadline must be non-zero and nothing more, so the nonce is what keeps
 *     a signed authorisation from being used later. The worker enforces the
 *     deadline itself (GaslessSignerService).
 *
 * `src/lib/hypersnapKey.ts` builds the same typed data in the browser; the
 * test suite holds the two to the same bytes.
 */

import {
  encodeAbiParameters,
  recoverTypedDataAddress,
  type Hex,
} from 'viem';

export const KEY_DOMAIN = { name: 'Farcaster KeyAdd', version: '1', chainId: 1 } as const;

export const KEY_ADD_TYPES = {
  KeyAdd: [
    { name: 'fid', type: 'uint256' },
    { name: 'key', type: 'bytes' },
    { name: 'keyType', type: 'uint32' },
    { name: 'scopes', type: 'uint32[]' },
    { name: 'ttl', type: 'uint32' },
    { name: 'nonce', type: 'uint32' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const SIGNED_KEY_REQUEST_TYPES = {
  SignedKeyRequest: [
    { name: 'requestFid', type: 'uint256' },
    { name: 'key', type: 'bytes' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const KEY_TYPE_ED25519 = 1;
/** Node maximum for the sliding expiry window. */
export const MAX_KEY_TTL_SECONDS = 90 * 24 * 60 * 60;

/** What a signer request asks the custody wallet to authorise. */
export interface KeyAddRequest {
  fid: number;
  /** Ed25519 public key, 0x-prefixed, 32 bytes. */
  key: Hex;
  scopes: number[];
  ttl: number;
  nonce: number;
  /** Farcaster-epoch seconds. */
  deadline: number;
}

export function keyAddTypedData(req: KeyAddRequest) {
  return {
    domain: KEY_DOMAIN,
    types: KEY_ADD_TYPES,
    primaryType: 'KeyAdd' as const,
    message: {
      fid: BigInt(req.fid),
      key: req.key,
      keyType: KEY_TYPE_ED25519,
      scopes: req.scopes,
      ttl: req.ttl,
      nonce: req.nonce,
      deadline: BigInt(req.deadline),
    },
  };
}

export function signedKeyRequestTypedData(req: { requestFid: number; key: Hex; deadline: number }) {
  return {
    domain: KEY_DOMAIN,
    types: SIGNED_KEY_REQUEST_TYPES,
    primaryType: 'SignedKeyRequest' as const,
    message: {
      requestFid: BigInt(req.requestFid),
      key: req.key,
      deadline: BigInt(req.deadline),
    },
  };
}

const HEX_SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

/** A 65-byte signature as hex, or null. */
export function asSignature(value: unknown): Hex | null {
  return typeof value === 'string' && HEX_SIGNATURE.test(value) ? (value as Hex) : null;
}

/** Lower-cased address that signed the `KeyAdd`, or null when unrecoverable. */
export async function recoverKeyAddSigner(req: KeyAddRequest, signature: Hex): Promise<string | null> {
  try {
    return (await recoverTypedDataAddress({ ...keyAddTypedData(req), signature })).toLowerCase();
  } catch {
    return null;
  }
}

/** Lower-cased address that signed the `SignedKeyRequest`, or null when unrecoverable. */
export async function recoverKeyRequestSigner(
  req: { requestFid: number; key: Hex; deadline: number },
  signature: Hex,
): Promise<string | null> {
  try {
    return (await recoverTypedDataAddress({ ...signedKeyRequestTypedData(req), signature })).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * `abi.encode(SignedKeyRequestMetadata)`: the struct layout of the on-chain
 * validator, which the node decodes as one dynamic tuple.
 */
export function encodeKeyRequestMetadata(meta: {
  requestFid: number;
  requestSigner: Hex;
  signature: Hex;
  deadline: number;
}): Hex {
  return encodeAbiParameters(
    [{
      type: 'tuple',
      components: [
        { name: 'requestFid', type: 'uint256' },
        { name: 'requestSigner', type: 'address' },
        { name: 'signature', type: 'bytes' },
        { name: 'deadline', type: 'uint256' },
      ],
    }],
    [{
      requestFid: BigInt(meta.requestFid),
      requestSigner: meta.requestSigner,
      signature: meta.signature,
      deadline: BigInt(meta.deadline),
    }],
  );
}
