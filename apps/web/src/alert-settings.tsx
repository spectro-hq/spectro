import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';

import {
  createAlertChannel,
  createAlertRule,
  fetchAlertChannels,
  fetchAlertDeliveries,
  fetchAlertRules,
  updateAlertChannel,
  updateAlertRule,
  type AlertChannelType,
  type AlertRuleType,
} from './alert-client.js';
import { hostedConsole } from './auth-client.js';
import type { ExplorerSearch } from './event-query.js';
import { useWorkspace } from './workspace-context.js';

const ruleLabels: Record<AlertRuleType, string> = {
  new_issue: 'New error issue',
  issue_regression: 'Resolved issue regressed',
  threshold: 'Health threshold breached',
};

export function AlertSettings({ search }: { readonly search: ExplorerSearch }): ReactNode {
  const workspace = useWorkspace();
  const project = workspace?.projects.find((item) => item.id === search.project);
  const organization = workspace?.organizations.find((item) => item.id === project?.organizationId);
  const canManage = organization?.role === 'owner' || organization?.role === 'admin';
  const scope = { projectId: search.project, environment: search.environment };
  const queryKey = ['alerting', search.project, search.environment] as const;
  const queryClient = useQueryClient();
  const channels = useQuery({
    queryKey: [...queryKey, 'channels'],
    queryFn: ({ signal }) => fetchAlertChannels(scope, signal),
    enabled: hostedConsole && canManage,
  });
  const rules = useQuery({
    queryKey: [...queryKey, 'rules'],
    queryFn: ({ signal }) => fetchAlertRules(scope, signal),
    enabled: hostedConsole && canManage,
  });
  const deliveries = useQuery({
    queryKey: [...queryKey, 'deliveries'],
    queryFn: ({ signal }) => fetchAlertDeliveries(scope, signal),
    enabled: hostedConsole && canManage,
    refetchInterval: 30_000,
  });
  const [error, setError] = useState<string>();
  const invalidate = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey });
  };
  const channelMutation = useMutation({
    mutationFn: createAlertChannel.bind(undefined, scope),
    onSuccess: async () => {
      setError(undefined);
      await invalidate();
    },
    onError: (cause) => setError(cause.message),
  });
  const ruleMutation = useMutation({
    mutationFn: createAlertRule.bind(undefined, scope),
    onSuccess: async () => {
      setError(undefined);
      await invalidate();
    },
    onError: (cause) => setError(cause.message),
  });
  const toggleMutation = useMutation({
    mutationFn: async (input: {
      readonly kind: 'channel' | 'rule';
      readonly id: string;
      readonly enabled: boolean;
    }) => {
      if (input.kind === 'channel') {
        await updateAlertChannel(scope, input.id, { enabled: input.enabled });
      } else {
        await updateAlertRule(scope, input.id, { enabled: input.enabled });
      }
    },
    onSuccess: invalidate,
    onError: (cause) => setError(cause.message),
  });

  const [channelType, setChannelType] = useState<AlertChannelType>('webhook');
  const [channelLabel, setChannelLabel] = useState('On-call notifications');
  const [destination, setDestination] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const [ruleType, setRuleType] = useState<AlertRuleType>('new_issue');
  const [ruleLabel, setRuleLabel] = useState('New issue alert');
  const [selectedChannels, setSelectedChannels] = useState<readonly string[]>([]);
  const [metric, setMetric] = useState('error_count');
  const [threshold, setThreshold] = useState('10');
  const [minimumSamples, setMinimumSamples] = useState('10');
  const [windowSeconds, setWindowSeconds] = useState('300');
  const [cadenceSeconds, setCadenceSeconds] = useState('60');
  const [cooldownSeconds, setCooldownSeconds] = useState('300');
  const [webVital, setWebVital] = useState('lcp');

  function submitChannel(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const secret =
      channelType === 'email'
        ? { to: destination.trim() }
        : channelType === 'slack'
          ? { url: destination.trim() }
          : { url: destination.trim(), signingSecret };
    channelMutation.mutate(
      { type: channelType, label: channelLabel.trim(), secret },
      {
        onSuccess: () => {
          setDestination('');
          setSigningSecret('');
        },
      },
    );
  }

  function submitRule(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const config =
      ruleType === 'threshold'
        ? {
            metric,
            comparison: 'gt',
            threshold: Number(threshold),
            windowSeconds: Number(windowSeconds),
            minimumSamples: Number(minimumSamples),
            cadenceSeconds: Number(cadenceSeconds),
            cooldownSeconds: Number(cooldownSeconds),
            ...(metric === 'web_vital_poor_ratio' ? { webVital } : {}),
          }
        : { cooldownSeconds: Number(cooldownSeconds) };
    ruleMutation.mutate(
      { type: ruleType, label: ruleLabel.trim(), channelIds: selectedChannels, config },
      {
        onSuccess: () => setSelectedChannels([]),
      },
    );
  }

  if (!hostedConsole) {
    return (
      <main className="event-workspace settings-workspace">
        <section className="settings-notice">
          <h1>Alerting</h1>
          <p>Alert channels and rules are managed in the authenticated hosted Console.</p>
        </section>
      </main>
    );
  }
  if (!canManage) {
    return (
      <main className="event-workspace settings-workspace">
        <section className="settings-notice">
          <h1>Alerting</h1>
          <p>Only organization Owners and Admins can manage notification channels and rules.</p>
        </section>
      </main>
    );
  }

  return (
    <main className="event-workspace settings-workspace">
      <header className="settings-heading">
        <div>
          <h1>Alerting</h1>
          <p>
            High-signal notifications for {project?.name ?? search.project} / {search.environment}.
          </p>
        </div>
      </header>
      {error ? (
        <p className="settings-form-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="settings-key-panel" aria-labelledby="channels-title">
        <div className="settings-section-heading">
          <div>
            <h2 id="channels-title">Notification channels</h2>
            <p>Secrets are encrypted at rest. Only non-secret destination hints are shown.</p>
          </div>
        </div>
        {channels.isPending ? <output className="settings-status">Loading channels…</output> : null}
        {channels.isError ? <p role="alert">{channels.error.message}</p> : null}
        <div className="write-key-list" aria-label="Configured notification channels">
          {channels.data?.map((channel) => (
            <article className="write-key-row" key={channel.id}>
              <div className="write-key-indicator" aria-hidden="true" />
              <div className="write-key-details">
                <div className="write-key-title-line">
                  <strong>{channel.label}</strong>
                  <span>{channel.type}</span>
                </div>
                <code>{channel.destinationHint}</code>
                <small>
                  {channel.enabled ? 'Enabled' : 'Disabled'} · revision {channel.revision}
                </small>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={channel.enabled}
                  disabled={toggleMutation.isPending}
                  onChange={(event) =>
                    toggleMutation.mutate({
                      kind: 'channel',
                      id: channel.id,
                      enabled: event.target.checked,
                    })
                  }
                />
                <span>Enabled</span>
              </label>
            </article>
          ))}
        </div>
        <form className="write-key-form" onSubmit={submitChannel}>
          <h3>Add a channel</h3>
          <label>
            <span>Type</span>
            <select
              value={channelType}
              onChange={(event) => {
                setChannelType(event.target.value as AlertChannelType);
                setDestination('');
              }}
            >
              <option value="webhook">Signed webhook</option>
              <option value="slack">Slack incoming webhook</option>
              <option value="email">Transactional email</option>
            </select>
          </label>
          <label>
            <span>Label</span>
            <input
              required
              maxLength={120}
              value={channelLabel}
              onChange={(event) => setChannelLabel(event.target.value)}
            />
          </label>
          <label>
            <span>
              {channelType === 'email'
                ? 'Recipient email'
                : channelType === 'slack'
                  ? 'Slack webhook URL'
                  : 'HTTPS webhook URL'}
            </span>
            <input
              required
              type={channelType === 'email' ? 'email' : 'url'}
              value={destination}
              onChange={(event) => setDestination(event.target.value)}
              placeholder={channelType === 'email' ? 'on-call@example.com' : 'https://'}
            />
          </label>
          {channelType === 'webhook' ? (
            <label>
              <span>HMAC signing secret</span>
              <input
                required
                minLength={16}
                maxLength={512}
                type="password"
                autoComplete="new-password"
                value={signingSecret}
                onChange={(event) => setSigningSecret(event.target.value)}
              />
              <small>
                Sent as sha256 HMAC over timestamp.body. It is never returned by the API.
              </small>
            </label>
          ) : null}
          <button className="primary-button" type="submit" disabled={channelMutation.isPending}>
            {channelMutation.isPending ? 'Adding…' : 'Add channel'}
          </button>
        </form>
      </section>

      <section className="settings-key-panel" aria-labelledby="rules-title">
        <div className="settings-section-heading">
          <div>
            <h2 id="rules-title">Alert rules</h2>
            <p>Deterministic rules with bounded windows, cadence, and cooldown.</p>
          </div>
        </div>
        {rules.isPending ? <output className="settings-status">Loading rules…</output> : null}
        {rules.isError ? <p role="alert">{rules.error.message}</p> : null}
        <div className="write-key-list" aria-label="Configured alert rules">
          {rules.data?.map((rule) => (
            <article className="write-key-row" key={rule.id}>
              <div className="write-key-indicator" aria-hidden="true" />
              <div className="write-key-details">
                <div className="write-key-title-line">
                  <strong>{rule.label}</strong>
                  <span>{ruleLabels[rule.type]}</span>
                </div>
                <small>
                  {rule.channelIds.length} channel{rule.channelIds.length === 1 ? '' : 's'} ·
                  revision {rule.revision}
                </small>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  disabled={toggleMutation.isPending}
                  onChange={(event) =>
                    toggleMutation.mutate({
                      kind: 'rule',
                      id: rule.id,
                      enabled: event.target.checked,
                    })
                  }
                />
                <span>Enabled</span>
              </label>
            </article>
          ))}
        </div>
        <form className="write-key-form" onSubmit={submitRule}>
          <h3>Add a rule</h3>
          <label>
            <span>Trigger</span>
            <select
              value={ruleType}
              onChange={(event) => {
                const type = event.target.value as AlertRuleType;
                setRuleType(type);
                setRuleLabel(ruleLabels[type]);
                if (type !== 'threshold') {
                  setThreshold('10');
                  setMinimumSamples('1');
                }
              }}
            >
              {Object.entries(ruleLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Label</span>
            <input
              required
              maxLength={120}
              value={ruleLabel}
              onChange={(event) => setRuleLabel(event.target.value)}
            />
          </label>
          <fieldset>
            <legend>Destination channels</legend>
            {channels.data?.length === 0 ? <p>Add a channel before creating a rule.</p> : null}
            {channels.data?.map((channel) => (
              <label key={channel.id}>
                <input
                  type="checkbox"
                  checked={selectedChannels.includes(channel.id)}
                  onChange={(event) =>
                    setSelectedChannels((current) =>
                      event.target.checked
                        ? [...current, channel.id]
                        : current.filter((id) => id !== channel.id),
                    )
                  }
                />
                <span>
                  {channel.label} · {channel.destinationHint}
                </span>
              </label>
            ))}
          </fieldset>
          {ruleType === 'threshold' ? (
            <>
              <label>
                <span>Metric</span>
                <select value={metric} onChange={(event) => setMetric(event.target.value)}>
                  <option value="error_count">Error count</option>
                  <option value="http_5xx_failure_rate">HTTP 5xx failure rate</option>
                  <option value="web_vital_poor_ratio">Poor Web Vital ratio</option>
                </select>
              </label>
              {metric === 'web_vital_poor_ratio' ? (
                <label>
                  <span>Web Vital</span>
                  <select value={webVital} onChange={(event) => setWebVital(event.target.value)}>
                    {['cls', 'fcp', 'inp', 'lcp', 'ttfb'].map((vital) => (
                      <option key={vital}>{vital}</option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label>
                <span>Threshold</span>
                <input
                  required
                  type="number"
                  min="0"
                  max={metric === 'error_count' ? undefined : '1'}
                  step="any"
                  value={threshold}
                  onChange={(event) => setThreshold(event.target.value)}
                />
              </label>
              <label>
                <span>Minimum samples</span>
                <input
                  required
                  type="number"
                  min="1"
                  max="1000000"
                  value={minimumSamples}
                  onChange={(event) => setMinimumSamples(event.target.value)}
                />
              </label>
              <label>
                <span>Window</span>
                <select
                  value={windowSeconds}
                  onChange={(event) => setWindowSeconds(event.target.value)}
                >
                  <option value="60">1 minute</option>
                  <option value="300">5 minutes</option>
                  <option value="900">15 minutes</option>
                  <option value="1800">30 minutes</option>
                  <option value="3600">1 hour</option>
                </select>
              </label>
              <label>
                <span>Evaluation cadence</span>
                <select
                  value={cadenceSeconds}
                  onChange={(event) => setCadenceSeconds(event.target.value)}
                >
                  <option value="60">1 minute</option>
                  <option value="300">5 minutes</option>
                  <option value="900">15 minutes</option>
                  <option value="1800">30 minutes</option>
                  <option value="3600">1 hour</option>
                </select>
              </label>
            </>
          ) : null}
          <label>
            <span>Cooldown</span>
            <select
              value={cooldownSeconds}
              onChange={(event) => setCooldownSeconds(event.target.value)}
            >
              <option value="60">1 minute</option>
              <option value="300">5 minutes</option>
              <option value="900">15 minutes</option>
              <option value="3600">1 hour</option>
              <option value="86400">24 hours</option>
            </select>
          </label>
          <button
            className="primary-button"
            type="submit"
            disabled={ruleMutation.isPending || selectedChannels.length === 0}
          >
            {ruleMutation.isPending ? 'Adding…' : 'Add rule'}
          </button>
        </form>
      </section>

      <section className="settings-key-panel" aria-labelledby="deliveries-title">
        <div className="settings-section-heading">
          <div>
            <h2 id="deliveries-title">Recent deliveries</h2>
            <p>Durable status, attempts, and safe provider error codes.</p>
          </div>
        </div>
        {deliveries.isPending ? (
          <output className="settings-status">Loading deliveries…</output>
        ) : null}
        {deliveries.isError ? <p role="alert">{deliveries.error.message}</p> : null}
        {deliveries.data?.data.length === 0 ? <p>No alert deliveries have been recorded.</p> : null}
        <div className="write-key-list" aria-label="Recent alert deliveries">
          {deliveries.data?.data.map((delivery) => (
            <article className="write-key-row" key={delivery.id}>
              <div className="write-key-indicator" aria-hidden="true" />
              <div className="write-key-details">
                <div className="write-key-title-line">
                  <strong>{delivery.ruleLabel}</strong>
                  <span>{delivery.state}</span>
                </div>
                <code>
                  {delivery.channelLabel} · {ruleLabels[delivery.ruleType]}
                </code>
                <small>
                  Attempt {delivery.attemptCount} of 5 ·{' '}
                  {new Intl.DateTimeFormat('en', {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }).format(new Date(delivery.createdAt))}
                  {delivery.lastErrorCode ? ` · ${delivery.lastErrorCode}` : ''}
                </small>
              </div>
            </article>
          ))}
        </div>
      </section>
    </main>
  );
}
