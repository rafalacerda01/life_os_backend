CREATE TABLE runtime_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  environment text NOT NULL CHECK (environment IN ('synthetic', 'homologation', 'production')),
  generation uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('recovery', 'ready'))
);

REVOKE ALL ON SCHEMA lifeos_commercial FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA lifeos_commercial FROM PUBLIC;
