/**
 * farcaster/ — data providers + router.
 *
 * Both providers read a Hypersnap node: its `/v2/farcaster` REST API and its
 * bare `/v1` hub API. They take an injected fetch, so every test runs against
 * canned wire payloads. The router tests pin the fill-in-order semantics
 * (later providers answer only the FIDs earlier ones missed), the address→FID
 * union, and capability skipping.
 *
 * Eagerly-rejected promises are consumed with `.catch(e => e)` rather than
 * `expect(...).rejects`: the workers pool flags the latter as unhandled.
 */

import { describe, it, expect } from 'vitest';
import { HypersnapApiError, HypersnapDataProvider } from '../../worker/services/farcaster/HypersnapDataProvider';
import { HubDataProvider } from '../../worker/services/farcaster/HubDataProvider';
import { DEFAULT_PROVIDER_ORDER, FarcasterDataRouter, initFarcasterData } from '../../worker/services/farcaster/FarcasterDataRouter';
import {
  NoProviderError,
  type FarcasterDataProvider,
  type FarcasterUser,
  type Relationship,
} from '../../worker/services/farcaster/FarcasterDataProvider';

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Fake fetch: first matching substring route wins; records every call. */
function fakeFetch(routes: Array<[string, Route]>) {
  const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
    calls.push({ url, headers });
    for (const [needle, route] of routes) {
      if (url.href.includes(needle)) return route(url, init);
    }
    return new Response(JSON.stringify({ error: 'unrouted' }), { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const NODE = 'https://node.example';
const BASE = `${NODE}/v2/farcaster`;

/** A user as the node's /v2 API returns it. `extra` adds fields the worker must not copy. */
const wireUser = (fid: number, extra: Record<string, unknown> = {}) => ({
  object: 'user', fid, username: `u${fid}`, display_name: `User ${fid}`, pfp_url: `https://pfp/${fid}`,
  custody_address: '0x' + fid.toString(16).padStart(40, '0'), registered_at: '2024-03-01T00:00:00.000Z',
  profile: { bio: { text: `bio ${fid}` } },
  follower_count: fid * 10, following_count: fid, verified_addresses: { eth_addresses: [`0xeth${fid}`], primary: { eth_address: `0xeth${fid}` } },
  ...extra,
});

const hubUserData = (fid: number, fields: Record<string, string>) => ({
  messages: Object.entries(fields).map(([type, value]) => ({ data: { type: 'MESSAGE_TYPE_USER_DATA_ADD', fid, userDataBody: { type, value } } })),
});

describe('HypersnapDataProvider', () => {
  it('getUsers batches at 100 FIDs, sends no key, and maps the wire shape', async () => {
    const { impl, calls } = fakeFetch([
      ['/user/bulk?', (url) => json({ users: url.searchParams.get('fids')!.split(',').map(f => wireUser(Number(f))) })],
    ]);
    const p = new HypersnapDataProvider({ baseUrl: `${BASE}/`, fetchImpl: impl });
    const users = await p.getUsers(Array.from({ length: 150 }, (_, i) => i + 1));

    expect(calls).toHaveLength(2);
    expect(calls[0].url.href.startsWith(`${BASE}/user/bulk?fids=`)).toBe(true);
    expect(calls[0].headers['x-api-key']).toBeUndefined();
    expect(calls[0].url.searchParams.get('fids')!.split(',')).toHaveLength(100);
    expect(calls[1].url.searchParams.get('fids')!.split(',')).toHaveLength(50);
    expect(calls[0].url.searchParams.get('viewer_fid')).toBeNull();
    expect(users).toHaveLength(150);
    expect(users.find(x => x.fid === 7)).toEqual({
      fid: 7, provider: 'hypersnap', username: 'u7', display_name: 'User 7', pfp_url: 'https://pfp/7',
      custody_address: '0x' + '7'.padStart(40, '0'), registered_at: '2024-03-01T00:00:00.000Z',
      profile: { bio: { text: 'bio 7' } }, follower_count: 70, following_count: 7,
      verified_addresses: { eth_addresses: ['0xeth7'], primary: { eth_address: '0xeth7' } },
    });
  });

  it('copies nothing the node does not own: no score, badge, subscription or viewer context', async () => {
    const { impl } = fakeFetch([['/user/bulk?', () => json({ users: [wireUser(3, {
      score: 0.99, experimental: { neynar_user_score: 0.99 }, power_badge: true,
      pro: { status: 'subscribed' }, viewer_context: { following: true, followed_by: true },
    })] })]]);
    const [u] = await new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl }).getUsers([3]);
    expect(Object.keys(u).sort()).toEqual([
      'custody_address', 'display_name', 'fid', 'follower_count', 'following_count', 'pfp_url',
      'profile', 'provider', 'registered_at', 'username', 'verified_addresses',
    ]);
  });

  it('drops the hollow record the node returns for a FID it has never seen; keeps a native account', async () => {
    // Shapes measured on hs1 0.17.23, 2026-12-21: 3400000 is past the last FID
    // the network took from Optimism; 4294967296 is the first native account.
    const { impl } = fakeFetch([['/user/bulk', () => json({ users: [
      { object: 'user', fid: 3400000, username: 'fid:3400000', custody_address: '', registered_at: '', profile: { bio: { text: '' } }, follower_count: 0, following_count: 0 },
      { object: 'user', fid: '4294967296', username: 'fid:4294967296', custody_address: '0x7f512e5395010964a57e1fcbe1dfe5a92e5cd91b', registered_at: '2026-11-14T11:52:24.000Z', follower_count: 12, following_count: 3 },
    ] })]]);
    const users = await new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl }).getUsers([3400000, 4294967296]);
    expect(users.map(u => u.fid)).toEqual([4294967296]);
    expect(users[0].username).toBeUndefined();
    expect(users[0].follower_count).toBe(12);
  });

  it('dedupes and ignores invalid FIDs', async () => {
    const { impl, calls } = fakeFetch([['/user/bulk?', (url) => json({ users: url.searchParams.get('fids')!.split(',').map(f => wireUser(Number(f))) })]]);
    const p = new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl });
    expect((await p.getUsers([3, 3, 0, -1, 4.5, 5])).map(u => u.fid)).toEqual([3, 5]);
    expect(calls).toHaveLength(1);
  });

  it('getFidsByAddresses batches at 350, lowercases, dedupes and sorts', async () => {
    const { impl, calls } = fakeFetch([
      ['/user/bulk-by-address?', (url) => {
        const addrs = url.searchParams.get('addresses')!.split(',');
        const out: Record<string, Array<{ fid: number }>> = {};
        addrs.forEach((a, i) => { out[a] = [{ fid: 1000 - (i % 5) }]; }); // collisions → dedupe
        return json(out);
      }],
    ]);
    const p = new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl });
    const addrs = Array.from({ length: 351 }, (_, i) => '0xABC' + i.toString().padStart(37, '0'));
    const fids = await p.getFidsByAddresses([...addrs, addrs[0].toLowerCase()]);
    expect(calls).toHaveLength(2);
    expect(calls[0].url.searchParams.get('addresses')!.split(',')).toHaveLength(350);
    expect(calls[0].url.searchParams.get('addresses')).toBe(calls[0].url.searchParams.get('addresses')!.toLowerCase());
    expect(fids).toEqual([996, 997, 998, 999, 1000]);
  });

  it('getUserByUsername maps 404 to null and other errors to HypersnapApiError', async () => {
    const { impl } = fakeFetch([
      ['username=ghost', () => json({ code: 'NotFound' }, 404)],
      ['username=boom', () => new Response('nope', { status: 500 })],
      ['/user/by_username?', () => json({ user: wireUser(42) })],
    ]);
    const p = new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl });
    expect(await p.getUserByUsername('ghost')).toBeNull();
    const err = await p.getUserByUsername('boom').catch(e => e);
    expect(err).toBeInstanceOf(HypersnapApiError);
    expect(err.status).toBe(500);
    expect((await p.getUserByUsername('dwr'))?.fid).toBe(42);
  });

  it('searchChannels clamps limit and getBestFriends returns FIDs', async () => {
    const { impl, calls } = fakeFetch([
      ['/channel/search?', () => json({ channels: [{ id: 'q', url: 'https://c/q', name: 'q' }] })],
      ['/user/best_friends?', () => json({ users: [{ fid: 1 }, { fid: 2 }] })],
    ]);
    const p = new HypersnapDataProvider({ baseUrl: BASE, fetchImpl: impl });
    expect(await p.searchChannels('q', 500)).toEqual([{ id: 'q', url: 'https://c/q', name: 'q' }]);
    expect(calls[0].url.searchParams.get('limit')).toBe('20');
    expect(await p.getBestFriends(9, 500)).toEqual([1, 2]);
    expect(calls[1].url.searchParams.get('limit')).toBe('50');
  });

  it('needs a base URL and reads follow edges from nowhere (the hub provider does)', () => {
    expect(() => new HypersnapDataProvider({ baseUrl: '' })).toThrow(/baseUrl is required/);
    expect((new HypersnapDataProvider({ baseUrl: BASE }) as FarcasterDataProvider).getRelationship).toBeUndefined();
  });
});

describe('HubDataProvider', () => {
  it('assembles a user from userDataByFid + verificationsByFid', async () => {
    const { impl } = fakeFetch([
      ['/v1/userDataByFid?fid=3', () => json(hubUserData(3, {
        USER_DATA_TYPE_USERNAME: 'dwr', USER_DATA_TYPE_DISPLAY: 'Dan Romero', USER_DATA_TYPE_PFP: 'https://pfp/dwr',
        USER_DATA_TYPE_BIO: 'Interested in technology', USER_DATA_PRIMARY_ADDRESS_ETHEREUM: '0x6Ce0', USER_DATA_TYPE_LOCATION: '',
      }))],
      ['/v1/verificationsByFid?fid=3', () => json({ messages: [
        { data: { type: 'MESSAGE_TYPE_VERIFICATION_ADD_ETH_ADDRESS', fid: 3, verificationAddAddressBody: { address: '0x187c', protocol: 'PROTOCOL_ETHEREUM' } } },
        { data: { type: 'MESSAGE_TYPE_VERIFICATION_ADD_ETH_ADDRESS', fid: 3, verificationAddAddressBody: { address: 'ExAqci', protocol: 'PROTOCOL_SOLANA' } } },
      ] })],
    ]);
    const p = new HubDataProvider({ hubEndpoint: 'https://hub.example/', fetchImpl: impl });
    const [u] = await p.getUsers([3]);
    expect(u).toEqual({
      fid: 3, provider: 'hub', username: 'dwr', display_name: 'Dan Romero', pfp_url: 'https://pfp/dwr',
      profile: { bio: { text: 'Interested in technology' } },
      verified_addresses: { primary: { eth_address: '0x6Ce0' }, eth_addresses: ['0x187c'], sol_addresses: ['ExAqci'] },
    });
  });

  it('omits FIDs the hub does not know and surfaces 5xx as errors', async () => {
    const { impl } = fakeFetch([
      ['fid=404', () => json({ errCode: 'not_found', details: 'no data' }, 400)],
      ['fid=500', () => new Response('boom', { status: 500 })],
      ['/v1/userDataByFid?fid=1', () => json(hubUserData(1, { USER_DATA_TYPE_USERNAME: 'one' }))],
      ['/v1/verificationsByFid?fid=1', () => json({ messages: [] })],
    ]);
    const p = new HubDataProvider({ hubEndpoint: 'https://hub.example', fetchImpl: impl });
    expect((await p.getUsers([1, 404])).map(u => u.fid)).toEqual([1]);
    expect(String(await p.getUsers([500]).catch(e => e))).toMatch(/Hub 500/);
  });

  it('getUserByUsername resolves through userNameProofByName', async () => {
    const { impl } = fakeFetch([
      ['/v1/userNameProofByName?name=dwr', () => json({ fid: 3, name: 'dwr' })],
      ['/v1/userNameProofByName?name=nobody', () => json({ errCode: 'not_found' }, 400)],
      ['/v1/userDataByFid?fid=3', () => json(hubUserData(3, { USER_DATA_TYPE_USERNAME: 'dwr' }))],
      ['/v1/verificationsByFid', () => json({ messages: [] })],
    ]);
    const p = new HubDataProvider({ hubEndpoint: 'https://hub.example', fetchImpl: impl });
    expect((await p.getUserByUsername('dwr'))?.fid).toBe(3);
    expect(await p.getUserByUsername('nobody')).toBeNull();
  });
});

/** Minimal in-memory provider for router tests. */
function stubProvider(name: string, users: Record<number, Partial<FarcasterUser>>, opts: {
  throws?: boolean;
  caps?: Partial<Pick<FarcasterDataProvider, 'getFidsByAddresses' | 'searchChannels' | 'getBestFriends' | 'getUserByUsername'>>;
} = {}): FarcasterDataProvider & { calls: number[][] } {
  const calls: number[][] = [];
  return {
    name,
    calls,
    async getUsers(fids) {
      calls.push([...fids]);
      if (opts.throws) throw new Error(`${name} down`);
      return fids.filter(f => users[f]).map(f => ({ fid: f, provider: name, ...users[f] }));
    },
    ...opts.caps,
  };
}

describe('FarcasterDataRouter', () => {
  it('later providers fill only the FIDs earlier ones missed', async () => {
    const hypersnap = stubProvider('hypersnap', { 1: { username: 'a', follower_count: 9 }, 2: { username: 'b' } });
    const hub = stubProvider('hub', { 2: { username: 'b-hub' }, 3: { username: 'c' } });
    const r = new FarcasterDataRouter([hypersnap, hub]);
    const users = await r.getUsers([1, 2, 3, 4]);
    expect(users.map(u => [u.fid, u.provider])).toEqual([[1, 'hypersnap'], [2, 'hypersnap'], [3, 'hub']]);
    expect(hub.calls).toEqual([[3, 4]]);
    expect(await r.getUser(4)).toBeNull();
  });

  it('nobody is asked for a user an earlier provider already answered', async () => {
    const hypersnap = stubProvider('hypersnap', { 1: { username: 'a' }, 2: { username: 'b' } });
    const hub = stubProvider('hub', { 1: { username: 'a-hub' } });
    await new FarcasterDataRouter([hypersnap, hub]).getUsers([1, 2]);
    expect(hub.calls).toEqual([]);
  });

  it('a throwing provider is skipped, not fatal', async () => {
    const hypersnap = stubProvider('hypersnap', { 1: { username: 'a' } }, { throws: true });
    const hub = stubProvider('hub', { 1: { username: 'a-hub', pfp_url: 'https://p/1' } });
    const r = new FarcasterDataRouter([hypersnap, hub]);
    expect((await r.getUser(1))?.provider).toBe('hub');
    expect(await r.getAvatarUrl(1)).toBe('https://p/1');
    expect(await r.getAvatarUrl(2)).toBeNull();
  });

  it('getUserByUsername comes from the first capable provider and falls through on failure', async () => {
    const hypersnap = stubProvider('hypersnap', {}, { caps: { getUserByUsername: async () => { throw new Error('v2 down'); } } });
    const hub = stubProvider('hub', {}, { caps: { getUserByUsername: async () => ({ fid: 5, provider: 'hub', username: 'e' }) } });
    expect(await new FarcasterDataRouter([hypersnap, hub]).getUserByUsername('e')).toEqual({ fid: 5, provider: 'hub', username: 'e' });
  });

  it('getFidsByAddresses is the union over capable providers and tolerates one failing', async () => {
    const a = stubProvider('a', {}, { caps: { getFidsByAddresses: async () => [1, 2] } });
    const b = stubProvider('b', {}, { caps: { getFidsByAddresses: async () => [2, 3] } });
    const broken = stubProvider('broken', {}, { caps: { getFidsByAddresses: async () => { throw new Error('down'); } } });
    const hub = stubProvider('hub', {});
    expect(await new FarcasterDataRouter([a, broken, b, hub]).getFidsByAddresses(['0xa'])).toEqual([1, 2, 3]);
    expect(await new FarcasterDataRouter([a]).getFidsByAddresses([])).toEqual([]);
    expect(String(await new FarcasterDataRouter([broken]).getFidsByAddresses(['0xa']).catch(e => e))).toMatch(/down/);
    expect(await new FarcasterDataRouter([hub]).getFidsByAddresses(['0xa']).catch(e => e)).toBeInstanceOf(NoProviderError);
  });

  it('other capabilities skip providers that lack them and fall through on failure', async () => {
    const hub = stubProvider('hub', {});
    const hypersnap = stubProvider('hypersnap', {}, { caps: {
      searchChannels: async () => { throw new Error('search down'); },
    } });
    const r = new FarcasterDataRouter([hub, hypersnap]);
    expect(await r.searchChannels('x')).toEqual([]);          // fallback when every provider fails
    expect(await r.getUserByUsername('x')).toBeNull();        // nobody implements it → fallback
    expect(await r.getBestFriends(1).catch(e => e)).toBeInstanceOf(NoProviderError);
  });
});

describe('initFarcasterData', () => {
  const env = { HUB_ENDPOINT: 'https://h', HYPERSNAP_ENDPOINT: 'https://hs' };

  it('defaults to hypersnap,hub and honours FC_DATA_PROVIDER_ORDER', () => {
    expect(DEFAULT_PROVIDER_ORDER).toBe('hypersnap,hub');
    expect(initFarcasterData(env).listProviders()).toEqual(['hypersnap', 'hub']);
    expect(initFarcasterData({ ...env, FC_DATA_PROVIDER_ORDER: 'hub, hypersnap' }).listProviders()).toEqual(['hub', 'hypersnap']);
    expect(initFarcasterData({ HUB_ENDPOINT: 'https://h' }).listProviders()).toEqual(['hypersnap', 'hub']); // one node serves both APIs
    expect(initFarcasterData({ HYPERSNAP_ENDPOINT: 'https://hs' }).listProviders()).toEqual(['hypersnap', 'hub']);
  });

  it('ignores a provider name it does not know, a retired one included', () => {
    expect(initFarcasterData({ ...env, FC_DATA_PROVIDER_ORDER: 'hypersnap,neynar,hub' }).listProviders()).toEqual(['hypersnap', 'hub']);
    expect(() => initFarcasterData({ ...env, FC_DATA_PROVIDER_ORDER: 'neynar' })).toThrow(/No Farcaster data providers/);
  });

  it('points the hypersnap provider at <HYPERSNAP_ENDPOINT>/v2/farcaster, keyless', async () => {
    const { impl, calls } = fakeFetch([['/user/bulk?', () => json({ users: [wireUser(1)] })]]);
    const r = initFarcasterData({ ...env, FC_DATA_PROVIDER_ORDER: 'hypersnap' }, { fetchImpl: impl });
    expect((await r.getUser(1))?.provider).toBe('hypersnap');
    expect(calls[0].url.href).toBe('https://hs/v2/farcaster/user/bulk?fids=1');
    expect(calls[0].headers['x-api-key']).toBeUndefined();
  });

  it('a stray third-party key in env changes nothing: every request goes to the node', async () => {
    const { impl, calls } = fakeFetch([
      ['/user/bulk?', () => json({ users: [] })],
      ['/v1/userDataByFid', () => json({ messages: [] })],
      ['/v1/verificationsByFid', () => json({ messages: [] })],
    ]);
    const r = initFarcasterData({ ...env, NEYNAR_API_KEY: 'left-over' }, { fetchImpl: impl });
    expect(await r.getUser(1)).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.url.origin === 'https://hs' || c.url.origin === 'https://h')).toBe(true);
    expect(calls.every(c => c.headers['x-api-key'] === undefined)).toBe(true);
  });

  it('throws when nothing is configured', () => {
    expect(() => initFarcasterData({})).toThrow(/No Farcaster data providers/);
  });
});

describe('getRelationship', () => {
  const linkOk = (fid: number, target: number) => json({
    data: { type: 'MESSAGE_TYPE_LINK_ADD', fid, linkBody: { type: 'follow', targetFid: target } }, hash: '0x64f4',
  });
  const linkMissing = () => json({ error: 'Failed to get link', error_detail: 'status: NotFound' }, 400);

  it('HubDataProvider reads both directions from /v1/linkById; a missing edge is false', async () => {
    const { impl, calls } = fakeFetch([
      ['/v1/linkById?fid=975961&target_fid=3&link_type=follow', () => linkOk(975961, 3)],
      ['/v1/linkById?fid=3&target_fid=975961&link_type=follow', linkMissing],
    ]);
    const p = new HubDataProvider({ hubEndpoint: 'https://hub.example', fetchImpl: impl });
    expect(await p.getRelationship(975961, 3)).toEqual({ following: true, followed_by: false });
    expect(calls.map(c => c.url.pathname + c.url.search).sort()).toEqual([
      '/v1/linkById?fid=3&target_fid=975961&link_type=follow',
      '/v1/linkById?fid=975961&target_fid=3&link_type=follow',
    ]);
  });

  it('the router takes follow edges from the hub provider and reports a failure', async () => {
    const asked: string[] = [];
    const mk = (name: string, answer: Relationship | Error): FarcasterDataProvider => ({
      name,
      getUsers: async () => [],
      getRelationship: async () => {
        asked.push(name);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    const hypersnap: FarcasterDataProvider = { name: 'hypersnap', getUsers: async () => [] };

    const r1 = await new FarcasterDataRouter([hypersnap, mk('hub', { following: true, followed_by: false })]).getRelationship(1, 2);
    expect(r1).toEqual({ following: true, followed_by: false });
    expect(asked).toEqual(['hub']);

    const down = await new FarcasterDataRouter([hypersnap, mk('hub', new Error('hub down'))]).getRelationship(1, 2).catch(e => e);
    expect(String(down.message)).toBe('hub down');

    const none = await new FarcasterDataRouter([hypersnap]).getRelationship(1, 2).catch(e => e);
    expect(none).toBeInstanceOf(NoProviderError);
  });
});
