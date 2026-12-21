/**
 * Register Hypersnap webhooks for qbase.
 *
 * Creates two webhook subscriptions against the Hypersnap node:
 *   1. cast_created — replies to our bot FIDs (4n0n, Q)
 *   2. cast_deleted — deletions by our bot FIDs
 *
 * Requires the FID's CUSTODY wallet — either the private key OR the
 * recovery mnemonic. The custody key signs EIP-712 typed data for
 * Hypersnap management endpoints.
 *
 * The node defaults to hs1.qbase.tech; set HYPERSNAP_BASE=https://haatz.quilibrium.com
 * (or any other node) to register there instead.
 *
 * Usage (mnemonic):
 *   MNEMONIC="word1 word2 ... word12" FID=514282 npx tsx scripts/register-hypersnap-webhook.ts
 *
 * Usage (private key):
 *   CUSTODY_KEY=0x... FID=514282 npx tsx scripts/register-hypersnap-webhook.ts
 *
 * After creation, set the returned secret:
 *   wrangler secret put HYPERSNAP_WEBHOOK_SECRET
 */

import { keccak256, hexToBytes, type Hex, type Account } from 'viem';
import { privateKeyToAccount, mnemonicToAccount } from 'viem/accounts';
import { randomBytes } from 'crypto';

// Webhooks are per node: each node delivers what it sees and signs with its own
// secret. Register on every node the worker should hear from (hs1 and Haatz) by
// running this once per node with HYPERSNAP_BASE set, and append each returned
// secret to HYPERSNAP_WEBHOOK_SECRET (comma-separated). The worker dedupes the
// second delivery of a cast by hash.
const HYPERSNAP_BASE = (process.env.HYPERSNAP_BASE || 'https://hs1.qbase.tech').replace(/\/+$/, '');
const TARGET_URL = 'https://qbase.tech/webhooks/hypersnap';

// Bot FIDs we track
const ANON_FID = 514282;
const QGENT_FID = 975961;

// Oracle council is summoned by mentioning @qgent (QGENT_FID) + the word "council"
// in a reply to a question cast — see the COUNCIL branch below.

// EIP-712 domain for Hypersnap
const DOMAIN = {
  name: 'Hypersnap',
  version: '1',
  chainId: 10, // Optimism
} as const;

const TYPES = {
  HypersnapSignedOp: [
    { name: 'op', type: 'string' },
    { name: 'fid', type: 'uint64' },
    { name: 'signedAt', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'requestHash', type: 'bytes32' },
  ],
} as const;

async function main() {
  const custodyKey = process.env.CUSTODY_KEY as Hex | undefined;
  const mnemonic = process.env.MNEMONIC;
  const fid = Number(process.env.FID);

  if (!custodyKey && !mnemonic) {
    console.error('Missing CUSTODY_KEY or MNEMONIC env var');
    console.error('  MNEMONIC="word1 word2 ... word12" FID=514282 npx tsx scripts/register-hypersnap-webhook.ts');
    console.error('  CUSTODY_KEY=0x... FID=514282 npx tsx scripts/register-hypersnap-webhook.ts');
    process.exit(1);
  }
  if (!fid) {
    console.error('Missing FID env var (the FID that owns the custody wallet)');
    process.exit(1);
  }

  // Derive account from mnemonic or private key
  let account = mnemonic
    ? mnemonicToAccount(mnemonic)
    : privateKeyToAccount(custodyKey!);
  console.log(`Registering on node: ${HYPERSNAP_BASE}`);

  // The node rejects a signature from any address but the FID's custody
  // address, so settle that locally before signing anything. A phrase whose
  // first address is not the custody address may still hold it at a later
  // index (a wallet with several accounts).
  const custody = await custodyAddressOf(fid);
  if (custody && account.address.toLowerCase() !== custody) {
    let found = false;
    if (mnemonic) {
      for (let i = 1; i < 20 && !found; i++) {
        const candidate = mnemonicToAccount(mnemonic, { addressIndex: i });
        if (candidate.address.toLowerCase() === custody) {
          account = candidate;
          found = true;
          console.log(`Custody address found at address index ${i} of this phrase.`);
        }
      }
    }
    if (!found) {
      console.error(`\nThis ${mnemonic ? 'phrase' : 'key'} does not control FID ${fid}.`);
      console.error(`  FID ${fid} custody address: ${custody}`);
      console.error(`  ${mnemonic ? 'phrase derives (index 0)' : 'key address'}:  ${account.address.toLowerCase()}`);
      if (mnemonic) console.error('  Address indexes 0-19 of the phrase were checked; none match.');
      const owned = await fidOfCustody(account.address);
      console.error(owned
        ? `  That address is the custody address of FID ${owned}: rerun with FID=${owned}, or use the phrase for FID ${fid}.`
        : '  That address is not the custody address of any FID on this node.');
      process.exit(1);
    }
  }
  console.log(`Using custody address: ${account.address} for FID ${fid}`);

  // -- Oracle-council webhook (run with COUNCIL=1) --
  // Registers a cast_created subscription for casts MENTIONING @qgent (QGENT_FID).
  // A reply "@qgent council" to a question cast → delivered to /webhooks/hypersnap →
  // OracleAgent council dispatch. Mention-triggered, separate from the Q/anon *reply*
  // webhook. Its secret must be APPENDED (comma-separated) to the worker's
  // HYPERSNAP_WEBHOOK_SECRET, which already accepts multiple secrets.
  if (process.env.COUNCIL) {
    console.log('\nRegistering oracle-council cast_created webhook (mentions of @qgent)...');
    const councilBody = {
      name: 'qbase oracle council',
      url: TARGET_URL,
      description: 'Casts mentioning @qgent (FID 975961) — "@qgent council" replies summon the model council',
      subscription: {
        cast_created: {
          mentioned_fids: [QGENT_FID],
        },
      },
    };
    const councilResult = await signedRequest('POST', '/v2/farcaster/webhook/', fid, account, councilBody);
    const councilSecret = councilResult.webhook?.secrets?.[0]?.value;
    console.log(`Created: ${councilResult.webhook?.webhook_id}`);
    console.log(`Secret:  ${councilSecret}`);
    console.log('\nNext step — APPEND this secret to HYPERSNAP_WEBHOOK_SECRET (comma-separated, keep the existing one):');
    console.log('  npx wrangler secret put HYPERSNAP_WEBHOOK_SECRET --config wrangler.jsonc');
    console.log(`  # paste: <existing-secret>,${councilSecret ?? '<secret>'}`);
    return;
  }

  // -- List existing webhooks first --
  console.log('\nChecking existing webhooks...');
  const existing = await signedRequest('GET', '/v2/farcaster/webhook/list', fid, account);
  if (existing.webhooks?.length) {
    console.log(`Found ${existing.webhooks.length} existing webhook(s):`);
    for (const wh of existing.webhooks) {
      console.log(`  ${wh.webhook_id} — ${wh.title} → ${wh.target_url} (active: ${wh.active})`);
    }
    console.log('\nSkipping creation (webhooks already exist). Delete them first if you want to re-register.');
    console.log('To delete: MNEMONIC="..." FID=514282 DELETE_ID=<webhook_id> npx tsx scripts/register-hypersnap-webhook.ts');
    if (process.env.DELETE_ID) {
      console.log(`\nDeleting webhook ${process.env.DELETE_ID}...`);
      await signedRequest('DELETE', '/v2/farcaster/webhook/', fid, account, undefined, { webhook_id: process.env.DELETE_ID });
      console.log('Deleted.');
    }
    return;
  }

  // -- Register cast_created webhook --
  console.log('\nRegistering cast_created webhook...');
  const createBody = {
    name: 'qbase cast_created',
    url: TARGET_URL,
    description: 'Replies to qbase bot FIDs (4n0n, Q) — feeds answer reconciliation',
    subscription: {
      cast_created: {
        parent_author_fids: [ANON_FID, QGENT_FID],
      },
    },
  };

  const createResult = await signedRequest('POST', '/v2/farcaster/webhook/', fid, account, createBody);
  const createSecret = createResult.webhook?.secrets?.[0]?.value;
  console.log(`Created: ${createResult.webhook?.webhook_id}`);
  console.log(`Secret:  ${createSecret}`);

  // -- Register cast_deleted webhook --
  console.log('\nRegistering cast_deleted webhook...');
  const deleteBody = {
    name: 'qbase cast_deleted',
    url: TARGET_URL,
    description: 'Deletions by qbase bot FIDs — triggers re-anchor flow',
    subscription: {
      cast_deleted: {
        author_fids: [ANON_FID, QGENT_FID],
      },
    },
  };

  const deleteResult = await signedRequest('POST', '/v2/farcaster/webhook/', fid, account, deleteBody);
  const deleteSecret = deleteResult.webhook?.secrets?.[0]?.value;
  console.log(`Created: ${deleteResult.webhook?.webhook_id}`);
  console.log(`Secret:  ${deleteSecret}`);

  // -- Summary --
  console.log('\n--- Done ---');
  const newSecrets = [createSecret, deleteSecret].filter(Boolean).join(',');
  if (newSecrets) {
    // `secret put` replaces the value, and each webhook on each node has its
    // own secret: the worker needs every one of them in the list.
    console.log('\nNext step: APPEND both secrets to HYPERSNAP_WEBHOOK_SECRET (comma-separated, keep the ones already there):');
    console.log('  npx wrangler secret put HYPERSNAP_WEBHOOK_SECRET --config wrangler.jsonc');
    console.log(`  # paste: <existing-secrets>,${newSecrets}`);
  }
}

/** Lower-cased custody address of a FID, or null when the node cannot say. */
async function custodyAddressOf(fid: number): Promise<string | null> {
  try {
    const res = await fetch(`${HYPERSNAP_BASE}/v2/farcaster/user/bulk?fids=${fid}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { users?: Array<{ custody_address?: string }> };
    return data.users?.[0]?.custody_address?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** The FID an address is the custody address of (on-chain accounts only), or null. */
async function fidOfCustody(address: string): Promise<number | null> {
  try {
    const res = await fetch(`${HYPERSNAP_BASE}/v1/onChainIdRegistryEventByAddress?address=${address}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { fid?: number | string };
    const n = Number(data.fid);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function signedRequest(
  method: 'POST' | 'PUT' | 'DELETE' | 'GET',
  path: string,
  fid: number,
  account: Account,
  body?: Record<string, unknown>,
  queryParams?: Record<string, string>,
): Promise<any> {

  // Build op string from method + path
  const opMap: Record<string, string> = {
    'POST:/v2/farcaster/webhook/': 'webhook.create',
    'PUT:/v2/farcaster/webhook/': 'webhook.update',
    'DELETE:/v2/farcaster/webhook/': 'webhook.delete',
    'GET:/v2/farcaster/webhook/': 'webhook.read',
    'GET:/v2/farcaster/webhook/list': 'webhook.read',
  };
  const opKey = `${method}:${path}`;
  const op = opMap[opKey];
  if (!op) throw new Error(`Unknown op for ${opKey}`);

  // Serialize body
  const bodyStr = body ? JSON.stringify(body) : '';
  const requestHash = bodyStr
    ? keccak256(new TextEncoder().encode(bodyStr))
    : keccak256(new Uint8Array(0));

  // Nonce + timestamp
  const nonce = `0x${Buffer.from(randomBytes(32)).toString('hex')}` as Hex;
  const signedAt = BigInt(Math.floor(Date.now() / 1000));

  // Sign EIP-712
  const signature = await account.signTypedData({
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'HypersnapSignedOp',
    message: {
      op,
      fid: BigInt(fid),
      signedAt,
      nonce,
      requestHash,
    },
  });

  // Build URL
  let url = `${HYPERSNAP_BASE}${path}`;
  if (queryParams) {
    const params = new URLSearchParams(queryParams);
    url += `?${params.toString()}`;
  }

  // Build headers
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Hypersnap-Fid': String(fid),
    'X-Hypersnap-Op': op,
    'X-Hypersnap-Signed-At': String(signedAt),
    'X-Hypersnap-Nonce': nonce,
    'X-Hypersnap-Signature': signature,
  };

  console.log(`  ${method} ${url} (op=${op})`);

  const res = await fetch(url, {
    method,
    headers,
    body: bodyStr || undefined,
  });

  const text = await res.text();
  if (!res.ok) {
    console.error(`  Error ${res.status}: ${text.slice(0, 500)}`);
    throw new Error(`Hypersnap ${res.status}: ${text.slice(0, 200)}`);
  }

  return text ? JSON.parse(text) : {};
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
