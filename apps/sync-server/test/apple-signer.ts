import { execFileSync } from 'node:child_process';
import { createPrivateKey, randomUUID, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A stand-in for Apple: its own root, made fresh each run, with the two marker extensions Apple's library requires. */
export const APP = { appId: 6792012575, bundleId: 'com.silvapeak.northkeep', productId: 'com.silvapeak.northkeep.monthly' };
export const DAY = 24 * 60 * 60 * 1000;

export interface Signer {
  root: Buffer;
  sign(payload: object): string;
}

export function makeSigner(): Signer {
  const dir = mkdtempSync(path.join(tmpdir(), 'nk-apple-'));
  const at = (f: string): string => path.join(dir, f);
  const ssl = (...args: string[]): void => void execFileSync('openssl', args, { stdio: 'pipe' });
  try {
    writeFileSync(
      at('c.cnf'),
      '[root]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n' +
        '[inter]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n1.2.840.113635.100.6.2.1=ASN1:NULL\n' +
        '[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n1.2.840.113635.100.6.11.1=ASN1:NULL\n',
    );
    for (const name of ['root', 'inter', 'leaf']) {
      ssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', at(`${name}.key`));
      ssl('req', '-new', '-key', at(`${name}.key`), '-subj', `/CN=test ${name}`, '-out', at(`${name}.csr`));
      const issuer = name === 'root' ? ['-signkey', at('root.key')] : ['-CA', at(name === 'inter' ? 'root.pem' : 'inter.pem'), '-CAkey', at(name === 'inter' ? 'root.key' : 'inter.key'), '-set_serial', name === 'inter' ? '2' : '3'];
      ssl('x509', '-req', '-in', at(`${name}.csr`), ...issuer, '-days', '3650', '-sha256', '-extfile', at('c.cnf'), '-extensions', name, '-out', at(`${name}.pem`));
    }
    const der = (f: string): Buffer => new X509Certificate(readFileSync(at(f))).raw;
    const x5c = ['leaf.pem', 'inter.pem', 'root.pem'].map((f) => der(f).toString('base64'));
    const key = createPrivateKey(readFileSync(at('leaf.key')));
    const part = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    return {
      root: der('root.pem'),
      sign(payload) {
        const head = `${part({ alg: 'ES256', x5c })}.${part(payload)}`;
        return `${head}.${sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Tx {
  transactionId: string;
  originalTransactionId: string;
  expiresDate: number;
  signedDate: number;
  [field: string]: unknown;
}

/** One charged month. */
export function month(id: string, signedDate: number, over: Partial<Tx> = {}): Tx {
  return {
    bundleId: APP.bundleId,
    productId: APP.productId,
    environment: 'Production',
    type: 'Auto-Renewable Subscription',
    inAppOwnershipType: 'PURCHASED',
    quantity: 1,
    transactionId: id,
    originalTransactionId: id,
    purchaseDate: signedDate,
    expiresDate: signedDate + 30 * DAY,
    signedDate,
    ...over,
  };
}

export function notification(signer: Signer, type: string, tx: Tx, renewal?: Record<string, unknown>): string {
  return signer.sign({
    notificationType: type,
    notificationUUID: randomUUID(),
    version: '2.0',
    signedDate: tx.signedDate,
    data: {
      ...(tx.environment === 'Production' ? { appAppleId: APP.appId } : {}),
      bundleId: APP.bundleId,
      environment: tx.environment,
      signedTransactionInfo: signer.sign(tx),
      ...(renewal
        ? {
            signedRenewalInfo: signer.sign({
              environment: tx.environment,
              originalTransactionId: tx.originalTransactionId,
              productId: APP.productId,
              autoRenewProductId: APP.productId,
              signedDate: tx.signedDate,
              ...renewal,
            }),
          }
        : {}),
    },
  });
}
