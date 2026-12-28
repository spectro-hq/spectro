import { useEffect, useState, type FormEvent } from 'react';

import { hostedConsole } from './auth-client.js';
import {
  isProjectId,
  isTimeRange,
  TIME_RANGES,
  type DataSource,
  type TimeRange,
} from './event-query.js';
import { SpectroIcon } from './spectro-icons.js';

type ColorTheme = 'light' | 'dark';

function initialColorTheme(): ColorTheme {
  const documentTheme = document.documentElement.dataset.theme;
  if (documentTheme === 'light' || documentTheme === 'dark') return documentTheme;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<ColorTheme>(initialColorTheme);
  const nextTheme = theme === 'dark' ? 'light' : 'dark';

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'dark' ? '#0e1420' : '#f5f5f7');
  }, [theme]);

  const toggleTheme = (): void => {
    setTheme(nextTheme);
    try {
      localStorage.setItem('spectro.color-theme', nextTheme);
    } catch {
      // Theme selection still works for this session when storage is unavailable.
    }
  };

  return (
    <button
      aria-label={`Switch to ${nextTheme} mode`}
      aria-pressed={theme === 'dark'}
      className="theme-toggle"
      title={`Switch to ${nextTheme} mode`}
      type="button"
      onClick={toggleTheme}
    >
      <SpectroIcon name={theme === 'dark' ? 'sun' : 'moon'} size={17} />
    </button>
  );
}

export function CommittedInput({
  ariaLabel,
  id,
  onCommit,
  pattern,
  placeholder,
  title,
  validate,
  value,
}: {
  readonly ariaLabel: string;
  readonly id: string;
  readonly onCommit: (value: string) => void;
  readonly pattern?: string;
  readonly placeholder?: string;
  readonly title?: string;
  readonly validate: (value: string) => boolean;
  readonly value: string;
}) {
  const [draft, setDraft] = useState(value);
  const valid = validate(draft);

  const commit = (): void => {
    if (valid && draft !== value) onCommit(draft);
  };

  return (
    <input
      aria-invalid={!valid}
      aria-label={ariaLabel}
      id={id}
      pattern={pattern}
      placeholder={placeholder}
      spellCheck="false"
      title={title}
      value={draft}
      onBlur={commit}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}

let sessionCredentialRevision = 0;
let lastObservedSessionToken: string | undefined;

function syncSessionCredentialRevision(token: string): number {
  if (lastObservedSessionToken !== undefined && lastObservedSessionToken !== token) {
    sessionCredentialRevision += 1;
  }
  lastObservedSessionToken = token;
  return sessionCredentialRevision;
}

export function readSessionToken(): string {
  if (hostedConsole) return 'hosted-session';
  let token = '';
  try {
    token = sessionStorage.getItem('spectro.local-api-token') ?? '';
  } catch {
    token = '';
  }
  syncSessionCredentialRevision(token);
  return token;
}

export function readSessionCredentialRevision(): number {
  if (hostedConsole) return 0;
  readSessionToken();
  return sessionCredentialRevision;
}

export function writeSessionToken(token: string): void {
  if (hostedConsole) return;
  try {
    if (token.length > 0) sessionStorage.setItem('spectro.local-api-token', token);
    else sessionStorage.removeItem('spectro.local-api-token');
  } catch {
    // The token remains in React memory when session storage is unavailable.
  }
  sessionCredentialRevision += 1;
  lastObservedSessionToken = token;
}

export function relativeTime(timestamp: number, anchor: number): string {
  const elapsed = Math.max(0, anchor - timestamp);
  if (elapsed < 60_000) return 'just now';
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}m ago`;
  if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))}h ago`;
  return `${Math.floor(elapsed / (24 * 60 * 60_000))}d ago`;
}

export function useExplorerConnection(input: {
  readonly source: DataSource;
  readonly onConnect: () => void;
  readonly onDisconnect?: () => void;
}) {
  const [token, setToken] = useState(readSessionToken);
  const [tokenDraft, setTokenDraft] = useState('');
  const [connectionOpen, setConnectionOpen] = useState(
    input.source === 'live' && token.length === 0,
  );
  const [credentialVersion, setCredentialVersion] = useState(() => readSessionCredentialRevision());
  const [queryAnchor, setQueryAnchor] = useState(() => Date.now());

  const refresh = (): void => setQueryAnchor(Date.now());

  const connect = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const nextToken = tokenDraft.trim();
    if (nextToken.length === 0) return;
    setToken(nextToken);
    writeSessionToken(nextToken);
    setCredentialVersion(readSessionCredentialRevision());
    setConnectionOpen(false);
    input.onConnect();
    setQueryAnchor(Date.now());
  };

  const disconnect = (): void => {
    setToken('');
    setTokenDraft('');
    writeSessionToken('');
    setCredentialVersion(readSessionCredentialRevision());
    input.onDisconnect?.();
  };

  return {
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
  };
}

export function TimeRangeSelect({
  value,
  onChange,
}: {
  readonly value: TimeRange;
  readonly onChange: (range: TimeRange) => void;
}) {
  return (
    <label className="control-field select-field">
      <span>Time range</span>
      <SpectroIcon name="calendar" size={16} />
      <select
        aria-label="Time range"
        value={value}
        onChange={(event) => {
          const next = event.currentTarget.value;
          if (isTimeRange(next)) onChange(next);
        }}
      >
        {Object.entries(TIME_RANGES).map(([optionValue, option]) => (
          <option key={optionValue} value={optionValue}>
            {option.label}
          </option>
        ))}
      </select>
      <SpectroIcon name="chevron" size={16} />
    </label>
  );
}

export function ExplorerCommandDeck({
  titleId,
  title,
  subtitle,
  idPrefix,
  project,
  environment,
  range,
  refreshLabel,
  token,
  onProjectCommit,
  onEnvironmentCommit,
  onRangeChange,
  onRefresh,
  onToggleConnection,
}: {
  readonly titleId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly idPrefix?: string;
  readonly project: string;
  readonly environment: string;
  readonly range: TimeRange;
  readonly refreshLabel: string;
  readonly token: string;
  readonly onProjectCommit: (project: string) => void;
  readonly onEnvironmentCommit: (environment: string) => void;
  readonly onRangeChange: (range: TimeRange) => void;
  readonly onRefresh: () => void;
  readonly onToggleConnection: () => void;
}) {
  const projectId = idPrefix ? `${idPrefix}-project-id` : 'project-id';
  const environmentId = idPrefix ? `${idPrefix}-environment-id` : 'environment-id';
  const keyPrefix = idPrefix ? `${idPrefix}-` : '';
  return (
    <section className="command-deck" aria-labelledby={titleId}>
      <div className="workspace-title">
        <h1 id={titleId}>{title}</h1>
        <span>{subtitle}</span>
      </div>
      <label className="control-field project-field" htmlFor={projectId}>
        <span>Project</span>
        <CommittedInput
          ariaLabel="Project ID"
          id={projectId}
          key={`${keyPrefix}project-${project}`}
          value={project}
          validate={isProjectId}
          onCommit={onProjectCommit}
        />
      </label>
      <label className="control-field" htmlFor={environmentId}>
        <span>Environment</span>
        <CommittedInput
          ariaLabel="Environment"
          id={environmentId}
          key={`${keyPrefix}environment-${environment}`}
          value={environment}
          validate={(value) => value.length > 0 && value.length <= 64}
          onCommit={onEnvironmentCommit}
        />
      </label>
      <TimeRangeSelect
        value={range}
        onChange={(nextRange) => {
          onRangeChange(nextRange);
          onRefresh();
        }}
      />
      <div className="command-actions">
        <button className="icon-button" type="button" aria-label={refreshLabel} onClick={onRefresh}>
          <SpectroIcon name="refresh" />
        </button>
        {!hostedConsole ? (
          <button className="connection-button" type="button" onClick={onToggleConnection}>
            {token.length > 0 ? 'Connection' : 'Connect API'}
          </button>
        ) : null}
      </div>
    </section>
  );
}

export function LocalConnectionPanel({
  titleId,
  open,
  token,
  tokenDraft,
  onTokenDraftChange,
  onSubmit,
  onDisconnect,
  description = 'The bearer token stays in this browser tab and is sent only as a header.',
}: {
  readonly titleId: string;
  readonly open: boolean;
  readonly token: string;
  readonly tokenDraft: string;
  readonly onTokenDraftChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onDisconnect?: () => void;
  readonly description?: string;
}) {
  if (hostedConsole || !open) return null;
  return (
    <section className="connection-panel" aria-labelledby={titleId}>
      <div>
        <h2 id={titleId}>Local query connection</h2>
        <p>{description}</p>
      </div>
      <form onSubmit={onSubmit}>
        <label>
          <span>Local bearer token</span>
          <input
            autoComplete="off"
            name="token"
            type="password"
            value={tokenDraft}
            onChange={(event) => onTokenDraftChange(event.currentTarget.value)}
          />
        </label>
        <button className="primary-button" type="submit" disabled={tokenDraft.trim().length === 0}>
          Query local API
        </button>
        {onDisconnect && token.length > 0 ? (
          <button className="text-button" type="button" onClick={onDisconnect}>
            Disconnect
          </button>
        ) : null}
      </form>
    </section>
  );
}

export function IllustrativeBanner({
  source,
  message,
  onConnectClick,
}: {
  readonly source: DataSource;
  readonly message: string;
  readonly onConnectClick: () => void;
}) {
  if (source !== 'illustrative') return null;
  return (
    <section className="illustrative-banner" aria-live="polite">
      <span>Illustrative data</span>
      <p>{message}</p>
      {!hostedConsole ? (
        <button type="button" onClick={onConnectClick}>
          Connect ClickHouse query
        </button>
      ) : null}
    </section>
  );
}
