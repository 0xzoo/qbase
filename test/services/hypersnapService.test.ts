/**
 * HypersnapService writes — reactions ride the same /v1/submitMessage path as
 * casts (Track C card C5), and channel lookups read /v2/farcaster/channel.
 * Fetch is injected, so nothing leaves the test.
 */

import { describe, it, expect } from 'vitest';
import { HypersnapError, HypersnapService } from '../../worker/services/HypersnapService';

const SIGNER_KEY = '0x' + '22'.repeat(32);
const HASH = '0x' + 'cd'.repeat(20);

function fakeFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HypersnapService reactions', () => {
  it('publishReaction POSTs a signed message to the hub and returns its hash', async () => {
    const { impl, calls } = fakeFetch(() => json({ hash: '0xreaction' }));
    const svc = new HypersnapService({ endpoint: 'https://haatz.test', hubEndpoint: 'https://hub.test/', fetchImpl: impl });

    const result = await svc.publishReaction({
      signerKey: SIGNER_KEY, fid: 975961, type: 'like', targetHash: HASH, targetAuthorFid: 7,
    });

    expect(result.hash).toBe('0xreaction');
    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe('https://hub.test/v1/submitMessage');
    expect(calls[0].init?.method).toBe('POST');
    expect(new Headers(calls[0].init?.headers).get('content-type')).toBe('application/octet-stream');
    expect(calls[0].init?.body).toBeInstanceOf(Uint8Array);
    expect((calls[0].init?.body as Uint8Array).length).toBeGreaterThan(100);
  });

  it('falls back to the blake3 hash of our own bytes when the hub echoes none', async () => {
    const { impl } = fakeFetch(() => json({}));
    const svc = new HypersnapService({ endpoint: 'https://hub.test', fetchImpl: impl });
    const r = await svc.publishReaction({ signerKey: SIGNER_KEY, fid: 1, type: 'like', targetHash: HASH, targetAuthorFid: 2 });
    expect(r.hash).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('removeReaction resolves on 2xx and throws HypersnapError otherwise', async () => {
    const ok = fakeFetch(() => json({}));
    await expect(
      new HypersnapService({ endpoint: 'https://hub.test', fetchImpl: ok.impl })
        .removeReaction({ signerKey: SIGNER_KEY, fid: 1, type: 'like', targetHash: HASH, targetAuthorFid: 2 }),
    ).resolves.toBeUndefined();

    const bad = fakeFetch(() => new Response('invalid signer', { status: 400 }));
    const err = await new HypersnapService({ endpoint: 'https://hub.test', fetchImpl: bad.impl })
      .removeReaction({ signerKey: SIGNER_KEY, fid: 1, type: 'like', targetHash: HASH, targetAuthorFid: 2 })
      .catch(e => e);
    expect(err).toBeInstanceOf(HypersnapError);
    expect((err as HypersnapError).isSignerRevoked).toBe(true);
  });
});

describe('HypersnapService.getChannel', () => {
  it('reads /v2/farcaster/channel?id= and returns the parent_url', async () => {
    const { impl, calls } = fakeFetch(() => json({
      channel: { object: 'channel', id: 'qbase', url: 'https://warpcast.com/~/channel/qbase', name: 'qbase', parent_url: 'https://warpcast.com/~/channel/qbase' },
    }));
    const svc = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: impl });
    const ch = await svc.getChannel('qbase');
    expect(ch).toEqual({ id: 'qbase', url: 'https://warpcast.com/~/channel/qbase', parent_url: 'https://warpcast.com/~/channel/qbase', name: 'qbase' });
    expect(calls[0].url.href).toBe('https://haatz.test/v2/farcaster/channel?id=qbase');
  });

  it('returns null on 404', async () => {
    const { impl } = fakeFetch(() => new Response('not found', { status: 404 }));
    const svc = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: impl });
    expect(await svc.getChannel('nope')).toBeNull();
  });
});

describe('HypersnapService conversation reads', () => {
  // The shape hs1 and Haatz return (0.17.23): replies nested under the root
  // cast, every hash without its 0x.
  const ROOT = '3f2f477f61304c97bbea1c15779848ead9b2c1e2';
  const REPLY = 'F5FFC78F11660FF06041E94F42F96BC43DDB9643';
  const nodeConversation = {
    conversation: {
      cast: {
        hash: ROOT, text: 'question', author: { fid: 514282 }, timestamp: '2026-04-03T23:00:00.000Z',
        direct_replies: [
          { hash: REPLY, parent_hash: ROOT, text: 'an answer', author: { fid: '4294967296', username: 'native' }, timestamp: '2026-04-03T23:13:00.000Z', direct_replies: [] },
        ],
      },
    },
  };

  it('reads direct replies from under the root cast, with stored-form hashes', async () => {
    const { impl, calls } = fakeFetch(() => json(nodeConversation));
    const svc = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: impl });

    for (const replies of [await svc.getCastRepliesByParent(`0x${ROOT}`), await svc.getReplies(`0x${ROOT}`)]) {
      expect(replies).toEqual([{
        hash: `0x${REPLY.toLowerCase()}`, parent_hash: `0x${ROOT}`, parent_url: null, embeds: [],
        text: 'an answer', author: { fid: 4294967296, username: 'native' }, timestamp: '2026-04-03T23:13:00.000Z',
      }]);
    }
    expect(calls[0].url.pathname).toBe('/v2/farcaster/cast/conversation');
  });

  it('still reads a top-level replies list, and an empty or missing conversation is no replies', async () => {
    const flat = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: fakeFetch(() => json({ replies: [{ cast: { hash: '0xAB', parent_hash: '0xCD', author: { fid: 7 } } }] })).impl });
    expect((await flat.getCastRepliesByParent('0xcd')).map(r => [r.hash, r.parent_hash])).toEqual([['0xab', '0xcd']]);

    const none = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: fakeFetch(() => json({ conversation: { cast: { hash: ROOT, direct_replies: [] } } })).impl });
    expect(await none.getCastRepliesByParent(`0x${ROOT}`)).toEqual([]);

    const missing = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: fakeFetch(() => json({ message: 'Cast not found' }, 404)).impl });
    expect(await missing.getCastRepliesByParent(`0x${ROOT}`)).toEqual([]);
    expect(await missing.getCastByHash(`0x${ROOT}`)).toBeNull();
  });

  it('getCastByHash returns the hash in stored form', async () => {
    const svc = new HypersnapService({ endpoint: 'https://haatz.test', fetchImpl: fakeFetch(() => json({ cast: { hash: ROOT, text: 'q', author: { fid: 3 } } })).impl });
    expect(await svc.getCastByHash(`0x${ROOT}`)).toMatchObject({ hash: `0x${ROOT}`, parent_hash: null, author: { fid: 3 } });
  });
});
