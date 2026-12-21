/**
 * Browser half of a Hypersnap signer request (gasless KEY_ADD, FIP-266) and
 * of Sign in with Hypersnap.
 *
 * Two ways to produce the custody signatures, both ending in the same bytes:
 *   - a browser wallet that holds the custody key signs the typed data;
 *   - the person pastes their recovery phrase or custody private key and the
 *     signatures are made here, in this tab.
 *
 * In the second case the secret is used for the signatures below and for
 * nothing else. It is never sent anywhere, never stored, never logged:
 * `CustodySigner` exposes an address and signing functions, not the key.
 * Before anything is signed the derived address must equal the account's
 * custody address as the node reports it, so a wrong phrase stops here.
 *
 * The typed data is built in this file, from plain numbers and one public
 * key, and not taken ready-made from the server: this code only ever signs a
 * `KeyAdd` or `SignedKeyRequest` for the account the person is looking at.
 * worker/services/hypersnap/gaslessKey.ts builds the same payloads; the test
 * suite holds the two to identical signatures.
 */

import { english, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { sha256 } from '@noble/hashes/sha256';
import type { Hex } from 'viem';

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

/** What /api/hypersnap/signer/request returns. */
export interface SignerRequest {
  fid: number;
  key: Hex;
  scopes: number[];
  ttl: number;
  nonce: number;
  deadline: number;
  custodyAddress: string;
  requestFid: number;
  expiresAt: number;
}

export function keyAddTypedData(req: Pick<SignerRequest, 'fid' | 'key' | 'scopes' | 'ttl' | 'nonce' | 'deadline'>) {
  return {
    domain: KEY_DOMAIN,
    types: KEY_ADD_TYPES,
    primaryType: 'KeyAdd' as const,
    message: {
      fid: BigInt(req.fid),
      key: req.key,
      keyType: 1,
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

/** Message types a qbase signer may sign, in words. Anything else is refused before signing. */
export const SCOPE_LABELS: Record<number, string> = {
  1: 'post casts',
  2: 'delete casts',
  3: 'like and recast',
  4: 'remove likes and recasts',
};

/** The longest window the node accepts, and the most this page will sign for. */
export const MAX_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Refuse a request this page should never sign, whatever the server sent:
 * another account's, a scope beyond casts and reactions, an over-long window.
 */
export function assertSignable(req: SignerRequest, fid: number, custodyAddress: string): void {
  if (req.fid !== fid || req.requestFid !== fid) throw new Error('This request is for a different account.');
  if (req.custodyAddress.toLowerCase() !== custodyAddress.toLowerCase()) throw new Error('This request is for a different custody address.');
  if (!/^0x[0-9a-f]{64}$/.test(req.key)) throw new Error('The request carries a malformed key.');
  if (req.scopes.length === 0 || req.scopes.some(s => !(s in SCOPE_LABELS))) throw new Error('The request asks for permissions qbase does not use.');
  if (!(req.ttl > 0 && req.ttl <= MAX_TTL_SECONDS)) throw new Error('The request asks for an invalid lifetime.');
}

/** Something that can sign as the custody address. Never exposes the key. */
export interface CustodySigner {
  address: string;
  /** Where the signatures come from, for copy. */
  source: 'wallet' | 'pasted';
  signMessage(message: string): Promise<Hex>;
  signTypedData(data: ReturnType<typeof keyAddTypedData> | ReturnType<typeof signedKeyRequestTypedData>): Promise<Hex>;
}

const PRIVATE_KEY = /^(0x)?[0-9a-fA-F]{64}$/;

/** True when the text is one private key rather than a phrase. */
export function looksLikePrivateKey(text: string): boolean {
  return PRIVATE_KEY.test(text.trim());
}

/** Lower-case, single-spaced words. */
export function normalizePhrase(text: string): string {
  return text.trim().toLowerCase().split(/\s+/).join(' ');
}

/**
 * Candidate custody accounts for a pasted secret: the one account of a
 * private key, or the first addresses of a recovery phrase (the Farcaster app
 * uses the first; a wallet with several accounts may hold custody on a later
 * one). Throws on text that is neither.
 */
export function custodyCandidates(secret: string, addressCount = 10): CustodySigner[] {
  const text = secret.trim();
  if (looksLikePrivateKey(text)) {
    const key = (text.startsWith('0x') ? text : `0x${text}`) as Hex;
    return [toSigner(privateKeyToAccount(key))];
  }
  const phrase = normalizePhrase(text);
  checkPhrase(phrase);
  const out: CustodySigner[] = [];
  for (let i = 0; i < addressCount; i++) {
    out.push(toSigner(mnemonicToAccount(phrase, { addressIndex: i })));
  }
  return out;
}

/**
 * BIP-39 validation. The derivation itself accepts any words and quietly
 * yields some other wallet, so a typo has to be caught here: every word must
 * be in the list, and the phrase's built-in checksum must hold.
 */
export function checkPhrase(phrase: string): void {
  const words = phrase.split(' ');
  if (![12, 15, 18, 21, 24].includes(words.length)) {
    throw new Error('Enter a 12 or 24 word recovery phrase, or a 64-character private key.');
  }
  const indexes = words.map(w => english.indexOf(w));
  const unknown = indexes.findIndex(i => i < 0);
  // Name the position, never the word: the message may end up on screen.
  if (unknown >= 0) throw new Error(`Word ${unknown + 1} is not a recovery-phrase word. Check it for a typo.`);
  const bits = indexes.map(i => i.toString(2).padStart(11, '0')).join('');
  const entropyBits = (bits.length / 33) * 32;
  const entropy = new Uint8Array(entropyBits / 8);
  for (let i = 0; i < entropy.length; i++) entropy[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const checksum = Array.from(sha256(entropy), b => b.toString(2).padStart(8, '0')).join('').slice(0, bits.length - entropyBits);
  if (checksum !== bits.slice(entropyBits)) {
    throw new Error('This phrase does not pass its checksum: a word is wrong or out of order.');
  }
}

type LocalAccount = ReturnType<typeof privateKeyToAccount> | ReturnType<typeof mnemonicToAccount>;

function toSigner(account: LocalAccount): CustodySigner {
  return {
    address: account.address.toLowerCase(),
    source: 'pasted',
    signMessage: message => account.signMessage({ message }),
    signTypedData: data => account.signTypedData(data as Parameters<typeof account.signTypedData>[0]),
  };
}

/** The two signatures that complete a signer request. */
export async function signSignerRequest(signer: CustodySigner, req: SignerRequest): Promise<{ key: Hex; keyAddSignature: Hex; requestSignature: Hex }> {
  assertSignable(req, req.fid, signer.address);
  const requestSignature = await signer.signTypedData(signedKeyRequestTypedData({ requestFid: req.requestFid, key: req.key, deadline: req.deadline }));
  const keyAddSignature = await signer.signTypedData(keyAddTypedData(req));
  return { key: req.key, keyAddSignature, requestSignature };
}

// ---------------------------------------------------------------------------
// Browser wallet (EIP-1193), without wagmi: this page stays small.
// ---------------------------------------------------------------------------

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

/** The typed data as `eth_signTypedData_v4` wants it: explicit domain type, integers as decimal strings. */
export function toWalletJson(data: ReturnType<typeof keyAddTypedData> | ReturnType<typeof signedKeyRequestTypedData>): string {
  return JSON.stringify(
    {
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
        ],
        ...data.types,
      },
      primaryType: data.primaryType,
      domain: data.domain,
      message: data.message,
    },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
  );
}

export class WalletError extends Error {
  code: 'no_wallet' | 'cancelled' | 'failed';
  constructor(code: WalletError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

function walletError(e: unknown): WalletError {
  const code = (e as { code?: number })?.code;
  const msg = String((e as { message?: string })?.message ?? e);
  if (code === 4001 || /user (rejected|denied)|rejected the request/i.test(msg)) return new WalletError('cancelled', 'Signature cancelled.');
  return new WalletError('failed', msg);
}

/** Connect the browser wallet and sign with whichever account it selects. */
export async function walletSigner(provider: Eip1193 | undefined = (globalThis as { ethereum?: Eip1193 }).ethereum): Promise<CustodySigner> {
  if (!provider) throw new WalletError('no_wallet', 'No browser wallet found.');
  let address: string;
  try {
    const accounts = await provider.request({ method: 'eth_requestAccounts' }) as string[];
    address = String(accounts?.[0] ?? '').toLowerCase();
  } catch (e) {
    throw walletError(e);
  }
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new WalletError('failed', 'The wallet returned no account.');
  return {
    address,
    source: 'wallet',
    async signMessage(message) {
      const hex = '0x' + Array.from(new TextEncoder().encode(message), b => b.toString(16).padStart(2, '0')).join('');
      try {
        return await provider.request({ method: 'personal_sign', params: [hex, address] }) as Hex;
      } catch (e) {
        throw walletError(e);
      }
    },
    async signTypedData(data) {
      // Most wallets refuse typed data whose chainId is not the active chain.
      // The domain names Ethereum mainnet; nothing is sent to any chain.
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] }).catch(() => undefined);
      try {
        return await provider.request({ method: 'eth_signTypedData_v4', params: [address, toWalletJson(data)] }) as Hex;
      } catch (e) {
        throw walletError(e);
      }
    },
  };
}
