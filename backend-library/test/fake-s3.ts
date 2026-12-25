import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { S3Client } from '@aws-sdk/client-s3';

interface StoredObject {
  body: Buffer;
  modified: Date;
  type?: string;
}

/** A small in-process S3 that the real AWS SDK talks to over HTTP. */
export async function startFakeS3({ enforceMinPart = true } = {}) {
  const objects = new Map<string, StoredObject>();
  const multiparts = new Map<string, { key: string; type?: string; parts: Map<number, Buffer> }>();
  const calls: string[] = [];
  const control = { failNextPart: false, dropCompleteResponse: false };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://s3');
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    const query = url.searchParams;
    const uploadId = query.get('uploadId');
    const xml = (status: number, body: string) =>
      res.writeHead(status, { 'content-type': 'application/xml' }).end(body);
    const fail = (status: number, code: string) =>
      xml(status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
    const etag = (body: Buffer) => `"${createHash('md5').update(body).digest('hex')}"`;

    let body: Buffer;
    try {
      body = await readBody(req);
    } catch {
      calls.push('Truncated');
      res.destroy();
      return;
    }

    if (req.method === 'POST' && query.has('uploads')) {
      calls.push('Create');
      const id = randomUUID();
      multiparts.set(id, { key, type: req.headers['content-type'], parts: new Map() });
      return xml(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (uploadId) {
      const multipart = multiparts.get(uploadId);
      if (!multipart) return fail(404, 'NoSuchUpload');
      if (req.method === 'PUT') {
        calls.push('UploadPart');
        if (control.failNextPart) {
          control.failNextPart = false;
          return fail(500, 'InternalError');
        }
        multipart.parts.set(Number(query.get('partNumber')), body);
        return res.writeHead(200, { etag: etag(body) }).end();
      }
      const parts = [...multipart.parts].sort(([a], [b]) => a - b);
      if (req.method === 'GET') {
        calls.push('ListParts');
        const rest = parts.filter(([n]) => n > Number(query.get('part-number-marker') ?? 0));
        const page = rest.slice(0, 1000);
        return xml(
          200,
          `<ListPartsResult><IsTruncated>${rest.length > 1000}</IsTruncated>` +
            `<NextPartNumberMarker>${page.at(-1)?.[0] ?? 0}</NextPartNumberMarker>` +
            page
              .map(([n, b]) => `<Part><PartNumber>${n}</PartNumber><ETag>${etag(b)}</ETag><Size>${b.length}</Size></Part>`)
              .join('') +
            `</ListPartsResult>`,
        );
      }
      if (req.method === 'POST') {
        calls.push('Complete');
        const listed = [...body.toString().matchAll(/<PartNumber>(\d+)</g)].map((m) => Number(m[1]));
        const chosen = listed.map((n) => multipart.parts.get(n)!);
        if (enforceMinPart && chosen.slice(0, -1).some((b) => b.length < 5 * 1024 * 1024)) {
          return fail(400, 'EntityTooSmall');
        }
        objects.set(key, { body: Buffer.concat(chosen), modified: new Date(), type: multipart.type });
        multiparts.delete(uploadId);
        if (control.dropCompleteResponse) {
          control.dropCompleteResponse = false;
          return fail(400, 'RequestTimeout');
        }
        return xml(200, `<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
      }
      calls.push('Abort');
      multiparts.delete(uploadId);
      return res.writeHead(204).end();
    }
    if (req.method === 'GET' && query.get('list-type') === '2') {
      const contents = [...objects].filter(([k]) => k.startsWith(query.get('prefix') ?? ''));
      return xml(
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated>${contents
          .map(([k, o]) => `<Contents><Key>${k}</Key><LastModified>${o.modified.toISOString()}</LastModified></Contents>`)
          .join('')}</ListBucketResult>`,
      );
    }
    if (req.method === 'PUT') {
      objects.set(key, { body, modified: new Date(), type: req.headers['content-type'] });
      return res.writeHead(200, { etag: etag(body) }).end();
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return res.writeHead(204).end();
    }
    const object = objects.get(key);
    if (!object) return req.method === 'HEAD' ? res.writeHead(404).end() : fail(404, 'NoSuchKey');
    res.writeHead(200, { 'content-length': object.body.length, etag: etag(object.body) });
    return res.end(req.method === 'HEAD' ? undefined : object.body);
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const client = new S3Client({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  return {
    client,
    objects,
    multiparts,
    calls,
    control,
    close: async () => {
      client.destroy();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const buffers: Buffer[] = [];
  for await (const data of req) buffers.push(data as Buffer);
  const raw = Buffer.concat(buffers);
  if (!req.headers['content-encoding']?.includes('aws-chunked')) return raw;
  const out: Buffer[] = [];
  for (let at = 0; ; ) {
    const lineEnd = raw.indexOf('\r\n', at);
    const size = parseInt(raw.subarray(at, lineEnd).toString(), 16);
    if (!size) break;
    out.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
  const decoded = Buffer.concat(out);
  if (decoded.length !== Number(req.headers['x-amz-decoded-content-length'])) {
    throw new Error('Truncated');
  }
  return decoded;
}
