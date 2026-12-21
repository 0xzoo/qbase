/**
 * The protocol token a mini app signs in with: a Sign-In with Ethereum
 * message naming the Farcaster FID, and the wallet's signature over it.
 *
 * The format is `@farcasterorg/quick-auth`'s (`createMessage` / `encodeToken`
 * in its `token.ts`), which is what the worker verifies with. It is rebuilt
 * here on viem, which the app already ships, because importing that package
 * in the browser drags its JWT verifier along. The verifier re-serialises the
 * message and refuses anything that is not byte-for-byte canonical, so
 * `test/routes/miniappLogin.test.ts` builds its tokens with these functions
 * and checks them against the package's own.
 *
 * No SDK and no browser globals in here: it runs in the test runtime too.
 */
import { hexToBytes } from 'viem';
import { createSiweMessage, generateSiweNonce } from 'viem/siwe';

/** Marks a protocol token; never a valid JWT, so a server taking both can tell them apart. */
export const PROTOCOL_TOKEN_PREFIX = 'hqa1.';
/** Seconds a token lives. Also the longest the verifier accepts. */
export const PROTOCOL_TOKEN_LIFETIME_S = 3600;

export interface ProtocolMessageParameters {
  /** Host the token is for, e.g. `qbase.tech`. */
  domain: string;
  /** An http(s) URI on that host. */
  uri: string;
  /** The address that will sign. */
  address: `0x${string}`;
  chainId: number;
  fid: number;
  issuedAt?: Date;
  /** Lifetime in seconds. */
  expiresIn?: number;
  nonce?: string;
}

/** The EIP-4361 message the wallet signs. */
export function protocolMessage(p: ProtocolMessageParameters): string {
  const issuedAt = p.issuedAt ?? new Date();
  const expiresIn = p.expiresIn ?? PROTOCOL_TOKEN_LIFETIME_S;
  return createSiweMessage({
    domain: p.domain,
    address: p.address,
    // Pinned by the verifier, so the token cannot be confused with any other
    // sign-in message for the same site.
    statement: `Authenticate as Farcaster FID ${p.fid}.`,
    uri: p.uri,
    version: '1',
    chainId: p.chainId,
    nonce: p.nonce ?? generateSiweNonce(),
    issuedAt,
    expirationTime: new Date(issuedAt.getTime() + expiresIn * 1000),
    resources: [`farcaster://fid/${p.fid}`],
  });
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `hqa1.<base64url(message)>.<base64url(signature)>` */
export function encodeProtocolToken(message: string, signature: `0x${string}`): string {
  return `${PROTOCOL_TOKEN_PREFIX}${base64Url(new TextEncoder().encode(message))}.${base64Url(hexToBytes(signature))}`;
}
