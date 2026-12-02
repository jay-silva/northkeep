import net from 'node:net';

/**
 * The provider abstraction (ADR 0008). One interface, two implementations:
 * the universal OpenAI-compatible provider (reaches every local runtime and
 * every hosted open-model API) and the optional native Anthropic provider.
 * Swapping models = editing endpoint config; nothing else changes.
 */

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCallRequest[];
  toolCallId?: string;
}

export interface ChatOptions {
  model: string;
  /** Streamed tokens, in wire space (pseudonyms/masks intact). */
  onToken?: (token: string) => void;
  /**
   * REAL token usage reported by the endpoint, if it exposes any. Providers
   * call this at most once when the response carries usage. Purely a count of
   * tokens — no content leaves the machine.
   */
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
  signal?: AbortSignal;
  maxTokens?: number;
  tools?: ToolSpec[];
  /**
   * JSON schema the reply must match. The Anthropic provider enforces it with
   * structured outputs; other providers ignore it, so the prompt must still ask
   * for JSON and the caller must still validate the reply.
   */
  outputSchema?: Record<string, unknown>;
}

export type StopReason = 'end' | 'tool_use' | 'max_tokens';

/** One provider turn: streamed text plus any tool calls the model made. */
export interface ChatTurnResult {
  text: string;
  toolCalls: ToolCallRequest[];
  stopReason: StopReason;
}

export interface ModelProvider {
  readonly kind: 'openai-compatible' | 'anthropic';
  /** The endpoint base URL this provider talks to (used for tier display). */
  readonly baseUrl: string;
  /**
   * Send a chat and return the complete reply text, implemented as a thin
   * wrapper over chatTurn so each provider has exactly ONE wire parser.
   */
  chat(messages: ChatMessage[], options: ChatOptions): Promise<string>;
  /**
   * Send a chat and return the full turn result, including tool calls and the
   * stop reason.
   */
  chatTurn(messages: ChatMessage[], options: ChatOptions): Promise<ChatTurnResult>;
  /** Model ids the endpoint offers (for the picker). */
  listModels(): Promise<string[]>;
}

/**
 * Privacy tier, derived from where the endpoint lives — never from what a
 * config claims. 'private' = the request cannot leave the machine/LAN;
 * 'bounded' = it goes to someone else's computer, masked first, provable
 * from the audit log.
 */
export type PrivacyTier = 'private' | 'bounded';

export interface TierClassification {
  tier: PrivacyTier;
  /** Canonical hostname the classification was made on. */
  host: string;
  reason: string;
}

/**
 * Classify an endpoint URL. FAIL CLOSED: anything not provably local or
 * private-LAN is 'bounded'. The WHATWG URL parser canonicalizes tricky
 * forms first (0x7f.1, 2130706433, userinfo@, embedded credentials), so the
 * checks below run on a normalized hostname — `127.0.0.1.evil.com` is a
 * public DNS name and classifies bounded.
 */
export function classifyEndpoint(rawUrl: string): TierClassification {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Not a valid endpoint URL: "${rawUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Endpoint must be http(s), got "${url.protocol}"`);
  }
  // WHATWG hostnames are already lowercased; IPv6 arrives bracketed.
  const host = url.hostname.replace(/^\[|\]$/g, '');

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { tier: 'private', host, reason: 'localhost' };
  }
  if (host.endsWith('.local')) {
    return { tier: 'private', host, reason: 'mDNS .local name' };
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) return classifyIPv4(host);
  if (ipVersion === 6) return classifyIPv6(host);

  return { tier: 'bounded', host, reason: 'public or unrecognized host' };
}

/**
 * Classify a bare IP literal (IPv4 or IPv6, brackets already stripped).
 * Returns null when `host` is not an IP literal at all.
 */
export function classifyIpAddress(host: string): TierClassification | null {
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) return classifyIPv4(host);
  if (ipVersion === 6) return classifyIPv6(host);
  return null;
}

function classifyIPv4(host: string): TierClassification {
  const parts = host.split('.').map(Number);
  const [a = -1, b = -1] = parts;
  const priv =
    a === 127
      ? 'loopback'
      : a === 0
        ? '0.0.0.0/8 (this host / resolves to this machine)'
        : a === 10
          ? 'RFC-1918 10/8'
          : a === 100 && b >= 64 && b <= 127
            ? 'CGNAT / shared 100.64/10'
            : a === 172 && b >= 16 && b <= 31
              ? 'RFC-1918 172.16/12'
              : a === 192 && b === 168
                ? 'RFC-1918 192.168/16'
                : a === 169 && b === 254
                  ? 'link-local 169.254/16'
                  : null;
  return priv
    ? { tier: 'private', host, reason: priv }
    : { tier: 'bounded', host, reason: 'public IPv4' };
}

function classifyIPv6(host: string): TierClassification {
  const zoneless = host.split('%')[0] ?? host;
  const expanded = expandIPv6(zoneless);
  if (expanded === null) return { tier: 'bounded', host, reason: 'unparseable IPv6' };

  // IPv4-mapped (::ffff:a.b.c.d) — classify by the embedded IPv4.
  const v4 = ipv4FromMapped(expanded);
  if (v4 !== null) return { ...classifyIPv4(v4), host };

  if (expanded === '0000:0000:0000:0000:0000:0000:0000:0001') {
    return { tier: 'private', host, reason: 'IPv6 loopback' };
  }
  if (expanded === '0000:0000:0000:0000:0000:0000:0000:0000') {
    return { tier: 'private', host, reason: 'IPv6 unspecified ::' };
  }
  const firstWord = parseInt(expanded.slice(0, 4), 16);
  if ((firstWord & 0xfe00) === 0xfc00) {
    return { tier: 'private', host, reason: 'IPv6 unique-local fc00::/7' };
  }
  if ((firstWord & 0xffc0) === 0xfe80) {
    return { tier: 'private', host, reason: 'IPv6 link-local fe80::/10' };
  }
  return { tier: 'bounded', host, reason: 'public IPv6' };
}

/** Expand a valid IPv6 address to eight full 4-hex-digit words. */
function expandIPv6(host: string): string | null {
  let head = host;
  let v4Tail: number[] | null = null;
  const lastColon = head.lastIndexOf(':');
  if (lastColon !== -1 && head.slice(lastColon + 1).includes('.')) {
    const quad = head.slice(lastColon + 1).split('.').map(Number);
    if (quad.length !== 4 || quad.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
    v4Tail = quad;
    head = head.slice(0, lastColon + 1) + '0:0';
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const left = (halves[0] ?? '').split(':').filter((s) => s.length > 0);
  const right = halves.length === 2 ? (halves[1] ?? '').split(':').filter((s) => s.length > 0) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 && missing < 0) return null;
  if (halves.length === 1 && left.length !== 8) return null;
  const words = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (words.length !== 8 || words.some((w) => !/^[0-9a-f]{1,4}$/i.test(w))) return null;
  const full = words.map((w) => w.padStart(4, '0').toLowerCase());
  if (v4Tail !== null) {
    const [q0 = 0, q1 = 0, q2 = 0, q3 = 0] = v4Tail;
    full[6] = ((q0 << 8) | q1).toString(16).padStart(4, '0');
    full[7] = ((q2 << 8) | q3).toString(16).padStart(4, '0');
  }
  return full.join(':');
}

/**
 * Extract an embedded IPv4 from the IPv6 forms that carry one, so it can be
 * classified as the v4 address it really reaches:
 *  - IPv4-mapped   ::ffff:a.b.c.d
 *  - IPv4-compatible ::a.b.c.d
 *  - NAT64         64:ff9b::a.b.c.d
 */
function ipv4FromMapped(expanded: string): string | null {
  const embeds =
    expanded.startsWith('0000:0000:0000:0000:0000:ffff:') ||
    expanded.startsWith('0064:ff9b:0000:0000:0000:0000:');
  const v4compat =
    expanded.startsWith('0000:0000:0000:0000:0000:0000:') &&
    expanded.slice(30) !== '0000:0000' &&
    expanded.slice(30) !== '0000:0001';
  if (!embeds && !v4compat) return null;
  const w6 = parseInt(expanded.slice(30, 34), 16);
  const w7 = parseInt(expanded.slice(35, 39), 16);
  return `${w6 >> 8}.${w6 & 0xff}.${w7 >> 8}.${w7 & 0xff}`;
}
