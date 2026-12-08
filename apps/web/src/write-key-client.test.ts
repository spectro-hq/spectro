import { describe, expect, it } from 'vitest';

import { fetchProjectWriteKeys } from './write-key-client.js';

describe('write-key client', () => {
  it('returns a rejected Promise instead of throwing synchronously on malformed URI input', async () => {
    const result = fetchProjectWriteKeys({
      projectId: 'prj_checkout',
      environment: '\uD800',
    });

    await expect(result).rejects.toBeInstanceOf(URIError);
  });
});
