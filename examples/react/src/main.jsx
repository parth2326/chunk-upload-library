import { useChunkUpload } from 'chunk-upload-client/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  const { state, upload, pause, resume, cancel } = useChunkUpload({
    endpoint: '/uploads',
    parallel: 3,
  });
  const choose = (event) => {
    const file = event.target.files[0];
    if (file) upload(file);
  };
  return (
    <main>
      <h1>React upload</h1>
      <label>
        File <input type="file" onChange={choose} />
      </label>
      <p>
        <progress max="100" value={state.progress} />{' '}
        <span id="status">{state.status}</span> <span id="percent">{state.progress.toFixed(0)}</span>%,{' '}
        {(state.speed / 1024 / 1024).toFixed(1)} MB/s
      </p>
      {state.error && <p role="alert">{state.error.message}</p>}
      <button onClick={pause} disabled={state.status !== 'uploading'}>Pause</button>
      <button onClick={resume} disabled={!['paused', 'error'].includes(state.status)}>Resume</button>
      <button onClick={cancel} disabled={!['uploading', 'paused', 'error'].includes(state.status)}>
        Cancel
      </button>
    </main>
  );
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
