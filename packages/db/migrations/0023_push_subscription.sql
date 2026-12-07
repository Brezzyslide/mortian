-- Web Push subscriptions: one row per browser/app install that agreed to notifications.
-- The endpoint and keys come from the browser's PushManager; they identify a device, not a person
-- publicly, and are deleted when the push service says they are gone (404/410) or the person
-- turns notifications off.
CREATE TABLE push_subscription (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id    uuid NOT NULL REFERENCES person (id),
  endpoint     text NOT NULL UNIQUE CHECK (endpoint ~ '^https://' AND length(endpoint) <= 1000),
  p256dh       text NOT NULL CHECK (length(p256dh) BETWEEN 20 AND 200),
  auth         text NOT NULL CHECK (length(auth) BETWEEN 8 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_sent_at timestamptz,
  failures     int NOT NULL DEFAULT 0
);
CREATE INDEX push_subscription_person ON push_subscription (person_id);
