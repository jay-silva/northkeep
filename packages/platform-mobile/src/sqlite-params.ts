export function isNamedParamsObject(params: unknown[]): params is [Record<string, unknown>] {
  if (params.length !== 1) return false;
  const only = params[0];
  return (
    typeof only === 'object' &&
    only !== null &&
    !Array.isArray(only) &&
    !(only instanceof Uint8Array)
  );
}

export function toExpoBindParams(params: unknown[]): unknown[] {
  if (!isNamedParamsObject(params)) return params;
  const named: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params[0])) {
    named[`@${key}`] = value;
  }
  return [named];
}
