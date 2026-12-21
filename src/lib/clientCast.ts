/**
 * Client-side casting helpers (signerless question flow).
 *
 * Shared by CreateQueryModal (cast on create) and QuestionSlide (cast an
 * existing question). Three concerns:
 *
 *   1. Signer status — is the user's own server-side signer available? If so
 *      the server casts as the user; if not, a mini app hands the draft to
 *      its host client and the web opens qbase's own composer, which leads
 *      to /hypersnap to authorise a key.
 *   2. Miniapp composeCast + anchoring the resulting hash via
 *      POST /api/queries/:id/cast-hash.
 *   3. `composeCast`: the one way to put a draft in front of the person.
 *      qbase never sends anyone to another client's composer.
 */

import { sdk } from '@farcasterorg/miniapp-sdk';
import { openCastComposer, type CastDraft } from './castComposer';

/**
 * true = approved signer confirmed, false = confirmed none,
 * 'unknown' = could not determine (auth/network failure). Callers must treat
 * 'unknown' as "don't know", never as "no signer".
 */
export type SignerStatus = boolean | 'unknown';

/**
 * Ask the server whether the caller has an approved signer.
 * A non-OK response (401 while the token is still loading, 5xx, rate limit)
 * is 'unknown' — it must not read as "confirmed no signer".
 */
export async function fetchApprovedSignerStatus(token: string | null): Promise<SignerStatus> {
  if (!token) return 'unknown';
  try {
    const res = await fetch('/api/farcaster/signer/list', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return 'unknown';
    const data = await res.json() as { signers?: Array<{ status?: string }> };
    const signers = Array.isArray(data?.signers) ? data.signers : [];
    return signers.some((s) => s?.status === 'approved');
  } catch {
    return 'unknown';
  }
}

/**
 * Pick the cast path from a resolved signer status.
 *   - Confirmed signer → server casts as the user.
 *   - Confirmed no signer → the composer (the host's in a mini app, qbase's on the web).
 *   - Unknown → miniapp: client (composeCast always works there);
 *               web: server (it knows the truth and has its own fallbacks;
 *               a composer for a user who does have a signer would be a
 *               silent regression).
 */
export function shouldClientCast(status: SignerStatus, isMiniApp: boolean): boolean {
  if (status === true) return false;
  if (status === false) return true;
  return isMiniApp;
}

/** Plain snap URL for a question — the client-cast embed (no compact/token gate). */
/** A wave's own snap URL — answers through it are attributed to the wave. */
export function pollSnapUrl(pollId: string): string {
  return `${window.location.origin}/snap/poll/${pollId}`;
}

export function questionSnapUrl(questionId: string): string {
  return `${window.location.origin}/snap/question/${questionId}`;
}

/**
 * Open the user's composer inside the miniapp. Resolves with the cast hash,
 * or null when the user cancelled or the composer failed to open. Never
 * pass close:true — that resolves undefined and loses the hash.
 */
export async function composeCastInMiniApp(opts: {
  text: string;
  embedUrl: string;
  channelKey?: string;
}): Promise<string | null> {
  try {
    // No `close` option → Result is `{ cast: ... | null }` (close:true resolves
    // undefined and loses the hash). Loose cast: the SDK's conditional return
    // type doesn't narrow cleanly across versions.
    const result = (await sdk.actions.composeCast({
      text: opts.text,
      embeds: [opts.embedUrl],
      channelKey: opts.channelKey,
    })) as { cast?: { hash?: string } | null } | undefined;
    return result?.cast?.hash ?? null;
  } catch (err) {
    console.warn('[clientCast] composeCast failed:', err);
    return null;
  }
}

/**
 * Anchor a client-produced cast to its question (Phase 2 endpoint).
 * Non-critical: returns false on any failure instead of throwing.
 */
export async function anchorCastHash(
  questionId: string,
  castHash: string,
  token: string | null,
): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetch(`/api/queries/${questionId}/cast-hash`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ cast_hash: castHash }),
    });
    return res.ok;
  } catch (err) {
    console.warn('[clientCast] cast-hash attach failed (non-critical):', err);
    return false;
  }
}

/**
 * Put a draft in front of the person in the composer they are in: the host
 * client's inside a mini app, qbase's own on the web. Nothing is published
 * until they say so. Resolves with the cast hash in a mini app (null if
 * cancelled); on the web the composer reports through `onCast`. Pass
 * `isMiniApp` when the caller knows; otherwise the host is asked.
 */
export async function composeCast(draft: CastDraft, isMiniApp?: boolean): Promise<string | null> {
  const inHost = isMiniApp ?? await sdk.isInMiniApp().catch(() => false);
  if (inHost && draft.embedUrl) {
    const hash = await composeCastInMiniApp({ text: draft.text, embedUrl: draft.embedUrl });
    if (hash) draft.onCast?.(hash);
    return hash;
  }
  openCastComposer(draft);
  return null;
}
