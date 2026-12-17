
export const CANONICAL_CONNECTOR_ORIGIN = 'https://mcp.northkeep.ai';
export const LEGACY_CONNECTOR_ORIGIN = 'https://northkeep-connector-server.vercel.app';

export function originOf(raw: string): string {
  return new URL(raw).origin;
}

export function acceptedConnectorOrigins(publicUrl: string, aliasList?: string): string[] {
  const out = new Set<string>();
  out.add(originOf(publicUrl));
  out.add(CANONICAL_CONNECTOR_ORIGIN);
  out.add(LEGACY_CONNECTOR_ORIGIN);
  if (aliasList) {
    for (const part of aliasList.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.add(originOf(trimmed));
    }
  }
  return [...out];
}

export function resourceForOrigin(origin: string): string {
  return `${originOf(origin)}/mcp`;
}

function hostWithoutDefaultPort(protocol: string, host: string): string {
  if (protocol === 'https' && host.endsWith(':443')) return host.slice(0, -4);
  if (protocol === 'http' && host.endsWith(':80')) return host.slice(0, -3);
  return host;
}

export function selectRequestOrigin(
  input: { host: string | undefined; protocol: string },
  accepted: readonly string[],
  fallback: string,
): string {
  const raw = input.host?.trim() ?? '';
  if (!raw || /[\s,/@\\]/.test(raw)) return fallback;
  const protocol = input.protocol === 'https' || input.protocol === 'http' ? input.protocol : '';
  if (!protocol) return fallback;
  const origin = `${protocol}://${hostWithoutDefaultPort(protocol, raw)}`;
  return accepted.includes(origin) ? origin : fallback;
}
