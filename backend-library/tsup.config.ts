import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', s3: 'src/storage/s3.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  splitting: true,
  clean: true,
  target: 'node20',
});
