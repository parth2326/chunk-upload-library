# chunk-upload-client

Uploads large files from the browser in parallel chunks, with retry, pause and resume, even after a page refresh. It has bindings for React 18+ and Angular 17+, and works without a framework. The server side is [`chunk-upload-express`](https://www.npmjs.com/package/chunk-upload-express).

```sh
npm install chunk-upload-client
```

## React

```tsx
import { useChunkUpload } from 'chunk-upload-client/react';

function Upload() {
  const { state, upload, pause, resume, cancel } = useChunkUpload({ endpoint: '/uploads' });
  return (
    <>
      <input type="file" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      <progress max={100} value={state.progress} />
      {state.status === 'uploading' && <button onClick={pause}>Pause</button>}
      {['paused', 'error'].includes(state.status) && <button onClick={resume}>Resume</button>}
    </>
  );
}
```

## Angular

```ts
// app.config.ts
import { provideChunkUpload } from 'chunk-upload-client/angular';

providers: [
  provideChunkUpload(() => {
    const auth = inject(AuthService);
    return {
      endpoint: '/uploads',
      headers: () => ({ Authorization: `Bearer ${auth.token()}` }),
    };
  }),
]
```

```ts
import { injectChunkUpload } from 'chunk-upload-client/angular';

@Component({
  selector: 'app-upload',
  template: `
    <input type="file" #input (change)="uploader.upload(input.files![0]!)" />
    <progress max="100" [value]="uploader.state().progress"></progress>
    <button (click)="uploader.pause()">Pause</button>
    <button (click)="uploader.resume()">Resume</button>
  `,
})
export class UploadComponent {
  uploader = injectChunkUpload();
}
```

`HttpClient` interceptors do not apply to uploads; use `headers` for tokens.

Both bindings handle one file at a time and pause it when the component goes away. For several files at once, use the plain API.

## Plain TypeScript

```ts
import { createUploader } from 'chunk-upload-client';

const uploader = createUploader({ endpoint: '/uploads', parallel: 3 });
const task = uploader.upload<{ fileId: string }>(file, { metadata: { folder: 'docs' } });

const unsubscribe = task.subscribe((state) => console.log(state.status, state.progress));
task.pause();
task.resume();

const { uploadId, result } = await task.done; // result comes from onComplete on the server
```

`state` has `status` (`idle`, `uploading`, `paused`, `completing`, `done`, `error`, `cancelled`), `progress` (0 to 100), `bytesSent`, `bytesTotal`, `speed` (bytes per second), `error` and `uploadId`.

## Options

| Option | Default | Meaning |
|---|---|---|
| `endpoint` | required | Where the server mounts the router |
| `chunkSize` | server's default | Preferred size in bytes; the server may adjust it |
| `parallel` | 3 | Chunks sent at the same time, per file |
| `retry` | `{ attempts: 5, baseDelayMs: 500, maxDelayMs: 30000 }` | `attempts` includes the first try |
| `timeoutMs` | 60,000 | Per chunk. Raise it, or use smaller chunks, for slow connections; 0 disables it |
| `resume` | `true` | Remember unfinished uploads in `localStorage` |
| `checksum` | `false` | Send a SHA-256 per chunk. Needs HTTPS or localhost |
| `headers` | none | Object or (async) function, called for every attempt |
| `withCredentials` | `false` | Send cookies to another origin |
| `transport`, `resumeStore` | XHR, `localStorage` | Replace the built-in parts |

## Good to know

- **Retry:** network errors, timeouts, 408, 425, 429, 5xx and checksum mismatches are retried. Other errors stop the upload. After an error, `resume()` tries again and keeps what was sent; read `task.done` again, because it is a new promise.
- **Resume after a refresh:** browsers cannot reopen a file by themselves, so the user must choose it again. It is recognised by endpoint, name, size and modification date, and keeps the `metadata` of the first attempt. If several users share a browser, pass a `resumeStore` that includes the user in its keys.
- **Cancel** deletes the chunks on the server. Once `status` is `completing`, the server may still finish the file.
