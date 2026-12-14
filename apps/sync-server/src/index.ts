/**
 * Server entry point — for Vercel's Node preset AND self-hosting
 * (`node dist/index.js`). Per Vercel's Node runtime docs, a module that
 * creates an HTTP server and calls `listen()` at startup is auto-detected and
 * routed to. All request logic lives in `handleSync` (via `createSyncServer`);
 * this file just wires storage + the port. The importable library API lives in
 * `./lib.js` (no side effects) for tests and self-host tooling.
 */
import { createSyncServer } from './server.js';
import { neon } from '@neondatabase/serverless';
import { ClosedAccounts } from './closed-accounts.js';
import { NeonStorage } from './neon-storage.js';
import { resolveDatabaseUrl } from './db-url.js';
import { appleBillingFromEnv } from './apple-billing.js';
import { billingFromEnv } from './billing.js';
import type { Storage } from './storage.js';

const databaseUrl = resolveDatabaseUrl();
const neonStorage = databaseUrl ? new NeonStorage(databaseUrl) : null;
const storage: Storage = neonStorage ?? missingDbStorage();
const closed =
  databaseUrl && neonStorage ? new ClosedAccounts(neon(databaseUrl), () => neonStorage.ensureSchema()) : null;
// Billing is on only when Stripe env is set; otherwise self-host / open.
const billing = billingFromEnv();
// The iPhone app's subscription sits beside Stripe's; it is never the only seller.
const apple = appleBillingFromEnv(databaseUrl);
if (apple && !billing) throw new Error('App Store billing needs Stripe billing configured too.');
if (apple && billing) billing.apple = apple;

createSyncServer(storage, billing, closed).listen(Number(process.env.PORT ?? 3000));

/**
 * If no Postgres URL is configured, don't crash at startup — serve, and let
 * each request fail as a clean 500 (the server handler catches it). This keeps
 * a misconfigured deploy diagnosable instead of a boot loop.
 */
function missingDbStorage(): Storage {
  const fail = async (): Promise<never> => {
    throw new Error('No database configured (set DATABASE_URL / POSTGRES_URL).');
  };
  return {
    get: fail,
    put: fail,
    getMeta: fail,
    createUpload: fail,
    putPart: fail,
    readOpenParts: fail,
    commitUpload: fail,
    getPart: fail,
    pruneUploads: fail,
    getSubscription: fail,
    upsertSubscription: fail,
    updateSubscriptionByStripeId: fail,
    tokenHashOfSubscription: fail,
    adoptSubscription: fail,
    isMigratedToV2: fail,
    getV2StorageName: fail,
    migrateFromV1: fail,
    getV2Status: fail,
    createV2SnapshotUpload: fail,
    putV2SnapshotPart: fail,
    commitV2Snapshot: fail,
    getV2Snapshot: fail,
    getV2SnapshotPart: fail,
    pushV2Ops: fail,
    pullV2Ops: fail,
    createSharedBrain: fail,
    createBrainPairing: fail,
    respondBrainPairing: fail,
    getBrainPairing: fail,
    addSharedBrainMember: fail,
    listBrainControlOps: fail,
    rotateOrRevokeSharedBrain: fail,
    getSharedBrainOwnerTokenHash: fail,
    getV2SnapshotOwnerTokenHash: fail,
  };
}
