import { createOcrClient, OcrUnavailable } from '../../../../src/shared/ai/ocr.client';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { startHttpServer } from '../../../helpers/http-server';

const pdf = Buffer.from('%PDF-1.4 test');

async function ask(status: number, body: string, timeoutMs = 5_000) {
  const seen: { url: string | undefined; body: string }[] = [];
  const server = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, body: Buffer.concat(chunks).toString() });
      if (status === 0) return; // never answers
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  });
  const metrics = createMetrics({ version: 't', commit: 't' });
  const result = await createOcrClient(server.url, metrics)
    .readPage(pdf, 3, AbortSignal.timeout(timeoutMs))
    .catch((error: unknown) => error);
  await server.close();
  const counted = await metrics.registry.getSingleMetricAsString('nivida_external_requests_total');
  return { result, seen, counted };
}

describe('createOcrClient', () => {
  it('sends the PDF and the page and returns the text', async () => {
    const { result, seen, counted } = await ask(200, '{"text":"निविदा"}');
    expect(result).toBe('निविदा');
    expect(seen).toEqual([{ url: '/ocr?page=3', body: pdf.toString() }]);
    expect(counted).toContain('target="ocr",outcome="success"} 1');
  });

  it('a page that cannot be read gives null', async () => {
    expect((await ask(422, '{}')).result).toBeNull();
  });

  it.each([
    ['an error', 503, '{}', 'unavailable'],
    ['a strange answer', 200, '{}', 'unavailable'],
    ['no answer', 0, '', 'timeout'],
  ])('%s throws OcrUnavailable', async (_name, status, body, outcome) => {
    const { result, counted } = await ask(status, body, status === 0 ? 100 : undefined);
    expect(result).toBeInstanceOf(OcrUnavailable);
    expect(counted).toContain(`target="ocr",outcome="${outcome}"} 1`);
  });
});
