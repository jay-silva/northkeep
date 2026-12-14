import { PGlite } from '@electric-sql/pglite';
import type { NeonQueryFunction } from '@neondatabase/serverless';

/** PGlite behind Neon's query shape: a query runs when awaited, or as one step of transaction(). */
export function asNeon(pg: PGlite): NeonQueryFunction<false, false> {
  const query = (text: string, values: unknown[]) => ({
    text,
    values,
    then: (ok: (rows: unknown[]) => unknown, no: (err: unknown) => unknown) =>
      pg.query(text, values).then((r) => r.rows).then(ok, no),
    catch: (no: (err: unknown) => unknown) => pg.query(text, values).then((r) => r.rows).catch(no),
  });
  const sql = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
    typeof strings === 'string'
      ? query(strings, (values[0] as unknown[] | undefined) ?? [])
      : query(strings.reduce((t, s, i) => `${t}$${i}${s}`), values);
  sql.transaction = (steps: Array<{ text: string; values: unknown[] }>) =>
    pg.transaction(async (tx) => {
      const out: unknown[][] = [];
      for (const s of steps) out.push((await tx.query(s.text, s.values)).rows);
      return out;
    });
  return sql as unknown as NeonQueryFunction<false, false>;
}

/** For tests in packages that do not depend on PGlite themselves. */
export const newDb = (): PGlite => new PGlite();
export type { PGlite };
