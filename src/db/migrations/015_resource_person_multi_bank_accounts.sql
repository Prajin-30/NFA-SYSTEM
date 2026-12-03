-- Migration 015: Support multiple (2-3) encrypted bank accounts per Resource Person (1-to-Many)
-- Preserves all existing resource_person_bank_details records without altering primary columns.

CREATE TABLE IF NOT EXISTS resource_person_additional_bank_accounts (
  id UUID PRIMARY KEY,
  resource_person_id UUID NOT NULL REFERENCES resource_person_bank_details(id) ON DELETE CASCADE,
  nfa_id UUID NOT NULL REFERENCES nfas(id) ON DELETE CASCADE,
  account_label TEXT NOT NULL DEFAULT 'Additional Account',
  account_holder_name TEXT NOT NULL DEFAULT '',
  bank_name TEXT NOT NULL DEFAULT '',
  encrypted_account_number TEXT NOT NULL DEFAULT '',
  iv TEXT NOT NULL DEFAULT '',
  auth_tag TEXT NOT NULL DEFAULT '',
  masked_account_number TEXT NOT NULL DEFAULT '',
  ifsc_code VARCHAR(20) NOT NULL DEFAULT '',
  branch_name TEXT NOT NULL DEFAULT '',
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rp_add_bank_rp_id ON resource_person_additional_bank_accounts(resource_person_id);
CREATE INDEX IF NOT EXISTS idx_rp_add_bank_nfa_id ON resource_person_additional_bank_accounts(nfa_id);

ALTER TABLE resource_person_additional_bank_accounts ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'resource_person_additional_bank_accounts'
      AND policyname = 'rp_additional_bank_service_role_all'
  ) THEN
    CREATE POLICY rp_additional_bank_service_role_all
      ON resource_person_additional_bank_accounts
      FOR ALL
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;
