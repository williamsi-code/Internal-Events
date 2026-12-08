import { NextRequest, NextResponse } from 'next/server';
import { drainOutbox } from '@/lib/email';
import { getSessionUser } from '@/lib/auth';

/**
 * Sending whatever is waiting.
 *
 * Called on a schedule by Vercel cron, and by hand from the back
 * office when somebody wants to see it work.
 *
 * Safe to call as often as you like: an email already sent is never
 * sent again, and a failure backs off rather than hammering.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function allowed(req: NextRequest) {
  // Vercel cron sends this header. It is the only caller that has it.
  const auth = req.headers.get('authorization');
  if (
    process.env.CRON_SECRET &&
    auth === `Bearer ${process.env.CRON_SECRET}`
  ) {
    return true;
  }

  const user = await getSessionUser();
  return (
    !!user &&
    (user.roles.includes('admin') || user.roles.includes('events_staff'))
  );
}

export async function GET(req: NextRequest) {
  if (!(await allowed(req))) {
    return NextResponse.json({ error: 'Not authorized.' }, { status: 403 });
  }

  try {
    const result = await drainOutbox();
    return NextResponse.json(result);
  } catch (err) {
    console.error('email drain failed:', err);
    return NextResponse.json(
      { error: 'Could not send the queue.' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  return GET(req);
}
