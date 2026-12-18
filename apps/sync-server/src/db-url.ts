/**
 * Resolve the Postgres connection string from the environment. Different
 * Vercel storage integrations (and custom prefixes) inject it under different
 * names — DATABASE_URL, POSTGRES_URL, or a prefixed `<PREFIX>_URL`. Rather than
 * depend on one exact name, prefer the well-known ones and otherwise accept any
 * env var whose value is a Postgres URL. The value never leaves the deploy
 * environment; this only reads process.env.
 */
export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'DATABASE_POSTGRES_URL']) {
    const value = env[name];
    if (value && isPostgresUrl(value)) return value;
  }
  const candidates = Object.entries(env)
    .filter(([key, value]) => /URL/.test(key) && typeof value === 'string' && isPostgresUrl(value))
    .map(([, value]) => value as string);
  const pooled = candidates.find((u) => u.includes('-pooler.') || u.includes('pgbouncer=true'));
  return pooled ?? candidates[0] ?? null;
}

function isPostgresUrl(value: string): boolean {
  return value.startsWith('postgres://') || value.startsWith('postgresql://');
}
