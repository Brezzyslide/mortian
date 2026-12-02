-- Buy and deliver: the company books the delivery of an item it bought for a finance customer.
-- The company pays the fare (payment_method 'company'): at delivery the dispatch book records
-- it as owed by the company (dsp:receivable:company_deliveries), settled between the books by
-- finance. The customer is the recipient; staff hold the pickup code.
ALTER TABLE dispatch_job DROP CONSTRAINT dispatch_job_payment_method_check;
ALTER TABLE dispatch_job ADD CONSTRAINT dispatch_job_payment_method_check CHECK (payment_method IN ('cash', 'in_app', 'company'));
ALTER TABLE dispatch_job ADD COLUMN finance_account_id uuid REFERENCES finance_account (id);
ALTER TABLE dispatch_job ADD COLUMN booked_by uuid REFERENCES person (id);
ALTER TABLE dispatch_job ADD CONSTRAINT dispatch_job_company_link CHECK ((payment_method = 'company') = (finance_account_id IS NOT NULL AND booked_by IS NOT NULL));
-- One live delivery per account; a cancelled one can be booked again.
CREATE UNIQUE INDEX dispatch_job_one_per_account ON dispatch_job (finance_account_id) WHERE finance_account_id IS NOT NULL AND status <> 'cancelled';
