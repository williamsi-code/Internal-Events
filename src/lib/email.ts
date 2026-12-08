import { query, one } from './db';
import type { EmailGroup, EmailPrefs } from './email-kinds';

/**
 * Sending the email.
 *
 * Everything that happens on the site writes a fact into the outbox.
 * This module is the only thing that turns a fact into words, and
 * the only thing that talks to the mail provider.
 *
 * The words matter more than the machinery. An email that says
 * "Request EV-26-99443 status changed to classified" tells somebody
 * nothing they can act on. These say what happened and what, if
 * anything, they now need to do.
 */

const FROM =
  process.env.EMAIL_FROM ??
  'Central College Events <events@central.edu>';

/** SendGrid wants the name and the address apart; Resend takes the
 *  whole line. Parse once rather than at every send. */
function splitFrom(line: string) {
  const m = line.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m
    ? { name: m[1] || undefined, email: m[2] }
    : { name: undefined, email: line.trim() };
}

const SITE = (process.env.AUTH_URL ?? 'https://internal-events-xi.vercel.app')
  .replace(/\/$/, '');

/* ============================================================
   What the composer needs to know
   ============================================================ */

interface QueueRow {
  id: string;
  kind: string;
  group_name: EmailGroup;
  recipient_id: string | null;
  recipient_name: string | null;
  recipient_email: string | null;
  cadence: string;
  unsubscribe_token: string | null;
  request_id: string | null;
  booking_id: string | null;
  detail: string | null;
  attempts: number;
  queued_at: string;
}

interface RequestFacts {
  reference_code: string;
  event_name: string;
  event_date_long: string;
  start_time: string | null;
  end_time: string | null;
  space_name: string | null;
  building: string | null;
  attendance: number;
  requester_name: string;
  department_org: string;
  status: string;
  classification: string | null;
  rationale: string | null;
  headcount_due_on: string | null;
  days_to_headcount: number | null;
  quoted_total: string | null;
  has_central: boolean;
  stage: string;
  latest_message: string | null;
  message_author: string | null;
  concerns: string | null;
  proposed_detail: string | null;
  short_notice_state: string | null;
  short_notice_note: string | null;
  keeps_room: boolean;
  referrals: string | null;
}

interface BookingFacts {
  title: string;
  space_name: string;
  building: string | null;
  when_long: string;
  window: string;
  quick_state: string | null;
  decision_note: string | null;
  requested_by_name: string | null;
  attendance: number | null;
  supports_catering: boolean;
}

async function requestFacts(id: string) {
  return one<RequestFacts>(
    `SELECT r.reference_code, r.event_name,
            to_char(r.event_date, 'FMDay, FMMonth FMDD') AS event_date_long,
            to_char(r.start_time, 'FMHH12:MI AM') AS start_time,
            to_char(r.end_time, 'FMHH12:MI AM') AS end_time,
            s.name AS space_name, s.building,
            coalesce(r.final_attendance, r.estimated_attendance) AS attendance,
            r.requester_name, r.department_org, r.status::text,
            cd.classification::text,
            cd.rationale,
            to_char(r.headcount_due_on, 'FMDay, FMMonth FMDD')
              AS headcount_due_on,
            (r.headcount_due_on - CURRENT_DATE) AS days_to_headcount,
            quoted_total(r.id)::text AS quoted_total,
            has_central_dining(r.id) AS has_central,
            details_stage(r.id) AS stage,

            (SELECT m.body FROM request_messages m
              WHERE m.request_id = r.id AND NOT m.is_internal
              ORDER BY m.created_at DESC LIMIT 1) AS latest_message,
            (SELECT u.full_name FROM request_messages m
               JOIN users u ON u.id = m.author_id
              WHERE m.request_id = r.id AND NOT m.is_internal
              ORDER BY m.created_at DESC LIMIT 1) AS message_author,

            (SELECT cc.concerns FROM capacity_checks cc
              WHERE cc.request_id = r.id
              ORDER BY cc.checked_at DESC LIMIT 1) AS concerns,
            (SELECT cc.proposed_detail FROM capacity_checks cc
              WHERE cc.request_id = r.id
              ORDER BY cc.checked_at DESC LIMIT 1) AS proposed_detail,

            r.short_notice_state::text, r.short_notice_note,
            coalesce(r.keeps_room_after_decline, false) AS keeps_room,

            (SELECT string_agg(
                      f.name || coalesce(' - ' || f.contact_phone, ''),
                      E'\\n  ')
               FROM referrals_for(r.id) f) AS referrals

       FROM event_requests r
       LEFT JOIN spaces s ON s.id = r.space_id
       LEFT JOIN classification_decisions cd
              ON cd.request_id = r.id AND cd.is_current
      WHERE r.id = $1`,
    [id]
  );
}

async function bookingFacts(id: string) {
  return one<BookingFacts>(
    `SELECT b.title, s.name AS space_name, s.building,
            to_char(b.event_starts_at AT TIME ZONE 'America/Chicago',
                    'FMDay, FMMonth FMDD') AS when_long,
            to_char(b.event_starts_at AT TIME ZONE 'America/Chicago',
                    'FMHH12:MI AM') || ' - ' ||
            to_char(b.event_ends_at AT TIME ZONE 'America/Chicago',
                    'FMHH12:MI AM') AS window,
            b.quick_state::text, b.decision_note,
            u.full_name AS requested_by_name,
            b.quick_attendance AS attendance,
            s.supports_catering
       FROM bookings b
       JOIN spaces s ON s.id = b.space_id
       LEFT JOIN users u ON u.id = b.requested_by
      WHERE b.id = $1`,
    [id]
  );
}

/* ============================================================
   The words
   ============================================================ */

interface Composed {
  subject: string;
  body: string;
  link: string;
}

const CLASS_LABEL: Record<string, string> = {
  internal: 'Internal',
  affiliated: 'Affiliated',
  external: 'External',
  needs_management_review: 'Needs management review',
};

const CLASS_MEANS: Record<string, string> = {
  internal:
    'Internal rates apply, which is 30% of the published price.',
  affiliated:
    'Affiliated rates apply, which is 60% of the published price.',
  external:
    'External rates apply, which is the published price.',
  needs_management_review:
    'This one needs a closer look before we can price it. We will be in touch.',
};

function whenLine(f: RequestFacts) {
  const where = f.building
    ? `${f.building} — ${f.space_name}`
    : (f.space_name ?? 'location to be confirmed');
  const time = f.start_time
    ? `${f.start_time}${f.end_time ? ` – ${f.end_time}` : ''}`
    : '';
  return `${f.event_date_long}${time ? `, ${time}` : ''}\n${where}\n${f.attendance} guests`;
}

const money = (v: string | null) =>
  v === null
    ? null
    : Number(v).toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
      });

async function compose(row: QueueRow): Promise<Composed | null> {
  /* ---------- to the requester, about one event ---------- */
  if (row.request_id) {
    const f = await requestFacts(row.request_id);
    if (!f) return null;

    const link = row.recipient_id
      ? `${SITE}/my-requests/${row.request_id}`
      : `${SITE}/staff/${row.request_id}`;
    const head = `${f.event_name}\n${whenLine(f)}`;

    switch (row.kind) {
      case 'classified': {
        const label = CLASS_LABEL[f.classification ?? ''] ?? 'Recorded';
        const total = money(f.quoted_total);
        return {
          subject: `${f.event_name} is classified as ${label.toLowerCase()}`,
          body:
            `${head}\n\n` +
            `Your event has been classified as ${label}. ` +
            `${CLASS_MEANS[f.classification ?? ''] ?? ''}\n` +
            (f.rationale ? `\n${f.rationale}\n` : '') +
            (total && Number(f.quoted_total) > 0
              ? `\nYour order now comes to ${total}.\n`
              : '') +
            (f.stage === 'menu'
              ? `\nNext: choose your menu.\n`
              : f.stage === 'details'
                ? `\nNext: tell us how the room should be set up.\n`
                : `\nThere is nothing you need to do.\n`),
          link,
        };
      }

      case 'message_received':
        return {
          subject: `A message about ${f.event_name}`,
          body:
            `${head}\n\n` +
            `${f.message_author ?? 'The events office'} wrote:\n\n` +
            `  ${(f.latest_message ?? '').split('\n').join('\n  ')}\n\n` +
            `Reply on your event page rather than to this email, so it ` +
            `stays with the event.\n`,
          link,
        };

      case 'alternative_offered':
        return {
          subject: `We have suggested something else for ${f.event_name}`,
          body:
            `${head}\n\n` +
            `We cannot do your event exactly as asked, so we have ` +
            `suggested an alternative:\n\n` +
            `  ${f.proposed_detail ?? 'See your event page for what we can offer.'}\n\n` +
            `Let us know whether that works. Nothing moves until you say.\n`,
          link,
        };

      case 'declined':
        return {
          subject: `We cannot take on ${f.event_name}`,
          body:
            `${head}\n\n` +
            `We are not able to take this one on.` +
            (f.concerns ? ` ${f.concerns}` : '') +
            `\n\n` +
            (f.referrals
              ? `These caterers are approved to work on campus and may be ` +
                `able to help:\n\n  ${f.referrals}\n\n` +
                (f.keeps_room
                  ? `Your room booking still stands, so the event can go ` +
                    `ahead as planned.\n`
                  : '')
              : `Get in touch if you can move the date and we will do what ` +
                `we can.\n`),
          link,
        };

      case 'details_ready':
        return {
          subject: `${f.event_name}: we can do this`,
          body:
            `${head}\n\n` +
            `The room, the kitchen and the staffing all work for your date.\n\n` +
            (f.stage === 'menu'
              ? `Next: choose your menu. Prices shown will be at your rate.\n`
              : f.stage === 'details'
                ? `Next: tell us how the room should be set up.\n`
                : `Everything we need is in. Nothing for you to do.\n`),
          link,
        };

      case 'confirmed': {
        const total = money(f.quoted_total);
        return {
          subject: `${f.event_name} is confirmed`,
          body:
            `${head}\n\n` +
            `Your event is confirmed and on the campus schedule.\n` +
            (total && Number(f.quoted_total) > 0
              ? `\nYour order comes to ${total}.\n`
              : '') +
            (f.has_central && f.headcount_due_on
              ? `\nYour final guest count is due ${f.headcount_due_on}. ` +
                `The kitchen orders against that number.\n`
              : ''),
          link,
        };
      }

      case 'headcount_due':
        return {
          subject: `Final count for ${f.event_name} due ${f.headcount_due_on}`,
          body:
            `${head}\n\n` +
            `We need your final guest count by ${f.headcount_due_on}.\n\n` +
            `Give your best real number rather than a generous one. The ` +
            `kitchen orders against it, and it is what you are charged for ` +
            `whoever actually arrives.\n\n` +
            `We are working to your estimate of ${f.attendance} until you ` +
            `send it.\n`,
          link,
        };

      case 'headcount_overdue':
        return {
          subject: `Still need the final count for ${f.event_name}`,
          body:
            `${head}\n\n` +
            `Your final guest count was due ${f.headcount_due_on} and we ` +
            `have not had it yet.\n\n` +
            `The kitchen is working to your estimate of ${f.attendance}. ` +
            `If that is right, send it through and we will stop asking. ` +
            `If it has changed, we need to know soon.\n`,
          link,
        };

      case 'short_notice_decided':
        return {
          subject:
            f.short_notice_state === 'approved'
              ? `We can do ${f.event_name} at short notice`
              : `We cannot do ${f.event_name} at that notice`,
          body:
            `${head}\n\n` +
            (f.short_notice_note
              ? `${f.short_notice_note}\n`
              : f.short_notice_state === 'approved'
                ? `We can take this on. Your request is now being handled ` +
                  `like any other and we will be in touch shortly.\n`
                : `We are not able to take this on at the notice given. ` +
                  `Please get in touch if you can move the date.\n`),
          link,
        };

      case 'caterer_referral':
        return {
          subject: `Caterers who could help with ${f.event_name}`,
          body:
            `${head}\n\n` +
            `We cannot cater this one ourselves, but these are approved to ` +
            `work on campus:\n\n  ${f.referrals ?? 'See your event page.'}\n\n` +
            (f.keeps_room
              ? `Your room booking still stands. Arrange the food with one ` +
                `of them and let us know who you go with, so we can expect ` +
                `them.\n`
              : ''),
          link,
        };

      /* ---------- to the events office ---------- */

      case 'new_request':
        return {
          subject: `New request: ${f.event_name}`,
          body:
            `${f.requester_name}, ${f.department_org}\n` +
            `${head}\n\n` +
            `Waiting to be classified.\n`,
          link,
        };

      case 'short_notice_waiting':
        return {
          subject: `Short notice: ${f.event_name}`,
          body:
            `${f.requester_name}, ${f.department_org}\n` +
            `${head}\n\n` +
            `This is inside the room's normal notice period, so nothing ` +
            `else happens to it until somebody says whether we can do it.\n`,
          link,
        };

      case 'requester_replied':
        return {
          subject: `${f.requester_name} replied about ${f.event_name}`,
          body:
            `${f.requester_name}, ${f.department_org}\n` +
            `${head}\n\n` +
            `  ${(f.latest_message ?? '').split('\n').join('\n  ')}\n`,
          link,
        };
    }
  }

  /* ---------- about a room booking ---------- */
  if (row.booking_id) {
    const b = await bookingFacts(row.booking_id);
    if (!b) return null;

    const where = b.building
      ? `${b.building} — ${b.space_name}`
      : b.space_name;
    const head = `${b.title}\n${where}\n${b.when_long}, ${b.window}`;

    if (row.kind === 'room_booking_requested') {
      return {
        subject: `Room request: ${b.space_name} on ${b.when_long}`,
        body:
          `${b.requested_by_name ?? 'Someone'} has asked for a room.\n\n` +
          `${head}\n` +
          (b.attendance ? `About ${b.attendance} people\n` : '') +
          `\nThe room is held for them until you confirm it.\n`,
        link: `${SITE}/staff/rooms`,
      };
    }

    if (row.kind === 'room_booking_decided') {
      const yes = b.quick_state === 'confirmed';
      return {
        subject: yes
          ? `${b.space_name} is booked for you`
          : `We cannot give you ${b.space_name}`,
        body:
          `${head}\n\n` +
          (yes
            ? `The room is yours. It is on the campus schedule.\n` +
              (b.supports_catering
                ? `\nIf you decide you want food, you can add catering to ` +
                  `this booking without losing the room.\n`
                : '')
            : `${b.decision_note ?? 'We are not able to give you that room at that time.'}\n`),
        link: `${SITE}/my-requests`,
      };
    }
  }

  return null;
}

/* ============================================================
   Sending
   ============================================================ */

function wrap(c: Composed, unsubscribeToken: string | null) {
  const footer =
    `\n\n—\n` +
    `${c.link}\n\n` +
    `Central College Events & Conferences · 641.628.5788\n` +
    (unsubscribeToken
      ? `Change which emails you get: ${SITE}/account/email?t=${unsubscribeToken}\n`
      : '');

  return `${c.body}${footer}`;
}

/**
 * Which provider to use.
 *
 * Whichever key is set. Both set means SendGrid, because somebody who
 * has configured both has probably just moved to it and would rather
 * not find out otherwise at 2am.
 */
function provider(): 'sendgrid' | 'resend' | null {
  if (process.env.SENDGRID_API_KEY) return 'sendgrid';
  if (process.env.RESEND_API_KEY) return 'resend';
  return null;
}

type Sent = { ok: true } | { ok: false; error: string };

/**
 * Send one email.
 *
 * Exported because two older routes - the public ordering page and
 * room booking decisions - send directly rather than through the
 * outbox. They should use this so a change of provider is one place
 * rather than three.
 *
 * unsubscribeUrl adds a List-Unsubscribe header. Mail providers weigh
 * that: an email somebody can turn off in one click is treated better
 * than one they can only report as spam.
 */
export async function sendOne(
  to: string,
  subject: string,
  text: string,
  unsubscribeUrl?: string | null
): Promise<Sent> {
  const which = provider();
  if (!which) {
    return {
      ok: false,
      error: 'No mail provider configured (SENDGRID_API_KEY or RESEND_API_KEY)',
    };
  }

  const from = splitFrom(FROM);

  try {
    if (which === 'sendgrid') {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from: { email: from.email, name: from.name },
          subject,
          content: [{ type: 'text/plain', value: text }],
          ...(unsubscribeUrl
            ? {
                headers: {
                  'List-Unsubscribe': `<${unsubscribeUrl}>`,
                  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
              }
            : {}),
          // Our own unsubscribe link is in the footer and is the one
          // that works. SendGrid's click tracking rewrites links,
          // which breaks it and makes every URL look wrong to anyone
          // who hovers.
          tracking_settings: {
            click_tracking: { enable: false },
            open_tracking: { enable: false },
          },
        }),
      });

      // SendGrid answers 202 with an empty body on success.
      if (res.status !== 202) {
        const detail = await res.text();
        return {
          ok: false,
          error: `SendGrid ${res.status}: ${
            detail.slice(0, 300) || 'no detail given'
          }`,
        };
      }
      return { ok: true };
    }

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: FROM,
        to,
        subject,
        text,
        ...(unsubscribeUrl
          ? {
              headers: {
                'List-Unsubscribe': `<${unsubscribeUrl}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            }
          : {}),
      }),
    });

    if (!res.ok) {
      const detail = await res.text();
      return {
        ok: false,
        error: `Resend ${res.status}: ${detail.slice(0, 300)}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unknown failure',
    };
  }
}

/** Who gets the office's copy. */
async function officeRecipients() {
  const inbox = process.env.EVENTS_INBOX;
  if (inbox) return [{ email: inbox, token: null as string | null }];

  // No shared inbox configured: fall back to the staff who have the
  // office switch on, so the work is still seen by somebody.
  const rows = await query<{ email: string; token: string }>(
    `SELECT u.email::text, p.token
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN email_preferences p ON p.user_id = u.id
      WHERE ur.role IN ('events_staff', 'admin')
        AND p.office
        AND p.cadence <> 'off'`
  );
  return rows.map((r) => ({ email: r.email, token: r.token }));
}

export interface DrainResult {
  sent: number;
  failed: number;
  skipped: number;
  reminders: number;
  errors: string[];
}

/**
 * Send everything that is due.
 *
 * Called on a schedule. Safe to call often: an email already sent is
 * never sent twice, and a failure is retried up to five times before
 * being left alone.
 */
export async function drainOutbox(limit = 50): Promise<DrainResult> {
  const result: DrainResult = {
    sent: 0,
    failed: 0,
    skipped: 0,
    reminders: 0,
    errors: [],
  };

  // Deadlines first, so anything due today goes out in this run.
  const r = await one<{ n: number }>(
    'SELECT queue_headcount_reminders() AS n'
  );
  result.reminders = Number(r?.n ?? 0);

  const rows = await query<QueueRow>(
    `SELECT * FROM email_queue LIMIT $1`,
    [limit]
  );

  for (const row of rows) {
    // Somebody on a daily digest waits for the digest run.
    if (row.cadence === 'daily' && !isDigestHour()) {
      result.skipped++;
      continue;
    }
    if (row.cadence === 'off') {
      await query(
        `UPDATE email_outbox SET sent_at = now(),
                last_error = 'Recipient has email turned off'
          WHERE id = $1`,
        [row.id]
      );
      result.skipped++;
      continue;
    }

    let composed: Composed | null = null;
    try {
      composed = await compose(row);
    } catch (err) {
      composed = null;
      result.errors.push(
        `compose ${row.kind}: ${err instanceof Error ? err.message : 'failed'}`
      );
    }

    if (!composed) {
      // The event was deleted, or the kind is one we no longer send.
      await query(
        `UPDATE email_outbox
            SET failed_at = now(), last_error = 'Nothing to say'
          WHERE id = $1`,
        [row.id]
      );
      result.skipped++;
      continue;
    }

    const targets = row.recipient_id
      ? row.recipient_email
        ? [{ email: row.recipient_email, token: row.unsubscribe_token }]
        : []
      : await officeRecipients();

    if (targets.length === 0) {
      await query(
        `UPDATE email_outbox
            SET failed_at = now(), last_error = 'Nobody to send it to'
          WHERE id = $1`,
        [row.id]
      );
      result.skipped++;
      continue;
    }

    let anyFailed: string | null = null;
    for (const t of targets) {
      const out = await sendOne(
        t.email,
        composed.subject,
        wrap(composed, t.token),
        t.token ? `${SITE}/account/email?t=${t.token}` : null
      );
      if (!out.ok) anyFailed = out.error;
    }

    if (anyFailed) {
      await query(
        `UPDATE email_outbox
            SET attempts = attempts + 1,
                last_error = $2,
                failed_at = CASE WHEN attempts + 1 >= 5
                                 THEN now() ELSE NULL END,
                -- Back off: a minute, then four, then nine.
                send_after = now()
                  + ((attempts + 1) * (attempts + 1) || ' minutes')::interval
          WHERE id = $1`,
        [row.id, anyFailed]
      );
      result.failed++;
      result.errors.push(`${row.kind}: ${anyFailed}`);
    } else {
      await query('UPDATE email_outbox SET sent_at = now() WHERE id = $1', [
        row.id,
      ]);
      result.sent++;
    }
  }

  return result;
}

/** Digests go out in the morning, Central time. */
function isDigestHour() {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: 'America/Chicago',
    }).format(new Date())
  );
  return hour === 7;
}

/* ============================================================
   Preferences
   ============================================================ */

export async function getEmailPrefs(userId: string) {
  return one<EmailPrefs & { token: string }>(
    `SELECT decisions, messages, reminders, rooms, office,
            cadence::text, token
       FROM email_preferences WHERE user_id = $1`,
    [userId]
  );
}

export async function getPrefsByToken(token: string) {
  return one<EmailPrefs & { token: string; full_name: string; email: string }>(
    `SELECT p.decisions, p.messages, p.reminders, p.rooms, p.office,
            p.cadence::text, p.token, u.full_name, u.email::text
       FROM email_preferences p
       JOIN users u ON u.id = p.user_id
      WHERE p.token = $1`,
    [token]
  );
}

export async function getEmailHealth() {
  return one<{
    sent_this_week: number;
    waiting: number;
    failed_this_week: number;
    last_sent: string | null;
    opted_out: number;
  }>('SELECT * FROM email_health');
}

/** Whether email is set up at all, for the back office. */
export function emailConfigured() {
  const which = provider();
  return {
    provider: !!which,
    providerName:
      which === 'sendgrid'
        ? 'SendGrid'
        : which === 'resend'
          ? 'Resend'
          : null,
    inbox: !!process.env.EVENTS_INBOX,
    from: FROM,
    fromAddress: splitFrom(FROM).email,
    site: SITE,
  };
}
