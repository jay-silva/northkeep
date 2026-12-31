#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultVaultPath, northkeepHome, onVaultSave, setPlatform } from '@northkeep/core';
import { nodePlatform } from '@northkeep/platform-node';
import { handleApi } from './api.js';
import { keepWatch } from './keep-watch.js';
import { readLook, withLook } from './look.js';
import { UiSession } from './session.js';

const MAX_BODY = 512 * 1024 * 1024;

export interface UiServerOptions {
  vaultPath?: string;
  port?: number;
  announce?: boolean;
}

export interface RunningUiServer {
  url: string;
  close(): Promise<void>;
}

export async function startUiServer(options: UiServerOptions = {}): Promise<RunningUiServer> {
  setPlatform(nodePlatform());
  const vaultPath = options.vaultPath ?? defaultVaultPath();
  const session = new UiSession(vaultPath);
  const sseClients = new Set<http.ServerResponse>();
  const broadcastEvent = (kind: 'vault' | 'call_log' | 'sync', detail?: string): void => {
    if (sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify({ kind, ts: new Date().toISOString(), ...(detail ? { detail } : {}) })}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const vaultFileId = (): string | null => {
    try {
      const st = fs.statSync(vaultPath, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return null;
    }
  };
  let knownVaultFile = vaultFileId();

  const unsubscribeSaveHook = onVaultSave((savedPath) => {
    if (path.resolve(savedPath) === path.resolve(vaultPath)) knownVaultFile = vaultFileId();
    session.autoSync.notifyWrite(savedPath);
    session.connectorAutoPush.notifyWrite(savedPath);
    broadcastEvent('vault', 'local-save');
  });

  const watchers: fs.FSWatcher[] = [];
  let vaultWatchTimer: ReturnType<typeof setTimeout> | null = null;
  let logWatchTimer: ReturnType<typeof setTimeout> | null = null;
  const vaultBase = path.basename(vaultPath);
  const vaultDir = path.dirname(vaultPath);
  const homeDir = northkeepHome();

  const watchDir = (dir: string, targetFile: string, onTrigger: () => void): void => {
    try {
      if (!fs.existsSync(dir)) return;
      const w = fs.watch(dir, (_eventType, filename) => {
        if (!filename || String(filename) === targetFile) {
          onTrigger();
        }
      });
      w.on('error', () => {});
      watchers.push(w);
    } catch {
      // Unwatchable directories never fail server startup.
    }
  };

  watchDir(vaultDir, vaultBase, () => {
    if (vaultWatchTimer) clearTimeout(vaultWatchTimer);
    vaultWatchTimer = setTimeout(() => {
      // The watcher also fires for this app's own saves, which the save hook already announced.
      const current = vaultFileId();
      if (current === knownVaultFile) return;
      knownVaultFile = current;
      broadcastEvent('vault', 'external');
    }, 300).unref();
  });
  watchDir(homeDir, 'call-log.jsonl', () => {
    if (logWatchTimer) clearTimeout(logWatchTimer);
    logWatchTimer = setTimeout(() => broadcastEvent('call_log', 'mcp'), 300).unref();
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000).unref();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = fs.existsSync(path.join(here, 'static', 'index.html'))
    ? path.join(here, 'static')
    : path.resolve(here, '..', 'static');
  const indexHtml = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'internal error' }));
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'",
    );
    res.setHeader('Cache-Control', 'no-store');

    const url = new URL(req.url ?? '/', `http://${host}`);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(withLook(indexHtml, readLook()));
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      if (!session.checkToken(req.headers['x-northkeep-token'] as string | undefined)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Missing or invalid session token.' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }
      const body = await readBody(req);
      const result = await handleApi(
        session,
        req.method ?? 'GET',
        url.pathname,
        url.searchParams,
        body,
      );
      res.statusCode = result.status;
      if (result.contentType) {
        res.setHeader('Content-Type', result.contentType);
        res.end(String(result.body));
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result.body));
      }
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/?token=${session.token}`;
  if (options.announce) {
    console.log(`NORTHKEEP_UI_URL=${url}`);
  }
  if (session.isUnlocked()) {
    session.autoSync.wake().catch(() => {});
  }
  await keepWatch.start();
  return {
    url,
    close: async () => {
      keepWatch.stop();
      await Promise.race([
        session.autoSync.flush().catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 10_000).unref()),
      ]);
      session.autoSync.stop();
      session.connectorAutoPush.stop();
      unsubscribeSaveHook();
      clearInterval(heartbeatTimer);
      if (vaultWatchTimer) clearTimeout(vaultWatchTimer);
      if (logWatchTimer) clearTimeout(logWatchTimer);
      for (const w of watchers.splice(0)) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          /* ignore */
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => {
        session.lock();
        server.close(() => resolve());
      });
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const portArg = process.argv.indexOf('--port');
  startUiServer({
    announce: true,
    port: portArg !== -1 ? Number(process.argv[portArg + 1]) || 0 : 0,
  })
    .then((running) => {
      let closing = false;
      const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void running.close().then(() => process.exit(0));
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
