import { useState } from 'react';

import { CommittedInput } from './console-shared.js';
import {
  deviceTypeSchema,
  TAG_KEY_PATTERN,
  type EnrichedFilterSearch,
} from './timeseries-query.js';

export interface EnrichedFilterFieldsProps {
  readonly idPrefix: string;
  readonly filters: EnrichedFilterSearch;
  readonly queryMode: 'always' | 'error_or_interaction' | 'disabled';
  readonly queryEnabled?: boolean;
  readonly includePagePath?: boolean;
  readonly onChange: (patch: Partial<EnrichedFilterSearch>) => void;
}

export function EnrichedFilterFields({
  idPrefix,
  filters,
  queryMode,
  queryEnabled = true,
  includePagePath = true,
  onChange,
}: EnrichedFilterFieldsProps) {
  const [tagKeyDraft, setTagKeyDraft] = useState(filters.tagKey ?? '');
  const [tagValueDraft, setTagValueDraft] = useState(filters.tagValue ?? '');

  const tagKeyValid = tagKeyDraft === '' || TAG_KEY_PATTERN.test(tagKeyDraft);
  const tagPairIncomplete = (tagKeyDraft === '') !== (tagValueDraft === '');

  const commitTagPair = (): void => {
    if (tagKeyDraft === '' && tagValueDraft === '') {
      if (filters.tagKey !== undefined || filters.tagValue !== undefined) {
        onChange({ tagKey: undefined, tagValue: undefined });
      }
      return;
    }
    if (tagKeyDraft !== '' && tagKeyValid && tagValueDraft.length <= 2_048) {
      onChange({ tagKey: tagKeyDraft, tagValue: tagValueDraft });
    }
  };

  return (
    <>
      {queryMode !== 'disabled' ? (
        <label htmlFor={`${idPrefix}-query-filter`} className="enriched-filter-span">
          <span>
            {queryMode === 'always'
              ? 'Error message search'
              : 'Substring search (error / interaction)'}
          </span>
          <CommittedInput
            ariaLabel="Substring search"
            id={`${idPrefix}-query-filter`}
            key={`${idPrefix}-query-${filters.query ?? ''}-${String(queryEnabled)}`}
            placeholder={
              queryEnabled
                ? queryMode === 'always'
                  ? 'Case-insensitive message substring'
                  : 'Message or monitorId substring'
                : 'Select type=error or type=interaction first'
            }
            value={queryEnabled ? (filters.query ?? '') : ''}
            validate={(value) => value.trim().length <= 128}
            onCommit={(next) => {
              if (!queryEnabled) return;
              const trimmed = next.trim();
              onChange({ query: trimmed.length > 0 ? trimmed : undefined });
            }}
          />
          {!queryEnabled ? (
            <small className="filter-hint">
              Disabled unless event type is Error or Interaction (ADR-061).
            </small>
          ) : null}
        </label>
      ) : null}

      <label htmlFor={`${idPrefix}-user-id-filter`}>
        <span>User ID</span>
        <CommittedInput
          ariaLabel="User ID"
          id={`${idPrefix}-user-id-filter`}
          key={`${idPrefix}-user-${filters.userId ?? ''}`}
          placeholder="Exact user ID"
          value={filters.userId ?? ''}
          validate={(value) => value.length <= 256}
          onCommit={(userId) => onChange({ userId: userId || undefined })}
        />
      </label>

      <label htmlFor={`${idPrefix}-anonymous-id-filter`}>
        <span>Anonymous ID</span>
        <CommittedInput
          ariaLabel="Anonymous ID"
          id={`${idPrefix}-anonymous-id-filter`}
          key={`${idPrefix}-anon-${filters.anonymousId ?? ''}`}
          placeholder="Exact anonymous ID"
          value={filters.anonymousId ?? ''}
          validate={(value) => value.length <= 256}
          onCommit={(anonymousId) => onChange({ anonymousId: anonymousId || undefined })}
        />
      </label>

      {includePagePath ? (
        <label htmlFor={`${idPrefix}-page-path-filter`}>
          <span>Page path</span>
          <CommittedInput
            ariaLabel="Page path"
            id={`${idPrefix}-page-path-filter`}
            key={`${idPrefix}-page-path-${filters.pagePath ?? ''}`}
            placeholder="Exact path, e.g. /checkout"
            value={filters.pagePath ?? ''}
            validate={(value) => value.length <= 2_048}
            onCommit={(pagePath) => onChange({ pagePath: pagePath || undefined })}
          />
        </label>
      ) : null}

      <label htmlFor={`${idPrefix}-trace-id-filter`}>
        <span>Trace ID</span>
        <CommittedInput
          ariaLabel="Trace ID"
          id={`${idPrefix}-trace-id-filter`}
          key={`${idPrefix}-trace-${filters.traceId ?? ''}`}
          placeholder="Exact trace ID"
          value={filters.traceId ?? ''}
          validate={(value) => value.length <= 64}
          onCommit={(traceId) => onChange({ traceId: traceId || undefined })}
        />
      </label>

      <label htmlFor={`${idPrefix}-browser-filter`}>
        <span>Browser</span>
        <CommittedInput
          ariaLabel="Browser name"
          id={`${idPrefix}-browser-filter`}
          key={`${idPrefix}-browser-${filters.browserName ?? ''}`}
          placeholder="e.g. Chrome"
          value={filters.browserName ?? ''}
          validate={(value) => value.length <= 128}
          onCommit={(browserName) => onChange({ browserName: browserName || undefined })}
        />
      </label>

      <label htmlFor={`${idPrefix}-os-filter`}>
        <span>OS</span>
        <CommittedInput
          ariaLabel="OS name"
          id={`${idPrefix}-os-filter`}
          key={`${idPrefix}-os-${filters.osName ?? ''}`}
          placeholder="e.g. macOS"
          value={filters.osName ?? ''}
          validate={(value) => value.length <= 128}
          onCommit={(osName) => onChange({ osName: osName || undefined })}
        />
      </label>

      <label htmlFor={`${idPrefix}-device-filter`}>
        <span>Device</span>
        <select
          id={`${idPrefix}-device-filter`}
          aria-label="Device type"
          value={filters.deviceType ?? ''}
          onChange={(event) => {
            const parsed = deviceTypeSchema.safeParse(event.currentTarget.value);
            onChange({ deviceType: parsed.success ? parsed.data : undefined });
          }}
        >
          <option value="">All devices</option>
          {deviceTypeSchema.options.map((device) => (
            <option key={device} value={device}>
              {device}
            </option>
          ))}
        </select>
      </label>

      <div className="enriched-tag-pair">
        <label htmlFor={`${idPrefix}-tag-key-filter`}>
          <span>Tag key</span>
          <input
            id={`${idPrefix}-tag-key-filter`}
            aria-label="Tag key"
            aria-invalid={!tagKeyValid}
            placeholder="e.g. region"
            spellCheck="false"
            value={tagKeyDraft}
            onChange={(event) => setTagKeyDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitTagPair();
            }}
          />
        </label>
        <label htmlFor={`${idPrefix}-tag-value-filter`}>
          <span>Tag value</span>
          <input
            id={`${idPrefix}-tag-value-filter`}
            aria-label="Tag value"
            placeholder="e.g. us-west"
            spellCheck="false"
            value={tagValueDraft}
            onChange={(event) => setTagValueDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitTagPair();
            }}
          />
        </label>
        <button
          className="secondary-button"
          type="button"
          disabled={!tagKeyValid || (tagPairIncomplete && tagKeyDraft === '')}
          onClick={commitTagPair}
        >
          Apply tag
        </button>
      </div>
    </>
  );
}
