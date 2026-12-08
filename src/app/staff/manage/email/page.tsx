import { redirect } from 'next/navigation';
import Link from 'next/link';
import Masthead from '@/components/Masthead';
import EmailStatus from '@/components/EmailStatus';
import { getSessionUser } from '@/lib/auth';
import { getEmailHealth, emailConfigured } from '@/lib/email';
import { query } from '@/lib/db';

export const metadata = { title: 'Email - back office' };
export const dynamic = 'force-dynamic';

export default async function EmailAdminPage() {
  const user = await getSessionUser();
  if (!user) redirect('/sign-in');
  const isStaff =
    user.roles.includes('events_staff') || user.roles.includes('admin');
  if (!isStaff) redirect('/');

  const [health, recent] = await Promise.all([
    getEmailHealth(),
    query<{
      kind: string;
      recipient: string | null;
      event_name: string | null;
      state: string;
      when: string;
      last_error: string | null;
    }>(
      `SELECT o.kind::text,
              coalesce(u.email::text, 'the events office') AS recipient,
              r.event_name,
              CASE WHEN o.sent_at IS NOT NULL THEN 'sent'
                   WHEN o.failed_at IS NOT NULL THEN 'gave up'
                   WHEN o.attempts > 0 THEN 'retrying'
                   ELSE 'waiting' END AS state,
              to_char(coalesce(o.sent_at, o.failed_at, o.queued_at),
                      'Mon FMDD at FMHH12:MI AM') AS when,
              o.last_error
         FROM email_outbox o
         LEFT JOIN users u ON u.id = o.recipient_id
         LEFT JOIN event_requests r ON r.id = o.request_id
        ORDER BY coalesce(o.sent_at, o.failed_at, o.queued_at) DESC
        LIMIT 40`
    ),
  ]);

  return (
    <>
      <Masthead />
      <main id="main">
        <div className="shell" style={{ paddingTop: '1.5rem', maxWidth: '52rem' }}>
          <Link href="/staff/manage" className="backlink-inline">
            &larr; Back office
          </Link>

          <div className="pagehead" style={{ padding: '0 0 1.25rem' }}>
            <h1>Email</h1>
            <p className="lede">
              What has gone out and what is waiting. Email fails quietly, so
              it is worth looking at this now and again rather than finding
              out from somebody who never heard back.
            </p>
          </div>

          <EmailStatus health={health} config={emailConfigured()} />

          {recent.length > 0 && (
            <section style={{ marginTop: '2rem' }}>
              <h2 className="bo-heading">Recently</h2>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>What</th>
                    <th>To</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((e, i) => (
                    <tr key={i}>
                      <td>
                        <span className="admin-name">
                          {e.kind.replace(/_/g, ' ')}
                        </span>
                        <span className="admin-sub">
                          {e.event_name ?? 'No event'} {'·'} {e.when}
                        </span>
                        {e.last_error && (
                          <span className="admin-sub mono">{e.last_error}</span>
                        )}
                      </td>
                      <td>
                        <span className="admin-sub">{e.recipient}</span>
                      </td>
                      <td className="num">
                        <span
                          className={`pill ${
                            e.state === 'sent'
                              ? 'p-classified'
                              : e.state === 'gave up'
                                ? 'p-cancelled'
                                : 'p-review'
                          }`}
                        >
                          {e.state}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </div>
      </main>
    </>
  );
}
