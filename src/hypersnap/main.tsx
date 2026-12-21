/**
 * Entry for /hypersnap: sign in with a Hypersnap account and authorise
 * qbase's signer for it. A separate bundle from the app on purpose: a
 * recovery phrase may be typed here, so this page loads nothing but its own
 * code (no auth kit, no wallet kit, no analytics) and is served under a
 * strict Content-Security-Policy.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import './hypersnap.css';
import { HypersnapConnect } from './HypersnapConnect';

try {
  const theme = localStorage.getItem('theme');
  if (theme === 'dark' || (!theme && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
} catch { /* storage blocked: light theme */ }

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <HypersnapConnect />
  </StrictMode>,
);
