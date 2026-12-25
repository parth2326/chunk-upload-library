import { PassThrough, type Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  UploadPartCommand,
  type Part,
  type S3Client,
} from '@aws-sdk/client-s3';
import {
  expectedChunkSize,
  type FileLocation,
  type StorageAdapter,
  type StorageLimits,
  type StoredUpload,
  type UploadRecord,
} from './types.js';

export interface S3StorageOptions {
  /** Your configured client. The library never handles credentials itself. */
  client: S3Client;
  bucket: string;
  /** Prepended to every key, for example `uploads/`. */
  prefix?: string;
}

/** `multipartId` is absent for empty files, which S3 multipart cannot store. */
type S3State = StoredUpload & { multipartId?: string };

const MB = 1024 * 1024;

export class S3Storage implements StorageAdapter {
  readonly limits: StorageLimits = {
    minChunkSize: 5 * MB,
    maxChunkSize: 5 * 1024 * MB,
    maxChunks: 10_000,
  };
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(options: S3StorageOptions) {
    this.client = options.client;
    this.bucket = options.bucket;
    this.prefix = options.prefix ?? '';
  }

  async create(record: UploadRecord): Promise<void> {
    let multipartId: string | undefined;
    if (record.totalChunks > 0) {
      const created = await this.client.send(
        new CreateMultipartUploadCommand({
          ...this.object(record.id),
          ContentType: record.mimeType || 'application/octet-stream',
        }),
      );
      multipartId = created.UploadId;
      if (!multipartId) throw new Error('S3 did not return an UploadId');
    }
    await this.saveState({ state: 'uploading', record, multipartId });
  }

  async get(id: string): Promise<S3State | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.stateKey(id) }),
      );
      return JSON.parse(await response.Body!.transformToString()) as S3State;
    } catch (error) {
      if (isNamed(error, 'NoSuchKey', 'NotFound')) return null;
      throw error;
    }
  }

  async writeChunk(
    record: UploadRecord,
    index: number,
    data: Readable,
    size: number,
  ): Promise<void> {
    // The SDK rethrows a body stream's error as an uncaught exception, which
    // would crash the process. Give it a stream that never emits one, and
    // abort the request instead.
    const body = new PassThrough();
    const abort = new AbortController();
    let streamError: unknown;
    data.once('error', (error) => {
      streamError = error;
      abort.abort();
      body.destroy();
    });
    data.pipe(body);
    try {
      const multipartId = await this.multipartId(record);
      if (streamError) throw streamError;
      await this.client.send(
        new UploadPartCommand({
          ...this.object(record.id),
          UploadId: multipartId,
          PartNumber: index + 1,
          Body: body,
          ContentLength: size,
        }),
        { abortSignal: abort.signal },
      );
    } catch (error) {
      data.unpipe(body);
      body.destroy();
      throw streamError ?? error;
    }
  }

  async listChunks(record: UploadRecord): Promise<number[]> {
    return (await this.listParts(record)).map((part) => part.PartNumber! - 1);
  }

  async complete(record: UploadRecord): Promise<FileLocation> {
    const target = this.object(record.id);
    let multipartId: string | undefined;
    if (record.totalChunks === 0) {
      await this.client.send(
        new PutObjectCommand({
          ...target,
          Body: '',
          ContentType: record.mimeType || 'application/octet-stream',
        }),
      );
    } else {
      multipartId = await this.multipartId(record);
      try {
        const parts = await this.listParts(record);
        await this.client.send(
          new CompleteMultipartUploadCommand({
            ...target,
            UploadId: multipartId,
            MultipartUpload: {
              Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })),
            },
          }),
        );
      } catch (error) {
        // An earlier attempt may have merged the file and then lost the
        // response. The size check below confirms that the file is there.
        if (!isNamed(error, 'NoSuchUpload')) throw error;
      }
    }
    const head = await this.client.send(new HeadObjectCommand(target));
    if (head.ContentLength !== record.fileSize) {
      throw new Error(`S3 object is ${head.ContentLength} bytes, expected ${record.fileSize}`);
    }
    const location: FileLocation = { type: 's3', bucket: this.bucket, key: target.Key };
    await this.saveState({ state: 'merged', record, location, multipartId });
    return location;
  }

  async finalize(record: UploadRecord, location: FileLocation, result: unknown): Promise<void> {
    await this.saveState({ state: 'completed', record, location, result });
  }

  async remove(id: string): Promise<void> {
    const upload = await this.get(id);
    if (!upload) return;
    if (upload.state !== 'completed') {
      if (upload.multipartId) {
        await this.client
          .send(
            new AbortMultipartUploadCommand({ ...this.object(id), UploadId: upload.multipartId }),
          )
          .catch((error) => {
            if (!isNamed(error, 'NoSuchUpload')) throw error;
          });
      }
      await this.client.send(new DeleteObjectCommand(this.object(id)));
    }
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: this.stateKey(id) }),
    );
  }

  async listExpired(before: Date): Promise<string[]> {
    const expired: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: this.stateKey(''),
          ContinuationToken: token,
        }),
      );
      for (const { Key, LastModified } of page.Contents ?? []) {
        if (Key && LastModified && LastModified < before) {
          expired.push(Key.slice(this.stateKey('').length));
        }
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return expired;
  }

  private object(id: string): { Bucket: string; Key: string } {
    return { Bucket: this.bucket, Key: `${this.prefix}${id}` };
  }

  private stateKey(id: string): string {
    return `${this.prefix}.chunk-upload/${id}`;
  }

  private async multipartId(record: UploadRecord): Promise<string> {
    const id = (await this.get(record.id))?.multipartId;
    if (!id) throw new Error(`No S3 multipart upload for ${record.id}`);
    return id;
  }

  /** Correctly sized parts, in ascending order as S3 returns them. */
  private async listParts(record: UploadRecord): Promise<Part[]> {
    if (record.totalChunks === 0) return [];
    const UploadId = await this.multipartId(record);
    const parts: Part[] = [];
    let marker: string | undefined;
    do {
      const page = await this.client.send(
        new ListPartsCommand({ ...this.object(record.id), UploadId, PartNumberMarker: marker }),
      );
      for (const part of page.Parts ?? []) {
        if (part.Size === expectedChunkSize(record, part.PartNumber! - 1)) parts.push(part);
      }
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (marker);
    return parts;
  }

  private async saveState(state: S3State): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.stateKey(state.record.id),
        Body: JSON.stringify(state),
        ContentType: 'application/json',
      }),
    );
  }
}

function isNamed(error: unknown, ...names: string[]): boolean {
  return names.includes((error as Error | null)?.name ?? '');
}
