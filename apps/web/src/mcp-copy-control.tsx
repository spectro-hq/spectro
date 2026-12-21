import { useState, type ReactNode } from 'react';

import { writeClipboard } from './clipboard.js';
import { buildInvestigationPrompt } from './mcp-copy.js';

export function IssueInvestigationPromptButton({
  projectId,
  environment,
  fingerprint,
  from,
  to,
}: {
  readonly projectId: string;
  readonly environment: string;
  readonly fingerprint: string;
  readonly from: number;
  readonly to: number;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const prompt = buildInvestigationPrompt({
    projectId,
    environment,
    fingerprint,
    from,
    to,
  });
  if (prompt === undefined) return null;

  async function copy(): Promise<void> {
    if (prompt === undefined) return;
    const ok = await writeClipboard(prompt);
    if (ok) {
      setCopied(true);
      setCopyError(false);
      window.setTimeout(() => setCopied(false), 1_800);
    } else {
      setCopyError(true);
    }
  }

  return (
    <section className="issue-mcp-prompt" aria-label="Agent investigation prompt">
      <button className="secondary-button" type="button" onClick={() => void copy()}>
        {copied ? 'Copied' : 'Copy Agent investigation prompt'}
      </button>
      {copyError ? (
        <p role="alert">Clipboard access was denied. Select and copy the prompt manually.</p>
      ) : null}
    </section>
  );
}
