import { CommunityPost, CommunityPostItem } from '../types';

export interface Slide {
  /** The capture this picture belongs to, and its place in post.items */
  item: CommunityPostItem;
  index: number;
  /** An extra photo kept with the capture (else the capture's own photo, clip or sound) */
  photo?: string;
}

/**
 * Everything there is to look at in a sighting: each capture, then the extra photos kept with it.
 * Extra photos from before they were checked like the main picture (no `extrasShown`) are shown to
 * their author only. A combined picture sighting lists its own main picture first, so that one is skipped.
 */
export function slidesOf(post: CommunityPost | null | undefined, viewerId?: string | null): Slide[] {
  if (!post) return [];
  const items = (post.items && post.items.length ? post.items : [post]) as CommunityPostItem[];
  const extras = (post as any).extrasShown === true || (!!viewerId && viewerId === post.userId);
  return items.flatMap((item, index) => [
    { item, index },
    ...(extras ? (item.associatedImageUrls || []).slice(item.mediaType === 'image' ? 1 : 0).filter(Boolean).map(photo => ({ item, index, photo })) : []),
  ]);
}
