// Uploads through the built example apps in a real browser.
// Usage: npm run e2e -- [react|angular]   (uses the installed Google Chrome)
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { chromium } from 'playwright';
import { createApp } from '../examples/server/app.js';

const MB = 1024 * 1024;
const SIZE = 200 * MB + 12_345;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const builds = { react: 'examples/react/dist', angular: 'examples/angular/dist/browser' };
const names = process.argv[2] ? [process.argv[2]] : Object.keys(builds);

const sha256 = async (path) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
};

const dir = await mkdtemp(join(tmpdir(), 'chunk-e2e-'));
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const source = join(dir, 'big.bin');
  const handle = await open(source, 'w');
  for (let left = SIZE; left > 0; left -= MB) await handle.write(randomBytes(Math.min(left, MB)));
  await handle.close();
  const expected = await sha256(source);

  for (const name of names) {
    const stored = [];
    const accepted = []; // chunk indexes answered with 204
    let starts = 0;
    let failures = 0;
    const app = createApp({
      dataDir: join(dir, name),
      before: [
        (req, res, next) => {
          if (req.method === 'POST' && req.path === '/uploads') starts++;
          if (req.method !== 'PUT') return next();
          if (Math.random() < 0.2) {
            failures++;
            if (Math.random() < 0.5) return req.socket.destroy();
            return res.status(503).end();
          }
          res.on('finish', () => {
            if (res.statusCode === 204) accepted.push(Number(req.path.split('/').pop()));
          });
          // Slow enough to interrupt the upload halfway.
          setTimeout(next, 60);
        },
      ],
      onComplete: (file) => void stored.push(file.location.path),
    });
    app.use(express.static(join(root, builds[name])));
    const server = await new Promise((done) => {
      const listening = app.listen(0, '127.0.0.1', () => done(listening));
    });

    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const percentAtLeast = (value) =>
      page.waitForFunction((v) => Number(document.querySelector('#percent').textContent) >= v, value);
    const status = (value) =>
      page.waitForFunction((v) => document.querySelector('#status').textContent === v, value, {
        timeout: 60_000,
      });

    await page.setInputFiles('input', source);
    await percentAtLeast(20);
    await page.getByRole('button', { name: 'Pause' }).click();
    await status('paused');
    await page.waitForTimeout(300);
    const whilePaused = accepted.length;
    await page.waitForTimeout(500);
    assert.equal(accepted.length, whilePaused, 'no chunks are sent while paused');
    await page.getByRole('button', { name: 'Resume' }).click();
    await percentAtLeast(50);

    await page.reload();
    await page.waitForTimeout(300);
    const beforeRefresh = new Set(accepted);
    const countBefore = accepted.length;
    assert.ok(beforeRefresh.size >= 15, 'chunks were stored before the refresh');
    await page.setInputFiles('input', source);
    await status('done');

    const resent = accepted.slice(countBefore).filter((index) => beforeRefresh.has(index));
    assert.deepEqual(resent, [], 'stored chunks are not sent again after a refresh');
    assert.equal(new Set(accepted).size, Math.ceil(SIZE / (5 * MB)));
    assert.equal(starts, 1, 'the refresh continued the same upload');
    assert.equal(stored.length, 1, 'onComplete ran once');
    assert.equal(await sha256(stored[0]), expected, 'the stored file is identical');
    assert.deepEqual(errors, []);
    assert.ok(failures > 0);
    console.log(
      `${name}: ok, ${beforeRefresh.size} chunks before refresh, ` +
        `${accepted.length - countBefore} after, ${failures} injected failures`,
    );
    await page.close();
    server.closeAllConnections();
    server.close();
  }
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
