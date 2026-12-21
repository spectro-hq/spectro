CREATE TABLE releases (
  project_id varchar(128) NOT NULL,
  organization_id varchar(128) NOT NULL,
  release_version varchar(128) NOT NULL CHECK (
    release_version = trim(release_version)
    AND char_length(release_version) BETWEEN 1 AND 128
  ),
  environment varchar(64) NULL CHECK (
    environment IS NULL
    OR (environment = trim(environment) AND char_length(environment) BETWEEN 1 AND 64)
  ),
  created_by_token_id varchar(128) NULL REFERENCES api_tokens (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, release_version),
  FOREIGN KEY (project_id, organization_id)
    REFERENCES projects (id, organization_id) ON DELETE CASCADE
);

CREATE INDEX releases_organization_idx ON releases (organization_id, project_id, release_version);

CREATE TABLE release_artifacts (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^art_[A-Za-z0-9_-]{1,120}$'),
  project_id varchar(128) NOT NULL,
  release_version varchar(128) NOT NULL,
  debug_id varchar(128) NULL CHECK (
    debug_id IS NULL
    OR (
      debug_id = lower(trim(debug_id))
      AND char_length(debug_id) BETWEEN 1 AND 128
      AND debug_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{16,128}$'
    )
  ),
  artifact_path varchar(1024) NOT NULL CHECK (
    artifact_path = trim(artifact_path)
    AND char_length(artifact_path) BETWEEN 1 AND 1024
    AND artifact_path LIKE '/%'
    AND artifact_path NOT LIKE '%?%'
    AND artifact_path NOT LIKE '%#%'
    AND artifact_path NOT LIKE '%\\%'
    AND artifact_path NOT LIKE '%//%'
    AND artifact_path NOT LIKE '%/../%'
    AND artifact_path NOT LIKE '%/..'
    AND artifact_path NOT LIKE '%/./%'
    AND artifact_path NOT LIKE '%/.'
  ),
  blob_key varchar(512) NOT NULL CHECK (
    char_length(trim(blob_key)) BETWEEN 1 AND 512
    AND blob_key NOT LIKE '/%'
    AND blob_key NOT LIKE '%..%'
    AND blob_key NOT LIKE '%\\%'
  ),
  sha256_checksum char(64) NOT NULL CHECK (sha256_checksum ~ '^[0-9a-f]{64}$'),
  compressed_bytes bigint NOT NULL CHECK (compressed_bytes > 0),
  uncompressed_bytes bigint NOT NULL CHECK (uncompressed_bytes > 0),
  source_count integer NOT NULL CHECK (source_count >= 0),
  mapping_token_count integer NOT NULL CHECK (mapping_token_count >= 0),
  status varchar(16) NOT NULL CHECK (status IN ('staged', 'eligible')),
  uploaded_by_token_id varchar(128) NULL REFERENCES api_tokens (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finalized_at timestamptz NULL,
  CHECK ((status = 'eligible') = (finalized_at IS NOT NULL)),
  FOREIGN KEY (project_id, release_version)
    REFERENCES releases (project_id, release_version) ON DELETE CASCADE
);

CREATE UNIQUE INDEX release_artifacts_project_debug_id_eligible_idx
  ON release_artifacts (project_id, debug_id)
  WHERE status = 'eligible' AND debug_id IS NOT NULL;

CREATE UNIQUE INDEX release_artifacts_project_release_path_eligible_idx
  ON release_artifacts (project_id, release_version, artifact_path)
  WHERE status = 'eligible';

CREATE INDEX release_artifacts_project_status_idx
  ON release_artifacts (project_id, status, release_version, id);

CREATE TABLE error_symbolication_decisions (
  event_id uuid PRIMARY KEY,
  project_id varchar(128) NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  selected_artifact_id varchar(128) NULL REFERENCES release_artifacts (id) ON DELETE RESTRICT,
  symbolication_status varchar(32) NOT NULL CHECK (
    symbolication_status IN ('symbolicated', 'partial', 'missing_artifact', 'not_applicable')
  ),
  fingerprint_version integer NOT NULL CHECK (fingerprint_version IN (1, 2)),
  error_fingerprint varchar(128) NOT NULL CHECK (error_fingerprint ~ '^[0-9a-f]{32}$'),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX error_symbolication_decisions_decided_at_idx
  ON error_symbolication_decisions (decided_at);

CREATE INDEX error_symbolication_decisions_artifact_idx
  ON error_symbolication_decisions (selected_artifact_id)
  WHERE selected_artifact_id IS NOT NULL;

ALTER TABLE workspace_audit_log
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_token_id varchar(128) NULL REFERENCES api_tokens (id),
  ADD CONSTRAINT workspace_audit_log_actor_present_check
    CHECK ((actor_id IS NOT NULL) <> (actor_token_id IS NOT NULL));

ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_action_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_action_check
  CHECK (action IN (
    'organization.created', 'project.created', 'api_key.created', 'api_key.revoked',
    'invitation.created', 'invitation.revoked', 'invitation.accepted',
    'member.role_changed', 'member.removed', 'api_token.created', 'api_token.revoked',
    'release_artifact.finalized'
  ));

ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_resource_id_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_resource_id_check
  CHECK (resource_id ~ '^(org|prj|key|inv|usr|tok|art)_[A-Za-z0-9_-]{1,120}$');
