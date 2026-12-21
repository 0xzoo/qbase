/**
 * /hypersnap — connect a Hypersnap account to qbase.
 *
 * One custody signer, two ways to get it (a browser wallet, or a recovery
 * phrase / private key typed here), then:
 *   1. find the account that address is the custody address of;
 *   2. sign in (or link the account to the qbase session already open);
 *   3. authorise qbase's signer for it with a gasless KEY_ADD.
 *
 * A typed secret lives in this tab only: it is turned into signing functions
 * (src/lib/hypersnapKey.ts), the text box is emptied at once, and the signing
 * functions are dropped when the flow ends. It is not sent, stored or logged.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createSiweMessage } from 'viem/siwe';
import type { Hex } from 'viem';
import {
  MAX_TTL_SECONDS,
  SCOPE_LABELS,
  WalletError,
  custodyCandidates,
  signSignerRequest,
  walletSigner,
  type CustodySigner,
  type SignerRequest,
} from '../lib/hypersnapKey';

interface Account { fid: number; native: boolean }
interface Found { signer: CustodySigner; accounts: Account[] }

type Step =
  | { name: 'start' }
  | { name: 'looking' }
  | { name: 'choose'; found: Found }
  | { name: 'confirm'; signer: CustodySigner; account: Account }
  | { name: 'working'; label: string }
  | { name: 'done'; fid: number; token: string | null };

const ERRORS: Record<string, string> = {
  not_custody_address: 'That address is not the custody address of this account.',
  not_custody_signature: 'The signatures did not come from this account’s custody address.',
  account_not_found: 'The node does not know this account.',
  request_expired: 'That took too long and the request expired. Start again.',
  request_stale: 'Another key was added to this account in the meantime. Start again.',
  node_rejected: 'The Hypersnap node refused the key. Start again; if it repeats, tell us.',
  node_unavailable: 'The Hypersnap node is not answering right now. Try again in a minute.',
  signers_unavailable: 'Signers are not switched on yet. Try again later.',
  accounts_not_ready: 'Sign-in is not available right now.',
  nonce_expired: 'The sign-in request expired. Start again.',
  bad_signature: 'The sign-in signature did not verify.',
  farcaster_required: 'This qbase account has no Hypersnap account linked.',
};
const explain = (code: string | undefined, fallback: string) => (code && ERRORS[code]) || fallback;

class ApiError extends Error {
  code?: string;
  status: number;
  constructor(status: number, code?: string) {
    super(code ?? `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  const res = await fetch(path, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: 'omit',
    cache: 'no-store',
  });
  const json = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok) throw new ApiError(res.status, json?.error);
  return json as T;
}

/** The qbase session already open in this browser, if any. */
function existingSession(): string | null {
  try {
    const raw = localStorage.getItem('fc_user');
    const token = raw ? (JSON.parse(raw) as { sessionToken?: unknown }).sessionToken : null;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

async function accountsOf(address: string): Promise<Account[]> {
  return (await api<{ accounts: Account[] }>(`/api/hypersnap/accounts?address=${address}`)).accounts;
}

/** Prove custody with a SIWE message; returns a session, or links the account to `linkTo`. */
async function proveCustody(signer: CustodySigner, fid: number, linkTo?: string): Promise<{ sessionToken?: string }> {
  const { nonce } = await api<{ nonce: string }>('/api/auth/siwe/nonce');
  const message = createSiweMessage({
    address: signer.address as Hex,
    chainId: 1,
    domain: window.location.host,
    uri: window.location.origin,
    version: '1',
    nonce,
    statement: `Sign in to qbase with Hypersnap account ${fid}.`,
    issuedAt: new Date(),
    expirationTime: new Date(Date.now() + 5 * 60_000),
  });
  const signature = await signer.signMessage(message);
  return api('/api/auth/hypersnap/verify', { body: { message, signature, fid, ...(linkTo ? { link: true } : {}) }, token: linkTo });
}

const short = (hex: string) => `${hex.slice(0, 8)}…${hex.slice(-6)}`;
const days = (seconds: number) => Math.round(seconds / 86_400);

export function HypersnapConnect() {
  const [step, setStep] = useState<Step>({ name: 'start' });
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const [reveal, setReveal] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const fail = useCallback((e: unknown) => {
    if (!alive.current) return;
    const message = e instanceof ApiError ? explain(e.code, 'Something went wrong. Start again.')
      : e instanceof WalletError && e.code === 'no_wallet' ? 'No browser wallet found. Use a browser with a wallet extension, or type the recovery phrase below.'
      : e instanceof Error ? e.message : 'Something went wrong. Start again.';
    setError(message);
    setStep({ name: 'start' });
  }, []);

  /** Find the account(s) behind the first candidate address that has any. */
  const locate = useCallback(async (candidates: CustodySigner[]) => {
    setError(null);
    setStep({ name: 'looking' });
    try {
      for (const signer of candidates) {
        const accounts = await accountsOf(signer.address);
        if (accounts.length === 0) continue;
        if (!alive.current) return;
        setStep(accounts.length === 1 ? { name: 'confirm', signer, account: accounts[0] } : { name: 'choose', found: { signer, accounts } });
        return;
      }
      const first = candidates[0];
      throw new Error(first.source === 'wallet'
        ? `The wallet account ${short(first.address)} is not the custody address of any Hypersnap account. Switch to the account that holds it and try again.`
        : candidates.length > 1
          ? `No Hypersnap account is held by this phrase (checked its first ${candidates.length} addresses, starting ${short(first.address)}). It may be the phrase of a different wallet.`
          : `No Hypersnap account is held by this key (address ${short(first.address)}).`);
    } catch (e) {
      fail(e);
    }
  }, [fail]);

  const continueWithWallet = useCallback(async () => {
    try {
      await locate([await walletSigner()]);
    } catch (e) {
      fail(e);
    }
  }, [locate, fail]);

  const continueWithPasted = useCallback(async () => {
    let candidates: CustodySigner[];
    try {
      candidates = custodyCandidates(secret);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That is not a recovery phrase or a private key.');
      return;
    }
    // The text has done its job: from here on only signing functions exist.
    setSecret('');
    setReveal(false);
    await locate(candidates);
  }, [secret, locate]);

  const authorise = useCallback(async (signer: CustodySigner, account: Account) => {
    const { fid } = account;
    const say = (label: string) => { if (alive.current) setStep({ name: 'working', label }); };
    const prompt = signer.source === 'wallet' ? ' Confirm in your wallet.' : '';
    try {
      // 1. A session for this account: reuse the open one, link to it, or sign in.
      say('Checking your qbase session…');
      let token = existingSession();
      let adopt = false;
      if (token) {
        try {
          const mine = await api<{ fid: number }>('/api/hypersnap/signer', { token });
          if (mine.fid !== fid) token = null;
        } catch (e) {
          if (e instanceof ApiError && e.code === 'farcaster_required') {
            say(`Linking the account to your qbase account…${prompt}`);
            // Refused (the account already has its own qbase account, say):
            // sign in as that account instead. A cancelled signature stops here.
            await proveCustody(signer, fid, token).catch(err => {
              if (!(err instanceof ApiError)) throw err;
              token = null;
            });
          } else {
            token = null;
          }
        }
      }
      if (!token) {
        say(`Signing you in…${prompt}`);
        const session = await proveCustody(signer, fid);
        if (!session.sessionToken) throw new Error('Sign-in did not return a session.');
        token = session.sessionToken;
        adopt = true;
      }

      // 2. The signer.
      say('Preparing the key…');
      const { request } = await api<{ request: SignerRequest }>('/api/hypersnap/signer/request', { body: {}, token });
      say(`Authorising the key…${signer.source === 'wallet' ? ' Two confirmations in your wallet.' : ''}`);
      const signed = await signSignerRequest(signer, request);
      say('Registering the key on Hypersnap…');
      let { signer: state } = await api<{ signer: { status: string } }>('/api/hypersnap/signer/complete', { body: signed, token });
      for (let i = 0; i < 8 && state.status === 'pending'; i++) {
        await new Promise(r => setTimeout(r, 1500));
        state = (await api<{ signer: { status: string } }>('/api/hypersnap/signer', { token })).signer;
      }
      if (state.status !== 'active') throw new Error('The node accepted the key but has not listed it yet. Reload this page in a minute to check.');
      if (alive.current) setStep({ name: 'done', fid, token: adopt ? token : null });
    } catch (e) {
      fail(e);
    }
  }, [fail]);

  // Hand the session to the app the way the World ID return does.
  const finish = useCallback((token: string | null) => {
    window.location.assign(token ? `/#qbase_session=${encodeURIComponent(token)}` : '/');
  }, []);

  return (
    <main className="hs-page">
      <div className="hs-card">
        <img src="/qbase.svg" alt="qbase" className="hs-logo" />
        <h1 className="hs-title">Connect your Hypersnap account</h1>

        {error && <p className="hs-error" role="alert">{error}</p>}

        {step.name === 'start' && (
          <>
            <p className="hs-lede">
              Your public questions and answers on qbase are casts from your own account.
              To post them, qbase needs a key that your account’s custody wallet approves once.
            </p>

            <section className="hs-section">
              <h2>With a browser wallet</h2>
              <p>If the wallet that owns your account is in this browser, it signs the approval. Nothing is typed here.</p>
              <button type="button" className="hs-button" onClick={continueWithWallet}>Connect wallet</button>
            </section>

            <section className="hs-section">
              <h2>With your recovery phrase</h2>
              <p>
                The Farcaster app shows it under Settings → Advanced → Recovery phrase.
                It is used in this tab to sign the approval and then discarded. It is never sent to qbase or anywhere else.
              </p>
              {!pasteOpen ? (
                <button type="button" className="hs-button is-quiet" onClick={() => setPasteOpen(true)}>Type or paste the phrase</button>
              ) : (
                <form onSubmit={e => { e.preventDefault(); void continueWithPasted(); }}>
                  <textarea
                    className={`hs-secret${reveal ? '' : ' is-hidden'}`}
                    value={secret}
                    onChange={e => setSecret(e.target.value)}
                    placeholder="12 or 24 words, or a private key"
                    aria-label="Recovery phrase or private key"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-1p-ignore
                    data-lpignore="true"
                  />
                  <div className="hs-row">
                    <button type="button" className="hs-link" onClick={() => setReveal(r => !r)}>{reveal ? 'Hide' : 'Show'} what I typed</button>
                    <button type="button" className="hs-link" onClick={() => { setSecret(''); setPasteOpen(false); setReveal(false); }}>Cancel</button>
                  </div>
                  <button type="submit" className="hs-button" disabled={!secret.trim()}>Continue</button>
                </form>
              )}
            </section>
          </>
        )}

        {step.name === 'looking' && <p className="hs-status" role="status">Looking up the account…</p>}

        {step.name === 'choose' && (
          <>
            <p className="hs-lede">This address holds more than one account. Which one do you want to use on qbase?</p>
            {step.found.accounts.map(a => (
              <button key={a.fid} type="button" className="hs-choice" onClick={() => setStep({ name: 'confirm', signer: step.found.signer, account: a })}>
                <span>Account {a.fid}</span>
                <span>{a.native ? 'Hypersnap' : 'Farcaster'}</span>
              </button>
            ))}
          </>
        )}

        {step.name === 'confirm' && (
          <>
            <p className="hs-lede">
              {step.signer.source === 'wallet'
                ? 'Your wallet will ask you to confirm up to three signatures. None of them is a transaction and none costs anything.'
                : 'It matched this account. Approving creates the key and signs you in.'}
            </p>
            <ul className="hs-facts">
              <li><span>Account</span><span>{step.account.fid}{step.account.native ? ' (Hypersnap)' : ''}</span></li>
              <li><span>Custody address</span><span className="hs-mono">{short(step.signer.address)}</span></li>
              <li><span>The key may</span><span>{Object.values(SCOPE_LABELS).join(', ')}</span></li>
              <li><span>The key may not</span><span>follow, edit your profile, add or remove keys, move your account</span></li>
              <li><span>Lasts</span><span>while you use it; lapses after {days(MAX_TTL_SECONDS)} days unused</span></li>
            </ul>
            <button type="button" className="hs-button" onClick={() => void authorise(step.signer, step.account)}>Approve</button>
            <p className="hs-note">qbase holds the key, encrypted, and uses it only when you publish or react. You can remove it from any Hypersnap client.</p>
            <p className="hs-note"><button type="button" className="hs-link" onClick={() => setStep({ name: 'start' })}>Use a different account</button></p>
          </>
        )}

        {step.name === 'working' && <p className="hs-status" role="status">{step.label}</p>}

        {step.name === 'done' && (
          <>
            <p className="hs-lede">Account {step.fid} is connected. Public questions and answers you post on qbase are now cast from it.</p>
            <button type="button" className="hs-button" onClick={() => finish(step.token)}>Go to qbase</button>
          </>
        )}
      </div>
    </main>
  );
}
