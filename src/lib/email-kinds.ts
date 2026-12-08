/**
 * Email categories and labels.
 *
 * Kept apart from email.ts because that module imports the database
 * client and the Resend call. A client component importing anything
 * from it drags the Postgres driver into the browser bundle.
 */

export type EmailGroup =
  | 'decisions'
  | 'messages'
  | 'reminders'
  | 'rooms'
  | 'office';

export type EmailCadence = 'immediately' | 'daily' | 'off';

export interface EmailPrefs {
  decisions: boolean;
  messages: boolean;
  reminders: boolean;
  rooms: boolean;
  office: boolean;
  cadence: EmailCadence;
}

/** What each switch covers, in the words a person would use. */
export const EMAIL_GROUPS: {
  key: EmailGroup;
  label: string;
  note: string;
  staffOnly?: boolean;
}[] = [
  {
    key: 'decisions',
    label: 'Decisions about your events',
    note: 'How your event was classified, whether we can do it, and when it is confirmed',
  },
  {
    key: 'messages',
    label: 'Messages from the events office',
    note: 'When somebody writes to you about one of your events',
  },
  {
    key: 'reminders',
    label: 'Deadlines',
    note: 'Your final guest count, three days before it is due and once if it is late',
  },
  {
    key: 'rooms',
    label: 'Room bookings',
    note: 'When a room you have asked for is confirmed or refused',
  },
  {
    key: 'office',
    label: 'The events office queue',
    note: 'New requests, replies from requesters, and room bookings to confirm',
    staffOnly: true,
  },
];

export const CADENCE_OPTIONS: {
  value: EmailCadence;
  label: string;
  note: string;
}[] = [
  {
    value: 'immediately',
    label: 'As things happen',
    note: 'An email when there is something to tell you. Most people want this.',
  },
  {
    value: 'daily',
    label: 'Once a day',
    note: 'Everything from the last day in one email, sent each morning.',
  },
  {
    value: 'off',
    label: 'No email at all',
    note: 'Nothing is sent. You will still see everything on the site when you visit.',
  },
];
