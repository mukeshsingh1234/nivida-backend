import type { IncomingHttpHeaders } from 'node:http';

import { S3ObjectStore } from '../../../../src/shared/storage/object-store';
import { startHttpServer } from '../../../helpers/http-server';

/** The few S3 calls the store makes: head and create bucket, put and get object. */
async function startFakeS3() {
  const objects = new Map<string, { body: Buffer; headers: IncomingHttpHeaders }>();
  let bucketExists = false;
  const server = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url!.split('?')[0]!.replace(/\/$/, '');
      if (path === '/docs') {
        if (req.method === 'PUT') bucketExists = true;
        res.writeHead(bucketExists ? 200 : 404).end();
      } else if (req.method === 'PUT') {
        objects.set(path, { body: Buffer.concat(chunks), headers: req.headers });
        res.writeHead(200).end();
      } else {
        const object = objects.get(path);
        res.writeHead(object ? 200 : 404).end(object?.body);
      }
    });
  });
  return { ...server, objects, hasBucket: () => bucketExists };
}

let s3: Awaited<ReturnType<typeof startFakeS3>>;
beforeEach(async () => {
  s3 = await startFakeS3();
});
afterEach(() => s3.close());

const makeStore = (encryption: 'AES256' | 'none') =>
  new S3ObjectStore({
    endpoint: s3.url,
    region: 'us-east-1',
    bucket: 'docs',
    accessKeyId: 'test',
    secretAccessKey: 'test-secret',
    encryption,
  });

describe('S3ObjectStore', () => {
  it('creates a missing bucket and keeps an existing one', async () => {
    const store = makeStore('AES256');
    await store.ensureBucket();
    expect(s3.hasBucket()).toBe(true);
    await store.ensureBucket();
    store.close();
  });

  it('writes an object encrypted at rest and reads it back', async () => {
    const store = makeStore('AES256');
    await store.put('documents/abc', Buffer.from('file'), 'application/pdf');
    expect(s3.objects.get('/docs/documents/abc')?.headers).toMatchObject({
      'content-type': 'application/pdf',
      'x-amz-server-side-encryption': 'AES256',
    });
    expect(await store.get('documents/abc')).toEqual(Buffer.from('file'));
    store.close();
  });

  it('asks for no encryption when it is switched off', async () => {
    const store = makeStore('none');
    await store.put('documents/abc', Buffer.from('file'), 'application/pdf');
    expect(s3.objects.get('/docs/documents/abc')?.headers).not.toHaveProperty(
      'x-amz-server-side-encryption',
    );
    store.close();
  });

  it('a missing object is an error', async () => {
    const store = makeStore('none');
    await expect(store.get('documents/none')).rejects.toThrow();
    store.close();
  });
});
