CREATE TABLE installations (
  id text PRIMARY KEY,
  fingerprint text NOT NULL UNIQUE,
  public_jwk text NOT NULL
);

CREATE TABLE nonces (
  value text PRIMARY KEY,
  installation text NOT NULL REFERENCES installations(id),
  expires bigint NOT NULL CHECK (expires > 0),
  consumed integer NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  generation uuid NOT NULL DEFAULT nullif(current_setting('lifeos.commercial_epoch', true), '')::uuid
);
CREATE INDEX nonces_expires_idx ON nonces (expires);

CREATE TABLE lineages (
  id text PRIMARY KEY,
  current_ref text NOT NULL UNIQUE,
  plan text NOT NULL,
  state text NOT NULL,
  commercial_expiry bigint NOT NULL CHECK (commercial_expiry >= 0),
  source_revision bigint NOT NULL CHECK (source_revision >= 0),
  revision bigint NOT NULL CHECK (revision > 0)
);
CREATE TABLE purchase_refs (
  ref text PRIMARY KEY,
  lineage_id text NOT NULL REFERENCES lineages(id),
  retired integer NOT NULL CHECK (retired IN (0, 1))
);
CREATE INDEX purchase_refs_lineage_idx ON purchase_refs (lineage_id);

CREATE TABLE bindings (
  lineage_id text NOT NULL REFERENCES lineages(id),
  installation text NOT NULL REFERENCES installations(id),
  issued bigint NOT NULL CHECK (issued > 0),
  expiry bigint NOT NULL CHECK (expiry > issued),
  revision bigint NOT NULL CHECK (revision > 0),
  receipt text NOT NULL,
  active integer NOT NULL CHECK (active IN (0, 1)),
  slot smallint,
  PRIMARY KEY (lineage_id, installation),
  CHECK ((active = 1 AND slot IS NOT NULL AND slot BETWEEN 1 AND 3)
      OR (active = 0 AND slot IS NULL)),
  UNIQUE (lineage_id, slot)
);

CREATE FUNCTION assign_commercial_binding_slot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, lifeos_commercial
AS $$
BEGIN
  IF NEW.active = 0 THEN
    NEW.slot := NULL;
  ELSE
    SELECT candidate INTO NEW.slot
    FROM generate_series(1, 3) AS candidate
    WHERE NOT EXISTS (
      SELECT 1 FROM bindings
      WHERE lineage_id = NEW.lineage_id AND slot = candidate
        AND installation <> NEW.installation
    )
    ORDER BY candidate LIMIT 1;
    IF NEW.slot IS NULL THEN
      RAISE EXCEPTION USING MESSAGE = 'Commercial installation limit', ERRCODE = '23514',
        CONSTRAINT = 'commercial_binding_capacity';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER assign_binding_slot BEFORE INSERT OR UPDATE OF active, slot, lineage_id, installation
ON bindings FOR EACH ROW EXECUTE FUNCTION assign_commercial_binding_slot();

CREATE TABLE requests (
  installation text NOT NULL REFERENCES installations(id),
  request_key text NOT NULL,
  input_hash text NOT NULL,
  attempt text NOT NULL,
  hold_until bigint NOT NULL CHECK (hold_until >= 0),
  nonce text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'retry', 'complete')),
  result text,
  generation uuid NOT NULL DEFAULT nullif(current_setting('lifeos.commercial_epoch', true), '')::uuid,
  PRIMARY KEY (installation, request_key)
);

CREATE TABLE events (
  id text PRIMARY KEY,
  purchase_ref text NOT NULL,
  result text NOT NULL
);

CREATE TABLE rate_windows (
  bucket text NOT NULL,
  start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits > 0),
  PRIMARY KEY (bucket, start)
);
CREATE INDEX rate_windows_start_idx ON rate_windows (start);

CREATE TABLE lab_configuration (
  name text PRIMARY KEY,
  value text NOT NULL
);
CREATE TABLE replacement_grants (
  id text PRIMARY KEY,
  lineage_id text NOT NULL REFERENCES lineages(id)
);
CREATE TABLE purchase_acknowledgements (
  purchase_ref text PRIMARY KEY,
  installation text NOT NULL REFERENCES installations(id),
  request_key text NOT NULL,
  attempt text NOT NULL,
  decision_at bigint NOT NULL,
  hold_until bigint NOT NULL CHECK (hold_until >= 0),
  source_revision bigint NOT NULL CHECK (source_revision >= 0),
  state text NOT NULL,
  plan text NOT NULL,
  commercial_expiry bigint NOT NULL CHECK (commercial_expiry >= 0),
  confirmed integer NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1))
);

ALTER TABLE nonces ENABLE ROW LEVEL SECURITY;
CREATE POLICY nonce_generation ON nonces
  USING (generation = nullif(current_setting('lifeos.commercial_epoch', true), '')::uuid);
ALTER TABLE requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY request_generation ON requests
  USING (generation = nullif(current_setting('lifeos.commercial_epoch', true), '')::uuid);
