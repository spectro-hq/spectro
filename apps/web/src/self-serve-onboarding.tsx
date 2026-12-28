import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { writeClipboard } from './clipboard.js';
import {
  bootstrapOnboarding,
  fetchOnboardingConfig,
  fetchOnboardingStatus,
  type OnboardingInput,
  type OnboardingResult,
} from './onboarding-client.js';
import { SpectroMark } from './spectro-icons.js';

function CopyBlock({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}): ReactNode {
  const [notice, setNotice] = useState('');
  async function copy(): Promise<void> {
    setNotice((await writeClipboard(value)) ? 'Copied' : 'Select the text and copy it manually.');
  }
  return (
    <section className="onboarding-copy">
      <header>
        <h2>{label}</h2>
        <button
          type="button"
          className="secondary-button"
          aria-label={`Copy ${label}`}
          onClick={() => void copy()}
        >
          Copy
        </button>
      </header>
      <pre>
        <code>{value}</code>
      </pre>
      <output>{notice}</output>
    </section>
  );
}

function Connection({ result }: { readonly result: OnboardingResult }): ReactNode {
  const { project, organization } = result;
  const environment = result.replayed
    ? result.writeKey.environment
    : result.writeKey.metadata.environment;
  const scope = new URLSearchParams({
    organization: organization.id,
    project: project.id,
    environment,
    source: 'live',
    range: '24h',
  });
  const status = useQuery({
    queryKey: ['onboarding-status', project.id, environment],
    queryFn: ({ signal }) => fetchOnboardingStatus(project.id, environment, signal),
    retry: false,
    refetchInterval: (query) => (query.state.data?.firstEventReceived ? false : 5_000),
  });
  return (
    <>
      <p className="workspace-eyebrow">
        {organization.name} · {environment}
      </p>
      <h1>Connect {project.name}</h1>
      {result.replayed ? (
        <p>
          Your workspace and key already exist. The original key can’t be shown again. Create a
          replacement in Settings and revoke the old key if needed.
        </p>
      ) : (
        <>
          <p>Save this browser write key now. You’ll only see it once.</p>
          <CopyBlock label="Browser write key" value={result.writeKey.key} />
          <p>
            Ingestion endpoint <code>{result.ingestionEndpoint}</code>
          </p>
          <p>
            Install <code>@spectro/browser</code> and run this once in your browser entry point.
          </p>
          <CopyBlock
            label="Browser setup"
            value={`import { init, track } from '@spectro/browser';

init({
  projectId: ${JSON.stringify(project.id)},
  environment: ${JSON.stringify(environment)},
  endpoint: ${JSON.stringify(result.ingestionEndpoint)},
  apiKey: ${JSON.stringify(result.writeKey.key)},
});
track('onboarding_check');`}
          />
          <CopyBlock
            label="Coding agent brief"
            value={`Install @spectro/browser and initialize it once in the browser entry point with projectId ${JSON.stringify(project.id)}, environment ${JSON.stringify(environment)} and endpoint ${JSON.stringify(result.ingestionEndpoint)}. Read apiKey from local browser build configuration. Ask me to set it locally. Never print or commit the key. Send track('onboarding_check') once with no user data and verify POST /v1/envelope and Event Explorer. Remove the test call afterwards.`}
          />
        </>
      )}
      <a href={`/app/settings?${scope}&section=project`}>Settings → Write Keys</a>
      <div className="onboarding-status" aria-live="polite">
        {status.isError ? (
          'Can’t check event status. Retrying…'
        ) : status.data?.firstEventReceived ? (
          <>
            <strong>First event received</strong> <code>{status.data.latestEventName}</code>
            <nav aria-label="Project">
              <a href={`/app/?${scope}`}>Event Explorer</a>
              <a href={`/app/settings?${scope}&section=usage`}>Usage</a>
            </nav>
          </>
        ) : (
          'Waiting for first event…'
        )}
      </div>
    </>
  );
}

export function SelfServeOnboarding(): ReactNode {
  const config = useQuery({
    queryKey: ['onboarding-config'],
    queryFn: fetchOnboardingConfig,
    retry: false,
  });
  const [result, setResult] = useState<OnboardingResult>();
  const setup = useMutation({
    // Keep one-time credentials out of the shared mutation cache.
    mutationFn: async (input: OnboardingInput) => {
      setResult(await bootstrapOnboarding(input));
    },
    retry: false,
    gcTime: 0,
  });
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (setup.isPending) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string): string => String(data.get(name) ?? '').trim();
    setup.mutate({
      organizationName: field('organizationName'),
      projectName: field('projectName'),
      environment: field('environment'),
      allowedOrigins: field('allowedOrigins').split(/\s+/u).filter(Boolean),
    });
  }
  return (
    <main className="workspace-gate">
      <section className="workspace-setup-panel onboarding-panel">
        <a className="wordmark" href="/app/" aria-label="Spectro">
          <SpectroMark />
          <span>spectro</span>
        </a>
        {result ? (
          <Connection result={result} />
        ) : config.isPending ? (
          <output>Checking availability…</output>
        ) : config.data?.mode === 'waitlist' ? (
          <>
            <h1>Workspace requests</h1>
            <a href={config.data.waitlistUrl}>Join the waitlist</a>
          </>
        ) : config.data?.mode !== 'oidc' ? (
          <>
            <h1>Workspace setup is unavailable</h1>
            <a href="/app/">Open the console</a>
          </>
        ) : (
          <>
            <h1>Set up your workspace</h1>
            <p>Create a project and a browser write key for one environment.</p>
            <form className="workspace-setup-form" onSubmit={submit}>
              <label>
                Organization name
                <input
                  name="organizationName"
                  autoComplete="organization"
                  maxLength={120}
                  required
                />
              </label>
              <label>
                Project name
                <input name="projectName" maxLength={120} required />
              </label>
              <label>
                Environment
                <input name="environment" maxLength={64} defaultValue="production" required />
              </label>
              <label>
                Allowed origins (optional)
                <input
                  name="allowedOrigins"
                  placeholder="https://example.com"
                  aria-describedby="origin-help"
                />
              </label>
              <p id="origin-help">
                Enter up to 20 space-separated HTTPS origins. Localhost also supports HTTP. Leave
                blank to allow all origins.
              </p>
              {setup.isError && (
                <p role="alert">
                  {setup.error.message}{' '}
                  <a href="/v1/auth/login?returnTo=%2Fapp%2Fonboarding&prompt=login">
                    Sign in again
                  </a>
                </p>
              )}
              <button type="submit" className="primary-button" disabled={setup.isPending}>
                {setup.isPending ? 'Creating workspace…' : 'Create workspace'}
              </button>
            </form>
            <a href="/app/">Open an existing workspace</a>
          </>
        )}
      </section>
    </main>
  );
}
