import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  FileLocation,
  StorageAdapter,
  StorageLimits,
  StoredUpload,
  UploadRecord,
} from './types.js';

export interface DiskStorageOptions {
  /** Holds chunks and upload state while uploads are in progress. */
  tempDir: string;
  /** Holds finished files, each named by its upload ID. */
  finalDir: string;
}

const STATE_FILE = 'state.json';

export class DiskStorage implements StorageAdapter {
  readonly limits: StorageLimits = { maxChunks: 100_000 };
  private readonly tempDir: string;
  private readonly finalDir: string;

  constructor(options: DiskStorageOptions) {
    this.tempDir = resolve(options.tempDir);
    this.finalDir = resolve(options.finalDir);
  }

  async create(record: UploadRecord): Promise<void> {
    await mkdir(this.partsDir(record.id), { recursive: true });
    await this.saveState({ state: 'uploading', record });
  }

  async get(id: string): Promise<StoredUpload | null> {
    try {
      const text = await retryBusy(() => readFile(join(this.uploadDir(id), STATE_FILE), 'utf8'));
      return JSON.parse(text) as StoredUpload;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async writeChunk(
    record: UploadRecord,
    index: number,
    data: Readable,
    size: number,
  ): Promise<void> {
    const target = join(this.partsDir(record.id), `${index}.part`);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await pipeline(data, createWriteStream(temp, { flags: 'wx' }));
      // Rename is atomic, so a chunk is either fully present or absent.
      await retryBusy(() => rename(temp, target));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      // Windows refuses the rename while a duplicate of this chunk is in use.
      if (isBusy(error) && (await sizeOf(target)) === size) return;
      throw error;
    }
  }

  async listChunks(record: UploadRecord): Promise<number[]> {
    const names = await readdir(this.partsDir(record.id));
    return names.flatMap((name) => {
      const match = /^(\d+)\.part$/.exec(name);
      return match ? [Number(match[1])] : [];
    });
  }

  async complete(record: UploadRecord): Promise<FileLocation> {
    await mkdir(this.finalDir, { recursive: true });
    const path = this.finalPath(record.id);
    const merging = `${path}.merging`;
    try {
      await writeFile(merging, '');
      for (let index = 0; index < record.totalChunks; index++) {
        await pipeline(
          createReadStream(join(this.partsDir(record.id), `${index}.part`)),
          createWriteStream(merging, { flags: 'a' }),
        );
      }
      const size = await sizeOf(merging);
      if (size !== record.fileSize) {
        throw new Error(`Merged file is ${size} bytes, expected ${record.fileSize}`);
      }
      const handle = await open(merging, 'r+');
      await handle.sync().finally(() => handle.close());
      await retryBusy(() => rename(merging, path));
    } catch (error) {
      await rm(merging, { force: true }).catch(() => {});
      throw error;
    }
    const location: FileLocation = { type: 'disk', path };
    await this.saveState({ state: 'merged', record, location });
    return location;
  }

  async finalize(record: UploadRecord, location: FileLocation, result: unknown): Promise<void> {
    await this.saveState({ state: 'completed', record, location, result });
    // The upload already succeeded; leftovers are removed when it expires.
    await rm(this.partsDir(record.id), { recursive: true, force: true }).catch(() => {});
  }

  async remove(id: string): Promise<void> {
    const upload = await this.get(id);
    if (upload && upload.state !== 'completed') await rm(this.finalPath(id), { force: true });
    await rm(this.uploadDir(id), { recursive: true, force: true, maxRetries: 3 });
  }

  async listExpired(before: Date): Promise<string[]> {
    const entries = await readdir(this.tempDir, { withFileTypes: true }).catch((error) => {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    });
    const expired: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const info = await stat(join(this.tempDir, entry.name, STATE_FILE)).catch(() => null);
      if (info && info.mtimeMs < before.getTime()) expired.push(entry.name);
    }
    return expired;
  }

  private uploadDir(id: string): string {
    return join(this.tempDir, id);
  }

  private partsDir(id: string): string {
    return join(this.uploadDir(id), 'parts');
  }

  private finalPath(id: string): string {
    return join(this.finalDir, id);
  }

  private async saveState(upload: StoredUpload): Promise<void> {
    const target = join(this.uploadDir(upload.record.id), STATE_FILE);
    const temp = `${target}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(upload));
    await retryBusy(() => rename(temp, target));
  }
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '');
}

function isBusy(error: unknown): boolean {
  return hasCode(error, 'EPERM', 'EACCES', 'EBUSY');
}

/** Windows briefly locks files that another handle is reading or replacing. */
async function retryBusy<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusy(error) || attempt >= 5) throw error;
      await new Promise((done) => setTimeout(done, 10 * 2 ** attempt));
    }
  }
}

async function sizeOf(path: string): Promise<number | null> {
  return stat(path).then(
    (info) => info.size,
    () => null,
  );
}
