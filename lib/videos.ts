/**
 * Video registry for /videos.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────
 *  1. Real, published AegisSage videos only. No test IDs, no placeholders,
 *     no "example" entries — anything in this array renders in production.
 *  2. `description` is plain English written for a reader, not a keyword
 *     string. It is used as the figure caption under the player.
 *  3. When the first real videos land, add VideoObject structured data for
 *     the videos ACTUALLY embedded on the page, using accurate `uploadDate`
 *     and `duration` taken from YouTube — not estimated.
 *
 * The array is intentionally empty until Erekle publishes. /videos renders a
 * genuine "coming soon" state rather than filler.
 */

export type VideoItem = {
  /** YouTube video ID only — not a full URL. */
  youtubeId: string;
  title: string;
  /** Plain-English summary, shown as the caption. */
  description: string;
  /** ISO 8601 date (YYYY-MM-DD), if known. */
  publishDate?: string;
  /** Optional grouping label, e.g. 'Enrollment' or 'Plan basics'. */
  category?: string;
  /**
   * Upload time exactly as YouTube shows it, ISO 8601 with a time zone,
   * e.g. '2026-12-01T09:30:00-05:00'. Required for VideoObject schema; a
   * video without it is still shown but emits no structured data.
   */
  uploadDate?: string;
  /** Length as ISO 8601, e.g. 'PT1M12S', read from YouTube. Never estimated. */
  duration?: string;
  /**
   * What he says in the clip, word for word. ONLY text Erekle supplied or
   * the platform's own captions — never written or tidied up by anyone
   * else. Rendered visibly under the player and used as schema
   * `transcript`, so the two always match.
   */
  transcript?: string;
  /** Where the transcript came from. Required whenever `transcript` is set. */
  transcriptSource?: 'erekle' | 'platform-captions';
  /**
   * Paths of the pages that embed this clip, e.g. '/answers/cobra-and-medicare'.
   * A clip belongs only on pages whose topic it actually covers.
   */
  pages?: string[];
};

export const videos: VideoItem[] = [];

/** Newest first when publish dates exist; undated entries keep their order. */
export function getVideos(): VideoItem[] {
  return [...videos].sort((a, b) => {
    if (!a.publishDate || !b.publishDate) return 0;
    return b.publishDate.localeCompare(a.publishDate);
  });
}

/** One registry entry by YouTube ID, for <PageVideo youtubeId="…" /> in MDX. */
export function getVideo(youtubeId: string): VideoItem | undefined {
  return videos.find((video) => video.youtubeId === youtubeId);
}
