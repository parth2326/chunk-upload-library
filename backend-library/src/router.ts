import { Readable } from 'node:stream';
import express, { type Request, type Response, type Router } from 'express';
import { UploadError } from './errors.js';
import type { UploadRecord } from './storage/types.js';
import {
  UploadService,
  type CompletedFile,
  type NewUpload,
  type UploadServiceOptions,
} from './upload-service.js';

export type UploadAction = 'create' | 'chunk' | 'status' | 'complete' | 'cancel';

export type AuthorizeContext =
  | { action: 'create'; upload: NewUpload }
  | { action: Exclude<UploadAction, 'create'>; upload: UploadRecord };

export interface ChunkUploadOptions extends UploadServiceOptions {
  /** Runs before every action. Return `false` to answer 403. Default: allow. */
  authorize?: (req: Request, context: AuthorizeContext) => boolean | Promise<boolean>;
  /**
   * Runs once the whole file is stored. The JSON-serialisable return value is
   * sent to the browser. If it throws, the browser retries and it runs again.
   */
  onComplete?: (file: CompletedFile, req: Request) => unknown;
  /** Receives server-side failures (5xx). Default: `console.error`. */
  onError?: (error: unknown, req?: Request) => void;
}

export interface ChunkUploadRouter extends Router {
  /** Remove expired uploads now. Resolves to the number removed. */
  cleanup(): Promise<number>;
  /** Stop the periodic cleanup. */
  close(): void;
}

const HOUR = 60 * 60 * 1000;

export function chunkUpload(options: ChunkUploadOptions): ChunkUploadRouter {
  const service = new UploadService(options);
  const reportError =
    options.onError ?? ((error: unknown) => console.error('[chunk-upload-express]', error));

  const authorize = async (req: Request, context: AuthorizeContext) => {
    if (options.authorize && !(await options.authorize(req, context))) {
      throw new UploadError(403, 'FORBIDDEN', 'Not allowed');
    }
  };
  const loadAuthorized = async (
    req: Request,
    action: Exclude<UploadAction, 'create'>,
  ) => {
    const upload = await service.load(String(req.params.id));
    await authorize(req, { action, upload: upload.record });
    return upload;
  };

  const sendError = (error: unknown, req: Request, res: Response) => {
    const known = toUploadError(error);
    if (known.status >= 500) reportError(known.cause ?? known, req);
    if (res.headersSent || res.destroyed) return;
    res
      .status(known.status)
      .json({ error: { code: known.code, message: known.message, ...known.details } });
  };
  const handle =
    (action: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      action(req, res).catch((error) => sendError(error, req, res));
    };

  const parseJson = express.json({ limit: '64kb' });
  const router = express.Router() as ChunkUploadRouter;

  router.post(
    '/',
    (req, res, next) =>
      parseJson(req, res, (error?: unknown) => (error ? sendError(error, req, res) : next())),
    handle(async (req, res) => {
      const input = service.parse(req.body);
      await authorize(req, { action: 'create', upload: input });
      const { id, chunkSize, totalChunks } = await service.create(input);
      res.status(201).json({ uploadId: id, chunkSize, totalChunks });
    }),
  );

  router.put(
    '/:id/chunks/:index',
    handle(async (req, res) => {
      const upload = await loadAuthorized(req, 'chunk');
      const length = req.headers['content-length'];
      await service.writeChunk(
        upload,
        String(req.params.index),
        // An app-wide express.raw() may already have read the body.
        Buffer.isBuffer(req.body) ? Readable.from([req.body]) : req,
        { contentLength: length ? Number(length) : undefined, sha256: req.get('x-chunk-sha256') },
      );
      res.status(204).end();
    }),
  );

  router.get(
    '/:id',
    handle(async (req, res) => {
      const upload = await loadAuthorized(req, 'status');
      const { fileSize, chunkSize, totalChunks } = upload.record;
      res.json({
        status: upload.state,
        fileSize,
        chunkSize,
        totalChunks,
        receivedChunks: await service.receivedChunks(upload),
      });
    }),
  );

  router.post(
    '/:id/complete',
    handle(async (req, res) => {
      const { record } = await loadAuthorized(req, 'complete');
      const result = await service.complete(record.id, (file) => options.onComplete?.(file, req));
      res.json({ uploadId: record.id, result });
    }),
  );

  router.delete(
    '/:id',
    handle(async (req, res) => {
      const { record } = await loadAuthorized(req, 'cancel');
      await service.cancel(record.id);
      res.status(204).end();
    }),
  );

  const timer = setInterval(
    () => void service.cleanup().catch((error) => reportError(error)),
    Math.min(service.expiresIn, HOUR),
  );
  timer.unref();
  router.cleanup = () => service.cleanup();
  router.close = () => clearInterval(timer);
  return router;
}

function toUploadError(error: unknown): UploadError {
  if (error instanceof UploadError) return error;
  // Errors from express.json() carry a 4xx status.
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new UploadError(status, 'INVALID_REQUEST', 'Request body could not be read');
  }
  return new UploadError(500, 'INTERNAL_ERROR', 'Internal error', {}, { cause: error });
}
