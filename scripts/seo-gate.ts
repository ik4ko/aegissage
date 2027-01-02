/**
 * SEO page gate report (PR-14, spec §8).
 *
 *   npm run seo:gate            every local page + every draft
 *   npm run seo:gate -- --json  the same as JSON
 *
 * Exit 1 when a published generated page is held back, so a pull request
 * that publishes a page shows the problem. Drafts and pages from before
 * PR-14 are reported only and never change the exit code.
 */
import { draftGateReports, formatGateReport, seoGateReport } from '../lib/seo-gate-pages';

const json = process.argv.includes('--json');
const report = seoGateReport();
const drafts = draftGateReports();

if (json) {
  console.log(JSON.stringify({ report, drafts: drafts.flatMap((d) => d.pages) }, null, 2));
} else {
  console.log(formatGateReport(report));
  if (drafts.length > 0) {
    console.log('\nDrafts (no public page yet), checked as if published today:\n');
    for (const d of drafts) {
      for (const p of d.pages) {
        console.log(`${p.pass ? 'READY' : 'NOT READY'}  ${p.path}  unique ${(p.metrics.unique * 100).toFixed(0)}% · local .gov ${p.metrics.localGov} · FAQs ${p.metrics.faqs}`);
        for (const f of p.findings) console.log(`        ${f.rule}: ${f.message}`);
      }
    }
  }
}

const held = report.held.length;
if (held > 0) {
  if (!json) console.error(`\n${held} published generated page(s) held back (noindex, not in the sitemap).`);
  process.exit(1);
}
