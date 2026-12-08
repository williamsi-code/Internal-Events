import { redirect } from 'next/navigation';
import Link from 'next/link';
import Masthead from '@/components/Masthead';
import EmailPreferences from '@/components/EmailPreferences';
import { getSessionUser } from '@/lib/auth';
import { getEmailPrefs, getPrefsByToken } from '@/lib/email';

export const metadata = { title: 'Email settings' };
export const dynamic = 'force-dynamic';

/**
 * Email settings, reachable two ways.
 *
 * Signed in, from the account menu. Or with the token in the footer
 * of any email, which is the one that matters: somebody who wants
 * the emails to stop should be able to stop them in one click from
 * the email itself.
 */
export default async function EmailSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string }>;
}) {
  const sp = await searchParams;
  const token = sp.t ?? null;

  if (token) {
    const byToken = await getPrefsByToken(token);
    if (!byToken) {
      return (
        <>
          <Masthead />
          <main id="main">
            <div className="shell" style={{ paddingTop: '2rem', maxWidth: '36rem' }}>
              <div className="card">
                <h2>That link has expired</h2>
                <p className="hint">
                  Sign in and you can change your email settings from your
                  account.
                </p>
                <Link href="/sign-in" className="btn btn-primary">
                  Sign in
                </Link>
              </div>
            </div>
          </main>
        </>
      );
    }

    return (
      <>
        <Masthead />
        <main id="main">
          <div className="pagehead">
            <h1>Email settings</h1>
            <p className="lede">
              Choose what we email you about. You do not need to sign in to
              change this.
            </p>
          </div>
          <div className="shell" style={{ maxWidth: '40rem' }}>
            <EmailPreferences
              prefs={byToken}
              token={token}
              isStaff={false}
              name={byToken.full_name}
              email={byToken.email}
            />
          </div>
        </main>
      </>
    );
  }

  const user = await getSessionUser();
  if (!user) redirect('/sign-in?next=/account/email');

  const prefs = await getEmailPrefs(user.id);
  if (!prefs) redirect('/');

  const isStaff =
    user.roles.includes('events_staff') || user.roles.includes('admin');

  return (
    <>
      <Masthead />
      <main id="main">
        <div className="pagehead">
          <h1>Email settings</h1>
          <p className="lede">
            Choose what we email you about. Everything still appears on the
            site whatever you pick here.
          </p>
        </div>
        <div className="shell" style={{ maxWidth: '40rem' }}>
          <EmailPreferences
            prefs={prefs}
            token={null}
            isStaff={isStaff}
            name={user.full_name}
            email={user.email}
          />
        </div>
      </main>
    </>
  );
}
