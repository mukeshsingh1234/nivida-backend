import { ClaudeClient } from '../../../../src/shared/ai/claude.client';
import type { ClaudeClientOptions } from '../../../../src/shared/ai/claude.client';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { startHttpServer } from '../../../helpers/http-server';

type Reply = { status: number; body: unknown } | 'never';
type Sent = { headers: Record<string, unknown>; body: Record<string, unknown> };

/** Stands for the Claude API; the real one is never called in tests. */
let api: Awaited<ReturnType<typeof startHttpServer>>;
let replies: Reply[];
let sent: Sent[];

beforeEach(async () => {
  sent = [];
  api = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Sent['body'];
      sent.push({ headers: req.headers, body });
      const reply = replies.shift() ?? 'never';
      if (reply === 'never') return;
      res.writeHead(reply.status, { 'Content-Type': 'application/json', 'retry-after-ms': '1' });
      res.end(JSON.stringify(reply.body));
    });
  });
});
afterEach(() => api.close());

const message = (text: string, overrides: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [
      { type: 'thinking', thinking: '', signature: 's' },
      { type: 'text', text },
    ],
    stop_reason: 'end_turn',
    usage: { input_tokens: 20_000, output_tokens: 2_000 },
    ...overrides,
  },
});
const failure = (status: number, type: string): Reply => ({
  status,
  body: { type: 'error', error: { type, message: 'secret details' } },
});

function makeClient(options: Partial<ClaudeClientOptions> = {}) {
  const metrics = createMetrics({ version: 't', commit: 't' });
  const client = new ClaudeClient({
    apiKey: 'test-key',
    model: 'claude-haiku-5-5',
    usdToInr: 100,
    metrics,
    baseUrl: api.url,
    ...options,
  });
  const ask = () =>
    client.completeJson({ system: 'Rules', prompt: 'Text', schema: { type: 'object' } });
  const requests = () => metrics.registry.getSingleMetricAsString('nivida_external_requests_total');
  return { ask, requests };
}

describe('ClaudeClient', () => {
  it('sends the schema and returns the JSON with its cost', async () => {
    replies = [message('{"summary":"Road"}')];
    const { ask, requests } = makeClient();
    expect((await ask())._unsafeUnwrap()).toEqual({
      json: { summary: 'Road' },
      model: 'claude-haiku-5-5',
      // 20,000 x $0.10 + 2,000 x $0.50 a million = $0.003
      usage: { inputTokens: 20_000, outputTokens: 2_000, costInr: expect.closeTo(0.3, 6) },
    });
    expect(sent[0]!.headers).toMatchObject({ authorization: 'Bearer test-key' });
    expect(sent[0]!.body).toMatchObject({
      model: 'claude-haiku-5-5',
      system: 'Rules',
      messages: [{ role: 'user', content: 'Text' }],
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
    });
    expect(await requests()).toContain('target="ai",outcome="success"} 1');
  });

  it('counts the higher price of a long prompt', async () => {
    replies = [message('{}', { usage: { input_tokens: 200_000, output_tokens: 1_000 } })];
    const { usage } = (await makeClient().ask())._unsafeUnwrap();
    expect(usage.costInr).toBeCloseTo(10.25, 6);
  });

  it.each([
    ['a refusal', message('', { stop_reason: 'refusal' }), 'refused'],
    ['a cut-off answer', message('{"a":', { stop_reason: 'max_tokens' }), 'bad_json'],
    ['an answer that is not JSON', message('Sorry'), 'bad_json'],
  ])('%s fails and keeps the usage', async (_name, reply, reason) => {
    replies = [reply];
    const error = (await makeClient().ask())._unsafeUnwrapErr();
    expect(error).toMatchObject({ reason, usage: { inputTokens: 20_000 } });
  });

  it('tries again when the API is overloaded', async () => {
    replies = [failure(529, 'overloaded_error'), message('{}')];
    expect((await makeClient().ask()).isOk()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('a wrong key is unavailable, and the message holds no details', async () => {
    replies = [failure(401, 'authentication_error')];
    const { ask, requests } = makeClient();
    const error = (await ask())._unsafeUnwrapErr();
    expect(error.reason).toBe('unavailable');
    expect(error.message).toBe('HTTP 401 authentication_error');
    expect(await requests()).toContain('target="ai",outcome="unavailable"} 1');
  });

  it('gives up after the timeout', async () => {
    replies = ['never'];
    const error = (await makeClient({ timeoutMs: 100 }).ask())._unsafeUnwrapErr();
    expect(error.reason).toBe('timeout');
  });
});
