import { createApp } from './app.js';

// Set S3_BUCKET (plus the usual AWS_* variables) to store in S3 instead of disk.
const app = createApp({ dataDir: 'uploads-data', s3Bucket: process.env.S3_BUCKET });
app.listen(3000, () => console.log('Upload server on http://localhost:3000/uploads'));
