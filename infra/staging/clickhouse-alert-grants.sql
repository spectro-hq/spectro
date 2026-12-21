-- Idempotent ADR-062 upgrade for existing staging volumes.
-- The processor needs SELECT only for fixed, bounded threshold aggregates on the event table.
GRANT SELECT ON spectro.events_v1 TO spectro_processor;
