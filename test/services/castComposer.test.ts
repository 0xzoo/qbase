/**
 * qbase's own composer (src/lib/castComposer.ts, composeCast in
 * src/lib/clientCast.ts): a draft is published from the person's own posting
 * key through qbase's worker, a mini app hands it to its host, and no path
 * leads to another client's composer.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

const host = vi.hoisted(() => ({ inMiniApp: false, composed: [] as unknown[], hash: '0xabc' as string | null }));
vi.mock('@farcasterorg/miniapp-sdk', () => ({
  sdk: {
    isInMiniApp: async () => host.inMiniApp,
    actions: {
      composeCast: async (options: unknown) => { host.composed.push(options); return { cast: host.hash ? { hash: host.hash } : null }; },
    },
  },
}));

import { openCastComposer, closeCastComposer, castComposerStore, publishCast } from '../../src/lib/castComposer';
import { composeCast } from '../../src/lib/clientCast';

const requests: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
let answer: () => Response = () => Response.json({ cast: { hash: '0xfeed' } });
const opened: string[] = [];

describe('qbase\'s own cast composer', () => {
  beforeEach(() => {
    requests.length = 0;
    opened.length = 0;
    host.inMiniApp = false;
    host.composed.length = 0;
    host.hash = '0xabc';
    answer = () => Response.json({ cast: { hash: '0xfeed' } });
    closeCastComposer();
    vi.stubGlobal('window', { open: (url: string) => { opened.push(url); return null; }, location: { origin: 'https://qbase.tech' } });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), auth: new Headers(init?.headers).get('Authorization'), body: JSON.parse(String(init?.body)) });
      return answer();
    });
  });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('on the web a draft opens in qbase, not in another client, and nothing is sent until asked', async () => {
    const seen: (string | undefined)[] = [];
    const stop = castComposerStore.subscribe(() => seen.push(castComposerStore.getSnapshot()?.text));
    expect(await composeCast({ text: 'What do you think?', embedUrl: 'https://qbase.tech/snap/question/q1' }, false)).toBeNull();
    expect(castComposerStore.getSnapshot()).toMatchObject({ text: 'What do you think?', embedUrl: 'https://qbase.tech/snap/question/q1' });
    expect(opened).toEqual([]);
    expect(requests).toEqual([]);
    expect(host.composed).toEqual([]);

    closeCastComposer();
    expect(castComposerStore.getSnapshot()).toBeNull();
    expect(seen).toEqual(['What do you think?', undefined]);
    stop();
  });

  it('in a mini app the host client composes, and the hash comes back', async () => {
    const got: string[] = [];
    const draft = { text: 'hello', embedUrl: 'https://qbase.tech/r/1', onCast: (h: string) => got.push(h) };
    expect(await composeCast(draft, true)).toBe('0xabc');
    expect(host.composed).toEqual([{ text: 'hello', embeds: ['https://qbase.tech/r/1'], channelKey: undefined }]);
    expect(castComposerStore.getSnapshot()).toBeNull();
    expect(got).toEqual(['0xabc']);

    // Cancelled in the host: no hash, no callback.
    host.hash = null;
    expect(await composeCast(draft, true)).toBeNull();
    expect(got).toEqual(['0xabc']);

    // Not told where it is: it asks the host.
    host.inMiniApp = true;
    host.hash = '0xdef';
    expect(await composeCast(draft)).toBe('0xdef');
    host.inMiniApp = false;
    await composeCast(draft);
    expect(castComposerStore.getSnapshot()).toBe(draft);
  });

  it('publishes from the person\'s own key through qbase, with the edited text', async () => {
    const draft = { text: 'draft', embedUrl: 'https://qbase.tech/snap/question/q1' };
    expect(await publishCast(draft, 'edited text', 'session-token')).toEqual({ ok: true, hash: '0xfeed' });
    expect(requests).toEqual([{
      url: '/api/farcaster/cast',
      auth: 'Bearer session-token',
      body: { text: 'edited text', embeds: [{ url: 'https://qbase.tech/snap/question/q1' }] },
    }]);
    // Never a bot's voice: the composer cannot ask for @polls or @4n0n.
    expect(requests[0].body).not.toHaveProperty('useAnonBot');
    expect(requests[0].body).not.toHaveProperty('usePollsBot');
  });

  it('anchors a question\'s first cast to the question', async () => {
    await publishCast({ text: 'q', embedUrl: 'https://qbase.tech/snap/question/q9', entity: { type: 'query', id: 'q9', includeSnap: true } }, 'q', 't');
    expect(requests[0].body).toMatchObject({ entityType: 'query', entityId: 'q9', includeSnap: true });
  });

  it('says when the account has nothing to cast with, instead of failing', async () => {
    answer = () => Response.json({ error: 'farcaster_required' }, { status: 409 });
    expect(await publishCast({ text: 'x' }, 'x', 't')).toMatchObject({ ok: false, needsSetup: true });
    answer = () => Response.json({ error: 'Failed to publish cast', detail: 'All cast providers failed: hypersnap: cannot publish (no signer)' }, { status: 500 });
    expect(await publishCast({ text: 'x' }, 'x', 't')).toMatchObject({ ok: false, needsSetup: true });
  });

  it('reports the other failures plainly and asks for sign-in without a session', async () => {
    expect(await publishCast({ text: 'x' }, 'x', null)).toEqual({ ok: false, message: 'Sign in to cast' });
    expect(requests).toEqual([]);
    answer = () => new Response('Too Many Requests', { status: 429 });
    expect(await publishCast({ text: 'x' }, 'x', 't')).toMatchObject({ ok: false, message: expect.stringContaining('Too many') });
    answer = () => Response.json({ error: 'Failed to publish cast', detail: 'node said no' }, { status: 500 });
    const failed = await publishCast({ text: 'x' }, 'x', 't');
    expect(failed).toMatchObject({ ok: false, message: 'The cast did not go through. Try again.' });
    expect(failed).not.toHaveProperty('needsSetup');
    answer = () => { throw new TypeError('network'); };
    expect(await publishCast({ text: 'x' }, 'x', 't')).toMatchObject({ ok: false, message: expect.stringContaining('Could not reach') });
  });
});
