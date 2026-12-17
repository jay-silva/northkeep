import { createHash, randomBytes } from 'node:crypto';
import type { Storage } from './storage.js';
import { DEFAULT_CAP_BYTES, maxParts, PART_BYTES, SINGLE_REQUEST_MAX, UPLOAD_ID_PATTERN } from './parts.js';
import { handleV2Route } from './v2-handler.js';

export const MAX_BLOB_BYTES = SINGLE_REQUEST_MAX;
const NKV_MAGIC = Buffer.from('NKV1', 'ascii');
const NKV_HEADER_LENGTH = 52;

export interface SyncRequest {
  method: string;

  path: string;

  query?: string;

  token: string | null;

  baseVersion: number | null;

  body: Buffer | null;
}

export interface SyncResponse {
  status: number;

  body?: Record<string, unknown> | Buffer;
  headers?: Record<string, string>;
}

export interface SyncOptions {

  allowedTokenHashes?: ReadonlySet<string> | null;

  subscriptionActive?: (tokenHash: string) => Promise<boolean>;

  isClosed?: (tokenHash: string) => Promise<boolean>;

  capBytes?: number;
}

type Route =
  | { kind: 'status' }
  | { kind: 'blob-get' }
  | { kind: 'blob-put' }
  | { kind: 'upload-create' }
  | { kind: 'part-put'; uploadId: string; n: number }
  | { kind: 'part-get'; uploadId: string; n: number }
  | { kind: 'commit'; uploadId: string };

function routeOf(method: string, path: string, partLimit: number): Route | null {
  if (path === '/api/status') return method === 'GET' ? { kind: 'status' } : null;
  if (path === '/api/blob') return method === 'GET' ? { kind: 'blob-get' } : method === 'PUT' ? { kind: 'blob-put' } : null;
  if (path === '/api/blob/uploads') return method === 'POST' ? { kind: 'upload-create' } : null;
  const m = /^\/api\/blob\/uploads\/([0-9a-f]{32})\/(?:(\d{1,3})|parts\/(\d{1,3})|(commit))$/.exec(path);
  if (!m || !UPLOAD_ID_PATTERN.test(m[1]!)) return null;
  const uploadId = m[1]!;
  if (m[4] === 'commit') return method === 'POST' ? { kind: 'commit', uploadId } : null;
  const n = Number(m[2] ?? m[3]);
  if (!Number.isInteger(n) || n < 0 || n >= partLimit) return null;
  if (m[2] !== undefined) return method === 'PUT' ? { kind: 'part-put', uploadId, n } : null;
  return method === 'GET' ? { kind: 'part-get', uploadId, n } : null;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function json(status: number, body: Record<string, unknown>): SyncResponse {
  return { status, body };
}

export async function handleSync(
  req: SyncRequest,
  storage: Storage,
  options: SyncOptions = {},
): Promise<SyncResponse> {

  const capBytes = options.capBytes ?? DEFAULT_CAP_BYTES;
  const partLimit = maxParts(capBytes);
  const qIdx = req.path.indexOf('?');
  const pathname = qIdx >= 0 ? req.path.slice(0, qIdx) : req.path;
  const searchParams = new URLSearchParams(req.query ?? (qIdx >= 0 ? req.path.slice(qIdx + 1) : ''));

  if (pathname.startsWith('/api/v2/')) {
    if (!req.token || req.token.length < 16) {
      return json(401, { error: 'Missing or malformed bearer token.' });
    }
    const tokenHash = createHash('sha256').update(req.token, 'utf8').digest('hex');
    const v2Res = await handleV2Route(req, pathname, searchParams, tokenHash, storage, options);
    if (v2Res !== null) return v2Res;
    return json(404, { error: 'Not found.' });
  }

  const route = routeOf(req.method, pathname, partLimit);
  if (!route) return json(404, { error: 'Not found.' });

  if (!req.token || req.token.length < 16) {
    return json(401, { error: 'Missing or malformed bearer token.' });
  }

  const tokenHash = createHash('sha256').update(req.token, 'utf8').digest('hex');

  const inAllowlist = options.allowedTokenHashes?.has(tokenHash) ?? false;
  if (!inAllowlist) {
    if (options.subscriptionActive) {
      if (!(await options.subscriptionActive(tokenHash))) {
        return json(402, {
          error: 'A $10/month subscription is required to sync on this server.',
          subscribe: true,
        });
      }
    } else if (options.allowedTokenHashes) {
      return json(403, { error: 'This sync server is private.' });
    }
  }

  const upgraded = json(426, {
    error: 'This account upgraded to encrypted delta sync. Update NorthKeep on this device to continue syncing.',
    upgrade_required: true,
  });
  if (await storage.isMigratedToV2(tokenHash)) return upgraded;

  if (route.kind === 'status') {
    const meta = await storage.getMeta(tokenHash);
    if (!meta) return json(404, { error: 'No synced vault yet.', cap_bytes: capBytes, part_bytes: PART_BYTES });
    return json(200, {
      version: meta.version,
      sha256: meta.sha256,
      size: meta.size,
      updatedAt: meta.updatedAt,
      cap_bytes: capBytes,
      part_bytes: PART_BYTES,
      upload_id: meta.uploadId,
      parts: meta.parts,
    });
  }

  if (route.kind === 'blob-get') {
    const row = await storage.get(tokenHash);
    if (!row) return json(404, { error: 'No synced vault yet.' });
    if (row.uploadId !== null) {
      return json(409, { error: 'This vault is over 4 MB and syncs in parts. Update NorthKeep to sync it.', parts: row.parts });
    }
    return {
      status: 200,
      body: row.blob,
      headers: {
        'content-type': 'application/octet-stream',
        'x-version': String(row.version),
        'x-sha256': row.sha256,
        'cache-control': 'no-store',
      },
    };
  }

  if (route.kind === 'blob-put') {
    const blob = req.body ?? Buffer.alloc(0);
    if (blob.length > MAX_BLOB_BYTES) {
      return json(413, { error: `Vault exceeds the ${MAX_BLOB_BYTES / 1024 / 1024} MB single-request limit; sync it in parts.` });
    }

    if (blob.length < NKV_HEADER_LENGTH || !hasVaultMagic(blob)) {
      return json(400, { error: 'Body is not a NorthKeep vault blob.' });
    }
    const base = req.baseVersion;
    if (base === null || !Number.isInteger(base) || base < 0) {
      return json(400, { error: 'Missing or invalid X-Base-Version.' });
    }
    const result = await storage.put(tokenHash, blob, sha256Hex(blob), base);
    if (!result.ok) return json(409, { version: result.version });
    await storage.pruneUploads(tokenHash);
    if (await storage.isMigratedToV2(tokenHash)) return upgraded;
    return json(200, { version: result.version, cap_bytes: capBytes });
  }

  if (route.kind === 'upload-create') {
    const uploadId = randomBytes(16).toString('hex');
    await storage.pruneUploads(tokenHash);
    await storage.createUpload(tokenHash, uploadId);
    return json(200, { upload_id: uploadId, part_bytes: PART_BYTES, max_parts: partLimit, cap_bytes: capBytes });
  }

  if (route.kind === 'part-put') {
    const bytes = req.body ?? Buffer.alloc(0);
    if (bytes.length === 0 || bytes.length > PART_BYTES) {
      return json(400, { error: `A part must be 1 to ${PART_BYTES} bytes.` });
    }
    const written = await storage.putPart(tokenHash, route.uploadId, route.n, bytes);
    if (written !== 'ok') return json(409, { error: 'This upload was replaced or has expired.', replaced: true });
    return json(200, { ok: true });
  }

  if (route.kind === 'commit') {
    const commit = parseCommit(req.body);
    if (!commit) return json(400, { error: 'Commit needs base, parts, size and sha256.' });
    if (commit.size > capBytes) {
      return json(413, { error: `Vault exceeds the ${capBytes / 1024 / 1024} MB sync limit.`, cap_bytes: capBytes });
    }
    if (commit.parts < 1 || commit.parts > partLimit) return json(400, { error: 'Invalid part count.' });
    const parts = await storage.readOpenParts(tokenHash, route.uploadId);
    if (!parts) return json(409, { error: 'This upload was replaced or has expired.', replaced: true });
    const problem = checkParts(parts, commit);
    if (problem) return json(400, { error: problem });
    const result = await storage.commitUpload(
      tokenHash,
      route.uploadId,
      commit.base,
      commit.sha256,
      commit.size,
      commit.parts,
    );
    if (!result.ok) {
      return result.reason === 'replaced'
        ? json(409, { error: 'This upload was replaced or has expired.', replaced: true })
        : json(409, { version: result.version });
    }
    await storage.pruneUploads(tokenHash);
    if (await storage.isMigratedToV2(tokenHash)) return upgraded;
    return json(200, { version: result.version, cap_bytes: capBytes });
  }

  if (route.kind === 'part-get') {
    const bytes = await storage.getPart(tokenHash, route.uploadId, route.n);
    if (!bytes) return json(410, { error: 'That version is no longer kept; start the download again.' });
    return {
      status: 200,
      body: bytes,
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
    };
  }

  return json(404, { error: 'Not found.' });
}

interface Commit {
  base: number;
  parts: number;
  size: number;
  sha256: string;
}

function parseCommit(body: Buffer | null): Commit | null {
  if (!body || body.length > 1024) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const { base, parts, size, sha256 } = raw as Record<string, unknown>;
  if (!Number.isInteger(base) || (base as number) < 0) return null;
  if (!Number.isInteger(parts) || !Number.isInteger(size) || (size as number) < NKV_HEADER_LENGTH) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return { base: base as number, parts: parts as number, size: size as number, sha256 };
}

function checkParts(parts: Array<[number, Buffer]>, commit: Commit): string | null {
  if (parts.length !== commit.parts) return 'Some parts are missing.';
  let total = 0;
  const hash = createHash('sha256');
  for (let i = 0; i < parts.length; i++) {
    const [n, bytes] = parts[i]!;
    if (n !== i) return 'Some parts are missing.';
    if (i < parts.length - 1 && bytes.length !== PART_BYTES) return 'Only the last part may be short.';
    total += bytes.length;
    hash.update(bytes);
  }
  if (total !== commit.size) return 'Parts do not add up to the stated size.';
  const first = parts[0]?.[1];
  if (!first || first.length < NKV_HEADER_LENGTH || !hasVaultMagic(first)) return 'Body is not a NorthKeep vault blob.';
  if (hash.digest('hex') !== commit.sha256) return 'Parts do not match the stated sha256.';
  return null;
}

function hasVaultMagic(blob: Buffer): boolean {
  return blob.subarray(0, 4).equals(NKV_MAGIC);
}

export function parseAllowlist(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined || raw.trim() === '') return null;
  const hashes = raw
    .split(/[,\s]+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[0-9a-f]{64}$/.test(h));
  return new Set(hashes);
}
