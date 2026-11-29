import Link from 'next/link';
import { MDXRemote } from 'next-mdx-remote/rsc';
import remarkGfm from 'remark-gfm';
import rehypeSlug from 'rehype-slug';
import { Callout, KeyPoints, PullQuote, VideoEmbed } from './prose';
import { GlossaryTerm } from './glossary-term';
import { ContactActions } from './contact-actions';
import { Button } from '@/components/ui/button';
import { remarkGlossaryLinks } from '@/lib/glossary-autolink';

/**
 * Components available inside article MDX. Anything an article needs must be
 * registered here — MDX files cannot import.
 *
 * `G` is the glossary shorthand, kept short because it appears constantly in
 * the copy: <G k="irmaa" />.
 */
import { PageVideo } from './page-video';

const components = {
  Callout,
  PullQuote,
  KeyPoints,
  VideoEmbed,
  PageVideo,
  G: GlossaryTerm,
  ContactActions,

  /** In-article CTA. Kept generic so articles never restate compliance copy. */
  AskMe: ({ children }: { children?: React.ReactNode }) => (
    <aside className="my-10 rounded-2xl border-2 border-navy/20 bg-navy-soft p-6 sm:p-7">
      {/* A <div>, not a <p>: MDX wraps multi-line children in their own <p>,
          and <p> inside <p> is invalid HTML (React hydration error #418). */}
      <div className="font-display text-xl font-semibold text-navy-deep [&>p]:m-0">
        {children ?? 'Not sure how this applies to you?'}
      </div>
      <ContactActions where="article-inline" className="mt-5" size="md" includeEmail={false} />
    </aside>
  ),

  /**
   * Tables scroll sideways inside their own box on a phone instead of
   * widening the whole page. The table itself keeps no class, so the
   * .article-body table styles still apply.
   */
  table: (props: React.TableHTMLAttributes<HTMLTableElement>) => (
    <div className="my-8 overflow-x-auto">
      <table {...props} />
    </div>
  ),

  /** Internal links go through next/link; external ones open safely. */
  a: ({ href = '', children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
    if (href.startsWith('/')) {
      return (
        <Link href={href} {...props}>
          {children}
        </Link>
      );
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
        {children}
      </a>
    );
  },

  Button,
};

export function Mdx({
  source,
  glossaryLinks = false,
}: {
  source: string;
  /**
   * Link the first mention of each glossary term to /medicare-glossary.
   * On for answer pages. Off elsewhere: the guides already explain terms in
   * place with <G>, and two kinds of term link in one article is noise.
   */
  glossaryLinks?: boolean;
}) {
  return (
    <MDXRemote
      source={source}
      components={components}
      options={{
        mdxOptions: {
          remarkPlugins: glossaryLinks ? [remarkGfm, remarkGlossaryLinks] : [remarkGfm],
          rehypePlugins: [rehypeSlug],
        },
      }}
    />
  );
}
