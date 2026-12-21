import React, { useState, useEffect, useCallback } from 'react';
import { X, Link as LinkIcon } from 'lucide-react';
import { sdk } from '@farcasterorg/miniapp-sdk';
import { useAuth } from '../context/AuthContext';
import './SignerBanner.css';

const DISMISSED_KEY = 'qbase_signer_banner_dismissed';
const POLL_INTERVAL = 3000;
const POLL_TIMEOUT = 120_000;

const SignerBanner: React.FC = () => {
  const { isAuthenticated, getAuthToken, isMiniApp, fid } = useAuth();
  const [dismissed, setDismissed] = useState(() =>
    sessionStorage.getItem(DISMISSED_KEY) === '1'
  );
  const [hasApprovedSigner, setHasApprovedSigner] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);

  // Does this account already have a signer qbase can post with?
  useEffect(() => {
    if (!isAuthenticated) { setIsLoading(false); return; }
    const token = getAuthToken();
    // Signed in but the session token has not landed yet (Farcaster web
    // sign-in sets the profile first): wait for it instead of a 401.
    if (!token) return;
    fetch('/api/farcaster/signer/list', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json())
      .then(data => {
        const signers = (data as { signers?: { status: string }[] }).signers || [];
        setHasApprovedSigner(signers.some(s => s.status === 'approved'));
      })
      .catch(() => {})
      .finally(() => setIsLoading(false));
  }, [isAuthenticated, getAuthToken]);

  /**
   * The signer is authorised on /hypersnap: its own page, loaded in full so
   * its Content-Security-Policy applies (a client-side route change would
   * keep this document's). On the web that is a plain navigation. A mini app
   * cannot sign there, so it opens the page in the browser and waits here for
   * the signer to appear on the account.
   */
  const handleConnect = useCallback(async () => {
    const connectUrl = `${window.location.origin}/hypersnap`;
    if (!isMiniApp) {
      window.location.assign(connectUrl);
      return;
    }
    setConnecting(true);
    await sdk.actions.openUrl(connectUrl);

    const token = getAuthToken();
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    const start = Date.now();
    while (Date.now() - start < POLL_TIMEOUT) {
      await new Promise(r => setTimeout(r, POLL_INTERVAL));
      try {
        const res = await fetch('/api/farcaster/signer/list', { headers });
        const data = await res.json() as { signers?: { status: string }[] };
        if ((data.signers || []).some(s => s.status === 'approved')) {
          setHasApprovedSigner(true);
          sessionStorage.removeItem(DISMISSED_KEY);
          break;
        }
      } catch {
        // Ignore poll errors
      }
    }
    setConnecting(false);
  }, [getAuthToken, isMiniApp]);

  const handleDismiss = () => {
    setDismissed(true);
    sessionStorage.setItem(DISMISSED_KEY, '1');
  };

  // Posting as yourself needs a signer on your Hypersnap account: an account
  // signed in with a wallet, World ID or a passkey and no linked account has
  // nothing to connect yet.
  if (isLoading || !isAuthenticated || !fid || hasApprovedSigner || dismissed) return null;

  return (
    <div className="signer-banner">
      <div className="signer-banner__content">
        <span className="signer-banner__text">
          {connecting
            ? 'Waiting for your approval... (check the browser)'
            : 'Connect your account to post as you'}
        </span>
        {!connecting && (
          <button className="signer-banner__action" onClick={handleConnect}>
            <LinkIcon size={14} />
            Connect
          </button>
        )}
      </div>
      <button className="signer-banner__dismiss" onClick={handleDismiss}>
        <X size={16} />
      </button>
    </div>
  );
};

export default SignerBanner;
