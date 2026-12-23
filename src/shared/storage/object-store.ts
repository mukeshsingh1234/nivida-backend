import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/** Where original documents are kept. Modules use this interface, never the S3 client. */
export interface ObjectStore {
  /** Writes the object; writing the same key again replaces it. Throws when storage fails. */
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
}

export type S3Config = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** AES256: the storage encrypts every object at rest. none: only for local use. */
  encryption: 'AES256' | 'none';
};

/** S3-compatible storage: SeaweedFS in development, any S3 service in production. */
export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;

  constructor(private readonly config: S3Config) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: true, // local storage has no bucket subdomains
      requestChecksumCalculation: 'WHEN_REQUIRED', // not every S3-compatible service knows the new ones
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  /** Creates the bucket when it does not exist yet. */
  async ensureBucket(): Promise<void> {
    const bucket = { Bucket: this.config.bucket };
    try {
      await this.client.send(new HeadBucketCommand(bucket));
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata;
      if (status?.httpStatusCode !== 404) throw error;
      await this.client.send(new CreateBucketCommand(bucket));
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ...(this.config.encryption === 'AES256' ? { ServerSideEncryption: 'AES256' } : {}),
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const { Body } = await this.client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    if (!Body) throw new Error(`object ${key} has no body`);
    return Buffer.from(await Body.transformToByteArray());
  }

  close(): void {
    this.client.destroy();
  }
}
