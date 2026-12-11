-- Delivery zones (onboarding plan, Plan 1c): areas where commercial motorcycles are banned, so
-- deliveries are refused there before anyone pays. Staff keep the list current; it changes.
--
-- Points are stored as a JSON array of [lat, lng] pairs; the check runs in the application, so no
-- spatial extension is needed. An edit retires the old row and adds a new version: what applied
-- when a quote was refused can always be seen.
CREATE TABLE delivery_zone (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Versions of one zone share a key; only one is current.
  zone_key    uuid NOT NULL,
  version     int  NOT NULL CHECK (version >= 1),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 3 AND 100),
  polygon     jsonb NOT NULL CHECK (jsonb_typeof(polygon) = 'array' AND jsonb_array_length(polygon) BETWEEN 3 AND 500),
  -- Where the boundary comes from (an FCTA notice, a news report with date), so it can be checked.
  source_note text NOT NULL CHECK (length(btrim(source_note)) BETWEEN 5 AND 500),
  created_by  uuid NOT NULL REFERENCES person (id),
  created_at  timestamptz NOT NULL,
  retired_at  timestamptz,
  retired_by  uuid REFERENCES person (id),
  UNIQUE (zone_key, version),
  CHECK ((retired_at IS NULL) = (retired_by IS NULL))
);
CREATE UNIQUE INDEX delivery_zone_one_current ON delivery_zone (zone_key) WHERE retired_at IS NULL;
