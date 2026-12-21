-- Devices of the phone apps, for push. Android: Firebase Cloud Messaging tokens. iOS ('ios') is reserved
-- for when iPhone push is set up (APNs). A token belongs to one device; if another person signs in on that device it
-- moves to them. Tokens Firebase reports as unregistered are deleted.
CREATE TABLE push_device (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id    uuid NOT NULL REFERENCES person (id),
  platform     text NOT NULL CHECK (platform IN ('android', 'ios')),
  token        text NOT NULL UNIQUE CHECK (length(token) BETWEEN 20 AND 4096),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  last_sent_at timestamptz,
  failures     integer NOT NULL DEFAULT 0
);
CREATE INDEX push_device_person ON push_device (person_id);
