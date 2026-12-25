import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express5 from 'express';
// @ts-expect-error aliased package without types
import express4 from 'express4';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiskStorage, UploadError, chunkUpload, type ChunkUploadOptions } from '../src/index.js';
import { S3Storage } from '../src/storage/s3.js';
import { startFakeS3 } from './fake-s3.js';

const KB = 1024;
const MB = 1024 * KB;

describe.each([
  ['Express 5', express5],
  ['Express 4', express4 as typeof express5],
])('%s', (_name, express) => {
  let dir: string;
  let storage: DiskStorage;
  const closers: Array<() => void> = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'chunk-router-'));
    storage = new DiskStorage({ tempDir: join(dir, 'tmp'), finalDir: join(dir, 'final') });
  });
  afterEach(async () => {
    closers.splice(0).forEach((close) => close());
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  function setup(options: Partial<ChunkUploadOptions> = {}, before?: express5.RequestHandler) {
    const app = express();
    if (before) app.use(before);
    const router = chunkUpload({
      storage,
      chunkSize: { min: 1, default: 100 },
      onError: () => {},
      ...options,
    });
    app.use('/uploads', router);
    closers.push(() => router.close());
    return { app, router };
  }
  const start = (app: express5.Express, body: object = {}) =>
    request(app)
      .post('/uploads')
      .send({ fileName: 'a.bin', fileSize: 250, mimeType: 'text/plain', ...body });
  const put = (app: express5.Express, id: string, index: number | string, data: Buffer) =>
    request(app)
      .put(`/uploads/${id}/chunks/${index}`)
      .set('Content-Type', 'application/octet-stream')
      .send(data);
  const finish = (app: express5.Express, id: string) => request(app).post(`/uploads/${id}/complete`);

  it('uploads in parallel, out of order, and passes the file to onComplete', async () => {
    const onComplete = vi.fn(async (file) => ({ id: file.id }));
    const { app } = setup({ onComplete });
    const content = randomBytes(250);
    const created = await start(app, { fileName: '../../etc/a.bin', metadata: { user: 7 } }).expect(201);
    const { uploadId } = created.body;
    expect(created.body).toEqual({ uploadId, chunkSize: 100, totalChunks: 3 });

    await put(app, uploadId, 2, content.subarray(200)).expect(204);
    const status = await request(app).get(`/uploads/${uploadId}`).expect(200);
    expect(status.body).toEqual({
      status: 'uploading',
      fileSize: 250,
      chunkSize: 100,
      totalChunks: 3,
      receivedChunks: [2],
    });
    await Promise.all([
      put(app, uploadId, 1, content.subarray(100, 200)).expect(204),
      put(app, uploadId, 0, content.subarray(0, 100)).expect(204),
      put(app, uploadId, 0, content.subarray(0, 100)).expect(204),
    ]);
    const done = await finish(app, uploadId).expect(200);
    expect(done.body).toEqual({ uploadId, result: { id: uploadId } });
    const file = onComplete.mock.calls[0]![0];
    expect(file).toMatchObject({ originalName: 'a.bin', size: 250, metadata: { user: 7 } });
    expect((await readFile(file.location.path)).equals(content)).toBe(true);
  });

  it('rejects invalid start requests', async () => {
    const { app } = setup({ maxFileSize: 1000, allowedMimeTypes: ['image/*', 'text/plain'] });
    const code = async (body: object) => {
      const response = await start(app, body);
      return [response.status, response.body.error?.code];
    };
    expect(await code({ fileSize: 1001 })).toEqual([413, 'FILE_TOO_LARGE']);
    expect(await code({ mimeType: 'video/mp4' })).toEqual([415, 'TYPE_NOT_ALLOWED']);
    expect(await code({ mimeType: 'image/png' })).toEqual([201, undefined]);
    expect(await code({ fileSize: -1 })).toEqual([400, 'INVALID_REQUEST']);
    expect(await code({ fileSize: '5' })).toEqual([400, 'INVALID_REQUEST']);
    expect(await code({ fileName: '' })).toEqual([400, 'INVALID_REQUEST']);
    expect(await code({ metadata: [] })).toEqual([400, 'INVALID_REQUEST']);
    expect(await code({ chunkSize: 0 })).toEqual([400, 'INVALID_REQUEST']);
    const malformed = await request(app)
      .post('/uploads')
      .set('Content-Type', 'application/json')
      .send('{oops')
      .expect(400);
    expect(malformed.body.error.code).toBe('INVALID_REQUEST');
  });

  it('clamps the requested chunk size', async () => {
    const { app } = setup({ chunkSize: { min: 50, max: 200, default: 100 } });
    expect((await start(app, { chunkSize: 1 })).body.chunkSize).toBe(50);
    expect((await start(app, { chunkSize: 9999 })).body.chunkSize).toBe(200);
  });

  it('rejects bad chunks and stays usable', async () => {
    const { app } = setup();
    const { uploadId } = (await start(app)).body;
    const good = randomBytes(100);
    const cases: Array<[Promise<request.Response>, number, string]> = [
      [put(app, uploadId, 0, randomBytes(99)).then(), 400, 'CHUNK_SIZE_MISMATCH'],
      [put(app, uploadId, 0, randomBytes(101)).then(), 400, 'CHUNK_SIZE_MISMATCH'],
      [put(app, uploadId, 3, good).then(), 400, 'INVALID_CHUNK_INDEX'],
      [put(app, uploadId, -1, good).then(), 400, 'INVALID_CHUNK_INDEX'],
      [put(app, uploadId, 'x', good).then(), 400, 'INVALID_CHUNK_INDEX'],
      [put(app, uploadId, 0, good).set('X-Chunk-SHA256', 'a'.repeat(64)).then(), 422, 'CHECKSUM_MISMATCH'],
      [put(app, uploadId, 0, good).set('X-Chunk-SHA256', 'zz').then(), 400, 'INVALID_REQUEST'],
    ];
    for (const [promise, status, code] of cases) {
      const response = await promise;
      expect([response.status, response.body.error.code]).toEqual([status, code]);
    }
    const sha256 = createHash('sha256').update(good).digest('hex');
    await put(app, uploadId, 0, good).set('X-Chunk-SHA256', sha256).expect(204);
    expect((await request(app).get(`/uploads/${uploadId}`)).body.receivedChunks).toEqual([0]);
  });

  it('rejects wrong sizes without Content-Length, and dropped connections', async () => {
    const { app } = setup();
    const server: Server = app.listen(0);
    closers.push(() => server.close());
    const { port } = server.address() as AddressInfo;
    const { uploadId } = (await start(app)).body;
    const send = (pieces: Buffer[], drop = false) =>
      new Promise<number>((done) => {
        const req = httpRequest({
          port,
          method: 'PUT',
          path: `/uploads/${uploadId}/chunks/0`,
          headers: drop ? { 'Content-Length': 100 } : {},
        });
        req.on('response', (res) => done(res.resume().statusCode!));
        req.on('error', () => done(0));
        pieces.forEach((piece) => req.write(piece));
        if (drop) setTimeout(() => req.destroy(), 50);
        else req.end();
      });
    expect(await send([randomBytes(60), randomBytes(60)])).toBe(400);
    expect(await send([randomBytes(60)])).toBe(400);
    expect(await send([randomBytes(60)], true)).toBe(0);
    expect((await request(app).get(`/uploads/${uploadId}`)).body.receivedChunks).toEqual([]);
    expect(await send([randomBytes(60), randomBytes(40)])).toBe(204);
    await vi.waitFor(async () =>
      expect(await readdir(join(dir, 'tmp', uploadId, 'parts'))).toEqual(['0.part']),
    );
  });

  it('accepts a body already read by express.raw()', async () => {
    const { app } = setup({}, express.raw());
    const { uploadId } = (await start(app, { fileSize: 100 })).body;
    await put(app, uploadId, 0, randomBytes(100)).expect(204);
    await finish(app, uploadId).expect(200);
  });

  it('refuses unknown and path-like IDs', async () => {
    const { app } = setup();
    for (const id of [randomUUID(), '..%2F..%2Fetc', '%2e%2e%5cx']) {
      const response = await put(app, id, 0, randomBytes(1));
      expect([response.status, response.body.error.code]).toEqual([404, 'UPLOAD_NOT_FOUND']);
    }
  });

  it('reports missing chunks', async () => {
    const { app } = setup();
    const { uploadId } = (await start(app)).body;
    await put(app, uploadId, 1, randomBytes(100));
    const response = await finish(app, uploadId).expect(409);
    expect(response.body.error).toMatchObject({ code: 'MISSING_CHUNKS', missing: [0, 2] });
  });

  it('runs onComplete once for simultaneous and repeated calls', async () => {
    let runs = 0;
    const { app } = setup({
      onComplete: async () => {
        await new Promise((done) => setTimeout(done, 100));
        return ++runs;
      },
    });
    const { uploadId } = (await start(app, { fileSize: 100 })).body;
    await put(app, uploadId, 0, randomBytes(100));
    const [a, b] = await Promise.all([finish(app, uploadId), finish(app, uploadId)]);
    const c = await finish(app, uploadId);
    expect([a.body.result, b.body.result, c.body.result, runs]).toEqual([1, 1, 1, 1]);
    await request(app).delete(`/uploads/${uploadId}`).expect(409);
    await put(app, uploadId, 0, randomBytes(100)).expect(409);
  });

  it('retries only the hook when onComplete throws', async () => {
    const merge = vi.spyOn(storage, 'complete');
    const onError = vi.fn();
    let runs = 0;
    const { app } = setup({
      onError,
      onComplete: () => {
        if (++runs === 1) throw new Error('database password leaked');
        return 'ok';
      },
    });
    const { uploadId } = (await start(app, { fileSize: 100 })).body;
    await put(app, uploadId, 0, randomBytes(100));
    const failed = await finish(app, uploadId).expect(500);
    expect(failed.body.error.code).toBe('COMPLETE_HOOK_FAILED');
    expect(failed.text).not.toContain('password');
    expect(onError.mock.calls[0]![0].message).toBe('database password leaked');
    expect((await finish(app, uploadId).expect(200)).body.result).toBe('ok');
    expect(merge).toHaveBeenCalledTimes(1);
  });

  it('passes an UploadError from a hook to the browser', async () => {
    const { app } = setup({
      onComplete: () => {
        throw new UploadError(422, 'VIRUS_FOUND', 'Rejected');
      },
    });
    const { uploadId } = (await start(app, { fileSize: 0 })).body;
    const response = await finish(app, uploadId).expect(422);
    expect(response.body.error).toEqual({ code: 'VIRUS_FOUND', message: 'Rejected' });
  });

  it('authorizes every action', async () => {
    const seen: string[] = [];
    let allow = true;
    const { app } = setup({
      authorize: (_req, { action, upload }) => {
        seen.push(`${action}:${upload.metadata.owner}`);
        return allow;
      },
    });
    const { uploadId } = (await start(app, { metadata: { owner: 'x' } })).body;
    allow = false;
    await start(app, { metadata: { owner: 'x' } }).expect(403);
    await put(app, uploadId, 0, randomBytes(100)).expect(403);
    await request(app).get(`/uploads/${uploadId}`).expect(403);
    await finish(app, uploadId).expect(403);
    await request(app).delete(`/uploads/${uploadId}`).expect(403);
    expect(seen).toEqual(
      ['create', 'create', 'chunk', 'status', 'complete', 'cancel'].map((a) => `${a}:x`),
    );
  });

  it('cancels, expires and cleans up', async () => {
    const { app, router } = setup({ expiresIn: 300 });
    const first = (await start(app)).body.uploadId;
    await request(app).delete(`/uploads/${first}`).expect(204);
    await request(app).get(`/uploads/${first}`).expect(404);

    const second = (await start(app)).body.uploadId;
    await request(app).get(`/uploads/${second}`).expect(200);
    await new Promise((done) => setTimeout(done, 400));
    await request(app).get(`/uploads/${second}`).expect(404);
    await router.cleanup();
    expect(await readdir(join(dir, 'tmp'))).toEqual([]);
  });

  it('stores an empty file', async () => {
    const { app } = setup({ onComplete: async (f) => (await readFile((f.location as { path: string }).path)).length });
    const { uploadId, totalChunks } = (await start(app, { fileSize: 0 })).body;
    expect(totalChunks).toBe(0);
    expect((await finish(app, uploadId).expect(200)).body.result).toBe(0);
  });

  it('works with S3: raises the chunk size, and retries a failed part', async () => {
    const s3 = await startFakeS3();
    const { app } = setup({
      storage: new S3Storage({ client: s3.client, bucket: 'bucket', prefix: 'files/' }),
      chunkSize: { min: 1, default: 1 * MB },
      onComplete: (file) => file.location,
    });
    const content = randomBytes(6 * MB);
    const { uploadId, chunkSize } = (await start(app, { fileSize: content.length })).body;
    expect(chunkSize).toBe(5 * MB);
    s3.control.failNextPart = true;
    const first = content.subarray(0, chunkSize);
    expect((await put(app, uploadId, 0, first)).body.error.code).toBe('STORAGE_ERROR');
    await put(app, uploadId, 0, first).expect(204);
    const corrupt = await put(app, uploadId, 1, content.subarray(chunkSize)).set('X-Chunk-SHA256', 'a'.repeat(64));
    expect(corrupt.body.error.code).toBe('CHECKSUM_MISMATCH');
    const server: Server = app.listen(0);
    closers.push(() => server.close());
    const dropped = httpRequest({
      port: (server.address() as AddressInfo).port,
      method: 'PUT',
      path: `/uploads/${uploadId}/chunks/1`,
      headers: { 'Content-Length': content.length - chunkSize },
    });
    dropped.on('error', () => {});
    dropped.write(content.subarray(chunkSize, chunkSize + 300 * KB));
    await new Promise((resolve) => setTimeout(resolve, 200));
    dropped.destroy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await request(app).get(`/uploads/${uploadId}`)).body.receivedChunks).toEqual([0]);
    await put(app, uploadId, 1, content.subarray(chunkSize)).expect(204);
    const done = await finish(app, uploadId).expect(200);
    expect(done.body.result).toEqual({ type: 's3', bucket: 'bucket', key: `files/${uploadId}` });
    expect(s3.objects.get(`files/${uploadId}`)!.body.equals(content)).toBe(true);
    await s3.close();
  });
});

it('rejects impossible chunk size settings at startup', () => {
  const s3 = new S3Storage({ client: {} as never, bucket: 'b' });
  expect(() => chunkUpload({ storage: s3, chunkSize: { max: 1 * MB } })).toThrow(RangeError);
});
