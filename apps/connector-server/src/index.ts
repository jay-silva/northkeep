import { createConnectorServer } from './create-server.js';
import { neon } from '@neondatabase/serverless';
import { Accounts } from './accounts.js';
import { ClosedAccounts } from './closed-accounts.js';
import { NeonConnectorStorage } from './neon-storage.js';
import { resolveDatabaseUrl } from './db-url.js';
import type { ConnectorStorage } from './storage.js';

process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('connector unhandled rejection:', reason instanceof Error ? reason.message : 'error');
});

const databaseUrl = resolveDatabaseUrl();
const neonStorage = databaseUrl ? new NeonConnectorStorage(databaseUrl) : null;
const storage: ConnectorStorage = neonStorage ?? missingDbStorage();
const closed =
  databaseUrl && neonStorage ? new ClosedAccounts(neon(databaseUrl), () => neonStorage.ensureSchema()) : undefined;
/** ADR 0116. Turning this off again is safe: swaps already made still hold. */
const SWAPS_ON = true;
const accounts =
  databaseUrl && neonStorage ? new Accounts(neon(databaseUrl), () => neonStorage.ensureSchema(), SWAPS_ON) : undefined;

// The Express app is the default export so Vercel's Node builder can adopt it as
// the serverless entry (it resolves package.json "main" to this source file in a
// pre-build pass). For self-hosting / local dev (no VERCEL env), we bind a port.
const app = createConnectorServer(storage, { closed, accounts });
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
