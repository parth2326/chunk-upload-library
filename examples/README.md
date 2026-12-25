# Examples

Run these from the repository root, after `npm install` and `npm run build`.

Start the server in one terminal:

```sh
npm start -w example-server      # http://localhost:3000/uploads
```

Then start one of the apps in another:

```sh
npm run dev -w example-react     # http://localhost:5173
npm start -w example-angular     # http://localhost:4200
```

Both apps forward `/uploads` to the server, so no CORS setup is needed.

Uploaded files are saved in `examples/server/uploads-data/files/`, named by upload ID.

## Using S3

Set `S3_BUCKET` and your usual AWS region and credentials before starting the server.

```sh
# macOS, Linux, Git Bash
S3_BUCKET=my-bucket AWS_REGION=eu-west-1 npm start -w example-server
```

```powershell
# PowerShell
$env:S3_BUCKET = 'my-bucket'; $env:AWS_REGION = 'eu-west-1'; npm start -w example-server
```

The examples have no authentication. Do not expose them to the internet.
