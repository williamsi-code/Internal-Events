'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Whether email is actually going out.
 *
 * Worth a screen of its own because email fails quietly. Nothing
 * breaks, nobody complains, and three weeks later somebody mentions
 * they never heard anything.
 */

export default function EmailStatus({
  health,
  config,
}: {
  health: {
    sent_this_week: number;
    waiting: number;
    failed_this_week: number;
    last_sent: string | null;
    opted_out: number;
  } | null;
  config: {
    provider: boolean;
    providerName: string | null;
    inbox: boolean;
    from: string;
    fromAddress: string;
    site: string;
  };
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function sendNow() {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await fetch('/api/email/send', { method: 'POST' });
      const d = await res.json();
      if (!res.ok) {
        setError(d.error ?? 'Could not send.');
        setBusy(false);
        return;
      }
      setResult(
        `${d.sent} sent, ${d.failed} failed, ${d.skipped} skipped` +
          (d.reminders ? `, ${d.reminders} reminders queued` : '') +
          (d.errors?.length ? `. ${d.errors[0]}` : '')
      );
      router.refresh();
      setBusy(false);
    } catch {
      setError('Could not reach the server.');
      setBusy(false);
    }
  }

  return (
    <>
      {!config.provider && (
        <div className="callout c-flag">
          <strong>Email is not switched on</strong>
          No sending key is set, so nothing is going out. Everything that
          would have been sent is queued and will go as soon as a key is
          added &mdash; nothing is lost in the meantime.
        </div>
      )}

      {config.provider && !config.inbox && (
        <div className="callout c-warn">
          <strong>No shared inbox</strong>
          EVENTS_INBOX is not set, so anything addressed to the office goes
          to each staff member instead. That works, but a shared address is
          better.
        </div>
      )}

      <div className="cap-facts">
        <div className="cap-fact">
          <span className="cap-n">{health?.sent_this_week ?? 0}</span>
          <span className="cap-l">sent this week</span>
        </div>
        <div className={`cap-fact${(health?.waiting ?? 0) > 20 ? ' warn' : ''}`}>
          <span className="cap-n">{health?.waiting ?? 0}</span>
          <span className="cap-l">waiting to go</span>
        </div>
        <div
          className={`cap-fact${(health?.failed_this_week ?? 0) > 0 ? ' bad' : ''}`}
        >
          <span className="cap-n">{health?.failed_this_week ?? 0}</span>
          <span className="cap-l">gave up this week</span>
        </div>
        <div className="cap-fact">
          <span className="cap-n">{health?.opted_out ?? 0}</span>
          <span className="cap-l">turned email off</span>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {result && (
        <div className="callout c-default">
          <strong>Sent</strong>
          {result}
        </div>
      )}

      <div className="actions">
        <button className="btn btn-primary" onClick={sendNow} disabled={busy}>
          {busy ? 'Sending...' : 'Send what is waiting'}
        </button>
      </div>

      <dl className="email-config">
        <div>
          <dt>Sending through</dt>
          <dd>{config.providerName ?? 'Nothing yet'}</dd>
        </div>
        <div>
          <dt>From</dt>
          <dd className="mono">{config.from}</dd>
        </div>
        <div>
          <dt>Links point at</dt>
          <dd className="mono">{config.site}</dd>
        </div>
        <div>
          <dt>Sends automatically</dt>
          <dd>Every fifteen minutes, and digests at 7am</dd>
        </div>
      </dl>

      {config.provider && (
        <p className="sub">
          If email stops arriving, check the sending domain is still
          verified with {config.providerName} before anything else. A
          lapsed domain fails quietly and looks exactly like this page
          looks now.
        </p>
      )}

      <p className="sub">
        Nobody is emailed about anything they did not ask for. Each person
        chooses what they hear about, and every email carries a link to
        change it without signing in.
      </p>
    </>
  );
}
