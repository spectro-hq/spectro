const MONITOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/u;

export function monitorProps(monitorId?: string): { 'data-spectro-monitor-id'?: string } {
  return typeof monitorId === 'string' && MONITOR_ID_PATTERN.test(monitorId)
    ? { 'data-spectro-monitor-id': monitorId }
    : {};
}
