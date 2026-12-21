/**
 * Links out to casts and channels. (There is no link to a composer: qbase
 * composes its own casts, lib/castComposer.ts.)
 *
 * qbase runs on Hypersnap and never sends anyone to farcaster.xyz: that
 * client stayed on Snapchain and asks its users to sign a pledge.
 *
 * Casts and channels go to Forkcaster, which shows the cast itself and hands
 * the reader on to whichever client they use. Hypersnap clients (Terminus,
 * Quilcast) open a Forkcaster link in themselves rather than in a browser,
 * provided the cast hash is the full 40 hex characters: never shorten one.
 *
 * Used by the app and the worker alike. No imports, on purpose.
 */

export const CAST_LINK_ORIGIN = 'https://forkcaster.xyz';

/** A cast, by its full hash. */
export function castUrl(hash: string): string {
  return `${CAST_LINK_ORIGIN}/~/conversations/${hash.startsWith('0x') ? hash : `0x${hash}`}`;
}

/** A channel. */
export function channelUrl(id: string): string {
  return `${CAST_LINK_ORIGIN}/~/channel/${encodeURIComponent(id)}`;
}
