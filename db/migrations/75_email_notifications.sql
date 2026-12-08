-- ============================================================
-- Migration 75 - Email notifications
--
-- Until now the only way to learn anything was to come back to the
-- site, which nobody does. A department secretary who asks for a
-- lunch and hears nothing assumes it is in hand; an outside customer
-- assumes it is not.
--
-- The design:
--
-- Triggers write a FACT into an outbox - this kind of thing happened
-- to this request, this person should know. They do not compose any
-- text. Composing an email in SQL produces emails that read like
-- SQL, and every wording change would be a migration.
--
-- A single endpoint drains the outbox, writes the words in
-- TypeScript, and sends. One place knows how to send; everywhere
-- else just says what happened.
-- ============================================================

CREATE TYPE email_kind AS ENUM (
  -- To the requester
  'classified',
  'message_received',
  'alternative_offered',
  'declined',
  'confirmed',
  'headcount_due',
  'headcount_overdue',
  'short_notice_decided',
  'room_booking_decided',
  'caterer_referral',
  'details_ready',
  -- To the events office
  'new_request',
  'requester_replied',
  'room_booking_requested',
  'short_notice_waiting'
);

-- Which switch each kind sits behind. Fewer switches than kinds:
-- nobody wants fourteen checkboxes.
CREATE TYPE email_group AS ENUM (
  'decisions',   -- classification, capacity, confirmation
  'messages',    -- somebody wrote to you
  'reminders',   -- headcount, deadlines
  'rooms',       -- room bookings
  'office'       -- staff only: the queue
);

CREATE OR REPLACE FUNCTION email_group_of(k email_kind)
RETURNS email_group AS $fn$
  SELECT CASE k
    WHEN 'classified'             THEN 'decisions'
    WHEN 'alternative_offered'    THEN 'decisions'
    WHEN 'declined'               THEN 'decisions'
    WHEN 'confirmed'              THEN 'decisions'
    WHEN 'details_ready'          THEN 'decisions'
    WHEN 'caterer_referral'       THEN 'decisions'
    WHEN 'short_notice_decided'   THEN 'decisions'
    WHEN 'message_received'       THEN 'messages'
    WHEN 'headcount_due'          THEN 'reminders'
    WHEN 'headcount_overdue'      THEN 'reminders'
    WHEN 'room_booking_decided'   THEN 'rooms'
    ELSE 'office'
  END::email_group;
$fn$ LANGUAGE sql IMMUTABLE;

-- ------------------------------------------------------------
-- What each person wants
--
-- Default on. Somebody who has asked for an event wants to know what
-- happened to it, and making them opt in means most people never
-- hear anything.
-- ------------------------------------------------------------

CREATE TYPE email_cadence AS ENUM ('immediately', 'daily', 'off');

CREATE TABLE email_preferences (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  decisions    boolean NOT NULL DEFAULT true,
  messages     boolean NOT NULL DEFAULT true,
  reminders    boolean NOT NULL DEFAULT true,
  rooms        boolean NOT NULL DEFAULT true,
  office       boolean NOT NULL DEFAULT true,
  cadence      email_cadence NOT NULL DEFAULT 'immediately',
  -- For the unsubscribe link, so it works without signing in.
  -- Built from UUIDs rather than gen_random_bytes, which needs
  -- pgcrypto. 64 hex characters either way.
  token        text NOT NULL DEFAULT
                 replace(gen_random_uuid()::text, '-', '') ||
                 replace(gen_random_uuid()::text, '-', ''),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ON email_preferences (token);

-- Everyone who already has an account gets the defaults.
INSERT INTO email_preferences (user_id)
SELECT id FROM users
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION email_prefs_for_new_user()
RETURNS trigger AS $fn$
BEGIN
  INSERT INTO email_preferences (user_id) VALUES (NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_prefs_for_new_user ON users;
CREATE TRIGGER email_prefs_for_new_user
  AFTER INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION email_prefs_for_new_user();

-- ------------------------------------------------------------
-- The outbox
--
-- A row is a fact, not a message. The sender writes the words.
-- ------------------------------------------------------------

CREATE TABLE email_outbox (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         email_kind NOT NULL,

  -- Who it is for. A row with no user is for the events office.
  recipient_id uuid REFERENCES users(id) ON DELETE CASCADE,

  request_id   uuid REFERENCES event_requests(id) ON DELETE CASCADE,
  booking_id   uuid REFERENCES bookings(id) ON DELETE CASCADE,
  message_id   uuid,

  -- Anything the sender needs that it cannot look up.
  detail       text,

  queued_at    timestamptz NOT NULL DEFAULT now(),
  -- Held back deliberately: a digest, or a quiet-hours delay.
  send_after   timestamptz NOT NULL DEFAULT now(),

  sent_at      timestamptz,
  failed_at    timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);

CREATE INDEX ON email_outbox (send_after) WHERE sent_at IS NULL;
CREATE INDEX ON email_outbox (recipient_id) WHERE sent_at IS NULL;
CREATE INDEX ON email_outbox (request_id);

-- Queue one, unless the same thing is already waiting to go.
--
-- A requester who gets three messages in a minute should get one
-- email, not three. The unsent duplicate is the guard.
CREATE OR REPLACE FUNCTION queue_email(
  p_kind email_kind,
  p_recipient uuid,
  p_request_id uuid DEFAULT NULL,
  p_booking_id uuid DEFAULT NULL,
  p_detail text DEFAULT NULL,
  p_delay interval DEFAULT INTERVAL '0'
) RETURNS uuid AS $fn$
DECLARE
  existing uuid;
  new_id uuid;
  wants boolean;
BEGIN
  -- Does this person want it? Staff rows have no recipient and are
  -- fanned out by the sender, which checks there.
  IF p_recipient IS NOT NULL THEN
    SELECT CASE email_group_of(p_kind)
             WHEN 'decisions' THEN p.decisions
             WHEN 'messages'  THEN p.messages
             WHEN 'reminders' THEN p.reminders
             WHEN 'rooms'     THEN p.rooms
             ELSE p.office
           END
      INTO wants
      FROM email_preferences p WHERE p.user_id = p_recipient;

    IF wants IS NOT NULL AND NOT wants THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT id INTO existing
    FROM email_outbox
   WHERE kind = p_kind
     AND recipient_id IS NOT DISTINCT FROM p_recipient
     AND request_id IS NOT DISTINCT FROM p_request_id
     AND booking_id IS NOT DISTINCT FROM p_booking_id
     AND sent_at IS NULL
     AND failed_at IS NULL
   LIMIT 1;

  IF existing IS NOT NULL THEN
    RETURN existing;
  END IF;

  INSERT INTO email_outbox
    (kind, recipient_id, request_id, booking_id, detail, send_after)
  VALUES
    (p_kind, p_recipient, p_request_id, p_booking_id, p_detail,
     now() + p_delay)
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$fn$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- What queues what
-- ------------------------------------------------------------

-- A new request: the office should know.
CREATE OR REPLACE FUNCTION email_on_new_request()
RETURNS trigger AS $fn$
BEGIN
  PERFORM queue_email(
    CASE WHEN NEW.short_notice AND NEW.short_notice_state = 'pending'
         THEN 'short_notice_waiting'::email_kind
         ELSE 'new_request'::email_kind END,
    NULL, NEW.id, NULL, NULL,
    -- A short-notice request is wanted now. Everything else can wait
    -- ten minutes, which turns a burst of submissions into one email.
    CASE WHEN NEW.short_notice THEN INTERVAL '0'
         ELSE INTERVAL '10 minutes' END
  );
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_new_request ON event_requests;
CREATE TRIGGER email_on_new_request
  AFTER INSERT ON event_requests
  FOR EACH ROW
  WHEN (NEW.status = 'submitted')
  EXECUTE FUNCTION email_on_new_request();

-- A classification decided.
CREATE OR REPLACE FUNCTION email_on_classification()
RETURNS trigger AS $fn$
DECLARE
  owner uuid;
BEGIN
  IF NOT NEW.is_current THEN RETURN NEW; END IF;

  SELECT requester_id INTO owner
    FROM event_requests WHERE id = NEW.request_id;

  PERFORM queue_email('classified', owner, NEW.request_id);
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_classification ON classification_decisions;
CREATE TRIGGER email_on_classification
  AFTER INSERT ON classification_decisions
  FOR EACH ROW EXECUTE FUNCTION email_on_classification();

-- A message either way.
CREATE OR REPLACE FUNCTION email_on_message()
RETURNS trigger AS $fn$
DECLARE
  owner uuid;
BEGIN
  IF NEW.is_internal THEN RETURN NEW; END IF;

  SELECT requester_id INTO owner
    FROM event_requests WHERE id = NEW.request_id;

  IF NEW.author_id IS DISTINCT FROM owner THEN
    -- Staff wrote to the requester.
    PERFORM queue_email(
      'message_received', owner, NEW.request_id, NULL, NULL,
      INTERVAL '3 minutes'
    );
  ELSE
    -- The requester replied; the office should know.
    PERFORM queue_email(
      'requester_replied', NULL, NEW.request_id, NULL, NULL,
      INTERVAL '5 minutes'
    );
  END IF;

  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_message ON request_messages;
CREATE TRIGGER email_on_message
  AFTER INSERT ON request_messages
  FOR EACH ROW EXECUTE FUNCTION email_on_message();

-- A capacity outcome the requester has to act on.
CREATE OR REPLACE FUNCTION email_on_capacity()
RETURNS trigger AS $fn$
DECLARE
  owner uuid;
BEGIN
  SELECT requester_id INTO owner
    FROM event_requests WHERE id = NEW.request_id;

  IF NEW.outcome = 'alternative_offered' THEN
    PERFORM queue_email('alternative_offered', owner, NEW.request_id);
  ELSIF NEW.outcome = 'declined' THEN
    PERFORM queue_email('declined', owner, NEW.request_id);
  ELSIF NEW.outcome = 'proceed' THEN
    -- Their menu or details are now open to them.
    PERFORM queue_email('details_ready', owner, NEW.request_id);
  END IF;

  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_capacity ON capacity_checks;
CREATE TRIGGER email_on_capacity
  AFTER INSERT ON capacity_checks
  FOR EACH ROW EXECUTE FUNCTION email_on_capacity();

-- Short notice answered.
CREATE OR REPLACE FUNCTION email_on_short_notice()
RETURNS trigger AS $fn$
BEGIN
  IF NEW.short_notice_state IS DISTINCT FROM OLD.short_notice_state
     AND NEW.short_notice_state IN ('approved', 'refused') THEN
    PERFORM queue_email(
      'short_notice_decided', NEW.requester_id, NEW.id
    );
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_short_notice ON event_requests;
CREATE TRIGGER email_on_short_notice
  AFTER UPDATE OF short_notice_state ON event_requests
  FOR EACH ROW EXECUTE FUNCTION email_on_short_notice();

-- An event confirmed.
CREATE OR REPLACE FUNCTION email_on_confirmed()
RETURNS trigger AS $fn$
BEGIN
  IF NEW.status = 'confirmed' AND OLD.status <> 'confirmed' THEN
    PERFORM queue_email('confirmed', NEW.requester_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_confirmed ON event_requests;
CREATE TRIGGER email_on_confirmed
  AFTER UPDATE OF status ON event_requests
  FOR EACH ROW EXECUTE FUNCTION email_on_confirmed();

-- Room bookings, both directions.
CREATE OR REPLACE FUNCTION email_on_room_booking()
RETURNS trigger AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_quick_booking AND NEW.quick_state = 'requested' THEN
      PERFORM queue_email(
        'room_booking_requested', NULL, NULL, NEW.id, NULL,
        INTERVAL '5 minutes'
      );
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.quick_state IS DISTINCT FROM OLD.quick_state
     AND NEW.quick_state IN ('confirmed', 'refused') THEN
    PERFORM queue_email(
      'room_booking_decided', NEW.requested_by, NULL, NEW.id
    );
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_room_booking_insert ON bookings;
CREATE TRIGGER email_on_room_booking_insert
  AFTER INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION email_on_room_booking();

DROP TRIGGER IF EXISTS email_on_room_booking_update ON bookings;
CREATE TRIGGER email_on_room_booking_update
  AFTER UPDATE OF quick_state ON bookings
  FOR EACH ROW EXECUTE FUNCTION email_on_room_booking();

-- Caterers suggested after a decline.
CREATE OR REPLACE FUNCTION email_on_referral()
RETURNS trigger AS $fn$
DECLARE
  owner uuid;
BEGIN
  SELECT requester_id INTO owner
    FROM event_requests WHERE id = NEW.request_id;

  PERFORM queue_email(
    'caterer_referral', owner, NEW.request_id, NULL, NULL,
    INTERVAL '2 minutes'
  );
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_on_referral ON caterer_referrals;
CREATE TRIGGER email_on_referral
  AFTER INSERT ON caterer_referrals
  FOR EACH ROW EXECUTE FUNCTION email_on_referral();

-- ------------------------------------------------------------
-- Reminders, which nothing happens to trigger
--
-- Called by the same scheduled job that drains the outbox.
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION queue_headcount_reminders()
RETURNS integer AS $fn$
DECLARE
  r record;
  n integer := 0;
BEGIN
  FOR r IN
    SELECT id, requester_id, (headcount_due_on - CURRENT_DATE) AS days
      FROM event_requests
     WHERE headcount_submitted_at IS NULL
       AND status IN ('confirmed', 'pending_final_review')
       AND event_date >= CURRENT_DATE
       AND headcount_due_on IS NOT NULL
       AND requester_id IS NOT NULL
       AND has_central_dining(id)
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = requester_id)
  LOOP
    -- Three days before it is due, and again once it is late. Two
    -- emails for one deadline is enough; a daily nag gets filtered.
    IF r.days = 3 THEN
      PERFORM queue_email('headcount_due', r.requester_id, r.id);
      n := n + 1;
    ELSIF r.days = -1 THEN
      PERFORM queue_email('headcount_overdue', r.requester_id, r.id);
      n := n + 1;
    END IF;
  END LOOP;

  RETURN n;
END;
$fn$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- What the sender reads
-- ------------------------------------------------------------

CREATE OR REPLACE VIEW email_queue AS
SELECT
  o.id,
  o.kind::text,
  email_group_of(o.kind)::text AS group_name,
  o.recipient_id,
  u.full_name AS recipient_name,
  u.email::text AS recipient_email,
  coalesce(p.cadence, 'immediately')::text AS cadence,
  p.token AS unsubscribe_token,
  o.request_id,
  o.booking_id,
  o.detail,
  o.attempts,
  o.queued_at
FROM email_outbox o
LEFT JOIN users u ON u.id = o.recipient_id
LEFT JOIN email_preferences p ON p.user_id = o.recipient_id
WHERE o.sent_at IS NULL
  AND o.failed_at IS NULL
  AND o.send_after <= now()
  AND o.attempts < 5
ORDER BY o.queued_at;

-- How the sending is going, for the back office.
CREATE OR REPLACE VIEW email_health AS
SELECT
  count(*) FILTER (WHERE sent_at IS NOT NULL
                     AND sent_at > now() - INTERVAL '7 days')::int
    AS sent_this_week,
  count(*) FILTER (WHERE sent_at IS NULL AND failed_at IS NULL)::int
    AS waiting,
  count(*) FILTER (WHERE failed_at IS NOT NULL
                     AND failed_at > now() - INTERVAL '7 days')::int
    AS failed_this_week,
  max(sent_at) AS last_sent,
  (SELECT count(*)::int FROM email_preferences WHERE cadence = 'off')
    AS opted_out
FROM email_outbox;
