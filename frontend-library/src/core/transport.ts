import { UploadError } from './errors.js';

export interface TransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: Blob | string;
  /** 0 means no timeout. */
  timeoutMs: number;
  withCredentials: boolean;
  signal: AbortSignal;
  onProgress?: (bytesSent: number) => void;
}

export interface TransportResponse {
  status: number;
  body: string;
  header(name: string): string | null;
}

/**
 * Sends one request. Resolves for every HTTP status and rejects with an
 * `UploadError` (`NETWORK_ERROR`, `TIMEOUT` or `CANCELLED`) otherwise.
 */
export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

/** Uses XMLHttpRequest because fetch does not report upload progress. */
export const xhrTransport: Transport = (request) =>
  new Promise((resolve, reject) => {
    const { signal, onProgress } = request;
    const cancelled = () => new UploadError('CANCELLED', 'Request was cancelled');
    if (signal.aborted) {
      reject(cancelled());
      return;
    }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);

    xhr.open(request.method, request.url);
    xhr.timeout = request.timeoutMs;
    xhr.withCredentials = request.withCredentials;
    for (const [name, value] of Object.entries(request.headers)) xhr.setRequestHeader(name, value);

    // Upload listeners force a CORS preflight, so add one only when needed.
    if (onProgress) xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () =>
      resolve({
        status: xhr.status,
        body: xhr.responseText,
        header: (name) => xhr.getResponseHeader(name),
      });
    xhr.onerror = () => reject(new UploadError('NETWORK_ERROR', 'Network request failed'));
    xhr.ontimeout = () => reject(new UploadError('TIMEOUT', 'Request timed out'));
    xhr.onabort = () => reject(cancelled());
    xhr.send(request.body ?? null);
  });
