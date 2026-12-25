import { UploadError, type Transport, type TransportRequest } from '../src/index.js';

interface Upload {
  size: number;
  chunkSize: number;
  chunks: Map<number, string>;
  done: boolean;
}

type Intercept = (
  request: TransportRequest,
) => { status: number; body?: string; headers?: Record<string, string> } | 'network' | void;

/** An in-memory server behind the Transport interface. */
export function createFakeServer({ chunkSize = 10, latency = 2 } = {}) {
  const uploads = new Map<string, Upload>();
  const requests: TransportRequest[] = [];
  const server = {
    uploads,
    requests,
    maxParallel: 0,
    intercept: undefined as Intercept | undefined,
    transport: undefined as unknown as Transport,
    puts: () => requests.filter((r) => r.method === 'PUT').map((r) => Number(r.url.split('/').pop())),
    count: (method: string, suffix = '') =>
      requests.filter((r) => r.method === method && r.url.endsWith(suffix)).length,
  };
  let running = 0;

  server.transport = async (request) => {
    requests.push(request);
    const isPut = request.method === 'PUT';
    if (isPut) server.maxParallel = Math.max(server.maxParallel, ++running);
    try {
      const size = request.body instanceof Blob ? request.body.size : 0;
      request.onProgress?.(size / 2);
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new UploadError('CANCELLED', 'cancelled'));
        if (request.signal.aborted) return abort();
        request.signal.addEventListener('abort', abort);
        setTimeout(resolve, latency);
      });
      // Real browsers count headers too, so report slightly more than the body.
      request.onProgress?.(size + 5);
      const forced = server.intercept?.(request);
      if (forced === 'network') throw new UploadError('NETWORK_ERROR', 'offline');
      if (forced) return respond(forced.status, forced.body ?? '', forced.headers);
      return await handle(request);
    } finally {
      if (isPut) running--;
    }
  };

  async function handle(request: TransportRequest) {
    const [, id, action, index] = new URL(request.url, 'http://x').pathname.slice(1).split('/');
    if (!id) {
      const { fileSize } = JSON.parse(request.body as string);
      const uploadId = `u${uploads.size + 1}`;
      uploads.set(uploadId, { size: fileSize, chunkSize, chunks: new Map(), done: false });
      return json(201, { uploadId, chunkSize, totalChunks: Math.ceil(fileSize / chunkSize) });
    }
    const upload = uploads.get(id);
    if (!upload) return json(404, { error: { code: 'UPLOAD_NOT_FOUND', message: 'gone' } });
    const totalChunks = Math.ceil(upload.size / upload.chunkSize);
    if (request.method === 'DELETE') {
      uploads.delete(id);
      return respond(204, '');
    }
    if (action === 'chunks') {
      upload.chunks.set(Number(index), await readBlob(request.body as Blob));
      return respond(204, '');
    }
    if (action === 'complete') {
      const missing = [...Array(totalChunks).keys()].filter((i) => !upload.chunks.has(i));
      if (missing.length) return json(409, { error: { code: 'MISSING_CHUNKS', message: 'm', missing } });
      upload.done = true;
      const text = [...Array(totalChunks).keys()].map((i) => upload.chunks.get(i)).join('');
      return json(200, { uploadId: id, result: text });
    }
    return json(200, {
      status: 'uploading',
      fileSize: upload.size,
      chunkSize: upload.chunkSize,
      totalChunks,
      receivedChunks: [...upload.chunks.keys()],
    });
  }
  return server;
}

function respond(status: number, body: string, headers: Record<string, string> = {}) {
  return { status, body, header: (name: string) => headers[name] ?? null };
}
const json = (status: number, body: unknown) => respond(status, JSON.stringify(body));

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });
}
