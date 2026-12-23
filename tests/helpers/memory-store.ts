import type { ObjectStore } from '../../src/shared/storage/object-store';

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
    return Promise.resolve();
  }

  get(key: string): Promise<Buffer> {
    const object = this.objects.get(key);
    return object ? Promise.resolve(object.body) : Promise.reject(new Error(`no object ${key}`));
  }
}
