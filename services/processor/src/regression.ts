import type { Sql } from 'postgres';

import { queueSourceAlert } from './alert-store.js';
import type { ProcessedEvent, ProcessedEventObserver } from './processor.js';

export type IssueObservationOutcome =
  | 'historical_only'
  | 'observed'
  | 'new_issue'
  | 'regressed'
  | 'ignored';

interface LifecycleRow {
  readonly status: 'open' | 'resolved' | 'ignored';
  readonly resolved_at: Date | null;
  readonly resolved_release_version: string | null;
}

interface ObservationRow {
  readonly id: string | number;
  readonly first_observed_at: Date;
}

interface EligibilityRow {
  readonly admission_after: boolean;
  readonly observation_after: boolean;
  readonly timestamp_allowed: boolean;
  readonly old_release: boolean;
  readonly new_release: boolean;
}

export class PostgresIssueOccurrenceObserver implements ProcessedEventObserver {
  readonly #sql: Sql;
  readonly #allowedClientClockSkewMs: number;

  constructor(sql: Sql, allowedClientClockSkewMs = 300_000) {
    if (
      !Number.isInteger(allowedClientClockSkewMs) ||
      allowedClientClockSkewMs < 0 ||
      allowedClientClockSkewMs > 900_000
    ) {
      throw new Error('The allowed client clock skew must be between 0 and 900000 milliseconds.');
    }
    this.#sql = sql;
    this.#allowedClientClockSkewMs = allowedClientClockSkewMs;
  }

  async observeAll(events: readonly ProcessedEvent[]): Promise<void> {
    for (const event of events) {
      // oxlint-disable-next-line no-await-in-loop -- each issue decision is its own ordered PostgreSQL transaction.
      await this.observe(event);
    }
  }

  async observe(processed: ProcessedEvent): Promise<IssueObservationOutcome> {
    const { event, processing } = processed;
    const fingerprint = processing.errorFingerprint;
    const admittedAt = processing.admittedAt;
    if (
      event.type !== 'error' ||
      fingerprint === undefined ||
      !/^[0-9a-f]{32}$/.test(fingerprint) ||
      admittedAt === undefined ||
      !Number.isSafeInteger(admittedAt) ||
      admittedAt <= 0
    ) {
      return 'historical_only';
    }
    const projectId = event.context.project.id;
    const environment = event.context.environment;
    const releaseVersion = event.context.release?.version;
    return this.#sql.begin(async (sql) => {
      await sql`
        SELECT pg_advisory_xact_lock(
          hashtext('spectro_issue:' || ${projectId}),
          hashtext(${environment} || ':' || ${fingerprint})
        )
      `;
      const [initialLifecycle] = await sql<LifecycleRow[]>`
        SELECT status, resolved_at, resolved_release_version
        FROM issue_lifecycle
        WHERE project_id = ${projectId} AND environment = ${environment}
          AND fingerprint = ${fingerprint}
        FOR UPDATE
      `;
      const [prior] = await sql<{ readonly present: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM issue_occurrence_observations
          WHERE project_id = ${projectId} AND environment = ${environment}
            AND fingerprint = ${fingerprint}
        ) AS present
      `;
      const firstIssueObservation = prior?.present !== true;
      const [insertedObservation] = await sql<ObservationRow[]>`
        INSERT INTO issue_occurrence_observations (
          project_id, environment, fingerprint, event_id, admitted_at_ms,
          event_timestamp_ms, release_version, first_observed_at
        ) VALUES (
          ${projectId}, ${environment}, ${fingerprint}, ${event.id}, ${admittedAt},
          ${event.timestamp}, ${releaseVersion ?? null}, transaction_timestamp()
        )
        ON CONFLICT (project_id, environment, fingerprint, event_id) DO NOTHING
        RETURNING id, first_observed_at
      `;
      const isNewObservation = insertedObservation !== undefined;
      if (initialLifecycle === undefined) {
        await sql`
          INSERT INTO issue_lifecycle (project_id, environment, fingerprint, status)
          VALUES (${projectId}, ${environment}, ${fingerprint}, 'open')
          ON CONFLICT (project_id, environment, fingerprint) DO NOTHING
        `;
        if (isNewObservation && firstIssueObservation) {
          await queueSourceAlert(sql, {
            projectId,
            environment,
            fingerprint,
            eventId: event.id,
            admittedAt,
            ...(releaseVersion === undefined ? {} : { releaseVersion }),
            ruleType: 'new_issue',
          });
          return 'new_issue';
        }
        return 'observed';
      }
      if (initialLifecycle.status === 'ignored') return 'ignored';
      if (initialLifecycle.status === 'open') {
        if (isNewObservation && firstIssueObservation) {
          await queueSourceAlert(sql, {
            projectId,
            environment,
            fingerprint,
            eventId: event.id,
            admittedAt,
            ...(releaseVersion === undefined ? {} : { releaseVersion }),
            ruleType: 'new_issue',
          });
          return 'new_issue';
        }
        return 'observed';
      }
      if (!isNewObservation || initialLifecycle.resolved_at === null) return 'historical_only';

      const [eligibility] = await sql<EligibilityRow[]>`
        SELECT
          to_timestamp(${admittedAt} / 1000.0) > lifecycle.resolved_at AS admission_after,
          observation.first_observed_at > lifecycle.resolved_at AS observation_after,
          to_timestamp(${event.timestamp} / 1000.0) >= lifecycle.resolved_at
            - (${this.#allowedClientClockSkewMs} * interval '1 millisecond') AS timestamp_allowed,
          EXISTS (
            SELECT 1 FROM releases AS release
            WHERE release.project_id = lifecycle.project_id
              AND release.release_version = ${releaseVersion ?? ''}
              AND (release.environment IS NULL OR release.environment = lifecycle.environment)
              AND release.created_at <= lifecycle.resolved_at
          ) AS old_release,
          EXISTS (
            SELECT 1 FROM releases AS release
            WHERE release.project_id = lifecycle.project_id
              AND release.release_version = ${releaseVersion ?? ''}
              AND (release.environment IS NULL OR release.environment = lifecycle.environment)
              AND release.created_at > lifecycle.resolved_at
          ) AS new_release
        FROM issue_lifecycle AS lifecycle
        JOIN issue_occurrence_observations AS observation
          ON observation.project_id = lifecycle.project_id
          AND observation.environment = lifecycle.environment
          AND observation.fingerprint = lifecycle.fingerprint
          AND observation.event_id = ${event.id}
        WHERE lifecycle.project_id = ${projectId}
          AND lifecycle.environment = ${environment}
          AND lifecycle.fingerprint = ${fingerprint}
      `;
      const resolvedRelease =
        releaseVersion !== undefined &&
        releaseVersion === initialLifecycle.resolved_release_version;
      const eligible =
        eligibility?.admission_after === true &&
        eligibility.observation_after === true &&
        !resolvedRelease &&
        !eligibility.old_release &&
        (eligibility.new_release || eligibility.timestamp_allowed);
      if (!eligible) return 'historical_only';

      const [reopened] = await sql<{ readonly status: string }[]>`
        UPDATE issue_lifecycle
        SET status = 'open', updated_at = transaction_timestamp(), resolved_at = NULL,
          resolved_release_version = NULL, observed_admission_watermark_ms = 0,
          observation_cursor = 0
        WHERE project_id = ${projectId} AND environment = ${environment}
          AND fingerprint = ${fingerprint} AND status = 'resolved'
        RETURNING status
      `;
      if (reopened === undefined) return 'observed';
      await sql`
        INSERT INTO issue_lifecycle_history (
          project_id, environment, fingerprint, previous_status, status,
          actor_id, action, source_event_id, source_admitted_at_ms, source_release_version
        ) VALUES (
          ${projectId}, ${environment}, ${fingerprint}, 'resolved', 'open',
          'system', 'regression', ${event.id}, ${admittedAt}, ${releaseVersion ?? null}
        )
      `;
      await queueSourceAlert(sql, {
        projectId,
        environment,
        fingerprint,
        eventId: event.id,
        admittedAt,
        ...(releaseVersion === undefined ? {} : { releaseVersion }),
        ruleType: 'issue_regression',
      });
      return 'regressed';
    });
  }
}
