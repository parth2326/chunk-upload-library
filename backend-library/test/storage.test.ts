import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChunkVerifier } from '../src/chunk-verifier.js';
import { DiskStorage } from '../src/storage/disk.js';
import { S3Storage } from '../src/storage/s3.js';
import type { FileLocation, StorageAdapter, UploadRecord } from '../src/storage/types.js';
import { startFakeS3 } from './fake-s3.js';

interface Harness {
  /** Creates a new adapter over the same data, like a restarted server. */
  open(): StorageAdapter;
  read(location: FileLocation): Promise<Buffer | null>;
  close(): Promise<void>;
}

async function diskHarness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'chunk-storage-'));
  return {
    open: () => new DiskStorage({ tempDir: join(dir, 'tmp'), finalDir: join(dir, 'final') }),
    read: (location) => readFile((location as { path: string }).path).catch(() => null),
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

async function s3Harness(): Promise<Harness> {
  const s3 = await startFakeS3({ enforceMinPart: false });
  return {
    open: () => new S3Storage({ client: s3.client, bucket: 'bucket', prefix: 'up/' }),
    read: async (location) => s3.objects.get((location as { key: string }).key)?.body ?? null,
    close: s3.close,
  };
}

function record(fileSize: number, chunkSize: number): UploadRecord {
  return {
    id: randomUUID(),
    fileName: 'a.bin',
    fileSize,
    mimeType: 'application/octet-stream',
    chunkSize,
    totalChunks: Math.ceil(fileSize / chunkSize),
    metadata: { a: 1 },
    createdAt: Date.now(),
  };
}

const future = () => new Date(Date.now() + 60_000);

describe.each([
  ['DiskStorage', diskHarness],
  ['S3Storage', s3Harness],
])('%s', (_name, createHarness) => {
  let harness: Harness;
  let storage: StorageAdapter;

  beforeEach(async () => {
    harness = await createHarness();
    storage = harness.open();
  });
  afterEach(() => harness.close());

  const write = (upload: UploadRecord, index: number, content: Buffer) => {
    const data = content.subarray(index * upload.chunkSize, (index + 1) * upload.chunkSize);
    return storage.writeChunk(upload, index, Readable.from([data]), data.length);
  };

  it('joins chunks written in parallel and out of order', async () => {
    const content = randomBytes(1050);
    const upload = record(1050, 100);
    await storage.create(upload);
    await Promise.all([10, 3, 0, 7, 1, 9, 2, 8, 4, 6, 5].map((i) => write(upload, i, content)));
    expect((await storage.listChunks(upload)).sort((a, b) => a - b)).toEqual([...Array(11).keys()]);

    const location = await storage.complete(upload);
    expect((await harness.read(location))!.equals(content)).toBe(true);
    expect(await storage.get(upload.id)).toMatchObject({ state: 'merged', location });

    await storage.finalize(upload, location, { ok: true });
    expect(await storage.get(upload.id)).toMatchObject({ state: 'completed', result: { ok: true } });
  });

  it('accepts simultaneous duplicates of a chunk', async () => {
    const content = randomBytes(150);
    const upload = record(150, 100);
    await storage.create(upload);
    await Promise.all([0, 0, 0, 0, 1, 1, 1].map((i) => write(upload, i, content)));
    const location = await storage.complete(upload);
    expect((await harness.read(location))!.equals(content)).toBe(true);
  });

  it('does not list a chunk whose stream failed', async () => {
    const upload = record(200, 100);
    await storage.create(upload);
    const verifier = new ChunkVerifier(100, 'f'.repeat(64));
    Readable.from([randomBytes(60), randomBytes(40)]).pipe(verifier);
    await expect(storage.writeChunk(upload, 0, verifier, 100)).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
    });
    expect(await storage.listChunks(upload)).toEqual([]);
  });

  it('keeps chunks across a restart', async () => {
    const content = randomBytes(200);
    const upload = record(200, 100);
    await storage.create(upload);
    await write(upload, 0, content);
    storage = harness.open();
    expect(await storage.get(upload.id)).toMatchObject({ state: 'uploading', record: upload });
    expect(await storage.listChunks(upload)).toEqual([0]);
    await write(upload, 1, content);
    expect((await harness.read(await storage.complete(upload)))!.equals(content)).toBe(true);
  });

  it('handles more than 1,000 chunks', async () => {
    const content = randomBytes(1100);
    const upload = record(1100, 1);
    await storage.create(upload);
    for (let start = 0; start < 1100; start += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, i) => write(upload, start + i, content)));
    }
    expect(await storage.listChunks(upload)).toHaveLength(1100);
    expect((await harness.read(await storage.complete(upload)))!.equals(content)).toBe(true);
  });

  it('stores an empty file', async () => {
    const upload = record(0, 100);
    await storage.create(upload);
    expect(await storage.listChunks(upload)).toEqual([]);
    expect(await harness.read(await storage.complete(upload))).toHaveLength(0);
  });

  it('removes unfinished files but keeps completed ones', async () => {
    const content = randomBytes(10);
    const [unfinished, finished] = [record(10, 10), record(10, 10)];
    const locations: FileLocation[] = [];
    for (const upload of [unfinished, finished]) {
      await storage.create(upload);
      await write(upload, 0, content);
      locations.push(await storage.complete(upload));
    }
    await storage.finalize(finished, locations[1]!, null);
    expect((await storage.listExpired(future())).sort()).toEqual([unfinished.id, finished.id].sort());
    expect(await storage.listExpired(new Date(Date.now() - 60_000))).toEqual([]);

    await storage.remove(unfinished.id);
    await storage.remove(finished.id);
    expect(await storage.get(unfinished.id)).toBeNull();
    expect(await storage.get(finished.id)).toBeNull();
    expect(await harness.read(locations[0]!)).toBeNull();
    expect((await harness.read(locations[1]!))!.equals(content)).toBe(true);
  });

  it('returns null for an unknown upload', async () => {
    expect(await storage.get(randomUUID())).toBeNull();
    expect(await storage.listExpired(future())).toEqual([]);
    await storage.remove(randomUUID());
  });
});

describe('S3Storage only', () => {
  it('aborts the multipart upload on remove', async () => {
    const s3 = await startFakeS3();
    const storage = new S3Storage({ client: s3.client, bucket: 'bucket' });
    const upload = record(10, 10);
    await storage.create(upload);
    expect(s3.multiparts.size).toBe(1);
    await storage.remove(upload.id);
    expect(s3.multiparts.size).toBe(0);
    expect(s3.calls).toContain('Abort');
    await s3.close();
  });

  it('recovers when the merge response was lost', async () => {
    const s3 = await startFakeS3();
    const storage = new S3Storage({ client: s3.client, bucket: 'bucket' });
    const upload = record(10, 10);
    await storage.create(upload);
    await storage.writeChunk(upload, 0, Readable.from([randomBytes(10)]), 10);
    s3.control.dropCompleteResponse = true;
    await storage.complete(upload).catch(() => storage.complete(upload));
    expect(await storage.get(upload.id)).toMatchObject({ state: 'merged' });
    await s3.close();
  });
});

describe('DiskStorage only', () => {
  it('leaves no temporary files behind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chunk-storage-'));
    const storage = new DiskStorage({ tempDir: join(dir, 'tmp'), finalDir: join(dir, 'final') });
    const upload = record(10, 10);
    await storage.create(upload);
    await storage.writeChunk(upload, 0, Readable.from([randomBytes(10)]), 10);
    await storage.finalize(upload, await storage.complete(upload), null);
    expect(await readdir(join(dir, 'final'))).toEqual([upload.id]);
    expect(await readdir(join(dir, 'tmp', upload.id))).toEqual(['state.json']);
    await rm(dir, { recursive: true });
  });
});
