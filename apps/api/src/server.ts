import { createArtifactBlobStoreFromEnv } from '@spectro/artifacts';
import {
  createManagedQuotaCustody,
  createSmtpEmailDeliveryPortFromEnv,
  NotificationSecretBox,
} from '@spectro/pipeline';
import { createClient } from '@clickhouse/client';
import postgres from 'postgres';

import { createApiApp } from './app.js';
import { resolveSelfServeConfig } from './self-serve.js';
import { PostgresSelfServeStore } from './postgres-self-serve.js';
import { createLocalProjectAuthorizer } from './auth.js';
import { ManagedOidcProvider, type HostedAuthOptions } from './hosted-auth.js';
import { PostgresAuthControlPlane } from './postgres-auth-control-plane.js';
import { PostgresOrganizationMemberStore } from './postgres-organization-members.js';
import { PostgresWorkspaceStore } from './postgres-workspaces.js';
import {
  createPostgresProjectUsageStore,
  PostgresProjectUsageStore,
} from './postgres-project-usage.js';
import { PostgresProjectWriteKeyStore } from './postgres-project-write-keys.js';
import { PostgresApiTokenStore } from './postgres-api-tokens.js';
import { PostgresReleaseArtifactStore } from './postgres-release-artifacts.js';
import { ClickHouseEventQueryStore } from './clickhouse-events.js';
import { ClickHouseLiveEventStore } from './clickhouse-live.js';
import { ClickHouseIssueQueryStore } from './clickhouse-issues.js';
import { ClickHouseNetworkQueryStore } from './clickhouse-network.js';
import { ClickHousePerformanceQueryStore } from './clickhouse-performance.js';
import { ClickHouseReleaseQueryStore } from './clickhouse-releases.js';
import { ClickHouseTimeseriesQueryStore } from './clickhouse-timeseries.js';
import { createPostgresIssueLifecycleStore } from './postgres-issue-lifecycle.js';
import { PostgresAlertingStore } from './postgres-alerting.js';
import {
  PostgresRetentionPolicyRepository,
  resolveApiRetentionConfig,
  verifyApiRetentionPrivileges,
} from './retention.js';

const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const issueLifecycleStore = createPostgresIssueLifecycleStore(process.env);
const authMode = process.env.SPECTRO_AUTH_MODE;
if (authMode !== undefined && authMode !== 'local' && authMode !== 'hosted') {
  throw new Error('SPECTRO_AUTH_MODE must be local or hosted');
}
if (process.env.NODE_ENV === 'production' && authMode !== 'hosted') {
  throw new Error('Production requires hosted authentication');
}
if (authMode === 'local' && process.env.NODE_ENV === 'production') {
  throw new Error('Local authentication cannot run in production');
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required authentication configuration: ${name}`);
  return value;
}

const retentionConfig = resolveApiRetentionConfig(process.env);
const controlPlaneSql =
  authMode === 'hosted' ? postgres(required('SPECTRO_POSTGRES_URL'), { max: 10 }) : undefined;
const localRetentionSql =
  retentionConfig.enabled && controlPlaneSql === undefined
    ? postgres(retentionConfig.postgresUrl, { max: 4 })
    : undefined;
const retentionSql = retentionConfig.enabled ? (controlPlaneSql ?? localRetentionSql) : undefined;
let retentionCustody: ReturnType<typeof createManagedQuotaCustody> | undefined;
if (retentionConfig.enabled && retentionSql !== undefined) {
  try {
    retentionCustody = createManagedQuotaCustody(retentionConfig.custodyConfig);
    await retentionCustody.verifyStartup();
    await verifyApiRetentionPrivileges(retentionSql);
  } catch (error) {
    await Promise.allSettled([localRetentionSql?.end(), controlPlaneSql?.end()]);
    throw error;
  }
}
const retentionOptions =
  retentionSql === undefined || retentionCustody === undefined
    ? undefined
    : {
        retentionPolicy: new PostgresRetentionPolicyRepository(retentionSql, {
          policyProtection: retentionCustody.policyProtection,
        }),
      };
const localProjectUsageStore =
  controlPlaneSql === undefined ? createPostgresProjectUsageStore(process.env) : undefined;
const projectUsageStore =
  controlPlaneSql === undefined
    ? localProjectUsageStore
    : new PostgresProjectUsageStore(controlPlaneSql);
const configuredIngestionEndpoint = process.env.SPECTRO_INGEST_PUBLIC_ENDPOINT;
const ingestionEndpoint =
  authMode !== 'hosted'
    ? undefined
    : (configuredIngestionEndpoint ??
      (process.env.NODE_ENV === 'production'
        ? required('SPECTRO_PUBLIC_ORIGIN') === 'https://localhost:5188'
          ? 'https://localhost:5188/ingest'
          : required('SPECTRO_INGEST_PUBLIC_ENDPOINT')
        : 'http://localhost:4401'));
if (ingestionEndpoint !== undefined) {
  const parsedIngestionEndpoint = new URL(ingestionEndpoint);
  if (
    parsedIngestionEndpoint.protocol !== 'https:' &&
    !(process.env.NODE_ENV !== 'production' && parsedIngestionEndpoint.protocol === 'http:')
  ) {
    throw new Error('SPECTRO_INGEST_PUBLIC_ENDPOINT must use HTTPS in production');
  }
  if (
    parsedIngestionEndpoint.username ||
    parsedIngestionEndpoint.password ||
    parsedIngestionEndpoint.search ||
    parsedIngestionEndpoint.hash
  ) {
    throw new Error('SPECTRO_INGEST_PUBLIC_ENDPOINT must not contain credentials or query data');
  }
}
const controlPlane =
  controlPlaneSql === undefined ? undefined : new PostgresAuthControlPlane(controlPlaneSql);
const apiTokens =
  controlPlaneSql === undefined ? undefined : new PostgresApiTokenStore(controlPlaneSql);
const releaseArtifacts =
  controlPlaneSql === undefined ? undefined : new PostgresReleaseArtifactStore(controlPlaneSql);
const alerting =
  controlPlaneSql === undefined
    ? undefined
    : new PostgresAlertingStore(controlPlaneSql, NotificationSecretBox.fromEnv(process.env));
const emailDelivery = createSmtpEmailDeliveryPortFromEnv(process.env);
const artifactBlobStore = createArtifactBlobStoreFromEnv(process.env);
const hostedAuth: HostedAuthOptions | undefined =
  controlPlane === undefined
    ? undefined
    : {
        publicOrigin: required('SPECTRO_PUBLIC_ORIGIN'),
        csrfSecret: required('SPECTRO_AUTH_CSRF_SECRET'),
        onLoginFailure: (reason, details) => {
          const diagnostic = [
            `hosted_auth_callback_failed reason=${reason}`,
            ...(details === undefined ? [] : [`category=${details.category}`]),
            ...(details?.oauthErrorCode === undefined
              ? []
              : [`oauth_error=${details.oauthErrorCode}`]),
            ...(details?.httpStatus === undefined ? [] : [`http_status=${details.httpStatus}`]),
          ].join(' ');
          process.stderr.write(`${diagnostic}\n`);
        },
        oidc: new ManagedOidcProvider({
          issuer: required('SPECTRO_OIDC_ISSUER'),
          clientId: required('SPECTRO_OIDC_CLIENT_ID'),
          clientSecret: required('SPECTRO_OIDC_CLIENT_SECRET'),
          redirectUri: `${required('SPECTRO_PUBLIC_ORIGIN')}/v1/auth/callback`,
        }),
        controlPlane,
      };
const selfServeConfig = resolveSelfServeConfig(process.env);
const app = createApiApp({
  ...(controlPlaneSql && hostedAuth
    ? { selfServe: { config: selfServeConfig, store: new PostgresSelfServeStore(controlPlaneSql) } }
    : {}),
  ...(controlPlaneSql === undefined
    ? {}
    : {
        workspaceStore: new PostgresWorkspaceStore(controlPlaneSql),
        organizationMemberStore: new PostgresOrganizationMemberStore(controlPlaneSql),
      }),
  ...(alerting === undefined ? {} : { alertingStore: alerting }),
  ...(projectUsageStore === undefined ? {} : { projectUsageStore }),
  ...(controlPlaneSql === undefined
    ? {}
    : { projectWriteKeyStore: new PostgresProjectWriteKeyStore(controlPlaneSql) }),
  ...(apiTokens === undefined
    ? {}
    : { apiTokenStore: apiTokens, machineTokenAuthorizer: apiTokens }),
  ...(releaseArtifacts === undefined ? {} : { releaseArtifactStore: releaseArtifacts }),
  ...(artifactBlobStore === undefined ? {} : { artifactBlobStore }),
  ...(emailDelivery === undefined ? {} : { emailDelivery }),
  ...(ingestionEndpoint === undefined ? {} : { ingestionEndpoint }),
  ...(hostedAuth === undefined
    ? { authorizer: createLocalProjectAuthorizer(authMode === 'local' ? process.env : {}) }
    : { hostedAuth }),
  eventStore: new ClickHouseEventQueryStore(clickhouse, {}, retentionOptions),
  liveStore: new ClickHouseLiveEventStore(clickhouse, retentionOptions),
  issueStore: new ClickHouseIssueQueryStore(clickhouse, {}, retentionOptions),
  networkStore: new ClickHouseNetworkQueryStore(clickhouse, {}, retentionOptions),
  performanceStore: new ClickHousePerformanceQueryStore(clickhouse, {}, retentionOptions),
  releaseStore: new ClickHouseReleaseQueryStore(clickhouse, retentionOptions),
  timeseriesStore: new ClickHouseTimeseriesQueryStore(clickhouse, {}, retentionOptions),
  issueLifecycleStore,
});
app.addHook('onClose', async () => {
  await Promise.all([
    clickhouse.close(),
    issueLifecycleStore.close(),
    localProjectUsageStore?.close(),
    localRetentionSql?.end(),
    controlPlane?.close(),
    emailDelivery?.close(),
  ]);
});
const port = Number(process.env.SPECTRO_API_PORT ?? 4400);
const host = process.env.SPECTRO_API_HOST ?? '0.0.0.0';

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}
