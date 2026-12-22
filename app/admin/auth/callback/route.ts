import { NextResponse, type NextRequest } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { getAdminSupabase } from '@/lib/lp/admin-auth';

/**
 * Landing point of the emailed one-time link. Supports both the default PKCE
 * link (?code=) and the token-hash template (?token_hash=&type=). After this
 * the session is only aal1; /admin/verify asks for the TOTP code.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const supabase = await getAdminSupabase();
  const fail = NextResponse.redirect(new URL('/admin/login?e=link-failed', url.origin));
  if (!supabase) return fail;

  const code = url.searchParams.get('code');
  const tokenHash = url.searchParams.get('token_hash');
  const type = url.searchParams.get('type') as EmailOtpType | null;

  const { error } = code
    ? await supabase.auth.exchangeCodeForSession(code)
    : tokenHash && type
      ? await supabase.auth.verifyOtp({ token_hash: tokenHash, type })
      : { error: new Error('missing code') };

  if (error) return fail;
  return NextResponse.redirect(new URL('/admin/verify', url.origin));
}
