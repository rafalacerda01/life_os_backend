ALTER TABLE runtime_control ADD COLUMN authority_instance uuid;

CREATE TABLE authority_transactions (
  id uuid PRIMARY KEY,
  generation uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$')
);

REVOKE ALL ON authority_transactions FROM PUBLIC;
