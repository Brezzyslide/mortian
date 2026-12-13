-- Delivery bookings (onboarding plan, Plan 4): what the rider is carrying, what the company is
-- liable for, and the sender's confirmation that nothing prohibited is inside.

-- Liability cap and call-out fee are set with pricing; a quote keeps the version it used.
-- Defaults are placeholders until decided (₦50,000 cap, ₦500 call-out).
ALTER TABLE dispatch_pricing
  ADD COLUMN liability_cap_kobo bigint NOT NULL DEFAULT 5000000 CHECK (liability_cap_kobo >= 0),
  ADD COLUMN callout_fee_kobo   bigint NOT NULL DEFAULT 50000 CHECK (callout_fee_kobo >= 0);

-- The prohibited-items list. Staff publish new versions; each booking records the one confirmed.
CREATE TABLE prohibited_item_list (
  version     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  items       jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 40),
  created_by  uuid REFERENCES person (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER prohibited_item_list_immutable BEFORE UPDATE OR DELETE ON prohibited_item_list
  FOR EACH ROW EXECUTE FUNCTION asset_refuse_change();
INSERT INTO prohibited_item_list (items) VALUES ('[
  "Cash and cheques",
  "Weapons and ammunition",
  "Drugs and controlled medicines",
  "Alcohol",
  "Live animals",
  "Hazardous or flammable goods",
  "Stolen goods",
  "Anything illegal to carry in Nigeria"
]'::jsonb);

-- What is being sent. Nullable for jobs booked before this change; every new booking sets them.
ALTER TABLE dispatch_job
  ADD COLUMN parcel_size         text CHECK (parcel_size IS NULL OR parcel_size IN ('small', 'medium', 'large')),
  ADD COLUMN parcel_category     text CHECK (parcel_category IS NULL OR parcel_category IN ('documents', 'food', 'clothing', 'electronics', 'other')),
  ADD COLUMN declared_value_kobo bigint CHECK (declared_value_kobo IS NULL OR declared_value_kobo > 0),
  ADD COLUMN fragile             boolean,
  -- The cap in force when booked, and whether the sender accepted carrying value above it at their own risk.
  ADD COLUMN liability_cap_kobo  bigint CHECK (liability_cap_kobo IS NULL OR liability_cap_kobo >= 0),
  ADD COLUMN over_cap_accepted   boolean,
  ADD COLUMN prohibited_list_version integer REFERENCES prohibited_item_list (version),
  ADD COLUMN prohibited_confirmed_at timestamptz,
  -- A rider who could not carry it at pickup.
  ADD COLUMN refused_reason      text CHECK (refused_reason IS NULL OR refused_reason IN ('prohibited', 'too_big', 'not_as_described')),
  ADD COLUMN refused_note        text CHECK (refused_note IS NULL OR length(btrim(refused_note)) BETWEEN 3 AND 300),
  ADD COLUMN callout_fee_kobo    bigint CHECK (callout_fee_kobo IS NULL OR callout_fee_kobo >= 0),
  ADD CONSTRAINT dispatch_job_parcel_complete CHECK (
    (parcel_size IS NULL) = (parcel_category IS NULL) AND (parcel_size IS NULL) = (declared_value_kobo IS NULL)
    AND (parcel_size IS NULL) = (fragile IS NULL) AND (parcel_size IS NULL) = (prohibited_list_version IS NULL)
    AND (parcel_size IS NULL) = (prohibited_confirmed_at IS NULL) AND (parcel_size IS NULL) = (liability_cap_kobo IS NULL)
    AND (parcel_size IS NULL) = (over_cap_accepted IS NULL)),
  ADD CONSTRAINT dispatch_job_over_cap CHECK (declared_value_kobo IS NULL OR declared_value_kobo <= liability_cap_kobo OR over_cap_accepted),
  ADD CONSTRAINT dispatch_job_refused CHECK (refused_reason IS NULL OR status = 'cancelled'),
  ADD CONSTRAINT dispatch_job_callout CHECK (callout_fee_kobo IS NULL OR refused_reason = 'prohibited');

-- Camera photos at pickup and drop-off, kept with the job for disputes. Append-only.
CREATE TABLE dispatch_job_photo (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id       uuid NOT NULL REFERENCES dispatch_job (id),
  stage        text NOT NULL CHECK (stage IN ('pickup', 'dropoff')),
  storage_key  text NOT NULL UNIQUE,
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
  size_bytes   integer NOT NULL CHECK (size_bytes > 0),
  captured_at  timestamptz NOT NULL,
  capture_lat  double precision NOT NULL CHECK (capture_lat BETWEEN -90 AND 90),
  capture_lng  double precision NOT NULL CHECK (capture_lng BETWEEN -180 AND 180),
  uploaded_by  uuid NOT NULL REFERENCES person (id),
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispatch_job_photo_job ON dispatch_job_photo (job_id, stage);
CREATE TRIGGER dispatch_job_photo_append_only BEFORE UPDATE OR DELETE ON dispatch_job_photo
  FOR EACH ROW EXECUTE FUNCTION asset_refuse_change();
