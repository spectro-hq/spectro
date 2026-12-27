import { parseExplorerSearch, type ExplorerSearch } from './event-query.js';

export interface SettingsSearch extends ExplorerSearch {
  readonly section: 'project' | 'usage' | 'alerts' | 'members' | 'tokens';
}
export function parseSettingsSearch(input: Record<string, unknown>): SettingsSearch {
  return {
    ...parseExplorerSearch(input),
    section:
      input.section === 'usage' ||
      input.section === 'alerts' ||
      input.section === 'members' ||
      input.section === 'tokens'
        ? input.section
        : 'project',
  };
}
