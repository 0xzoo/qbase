/**
 * Give one of qbase's bot accounts (@polls, the council models, …) an Ed25519
 * signer on Hypersnap, with a gasless KEY_ADD (FIP-266). No gas, no chain, no
 * third-party signer service: the account's custody key authorises the new
 * key and the node records it.
 *
 * Runs locally. The custody key never leaves this machine; only its two
 * EIP-712 signatures are sent to the node. The script:
 *   1. derives the custody address from MNEMONIC or CUSTODY_KEY and checks
 *      the node agrees it is the custody address of FID;
 *   2. generates a fresh Ed25519 key (or takes SIGNER_KEY);
 *   3. signs SignedKeyRequest and KeyAdd, submits the KEY_ADD message;
 *   4. waits for the node to list the key;
 *   5. writes the private key to a 0600 file and prints the command that
 *      stores it as the worker secret.
 *
 * Usage:
 *   MNEMONIC="word1 ... word12" FID=3321680 SECRET_NAME=POLLS_SIGNER_KEY \
 *     npx tsx scripts/register-bot-signer.ts
 *   CUSTODY_KEY=0x... FID=1729350 SECRET_NAME=QLAUDE_SIGNER_KEY \
 *     npx tsx scripts/register-bot-signer.ts
 *
 * Env (optional):
 *   HYPERSNAP_BASE   node to register on (default https://hs1.qbase.tech)
 *   SIGNER_KEY       0x Ed25519 private key to register instead of a new one
 *   DRY_RUN=1        sign and print the request, submit nothing
 *
 * Things to know:
 *   - A gasless key lives on Hypersnap only. It is not relayed to Snapchain.
 *   - The key's window is 90 days and restarts each time the key signs a
 *     message the node merges. A bot that stays silent for 90 days loses its
 *     key and needs this script again.
 *   - Scope: write and delete casts, add and remove reactions. Nothing else.
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import type { Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import {
  makeKeyAddMessage,
  MessageType,
  getFarcasterTime,
  hexToBytes,
  bytesToHex,
} from '../worker/services/FarcasterHubWriter';
import {
  MAX_KEY_TTL_SECONDS,
  encodeKeyRequestMetadata,
  keyAddTypedData,
  signedKeyRequestTypedData,
} from '../worker/services/hypersnap/gaslessKey';

const NODE = (process.env.HYPERSNAP_BASE || 'https://hs1.qbase.tech').replace(/\/+$/, '');
const SCOPES = [MessageType.CAST_ADD, MessageType.CAST_REMOVE, MessageType.REACTION_ADD, MessageType.REACTION_REMOVE];
const REQUEST_WINDOW_SECONDS = 10 * 60;

function fail(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

async function nodeJson(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${NODE}${path}`, { headers: { accept: 'application/json' } });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function main() {
  const fid = Number(process.env.FID);
  if (!Number.isSafeInteger(fid) || fid <= 0) fail('Set FID to the bot account\'s FID.');
  const secretName = process.env.SECRET_NAME || 'BOT_SIGNER_KEY';

  const account = process.env.CUSTODY_KEY
    ? privateKeyToAccount(process.env.CUSTODY_KEY as Hex)
    : process.env.MNEMONIC
      ? mnemonicToAccount(process.env.MNEMONIC.trim())
      : fail('Set MNEMONIC or CUSTODY_KEY to the account\'s custody wallet.');
  const custody = account.address.toLowerCase();

  // 1. The node must agree this wallet is the account's custody address.
  const user = await nodeJson(`/v2/farcaster/user/bulk?fids=${fid}`);
  const nodeCustody = String(user.body?.users?.[0]?.custody_address ?? '').toLowerCase();
  if (user.status !== 200 || !nodeCustody) fail(`${NODE} has no account ${fid} (HTTP ${user.status}).`);
  if (nodeCustody !== custody) fail(`This wallet is ${custody}; the custody address of ${fid} is ${nodeCustody}.`);
  console.log(`Account ${fid} (@${user.body.users[0].username ?? '?'}) custody ${custody} ✓`);

  // 2. The key, and the account's next key-management nonce.
  const priv = process.env.SIGNER_KEY
    ? hexToBytes(process.env.SIGNER_KEY)
    : ed25519.utils.randomPrivateKey();
  const key = bytesToHex(ed25519.getPublicKey(priv)) as Hex;
  const signers = await nodeJson(`/v1/signersByFid?fid=${fid}&page_size=1`);
  if (signers.status !== 200) fail(`Could not read the signer list (HTTP ${signers.status}).`);
  const nonce = Number(signers.body?.currentUserNonce ?? 0) + 1;
  const deadline = getFarcasterTime() + REQUEST_WINDOW_SECONDS;
  const request = { fid, key, scopes: SCOPES, ttl: MAX_KEY_TTL_SECONDS, nonce, deadline };

  // 3. Two custody signatures: the account vouches for the key, and adds it.
  const requestSignature = await account.signTypedData(signedKeyRequestTypedData({ requestFid: fid, key, deadline }));
  const keyAddSignature = await account.signTypedData(keyAddTypedData(request));
  const message = makeKeyAddMessage(
    {
      key: hexToBytes(key),
      custodySignature: hexToBytes(keyAddSignature),
      deadline,
      nonce,
      metadata: hexToBytes(encodeKeyRequestMetadata({
        requestFid: fid,
        requestSigner: account.address,
        signature: requestSignature,
        deadline,
      })),
      scopes: SCOPES,
      ttl: MAX_KEY_TTL_SECONDS,
    },
    { fid, network: 1 },
    bytesToHex(priv),
  );
  console.log(`Key ${key}, nonce ${nonce}, ${message.length}-byte KEY_ADD`);

  if (process.env.DRY_RUN) {
    console.log('DRY_RUN: nothing submitted.');
    return;
  }

  const res = await fetch(`${NODE}/v1/submitMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: message,
  });
  if (!res.ok) fail(`Node refused the KEY_ADD (HTTP ${res.status}): ${(await res.text()).slice(0, 400)}`);

  // 4. Wait for the node to list it.
  let listed = false;
  for (let i = 0; i < 15 && !listed; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const check = await nodeJson(`/v1/signer?fid=${fid}&signer=${key}`);
    const onNode = check.body?.signer ?? check.body;
    listed = check.status === 200 && String(onNode?.key ?? '').toLowerCase() === key;
  }
  if (!listed) {
    console.warn('The node accepted the message but does not list the key yet. Check again before using it:');
    console.warn(`  curl '${NODE}/v1/signer?fid=${fid}&signer=${key}'`);
  } else {
    console.log(`Key is active on ${NODE} ✓`);
  }

  // 5. Hand the private key over without printing it.
  const file = join(tmpdir(), `qbase-signer-${fid}-${Date.now()}.key`);
  writeFileSync(file, bytesToHex(priv), { mode: 0o600 });
  console.log(`\nPrivate key written to ${file} (mode 600). Store it and delete the file:`);
  console.log(`  npx wrangler secret put ${secretName} < ${file} && rm ${file}`);
}

main().catch(e => fail(e instanceof Error ? e.message : String(e)));
