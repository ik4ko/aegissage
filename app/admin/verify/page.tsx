import { redirect } from 'next/navigation';
import { checkAdmin } from '@/lib/lp/admin-auth';
import { TotpStep } from './totp-step';

export default async function AdminVerify() {
  const gate = await checkAdmin();
  if (gate.state === 'ok') redirect('/admin');
  if (gate.state === 'not-admin') redirect('/admin/login?e=not-admin');
  if (gate.state !== 'needs-totp') redirect('/admin/login');

  return (
    <div className="space-y-6">
      <h1 className="font-display text-3xl">Authenticator code</h1>
      <TotpStep />
    </div>
  );
}
