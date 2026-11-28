/**
 * Video registry and VideoObject schema (lib/videos.ts, lib/seo.ts).
 *
 *  1. The builder emits valid VideoObject JSON for a complete entry: name,
 *     description, thumbnailUrl, uploadDate with a time zone, embedUrl, and
 *     transcript when one is given. A sample entry is used here only; it is
 *     never added to the registry.
 *  2. The builder emits nothing when uploadDate is missing.
 *  3. Every real registry entry: an 11-character YouTube ID, an uploadDate
 *     with a time zone (if set), an ISO 8601 duration (if set), a
 *     transcriptSource whenever a transcript is set, and each `pages` path
 *     is a real content file that actually embeds this clip.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { videoObjectJsonLd } = await import('../lib/seo.ts');
const { videos } = await import('../lib/videos.ts');

const ISO_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
const ISO_DURATION = /^PT(\d+H)?(\d+M)?(\d+S)?$/;

const sample = {
  youtubeId: 'AAAAAAAAAAA',
  title: 'Sample title',
  description: 'Sample description.',
  uploadDate: '2026-12-01T09:30:00-05:00',
  duration: 'PT1M12S',
  transcript: 'Sample transcript.',
};
const page = 'https://www.aegissage.com/answers/sample';
const json = videoObjectJsonLd(sample, page);
assert.ok(json, 'complete entry produces schema');
JSON.parse(JSON.stringify(json));
assert.equal(json['@type'], 'VideoObject');
for (const key of ['name', 'description', 'thumbnailUrl', 'uploadDate', 'embedUrl']) {
  assert.ok(json[key], `VideoObject has ${key}`);
}
assert.match(json.uploadDate, ISO_WITH_TZ);
assert.match(json.duration, ISO_DURATION);
assert.equal(json.transcript, sample.transcript);
assert.ok(json.thumbnailUrl.every((url) => url.startsWith('https://i.ytimg.com/vi/AAAAAAAAAAA/')));
console.log('  ok    a complete entry produces a valid VideoObject');

assert.equal(videoObjectJsonLd({ ...sample, uploadDate: undefined }, page), null);
console.log('  ok    an entry without uploadDate emits no schema');

const contentFiles = (dir) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => `${dir}/${name}`) : [];
for (const video of videos) {
  assert.match(video.youtubeId, /^[A-Za-z0-9_-]{11}$/, `${video.youtubeId}: YouTube ID`);
  if (video.uploadDate) assert.match(video.uploadDate, ISO_WITH_TZ, `${video.youtubeId}: uploadDate`);
  if (video.duration) assert.match(video.duration, ISO_DURATION, `${video.youtubeId}: duration`);
  if (video.transcript) assert.ok(video.transcriptSource, `${video.youtubeId}: transcriptSource`);
  for (const path of video.pages ?? []) {
    const [, collection, slug] = path.split('/');
    const file = contentFiles(`content/${collection}`).find((f) => f.endsWith(`/${slug}.mdx`));
    assert.ok(file, `${video.youtubeId}: ${path} is a content page`);
    assert.ok(
      fs.readFileSync(file, 'utf8').includes(`youtubeId="${video.youtubeId}"`),
      `${video.youtubeId}: ${path} embeds it`,
    );
  }
}
console.log(`  ok    ${videos.length} registry entries checked`);
console.log('video checks passed');
