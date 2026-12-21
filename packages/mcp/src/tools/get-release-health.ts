import type { ReleaseHealthDto } from '../api-dto.js';
import { TruncationState } from '../bounds.js';
import { ToolError } from '../errors.js';
import {
  consoleIssuesListLink,
  consoleNetworkLink,
  consolePerformanceLink,
  consoleReleasesLink,
} from '../deep-links.js';
import type { GetReleaseHealthInput } from '../input.js';
import { baseDocument, finalizeToolOutput } from '../output.js';
import type { ToolExecutionContext } from './list-issues.js';

const RELEASE_PAGE_LIMIT = 50;
const MAX_RELEASE_SCAN_PAGES = 10;

type ScanStatus = 'complete' | 'all_requested_found' | 'page_limit_reached';

export async function executeGetReleaseHealth(
  input: GetReleaseHealthInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const requested = input.releases;
  const requestedSet = new Set(requested);
  const startedFromBeginning = input.cursor === undefined;
  const found = new Map<string, ReleaseHealthDto>();
  let cursor: string | undefined = input.cursor;
  let pagesScanned = 0;
  let releasesScanned = 0;
  let scanStatus: ScanStatus = 'complete';
  let nextCursor: string | undefined;

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- each release page cursor depends on the prior page.
    const page = await execution.api.listReleases(
      {
        projectId: input.projectId,
        environment: input.environment,
        from: input.from,
        to: input.to,
        limit: RELEASE_PAGE_LIMIT,
        cursor,
      },
      execution.deadlineAt,
    );
    pagesScanned += 1;
    releasesScanned += page.data.length;
    for (const row of page.data) {
      if (requestedSet.has(row.release)) found.set(row.release, row);
    }
    if (requested.every((release) => found.has(release))) {
      scanStatus = 'all_requested_found';
      nextCursor = undefined;
      break;
    }
    if (page.nextCursor === undefined) {
      scanStatus = 'complete';
      nextCursor = undefined;
      break;
    }
    if (pagesScanned >= MAX_RELEASE_SCAN_PAGES) {
      scanStatus = 'page_limit_reached';
      nextCursor = page.nextCursor;
      break;
    }
    cursor = page.nextCursor;
  }

  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const truncation = new TruncationState();
  const releases = requested.map((requestedRelease): Record<string, unknown> => {
    const health = found.get(requestedRelease);
    if (health === undefined) {
      const status =
        startedFromBeginning && scanStatus === 'complete'
          ? 'not_found_in_window'
          : 'not_found_scan_incomplete';
      return { requestedRelease, status };
    }
    if (health.release !== requestedRelease) {
      throw new ToolError('api_response_invalid', 'The Product API returned an invalid response.');
    }
    return {
      requestedRelease,
      status: 'found',
      health: {
        release: health.release,
        eventCount: health.eventCount,
        errorCount: health.errorCount,
        affectedSessionCount: health.affectedSessionCount,
        poorPerformanceCount: health.poorPerformanceCount,
        networkFailureCount: health.networkFailureCount,
        firstSeen: health.firstSeen,
        lastSeen: health.lastSeen,
        latestEventId: health.latestEventId,
      },
      links: [
        consoleIssuesListLink(base, [['release', requestedRelease]]),
        consolePerformanceLink(base, [['release', requestedRelease]]),
        consoleNetworkLink(base, [['release', requestedRelease]]),
      ],
    };
  });

  const doc = baseDocument('get_release_health', input, [consoleReleasesLink(base)]);
  doc.units = {
    eventCount: 'events',
    errorCount: 'error_events',
    affectedSessionCount: 'sessions',
    poorPerformanceCount: 'poor_performance_events',
    networkFailureCount: 'network_failure_events',
    timestamps: 'ms',
  };
  doc.releases = releases;
  doc.scan = {
    startedFromBeginning,
    status: scanStatus,
    pagesScanned,
    releasesScanned,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
  return finalizeToolOutput('get_release_health', doc, truncation);
}
