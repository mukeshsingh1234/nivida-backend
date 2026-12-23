import { download, isPublicAddress } from '../../../../src/shared/http/download';
import { startHttpServer } from '../../../helpers/http-server';

const options = { timeoutMs: 5_000, maxBytes: 1_000, allowAddress: () => true };
let server: Awaited<ReturnType<typeof startHttpServer>>;
let hits: string[];

beforeAll(async () => {
  server = await startHttpServer((req, res) => {
    hits.push(req.url!);
    if (req.url === '/file') res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('data');
    else if (req.url === '/big') res.writeHead(200).end(Buffer.alloc(1_001));
    else if (req.url === '/moved') res.writeHead(302, { Location: '/file' }).end();
    else if (req.url === '/loop') res.writeHead(302, { Location: '/loop' }).end();
    else if (req.url === '/scheme') res.writeHead(302, { Location: 'file:///etc/passwd' }).end();
    else if (req.url === '/busy') res.writeHead(429, { 'Retry-After': '60' }).end('wait');
    else if (req.url === '/inside') {
      res.writeHead(302, { Location: `http://localhost:${server.port}/file` }).end();
    }
    // anything else never answers
  });
});
afterAll(() => server.close());
beforeEach(() => {
  hits = [];
});

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '164.100.1.1', '2404:6800:4009::1'])('%s is public', (address) =>
    expect(isPublicAddress(address)).toBe(true),
  );
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.31.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'not-an-ip',
  ])('%s is not', (address) => expect(isPublicAddress(address)).toBe(false));
});

describe('download', () => {
  it('returns the file, also after a redirect', async () => {
    expect(await download(`${server.url}/moved`, options)).toEqual({
      ok: true,
      status: 200,
      contentType: 'application/pdf',
      retryAfter: null,
      body: Buffer.from('data'),
    });
  });

  it('returns other statuses without a body', async () => {
    expect(await download(`${server.url}/busy`, options)).toMatchObject({
      ok: true,
      status: 429,
      retryAfter: '60',
      body: Buffer.alloc(0),
    });
  });

  it.each([
    ['/big', /larger than 1000 bytes/],
    ['/loop', /too many redirects/],
    ['/scheme', /file: links are not allowed/],
  ])('%s fails for good', async (path, error) => {
    expect(await download(server.url + path, options)).toEqual({
      ok: false,
      permanent: true,
      error: expect.stringMatching(error),
    });
  });

  it('a slow server is a temporary failure', async () => {
    expect(await download(`${server.url}/slow`, { ...options, timeoutMs: 100 })).toEqual({
      ok: false,
      permanent: false,
      error: 'timed out',
    });
  });

  it.each(['127.0.0.1', 'localhost', '[::1]', '2130706433'])(
    'never connects to %s',
    async (host) => {
      const result = await download(`http://${host}:${server.port}/file`, {
        ...options,
        allowAddress: isPublicAddress,
      });
      expect(result).toMatchObject({ ok: false, permanent: true });
      expect(hits).toEqual([]);
    },
  );

  it('checks the address again on a redirect', async () => {
    // Only the literal address of the first request is allowed; localhost resolves to it later.
    let checks = 0;
    const allowAddress = () => (checks += 1) === 1;
    const result = await download(`${server.url}/inside`, { ...options, allowAddress });
    expect(result).toEqual({
      ok: false,
      permanent: true,
      error: expect.stringMatching(/private address/),
    });
    expect(hits).toEqual(['/inside']);
  });
});
