import { JsonLd } from '@/components/seo/json-ld';
import { VideoEmbed } from '@/components/marketing/video-embed';
import { videoObjectJsonLd } from '@/lib/seo';
import { site } from '@/lib/site';
import { getVideo, type VideoItem } from '@/lib/videos';

/**
 * A clip on an answer or guide page: player, caption, VideoObject schema and
 * the transcript, all from ONE registry entry in lib/videos.ts.
 *
 * Usage in MDX: <PageVideo youtubeId="abc123XYZ" path="/answers/cobra-and-medicare" />
 *
 * Nothing about the clip is typed on the page itself. Title, description,
 * dates and transcript live in the registry, so the schema, the caption and
 * the visible transcript cannot drift apart, and no one writes words into a
 * transcript that he did not say.
 *
 * The transcript is server-rendered inside <details>: closed by default for
 * readers, present in the HTML for search engines and AI tools, which is
 * where most of a short clip's search value comes from.
 *
 * An unknown ID renders nothing (and fails the build check in
 * scripts/test-videos.mjs), so a typo can never ship an empty player.
 */
export function PageVideo({
  youtubeId,
  path,
  video: videoProp,
}: {
  youtubeId: string;
  /** This page's path, e.g. '/answers/cobra-and-medicare'. Used for schema @ids. */
  path: string;
  /** Tests only: pass an entry directly instead of reading the registry. */
  video?: VideoItem;
}) {
  const video = videoProp ?? getVideo(youtubeId);
  if (!video) return null;

  const schema = videoObjectJsonLd(video, `${site.url}${path}`);

  return (
    <div className="page-video">
      {schema ? <JsonLd data={schema} /> : null}
      <VideoEmbed
        youtubeId={video.youtubeId}
        title={video.title}
        caption={video.description}
        where={path}
        poster
      />
      {video.transcript ? (
        <details className="-mt-6 mb-10 rounded-xl border border-line bg-paper px-5 py-4">
          <summary className="cursor-pointer text-base font-semibold text-navy">
            Read the transcript
          </summary>
          <p className="mt-3 text-sm text-ink-faint">
            {video.transcriptSource === 'platform-captions'
              ? 'Transcript from YouTube\u2019s captions for this video.'
              : 'Transcript provided by Erekle.'}
          </p>
          <div className="mt-3 space-y-3 text-base leading-relaxed text-ink-soft">
            {video.transcript
              .split(/\n{2,}/)
              .map((paragraph) => paragraph.trim())
              .filter(Boolean)
              .map((paragraph) => (
                <p key={paragraph.slice(0, 40)}>{paragraph}</p>
              ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
