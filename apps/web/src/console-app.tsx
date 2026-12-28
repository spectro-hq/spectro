import { ConsoleShell } from './console-shell.js';
import { fetchConsoleSession, hasHostedLoginFailure, hostedConsole } from './auth-client.js';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Link,
  Outlet,
  useLocation,
  useNavigate,
  useRouterState,
  type RouterHistory,
} from '@tanstack/react-router';
import { useEffect, useMemo, useState, type FormEvent } from 'react';

import {
  fetchEventPage,
  isEventName,
  isEventType,
  parseExplorerSearch,
  pickBaseSearch,
  TIME_RANGES,
  type EventListItem,
  type EventListPage,
  type ExplorerSearch,
} from './event-query.js';
import { createIllustrativePage } from './illustrative-events.js';
import { createIllustrativeIssues } from './illustrative-issues.js';
import {
  CommittedInput,
  ExplorerCommandDeck,
  IllustrativeBanner,
  LocalConnectionPanel,
  relativeTime,
  TimeRangeSelect,
  useExplorerConnection,
} from './console-shared.js';
import {
  fetchIssueHistory,
  fetchIssuePage,
  parseIssueSearch,
  updateIssueStatus,
  type ErrorIssue,
  type IssuePage,
  type IssueSearch,
  type IssueStatus,
} from './issue-query.js';
import {
  EventDetail,
  eventTypeLabels,
  formatTimestamp,
  formatTimelineTimestamp,
  formatDateTime,
  eventSummary,
  type DetailTab,
} from './event-detail.js';
import { IssueInvestigationPromptButton } from './mcp-copy-control.js';
import { ProjectSettings } from './project-settings.js';
import { parseNetworkSearch } from './network-query.js';
import { parsePerformanceSearch } from './performance-query.js';
import { parseReleaseSearch } from './release-query.js';
import { parseSchemaSearch } from './schema-navigation.js';
import { parseSettingsSearch } from './settings-navigation.js';
import { parseSessionSearch, type SessionSearch } from './session-query.js';
import { orderEventsChronologically } from './session-timeline.js';
import { SpectroIcon, SpectroMark } from './spectro-icons.js';
import { WorkspaceContext } from './workspace-context.js';
import { EnrichedFilterFields } from './enriched-filter-bar.js';
import {
  createIllustrativeEventsTimeseries,
  createIllustrativeIssuesTimeseries,
} from './illustrative-timeseries.js';
import {
  countActiveEnrichedFilters,
  EMPTY_ENRICHED_FILTERS,
  fetchEventsTimeseries,
  fetchIssuesTimeseries,
  pickEnrichedFilterSearch,
  resolveQueryWindow,
  type EnrichedFilterSearch,
} from './timeseries-query.js';
import { TrendChartPanel } from './trend-chart-panel.js';
import {
  createOrganization,
  createProject,
  fetchOrganizationProjects,
  fetchOrganizations,
  type OrganizationSummary,
  type ProjectSummary,
} from './workspace-client.js';

function AppFrame() {
  const location = useLocation();
  const loginFailed = hasHostedLoginFailure(location.searchStr);
  const onboarding = location.pathname === '/onboarding';
  const loginHref = onboarding ? '/v1/auth/login?returnTo=%2Fapp%2Fonboarding' : '/v1/auth/login';
  const session = useQuery({
    queryKey: ['console-session'],
    queryFn: fetchConsoleSession,
    enabled: hostedConsole,
    retry: false,
  });
  // Joining must not force a new user through organization creation first.
  if (location.pathname === '/invite') return <Outlet />;
  if (hostedConsole && session.isPending) {
    return (
      <main className="workspace-gate">
        <section className="workspace-setup-panel auth-gate-panel">
          <a className="wordmark workspace-setup-brand" href="/app/" aria-label="Spectro">
            <SpectroMark />
            <span>spectro</span>
          </a>
          <p className="workspace-intro" aria-live="polite">
            Checking your session…
          </p>
        </section>
      </main>
    );
  }
  if (hostedConsole && session.isError) {
    if (loginFailed && session.error.message === 'signed_out') {
      return (
        <main className="workspace-gate">
          <section className="workspace-error-panel" aria-labelledby="auth-error-title">
            <h1 id="auth-error-title">We couldn’t complete sign-in</h1>
            <p role="alert">
              If you just created your account, verify your email using the link in your inbox, then
              try again.
            </p>
            <a className="primary-button" href={loginHref}>
              Try sign-in again
            </a>
          </section>
        </main>
      );
    }
    return (
      <main className="workspace-gate">
        <section
          className="workspace-setup-panel auth-gate-panel"
          aria-labelledby="auth-gate-title"
        >
          <a className="wordmark workspace-setup-brand" href="/app/" aria-label="Spectro">
            <SpectroMark />
            <span>spectro</span>
          </a>
          <h1 id="auth-gate-title">
            {session.error.message === 'signed_out' ? 'Sign in to Spectro' : 'Session unavailable'}
          </h1>
          <p className="workspace-intro">
            {session.error.message === 'signed_out'
              ? 'Your workspace requires a secure session.'
              : 'The service could not verify your session. Please try again.'}
          </p>
          <a className="primary-button" href={loginHref}>
            Sign in
          </a>
        </section>
      </main>
    );
  }
  if (onboarding) return <Outlet key={session.data?.userId} />;
  if (hostedConsole) return <WorkspaceGate />;
  return <Outlet />;
}

function WorkspaceGate() {
  // Gate on the committed match generation — the leaf's pathname and the root
  // match's search are exactly what <Outlet/> renders. `location` and
  // `resolvedLocation` commit at different times than the match tree, so
  // validating either can let Outlet mount a stale match (and fire its
  // queries) while a scope normalization is still in flight.
  const pathname = useRouterState({
    select: (state) => state.matches[state.matches.length - 1]?.pathname ?? state.location.pathname,
  });
  const search = useRouterState({
    select: (state) =>
      (state.matches[0]?.search ?? state.location.search) as Record<string, unknown>,
  });
  const searchParam = (key: string): string | undefined => {
    const value = search[key];
    return typeof value === 'string' ? value : undefined;
  };
  const organizationsQuery = useQuery({
    queryKey: ['organizations'],
    queryFn: ({ signal }) => fetchOrganizations(signal),
    retry: 1,
  });
  const organizations = organizationsQuery.data ?? [];
  const projectQueries = useQueries({
    queries: organizations.map((organization) => ({
      queryKey: ['organization-projects', organization.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchOrganizationProjects(organization.id, signal),
      retry: 1,
    })),
  });

  if (organizationsQuery.isPending) return <WorkspaceLoading />;
  if (organizationsQuery.isError) {
    return (
      <WorkspaceError
        onRetry={() => void organizationsQuery.refetch()}
        message="We couldn't load your organizations. Your session is safe; try again in a moment."
      />
    );
  }
  if (organizations.length === 0) return <WorkspaceSetup />;
  if (projectQueries.some((query) => query.isPending)) return <WorkspaceLoading />;
  if (projectQueries.some((query) => query.isError)) {
    return (
      <WorkspaceError
        onRetry={() => {
          void organizationsQuery.refetch();
          for (const query of projectQueries) void query.refetch();
        }}
        message="We couldn't load your projects. Your session is safe; try again in a moment."
      />
    );
  }

  const projects = projectQueries.flatMap((query) => query.data ?? []);
  // Membership is organization-scoped and remains usable before a project exists.
  if (
    pathname === '/settings' &&
    (searchParam('section') === 'members' || searchParam('section') === 'tokens')
  ) {
    const requestedOrganization = searchParam('organization');
    if (organizations.some((item) => item.id === requestedOrganization))
      return <WorkspaceContent organizations={organizations} projects={projects} />;
  }
  if (projects.length === 0) {
    const initialOrganization = organizations[0];
    return initialOrganization === undefined ? (
      <WorkspaceSetup />
    ) : (
      <WorkspaceSetup initialOrganization={initialOrganization} />
    );
  }

  const requestedProjectId = searchParam('project');
  const selectedProject = projects.find((project) => project.id === requestedProjectId);
  const project =
    selectedProject ??
    projects.find((item) => item.organizationId === searchParam('organization')) ??
    projects[0];
  if (project === undefined) return <WorkspaceSetup />;
  const environment = searchParam('environment');
  const nextEnvironment =
    environment && project.environments.includes(environment)
      ? environment
      : (project.environments[0] ?? 'production');
  const selectionIsCurrent =
    selectedProject !== undefined &&
    searchParam('organization') === project.organizationId &&
    environment === nextEnvironment &&
    searchParam('source') === 'live';

  if (!selectionIsCurrent) {
    const resetRouteState = selectedProject === undefined || searchParam('source') !== 'live';
    return (
      <WorkspaceSelectionRedirect
        project={project}
        resetRouteState={resetRouteState}
        environment={nextEnvironment}
        range={searchParam('range') ?? '24h'}
      />
    );
  }

  return <WorkspaceContent organizations={organizations} projects={projects} />;
}

export function buildWorkspaceSelectionHref(input: {
  readonly pathname: string;
  readonly searchStr: string;
  readonly project: ProjectSummary;
  readonly environment: string;
  readonly range: string;
  readonly resetRouteState: boolean;
}): string {
  const parameters = input.resetRouteState
    ? new URLSearchParams({ range: input.range })
    : new URLSearchParams(input.searchStr);
  if (input.pathname === '/settings') {
    const section = new URLSearchParams(input.searchStr).get('section');
    if (
      section === 'usage' ||
      section === 'alerts' ||
      section === 'members' ||
      section === 'tokens'
    )
      parameters.set('section', section);
  }
  parameters.set('organization', input.project.organizationId);
  parameters.set('project', input.project.id);
  parameters.set('environment', input.environment);
  parameters.set('source', 'live');
  const path =
    input.resetRouteState && input.pathname.startsWith('/sessions/') ? '/' : input.pathname;
  return `${path}?${parameters.toString()}`;
}

function WorkspaceContent({
  organizations,
  projects,
}: {
  organizations: OrganizationSummary[];
  projects: ProjectSummary[];
}) {
  const value = useMemo(() => ({ organizations, projects }), [organizations, projects]);
  return (
    <WorkspaceContext.Provider value={value}>
      <Outlet />
    </WorkspaceContext.Provider>
  );
}

function WorkspaceSelectionRedirect({
  project,
  resetRouteState,
  environment,
  range,
}: {
  project: ProjectSummary;
  resetRouteState: boolean;
  environment: string;
  range: string;
}) {
  // Build the replacement from the live location — it is the URL actually
  // being normalized; a committed-generation read could revert a newer target.
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    void navigate({
      href: buildWorkspaceSelectionHref({
        pathname: location.pathname,
        searchStr: location.searchStr,
        project,
        environment,
        range,
        resetRouteState,
      }),
      replace: true,
    });
  }, [
    environment,
    location.pathname,
    location.searchStr,
    navigate,
    project,
    range,
    resetRouteState,
  ]);

  return <WorkspaceLoading message="Opening your workspace…" />;
}

function WorkspaceLoading({ message = 'Preparing your workspace…' }: { message?: string }) {
  return (
    <main className="workspace-gate workspace-gate-loading" aria-live="polite">
      <span className="workspace-loader" aria-hidden="true" />
      <p>{message}</p>
    </main>
  );
}

function WorkspaceError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <main className="workspace-gate">
      <section className="workspace-error-panel">
        <p className="workspace-eyebrow">WORKSPACE UNAVAILABLE</p>
        <h1>We lost the signal.</h1>
        <p role="alert">{message}</p>
        <button className="primary-button" type="button" onClick={onRetry}>
          Try again
        </button>
      </section>
    </main>
  );
}

function WorkspaceSetup({ initialOrganization }: { initialOrganization?: OrganizationSummary }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [organization, setOrganization] = useState(initialOrganization);
  const [organizationName, setOrganizationName] = useState('');
  const [projectName, setProjectName] = useState('');
  const [environment, setEnvironment] = useState('production');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    setIsSaving(true);
    try {
      const workspace =
        organization ?? (await createOrganization({ name: organizationName.trim() }));
      setOrganization(workspace);
      const project = await createProject({
        organizationId: workspace.id,
        name: projectName.trim(),
        environments: [environment],
      });
      const parameters = new URLSearchParams({
        organization: workspace.id,
        project: project.id,
        environment: project.environments[0] ?? environment,
        range: '24h',
        source: 'live',
      });
      await queryClient.invalidateQueries({ queryKey: ['organizations'] });
      await queryClient.invalidateQueries({ queryKey: ['organization-projects'] });
      await navigate({ href: `/settings?${parameters.toString()}` });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Workspace setup failed. Please try again.',
      );
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <main className="workspace-gate">
      <section className="workspace-setup-panel">
        <a className="wordmark workspace-setup-brand" href="/app/" aria-label="Spectro">
          <SpectroMark />
          <span>spectro</span>
        </a>
        <p className="workspace-eyebrow">YOUR DIGITAL OBSERVATORY</p>
        <h1>{organization ? 'Create your first project' : 'Set up your workspace'}</h1>
        <p className="workspace-intro">
          {organization
            ? `Choose a project for ${organization.name}. Next, you’ll create a scoped key and connect the Browser SDK.`
            : 'Create a place for your team and a project to organize its product signals.'}
        </p>
        <form className="workspace-setup-form" onSubmit={(event) => void handleSubmit(event)}>
          {organization ? (
            <div className="workspace-current-org">
              <span>Organization</span>
              <strong>{organization.name}</strong>
              <span className="workspace-role">{organization.role}</span>
            </div>
          ) : (
            <label>
              <span>Organization name</span>
              <input
                autoComplete="organization"
                maxLength={120}
                name="organization"
                placeholder="e.g. Acme"
                required
                value={organizationName}
                onChange={(event) => setOrganizationName(event.currentTarget.value)}
              />
            </label>
          )}
          <label>
            <span>First project</span>
            <input
              autoComplete="off"
              maxLength={120}
              name="project"
              placeholder="e.g. Web application"
              required
              value={projectName}
              onChange={(event) => setProjectName(event.currentTarget.value)}
            />
          </label>
          <label>
            <span>First environment</span>
            <select
              value={environment}
              onChange={(event) => setEnvironment(event.currentTarget.value)}
            >
              <option value="production">Production</option>
              <option value="staging">Staging</option>
              <option value="development">Development</option>
            </select>
          </label>
          {error ? (
            <p className="workspace-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <button className="primary-button" type="submit" disabled={isSaving}>
            {isSaving
              ? 'Creating…'
              : organization
                ? 'Create project and continue'
                : 'Create workspace and project'}
          </button>
        </form>
        <p className="workspace-setup-footnote">
          You can add more projects and environments any time.
        </p>
      </section>
    </main>
  );
}

const rootRoute = createRootRoute({ component: AppFrame });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: parseExplorerSearch,
  component: EventExplorer,
});
const issuesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/issues',
  validateSearch: parseIssueSearch,
  component: IssuesExplorer,
});
const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sessions/$sessionId',
  validateSearch: parseSessionSearch,
  component: SessionExplorer,
});
const performanceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/performance',
  validateSearch: parsePerformanceSearch,
  component: lazyRouteComponent(() => import('./performance-explorer.js'), 'PerformanceExplorer'),
});
const networkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/network',
  validateSearch: parseNetworkSearch,
  component: lazyRouteComponent(() => import('./network-explorer.js'), 'NetworkExplorer'),
});
const releaseRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/releases',
  validateSearch: parseReleaseSearch,
  component: lazyRouteComponent(() => import('./release-health.js'), 'ReleaseHealthExplorer'),
});
const projectSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  validateSearch: parseSettingsSearch,
  component: ProjectSettings,
});
const apiGuideRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/api-guide',
  validateSearch: parseExplorerSearch,
  component: lazyRouteComponent(() => import('./api-guide.js'), 'ApiGuide'),
});
const liveRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/live',
  validateSearch: parseExplorerSearch,
  component: lazyRouteComponent(() => import('./live-explorer.js'), 'LiveExplorer'),
});
const schemaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/schemas',
  validateSearch: parseSchemaSearch,
  component: lazyRouteComponent(() => import('./schema-reference.js'), 'SchemaReference'),
});
const onboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/onboarding',
  component: lazyRouteComponent(() => import('./self-serve-onboarding.js'), 'SelfServeOnboarding'),
});
const invitationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite',
  component: lazyRouteComponent(() => import('./invite-acceptance.js'), 'InviteAcceptance'),
});
const routeTree = rootRoute.addChildren([
  indexRoute,
  issuesRoute,
  sessionRoute,
  performanceRoute,
  networkRoute,
  releaseRoute,
  projectSettingsRoute,
  apiGuideRoute,
  liveRoute,
  schemaRoute,
  invitationRoute,
  onboardingRoute,
]);
function buildRouter(options?: { readonly history?: RouterHistory; readonly isServer?: boolean }) {
  return createRouter({
    routeTree,
    basepath: '/app',
    ...(options?.history === undefined ? {} : { history: options.history }),
    ...(options?.isServer === undefined ? {} : { isServer: options.isServer }),
  });
}

export type ConsoleRouter = ReturnType<typeof buildRouter>;

export function createConsoleRouter(options?: {
  readonly history?: RouterHistory;
  readonly isServer?: boolean;
}): ConsoleRouter {
  return buildRouter(options);
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ConsoleRouter;
  }
}

function matchesEnrichedFilters(item: EventListItem, filters: EnrichedFilterSearch): boolean {
  const { event } = item;
  if (filters.userId !== undefined && event.context.user?.id !== filters.userId) return false;
  if (
    filters.anonymousId !== undefined &&
    event.context.user?.anonymousId !== filters.anonymousId
  ) {
    return false;
  }
  if (filters.pagePath !== undefined && event.context.page?.path !== filters.pagePath) return false;
  if (filters.traceId !== undefined && event.context.trace?.traceId !== filters.traceId)
    return false;
  if (filters.tagKey !== undefined && filters.tagValue !== undefined) {
    const tags = event.context.tags;
    if (!tags || !(filters.tagKey in tags) || tags[filters.tagKey] !== filters.tagValue) {
      return false;
    }
  }
  if (filters.browserName !== undefined) {
    const browser = event.context.browser as { name?: string } | undefined;
    if (browser?.name !== filters.browserName) return false;
  }
  if (filters.osName !== undefined) {
    const os = event.context.os as { name?: string } | undefined;
    if (os?.name !== filters.osName) return false;
  }
  if (filters.deviceType !== undefined) {
    const device = event.context.device as { type?: string } | undefined;
    if (device?.type !== filters.deviceType) return false;
  }
  if (filters.query !== undefined) {
    const needle = filters.query.toLowerCase();
    if (event.type === 'error') {
      const message = typeof event.payload.message === 'string' ? event.payload.message : '';
      if (!message.toLowerCase().includes(needle)) return false;
    } else if (event.type === 'interaction') {
      const target = event.payload.target as { monitorId?: string } | undefined;
      const monitorId = typeof target?.monitorId === 'string' ? target.monitorId : '';
      if (!monitorId.toLowerCase().includes(needle)) return false;
    }
  }
  return true;
}

function filteredIllustrativePage(
  search: ExplorerSearch,
  window: { readonly from: number; readonly to: number },
): EventListPage {
  const page = createIllustrativePage(window.to, search.project, search.environment);
  return {
    data: page.data.filter((item) => {
      const { event } = item;
      return (
        event.timestamp >= window.from &&
        event.timestamp <= window.to &&
        (search.type === undefined || event.type === search.type) &&
        (search.name === undefined || event.name === search.name) &&
        (search.release === undefined || event.context.release?.version === search.release) &&
        (search.sessionId === undefined || event.context.session?.id === search.sessionId) &&
        (search.pageId === undefined || event.context.page?.id === search.pageId) &&
        (search.fingerprint === undefined ||
          item.processing.errorFingerprint === search.fingerprint) &&
        matchesEnrichedFilters(item, search)
      );
    }),
  };
}

function EventExplorer() {
  const search = indexRoute.useSearch();
  const navigate = indexRoute.useNavigate();
  const [detailTab, setDetailTab] = useState<DetailTab>('event');
  const range = TIME_RANGES[search.range];

  const updateSearch = (patch: Partial<ExplorerSearch>): void => {
    void navigate({ search: (previous) => ({ ...previous, ...patch }) });
  };
  const updateFilter = (patch: Partial<ExplorerSearch>): void => {
    updateSearch({ ...patch, event: undefined });
  };
  const {
    token,
    tokenDraft,
    setTokenDraft,
    connectionOpen,
    setConnectionOpen,
    credentialVersion,
    queryAnchor,
    refresh,
    connect,
    disconnect,
  } = useExplorerConnection({
    source: search.source,
    onConnect: () => updateSearch({ source: 'live', event: undefined }),
    onDisconnect: () => updateSearch({ source: 'illustrative', event: undefined }),
  });

  const queryWindow = resolveQueryWindow({
    custom: search,
    presetMs: range.milliseconds,
    presetLabel: range.label,
    anchor: queryAnchor,
  });
  const querySearchAllowed = search.type === 'error' || search.type === 'interaction';
  const activeFilterCount =
    [search.release, search.sessionId, search.pageId, search.fingerprint].filter(Boolean).length +
    countActiveEnrichedFilters(search);

  const eventsQuery = useInfiniteQuery({
    queryKey: [
      'events',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.type,
      search.name,
      search.release,
      search.sessionId,
      search.pageId,
      search.fingerprint,
      search.userId,
      search.anonymousId,
      search.pagePath,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
      search.query,
      queryAnchor,
      credentialVersion,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (search.source === 'illustrative') {
        return filteredIllustrativePage(search, queryWindow);
      }
      return fetchEventPage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          limit: 50,
          ...(search.type === undefined ? {} : { type: search.type }),
          ...(search.name === undefined ? {} : { name: search.name }),
          ...(search.release === undefined ? {} : { release: search.release }),
          ...(search.sessionId === undefined ? {} : { sessionId: search.sessionId }),
          ...(search.pageId === undefined ? {} : { pageId: search.pageId }),
          ...(search.fingerprint === undefined ? {} : { fingerprint: search.fingerprint }),
          ...(search.userId === undefined ? {} : { userId: search.userId }),
          ...(search.anonymousId === undefined ? {} : { anonymousId: search.anonymousId }),
          ...(search.pagePath === undefined ? {} : { pagePath: search.pagePath }),
          ...(search.traceId === undefined ? {} : { traceId: search.traceId }),
          ...(search.tagKey === undefined || search.tagValue === undefined
            ? {}
            : { tagKey: search.tagKey, tagValue: search.tagValue }),
          ...(search.browserName === undefined ? {} : { browserName: search.browserName }),
          ...(search.osName === undefined ? {} : { osName: search.osName }),
          ...(search.deviceType === undefined ? {} : { deviceType: search.deviceType }),
          ...(search.query === undefined || !querySearchAllowed ? {} : { query: search.query }),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        token,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const events = useMemo(
    () => eventsQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [eventsQuery.data],
  );

  const eventsTimeseriesQuery = useQuery({
    queryKey: [
      'events-timeseries',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.type,
      search.name,
      search.release,
      search.sessionId,
      search.pageId,
      search.fingerprint,
      search.userId,
      search.anonymousId,
      search.pagePath,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
      search.query,
      queryAnchor,
      credentialVersion,
    ],
    queryFn: async ({ signal }) => {
      if (search.source === 'illustrative') {
        return createIllustrativeEventsTimeseries({
          from: queryWindow.from,
          to: queryWindow.to,
          events: filteredIllustrativePage(search, queryWindow).data,
        });
      }
      return fetchEventsTimeseries({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          ...(search.type === undefined ? {} : { type: search.type }),
          ...(search.name === undefined ? {} : { name: search.name }),
          ...(search.release === undefined ? {} : { release: search.release }),
          ...(search.sessionId === undefined ? {} : { sessionId: search.sessionId }),
          ...(search.pageId === undefined ? {} : { pageId: search.pageId }),
          ...(search.fingerprint === undefined ? {} : { fingerprint: search.fingerprint }),
          ...(search.userId === undefined ? {} : { userId: search.userId }),
          ...(search.anonymousId === undefined ? {} : { anonymousId: search.anonymousId }),
          ...(search.pagePath === undefined ? {} : { pagePath: search.pagePath }),
          ...(search.traceId === undefined ? {} : { traceId: search.traceId }),
          ...(search.tagKey === undefined || search.tagValue === undefined
            ? {}
            : { tagKey: search.tagKey, tagValue: search.tagValue }),
          ...(search.browserName === undefined ? {} : { browserName: search.browserName }),
          ...(search.osName === undefined ? {} : { osName: search.osName }),
          ...(search.deviceType === undefined ? {} : { deviceType: search.deviceType }),
          ...(search.query === undefined || !querySearchAllowed ? {} : { query: search.query }),
        },
        token,
        signal,
      });
    },
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const selectedEvent = events.find((item) => item.event.id === search.event) ?? events[0];
  const ts = eventsTimeseriesQuery.data;
  const totalBucketEvents = ts?.buckets.reduce((sum, bucket) => sum + bucket.count, 0) ?? 0;

  return (
    <ConsoleShell title="Events" search={search}>
      <main className="event-workspace">
        <ExplorerCommandDeck
          titleId="events-title"
          title="Events"
          subtitle={search.source === 'live' ? 'ClickHouse query' : 'Illustrative data'}
          project={search.project}
          environment={search.environment}
          range={search.range}
          refreshLabel="Refresh events"
          token={token}
          onProjectCommit={(project) => updateFilter({ project })}
          onEnvironmentCommit={(environment) => updateFilter({ environment })}
          onRangeChange={(nextRange) =>
            updateFilter({ range: nextRange, from: undefined, to: undefined })
          }
          onRefresh={refresh}
          onToggleConnection={() => setConnectionOpen((value) => !value)}
        />
        <LocalConnectionPanel
          titleId="connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
          onDisconnect={disconnect}
          description="The bearer token stays in this browser tab’s session and is sent only in the authorization header."
        />
        <IllustrativeBanner
          source={search.source}
          message="These events demonstrate the explorer and are not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <TrendChartPanel
          title="Event volume"
          summary={`${totalBucketEvents.toLocaleString()} matching events across ${queryWindow.label.toLowerCase()}. Drag or use bucket controls to zoom.`}
          ariaLabel={`Event volume over ${queryWindow.label}`}
          interval={ts?.interval ?? '5m'}
          timestamps={ts?.buckets.map((bucket) => bucket.timestamp) ?? []}
          series={[
            {
              id: 'events',
              name: 'Events',
              type: 'bar',
              data: ts?.buckets.map((bucket) => bucket.count) ?? [],
              unit: 'events',
              tone: 'neutral',
            },
            {
              id: 'sessions',
              name: 'Affected sessions',
              type: 'line',
              data: ts?.buckets.map((bucket) => bucket.affectedSessionCount) ?? [],
              unit: 'sessions',
              tone: 'primary',
            },
          ]}
          tableColumns={[
            {
              key: 'count',
              label: 'Events',
              format: (index) => String(ts?.buckets[index]?.count ?? 0),
            },
            {
              key: 'sessions',
              label: 'Affected sessions',
              format: (index) => String(ts?.buckets[index]?.affectedSessionCount ?? 0),
            },
          ]}
          isCustomWindow={queryWindow.isCustom}
          isLoading={eventsTimeseriesQuery.isLoading}
          errorMessage={eventsTimeseriesQuery.error?.message}
          onSelectRange={(from, to) => updateFilter({ from, to })}
          onResetWindow={() => updateFilter({ from: undefined, to: undefined })}
        />

        <section className="filter-deck" aria-label="Event filters">
          <label className="search-field" htmlFor="event-name-filter">
            <SpectroIcon name="search" />
            <CommittedInput
              ariaLabel="Exact event name"
              id="event-name-filter"
              key={`name-${search.name ?? ''}`}
              pattern="[a-z][a-z0-9_]{0,63}"
              placeholder="Exact event name · Enter to apply"
              title="Lowercase snake_case event name"
              value={search.name ?? ''}
              validate={(value) => value.length === 0 || isEventName(value)}
              onCommit={(name) => updateFilter({ name: name || undefined })}
            />
          </label>
          <label className="select-filter">
            <span className="sr-only">Event type</span>
            <select
              value={search.type ?? ''}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const nextType = isEventType(value) ? value : undefined;
                updateFilter({
                  type: nextType,
                  ...(nextType === 'error' || nextType === 'interaction'
                    ? {}
                    : { query: undefined }),
                });
              }}
            >
              <option value="">All event types</option>
              {Object.entries(eventTypeLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <SpectroIcon name="chevron" size={16} />
          </label>
          <details className="more-filters">
            <summary>
              <SpectroIcon name="filter" />
              More filters
              {activeFilterCount > 0 ? (
                <span className="filter-count">{activeFilterCount}</span>
              ) : null}
            </summary>
            <div className="filter-popover">
              <label>
                <span>Release</span>
                <input
                  value={search.release ?? ''}
                  onChange={(event) =>
                    updateFilter({ release: event.currentTarget.value || undefined })
                  }
                />
              </label>
              <label>
                <span>Session ID</span>
                <input
                  value={search.sessionId ?? ''}
                  onChange={(event) =>
                    updateFilter({ sessionId: event.currentTarget.value || undefined })
                  }
                />
              </label>
              <label>
                <span>Page ID</span>
                <input
                  value={search.pageId ?? ''}
                  onChange={(event) =>
                    updateFilter({ pageId: event.currentTarget.value || undefined })
                  }
                />
              </label>
              <label htmlFor="event-fingerprint-filter">
                <span>Error fingerprint</span>
                <CommittedInput
                  ariaLabel="Error fingerprint"
                  id="event-fingerprint-filter"
                  key={`event-fingerprint-${search.fingerprint ?? ''}`}
                  value={search.fingerprint ?? ''}
                  placeholder="32 hexadecimal characters"
                  pattern="[0-9a-fA-F]{32}"
                  title="Enter a 32-character hexadecimal fingerprint"
                  validate={(value) => value === '' || /^[0-9a-fA-F]{32}$/.test(value)}
                  onCommit={(fingerprint) =>
                    updateFilter({ fingerprint: fingerprint.toLowerCase() || undefined })
                  }
                />
              </label>
              <EnrichedFilterFields
                idPrefix="event"
                filters={search}
                queryMode="error_or_interaction"
                queryEnabled={querySearchAllowed}
                onChange={(patch) => updateFilter(patch)}
              />
            </div>
          </details>
          <button
            className="clear-button"
            type="button"
            onClick={() =>
              updateSearch({
                type: undefined,
                name: undefined,
                release: undefined,
                sessionId: undefined,
                pageId: undefined,
                fingerprint: undefined,
                from: undefined,
                to: undefined,
                event: undefined,
                ...EMPTY_ENRICHED_FILTERS,
              })
            }
          >
            Clear
          </button>
        </section>

        <div className="focus-bench">
          <EventLedger
            events={events}
            error={eventsQuery.error}
            hasNextPage={eventsQuery.hasNextPage}
            isFetchingNextPage={eventsQuery.isFetchingNextPage}
            isLoading={eventsQuery.isLoading}
            onLoadMore={() => void eventsQuery.fetchNextPage()}
            onRetry={() => void eventsQuery.refetch()}
            onSelect={(eventId) => updateSearch({ event: eventId })}
            selectedId={selectedEvent?.event.id}
            search={search}
            source={search.source}
          />
          <EventDetail
            event={selectedEvent}
            search={search}
            tab={detailTab}
            onTabChange={setDetailTab}
          />
        </div>
      </main>
    </ConsoleShell>
  );
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
}

function SessionExplorer() {
  const { sessionId } = sessionRoute.useParams();
  const search = sessionRoute.useSearch();
  const navigate = sessionRoute.useNavigate();
  const [detailTab, setDetailTab] = useState<DetailTab>('event');
  const range = TIME_RANGES[search.range];
  const validSessionId = sessionId.length > 0 && sessionId.length <= 128;

  const updateSearch = (patch: Partial<SessionSearch>): void => {
    void navigate({ search: (previous) => ({ ...previous, ...patch }) });
  };
  const {
    token,
    tokenDraft,
    setTokenDraft,
    connectionOpen,
    setConnectionOpen,
    credentialVersion,
    queryAnchor,
    refresh,
    connect,
  } = useExplorerConnection({
    source: search.source,
    onConnect: () => updateSearch({ source: 'live', event: undefined }),
  });

  const queryWindow = resolveQueryWindow({
    custom: search,
    presetMs: range.milliseconds,
    presetLabel: range.label,
    anchor: queryAnchor,
  });

  const eventsQuery = useInfiniteQuery({
    queryKey: [
      'session-events',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      sessionId,
      queryAnchor,
      credentialVersion,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (search.source === 'illustrative') {
        return filteredIllustrativePage(
          { ...search, sessionId },
          { from: queryWindow.from, to: queryWindow.to },
        );
      }
      return fetchEventPage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          sessionId,
          limit: 100,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        token,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: validSessionId && (search.source === 'illustrative' || token.length > 0),
  });

  const events = useMemo(
    () => eventsQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [eventsQuery.data],
  );
  const timelineEvents = useMemo(() => orderEventsChronologically(events), [events]);
  const selectedEvent = events.find((item) => item.event.id === search.event) ?? events[0];
  const firstEvent = timelineEvents[0];
  const lastEvent = timelineEvents.at(-1);
  const pageCount = new Set(
    events.map((item) => item.event.context.page?.id).filter((id) => id !== undefined),
  ).size;
  const errorCount = events.filter((item) => item.event.type === 'error').length;
  const sessionDuration =
    firstEvent && lastEvent ? lastEvent.event.timestamp - firstEvent.event.timestamp : 0;

  return (
    <ConsoleShell title={`Session ${sessionId}`} search={search}>
      <main className="event-workspace session-workspace">
        <section className="session-command" aria-labelledby="session-title">
          <div>
            <Link className="back-link" to="/" search={{ ...pickBaseSearch(search), sessionId }}>
              <span aria-hidden="true">←</span> Events
            </Link>
            <h1 id="session-title">Session {sessionId}</h1>
            <p>Signals ordered as they unfolded across this browser session.</p>
          </div>
          <div className="session-actions">
            <TimeRangeSelect
              value={search.range}
              onChange={(nextRange) => {
                updateSearch({
                  range: nextRange,
                  from: undefined,
                  to: undefined,
                  event: undefined,
                });
                refresh();
              }}
            />
            <button
              className="icon-button"
              type="button"
              aria-label="Refresh session"
              onClick={refresh}
            >
              <SpectroIcon name="refresh" />
            </button>
            {!hostedConsole ? (
              <button
                className="connection-button"
                type="button"
                onClick={() => setConnectionOpen((value) => !value)}
              >
                {token.length > 0 ? 'Connection' : 'Connect API'}
              </button>
            ) : null}
          </div>
        </section>

        <LocalConnectionPanel
          titleId="session-connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
        />
        <IllustrativeBanner
          source={search.source}
          message="This session demonstrates investigation flow, not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <section className="session-summary" aria-label="Loaded session summary">
          <div>
            <strong>{events.length}</strong>
            <span>Signals</span>
          </div>
          <div>
            <strong>{pageCount}</strong>
            <span>Pages</span>
          </div>
          <div>
            <strong>{errorCount}</strong>
            <span>Errors</span>
          </div>
          <div>
            <strong>{formatDuration(sessionDuration)}</strong>
            <span>Observed span</span>
          </div>
          <p>Summary reflects the loaded {range.label.toLowerCase()} query window.</p>
        </section>

        <div className="session-bench">
          <section className="session-timeline" aria-labelledby="session-timeline-title">
            <header className="panel-heading">
              <div>
                <h2 id="session-timeline-title">Session timeline</h2>
                <span>Earliest to latest</span>
              </div>
              <output>{events.length} loaded</output>
            </header>
            {!validSessionId ? (
              <div className="ledger-state error-state" role="alert">
                <strong>This session identifier is invalid.</strong>
                <p>Return to Events and choose a session from captured context.</p>
              </div>
            ) : eventsQuery.isLoading ? (
              <output className="ledger-state loading-state">
                <span className="loading-line" />
                <span className="loading-line" />
                <p>Reconstructing session timeline…</p>
              </output>
            ) : eventsQuery.error ? (
              <div className="ledger-state error-state" role="alert">
                <strong>The session could not be loaded.</strong>
                <p>{eventsQuery.error.message} Check the local API and token, then retry.</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void eventsQuery.refetch()}
                >
                  Try again
                </button>
              </div>
            ) : timelineEvents.length === 0 ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="session" size={25} />
                <strong>No signals were found for this session.</strong>
                <p>Widen the time range or return to Events to select another session.</p>
              </div>
            ) : (
              <ol className="timeline-list">
                {timelineEvents.map((item) => {
                  const selected = item.event.id === selectedEvent?.event.id;
                  return (
                    <li key={item.event.id}>
                      <button
                        className={`timeline-event ${selected ? 'selected' : ''}`}
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => updateSearch({ event: item.event.id })}
                      >
                        <span className={`timeline-node ${item.event.type}`} aria-hidden="true" />
                        <time dateTime={new Date(item.event.timestamp).toISOString()}>
                          {formatTimelineTimestamp(item.event.timestamp)}
                        </time>
                        <span className="timeline-copy">
                          <strong>{item.event.name}</strong>
                          <small>{eventSummary(item)}</small>
                        </span>
                        <span className={`event-type ${item.event.type}`}>
                          {eventTypeLabels[item.event.type]}
                        </span>
                        <span className="timeline-page">
                          {item.event.context.page?.path ?? 'No page context'}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
            {!eventsQuery.isLoading && !eventsQuery.error && events.length > 0 ? (
              <footer className="ledger-footer">
                <span>
                  {eventsQuery.hasNextPage
                    ? 'Earlier session signals are available'
                    : 'Complete loaded session window'}
                </span>
                {eventsQuery.hasNextPage ? (
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={eventsQuery.isFetchingNextPage}
                    onClick={() => void eventsQuery.fetchNextPage()}
                  >
                    {eventsQuery.isFetchingNextPage ? 'Loading…' : 'Load earlier'}
                  </button>
                ) : null}
              </footer>
            ) : null}
          </section>
          <EventDetail
            event={selectedEvent}
            search={search}
            tab={detailTab}
            onTabChange={setDetailTab}
          />
        </div>
      </main>
    </ConsoleShell>
  );
}

function IssuesExplorer() {
  const search = issuesRoute.useSearch();
  const navigate = issuesRoute.useNavigate();
  const range = TIME_RANGES[search.range];

  const updateSearch = (patch: Partial<IssueSearch>): void => {
    void navigate({ search: (previous) => ({ ...previous, ...patch }) });
  };
  const updateFilter = (patch: Partial<IssueSearch>): void => {
    updateSearch({ ...patch, issue: undefined });
  };
  const {
    token,
    tokenDraft,
    setTokenDraft,
    connectionOpen,
    setConnectionOpen,
    credentialVersion,
    queryAnchor,
    refresh,
    connect,
    disconnect,
  } = useExplorerConnection({
    source: search.source,
    onConnect: () => updateSearch({ source: 'live', issue: undefined }),
    onDisconnect: () => updateSearch({ source: 'illustrative', issue: undefined }),
  });

  const queryWindow = resolveQueryWindow({
    custom: search,
    presetMs: range.milliseconds,
    presetLabel: range.label,
    anchor: queryAnchor,
  });

  const issuesQuery = useInfiniteQuery({
    queryKey: [
      'issues',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.name,
      search.release,
      search.status,
      search.userId,
      search.anonymousId,
      search.pagePath,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
      search.query,
      queryAnchor,
      credentialVersion,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (search.source === 'illustrative') {
        const needle = search.query?.toLowerCase();
        return {
          data: createIllustrativeIssues(queryAnchor, search).filter(
            (issue) =>
              needle === undefined ||
              issue.message.toLowerCase().includes(needle) ||
              (issue.name ?? '').toLowerCase().includes(needle),
          ),
        } satisfies IssuePage;
      }
      return fetchIssuePage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          limit: 50,
          ...(search.name === undefined ? {} : { name: search.name }),
          ...(search.release === undefined ? {} : { release: search.release }),
          ...(search.status === undefined ? {} : { status: search.status }),
          ...(search.userId === undefined ? {} : { userId: search.userId }),
          ...(search.anonymousId === undefined ? {} : { anonymousId: search.anonymousId }),
          ...(search.pagePath === undefined ? {} : { pagePath: search.pagePath }),
          ...(search.traceId === undefined ? {} : { traceId: search.traceId }),
          ...(search.tagKey === undefined || search.tagValue === undefined
            ? {}
            : { tagKey: search.tagKey, tagValue: search.tagValue }),
          ...(search.browserName === undefined ? {} : { browserName: search.browserName }),
          ...(search.osName === undefined ? {} : { osName: search.osName }),
          ...(search.deviceType === undefined ? {} : { deviceType: search.deviceType }),
          ...(search.query === undefined ? {} : { query: search.query }),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        token,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const issues = useMemo(
    () => issuesQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [issuesQuery.data],
  );
  const issuesTimeseriesQuery = useQuery({
    queryKey: [
      'issues-timeseries',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.name,
      search.release,
      search.source === 'illustrative' ? search.status : null,
      search.userId,
      search.anonymousId,
      search.pagePath,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
      search.query,
      queryAnchor,
      credentialVersion,
    ],
    queryFn: async ({ signal }) => {
      if (search.source === 'illustrative') {
        const needle = search.query?.toLowerCase();
        const illustrativeIssues = createIllustrativeIssues(queryAnchor, search).filter(
          (issue) =>
            needle === undefined ||
            issue.message.toLowerCase().includes(needle) ||
            (issue.name ?? '').toLowerCase().includes(needle),
        );
        return createIllustrativeIssuesTimeseries({
          from: queryWindow.from,
          to: queryWindow.to,
          issues: illustrativeIssues,
        });
      }
      return fetchIssuesTimeseries({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          ...(search.name === undefined ? {} : { name: search.name }),
          ...(search.release === undefined ? {} : { release: search.release }),
          ...(search.userId === undefined ? {} : { userId: search.userId }),
          ...(search.anonymousId === undefined ? {} : { anonymousId: search.anonymousId }),
          ...(search.pagePath === undefined ? {} : { pagePath: search.pagePath }),
          ...(search.traceId === undefined ? {} : { traceId: search.traceId }),
          ...(search.tagKey === undefined || search.tagValue === undefined
            ? {}
            : { tagKey: search.tagKey, tagValue: search.tagValue }),
          ...(search.browserName === undefined ? {} : { browserName: search.browserName }),
          ...(search.osName === undefined ? {} : { osName: search.osName }),
          ...(search.deviceType === undefined ? {} : { deviceType: search.deviceType }),
          ...(search.query === undefined ? {} : { query: search.query }),
        },
        token,
        signal,
      });
    },
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const selectedIssue = issues.find((issue) => issue.fingerprint === search.issue) ?? issues[0];
  const occurrenceCount = issues.reduce((total, issue) => total + issue.occurrenceCount, 0);
  const sessionCount = issues.reduce((total, issue) => total + issue.affectedSessionCount, 0);
  const issueTs = issuesTimeseriesQuery.data;

  return (
    <ConsoleShell title="Issues" search={search}>
      <main className="event-workspace issue-workspace">
        <ExplorerCommandDeck
          titleId="issues-title"
          title="Issues"
          subtitle="Errors grouped by server fingerprint"
          idPrefix="issue"
          project={search.project}
          environment={search.environment}
          range={search.range}
          refreshLabel="Refresh issues"
          token={token}
          onProjectCommit={(project) => updateFilter({ project })}
          onEnvironmentCommit={(environment) => updateFilter({ environment })}
          onRangeChange={(nextRange) =>
            updateFilter({ range: nextRange, from: undefined, to: undefined })
          }
          onRefresh={refresh}
          onToggleConnection={() => setConnectionOpen((value) => !value)}
        />
        <LocalConnectionPanel
          titleId="issue-connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
          onDisconnect={disconnect}
        />
        <IllustrativeBanner
          source={search.source}
          message="These grouped errors demonstrate investigation flow, not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <section className="issue-summary" aria-label="Loaded issue window summary">
          <div>
            <strong>{issues.length}</strong>
            <span>grouped issues</span>
          </div>
          <div>
            <strong>{occurrenceCount}</strong>
            <span>occurrences</span>
          </div>
          <div>
            <strong>{sessionCount}</strong>
            <span>affected sessions</span>
          </div>
          <p>Counts reflect the selected {queryWindow.label.toLowerCase()} window.</p>
        </section>

        <TrendChartPanel
          title="Error occurrence trend"
          summary={`${issueTs?.buckets.reduce((sum, bucket) => sum + bucket.occurrenceCount, 0) ?? 0} error occurrences across ${queryWindow.label.toLowerCase()}.`}
          ariaLabel={`Issue occurrences over ${queryWindow.label}`}
          interval={issueTs?.interval ?? '1h'}
          timestamps={issueTs?.buckets.map((bucket) => bucket.timestamp) ?? []}
          series={[
            {
              id: 'occurrences',
              name: 'Occurrences',
              type: 'bar',
              data: issueTs?.buckets.map((bucket) => bucket.occurrenceCount) ?? [],
              unit: 'errors',
              tone: 'danger',
            },
            {
              id: 'issues',
              name: 'Distinct issues',
              type: 'line',
              data: issueTs?.buckets.map((bucket) => bucket.issueCount) ?? [],
              unit: 'issues',
              tone: 'primary',
            },
            {
              id: 'sessions',
              name: 'Affected sessions',
              type: 'line',
              data: issueTs?.buckets.map((bucket) => bucket.affectedSessionCount) ?? [],
              unit: 'sessions',
              tone: 'secondary',
              dashed: true,
            },
          ]}
          tableColumns={[
            {
              key: 'occurrences',
              label: 'Occurrences',
              format: (index) => String(issueTs?.buckets[index]?.occurrenceCount ?? 0),
            },
            {
              key: 'issues',
              label: 'Distinct issues',
              format: (index) => String(issueTs?.buckets[index]?.issueCount ?? 0),
            },
            {
              key: 'sessions',
              label: 'Affected sessions',
              format: (index) => String(issueTs?.buckets[index]?.affectedSessionCount ?? 0),
            },
          ]}
          isCustomWindow={queryWindow.isCustom}
          isLoading={issuesTimeseriesQuery.isLoading}
          errorMessage={issuesTimeseriesQuery.error?.message}
          onSelectRange={(from, to) => updateFilter({ from, to })}
          onResetWindow={() => updateFilter({ from: undefined, to: undefined })}
        />

        <section className="issue-filters" aria-label="Issue filters">
          <label className="search-field" htmlFor="issue-name-filter">
            <SpectroIcon name="search" />
            <CommittedInput
              ariaLabel="Exact error event name"
              id="issue-name-filter"
              key={`issue-name-${search.name ?? ''}`}
              pattern="[a-z][a-z0-9_]{0,63}"
              placeholder="Exact error event name"
              title="For example, runtime_error"
              value={search.name ?? ''}
              validate={(value) => value.length === 0 || isEventName(value)}
              onCommit={(name) => updateFilter({ name: name || undefined })}
            />
          </label>
          <label className="release-filter" htmlFor="issue-release-filter">
            <span>Release</span>
            <CommittedInput
              ariaLabel="Release"
              id="issue-release-filter"
              key={`issue-release-${search.release ?? ''}`}
              placeholder="All releases"
              value={search.release ?? ''}
              validate={(value) => value.length <= 128}
              onCommit={(release) => updateFilter({ release: release || undefined })}
            />
          </label>
          <label className="release-filter">
            <span>Status</span>
            <select
              aria-label="Issue lifecycle status"
              value={search.status ?? ''}
              onChange={(event) =>
                updateFilter({
                  status:
                    event.currentTarget.value === ''
                      ? undefined
                      : (event.currentTarget.value as IssueStatus),
                })
              }
            >
              <option value="">All statuses</option>
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
              <option value="ignored">Ignored</option>
            </select>
            <SpectroIcon name="chevron" size={16} />
          </label>
          <details className="more-filters">
            <summary>
              <SpectroIcon name="filter" />
              More filters
              {countActiveEnrichedFilters(search) > 0 ? (
                <span className="filter-count">{countActiveEnrichedFilters(search)}</span>
              ) : null}
            </summary>
            <div className="filter-popover">
              <EnrichedFilterFields
                idPrefix="issue"
                filters={search}
                queryMode="always"
                onChange={(patch) => updateFilter(patch)}
              />
            </div>
          </details>
          <button
            className="clear-button"
            type="button"
            onClick={() =>
              updateSearch({
                name: undefined,
                release: undefined,
                status: undefined,
                issue: undefined,
                from: undefined,
                to: undefined,
                ...EMPTY_ENRICHED_FILTERS,
              })
            }
          >
            Clear
          </button>
        </section>

        <div className="issue-bench">
          <section className="issue-ledger" aria-labelledby="issue-ledger-title">
            <header className="panel-heading">
              <div>
                <h2 id="issue-ledger-title">Error groups</h2>
                <span>
                  {search.source === 'live' ? 'Most recently seen' : 'Illustrative groups'}
                </span>
              </div>
              <output>{issues.length} loaded</output>
            </header>
            {issuesQuery.isLoading ? (
              <output className="ledger-state loading-state">
                <span className="loading-line" />
                <span className="loading-line" />
                <p>Grouping error signals…</p>
              </output>
            ) : issuesQuery.error ? (
              <div className="ledger-state error-state" role="alert">
                <strong>Issues could not be loaded.</strong>
                <p>{issuesQuery.error.message} Check the local API and token, then retry.</p>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void issuesQuery.refetch()}
                >
                  Try again
                </button>
              </div>
            ) : issues.length === 0 ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="issues" size={24} />
                <strong>No grouped errors match this view.</strong>
                <p>Clear a filter or widen the selected time range.</p>
              </div>
            ) : (
              <div className="issue-rows">
                {issues.map((issue) => {
                  const selected = issue.fingerprint === selectedIssue?.fingerprint;
                  return (
                    <button
                      className={`issue-row ${selected ? 'selected' : ''}`}
                      key={issue.fingerprint}
                      type="button"
                      aria-label={`Inspect ${issue.name ?? 'error'}: ${issue.message}`}
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => updateSearch({ issue: issue.fingerprint })}
                    >
                      <span className="issue-signal" aria-hidden="true" />
                      <span className="issue-copy">
                        <strong>{issue.name ?? 'Error'}</strong>
                        <span>{issue.message}</span>
                        <small>
                          {issue.latestPagePath ?? 'Page unavailable'} ·{' '}
                          {issue.latestRelease ?? 'Release unavailable'}
                        </small>
                      </span>
                      <span className="issue-impact">
                        <strong>{issue.occurrenceCount}</strong>
                        <span>events</span>
                        <time dateTime={new Date(issue.lastSeen).toISOString()}>
                          {relativeTime(issue.lastSeen, queryAnchor)}
                        </time>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {!issuesQuery.isLoading && !issuesQuery.error && issues.length > 0 ? (
              <footer className="ledger-footer">
                <span>
                  {issuesQuery.hasNextPage
                    ? 'More issue groups are available'
                    : 'End of issue window'}
                </span>
                {issuesQuery.hasNextPage ? (
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={issuesQuery.isFetchingNextPage}
                    onClick={() => void issuesQuery.fetchNextPage()}
                  >
                    {issuesQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
                  </button>
                ) : null}
              </footer>
            ) : null}
          </section>

          <IssueDetail
            anchor={queryAnchor}
            issue={selectedIssue}
            search={search}
            token={token}
            onUpdated={() => void issuesQuery.refetch()}
          />
        </div>
      </main>
    </ConsoleShell>
  );
}

function IssueDetail({
  anchor,
  issue,
  onUpdated,
  search,
  token,
}: {
  readonly anchor: number;
  readonly issue: ErrorIssue | undefined;
  readonly onUpdated: () => void;
  readonly search: IssueSearch;
  readonly token: string;
}) {
  const history = useQuery({
    queryKey: ['issue-history', search.project, search.environment, issue?.fingerprint, token],
    queryFn: ({ signal }) => {
      if (issue === undefined) throw new Error('Select an issue before loading its history.');
      return fetchIssueHistory({
        projectId: search.project,
        environment: search.environment,
        fingerprint: issue.fingerprint,
        token,
        signal,
      });
    },
    enabled: search.source === 'live' && token.length > 0 && issue !== undefined,
  });
  const lifecycle = useMutation({
    mutationFn: (status: IssueStatus) => {
      if (issue === undefined) throw new Error('Select an issue before changing its status.');
      return updateIssueStatus({
        projectId: search.project,
        environment: search.environment,
        fingerprint: issue.fingerprint,
        status,
        token,
      });
    },
    onSuccess: () => {
      onUpdated();
      void history.refetch();
    },
  });

  if (!issue) {
    return (
      <aside className="issue-detail empty-detail" aria-label="Issue detail">
        <SpectroIcon name="issues" size={26} />
        <strong>Select an issue to inspect it.</strong>
        <p>Its impact and latest available context will appear here.</p>
      </aside>
    );
  }
  const rangeMs = TIME_RANGES[search.range].milliseconds;
  const promptWindowFrom = search.from ?? anchor - rangeMs;
  const promptWindowTo = search.to ?? anchor;
  return (
    <aside className="issue-detail" aria-labelledby="selected-issue-name">
      <header className="issue-detail-heading">
        <span className="issue-signal" aria-hidden="true" />
        <div>
          <h2 id="selected-issue-name">{issue.name ?? 'Error'}</h2>
          <p>{issue.message}</p>
        </div>
      </header>
      {search.source === 'live' ? (
        <IssueInvestigationPromptButton
          projectId={search.project}
          environment={search.environment}
          fingerprint={issue.fingerprint}
          from={promptWindowFrom}
          to={promptWindowTo}
        />
      ) : null}
      <div className="issue-statline">
        <div>
          <strong>{issue.occurrenceCount}</strong>
          <span>Occurrences</span>
        </div>
        <div>
          <strong>{issue.affectedSessionCount}</strong>
          <span>Sessions</span>
        </div>
        <div>
          <strong>{issue.affectedUserCount}</strong>
          <span>Users</span>
        </div>
      </div>
      <section className="issue-lifecycle" aria-labelledby="issue-status-title">
        <div>
          <span id="issue-status-title">Lifecycle status</span>
          <strong>{issue.status}</strong>
        </div>
        <div className="status-actions" aria-label="Set issue lifecycle status">
          {(['open', 'resolved', 'ignored'] as const).map((status) => (
            <button
              type="button"
              key={status}
              aria-pressed={issue.status === status}
              disabled={search.source !== 'live' || lifecycle.isPending}
              onClick={() => lifecycle.mutate(status)}
            >
              {status}
            </button>
          ))}
        </div>
        {search.source !== 'live' ? <p>Connect the API to persist lifecycle changes.</p> : null}
        {lifecycle.isError ? <p role="alert">{lifecycle.error.message}</p> : null}
      </section>
      {search.source === 'live' ? (
        <section className="issue-history" aria-labelledby="issue-history-title">
          <div className="issue-history-heading">
            <span id="issue-history-title">Recent changes</span>
            {history.isFetching ? <small>Refreshing…</small> : null}
          </div>
          {history.isError ? <p role="alert">{history.error.message}</p> : null}
          {history.data?.data.length === 0 ? <p>No lifecycle changes recorded yet.</p> : null}
          {history.data?.data.length ? (
            <ol>
              {history.data.data.map((record) => (
                <li key={record.id}>
                  <span>
                    {record.previousStatus === undefined
                      ? 'Created as'
                      : `${record.previousStatus} →`}{' '}
                    <strong>{record.status}</strong>
                  </span>
                  <time dateTime={record.changedAt}>
                    {formatDateTime(Date.parse(record.changedAt))}
                  </time>
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      ) : null}
      <dl className="issue-readout">
        <div>
          <dt>First seen</dt>
          <dd>{formatDateTime(issue.firstSeen)}</dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd>{relativeTime(issue.lastSeen, anchor)}</dd>
        </div>
        <div>
          <dt>Latest page</dt>
          <dd>{issue.latestPagePath ?? 'Not available'}</dd>
        </div>
        <div>
          <dt>Latest release</dt>
          <dd>{issue.latestRelease ?? 'Not available'}</dd>
        </div>
        <div className="fingerprint-readout">
          <dt>Fingerprint</dt>
          <dd>{issue.fingerprint}</dd>
        </div>
      </dl>
      <Link
        className="occurrence-link"
        to="/"
        search={{
          ...pickBaseSearch(search),
          ...pickEnrichedFilterSearch(search, { includeQuery: true }),
          type: 'error',
          ...(search.name === undefined ? {} : { name: search.name }),
          ...(search.release === undefined ? {} : { release: search.release }),
          fingerprint: issue.fingerprint,
          event: issue.latestEventId,
        }}
      >
        View matching events
        <span aria-hidden="true">→</span>
      </Link>
      <p className="issue-scope-note">
        Counts are calculated inside this query window. Lifecycle status persists across windows;
        ownership is not part of this version.
      </p>
    </aside>
  );
}

function EventLedger({
  events,
  error,
  hasNextPage,
  isFetchingNextPage,
  isLoading,
  onLoadMore,
  onRetry,
  onSelect,
  search,
  selectedId,
  source,
}: {
  readonly events: readonly EventListItem[];
  readonly error: Error | null;
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isLoading: boolean;
  readonly onLoadMore: () => void;
  readonly onRetry: () => void;
  readonly onSelect: (eventId: string) => void;
  readonly search: ExplorerSearch;
  readonly selectedId: string | undefined;
  readonly source: ExplorerSearch['source'];
}) {
  return (
    <section className="event-ledger" aria-labelledby="event-ledger-title" aria-busy={isLoading}>
      <header className="panel-heading">
        <div>
          <h2 id="event-ledger-title">Event ledger</h2>
          <span>{source === 'illustrative' ? 'Illustrative rows' : 'Newest first'}</span>
        </div>
        <output>{events.length} loaded</output>
      </header>
      {isLoading ? (
        <output className="ledger-state loading-state">
          <span className="loading-line" />
          <span className="loading-line" />
          <span className="loading-line" />
          <p>Querying event plane…</p>
        </output>
      ) : error ? (
        <div className="ledger-state error-state" role="alert">
          <strong>Events could not be loaded.</strong>
          <p>{error.message} Check the local API and token, then retry.</p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : events.length === 0 ? (
        <div className="ledger-state empty-state">
          <SpectroIcon name="filter" size={24} />
          <strong>No events match this view.</strong>
          <p>Clear a filter or widen the selected time range.</p>
        </div>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Event</th>
                <th scope="col">Type</th>
                <th scope="col">Session</th>
                <th scope="col">Page</th>
              </tr>
            </thead>
            <tbody>
              {events.map((item) => {
                const selected = item.event.id === selectedId;
                return (
                  <tr key={item.event.id} className={selected ? 'selected' : undefined}>
                    <td className="event-time">{formatTimestamp(item.event.timestamp)}</td>
                    <td>
                      <button
                        className="event-name-button"
                        type="button"
                        onClick={() => onSelect(item.event.id)}
                        aria-current={selected ? 'true' : undefined}
                      >
                        <span className={`event-dot ${item.event.type}`} aria-hidden="true" />
                        {item.event.name}
                      </button>
                    </td>
                    <td>
                      <span className={`event-type ${item.event.type}`}>
                        {eventTypeLabels[item.event.type]}
                      </span>
                    </td>
                    <td className="telemetry-cell">
                      {item.event.context.session?.id ? (
                        <Link
                          className="session-link"
                          to="/sessions/$sessionId"
                          params={{ sessionId: item.event.context.session.id }}
                          search={{
                            ...pickBaseSearch(search),
                            event: item.event.id,
                          }}
                        >
                          {item.event.context.session.id}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="telemetry-cell">{item.event.context.page?.path ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!isLoading && !error && events.length > 0 ? (
        <footer className="ledger-footer">
          <span>{hasNextPage ? 'More events are available' : 'End of loaded window'}</span>
          {hasNextPage ? (
            <button
              className="secondary-button"
              type="button"
              onClick={onLoadMore}
              disabled={isFetchingNextPage}
            >
              {isFetchingNextPage ? 'Loading…' : 'Load earlier'}
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}
