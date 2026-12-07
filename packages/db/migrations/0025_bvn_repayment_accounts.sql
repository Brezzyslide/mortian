-- BVN at application (strong KYC), and repayment accounts that a provider may take time to open.

-- The customer's BVN and the bank account linked to it. The BVN is encrypted (AES-256-GCM, key
-- derived from AUTH_FIELD_KEY); a keyed hash makes "one BVN, one person" checkable without
-- decrypting. Staff only ever see the last four digits.
CREATE TABLE customer_bvn (
  person_id        uuid PRIMARY KEY REFERENCES person (id),
  bvn_enc          text NOT NULL CHECK (bvn_enc LIKE 'v1.%'),
  bvn_hmac         text NOT NULL UNIQUE CHECK (bvn_hmac ~ '^[0-9a-f]{64}$'),
  bvn_last4        text NOT NULL CHECK (bvn_last4 ~ '^[0-9]{4}$'),
  bank_code        text NOT NULL CHECK (bank_code ~ '^[0-9A-Za-z]{3,10}$'),
  bank_name        text NOT NULL,
  account_number   text NOT NULL CHECK (account_number ~ '^[0-9]{10}$'),
  account_name     text,
  consent_version  text NOT NULL,
  consented_at     timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL
);

-- A repayment account being opened. Sandbox opens at once; Paystack validates the BVN first and
-- answers later. 'active' rows have their number in virtual_account.
CREATE TABLE repayment_account_request (
  finance_account_id  uuid PRIMARY KEY REFERENCES finance_account (id),
  provider            text NOT NULL,
  provider_reference  text NOT NULL,
  status              text NOT NULL CHECK (status IN ('pending', 'active', 'failed')),
  failure_reason      text,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  UNIQUE (provider, provider_reference),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);
CREATE INDEX repayment_account_request_pending_idx ON repayment_account_request (updated_at) WHERE status = 'pending';
