/**
 * Who tapped a snap (worker/services/snapCompat.ts): the envelope's signature
 * is checked here and the key is looked up on our own Hypersnap node, so a
 * gasless key (what Hypersnap clients sign with, and the only kind an account
 * made on Hypersnap has) counts, and no hub Farcaster runs is asked.
 *
 * Real ed25519 signatures; the node is a scripted fetch that throws for any
 * other host.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { parseSnapRequestCompat, verifySnapSigner } from '../../worker/services/snapCompat';
import { resetHypersnapFailover } from '../../worker/services/hypersnapFailover';

const NODE = 'https://node.test';
const BACKUP = 'https://backup.test';
const ORIGIN = 'https://qbase.tech';
const env = { HYPERSNAP_ENDPOINT: NODE, HUB_ENDPOINT: NODE, HYPERSNAP_FALLBACK_ENDPOINTS: BACKUP };

const LEGACY_FID = 424_501;
const NATIVE_FID = 4_294_968_333;

const hex = (b: Uint8Array) => `0x${Array.from(b, x => x.toString(16).padStart(2, '0')).join('')}`;
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const text = (s: string) => new TextEncoder().encode(s);

function appKey() {
  const secret = ed25519.utils.randomPrivateKey();
  return { secret, key: hex(ed25519.getPublicKey(secret)) };
}
const onChainKey = appKey();
const gaslessKey = appKey();
const nativeKey = appKey();
const lapsedKey = appKey();
const unknownKey = appKey();

/** fid → key → the signer record the node holds. */
const held = new Map<string, Record<string, unknown>>([
  [`${LEGACY_FID}:${onChainKey.key}`, { source: 'SIGNER_SOURCE_ONCHAIN', key: onChainKey.key, keyType: 1, fid: LEGACY_FID, addedAt: 1_699_395_643 }],
  [`${LEGACY_FID}:${gaslessKey.key}`, { source: 'SIGNER_SOURCE_OFFCHAIN', key: gaslessKey.key, keyType: 1, fid: LEGACY_FID, expiresAt: Math.floor(Date.now() / 1000) + 86_400, scopes: ['MESSAGE_TYPE_CAST_ADD'] }],
  // A native account's fid comes back as a string.
  [`${NATIVE_FID}:${nativeKey.key}`, { source: 'SIGNER_SOURCE_OFFCHAIN', key: nativeKey.key, keyType: 1, fid: String(NATIVE_FID), expiresAt: Math.floor(Date.now() / 1000) + 86_400 }],
  [`${LEGACY_FID}:${lapsedKey.key}`, { source: 'SIGNER_SOURCE_OFFCHAIN', key: lapsedKey.key, keyType: 1, fid: LEGACY_FID, expiresAt: Math.floor(Date.now() / 1000) - 60 }],
]);

let nodeDown: false | 'primary' | 'all' = false;
const asked: string[] = [];

/** A snap envelope, signed the way a client signs one. */
function envelope(who: { secret: Uint8Array; key: string }, fid: number, payload: Record<string, unknown>, over: { type?: string; compact?: boolean } = {}) {
  const header = b64url(text(JSON.stringify({ fid, type: over.type ?? 'app_key', key: who.key })));
  const body = b64url(text(JSON.stringify(payload)));
  const signature = b64url(ed25519.sign(text(`${header}.${body}`), who.secret));
  return over.compact ? `${header}.${body}.${signature}` : JSON.stringify({ header, payload: body, signature });
}
const now = () => Math.floor(Date.now() / 1000);
const tap = (fid: number, over: Record<string, unknown> = {}) => ({ user: { fid }, inputs: { choice: 'b' }, timestamp: now(), audience: ORIGIN, surface: { type: 'standalone' }, ...over });
const post = (body: string) => parseSnapRequestCompat(new Request(`${ORIGIN}/snap/values`, { method: 'POST', body }), env);

describe('snap requests: who signed, by our node', () => {
  beforeAll(() => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== NODE && url.origin !== BACKUP) throw new Error(`unexpected fetch to ${url.origin}`);
      asked.push(`${url.origin}${url.pathname}`);
      if (nodeDown === 'all' || (nodeDown === 'primary' && url.origin === NODE)) return new Response('down', { status: 503 });
      if (url.pathname !== '/v1/signer') return new Response('nope', { status: 404 });
      const signer = held.get(`${url.searchParams.get('fid')}:${url.searchParams.get('signer')}`);
      return signer ? Response.json({ signer }) : Response.json({ error: 'Failed to get signer', error_detail: 'Active signer not found' }, { status: 400 });
    });
  });
  beforeEach(() => { asked.length = 0; nodeDown = false; resetHypersnapFailover(); });
  afterAll(() => { vi.unstubAllGlobals(); resetHypersnapFailover(); });

  it('accepts a tap signed by an on-chain key and by a gasless key, asking only our node', async () => {
    for (const who of [onChainKey, gaslessKey]) {
      const parsed = await post(envelope(who, LEGACY_FID, tap(LEGACY_FID)));
      expect(parsed).toMatchObject({ success: true, action: { type: 'post', user: { fid: LEGACY_FID }, inputs: { choice: 'b' } } });
    }
    expect(asked).toEqual([`${NODE}/v1/signer`, `${NODE}/v1/signer`]);
  });

  it('accepts an account made on Hypersnap, which has only gasless keys', async () => {
    expect(await verifySnapSigner(envelope(nativeKey, NATIVE_FID, tap(NATIVE_FID)), env)).toEqual({ ok: true, fid: NATIVE_FID });
    // Whether the package's schema takes so large a fid or the legacy shim does, the fid is the signer's.
    const parsed = await post(envelope(nativeKey, NATIVE_FID, tap(NATIVE_FID)));
    expect(parsed).toMatchObject({ success: true, action: { type: 'post', user: { fid: NATIVE_FID } } });
  });

  it('takes the viewer of a GET from the signed header, in compact form', async () => {
    const { inputs: _inputs, ...view } = tap(LEGACY_FID);
    const request = new Request(`${ORIGIN}/snap/values`, { headers: { 'X-Snap-Payload': envelope(gaslessKey, LEGACY_FID, view, { compact: true }) } });
    expect(await parseSnapRequestCompat(request, env)).toMatchObject({ success: true, action: { type: 'get', user: { fid: LEGACY_FID } } });

    // No header: an anonymous view, and nobody is asked anything.
    asked.length = 0;
    expect(await parseSnapRequestCompat(new Request(`${ORIGIN}/snap/values`), env)).toEqual({ success: true, action: { type: 'get' } });
    expect(asked).toEqual([]);
  });

  it('refuses a key the account does not hold, a lapsed key, and another account\'s key', async () => {
    expect(await post(envelope(unknownKey, LEGACY_FID, tap(LEGACY_FID)))).toMatchObject({ success: false, error: { type: 'signature' } });
    expect(await post(envelope(lapsedKey, LEGACY_FID, tap(LEGACY_FID)))).toMatchObject({ success: false, error: { type: 'signature', message: 'signer key has expired' } });
    // A real key of one account, naming another in the header.
    expect(await post(envelope(nativeKey, LEGACY_FID, tap(LEGACY_FID)))).toMatchObject({ success: false, error: { type: 'signature' } });
  });

  it('refuses a forged signature without asking the node, and an envelope not signed by an app key', async () => {
    const good = JSON.parse(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID))) as { header: string; payload: string; signature: string };
    const other = JSON.parse(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID, { inputs: { choice: 'a' } }))) as { payload: string };
    // The payload swapped under a signature made for another.
    expect(await post(JSON.stringify({ ...good, payload: other.payload }))).toMatchObject({ success: false, error: { type: 'signature', message: 'invalid signature' } });
    // The right account's key in the header, signed with a different one.
    const header = b64url(text(JSON.stringify({ fid: LEGACY_FID, type: 'app_key', key: gaslessKey.key })));
    const signature = b64url(ed25519.sign(text(`${header}.${good.payload}`), unknownKey.secret));
    expect(await post(JSON.stringify({ header, payload: good.payload, signature }))).toMatchObject({ success: false, error: { type: 'signature' } });
    expect(await post(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID), { type: 'custody' }))).toMatchObject({ success: false, error: { type: 'signature' } });
    expect(asked).toEqual([]);
  });

  it('refuses a payload that names someone other than the signer', async () => {
    const parsed = await post(envelope(gaslessKey, LEGACY_FID, tap(NATIVE_FID)));
    expect(parsed.success).toBe(false);
    // Nor does the legacy shim hand out the claimed identity.
    const legacy = await post(envelope(gaslessKey, LEGACY_FID, { fid: NATIVE_FID, button_index: 1, timestamp: now() }));
    expect(legacy).toMatchObject({ success: true, action: { user: { fid: LEGACY_FID } } });
  });

  it('still applies the package\'s own checks: a stale tap and one made for another site are refused', async () => {
    // Neither falls through to the legacy shim: that is for payloads of the old shape only.
    expect(await post(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID, { audience: 'https://evil.example' })))).toMatchObject({ success: false, error: { type: 'origin_mismatch' } });
    expect(await post(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID, { timestamp: now() - 3600 })))).toMatchObject({ success: false, error: { type: 'replay' } });
  });

  it('refuses, rather than trusts, when no node can be asked; and fails over when one can', async () => {
    nodeDown = 'all';
    expect(await verifySnapSigner(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID)), env)).toEqual({ ok: false, message: 'node unavailable', unavailable: true });
    expect((await post(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID)))).success).toBe(false);

    resetHypersnapFailover();
    nodeDown = 'primary';
    asked.length = 0;
    expect((await post(envelope(gaslessKey, LEGACY_FID, tap(LEGACY_FID)))).success).toBe(true);
    expect(asked.some(u => u.startsWith(BACKUP))).toBe(true);
  });

  it('local dev switch: SNAP_SKIP_JFS trusts the claim and asks nobody', async () => {
    const parsed = await parseSnapRequestCompat(new Request(`${ORIGIN}/snap/values`, { method: 'POST', body: envelope(unknownKey, LEGACY_FID, tap(LEGACY_FID)) }), { ...env, SNAP_SKIP_JFS: '1' });
    expect(parsed).toMatchObject({ success: true, action: { user: { fid: LEGACY_FID } } });
    expect(asked).toEqual([]);
  });
});
