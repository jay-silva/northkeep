/**
 * Server entry point — for Vercel's Node preset AND self-hosting
 * (`node dist/index.js`). A module that creates an HTTP server and calls
 * `listen()` at startup is auto-detected by Vercel and routed to. All request
 * logic lives in `createConnectorServer`; this file wires storage + the port.
 * The importable, side-effect-free API lives in `./lib.js` for tests.
 *
 * Env: PUBLIC_URL (the deployed https origin). Discovery for a request whose
 * host is https://mcp.northkeep.ai or the legacy vercel.app host advertises
 * that host; any other host falls back to PUBLIC_URL. Tokens for either
 * host's /mcp resource keep working. Plus a
 * Postgres URL for the connector's SEPARATE Neon database (ADR 0016).
 *
 * SELF-HOSTERS (ADR 0061): nothing is purged unless you set BOTH
 * NORTHKEEP_CONNECTOR_MAINTENANCE=on and
 * NORTHKEEP_CONNECTOR_PURGE_LEGACY_PLAINTEXT=on; the purge of pre-encryption
 * rows is permanent. Run behind exactly one reverse proxy that appends
 * X-Forwarded-For (trust proxy 1).
 */
import { createConnectorServer } from './create-server.js';
import { neon } from '@neondatabase/serverless';
import { ClosedAccounts } from './closed-accounts.js';
import { NeonConnectorStorage } from './neon-storage.js';
import { resolveDatabaseUrl } from './db-url.js';
import type { ConnectorStorage } from './storage.js';

// Last-resort guard (ADR 0061 F2): an async error that escapes every route
// handler is logged by message only (a driver error's params can include an
// account hash) and never exits the process.
process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('connector unhandled rejection:', reason instanceof Error ? reason.message : 'error');
});

const databaseUrl = resolveDatabaseUrl();
const neonStorage = databaseUrl ? new NeonConnectorStorage(databaseUrl) : null;
const storage: ConnectorStorage = neonStorage ?? missingDbStorage();
const closed =
  databaseUrl && neonStorage ? new ClosedAccounts(neon(databaseUrl), () => neonStorage.ensureSchema()) : undefined;

// The Express app is the default export so Vercel's Node builder can adopt it as
// the serverless entry (it resolves package.json "main" to this source file in a
// pre-build pass). For self-hosting / local dev (no VERCEL env), we bind a port.
const app = createConnectorServer(storage, { closed });
export default app;

if (!process.env.VERCEL) {
  app.listen(Number(process.env.PORT ?? 3000), () => {
    // eslint-disable-next-line no-console
    console.log(
      `NorthKeep connector listening on :${process.env.PORT ?? 3000} ` +
        `(PUBLIC_URL=${process.env.PUBLIC_URL ?? 'http://localhost:' + (process.env.PORT ?? 3000)})`,
    );
  });
}

/**
 * If no Postgres URL is configured, don't crash at startup — serve, and let each
 * DB-touching request fail as a clean 500, keeping a misconfigured deploy
 * diagnosable instead of a boot loop (same posture as the sync server).
 */
function missingDbStorage(): ConnectorStorage {
  const fail = async (): Promise<never> => {
    throw new Error('No database configured (set DATABASE_URL / POSTGRES_URL).');
  };
  return {
    upsertAccount: fail,
    hasAccount: fail,
    setEntitledUntil: fail,
    getEntitledUntil: fail,
    bindEntitlementNonce: fail,
    ensureAccountDekWrap: fail,
    getAccountDekWrap: fail,
    replaceAccountDekWrap: fail,
    putPairingCode: fail,
    consumePairingCode: fail,
    getClient: fail,
    registerClient: fail,
    getClientRecord: fail,
    listClientSecretCandidates: fail,
    casClientRow: fail,
    putCode: fail,
    getCode: fail,
    consumeCode: fail,
    putToken: fail,
    getToken: fail,
    deleteToken: fail,
    consumeToken: fail,
    putEntry: fail,
    listEntries: fail,
    replaceScopes: fail,
    replaceScopesAcceptingReshare: fail,
    deleteScope: fail,
    unshareScope: fail,
    listTombstones: fail,
    getEntry: fail,
    readScopeSeq: fail,
    writeConnectorRows: fail,
    readDocSeq: fail,
    writeConnectorPageRows: fail,
    discardPending: fail,
    getVaultOrder: fail,
    listPendingEntries: fail,
    enqueueForget: fail,
    listPendingForgets: fail,
    ackEntry: fail,
    applyForget: fail,
    enqueueReplace: fail,
    listPendingReplaces: fail,
    dropReplaces: fail,
    keepForgets: fail,
    putCloudAnswer: fail,
    readReports: fail,
    dropReports: fail,
    replaceVaultAnswers: fail,
    dropAnswers: fail,
    putCloudTidy: fail,
    readReportsSettled: fail,
    dropTidies: fail,
    appendAudit: fail,
    purgeLegacyPlaintext: fail,
    gcOAuth: fail,
  };
}
