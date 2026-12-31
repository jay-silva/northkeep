import { expect, it } from 'vitest';
import { DEFAULT_CONNECTOR_SERVER_URL } from '../src/lib/connect-flow.js';
import { DEFAULT_SYNC_SERVER_URL } from '../src/lib/sync-setup-flow.js';

// Local testing edits these two; a phone that shipped with one could reach nothing.
it('ships with our real servers over https', () => {
  expect(DEFAULT_SYNC_SERVER_URL).toBe('https://northkeep-sync-server.vercel.app');
  expect(DEFAULT_CONNECTOR_SERVER_URL).toBe('https://northkeep-connector-server.vercel.app');
});
