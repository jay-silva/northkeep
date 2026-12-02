import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyEndpoint,
  createAnthropicProvider,
  createOpenAICompatibleProvider,
  normalizeBaseUrl,
  type ChatMessage,
  type ChatTurnResult,
  type ToolSpec,
} from '../src/index.js';
import { toOpenAIWire } from '../src/openai.js';
import { toAnthropicTurns } from '../src/anthropic.js';

describe('classifyEndpoint', () => {
  const privateCases = [
    'http://127.0.0.1:11434',
    'http://127.8.9.10/',
    'http://localhost:1234',
    'http://models.localhost/',
    'http://user:pass@127.0.0.1:8080/v1',
    'http://2130706433/',
    'http://[::1]:8080',
    'http://[0:0:0:0:0:0:0:1]/',
    'http://[::ffff:192.168.1.7]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::]/',
    'http://10.0.0.5:8000',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.10:5000',
    'http://169.254.10.10/',
    'http://mini.local:11434',
  ];
  for (const url of privateCases) {
    it(`classifies ${url} as private`, () => {
      expect(classifyEndpoint(url).tier).toBe('private');
    });
  }

  const boundedCases = [
    'https://api.openai.com/v1',
    'https://api.deepseek.com',
    'http://127.0.0.1.evil.com/',
    'http://localhost.evil.com/',
    'http://mylocalhost.com/',
    'http://notreally.local.evil.com/',
    'http://8.8.8.8/',
    'http://172.32.0.1/',
    'http://192.169.1.1/',
    'http://[2001:4860:4860::8888]/',
    'http://[::ffff:8.8.8.8]/',
    'http://nas/',
  ];
  for (const url of boundedCases) {
    it(`classifies ${url} as bounded`, () => {
      expect(classifyEndpoint(url).tier).toBe('bounded');
    });
  }

  it('rejects non-http(s) and garbage', () => {
    expect(() => classifyEndpoint('ftp://127.0.0.1/')).toThrow(/http/);
    expect(() => classifyEndpoint('not a url')).toThrow(/valid endpoint/);
  });
});

describe('normalizeBaseUrl', () => {
  it('strips trailing slashes and a trailing /v1', () => {
    expect(normalizeBaseUrl('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');
    expect(normalizeBaseUrl('https://api.deepseek.com/v1')).toBe('https://api.deepseek.com');
    expect(normalizeBaseUrl('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com');
  });
  it('rejects garbage', () => {
    expect(() => normalizeBaseUrl('battlestar')).toThrow();
  });
});

const WEATHER_TOOL: ToolSpec = {
  name: 'get_weather',
  description: 'Get the weather for a city',
  inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
};

describe('toOpenAIWire', () => {
  it('maps a tool-role message to {role:"tool", tool_call_id, content}', () => {
    const wire = toOpenAIWire([
      { role: 'tool', content: '{"temp": 12}', toolCallId: 'call_1' },
    ]);
    expect(wire).toEqual([{ role: 'tool', content: '{"temp": 12}', tool_call_id: 'call_1' }]);
  });

  it('maps assistant toolCalls to the tool_calls wire shape, arguments byte-faithful', () => {
    const wire = toOpenAIWire([
      {
        role: 'assistant',
        content: 'Checking…',
        toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Boston"}' }],
      },
    ]);
    expect(wire).toEqual([
      {
        role: 'assistant',
        content: 'Checking…',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Boston"}' },
          },
        ],
      },
    ]);
  });

  it('never leaks internal fields onto plain wire messages', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    (messages[1] as unknown as Record<string, unknown>)['internalNote'] = 'secret';
    const wire = toOpenAIWire(messages);
    expect(wire).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    expect(JSON.stringify(wire)).not.toContain('internalNote');
    expect(JSON.stringify(wire)).not.toContain('toolCalls');
  });
});

describe('toAnthropicTurns', () => {
  it('maps assistant toolCalls to text + tool_use content blocks with parsed input', () => {
    const turns = toAnthropicTurns([
      {
        role: 'assistant',
        content: 'Checking…',
        toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Boston"}' }],
      },
    ]);
    expect(turns).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking…' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Boston' } },
        ],
      },
    ]);
  });

  it('omits the text block when the assistant said nothing alongside the calls', () => {
    const turns = toAnthropicTurns([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: '{}' }],
      },
    ]);
    expect(turns[0]!.content).toEqual([
      { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
    ]);
  });

  it('maps a tool-role message to a USER-role tool_result (never dropped)', () => {
    const turns = toAnthropicTurns([
      { role: 'user', content: 'weather?' },
      { role: 'tool', content: '{"temp": 12}', toolCallId: 'toolu_1' },
    ]);
    expect(turns).toEqual([
      { role: 'user', content: 'weather?' },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"temp": 12}' }],
      },
    ]);
  });

  it('guards unparseable arguments with {} instead of failing the turn', () => {
    const turns = toAnthropicTurns([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: '{"city": "Bos' }],
      },
    ]);
    expect(turns[0]!.content).toEqual([
      { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
    ]);
  });

  it('hoists nothing for system messages (they ride the top-level system field)', () => {
    expect(toAnthropicTurns([{ role: 'system', content: 'be brief' }])).toEqual([]);
  });

  it('merges consecutive tool messages into ONE user turn with multiple tool_result blocks', () => {
    const turns = toAnthropicTurns([
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 't1', name: 'a', arguments: '{}' },
          { id: 't2', name: 'b', arguments: '{}' },
        ],
      },
      { role: 'tool', content: 'r1', toolCallId: 't1' },
      { role: 'tool', content: 'r2', toolCallId: 't2' },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
        { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
      ],
    });
  });

  it('does NOT merge tool results separated by another message', () => {
    const turns = toAnthropicTurns([
      { role: 'tool', content: 'r1', toolCallId: 't1' },
      { role: 'assistant', content: 'thinking' },
      { role: 'tool', content: 'r2', toolCallId: 't2' },
    ]);
    expect(turns).toHaveLength(3);
  });
});

function fakeOpenAIServer(): {
  start(): Promise<string>;
  stop(): Promise<void>;
  setScript(script: string[]): void;
  setJsonBody(body: unknown): void;
  requests: string[];
} {
  let script: string[] = [];
  let jsonBody: unknown = null;
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      requests.push(body);
      if (jsonBody !== null) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(jsonBody));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      for (const payload of script) res.write(`data: ${payload}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return {
    requests,
    setScript: (s) => {
      script = s;
      jsonBody = null;
    },
    setJsonBody: (b) => {
      jsonBody = b;
    },
    start: () =>
      new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () =>
          resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`),
        ),
      ),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('OpenAI-compatible provider — chatTurn tool plumbing', () => {
  const fake = fakeOpenAIServer();
  let baseUrl = '';
  beforeAll(async () => {
    baseUrl = await fake.start();
  });
  afterAll(() => fake.stop());

  const provider = () => createOpenAICompatibleProvider({ baseUrl });
  const ask = (options: Partial<Parameters<ReturnType<typeof provider>['chatTurn']>[1]> = {}) =>
    provider().chatTurn([{ role: 'user', content: 'weather?' }], {
      model: 'fake-model',
      ...options,
    });

  it('accumulates a tool call split across argument fragments and maps finish_reason', async () => {
    fake.requests.length = 0;
    fake.setScript([
      JSON.stringify({ choices: [{ delta: { content: 'Let me check. ' } }] }),
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '' } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Boston"}' } }] } }],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    ]);

    const tokens: string[] = [];
    const result = await ask({ tools: [WEATHER_TOOL], onToken: (t) => tokens.push(t) });
    expect(result.text).toBe('Let me check. ');
    expect(tokens).toEqual(['Let me check. ']);
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'get_weather', arguments: '{"city":"Boston"}' },
    ]);
    expect(result.stopReason).toBe('tool_use');

    const sent = JSON.parse(fake.requests[0]!) as {
      tools?: Array<{ type: string; function: { name: string; parameters: unknown } }>;
    };
    expect(sent.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the weather for a city',
          parameters: WEATHER_TOOL.inputSchema,
        },
      },
    ]);
  });

  it('keeps multiple interleaved indexes as separate calls, in index order', async () => {
    fake.setScript([
      JSON.stringify({
        choices: [
          { delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'tool_a' } }] } },
        ],
      }),
      JSON.stringify({
        choices: [
          { delta: { tool_calls: [{ index: 1, id: 'call_b', function: { name: 'tool_b' } }] } },
        ],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"b":2}' } }] } }],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    ]);
    const result = await ask({ tools: [WEATHER_TOOL] });
    expect(result.toolCalls).toEqual([
      { id: 'call_a', name: 'tool_a', arguments: '{"a":1}' },
      { id: 'call_b', name: 'tool_b', arguments: '{"b":2}' },
    ]);
  });

  it('reads tool_calls and finish_reason from the non-stream JSON fallback', async () => {
    fake.setJsonBody({
      choices: [
        {
          message: {
            content: 'One sec.',
            tool_calls: [
              { id: 'call_9', function: { name: 'get_weather', arguments: '{"city":"Bourne"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    });
    const usages: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await ask({ tools: [WEATHER_TOOL], onUsage: (u) => usages.push(u) });
    expect(result.text).toBe('One sec.');
    expect(result.toolCalls).toEqual([
      { id: 'call_9', name: 'get_weather', arguments: '{"city":"Bourne"}' },
    ]);
    expect(result.stopReason).toBe('tool_use');
    expect(usages).toEqual([{ inputTokens: 7, outputTokens: 3 }]);
  });

  it('chat() is a thin wrapper over chatTurn (one SSE parser)', async () => {
    const p = provider();
    let sawChatTurn = 0;
    p.chatTurn = async (): Promise<ChatTurnResult> => {
      sawChatTurn += 1;
      return { text: 'stubbed', toolCalls: [], stopReason: 'end' };
    };
    await expect(p.chat([{ role: 'user', content: 'hi' }], { model: 'm' })).resolves.toBe('stubbed');
    expect(sawChatTurn).toBe(1);
  });
});

function fakeAnthropicServer(events: Array<{ event: string; data: unknown }>): {
  start(): Promise<string>;
  stop(): Promise<void>;
  requests: string[];
} {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      requests.push(body);
      res.setHeader('content-type', 'text/event-stream');
      for (const e of events) {
        res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
      }
      res.end();
    });
  });
  return {
    requests,
    start: () =>
      new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () =>
          resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`),
        ),
      ),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('Anthropic provider — chatTurn tool plumbing', () => {
  const fake = fakeAnthropicServer([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 1 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Checking the weather.' },
      },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"city":' },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"Boston"}' },
      },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 9 },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
  let baseUrl = '';
  beforeAll(async () => {
    baseUrl = await fake.start();
  });
  afterAll(() => fake.stop());

  it('streams text, assembles the tool_use block, maps stop_reason, sends tools', async () => {
    const provider = createAnthropicProvider({ apiKey: 'test-key', baseUrl });
    const tokens: string[] = [];
    const result = await provider.chatTurn(
      [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'weather in Boston?' },
      ],
      { model: 'claude-test', tools: [WEATHER_TOOL], onToken: (t) => tokens.push(t) },
    );
    expect(result.text).toBe('Checking the weather.');
    expect(tokens.join('')).toBe('Checking the weather.');
    expect(result.toolCalls).toEqual([
      { id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Boston"}' },
    ]);
    expect(result.stopReason).toBe('tool_use');

    const sent = JSON.parse(fake.requests[0]!) as {
      system?: string;
      tools?: Array<{ name: string; input_schema: unknown }>;
    };
    expect(sent.system).toBe('be brief');
    expect(sent.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Get the weather for a city',
        input_schema: WEATHER_TOOL.inputSchema,
      },
    ]);
    expect(sent).not.toHaveProperty('output_config');
  });

  it('sends outputSchema as output_config.format json_schema', async () => {
    fake.requests.length = 0;
    const provider = createAnthropicProvider({ apiKey: 'test-key', baseUrl });
    const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
    await provider.chatTurn([{ role: 'user', content: 'hi' }], { model: 'claude-test', outputSchema: schema });
    const sent = JSON.parse(fake.requests[0]!) as { output_config?: unknown };
    expect(sent.output_config).toEqual({ format: { type: 'json_schema', schema } });
  });
});
