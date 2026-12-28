import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createOllamaClient, createOllamaEmbedder } from '../src/ollama.js';

const prevUrl = process.env.NORTHKEEP_OLLAMA_URL;
const servers: http.Server[] = [];

afterEach(async () => {
  if (prevUrl === undefined) delete process.env.NORTHKEEP_OLLAMA_URL;
  else process.env.NORTHKEEP_OLLAMA_URL = prevUrl;
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))),
  );
});

async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('OllamaClient.embed', () => {
  it('reads the /api/embed batch shape ({embeddings:[[...]]})', async () => {
    let seenUrl: string | undefined;
    const port = await serve((req, res) => {
      seenUrl = req.url;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
    });
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${port}`;
    const vec = await createOllamaClient().embed('hello');
    expect(seenUrl).toBe('/api/embed');
    expect(vec).toEqual([0.1, 0.2, 0.3]);
  });

  it('also reads the legacy shape ({embedding:[...]})', async () => {
    const port = await serve((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ embedding: [1, 2, 3, 4] }));
    });
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${port}`;
    const vec = await createOllamaEmbedder().embed('hi');
    expect(vec).toEqual([1, 2, 3, 4]);
  });

  it('throws on an HTTP error so callers can fall back', async () => {
    const port = await serve((_req, res) => {
      res.statusCode = 500;
      res.end('nope');
    });
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${port}`;
    await expect(createOllamaClient().embed('x')).rejects.toThrow(/HTTP 500/);
  });

  it('says in plain words that the model is not downloaded, or that Ollama is not answering', async () => {
    const port = await serve((_req, res) => {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'model "nomic-embed-text" not found, try pulling it first' }));
    });
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${port}`;
    await expect(createOllamaClient().embed('x')).rejects.toThrow('the search model has not been downloaded');
    process.env.NORTHKEEP_OLLAMA_URL = 'http://127.0.0.1:9';
    await expect(createOllamaClient().embed('x')).rejects.toThrow(/^Ollama is not answering on this /);
  });

  it('throws when the vector is missing', async () => {
    const port = await serve((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ embeddings: [] }));
    });
    process.env.NORTHKEEP_OLLAMA_URL = `http://127.0.0.1:${port}`;
    await expect(createOllamaClient().embed('x')).rejects.toThrow(/no embedding/i);
  });
});
