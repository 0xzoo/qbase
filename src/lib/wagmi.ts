/**
 * Wagmi Configuration
 * 
 * Configures wallet connections for both:
 * - Mini app (the wallet the host client offers: Terminus, Quilcast, ...)
 * - Browser wallets (MetaMask, Rainbow, etc.)
 */

import { createConfig, http } from 'wagmi';
import { base, mainnet } from 'wagmi/chains';
import { farcasterMiniApp } from '@farcasterorg/miniapp-wagmi-connector';
import { injected } from 'wagmi/connectors';

export const wagmiConfig = createConfig({
  chains: [base, mainnet],
  transports: {
    [base.id]: http(),
    [mainnet.id]: http(),
  },
  connectors: [
    // Mini app connector: the host client's wallet
    farcasterMiniApp(),
    // Browser extension wallets (MetaMask, Rainbow, etc.)
    injected(),
  ],
});

// Re-export chains for convenience
export { base, mainnet };

