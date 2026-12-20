import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent, type ReactNode } from 'react';

import {
  createApiToken,
  fetchApiTokens,
  revokeApiToken,
  type ApiToken,
  type CreatedApiToken,
  type MachineTokenScope,
} from './api-token-client.js';
import { hostedConsole } from './auth-client.js';
import { pickBaseSearch } from './event-query.js';
import type { SettingsSearch } from './settings-navigation.js';
import { useWorkspace } from './workspace-context.js';
import type { ProjectSummary } from './workspace-client.js';

export function environmentsForProjects(
  projects: readonly ProjectSummary[],
  projectIds: readonly string[],
): string[] {
  const selected =
    projectIds.length === 0
      ? projects
      : projects.filter((project) => projectIds.includes(project.id));
  return (
    [...new Set(selected.flatMap((project) => project.environments))]
      // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
      .sort()
  );
}

export function apiTokenStatus(
  token: Pick<ApiToken, 'expiresAt' | 'revokedAt'>,
  now = Date.now(),
): 'Active' | 'Expired' | 'Revoked' {
  if (token.revokedAt !== null) return 'Revoked';
  return Date.parse(token.expiresAt) <= now ? 'Expired' : 'Active';
}

export function ApiTokensSettings({ search }: { readonly search: SettingsSearch }): ReactNode {
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const selectedProject = workspace?.projects.find((project) => project.id === search.project);
  const organizationId =
    search.organization ?? selectedProject?.organizationId ?? workspace?.organizations[0]?.id;
  const organization = workspace?.organizations.find((item) => item.id === organizationId);
  const organizationProjects =
    workspace?.projects.filter((project) => project.organizationId === organizationId) ?? [];
  const canManage = organization?.role === 'owner' || organization?.role === 'admin';
  const queryKey = ['organization-api-tokens', organizationId] as const;
  const tokensQuery = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      if (organizationId === undefined) throw new Error('Select an organization first.');
      return fetchApiTokens({
        organizationId,
        limit: 100,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
        signal,
      });
    },
    getNextPageParam: (page) => page.nextCursor,
    enabled: hostedConsole && canManage && organizationId !== undefined,
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState('CI automation');
  const [scopes, setScopes] = useState<MachineTokenScope[]>(['telemetry:read']);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [environments, setEnvironments] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [createdToken, setCreatedToken] = useState<CreatedApiToken>();
  const [formError, setFormError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const createMutation = useMutation({
    mutationFn: createApiToken,
    gcTime: 0,
    onSuccess: async (result) => {
      setCreatedToken(result);
      setCreateOpen(false);
      setFormError(undefined);
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => setFormError(error.message),
  });
  const revokeMutation = useMutation({
    mutationFn: revokeApiToken,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  const availableEnvironments = environmentsForProjects(organizationProjects, projectIds);
  const tokens = tokensQuery.data?.pages.flatMap((page) => page.data) ?? [];

  function toggleScope(scope: MachineTokenScope): void {
    setScopes((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope],
    );
  }

  function toggleProject(projectId: string): void {
    const next = projectIds.includes(projectId)
      ? projectIds.filter((item) => item !== projectId)
      : [...projectIds, projectId];
    const nextEnvironments = environmentsForProjects(organizationProjects, next);
    setProjectIds(next);
    setEnvironments((current) => current.filter((item) => nextEnvironments.includes(item)));
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setFormError(undefined);
    if (organizationId === undefined || scopes.length === 0) {
      setFormError('Choose at least one token scope.');
      return;
    }
    createMutation.mutate({
      organizationId,
      label: label.trim(),
      scopes,
      projectIds,
      environments,
      expiresInDays,
    });
  }

  async function copyToken(): Promise<void> {
    if (createdToken === undefined) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setFormError('Clipboard access was denied. Select and copy the token manually.');
    }
  }

  return (
    <main className="event-workspace settings-workspace api-tokens-workspace">
      <header className="settings-heading">
        <div>
          <h1>API tokens</h1>
          <p>
            Scoped, expiring machine credentials for {organization?.name ?? 'your organization'}.
          </p>
        </div>
        <Link className="secondary-button" to="/api-guide" search={pickBaseSearch(search)}>
          Open API Guide
        </Link>
      </header>

      {!hostedConsole ? (
        <section className="settings-notice">
          <h2>Hosted machine credentials</h2>
          <p>Machine API tokens are managed in the authenticated hosted Console.</p>
        </section>
      ) : organizationId === undefined ? (
        <section className="settings-notice">
          <h2>Select an organization</h2>
          <p>Join or create an organization before managing machine API tokens.</p>
        </section>
      ) : !canManage ? (
        <section className="settings-notice">
          <h2>Read-only access</h2>
          <p>Only organization Owners and Admins can view, create, or revoke machine API tokens.</p>
        </section>
      ) : tokensQuery.isPending ? (
        <output className="settings-status" aria-live="polite">
          Loading API tokens…
        </output>
      ) : tokensQuery.isError ? (
        <section className="settings-notice" role="alert">
          <h2>API tokens could not be loaded</h2>
          <p>{tokensQuery.error.message}</p>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void tokensQuery.refetch()}
          >
            Try again
          </button>
        </section>
      ) : (
        <section className="settings-key-panel" aria-labelledby="api-tokens-title">
          <div className="settings-section-heading">
            <div>
              <h2 id="api-tokens-title">Machine API tokens</h2>
              <p>
                Use separate credentials for each automation consumer and revoke them independently.
              </p>
            </div>
            {createdToken === undefined ? (
              <button
                className="secondary-button"
                type="button"
                disabled={createMutation.isPending}
                onClick={() => {
                  setCreateOpen((open) => !open);
                  setFormError(undefined);
                }}
              >
                {createOpen ? 'Cancel' : 'Create token'}
              </button>
            ) : null}
          </div>

          {formError ? (
            <p className="settings-form-error" role="alert">
              {formError}
            </p>
          ) : null}

          {createdToken ? (
            <section className="one-time-key" aria-labelledby="api-token-created-title">
              <div className="one-time-key-heading">
                <div>
                  <h3 id="api-token-created-title">Save this token now</h3>
                  <p>
                    For security, Spectro cannot show this token again after you acknowledge it.
                  </p>
                </div>
                <button
                  className="text-button"
                  type="button"
                  onClick={() => {
                    setCreatedToken(undefined);
                    createMutation.reset();
                  }}
                >
                  I have saved this token
                </button>
              </div>
              <div className="secret-field">
                <code>{createdToken.token}</code>
                <button className="secondary-button" type="button" onClick={() => void copyToken()}>
                  {copied ? 'Copied' : 'Copy token'}
                </button>
              </div>
              <p className="settings-security-note">
                Store it in your CI secret manager as SPECTRO_API_TOKEN. It is not written to the
                URL or browser storage.
              </p>
            </section>
          ) : null}

          {createOpen && createdToken === undefined ? (
            <form className="write-key-form api-token-form" onSubmit={submit}>
              <label>
                <span>Token label</span>
                <input
                  autoComplete="off"
                  maxLength={120}
                  required
                  value={label}
                  onChange={(event) => setLabel(event.currentTarget.value)}
                />
              </label>
              <fieldset>
                <legend>Scopes</legend>
                <label className="token-checkbox">
                  <input
                    type="checkbox"
                    aria-label="telemetry:read scope"
                    checked={scopes.includes('telemetry:read')}
                    onChange={() => toggleScope('telemetry:read')}
                  />
                  <span>
                    <strong>telemetry:read</strong>
                    <small>Read implemented project telemetry queries.</small>
                  </span>
                </label>
                <label className="token-checkbox">
                  <input
                    type="checkbox"
                    aria-label="releases:write scope"
                    checked={scopes.includes('releases:write')}
                    onChange={() => toggleScope('releases:write')}
                  />
                  <span>
                    <strong>releases:write</strong>
                    <small>
                      Reserved for upcoming release artifact upload routes; no telemetry access.
                    </small>
                  </span>
                </label>
              </fieldset>
              <fieldset>
                <legend>Project allowlist</legend>
                <p className="settings-security-note">
                  No selection allows every project in this organization.
                </p>
                {organizationProjects.map((project) => (
                  <label className="token-checkbox" key={project.id}>
                    <input
                      type="checkbox"
                      checked={projectIds.includes(project.id)}
                      onChange={() => toggleProject(project.id)}
                    />
                    <span>{project.name}</span>
                  </label>
                ))}
              </fieldset>
              <fieldset>
                <legend>Environment allowlist</legend>
                <p className="settings-security-note">
                  No selection allows every registered environment in the eligible projects.
                </p>
                {availableEnvironments.map((environment) => (
                  <label className="token-checkbox" key={environment}>
                    <input
                      type="checkbox"
                      checked={environments.includes(environment)}
                      onChange={() =>
                        setEnvironments((current) =>
                          current.includes(environment)
                            ? current.filter((item) => item !== environment)
                            : [...current, environment],
                        )
                      }
                    />
                    <span>{environment}</span>
                  </label>
                ))}
              </fieldset>
              <label>
                <span>Expires in</span>
                <select
                  value={expiresInDays}
                  onChange={(event) => setExpiresInDays(Number(event.currentTarget.value))}
                >
                  {[30, 90, 180, 365].map((days) => (
                    <option key={days} value={days}>
                      {days} days
                    </option>
                  ))}
                </select>
              </label>
              <button className="primary-button" type="submit" disabled={createMutation.isPending}>
                {createMutation.isPending ? 'Creating token…' : 'Create machine token'}
              </button>
              <p className="settings-security-note">
                Every token expires within 365 days. Plaintext is returned only once; Spectro stores
                a SHA-256 verifier.
              </p>
            </form>
          ) : null}

          {tokens.length === 0 ? (
            <div className="settings-first-key">
              <div>
                <h3>No machine tokens yet</h3>
                <p>Create a scoped token for read-only investigation or future release uploads.</p>
              </div>
            </div>
          ) : (
            <div className="write-key-list" aria-label="Organization machine API tokens">
              {tokens.map((token) => (
                <ApiTokenRow
                  key={token.id}
                  item={token}
                  revoking={
                    revokeMutation.isPending && revokeMutation.variables?.tokenId === token.id
                  }
                  onRevoke={() => {
                    if (apiTokenStatus(token) !== 'Active') return;
                    if (
                      !window.confirm(
                        `Revoke “${token.label}”? Automation using it will lose access.`,
                      )
                    )
                      return;
                    if (organizationId !== undefined) {
                      revokeMutation.mutate({ organizationId, tokenId: token.id });
                    }
                  }}
                />
              ))}
            </div>
          )}
          {tokensQuery.hasNextPage ? (
            <button
              className="secondary-button"
              type="button"
              disabled={tokensQuery.isFetchingNextPage}
              onClick={() => void tokensQuery.fetchNextPage()}
            >
              {tokensQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </button>
          ) : null}
          {revokeMutation.isError ? (
            <p className="settings-form-error" role="alert">
              {revokeMutation.error.message}
            </p>
          ) : null}
        </section>
      )}
    </main>
  );
}

function formatTokenDate(value: string): string {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(value));
}

function ApiTokenRow({
  item,
  revoking,
  onRevoke,
}: {
  readonly item: ApiToken;
  readonly revoking: boolean;
  readonly onRevoke: () => void;
}): ReactNode {
  const status = apiTokenStatus(item);
  return (
    <article className={`write-key-row api-token-row${status === 'Active' ? '' : ' revoked'}`}>
      <div className="write-key-indicator" aria-hidden="true" />
      <div className="write-key-details">
        <div className="write-key-title-line">
          <strong>{item.label}</strong>
          <span>{status}</span>
        </div>
        <code>{item.tokenHint}</code>
        <small>{item.scopes.join(' · ')}</small>
        <small>
          {item.projectIds.length === 0
            ? 'All organization projects'
            : `${item.projectIds.length} allowed project${item.projectIds.length === 1 ? '' : 's'}`}
          {' · '}
          {item.environments.length === 0
            ? 'All eligible environments'
            : item.environments.join(', ')}
        </small>
        <small>
          Created {formatTokenDate(item.createdAt)} · Expires {formatTokenDate(item.expiresAt)} ·
          Last used {item.lastUsedAt === null ? 'never' : formatTokenDate(item.lastUsedAt)}
          {item.revokedAt === null ? '' : ` · Revoked ${formatTokenDate(item.revokedAt)}`}
        </small>
      </div>
      {status === 'Active' ? (
        <button
          className="text-button revoke-key-button"
          type="button"
          onClick={onRevoke}
          disabled={revoking}
        >
          {revoking ? 'Revoking…' : 'Revoke'}
        </button>
      ) : null}
    </article>
  );
}
