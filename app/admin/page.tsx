import Link from 'next/link';
import { requireAdmin } from '@/lib/lp/admin-auth';
import { leaveAdmin } from './actions';

export default async function AdminHome() {
  const { label } = await requireAdmin();
  return (
    <div className="space-y-8">
      <h1 className="font-display text-3xl">Agent tools</h1>
      <p>Agent: {label}.</p>
      <ul className="space-y-3">
        <li>
          <Link className="text-ember-deep underline underline-offset-4" href="/admin/queue">
            Callback list
          </Link>
        </li>
        <li>
          <Link className="text-ember-deep underline underline-offset-4" href="/admin/conversions">
            Conversions and daily report
          </Link>
        </li>
        <li>
          <Link className="text-ember-deep underline underline-offset-4" href="/admin/assets">
            Ads and creatives: check and approve
          </Link>
        </li>
        <li>
          <Link className="text-ember-deep underline underline-offset-4" href="/admin/auto-reply">
            Auto-reply email: read and approve
          </Link>
        </li>
        <li>
          <Link className="text-ember-deep underline underline-offset-4" href="/admin/consent">
            Consent wording: read and approve
          </Link>
        </li>
      </ul>
      <form action={leaveAdmin}>
        <button type="submit" className="min-h-12 rounded-lg border border-ink/30 px-5 font-semibold">
          Leave agent tools
        </button>
      </form>
    </div>
  );
}
