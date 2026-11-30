-- Keep the checkout link on an in-app paid job, so a customer who left the page can still pay.
-- Shown only while the job is awaiting payment.
ALTER TABLE dispatch_job ADD COLUMN pay_url text;
