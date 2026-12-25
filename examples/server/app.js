import { join } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { chunkUpload, DiskStorage } from 'chunk-upload-express';
import { S3Storage } from 'chunk-upload-express/s3';
import express from 'express';

const MB = 1024 * 1024;

export function createApp({ dataDir, s3Bucket, before = [], onComplete }) {
  const storage = s3Bucket
    ? new S3Storage({ client: new S3Client({}), bucket: s3Bucket, prefix: 'uploads/' })
    : new DiskStorage({ tempDir: join(dataDir, 'tmp'), finalDir: join(dataDir, 'files') });

  const app = express();
  for (const middleware of before) app.use(middleware);
  app.use(
    '/uploads',
    chunkUpload({
      storage,
      chunkSize: { default: 5 * MB },
      onComplete:
        onComplete ??
        ((file) => {
          console.log('Stored', file.originalName, 'at', file.location);
          return { fileId: file.id };
        }),
    }),
  );
  return app;
}
