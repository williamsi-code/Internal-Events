'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  EMAIL_GROUPS,
  CADENCE_OPTIONS,
  type EmailCadence,
  type EmailPrefs,
} from '@/lib/email-kinds';

/**
 * Which emails somebody wants.
 *
 * Reachable from an email footer without signing in, because being
 * made to sign in before you can stop an email is how an address
 * ends up marking you as spam.
 */

export default function EmailPreferences({
  prefs,
  token,
  isStaff,
  name,
  email,
}: {
  prefs: EmailPrefs;
  /** Present when they arrived from an email rather than signed in. */
  token: string | null;
  isStaff: boolean;
  name: string;
  email: string;
}) {
  const router = useRouter();
  const [v, setV] = useState(prefs);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  const groups = EMAIL_GROUPS.filter((g) => !g.staffOnly || isStaff);
  const off = v.cadence === 'off';

  function set(patch: Partial<EmailPrefs>) {
    setV({ ...v, ...patch });
    setSaved(false);
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/account/email-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, ...v }),
      });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error ?? 'Could not save.');
        setBusy(false);
        return;
      }
      setSaved(true);
      setBusy(false);
      if (!token) router.refresh();
    } catch {
      setError('Could not reach the server.');
      setBusy(false);
    }
  }

  return (
    <div className="email-prefs">
      <p className="sub">
        Settings for <strong>{email}</strong>
        {name ? `, ${name}` : ''}.
      </p>

      {error && <div className="alert alert-error">{error}</div>}
      {saved && (
        <div className="callout c-default">
          <strong>Saved</strong>
          {off
            ? 'We will not email you. Everything still appears on the site when you visit.'
            : 'That takes effect straight away.'}
        </div>
      )}

      <h3>How often</h3>
      <div className="cadence-choices">
        {CADENCE_OPTIONS.map((c) => (
          <label
            className={`cadence${v.cadence === c.value ? ' picked' : ''}`}
            key={c.value}
          >
            <input
              type="radio"
              name="cadence"
              checked={v.cadence === c.value}
              onChange={() => set({ cadence: c.value as EmailCadence })}
            />
            <span>
              <span className="cadence-label">{c.label}</span>
              <span className="cadence-note">{c.note}</span>
            </span>
          </label>
        ))}
      </div>

      <h3>What about</h3>
      {off && (
        <p className="sub">
          These are kept for whenever you turn email back on.
        </p>
      )}
      <div className={`pref-groups${off ? ' muted' : ''}`}>
        {groups.map((g) => (
          <label className="pref-group" key={g.key}>
            <input
              type="checkbox"
              checked={v[g.key]}
              disabled={off}
              onChange={(e) => set({ [g.key]: e.target.checked } as Partial<EmailPrefs>)}
            />
            <span>
              <span className="pref-label">{g.label}</span>
              <span className="pref-note">{g.note}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="actions">
        <button className="btn btn-primary" onClick={save} disabled={busy}>
          {busy ? 'Saving...' : 'Save these settings'}
        </button>
      </div>

      <p className="sub">
        We only email about things you have asked for. There is no
        newsletter and nothing promotional.
      </p>
    </div>
  );
}
