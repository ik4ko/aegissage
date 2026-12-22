import type { Metadata } from 'next';

/**
 * Agent-only area (lead pipeline). Not a consumer page: never indexed, never
 * in the sitemap, never linked from the public site.
 */
export const metadata: Metadata = {
  title: 'Agent tools',
  robots: { index: false, follow: false, nocache: true },
};

export const dynamic = 'force-dynamic';

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto w-full max-w-3xl px-4 py-10 text-lg text-ink">{children}</main>;
}
