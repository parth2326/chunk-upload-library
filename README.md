# Chunked file upload

Upload large files in parallel chunks, with retry, pause and resume (even after a page refresh), to an Express server that stores them on disk or in S3.

| Folder | Package | Purpose |
|---|---|---|
| [backend-library](backend-library/README.md) | `chunk-upload-express` | Express middleware; stores to disk or S3 |
| [frontend-library](frontend-library/README.md) | `chunk-upload-client` | Browser uploader with React and Angular bindings |
| [examples](examples/README.md) | not published | Express server, React app, Angular app |
| `e2e/` | not published | Browser test of the example apps |

## How it works

1. The browser asks the server to start an upload and gets an ID and a chunk size.
2. It sends the chunks in parallel. A failed chunk is retried on its own.
3. When all chunks are stored, it calls `complete`. The server joins them and runs your `onComplete` function.

The HTTP API is described in the [backend README](backend-library/README.md#http-api).

## Develop

You need Node.js 24 (see `.nvmrc`). The published backend package itself supports Node 20+.

```sh
npm install
npm run build        # both libraries; do this before the examples
npm test
npm run typecheck
```

The browser test also needs Google Chrome:

```sh
npm run build:examples
npm run e2e
```

To run the example apps, see [examples/README.md](examples/README.md).

## Publish

The two packages are versioned and published separately.

```sh
npm login
npm version patch -w chunk-upload-express    # skip for the first release
npm publish -w chunk-upload-express
npm publish -w chunk-upload-client
```

Publishing runs the type check, tests and build first.

## License

MIT
