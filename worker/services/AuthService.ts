// Mini app sign-in: verifies the Quick Auth JWT a Farcaster client hands the
// mini app. Web sign-in does not come through here (Sign in with Hypersnap,
// passkey, Ethereum, World ID each have their own routes); Sign in with
// Farcaster, with its relay and Optimism RPC, was removed 2026-12-21.
import { createClient, Errors } from '@farcaster/quick-auth';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Env = any;

export class AuthService {
  private client: ReturnType<typeof createClient>;
  private hostname: string;

  constructor(hostname: string) {
    this.client = createClient();
    this.hostname = hostname;
  }

  static fromEnv(env: Env, requestUrl?: string): AuthService {
    // Prefer actual hostname from request, fall back to config
    let hostname = env.HOSTNAME || 'localhost:5173';
    
    // If request URL provided, use it for preview URLs
    if (requestUrl) {
      try {
        const url = new URL(requestUrl);
        // Use request hostname for workers.dev domains (handles preview URLs)
        if (url.hostname.includes('.workers.dev')) {
          hostname = url.hostname;
        }
      } catch {
        // Fall back to configured hostname
      }
    }
    
    return new AuthService(hostname);
  }

  /**
   * Verify a Quick Auth JWT token
   * @param token The JWT token from the Authorization header
   * @returns Object with valid flag and fid if valid
   */
  async verifyQuickAuthToken(token: string): Promise<{ valid: boolean; fid?: number; error?: string }> {
    try {
      const payload = await this.client.verifyJwt({
        token,
        domain: this.hostname,
      });

      // The payload.sub contains the FID
      return { valid: true, fid: payload.sub };
    } catch (e) {
      // For preview URLs, try wildcard matching on workers.dev domains
      if (this.hostname.includes('.workers.dev') && e instanceof Error && e.message?.includes('domain')) {
        try {
          // Extract base domain pattern (e.g., "qbase-v2.z00.workers.dev" from "abc123.qbase-v2-dev.z00.workers.dev")
          const baseDomain = this.hostname.split('.').slice(-3).join('.');
          const payload = await this.client.verifyJwt({
            token,
            domain: baseDomain,
          });
          return { valid: true, fid: payload.sub };
        } catch {
          // Fall through to original error handling
        }
      }
      if (e instanceof Errors.InvalidTokenError) {
        // Don't log JWS errors - they're expected for session tokens
        // The middleware will try session token verification next
        return { valid: false, error: 'Invalid token' };
      }

      // Only log unexpected errors (not JWS errors which are normal for web users)
      const errorMessage = e instanceof Error ? e.message : String(e);
      if (!errorMessage.includes('JWS') && !errorMessage.includes('JWE')) {
        console.error('Error verifying Quick Auth token:', e);
      }
      return { valid: false, error: 'Token verification failed' };
    }
  }

  /**
   * Middleware helper to extract and verify Bearer token from Authorization header
   */
  async verifyAuthHeader(authHeader: string | null): Promise<{ valid: boolean; fid?: number; error?: string }> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { valid: false, error: 'Missing or invalid Authorization header' };
    }

    const token = authHeader.split(' ')[1];
    return this.verifyQuickAuthToken(token);
  }
}
