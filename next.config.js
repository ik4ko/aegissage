/** @type {import('next').NextConfig} */
const path = require('node:path');

/**
 * This app lives in a subdirectory of a repo that has its own lockfile at the
 * root, so Turbopack's workspace inference picks the wrong root. Pin it here.
 */
const nextConfig = {
  turbopack: { root: __dirname },
  outputFileTracingRoot: path.join(__dirname),
  reactStrictMode: true,
  poweredByHeader: false,
  images: {
    formats: ['image/avif', 'image/webp'],
    /*
     * YouTube poster frames for <PageVideo>. They are fetched by the image
     * optimizer on the server and served from www.aegissage.com/_next/image,
     * so a reader's browser still contacts no Google host until they press
     * play. Scoped to the /vi/ poster path only.
     */
    remotePatterns: [{ protocol: 'https', hostname: 'i.ytimg.com', pathname: '/vi/**' }],
  },
  async redirects() {
    return [
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'aegissage.com' }],
        destination: 'https://www.aegissage.com/:path*',
        permanent: true,
      },
      /*
       * Louisiana — appointment lost Aug 13 2026.
       *
       * The page is gone from lib/states.ts, so /plans/[state] no longer
       * generates it and `dynamicParams = false` makes the route 404. A 404
       * is the wrong answer here: the URL was live, is indexed, and may be
       * linked from elsewhere. Sending it to /plans keeps whatever equity it
       * has and lands the visitor on the list of states actually covered,
       * rather than a dead end that says nothing.
       *
       * `permanent: true` (308) is deliberate — the page is not coming back
       * unless the appointment is reinstated, and a temporary redirect would
       * leave the old URL in the index indefinitely.
       *
       * If a state is ever dropped again, add its slug here at the same time
       * it leaves lib/states.ts. Removing the page without this leaves a
       * 404 behind.
       */
      {
        source: '/plans/louisiana',
        destination: '/plans',
        permanent: true,
      },
      /*
       * ── Legacy URLs from Search Console's 404 report ────────────────────
       *
       * Five paths were reported. Only these two get redirects:
       *
       *   /login                  stays 404. Nothing on a consumer Medicare
       *                           site is a login page, so there is no honest
       *                           target. Redirecting it to / or /contact
       *                           would tell a returning visitor their account
       *                           moved somewhere it did not. Note this repo
       *                           has never contained an auth route — no
       *                           login/signin file in any of its 61 commits,
       *                           no auth dependency ever in package.json.
       *   /wp-content/uploads/*   scanner noise, already 403 at the platform
       *                           layer. Nothing here was ever WordPress.
       *   /docs                   one crawl in May, never repeated. Not worth
       *                           a permanent rule.
       */
      {
        source: '/contact-medicare',
        /*
         * Repointed from /contact when /medicare-coverage-review shipped.
         * It originally went to /contact because the intended target did not
         * exist yet, and pointing a dead URL at another dead URL is a soft
         * error rather than a fix.
         */
        destination: '/medicare-coverage-review',
        permanent: true,
      },
      {
        source: '/medicare-plans',
        destination: '/plans',
        permanent: true,
      },
      /*
       * ── Legacy article URLs from the earlier (pre-Next.js) site ──────────
       * Search Console (Nov 29 2026) shows Google still crawling these, so
       * links to them are live somewhere (old social posts, directories).
       * Each goes to the page that answers the same question today. They
       * were never in this repo; do not remove these rules.
       *
       *   /how-to-stop-medicare-spam-calls-…  stays 404 for now: no page on
       *   this site answers it. Redirect it when that article exists.
       */
      {
        source: '/turning-65-your-step-by-step-guide-to-medicare-in-new-jersey-new-york-and-pennsylvania',
        destination: '/answers/turning-65-new-jersey',
        permanent: true,
      },
      {
        source: '/the-dollar900-food-card-ads-what-is-real-and-what-is-a-scam',
        destination: '/medicare-basics/medicare-food-card-ads',
        permanent: true,
      },
      {
        source: '/about-medicare',
        destination: '/about',
        permanent: true,
      },
      /*
       * Short review link for cards, texts and the end of a call:
       * aegissage.com/review opens the Google review form for Aegis Sage
       * Medicare (Business Profile "Ask for reviews" link, read Nov 29 2026).
       * Temporary (307) on purpose, so the target can change without
       * browsers caching it. Ask every client the same way, no incentives,
       * no screening for happy clients first (Google review policy;
       * CLAUDE.md).
       */
      {
        source: '/review',
        destination: 'https://g.page/r/CSFddO7Ng26rEBM/review',
        permanent: false,
      },
      {
        source: '/reviews',
        destination: 'https://g.page/r/CSFddO7Ng26rEBM/review',
        permanent: false,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
      {
        source: '/api/:path*',
        headers: [{ key: 'Cache-Control', value: 'no-store, max-age=0' }],
      },
    ];
  },
};

module.exports = nextConfig;
