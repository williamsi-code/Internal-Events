import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query, one } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';

/**
 * Which emails somebody wants.
 *
 * Reachable two ways: signed in, or with the token from the footer of
 * an email. The second matters - being made to sign in before you can
 * stop an email is how an address ends up marking you as spam.
 */

const Body = z.object({
  // Either identifies them. The token wins if both are given, since
  // it came from the email they are holding.
  token: z.string().max(100).nullable().optional(),
  decisions: z.boolean(),
  messages: z.boolean(),
  reminders: z.boolean(),
  rooms: z.boolean(),
  office: z.boolean(),
  cadence: z.enum(['immediately', 'daily', 'off']),
});

export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: 'Check the values.' }, { status: 400 });
  }
  const b = parsed.data;

  let userId: string | null = null;

  if (b.token) {
    const row = await one<{ user_id: string }>(
      'SELECT user_id FROM email_preferences WHERE token = $1',
      [b.token]
    );
    userId = row?.user_id ?? null;
  } else {
    const user = await getSessionUser();
    userId = user?.id ?? null;
  }

  if (!userId) {
    return NextResponse.json(
      { error: 'We could not work out whose settings these are.' },
      { status: 401 }
    );
  }

  try {
    await query(
      `UPDATE email_preferences
          SET decisions = $2, messages = $3, reminders = $4,
              rooms = $5, office = $6,
              cadence = $7::email_cadence,
              updated_at = now()
        WHERE user_id = $1`,
      [
        userId, b.decisions, b.messages, b.reminders,
        b.rooms, b.office, b.cadence,
      ]
    );
  } catch (err) {
    console.error('email prefs failed:', err);
    return NextResponse.json({ error: 'Could not save that.' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
