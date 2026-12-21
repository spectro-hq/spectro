import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@clickhouse/client';
import { connect } from '@nats-io/transport-node';
import {
  ClickHouseEventQueryStore,
  ClickHouseIssueQueryStore,
  ClickHouseNetworkQueryStore,
  ClickHousePerformanceQueryStore,
  ClickHouseReleaseQueryStore,
  PostgresApiTokenStore,
  PostgresIssueLifecycleStore,
  PostgresReleaseArtifactStore,
  createApiApp,
  type HostedAuthOptions,
} from '@spectro/api';
import { LocalArtifactBlobStore, gzipBytesWithChecksum } from '@spectro/artifacts';
import { createIngestApp } from '@spectro/ingest';
import { McpServer, executeTool, runCli, validateToolOutput, type ToolName } from '@spectro/mcp';
import {
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  ensureJetStreamPipeline,
} from '@spectro/pipeline';
import {
  ClickHouseProcessedEventWriter,
  EventProcessor,
  PostgresSymbolicationStore,
  ProcessorWorker,
  SymbolicationService,
} from '@spectro/processor';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  validateEnvelope,
  validateEvent,
  type Envelope,
  type EventContext,
  type SpectroEvent,
} from '@spectro/protocol';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const describeIntegration = process.env.SPECTRO_INTEGRATION === '1' ? describe : describe.skip;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number): string {
  let value = n < 0 ? (-n << 1) + 1 : n << 1;
  let output = '';
  do {
    let digit = value & 31;
    value >>>= 5;
    if (value > 0) digit |= 32;
    output += B64[digit] ?? '';
  } while (value > 0);
  return output;
}

// gen line 1 col 0 -> src/checkout.ts line 42 (0-based 41), col 4, submitOrder
const sourceMapJson = JSON.stringify({
  version: 3,
  file: 'app.js',
  sources: ['src/checkout.ts'],
  names: ['submitOrder'],
  mappings: `${vlq(0)}${vlq(0)}${vlq(41)}${vlq(4)}${vlq(0)}`,
});

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('expected object');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected array');
  return value;
}

describeIntegration(
  'Issue #20 read-only MCP end-to-end against real PostgreSQL/ClickHouse/JetStream',
  () => {
    const sql = postgres(
      process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
      { max: 8 },
    );
    const clickhouse = createClient({
      url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
      username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
      password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
      database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
    });
    const suffix = uuidv7().replaceAll('-', '');
    const userId = `usr_mcp_${suffix}`;
    const orgId = `org_mcp_${suffix}`;
    const otherOrgId = `org_mcp2_${suffix}`;
    const projectId = `prj_mcp_${suffix}`;
    const secondProjectId = `prj_mcp_second_${suffix}`;
    const foreignProjectId = `prj_mcp_foreign_${suffix}`;
    const releaseVersion = '1.4.2-issue20';
    const sessionId = `ses_mcp_${suffix}`;
    const pageId = `page_mcp_${suffix}`;
    const baseTime = 1_789_368_500_000;
    const windowFrom = baseTime - 60_000;
    const windowTo = baseTime + 60_000;
    let blobDir = '';
    let apiUrl = '';
    let ingestUrl = '';
    let apiApp: ReturnType<typeof createApiApp> | undefined;
    let ingestApp: ReturnType<typeof createIngestApp> | undefined;
    let connection: Awaited<ReturnType<typeof connect>> | undefined;
    let tokenStore: PostgresApiTokenStore;
    let readToken = '';
    let writeToken = '';
    let secondProjectToken = '';
    let stagingToken = '';
    let foreignOrgToken = '';
    let expiredToken = '';
    let revokedToken = '';
    let revokeTokenId = '';
    let errorEventId = '';
    let fingerprint = '';

    function context(overrides: Partial<EventContext> = {}): EventContext {
      return {
        sdk: { name: '@spectro/browser', version: '0.1.0' },
        project: { id: projectId },
        environment: 'production',
        session: { id: sessionId, startedAt: baseTime + 1_000 },
        page: { id: pageId, url: 'https://shop.example/checkout', path: '/checkout' },
        release: { version: releaseVersion },
        ...overrides,
      };
    }

    type PayloadOf<T extends SpectroEvent['type']> = {
      session: SpectroEvent<'session'>['payload'];
      page: SpectroEvent<'page'>['payload'];
      error: SpectroEvent<'error'>['payload'];
      performance: SpectroEvent<'performance'>['payload'];
      network: SpectroEvent<'network'>['payload'];
      interaction: SpectroEvent<'interaction'>['payload'];
      custom: SpectroEvent<'custom'>['payload'];
    }[T];

    function event<T extends SpectroEvent['type']>(
      eventId: string,
      type: T,
      name: string,
      timestamp: number,
      payload: PayloadOf<T>,
    ): SpectroEvent {
      const candidate = {
        id: eventId,
        type,
        name,
        version: EVENT_VERSION,
        timestamp,
        context: context(),
        payload,
      };
      const validated = validateEvent(candidate);
      if (!validated.success) throw new Error('invalid integration fixture event');
      return validated.data;
    }

    beforeAll(async () => {
      blobDir = mkdtempSync(join(tmpdir(), 'spectro-issue20-mcp-'));
      await sql`INSERT INTO console_users (id, email) VALUES (${userId}, ${`mcp_${suffix}@example.test`})`;
      await sql`INSERT INTO organizations (id, name) VALUES (${orgId}, 'MCP Org'), (${otherOrgId}, 'Foreign Org')`;
      await sql`
      INSERT INTO organization_memberships (organization_id, user_id, role) VALUES
      (${orgId}, ${userId}, 'owner'), (${otherOrgId}, ${userId}, 'owner')
    `;
      await sql`
      INSERT INTO projects (id, organization_id, name) VALUES
      (${projectId}, ${orgId}, 'MCP Project'),
      (${secondProjectId}, ${orgId}, 'MCP Second Project'),
      (${foreignProjectId}, ${otherOrgId}, 'MCP Foreign Project')
    `;
      await sql`
      INSERT INTO project_environments (project_id, name) VALUES
      (${projectId}, 'production'), (${projectId}, 'staging'),
      (${secondProjectId}, 'production'), (${foreignProjectId}, 'production')
    `;
      tokenStore = new PostgresApiTokenStore(sql);
      const mint = async (input: {
        readonly label: string;
        readonly scopes: ('telemetry:read' | 'releases:write')[];
        readonly projectIds: string[];
        readonly environments: string[];
      }): Promise<{ readonly token: string; readonly id: string }> => {
        const created = await tokenStore.create({
          userId,
          organizationId: orgId,
          label: input.label,
          scopes: input.scopes,
          projectIds: input.projectIds,
          environments: input.environments,
          expiresInDays: 7,
        });
        return { token: created.token, id: created.metadata.id };
      };
      readToken = (
        await mint({
          label: 'MCP read',
          scopes: ['telemetry:read'],
          projectIds: [projectId],
          environments: ['production'],
        })
      ).token;
      writeToken = (
        await mint({
          label: 'MCP source map upload',
          scopes: ['releases:write'],
          projectIds: [projectId],
          environments: ['production'],
        })
      ).token;
      secondProjectToken = (
        await mint({
          label: 'MCP second project',
          scopes: ['telemetry:read'],
          projectIds: [secondProjectId],
          environments: ['production'],
        })
      ).token;
      stagingToken = (
        await mint({
          label: 'MCP staging only',
          scopes: ['telemetry:read'],
          projectIds: [projectId],
          environments: ['staging'],
        })
      ).token;
      const foreignCreated = await tokenStore.create({
        userId,
        organizationId: otherOrgId,
        label: 'MCP foreign organization',
        scopes: ['telemetry:read'],
        projectIds: [foreignProjectId],
        environments: ['production'],
        expiresInDays: 7,
      });
      foreignOrgToken = foreignCreated.token;
      const expired = await mint({
        label: 'MCP expired',
        scopes: ['telemetry:read'],
        projectIds: [projectId],
        environments: ['production'],
      });
      expiredToken = expired.token;
      await sql`
      UPDATE api_tokens
      SET created_at = now() - interval '10 days', expires_at = now() - interval '9 days'
      WHERE id = ${expired.id}
    `;
      const revoked = await mint({
        label: 'MCP revoked',
        scopes: ['telemetry:read'],
        projectIds: [projectId],
        environments: ['production'],
      });
      revokedToken = revoked.token;
      revokeTokenId = revoked.id;
      await tokenStore.revoke({ userId, organizationId: orgId, tokenId: revokeTokenId });

      const hostedAuth: HostedAuthOptions = {
        publicOrigin: 'https://console.issue20.test',
        csrfSecret: 'a-secret-with-at-least-thirty-two-bytes',
        oidc: {
          authorizationUrl: async () => new URL('https://issuer.issue20.test/authorize'),
          exchange: async () => ({ issuer: 'https://issuer.issue20.test', subject: 'subject' }),
        },
        controlPlane: {
          createLoginAttempt: async () => {},
          consumeLoginAttempt: async () => undefined,
          findOrCreateUser: async () => userId,
          createSession: async () => 'session',
          resolveSession: async () => undefined,
          authorizeProject: async () => undefined,
          revokeSession: async () => {},
        },
      };
      apiApp = createApiApp({
        hostedAuth,
        apiTokenStore: tokenStore,
        machineTokenAuthorizer: tokenStore,
        releaseArtifactStore: new PostgresReleaseArtifactStore(sql),
        artifactBlobStore: new LocalArtifactBlobStore({ rootDir: blobDir }),
        eventStore: new ClickHouseEventQueryStore(clickhouse),
        issueStore: new ClickHouseIssueQueryStore(clickhouse),
        performanceStore: new ClickHousePerformanceQueryStore(clickhouse),
        networkStore: new ClickHouseNetworkQueryStore(clickhouse),
        releaseStore: new ClickHouseReleaseQueryStore(clickhouse),
        issueLifecycleStore: new PostgresIssueLifecycleStore(sql),
      });
      apiUrl = await apiApp.listen({ host: '127.0.0.1', port: 0 });
    }, 60_000);

    afterAll(async () => {
      await apiApp?.close();
      await ingestApp?.close();
      await connection?.close();
      await sql`DELETE FROM issue_occurrence_observations WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM issue_lifecycle_history WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM issue_lifecycle WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM error_symbolication_decisions WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM release_artifacts WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM releases WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM workspace_audit_log WHERE organization_id IN ${sql([orgId, otherOrgId])}`;
      await sql`
      DELETE FROM api_token_environments WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id IN ${sql([orgId, otherOrgId])}
      )
    `;
      await sql`
      DELETE FROM api_token_projects WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id IN ${sql([orgId, otherOrgId])}
      )
    `;
      await sql`DELETE FROM api_tokens WHERE organization_id IN ${sql([orgId, otherOrgId])}`;
      await sql`DELETE FROM project_environments WHERE project_id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM projects WHERE id IN ${sql([projectId, secondProjectId, foreignProjectId])}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id IN ${sql([orgId, otherOrgId])}`;
      await sql`DELETE FROM organizations WHERE id IN ${sql([orgId, otherOrgId])}`;
      await sql`DELETE FROM console_users WHERE id = ${userId}`;
      await sql.end();
      await clickhouse.close();
      if (blobDir.length > 0) rmSync(blobDir, { recursive: true, force: true });
    }, 60_000);

    it('ingests an error, symbolicates via uploaded source map, and serves all six MCP tools over real HTTP', async () => {
      // 1. Upload source map through the real Product API with a releases:write token.
      const { compressed, sha256Checksum } = gzipBytesWithChecksum(
        Buffer.from(sourceMapJson, 'utf8'),
      );
      const stageResponse = await fetch(
        `${apiUrl}/v1/projects/${projectId}/releases/${encodeURIComponent(releaseVersion)}/artifacts/stage`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${writeToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            environment: 'production',
            artifactPath: '/assets/app.js',
            contentEncoding: 'gzip',
            contentBase64: compressed.toString('base64'),
            sha256Checksum,
          }),
        },
      );
      expect(stageResponse.status).toBe(201);
      const staged = record(await stageResponse.json());
      const stagingId = String(staged.stagingId);
      const finalizeResponse = await fetch(
        `${apiUrl}/v1/projects/${projectId}/releases/${encodeURIComponent(releaseVersion)}/artifacts/${stagingId}/finalize`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${writeToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ environment: 'production', sha256Checksum }),
        },
      );
      expect(finalizeResponse.status).toBe(201);
      const finalized = record(await finalizeResponse.json());
      const artifact = record(finalized.artifact);
      expect(artifact.status).toBe('eligible');

      // 2. Ingest a real envelope through ingestion + JetStream.
      connection = await connect({
        servers: process.env.SPECTRO_NATS_URL ?? 'nats://127.0.0.1:4222',
        name: `spectro-issue20-mcp-${suffix}`,
      });
      await ensureJetStreamPipeline(connection);
      ingestApp = createIngestApp({
        apiKey: 'sp_issue20_integration',
        store: new JetStreamAdmissionSink(connection, () => baseTime + 8_000),
      });
      ingestUrl = await ingestApp.listen({ host: '127.0.0.1', port: 0 });

      errorEventId = uuidv7();
      const pageEventId = uuidv7();
      const interactionEventId = uuidv7();
      const networkEventId = uuidv7();
      const performanceEventId = uuidv7();
      const customEventId = uuidv7();
      const sessionEventId = uuidv7();
      const events: SpectroEvent[] = [
        event(sessionEventId, 'session', 'session_start', baseTime + 1_000, {
          action: 'start',
        }),
        event(pageEventId, 'page', 'page_route_change', baseTime + 2_000, {
          action: 'route_change',
          from: '/cart',
          to: '/checkout',
        }),
        event(interactionEventId, 'interaction', 'element_click', baseTime + 3_000, {
          target: { monitorId: 'checkout-submit', tag: 'button', role: 'button' },
        }),
        event(networkEventId, 'network', 'fetch_request', baseTime + 4_000, {
          request: { method: 'POST', url: 'https://api.example/orders' },
          response: { status: 503 },
          timing: { start: 420, duration: 87 },
          initiator: 'fetch',
          success: false,
        }),
        event(errorEventId, 'error', 'runtime_error', baseTime + 5_000, {
          mechanism: 'runtime',
          name: 'TypeError',
          message: 'Checkout failed in issue20 integration',
          handled: false,
          stack: [
            {
              filename: 'https://shop.example/assets/app.js',
              function: 'e',
              line: 1,
              column: 1,
              inApp: true,
            },
          ],
        }),
        event(performanceEventId, 'performance', 'web_vital_lcp', baseTime + 6_000, {
          metric: 'lcp',
          value: 4_500,
          unit: 'ms',
          rating: 'poor',
          navigationType: 'navigate',
        }),
        event(customEventId, 'custom', 'checkout_started', baseTime + 7_000, {
          properties: { step: 'payment', cart_items: 2 },
        }),
      ];
      const envelope: Envelope = {
        version: ENVELOPE_VERSION,
        sentAt: baseTime + 8_000,
        items: events.map((item) => ({ type: 'event', payload: item })),
      };
      expect(validateEnvelope(envelope).success).toBe(true);
      const ingestResponse = await fetch(`${ingestUrl}/v1/envelope`, {
        method: 'POST',
        headers: {
          'x-spectro-key': 'sp_issue20_integration',
          'content-type': 'application/json',
        },
        body: JSON.stringify(envelope),
      });
      expect(ingestResponse.status).toBe(202);
      expect(await ingestResponse.json()).toEqual({ accepted: 7 });

      // 3. Process through the real JetStream consumer + symbolication.
      const source = await JetStreamAdmissionSource.create(connection);
      const blobStore = new LocalArtifactBlobStore({ rootDir: blobDir });
      const symbolication = new SymbolicationService({
        store: new PostgresSymbolicationStore(sql),
        blobStore,
      });
      let clockMs = baseTime + 10_000;
      const processor = new EventProcessor(
        new ClickHouseProcessedEventWriter(clickhouse),
        () => (clockMs += 1_000),
        symbolication,
      );
      const worker = new ProcessorWorker(source, processor);
      await vi.waitFor(
        async () => {
          await worker.runOnce(1_000);
          const result = await clickhouse.query({
            query: `
              SELECT
                count() AS count,
                countIf(event_id = {errorEventId:UUID} AND symbolication_status = 'symbolicated') AS symbolicated,
                maxIf(error_fingerprint, event_type = 'error') AS fingerprint
              FROM spectro.events_v1 FINAL
              WHERE project_id = {projectId:String}
            `,
            query_params: { projectId, errorEventId },
            format: 'JSONEachRow',
          });
          const rows = await result.json<{
            count: number;
            symbolicated: number;
            fingerprint: string;
          }>();
          expect(rows).toEqual([{ count: 7, symbolicated: 1, fingerprint: expect.any(String) }]);
          fingerprint = rows[0]?.fingerprint ?? '';
          expect(fingerprint).toMatch(/^[0-9a-f]{32}$/u);
        },
        { interval: 100, timeout: 15_000 },
      );

      // 4. Exercise all six MCP tools over the real HTTP Product API.
      const mcpEnv: NodeJS.ProcessEnv = {
        SPECTRO_API_TOKEN: readToken,
        SPECTRO_API_ORIGIN: apiUrl,
        SPECTRO_CONSOLE_ORIGIN: 'https://console.issue20.test',
      };
      const server = new McpServer({ env: mcpEnv });
      let nextId = 1;
      const initialize = record(
        JSON.parse(
          (await server.handleLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: nextId++,
              method: 'initialize',
              params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'issue20-integration', version: '1.0.0' },
              },
            }),
          )) ?? 'null',
        ),
      );
      expect(record(initialize.result).protocolVersion).toBe('2025-06-18');
      await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      );
      const callTool = async (
        name: ToolName,
        args: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        const raw = await server.handleLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: nextId++,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        );
        if (raw === null) throw new Error('missing MCP response');
        const response = record(JSON.parse(raw));
        const result = record(response.result);
        expect(result.isError).toBeUndefined();
        const content = array(result.content);
        const output: unknown = JSON.parse(String(record(content[0]).text));
        expect(validateToolOutput(name, output)).toEqual([]);
        expect(result.structuredContent).toEqual(output);
        return record(output);
      };
      const scope = {
        projectId,
        environment: 'production',
        from: windowFrom,
        to: windowTo,
      };
      const issues = await callTool('list_issues', scope);
      const issueRows = array(issues.issues).map(record);
      expect(issueRows).toHaveLength(1);
      expect(issueRows[0]).toMatchObject({
        fingerprint,
        name: 'TypeError',
        message: 'Checkout failed in issue20 integration',
        occurrenceCount: 1,
        affectedSessionCount: 1,
        status: 'open',
        latestRelease: releaseVersion,
        latestEventId: errorEventId,
      });

      const evidence = await callTool('get_issue_evidence', { ...scope, fingerprint });
      expect(evidence.evidenceFound).toBe(true);
      expect(evidence.lifecycle).toEqual({ status: 'open' });
      expect(evidence.lifecycleHistoryComplete).toBe(true);
      expect(evidence.lifecycleHistory).toEqual([]);
      expect(evidence.observedReleases).toEqual([releaseVersion]);
      const occurrences = array(evidence.occurrences).map(record);
      expect(occurrences).toHaveLength(1);
      const occurrence = occurrences[0];
      if (occurrence === undefined) throw new Error('missing occurrence');
      expect(occurrence.eventId).toBe(errorEventId);
      expect(record(occurrence.processing).symbolication).toMatchObject({
        status: 'symbolicated',
        artifactId: artifact.id,
      });
      const frames = array(record(occurrence.stack).frames).map(record);
      expect(frames[0]).toMatchObject({
        mapped: true,
        original: {
          filename: 'src/checkout.ts',
          function: 'submitOrder',
          line: 42,
          column: 5,
        },
      });

      const timeline = await callTool('get_session_timeline', {
        ...scope,
        sessionId,
        limit: 20,
      });
      expect(timeline.order).toEqual({ direction: 'ascending', sort: ['timestamp', 'eventId'] });
      const timelineEvents = array(timeline.events).map(record);
      expect(timelineEvents.map((item) => item.name)).toEqual([
        'session_start',
        'page_route_change',
        'element_click',
        'fetch_request',
        'runtime_error',
        'web_vital_lcp',
        'checkout_started',
      ]);
      expect(timelineEvents.map((item) => item.timestamp)).toEqual([
        baseTime + 1_000,
        baseTime + 2_000,
        baseTime + 3_000,
        baseTime + 4_000,
        baseTime + 5_000,
        baseTime + 6_000,
        baseTime + 7_000,
      ]);
      const errorTimelineEvent = timelineEvents[4];
      if (errorTimelineEvent === undefined) throw new Error('missing error event');
      const errorTimelineFrames = array(
        record(record(errorTimelineEvent.payload).stack).frames,
      ).map(record);
      expect(errorTimelineFrames[0]).toMatchObject({
        mapped: true,
        original: { filename: 'src/checkout.ts', function: 'submitOrder' },
      });
      const networkTimelineEvent = timelineEvents[3];
      if (networkTimelineEvent === undefined) throw new Error('missing network event');
      expect(record(networkTimelineEvent.payload)).toMatchObject({
        request: { method: 'POST', url: 'https://api.example/orders' },
        response: { status: 503 },
        success: false,
      });

      const releaseHealth = await callTool('get_release_health', {
        ...scope,
        releases: [releaseVersion],
      });
      expect(releaseHealth.scan).toEqual({
        startedFromBeginning: true,
        status: 'all_requested_found',
        pagesScanned: 1,
        releasesScanned: 1,
      });
      const releaseResults = array(releaseHealth.releases).map(record);
      expect(releaseResults[0]).toMatchObject({
        requestedRelease: releaseVersion,
        status: 'found',
        health: {
          release: releaseVersion,
          eventCount: 7,
          errorCount: 1,
          affectedSessionCount: 1,
          poorPerformanceCount: 1,
          networkFailureCount: 1,
        },
      });
      const missingRelease = await callTool('get_release_health', {
        ...scope,
        releases: ['9.9.9-no-such-release'],
      });
      expect(missingRelease.scan).toMatchObject({
        startedFromBeginning: true,
        status: 'complete',
      });
      expect(missingRelease.releases).toEqual([
        { requestedRelease: '9.9.9-no-such-release', status: 'not_found_in_window' },
      ]);

      const performance = await callTool('list_performance_groups', {
        ...scope,
        metric: 'lcp',
        release: releaseVersion,
      });
      const performanceGroups = array(performance.groups).map(record);
      expect(performanceGroups).toHaveLength(1);
      expect(performanceGroups[0]).toMatchObject({
        metric: 'lcp',
        unit: 'ms',
        pagePath: '/checkout',
        sampleCount: 1,
        poorCount: 1,
        latestRelease: releaseVersion,
        latestEventId: performanceEventId,
      });

      const network = await callTool('list_network_groups', {
        ...scope,
        initiator: 'fetch',
        success: false,
      });
      expect(network.durationUnit).toBe('ms');
      const networkGroups = array(network.groups).map(record);
      expect(networkGroups).toHaveLength(1);
      expect(networkGroups[0]).toMatchObject({
        initiator: 'fetch',
        method: 'POST',
        url: 'https://api.example/orders',
        pagePath: '/checkout',
        requestCount: 1,
        failureCount: 1,
        status5xxCount: 1,
        latestStatus: 503,
        latestRelease: releaseVersion,
        latestEventId: networkEventId,
      });

      // 5. CLI executes the same read path against the real API.
      let cliStdout = '';
      let cliStderr = '';
      const cliExit = await runCli(
        [
          'list-issues',
          '--project-id',
          projectId,
          '--environment',
          'production',
          '--from',
          String(windowFrom),
          '--to',
          String(windowTo),
        ],
        {
          env: mcpEnv,
          stdout: (text) => {
            cliStdout += text;
          },
          stderr: (text) => {
            cliStderr += text;
          },
        },
      );
      expect(cliExit).toBe(0);
      expect(cliStderr).toBe('');
      expect(validateToolOutput('list_issues', JSON.parse(cliStdout))).toEqual([]);
      expect(cliStdout).not.toContain(readToken);

      // 6. Real HTTP machine-token scope/allowlist/expiry/revocation/isolation checks.
      const eventsUrl = `${apiUrl}/v1/projects/${projectId}/events?environment=production&from=${windowFrom}&to=${windowTo}`;
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- small local helper over fetch.
      const direct = async (
        url: string,
        token: string | undefined,
      ): Promise<{ readonly status: number; readonly text: string }> => {
        const response = await fetch(url, {
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
        });
        return { status: response.status, text: await response.text() };
      };
      const deniedMatrix: Array<[string, string | undefined, number]> = [
        [eventsUrl, undefined, 401],
        [eventsUrl, 'sp_browser_write_key', 401],
        [eventsUrl, writeToken, 403],
        [
          `${apiUrl}/v1/projects/${secondProjectId}/events?environment=production&from=${windowFrom}&to=${windowTo}`,
          readToken,
          403,
        ],
        [
          `${apiUrl}/v1/projects/${projectId}/events?environment=staging&from=${windowFrom}&to=${windowTo}`,
          readToken,
          403,
        ],
        [
          `${apiUrl}/v1/projects/${foreignProjectId}/events?environment=production&from=${windowFrom}&to=${windowTo}`,
          readToken,
          403,
        ],
        [
          `${apiUrl}/v1/projects/${foreignProjectId}/events?environment=production&from=${windowFrom}&to=${windowTo}`,
          foreignOrgToken,
          200,
        ],
        [
          `${apiUrl}/v1/projects/${secondProjectId}/events?environment=production&from=${windowFrom}&to=${windowTo}`,
          secondProjectToken,
          200,
        ],
        [eventsUrl, expiredToken, 401],
        [eventsUrl, revokedToken, 401],
        [
          `${apiUrl}/v1/projects/${projectId}/events?environment=staging&from=${windowFrom}&to=${windowTo}`,
          stagingToken,
          200,
        ],
      ];
      for (const [url, token, status] of deniedMatrix) {
        // oxlint-disable-next-line no-await-in-loop -- independent authorization matrix.
        const result = await direct(url, token);
        expect(result.status).toBe(status);
        expect(token === undefined || !result.text.includes(token)).toBe(true);
      }
      const mutation = await fetch(`${apiUrl}/v1/projects/${projectId}/issues/${fingerprint}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${readToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ environment: 'production', status: 'resolved' }),
      });
      expect(mutation.status).toBe(403);

      const forbiddenTool = await executeTool('list_issues', scope, {
        env: { ...mcpEnv, SPECTRO_API_TOKEN: writeToken },
      }).catch((error: unknown) => error);
      expect(forbiddenTool).toMatchObject({ code: 'forbidden' });
      const wrongProjectTool = await executeTool(
        'list_issues',
        { ...scope, projectId: secondProjectId },
        { env: mcpEnv },
      ).catch((error: unknown) => error);
      expect(wrongProjectTool).toMatchObject({ code: 'forbidden' });
      const revokedTool = await executeTool('list_issues', scope, {
        env: { ...mcpEnv, SPECTRO_API_TOKEN: revokedToken },
      }).catch((error: unknown) => error);
      expect(revokedTool).toMatchObject({ code: 'invalid_token' });
      const expiredTool = await executeTool('list_issues', scope, {
        env: { ...mcpEnv, SPECTRO_API_TOKEN: expiredToken },
      }).catch((error: unknown) => error);
      expect(expiredTool).toMatchObject({ code: 'invalid_token' });
    }, 90_000);
  },
);
