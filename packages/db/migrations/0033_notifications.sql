-- The in-app inbox: every message sent to a person in the app (push), stored so it is there when they
-- open the app, whether or not the push reached the phone (push is best effort; phones block it).
-- Messages to third parties and compliance notices still go by SMS (docs/integrations.md).
CREATE TABLE notification (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id   uuid NOT NULL REFERENCES person (id),
  template_id text NOT NULL,
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 500),
  -- An in-app path (/app/...) or an https link (e.g. a payment page).
  url         text CHECK (url IS NULL OR url ~ '^(/app/|https://)'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz
);
CREATE INDEX notification_person_recent ON notification (person_id, created_at DESC);
CREATE INDEX notification_person_unread ON notification (person_id) WHERE read_at IS NULL;
