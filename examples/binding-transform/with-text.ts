import { extendBinding } from '@durability/transforms';

export function withText(bucket: R2Bucket) {
  return extendBinding(bucket, {
    async text(key: string): Promise<string | null> {
      const object = await bucket.get(key);

      return object ? object.text() : null;
    },
  });
}
