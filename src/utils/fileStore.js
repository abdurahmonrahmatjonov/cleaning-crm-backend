import fs from 'node:fs';
import path from 'node:path';
import { AwsClient } from 'aws4fetch';
import { HttpError } from './httpError.js';

/** Chat attachments on the local disk (a persistent volume, or development). */
const diskStore = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  return {
    put: async (key, body) => fs.promises.writeFile(path.join(dir, key), body),
    get: async (key) => fs.promises.readFile(path.join(dir, key)).catch((e) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    }),
  };
};

/** Chat attachments in an S3-compatible bucket, for hosts that wipe the disk. Same bucket as the database backup, under chat/. */
const bucketStore = ({ endpoint, bucket, region, accessKeyId, secretAccessKey }) => {
  const s3 = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3', retries: 2 });
  const url = (key) => `${endpoint.replace(/\/+$/, '')}/${bucket}/chat/${key}`;
  const call = async (key, init) => {
    try {
      return await s3.fetch(url(key), { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      console.error(`File storage unreachable: ${e.name}`);
      throw new HttpError(502, 'File storage is unavailable');
    }
  };
  const check = (res) => {
    if (res.ok) return;
    console.error(`File storage refused the request: HTTP ${res.status}`);
    throw new HttpError(502, 'File storage is unavailable');
  };
  return {
    put: async (key, body) => check(await call(key, { method: 'PUT', body })),
    get: async (key) => {
      const res = await call(key);
      if (res.status === 404) return null;
      check(res);
      return Buffer.from(await res.arrayBuffer());
    },
  };
};

export const createFileStore = (bucket, dir) => (bucket.bucket ? bucketStore(bucket) : diskStore(dir));
