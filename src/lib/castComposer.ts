/**
 * qbase's own cast composer, as a thing any part of the app can open.
 *
 * qbase is a client: on the web a cast is written here and published by the
 * person's own posting key (the one they authorise at /hypersnap), never
 * handed to another client's composer. `openCastComposer` puts a draft in
 * front of the person (components/CastComposer.tsx, mounted once in App);
 * nothing is published until they press Cast.
 *
 * In a mini app the host client is the composer (`sdk.actions.composeCast`):
 * the person is already inside their client. `composeCast` in clientCast.ts
 * picks between the two.
 */

import { isFarcasterRequiredBody } from './farcasterRequired';

export interface CastDraft {
  text: string;
  /** A link to attach (a question's snap, a results page). */
  embedUrl?: string;
  /** The question this cast is the first cast of: the server anchors the cast to it. */
  entity?: { type: 'query'; id: string; includeSnap?: boolean };
  /** Called with the cast's hash once it is published. */
  onCast?: (hash: string) => void;
}

let current: CastDraft | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

export function openCastComposer(draft: CastDraft): void {
  current = draft;
  emit();
}

export function closeCastComposer(): void {
  if (!current) return;
  current = null;
  emit();
}

/** For `useSyncExternalStore`. */
export const castComposerStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: (): CastDraft | null => current,
};

export type CastOutcome =
  | { ok: true; hash: string }
  /** `needsSetup`: the account has no Hypersnap identity or posting key qbase can use. */
  | { ok: false; needsSetup?: boolean; message: string };

/** Publish a draft from the signed-in person's own posting key. */
export async function publishCast(draft: CastDraft, text: string, token: string | null): Promise<CastOutcome> {
  if (!token) return { ok: false, message: 'Sign in to cast' };
  let res: Response;
  try {
    res = await fetch('/api/farcaster/cast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text,
        embeds: draft.embedUrl ? [{ url: draft.embedUrl }] : [],
        ...(draft.entity ? { entityType: draft.entity.type, entityId: draft.entity.id, includeSnap: !!draft.entity.includeSnap } : {}),
      }),
    });
  } catch {
    return { ok: false, message: 'Could not reach qbase. Check your connection and try again.' };
  }
  const body = await res.json().catch(() => ({})) as { cast?: { hash?: string }; error?: string; detail?: string };
  if (res.ok && typeof body.cast?.hash === 'string') return { ok: true, hash: body.cast.hash };
  if (isFarcasterRequiredBody(res.status, body)) return { ok: false, needsSetup: true, message: 'This account has no Hypersnap identity yet' };
  // The router's own words when the account has no key qbase can post with.
  if (/no signer/i.test(`${body.detail ?? ''}`)) return { ok: false, needsSetup: true, message: 'This account has no posting key yet' };
  if (res.status === 401) return { ok: false, message: 'Sign in to cast' };
  if (res.status === 429) return { ok: false, message: 'Too many casts just now. Try again in a minute.' };
  return { ok: false, message: 'The cast did not go through. Try again.' };
}
