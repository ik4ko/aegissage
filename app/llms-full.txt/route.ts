import fs from 'node:fs';
import path from 'node:path';
import { ABOUT_FAQ } from '@/lib/about-faq';
import { getArticles, type Collection } from '@/lib/content';
import { GLOSSARY_REVIEWED, glossaryTerms } from '@/lib/medicare-glossary';
import { QUESTIONS_REVIEWED, questionGroups } from '@/lib/medicare-questions';
import { glossary, isGlossaryKey } from '@/lib/glossary';
import { site } from '@/lib/site';

/**
 * /llms-full.txt — the full-text companion to /llms.txt.
 *
 * ── Why it is generated, not hand-written ─────────────────────────────────
 * Every section below is read from the same source the page renders from:
 * content/*.mdx, lib/about-faq.ts, lib/medicare-questions.ts and
 * lib/medicare-glossary.ts. The opening section IS public/llms.txt, copied
 * byte for byte. So when a page, a fact or the profiles list changes, this
 * file changes with it on the next deploy. There is nothing to keep in sync
 * by hand, and nothing here can say something the site does not.
 *
 * ── What is left out, on purpose ──────────────────────────────────────────
 * Lead-form fields, the footer disclaimer component, in-article call-to-
 * action boxes (<AskMe>), news posts (dated, short-lived) and anything
 * private. The Georgian and Russian pages stay out until they pass native
 * review.
 */
export const dynamic = 'force-static';

const COLLECTIONS: { collection: Collection; heading: string }[] = [
  { collection: 'answers', heading: 'Medicare answers' },
  { collection: 'medicare-basics', heading: 'Medicare basics guides' },
  { collection: 'blog', heading: 'Articles' },
];

/** MDX body to plain markdown: drop CTA boxes and imports, unwrap components. */
function mdxToText(body: string): string {
  return body
    .replace(/<AskMe[\s\S]*?<\/AskMe>/g, '')
    .replace(/<PageVideo[^>]*\/>/g, '')
    .replace(/^import .*$/gm, '')
    // A self-closing glossary term carries its words in the key, not as text:
    // put the term back before tags are stripped, or the sentence loses it
    // ("Your  is the one window"). A G tag that wraps its own words keeps them below.
    .replace(/<G\s+k="([^"]+)"\s*\/>/g, (_, key: string) => (isGlossaryKey(key) ? glossary[key].term : key))
    .replace(/<\/?[A-Z][A-Za-z]*(\s[^>]*)?\/?>/g, '')
    // Article headings sit under the article's own ### title.
    .replace(/^(#{1,4}) /gm, '##$1 ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function articleSection(collection: Collection, heading: string): string {
  const articles = getArticles(collection);
  if (articles.length === 0) return '';
  const parts = articles.map((article) => {
    const lines = [
      `### ${article.title}`,
      '',
      `URL: ${site.url}${article.href}`,
      `Last reviewed: ${article.updated}`,
      '',
      `> ${article.description}`,
      '',
      mdxToText(article.body),
    ];
    if (article.faq?.length) {
      lines.push('', '#### Common questions', '');
      for (const item of article.faq) lines.push(`**${item.question}**`, '', item.answer, '');
    }
    if (article.sources?.length) {
      lines.push('', '#### Sources', '');
      for (const source of article.sources) lines.push(`- [${source.title}](${source.url})`);
    }
    return lines.join('\n').trim();
  });
  return [`## ${heading}`, '', ...parts.flatMap((part) => [part, '', '---', ''])].join('\n');
}

function aboutSection(): string {
  const lines = [
    '## About Erekle Niniashvili: questions people ask',
    '',
    `URL: ${site.url}/about`,
    '',
  ];
  for (const item of ABOUT_FAQ) lines.push(`**${item.question}**`, '', item.answer, '');
  return lines.join('\n');
}

function questionsSection(): string {
  const lines = [
    '## Medicare questions, answered out loud',
    '',
    `URL: ${site.url}/medicare-questions`,
    `Last reviewed: ${QUESTIONS_REVIEWED}`,
    '',
  ];
  for (const group of questionGroups) {
    lines.push(`### ${group.heading}`, '');
    for (const q of group.questions) {
      lines.push(`**${q.question}**`, '', q.answer, '', `More: ${site.url}${q.href} · Source: ${q.source.url}`, '');
    }
  }
  return lines.join('\n');
}

function glossarySection(): string {
  const lines = [
    '## Medicare glossary',
    '',
    `URL: ${site.url}/medicare-glossary`,
    `Last reviewed: ${GLOSSARY_REVIEWED}`,
    '',
  ];
  for (const term of glossaryTerms) {
    const also = term.alsoCalled?.length ? ` (also called ${term.alsoCalled.join(', ')})` : '';
    lines.push(`**${term.term}**${also}: ${term.definition} Source: ${term.source.url}`, '');
  }
  return lines.join('\n');
}

export function GET() {
  const summary = fs.readFileSync(path.join(process.cwd(), 'public', 'llms.txt'), 'utf8').trim();
  const body = [
    summary,
    '',
    '---',
    '',
    '# Full text',
    '',
    'Everything below is the text of the pages listed above, generated from the same files the site renders, so it always matches the live pages.',
    '',
    aboutSection(),
    '---',
    '',
    ...COLLECTIONS.map(({ collection, heading }) => articleSection(collection, heading)),
    questionsSection(),
    '---',
    '',
    glossarySection(),
  ].join('\n');

  return new Response(`${body.trim()}\n`, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
