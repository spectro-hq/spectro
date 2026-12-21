ALTER TABLE spectro.events_v1
    ADD COLUMN IF NOT EXISTS admitted_at_ms UInt64 DEFAULT 0 AFTER envelope_sent_at_ms,
    ADD COLUMN IF NOT EXISTS fingerprint_version UInt16 DEFAULT 1 AFTER error_fingerprint,
    ADD COLUMN IF NOT EXISTS symbolication_status LowCardinality(String) DEFAULT '' AFTER fingerprint_version,
    ADD COLUMN IF NOT EXISTS selected_artifact_id String DEFAULT '' AFTER symbolication_status,
    ADD COLUMN IF NOT EXISTS symbolicated_frames_json String DEFAULT '' CODEC(ZSTD(3)) AFTER selected_artifact_id;
