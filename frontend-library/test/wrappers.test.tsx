import '@angular/compiler';
import {
  createEnvironmentInjector,
  createPlatformFactory,
  EnvironmentInjector,
  platformCore,
  runInInjectionContext,
} from '@angular/core';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it } from 'vitest';
import { injectChunkUpload, provideChunkUpload } from '../src/angular/index.js';
import { useChunkUpload, type UseChunkUpload } from '../src/react/index.js';
import { createFakeServer } from './fake-server.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const file = () => new File(['x'.repeat(100)], 'a.txt', { lastModified: 1 });
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
beforeEach(() => localStorage.clear());

it('React: renders progress, and pauses resumably on unmount', async () => {
  const server = createFakeServer({ latency: 15 });
  let hook!: UseChunkUpload;
  function App() {
    hook = useChunkUpload({ endpoint: '/uploads', parallel: 1, transport: server.transport });
    return <p>{`${hook.state.status} ${Math.round(hook.state.progress)}`}</p>;
  }
  const element = document.createElement('div');
  const mount = async () => {
    const root = createRoot(element);
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    return root;
  };

  let root = await mount();
  expect(element.textContent).toBe('idle 0');
  await act(async () => {
    hook.upload(file());
    await wait(80);
  });
  expect(element.textContent).toMatch(/^uploading [1-9]/);
  await act(async () => root.unmount());
  const count = server.requests.length;
  await wait(50);
  expect(server.requests.length).toBe(count);

  root = await mount();
  await act(async () => {
    expect((await hook.upload(file()).done).uploadId).toBe('u1');
  });
  expect(element.textContent).toBe('done 100');
  await act(async () => root.unmount());
});

it('Angular: exposes a signal, and pauses resumably on destroy', async () => {
  const server = createFakeServer({ latency: 15 });
  const platform = createPlatformFactory(platformCore, 'test', [])();
  const parent = platform.injector as EnvironmentInjector;
  const createScope = () =>
    createEnvironmentInjector(
      [provideChunkUpload(() => ({ endpoint: '/uploads', transport: server.transport }))],
      parent,
    );

  const first = createScope();
  const upload = runInInjectionContext(first, () => injectChunkUpload({ parallel: 1 }));
  expect(upload.state().status).toBe('idle');
  upload.upload(file());
  await wait(80);
  expect(upload.state()).toMatchObject({ status: 'uploading' });
  expect(upload.state().progress).toBeGreaterThan(0);
  expect(server.maxParallel).toBe(1);
  first.destroy();
  const count = server.requests.length;
  await wait(50);
  expect(server.requests.length).toBe(count);

  const second = createScope();
  const again = runInInjectionContext(second, () => injectChunkUpload());
  expect((await again.upload(file()).done).uploadId).toBe('u1');
  expect(again.state().status).toBe('done');
  second.destroy();
  platform.destroy();
});
