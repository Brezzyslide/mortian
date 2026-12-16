-- Service areas (go-live safety): a delivery must start and end inside one. Without any, bookings
-- are refused: an app open in Lagos or abroad must not take a booking no rider will ever collect.
--
-- Same table and versioning as the restricted zones (0027); `kind` says which rule a zone carries.
-- A zone keeps its kind across versions (checked in the application).
ALTER TABLE delivery_zone ADD COLUMN kind text NOT NULL DEFAULT 'restricted' CHECK (kind IN ('restricted', 'service'));
