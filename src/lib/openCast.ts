import { sdk } from '@farcasterorg/miniapp-sdk';
import { castUrl } from './castLinks';

/**
 * Show a cast. In a mini app the host client opens it in place; on the web it
 * opens in a new tab (castLinks.ts says where).
 */
export async function openCast(hash: string): Promise<void> {
  if (await sdk.isInMiniApp().catch(() => false)) {
    try {
      await sdk.actions.viewCast({ hash });
      return;
    } catch {
      // A host without the action: fall through to the link.
    }
  }
  window.open(castUrl(hash), '_blank', 'noopener,noreferrer');
}
