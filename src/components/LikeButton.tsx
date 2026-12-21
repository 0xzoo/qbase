/**
 * LikeButton Component
 *
 * Likes either an answer (D1 answer_likes table — no Farcaster dependency) or
 * a question (Farcaster reaction via the user's approved signer, mirrored into
 * farcaster_reactions for fast reads).
 *
 * Pass `answerId` OR `questionId`, not both.
 */

import React, { useState, useEffect } from 'react';
import { Heart } from 'lucide-react';
import { sdk } from '@farcasterorg/miniapp-sdk';
import { useAuth } from '../context/AuthContext';
import { FARCASTER_REQUIRED_MESSAGE, isFarcasterRequiredBody } from '../lib/farcasterRequired';
import './LikeButton.css';

interface LikeButtonProps {
  /** Answer ID — uses qbase D1 likes */
  answerId?: string;
  /** Question ID — uses Farcaster reactions, requires user signer */
  questionId?: string;
  /** Whether this content is already liked */
  initialLiked?: boolean;
  /** Initial like count */
  initialCount?: number;
  /** Whether to show the like count */
  showCount?: boolean;
  /** Icon size */
  size?: number;
  /** Additional CSS classes */
  className?: string;
  /** Callback when like status changes */
  onLikeChange?: (liked: boolean, newCount: number) => void;
  /** Callback for errors */
  onError?: (error: string) => void;
  /** Show the count only (e.g. a question's Farcaster likes to a viewer without Farcaster) */
  readOnly?: boolean;
}

/**
 * A question like is a reaction on Hypersnap, signed by a key the person
 * authorised on /hypersnap. Without one (403 needsSigner) the person is
 * offered that page: its own document, so it is a real navigation in the
 * browser and an external open inside a mini app. The like is not retried:
 * they come back and tap again.
 */
async function offerSignerSetup(isMiniApp: boolean): Promise<void> {
  const proceed = window.confirm(
    'To like questions, connect your account so qbase can post the like as you. Open the connect page?'
  );
  if (!proceed) return;
  const url = `${window.location.origin}/hypersnap`;
  if (isMiniApp) await sdk.actions.openUrl(url);
  else window.location.assign(url);
}

export const LikeButton: React.FC<LikeButtonProps> = ({
  answerId,
  questionId,
  initialLiked = false,
  initialCount = 0,
  showCount = true,
  size = 18,
  className = '',
  onLikeChange,
  onError,
  readOnly = false,
}) => {
  const { isAuthenticated, getAuthToken, isMiniApp } = useAuth();
  const [liked, setLiked] = useState(initialLiked);
  const [likeCount, setLikeCount] = useState(initialCount);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    setLiked(initialLiked);
    setLikeCount(initialCount);
  }, [initialLiked, initialCount]);

  // POSTs the like/unlike with current auth token. Returns the parsed response
  // so the caller can branch on needsSigner / other failure modes.
  const sendLikeRequest = async (wasLiked: boolean): Promise<Response> => {
    const token = getAuthToken();
    const path = questionId
      ? `/api/queries/${questionId}/like`
      : `/api/answers/${answerId}/like`;
    return fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { 'Authorization': `Bearer ${token}` }),
      },
      body: JSON.stringify({ action: wasLiked ? 'unlike' : 'like' }),
    });
  };

  const handleLike = async (e: React.MouseEvent) => {
    e.stopPropagation();

    if (!isAuthenticated) {
      onError?.('Please sign in to like content');
      return;
    }

    if (!answerId && !questionId) {
      onError?.('This content cannot be liked yet');
      return;
    }

    // Optimistic UI update
    const wasLiked = liked;
    const previousCount = likeCount;
    setLiked(!liked);
    setLikeCount(prev => wasLiked ? prev - 1 : prev + 1);
    setIsAnimating(true);
    setTimeout(() => setIsAnimating(false), 300);

    const rollback = () => {
      setLiked(wasLiked);
      setLikeCount(previousCount);
    };

    try {
      const response = await sendLikeRequest(wasLiked);

      // 403 needsSigner: no key to sign the reaction with yet.
      if (response.status === 403 && questionId) {
        const errorData = await response.clone().json().catch(() => ({}));
        if (errorData.needsSigner) {
          rollback();
          await offerSignerSetup(isMiniApp);
          return;
        }
      }

      if (response.ok) {
        const newCount = wasLiked ? previousCount - 1 : previousCount + 1;
        onLikeChange?.(!wasLiked, newCount);
      } else {
        rollback();
        const errorData = await response.json().catch(() => ({}));
        console.error('Failed to like content:', errorData);
        onError?.(isFarcasterRequiredBody(response.status, errorData)
          ? FARCASTER_REQUIRED_MESSAGE
          : (errorData.error || 'Failed to like content'));
      }
    } catch (error: any) {
      rollback();
      console.error('Error liking content:', error);
      onError?.(error?.message || 'Failed to like content');
    }
  };

  if (readOnly) {
    return (
      <div className={`like-button-container ${className}`} title="Likes on Farcaster">
        <Heart size={size} fill="none" />
        {showCount && <span className="like-count">{likeCount}</span>}
      </div>
    );
  }

  return (
    <div
      className={`like-button-container ${className} ${isAnimating ? 'like-animating' : ''}`}
      onClick={handleLike}
      title={liked ? 'Unlike' : 'Like'}
      style={{ cursor: 'pointer' }}
    >
      <Heart
        size={size}
        fill={liked ? 'currentColor' : 'none'}
      />
      {showCount && <span className="like-count">{likeCount}</span>}
    </div>
  );
};

export default LikeButton;
