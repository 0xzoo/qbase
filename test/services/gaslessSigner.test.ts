/**
 * User signers on Hypersnap (gasless KEY_ADD, FIP-266) and Sign in with
 * Hypersnap.
 *
 * The first suite rebuilds Hypersnap's own conformance vector
 * (farcasterorg/hypersnap tests/conformance/corpus/v1, `key_add_ed25519`)
 * byte for byte: that one equality covers the EIP-712 typed data for both
 * signatures, the ABI layout of the request metadata, the protobuf encoding,
 * the BLAKE3 hash and the envelope signature.
 *
 * The rest runs the service and the routes against a scripted node (global
 * fetch), the pool's KV and D1, and a throwaway sealing key.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import type { Hex } from 'viem';
import { makeKeyAddMessage, bytesToHex, hexToBytes, getFarcasterTime } from '../../worker/services/FarcasterHubWriter';
import {
  keyAddTypedData,
  signedKeyRequestTypedData,
  encodeKeyRequestMetadata,
  recoverKeyAddSigner,
} from '../../worker/services/hypersnap/gaslessKey';
import {
  beginSignerRequest,
  completeSignerRequest,
  signerState,
  userSignerKey,
  fidsOfCustody,
  USER_SIGNER_SCOPES,
  USER_SIGNER_TTL_SECONDS,
  type SignerRequest,
} from '../../worker/services/hypersnap/GaslessSignerService';
import { hubSignerLookup } from '../../worker/services/casting/hubSignerLookup';
import { initCastRouter } from '../../worker/services/casting/CastRouter';
import { handleHypersnapRoutes } from '../../worker/routes/hypersnap';
import { issueNonce } from '../../worker/services/accounts/SiweLogin';
import { resetHypersnapFailover } from '../../worker/services/hypersnapFailover';
import * as browserKey from '../../src/lib/hypersnapKey';

const NODE = 'https://node.test';
const b64 = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

describe('KEY_ADD wire format', () => {
  // tests/conformance/corpus/v1/manifest.json → key_add_ed25519
  const SIGNER_KEY = ('0x10' + '00'.repeat(31)) as Hex;
  const FID_CUSTODY = privateKeyToAccount(('0x' + '11'.repeat(32)) as Hex);
  const APP_CUSTODY = privateKeyToAccount(('0x' + '22'.repeat(32)) as Hex);
  const KEY = '0x69104ef20c6676aacc9e8c291800d1b7e911e20f85b4066156ea118ace44b8d7' as Hex;
  const EXPECTED =
    '0x0aa603081010d2091880b58e2d20019a0196030a2069104ef20c6676aacc9e8c291800d1b7e911e20f85b4066156ea118ace44b8d710011a411c86bd397e6e6b77fa92a419550c2a868f8665ed61af7e122f98437b536b8b6063bbe8e7752667e5d4303cd940894189d26a2208911d426bc4c0fe289019ef381c20ffc1d72f280132a002000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004d20000000000000000000000001563915e194d8cfba1943570603f7606a311550800000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000005f5e0ff0000000000000000000000000000000000000000000000000000000000000041df5cadcd4d7f585ddade01de28371dc96bfcd1c1a163c8cb82b429ed4700797963d611356be12d972dc5379ec4d7f297ab498585c832dd6ef9651921992c1b731c0000000000000000000000000000000000000000000000000000000000000038014a01011214424a282bffbf632f16c9dab34fba7df640d8b6a5180122403a1033a20947d480217b206219d4d6059d03196cae67adaf937666a5c08e98faa4ebb00ac83abc4042a3855a428861336475f47690d14f0edaf4c9bd5488400f2801322069104ef20c6676aacc9e8c291800d1b7e911e20f85b4066156ea118ace44b8d73aa603081010d2091880b58e2d20019a0196030a2069104ef20c6676aacc9e8c291800d1b7e911e20f85b4066156ea118ace44b8d710011a411c86bd397e6e6b77fa92a419550c2a868f8665ed61af7e122f98437b536b8b6063bbe8e7752667e5d4303cd940894189d26a2208911d426bc4c0fe289019ef381c20ffc1d72f280132a002000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004d20000000000000000000000001563915e194d8cfba1943570603f7606a311550800000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000005f5e0ff0000000000000000000000000000000000000000000000000000000000000041df5cadcd4d7f585ddade01de28371dc96bfcd1c1a163c8cb82b429ed4700797963d611356be12d972dc5379ec4d7f297ab498585c832dd6ef9651921992c1b731c0000000000000000000000000000000000000000000000000000000000000038014a0101';

  it("reproduces Hypersnap's key_add_ed25519 conformance vector exactly", async () => {
    const keyAdd = { fid: 1234, key: KEY, scopes: [1], ttl: 0, nonce: 1, deadline: 99_999_999 };
    const custodySignature = await FID_CUSTODY.signTypedData(keyAddTypedData(keyAdd));
    const requestSignature = await APP_CUSTODY.signTypedData(
      signedKeyRequestTypedData({ requestFid: 1234, key: KEY, deadline: 99_999_999 }),
    );
    const message = makeKeyAddMessage(
      {
        key: hexToBytes(KEY),
        custodySignature: hexToBytes(custodySignature),
        deadline: keyAdd.deadline,
        nonce: keyAdd.nonce,
        metadata: hexToBytes(encodeKeyRequestMetadata({
          requestFid: 1234,
          requestSigner: APP_CUSTODY.address,
          signature: requestSignature,
          deadline: 99_999_999,
        })),
        scopes: keyAdd.scopes,
        ttl: keyAdd.ttl,
      },
      { fid: 1234, network: 1, timestamp: 94_608_000 },
      SIGNER_KEY,
    );
    expect(bytesToHex(message)).toBe(EXPECTED);
    expect(await recoverKeyAddSigner(keyAdd, custodySignature)).toBe(FID_CUSTODY.address.toLowerCase());
  });

  it('the browser builds the same typed data as the worker', async () => {
    const req = { fid: 4_294_967_296, key: KEY, scopes: [1, 2, 3, 4], ttl: 7_776_000, nonce: 3, deadline: 185_000_000 };
    const fromWorker = await FID_CUSTODY.signTypedData(keyAddTypedData(req));
    const fromBrowser = await FID_CUSTODY.signTypedData(browserKey.keyAddTypedData(req));
    expect(fromBrowser).toBe(fromWorker);
    const reqWorker = await FID_CUSTODY.signTypedData(signedKeyRequestTypedData({ requestFid: req.fid, key: KEY, deadline: req.deadline }));
    const reqBrowser = await FID_CUSTODY.signTypedData(browserKey.signedKeyRequestTypedData({ requestFid: req.fid, key: KEY, deadline: req.deadline }));
    expect(reqBrowser).toBe(reqWorker);
  });

  it('a browser wallet signs the same payload: the v4 JSON hashes to the same digest', async () => {
    const { hashTypedData } = await import('viem');
    const req = { fid: 4_294_967_296, key: KEY, scopes: [1, 2, 3, 4], ttl: 7_776_000, nonce: 3, deadline: 185_000_000 };
    for (const data of [browserKey.keyAddTypedData(req), browserKey.signedKeyRequestTypedData({ requestFid: req.fid, key: KEY, deadline: req.deadline })]) {
      const parsed = JSON.parse(browserKey.toWalletJson(data));
      expect(parsed.types.EIP712Domain.map((f: { name: string }) => f.name)).toEqual(['name', 'version', 'chainId']);
      expect(hashTypedData(parsed)).toBe(hashTypedData(data as Parameters<typeof hashTypedData>[0]));
    }
    // And a wallet driven through EIP-1193 yields the signature a local key does.
    const provider = {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method === 'eth_requestAccounts') return [FID_CUSTODY.address];
        if (method === 'wallet_switchEthereumChain') return null;
        if (method === 'eth_signTypedData_v4') return FID_CUSTODY.signTypedData(JSON.parse(params![1] as string));
        if (method === 'personal_sign') return FID_CUSTODY.signMessage({ message: { raw: params![0] as Hex } });
        throw new Error(method);
      },
    };
    const wallet = await browserKey.walletSigner(provider);
    expect(wallet.address).toBe(FID_CUSTODY.address.toLowerCase());
    expect(await wallet.signTypedData(browserKey.keyAddTypedData(req))).toBe(await FID_CUSTODY.signTypedData(keyAddTypedData(req)));
    expect(await wallet.signMessage('hello')).toBe(await FID_CUSTODY.signMessage({ message: 'hello' }));
  });

  it('a pasted phrase or key yields custody candidates, and never signs for the wrong account', async () => {
    // The public Hardhat test phrase: account 0 and 1.
    const phrase = 'test test test test test test test test test test test junk';
    const fromPhrase = browserKey.custodyCandidates(`  ${phrase.toUpperCase()}  `);
    expect(fromPhrase.slice(0, 2).map(c => c.address)).toEqual([
      '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
      '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
    ]);
    const fromKey = browserKey.custodyCandidates('ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    expect(fromKey.map(c => c.address)).toEqual(['0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266']);
    expect(() => browserKey.custodyCandidates('not a phrase')).toThrow();
    // A typo is caught before anything is derived: the library itself would
    // accept these and hand back some other wallet.
    expect(() => browserKey.custodyCandidates('test test test test test test test test test test test test')).toThrow(/checksum/);
    expect(() => browserKey.custodyCandidates(phrase.replace('junk', 'jnuk'))).toThrow(/Word 12/);
    expect(() => browserKey.custodyCandidates(phrase.replace('junk', 'jnuk'))).not.toThrow(/jnuk/);
    // A candidate exposes an address and signing functions, nothing else.
    expect(Object.keys(fromKey[0]).sort()).toEqual(['address', 'signMessage', 'signTypedData', 'source']);

    const base = { fid: 7, requestFid: 7, key: KEY, scopes: [1, 2, 3, 4], ttl: 7_776_000, nonce: 1, deadline: 185_000_000, custodyAddress: fromKey[0].address, expiresAt: 0 };
    await expect(browserKey.signSignerRequest(fromKey[0], base)).resolves.toMatchObject({ key: KEY });
    const refusals = [
      { ...base, custodyAddress: fromPhrase[1].address },   // someone else's account
      { ...base, requestFid: 8 },                            // vouched for by another account
      { ...base, scopes: [1, 5] },                           // follows: more than qbase uses
      { ...base, scopes: [16] },                             // key management
      { ...base, ttl: 7_776_001 },                           // beyond the node's window
      { ...base, key: '0x1234' as Hex },
    ];
    for (const bad of refusals) await expect(browserKey.signSignerRequest(fromKey[0], bad)).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// A scripted node
// ---------------------------------------------------------------------------

interface FakeNode {
  custody: Map<number, string>;
  /** address → the fid that verified it (not its custody address). */
  verified: Map<string, number>;
  nonce: Map<number, number>;
  signers: Map<string, { expiresAt?: number }>;
  submitted: Uint8Array[];
  submitStatus: number;
  submitBody: string;
  /** Whether a submitted KEY_ADD becomes visible to /v1/signer. */
  mergeOnSubmit: boolean;
}

function fakeNode(): FakeNode {
  return { custody: new Map(), verified: new Map(), nonce: new Map(), signers: new Map(), submitted: [], submitStatus: 200, submitBody: '{}', mergeOnSubmit: true };
}

function installNode(node: FakeNode) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const notFound = (msg: string) => json({ error: 'x', error_detail: `status: NotFound, message: "${msg}"` }, 400);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== NODE) throw new Error(`unexpected fetch to ${url.origin}`);
    const q = url.searchParams;
    switch (url.pathname) {
      case '/v2/farcaster/user/bulk': {
        const fid = Number(q.get('fids'));
        const custody = node.custody.get(fid);
        // Hypersnap sends native FIDs as decimal strings.
        return json({ users: custody ? [{ fid: fid >= 2 ** 32 ? String(fid) : fid, username: `fid:${fid}`, custody_address: custody }] : [] });
      }
      case '/v1/signersByFid':
        return json({ signers: [], currentUserNonce: node.nonce.get(Number(q.get('fid'))) ?? 0 });
      case '/v1/signer': {
        const key = `${q.get('fid')}:${q.get('signer')}`;
        const s = node.signers.get(key);
        if (!s) return notFound('Active signer not found');
        return json({ signer: { source: 'SIGNER_SOURCE_OFFCHAIN', key: q.get('signer'), fid: q.get('fid'), ...(s.expiresAt ? { expiresAt: s.expiresAt } : {}) } });
      }
      // As the node answers (hs1 0.17.23): the holder of a custody address, or
      // the account that merely verified the address, with its own custody.
      case '/v2/farcaster/user/custody-address': {
        const asked = q.get('custody_address');
        const hit = [...node.custody].find(([fid, a]) => a === asked && fid < 2 ** 32);
        if (hit) return json({ user: { object: 'user', fid: hit[0], username: `u${hit[0]}`, custody_address: hit[1] } });
        const verifier = asked ? node.verified.get(asked) : undefined;
        if (verifier !== undefined) return json({ user: { object: 'user', fid: verifier, username: `u${verifier}`, custody_address: node.custody.get(verifier) } });
        return json({ message: 'No user found for this custody address' }, 404);
      }
      case '/v1/fidByAddress':
        throw new Error('fidByAddress takes 13 s or more for an unknown address: do not call it');
      case '/v1/nativeAccount': {
        const hit = [...node.custody].find(([fid, a]) => a === q.get('custody') && fid >= 2 ** 32);
        return hit ? json({ fid: String(hit[0]), custodyAddress: hit[1] }) : notFound('no native account');
      }
      case '/v1/submitMessage': {
        if (node.submitStatus !== 200) return new Response(node.submitBody, { status: node.submitStatus });
        const bytes = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
        node.submitted.push(bytes);
        return json({ hash: '0x' + 'ab'.repeat(20) });
      }
      default:
        return new Response('nope', { status: 404 });
    }
  });
}

const testEnv = () => ({
  DB: env.DB,
  KV_USER_PROFILES: env.KV_USER_PROFILES,
  ANSWER_KEKS: KEK,
  HYPERSNAP_ENDPOINT: NODE,
  HUB_ENDPOINT: NODE,
  HOSTNAME: 'qbase.test',
});
const KEK = b64();

/** Sign a signer request the way the browser does, and let the fake node merge the key. */
async function sign(custody: ReturnType<typeof privateKeyToAccount>, req: SignerRequest) {
  return {
    key: req.key,
    keyAddSignature: await custody.signTypedData(browserKey.keyAddTypedData(req)),
    requestSignature: await custody.signTypedData(browserKey.signedKeyRequestTypedData({ requestFid: req.requestFid, key: req.key, deadline: req.deadline })),
  };
}

let fidSeq = 4_294_970_000;

describe('GaslessSignerService', () => {
  let node: FakeNode;
  let custody: ReturnType<typeof privateKeyToAccount>;
  let fid: number;

  beforeAll(async () => {
    await env.DB.exec('DROP TABLE IF EXISTS user_signers');
    await env.DB.exec(
      "CREATE TABLE user_signers (id INTEGER PRIMARY KEY AUTOINCREMENT, fid INTEGER NOT NULL, signer_uuid TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_approval', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, provider TEXT NOT NULL DEFAULT 'neynar', sealed_key TEXT)",
    );
  });

  beforeEach(() => {
    resetHypersnapFailover();
    node = fakeNode();
    custody = privateKeyToAccount(generatePrivateKey());
    fid = fidSeq++;
    node.custody.set(fid, custody.address.toLowerCase());
    installNode(node);
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Merge whatever was last submitted: what the real node does about a second later. */
  const mergeLast = (req: SignerRequest, expiresAt?: number) => node.signers.set(`${req.fid}:${req.key}`, { expiresAt });

  it('begin returns what the custody wallet must sign, for a native account', async () => {
    node.nonce.set(fid, 4);
    const req = await beginSignerRequest(testEnv(), fid);
    expect(req).toMatchObject({
      fid,
      requestFid: fid,
      custodyAddress: custody.address.toLowerCase(),
      nonce: 5,
      scopes: [...USER_SIGNER_SCOPES],
      ttl: USER_SIGNER_TTL_SECONDS,
    });
    expect(req.key).toMatch(/^0x[0-9a-f]{64}$/);
    expect(req.deadline).toBeGreaterThan(getFarcasterTime());
    // Nothing is stored in D1 and nothing was submitted until the person signs.
    expect(node.submitted).toHaveLength(0);
    expect(await userSignerKey(testEnv(), fid)).toBeNull();
  });

  it('begin refuses an account the node does not know', async () => {
    const err = await beginSignerRequest(testEnv(), 999_999).catch(e => e);
    expect(err.code).toBe('account_not_found');
  });

  it('complete submits a KEY_ADD the node would accept and stores the sealed key', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req, Math.floor(Date.now() / 1000) + 86_400);
    const state = await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    expect(state).toMatchObject({ status: 'active', key: req.key });

    // The submitted message carries the key, signed by the key itself.
    expect(node.submitted).toHaveLength(1);
    const hex = bytesToHex(node.submitted[0]);
    expect(hex).toContain(req.key.slice(2));
    expect(hex).toContain(custody.address.toLowerCase().slice(2));

    // The row holds a sealed key, never the key itself.
    const row = await env.DB.prepare('SELECT * FROM user_signers WHERE fid = ?').bind(fid).first() as Record<string, string>;
    expect(row).toMatchObject({ provider: 'hypersnap', status: 'approved', public_key: req.key, signer_uuid: `hs:${req.key}` });
    const signer = await userSignerKey(e, fid);
    expect(signer?.fid).toBe(fid);
    expect(row.sealed_key).not.toContain(signer!.key.slice(2));

    // The stored private key is the one whose public half was registered.
    const { ed25519 } = await import('@noble/curves/ed25519');
    expect(bytesToHex(ed25519.getPublicKey(hexToBytes(signer!.key)))).toBe(req.key);
    // And the hub lookup now serves it to the cast and reaction providers.
    expect(await hubSignerLookup(fid, e)).toEqual(signer);
  });

  it('a request cannot be completed twice', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    const signed = await sign(custody, req);
    await completeSignerRequest(e, fid, signed, { confirmDelayMs: 1 });
    const again = await completeSignerRequest(e, fid, signed, { confirmDelayMs: 1 }).catch(x => x);
    expect(again.code).toBe('request_expired');
    expect(node.submitted).toHaveLength(1);
  });

  it('refuses signatures from any address but the custody address', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const err = await completeSignerRequest(e, fid, await sign(stranger, req)).catch(x => x);
    expect(err.code).toBe('not_custody_signature');

    // One good signature is not enough: the request half must be the custody's too.
    const mixed = { ...(await sign(custody, req)), requestSignature: (await sign(stranger, req)).requestSignature };
    expect((await completeSignerRequest(e, fid, mixed).catch(x => x)).code).toBe('not_custody_signature');
    expect(node.submitted).toHaveLength(0);
    expect(await userSignerKey(e, fid)).toBeNull();
  });

  it('refuses signatures over altered terms (a wider scope)', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    const widened = { ...req, scopes: [...req.scopes, 5] };
    const err = await completeSignerRequest(e, fid, await sign(custody, widened)).catch(x => x);
    expect(err.code).toBe('not_custody_signature');
  });

  it("one person's signatures do not complete another person's request", async () => {
    const e = testEnv();
    const otherFid = fidSeq++;
    const other = privateKeyToAccount(generatePrivateKey());
    node.custody.set(otherFid, other.address.toLowerCase());
    const req = await beginSignerRequest(e, fid);
    const err = await completeSignerRequest(e, otherFid, await sign(custody, req)).catch(x => x);
    expect(err.code).toBe('request_expired');
  });

  it('enforces the deadline itself, since the node does not', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    const signed = await sign(custody, req);
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    try {
      const err = await completeSignerRequest(e, fid, signed).catch(x => x);
      expect(err.code).toBe('request_expired');
    } finally {
      vi.useRealTimers();
    }
    expect(node.submitted).toHaveLength(0);
  });

  it('reports a moved nonce as a stale request, other refusals as rejected', async () => {
    const e = testEnv();
    let req = await beginSignerRequest(e, fid);
    node.submitStatus = 400;
    node.submitBody = '{"errCode":"bad_request.validation_failure","message":"invalid nonce: must be greater than stored"}';
    expect((await completeSignerRequest(e, fid, await sign(custody, req)).catch(x => x)).code).toBe('request_stale');

    req = await beginSignerRequest(e, fid);
    node.submitBody = '{"errCode":"bad_request.validation_failure","message":"invalid signature"}';
    expect((await completeSignerRequest(e, fid, await sign(custody, req)).catch(x => x)).code).toBe('node_rejected');
    expect(await userSignerKey(e, fid)).toBeNull();
  });

  it('keeps a pending row when the node accepts the message but has not merged it, and promotes it later', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    const state = await completeSignerRequest(e, fid, await sign(custody, req), { confirmAttempts: 2, confirmDelayMs: 1 });
    expect(state).toEqual({ status: 'pending', key: req.key });
    expect(await userSignerKey(e, fid)).toBeNull(); // not usable until the node lists it

    mergeLast(req);
    expect(await signerState(e, fid)).toMatchObject({ status: 'active', key: req.key });
    expect((await userSignerKey(e, fid))?.fid).toBe(fid);
  });

  it('a new signer retires the previous one and drops its sealed key', async () => {
    const e = testEnv();
    const first = await beginSignerRequest(e, fid);
    mergeLast(first);
    await completeSignerRequest(e, fid, await sign(custody, first), { confirmDelayMs: 1 });
    node.nonce.set(fid, 1);
    const second = await beginSignerRequest(e, fid);
    expect(second.nonce).toBe(2);
    mergeLast(second);
    await completeSignerRequest(e, fid, await sign(custody, second), { confirmDelayMs: 1 });

    const rows = (await env.DB.prepare('SELECT public_key, status, sealed_key FROM user_signers WHERE fid = ? ORDER BY id').bind(fid).all()).results as Array<Record<string, string | null>>;
    expect(rows).toEqual([
      { public_key: first.key, status: 'revoked', sealed_key: null },
      expect.objectContaining({ public_key: second.key, status: 'approved' }),
    ]);
    const { ed25519 } = await import('@noble/curves/ed25519');
    expect(bytesToHex(ed25519.getPublicKey(hexToBytes((await userSignerKey(e, fid))!.key)))).toBe(second.key);
  });

  it('signerState retires a key the node no longer lists', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    node.signers.clear(); // lapsed unused, or removed from another client
    expect(await signerState(e, fid)).toEqual({ status: 'none' });
    expect(await userSignerKey(e, fid)).toBeNull();
  });

  it('signerState treats an expired key as gone', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    node.signers.set(`${fid}:${req.key}`, { expiresAt: Math.floor(Date.now() / 1000) - 5 });
    expect(await signerState(e, fid)).toEqual({ status: 'none' });
  });

  it('a sealed key cannot be opened for a different account', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    const thief = fidSeq++;
    await env.DB.prepare('UPDATE user_signers SET fid = ? WHERE fid = ?').bind(thief, fid).run();
    expect(await userSignerKey(e, thief)).toBeNull();
  });

  it('fidsOfCustody finds legacy and native accounts held by one address', async () => {
    node.custody.set(777, custody.address.toLowerCase());
    expect(await fidsOfCustody(testEnv(), custody.address)).toEqual([777, fid]);
    expect(await fidsOfCustody(testEnv(), privateKeyToAccount(generatePrivateKey()).address)).toEqual([]);
  });

  it('fidsOfCustody does not list an account for an address it only verified', async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    node.custody.set(778, custody.address.toLowerCase());
    node.verified.set(wallet, 778);
    expect(await fidsOfCustody(testEnv(), wallet)).toEqual([]);
  });

  it('the cast router publishes as the person through Hypersnap, signed by their key', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    node.submitted.length = 0;

    const router = initCastRouter(e);
    expect(router.listProviders()[0]).toBe('hypersnap');
    const result = await router.publish({ fid, text: 'what should the network decide next?' }, e);
    expect(result).toMatchObject({ provider: 'hypersnap', author_fid: fid });
    expect(node.submitted).toHaveLength(1);
    // The envelope's signer field is the registered key.
    expect(bytesToHex(node.submitted[0])).toContain(req.key.slice(2));
  });

  it('a refused key is reconciled, so the next cast does not try it again', async () => {
    const e = testEnv();
    const req = await beginSignerRequest(e, fid);
    mergeLast(req);
    await completeSignerRequest(e, fid, await sign(custody, req), { confirmDelayMs: 1 });
    node.signers.clear();
    node.submitStatus = 400;
    node.submitBody = '{"errCode":"bad_request.validation_failure","message":"invalid signer"}';
    const err = await initCastRouter(e).publish({ fid, text: 'hello' }, e).catch(x => x);
    expect(String(err.message)).toContain('hypersnap');
    expect(await userSignerKey(e, fid)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

describe('Sign in with Hypersnap', () => {
  let node: FakeNode;
  let custody: ReturnType<typeof privateKeyToAccount>;
  let fid: number;

  beforeEach(() => {
    resetHypersnapFailover();
    node = fakeNode();
    custody = privateKeyToAccount(generatePrivateKey());
    fid = fidSeq++;
    node.custody.set(fid, custody.address.toLowerCase());
    installNode(node);
  });
  afterEach(() => vi.unstubAllGlobals());

  const siwe = async (account: ReturnType<typeof privateKeyToAccount>, e: ReturnType<typeof testEnv>, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) => {
    const message = createSiweMessage({
      address: account.address,
      chainId: 1,
      domain: 'qbase.test',
      nonce: await issueNonce(e),
      uri: 'https://qbase.test',
      version: '1',
      statement: 'Sign in to qbase with your Hypersnap account.',
      ...over,
    });
    return { message, signature: await account.signMessage({ message }) };
  };
  const post = (path: string, body: unknown, e: ReturnType<typeof testEnv>, token?: string) =>
    handleHypersnapRoutes(new Request(`https://qbase.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }), e);

  it('lists the accounts a custody address holds', async () => {
    const res = await handleHypersnapRoutes(new Request(`https://qbase.test/api/hypersnap/accounts?address=${custody.address}`), testEnv());
    expect(await res!.json()).toEqual({ accounts: [{ fid, native: true }] });
    const bad = await handleHypersnapRoutes(new Request('https://qbase.test/api/hypersnap/accounts?address=nope'), testEnv());
    expect(bad!.status).toBe(400);
  });

  it('refuses a signature from an address that is not the custody address of the claimed account', async () => {
    const e = testEnv();
    const stranger = privateKeyToAccount(generatePrivateKey());
    const res = await post('/api/auth/hypersnap/verify', { ...(await siwe(stranger, e)), fid }, e);
    // 503 before the account cutover has run in this database, 403 after: never a session.
    expect([403, 503]).toContain(res!.status);
    expect(await res!.json()).not.toHaveProperty('sessionToken');
  });

  it('the signer routes need a signed-in person with a linked account', async () => {
    const e = testEnv();
    expect((await post('/api/hypersnap/signer/request', {}, e))!.status).toBe(401);
    const res = await handleHypersnapRoutes(new Request('https://qbase.test/api/hypersnap/signer'), e);
    expect(res!.status).toBe(401);
  });

  it('a signed-in person requests, signs and completes a signer over the routes', async () => {
    const e = testEnv();
    const token = `hs-signer-${fid}`;
    await env.KV_USER_PROFILES.put(`session:${token}`, JSON.stringify({ fid, expiresAt: Date.now() + 3_600_000 }));

    const started = await post('/api/hypersnap/signer/request', {}, e, token);
    expect(started!.status).toBe(200);
    const { request } = await started!.json() as { request: SignerRequest };
    expect(request.fid).toBe(fid);

    node.signers.set(`${fid}:${request.key}`, {});
    const done = await post('/api/hypersnap/signer/complete', {
      key: request.key,
      keyAddSignature: await custody.signTypedData(browserKey.keyAddTypedData(request)),
      requestSignature: await custody.signTypedData(browserKey.signedKeyRequestTypedData({ requestFid: fid, key: request.key, deadline: request.deadline })),
    }, e, token);
    expect(done!.status).toBe(200);
    const body = await done!.json() as { signer: { status: string } };
    expect(body.signer.status).toBe('active');
    // The response never carries the private key.
    expect(JSON.stringify(body)).not.toContain((await userSignerKey(e, fid))!.key.slice(2));

    const status = await handleHypersnapRoutes(new Request('https://qbase.test/api/hypersnap/signer', { headers: { authorization: `Bearer ${token}` } }), e);
    expect(await status!.json()).toMatchObject({ fid, signer: { status: 'active', key: request.key } });
  });
});
