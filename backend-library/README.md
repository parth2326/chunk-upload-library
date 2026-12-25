# chunk-upload-express

Express middleware that receives large files in chunks, in parallel, and joins them on disk or in S3. Interrupted uploads can be resumed. Use it with [`chunk-upload-client`](https://www.npmjs.com/package/chunk-upload-client) in the browser.

Needs Node 20+ and Express 4.18+ or 5.

```sh
npm install chunk-upload-express
```

```ts
import express from 'express';
import { chunkUpload, DiskStorage } from 'chunk-upload-express';

const app = express();

app.use('/uploads', chunkUpload({
  storage: new DiskStorage({ tempDir: './data/tmp', finalDir: './data/files' }),
  onComplete: async (file, req) => {
    const row = await db.files.upsert({ id: file.id, name: file.originalName });
    return { fileId: row.id }; // sent to the browser
  },
}));
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `storage` | required | `DiskStorage`, `S3Storage` or your own adapter |
| `chunkSize` | `{ default: 5 MB, min: 256 KB, max: 50 MB }` | In bytes. The browser's preference is clamped to this range |
| `maxFileSize` | 5 GB | In bytes |
| `allowedMimeTypes` | any | For example `['image/*', 'application/pdf']` |
| `expiresIn` | 24 hours | In milliseconds, counted from the start of the upload |
| `authorize` | allow all | `(req, { action, upload }) => boolean`, called for every request |
| `onComplete` | none | `(file, req) => result`, called when the file is stored |
| `onError` | `console.error` | Receives server-side (5xx) errors |

The router also has `cleanup()`, which removes expired uploads now, and `close()`, which stops the hourly cleanup.

## onComplete

`file` is `{ id, originalName, size, mimeType, metadata, location }`. `location` is `{ type: 'disk', path }` or `{ type: 's3', bucket, key }`.

- The browser waits for it. Put slow work, such as video processing, in a job queue.
- If it throws, the browser gets a 500 and tries again. The file is not merged again, but **your function runs again**, so make it safe to repeat, for example by upserting on `file.id`.
- To reject a file for good, throw `new UploadError(422, 'VIRUS_FOUND', 'File rejected')`. A 4xx is not retried.
- Files are stored under their upload ID, without an extension. Rename or move them here if needed.

## Security

- **Uploads are open to everyone until you set `authorize`.** To tie uploads to a user, send `metadata: { userId }` from the browser and compare it with the session. This runs on every request, including the first:

  ```ts
  authorize: (req, { upload }) => upload.metadata.userId === req.user?.id,
  ```
- `originalName`, `mimeType` and `metadata` come from the browser. Do not use the name in a path, and inspect the content if the type matters.
- Do not serve `finalDir` directly without setting a safe `Content-Type` or `Content-Disposition: attachment`.
- Limit how many uploads a user can start, for example with a rate limiter; unfinished chunks use storage until they expire.

## S3

```sh
npm install @aws-sdk/client-s3
```

```ts
import { S3Client } from '@aws-sdk/client-s3';
import { S3Storage } from 'chunk-upload-express/s3';

storage: new S3Storage({
  client: new S3Client({ region: 'eu-west-1' }),
  bucket: 'my-bucket',
  prefix: 'uploads/',
})
```

- Chunks stream through your server into an S3 multipart upload. S3 needs chunks of at least 5 MB and at most 10,000 of them, so the chunk size is raised when necessary.
- Files are stored at `<prefix><upload id>`. Upload state is kept under `<prefix>.chunk-upload/`.
- IAM permissions: `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts` on the objects, and `s3:ListBucket` on the bucket.
- Add a bucket lifecycle rule that aborts incomplete multipart uploads after a few days. S3 charges for parts left behind if your server is not running to clean them up.

## Deployment

- **Proxy limits:** allow request bodies of at least your chunk size, for example `client_max_body_size 10m;` in nginx. Allow a long enough read timeout for merging large files and running `onComplete`.
- **Several server processes:** use sticky sessions, because the lock that stops an upload from completing twice is in memory. `DiskStorage` also needs a disk shared by all of them.
- **Disk space:** `DiskStorage` needs room for a file twice while merging it.
- **CORS**, when the site is on another origin:

  ```ts
  app.use('/uploads', cors({
    origin: 'https://app.example.com',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Chunk-SHA256'],
    exposedHeaders: ['Retry-After'],
  }));
  ```

## Your own storage

Implement the exported `StorageAdapter` interface: `create`, `get`, `writeChunk`, `listChunks`, `complete`, `finalize`, `remove` and `listExpired`. The comments in the type definitions state what each must guarantee. The most important one: a chunk may appear in `listChunks` only after all of its bytes are stored.

## HTTP API

| Request | Success |
|---|---|
| `POST /` with `{ fileName, fileSize, mimeType?, chunkSize?, metadata? }` | 201 `{ uploadId, chunkSize, totalChunks }` |
| `PUT /:id/chunks/:index`, raw `application/octet-stream` body, optional `X-Chunk-SHA256` (hex) | 204 |
| `GET /:id` | 200 `{ status, fileSize, chunkSize, totalChunks, receivedChunks }` |
| `POST /:id/complete` | 200 `{ uploadId, result }` |
| `DELETE /:id` | 204 |

Errors are `{ error: { code, message } }`.
