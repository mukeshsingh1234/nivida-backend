import { GenericContainer, Wait } from 'testcontainers';

import type { S3Config } from '../../src/shared/storage/object-store';

/** Same image as docker-compose.yml. */
export const STORAGE_IMAGE = 'chrislusf/seaweedfs:4.59';

export async function startStorage() {
  const container = await new GenericContainer(STORAGE_IMAGE)
    .withCommand(['server', '-dir=/data', '-s3', '-volume.max=5', '-master.volumeSizeLimitMB=64'])
    .withEnvironment({
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test-secret',
      WEED_S3_SSE_KEY: 'test-encryption-key',
    })
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  const config: S3Config = {
    endpoint: `http://${container.getHost()}:${container.getMappedPort(8333)}`,
    region: 'us-east-1',
    bucket: 'nivida-documents',
    accessKeyId: 'test',
    secretAccessKey: 'test-secret',
    encryption: 'AES256',
  };
  return { config, stop: () => container.stop() };
}
