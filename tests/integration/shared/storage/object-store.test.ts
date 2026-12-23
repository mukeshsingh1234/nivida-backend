import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { S3ObjectStore } from '../../../../src/shared/storage/object-store';
import { startStorage } from '../../../helpers/storage';
import { waitFor } from '../../../helpers/wait-for';

let storage: Awaited<ReturnType<typeof startStorage>>;
let store: S3ObjectStore;

beforeAll(async () => {
  storage = await startStorage();
  store = new S3ObjectStore(storage.config);
  // The port opens before the storage is ready, and the first write takes seconds: it makes room.
  const ready = async () => {
    try {
      await store.ensureBucket();
      await store.put('warm-up', Buffer.from('x'), 'text/plain');
      return true;
    } catch {
      return false;
    }
  };
  await waitFor(ready, { timeoutMs: 60_000, intervalMs: 500, what: 'storage' });
}, 120_000);

afterAll(async () => {
  store?.close();
  await storage?.stop();
});

describe('S3ObjectStore on a real S3 service', () => {
  it('ensureBucket can run again', async () => {
    await expect(store.ensureBucket()).resolves.toBeUndefined();
  });

  it('stores a large file encrypted and reads it back; the same key replaces it', async () => {
    const file = Buffer.alloc(12 * 1024 * 1024, 'nivida');
    await store.put('documents/a', Buffer.from('old'), 'application/pdf');
    await store.put('documents/a', file, 'application/pdf');
    expect((await store.get('documents/a')).equals(file)).toBe(true);

    const { endpoint, region, bucket, accessKeyId, secretAccessKey } = storage.config;
    const client = new S3Client({
      endpoint,
      region,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: 'documents/a' }));
    await object.Body?.transformToByteArray();
    client.destroy();
    expect(object).toMatchObject({
      ServerSideEncryption: 'AES256',
      ContentType: 'application/pdf',
    });
  });

  it('a missing file and a wrong secret are errors', async () => {
    await expect(store.get('documents/none')).rejects.toThrow();
    const stranger = new S3ObjectStore({ ...storage.config, secretAccessKey: 'wrong' });
    await expect(stranger.get('documents/a')).rejects.toThrow();
    stranger.close();
    expect((await fetch(`${storage.config.endpoint}/nivida-documents/documents/a`)).status).toBe(
      403,
    );
  });
});
