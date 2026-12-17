-- Someone other than the sender can hand the parcel over (shop staff, a relative). Both or neither:
-- with neither, the sender hands it over, as before. The contact is texted the pickup code when a
-- rider accepts, and the rider sees their name and number instead of the sender's.
ALTER TABLE dispatch_job
  ADD COLUMN pickup_contact_name  text CHECK (pickup_contact_name IS NULL OR length(pickup_contact_name) BETWEEN 2 AND 80),
  ADD COLUMN pickup_contact_phone text CHECK (pickup_contact_phone IS NULL OR pickup_contact_phone ~ '^\+234(70|80|81|90|91)[0-9]{8}$'),
  ADD CONSTRAINT dispatch_job_pickup_contact_both CHECK ((pickup_contact_name IS NULL) = (pickup_contact_phone IS NULL));
