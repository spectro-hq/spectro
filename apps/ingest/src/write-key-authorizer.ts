export interface IngestWriteKeyGrant {
  /** Stable `project_write_keys.id`; never raw key material or its verifier. */
  readonly writeKeyId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly allowedOrigins: readonly string[];
}

export interface IngestWriteKeyAuthorizer {
  authorize(key: string): Promise<IngestWriteKeyGrant | undefined>;
}
