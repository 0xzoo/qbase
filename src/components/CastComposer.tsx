/**
 * CastComposer — qbase's own composer (lib/castComposer.ts opens it).
 *
 * The draft is shown for editing and published from the person's own posting
 * key when they press Cast. Someone without a key qbase can post with is sent
 * to /hypersnap to authorise one, in a new tab, so the draft is still here
 * when they come back; the composer notices the key on return.
 */

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useAuth } from '../context/AuthContext';
import { castComposerStore, closeCastComposer, publishCast } from '../lib/castComposer';
import { fetchApprovedSignerStatus } from '../lib/clientCast';
import { openCast } from '../lib/openCast';
import { MAX_Q_LENGTH } from '../lib/consts';
import './PasskeySignInModal.css';
import './CastComposer.css';

type Phase = 'checking' | 'signin' | 'setup' | 'ready' | 'casting' | 'done';

export function CastComposer() {
  const draft = useSyncExternalStore(castComposerStore.subscribe, castComposerStore.getSnapshot);
  const { isAuthenticated, getAuthToken, login } = useAuth();
  const [phase, setPhase] = useState<Phase>('checking');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();

  /** Signed in? Holding a key qbase can post with? An unknown answer lets the person try. */
  const check = useCallback(async () => {
    if (!isAuthenticated) { setPhase('signin'); return; }
    const status = await fetchApprovedSignerStatus(getAuthToken());
    setPhase(current => (current === 'casting' || current === 'done') ? current : status === false ? 'setup' : 'ready');
  }, [isAuthenticated, getAuthToken]);

  // A new draft starts clean.
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    setError(null);
    setHash(null);
    setPhase('checking');
  }, [draft]);

  useEffect(() => {
    if (draft && (phase === 'checking' || phase === 'signin')) void check();
    // `check` changes when the person signs in, which is when to look again.
  }, [draft, check]); // eslint-disable-line react-hooks/exhaustive-deps

  // Back from authorising a key in the other tab.
  useEffect(() => {
    if (!draft || phase !== 'setup') return;
    const recheck = () => { if (document.visibilityState === 'visible') void check(); };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [draft, phase, check]);

  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && phase !== 'casting') closeCastComposer(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [draft, phase]);

  useEffect(() => {
    if (phase === 'ready') textRef.current?.focus();
  }, [phase]);

  if (!draft) return null;

  const trimmed = text.trim();
  const over = text.length > MAX_Q_LENGTH;

  const cast = async () => {
    if (!trimmed || over || phase !== 'ready') return;
    setPhase('casting');
    setError(null);
    const outcome = await publishCast(draft, trimmed, getAuthToken());
    if ('hash' in outcome) {
      setHash(outcome.hash);
      setPhase('done');
      draft.onCast?.(outcome.hash);
      return;
    }
    if (outcome.needsSetup) { setPhase('setup'); return; }
    setError(outcome.message);
    setPhase('ready');
  };

  const close = () => { if (phase !== 'casting') closeCastComposer(); };

  return (
    <div className="passkey-modal-overlay" onClick={close}>
      <div className="passkey-modal-card cast-composer" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={e => e.stopPropagation()}>
        <button className="passkey-modal-close" onClick={close} aria-label="Close" disabled={phase === 'casting'}>×</button>

        {phase === 'checking' && (
          <>
            <h2 id={titleId} className="passkey-modal-title">Cast</h2>
            <div className="passkey-modal-spinner" aria-label="Loading" />
          </>
        )}

        {phase === 'signin' && (
          <>
            <h2 id={titleId} className="passkey-modal-title">Sign in to cast</h2>
            <p className="passkey-modal-subtitle">Casts go out from your own account.</p>
            <button className="passkey-modal-btn-primary" onClick={() => login()}>Sign in</button>
          </>
        )}

        {phase === 'setup' && (
          <>
            <h2 id={titleId} className="passkey-modal-title">Set up casting</h2>
            <p className="passkey-modal-subtitle">
              To cast from qbase, your account needs a posting key for it. You approve one with the wallet or recovery phrase that owns your account. It costs nothing, and your draft stays here.
            </p>
            <a className="passkey-modal-btn-primary cast-composer-link" href="/hypersnap" target="_blank" rel="noopener">Set up casting</a>
            <button className="passkey-modal-btn-secondary" onClick={() => void check()}>I've done it</button>
          </>
        )}

        {(phase === 'ready' || phase === 'casting') && (
          <>
            <h2 id={titleId} className="passkey-modal-title">Cast</h2>
            <textarea
              ref={textRef}
              className="cast-composer-text"
              value={text}
              onChange={e => setText(e.target.value)}
              disabled={phase === 'casting'}
              rows={5}
              aria-label="Cast text"
            />
            <div className="cast-composer-meta">
              {draft.embedUrl
                ? <span className="cast-composer-embed" title={draft.embedUrl}>{draft.embedUrl.replace(/^https?:\/\//, '')}</span>
                : <span />}
              <span className={over ? 'cast-composer-count cast-composer-count-over' : 'cast-composer-count'}>{text.length}/{MAX_Q_LENGTH}</span>
            </div>
            {error && <p className="passkey-modal-error-msg" role="alert">{error}</p>}
            <button className="passkey-modal-btn-primary" onClick={() => void cast()} disabled={!trimmed || over || phase === 'casting'}>
              {phase === 'casting' ? 'Casting…' : 'Cast'}
            </button>
          </>
        )}

        {phase === 'done' && (
          <>
            <h2 id={titleId} className="passkey-modal-title">Cast sent</h2>
            <p className="passkey-modal-subtitle">It went out from your account.</p>
            {hash && <button className="passkey-modal-btn-primary" onClick={() => { void openCast(hash); closeCastComposer(); }}>View cast</button>}
            <button className="passkey-modal-btn-secondary" onClick={closeCastComposer}>Done</button>
          </>
        )}
      </div>
    </div>
  );
}
