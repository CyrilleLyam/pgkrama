import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { setBackend } from './api/backend';
import './styles.css';

const insideTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function start() {
  if (insideTauri) {
    const { tauriBackend } = await import('./api/tauri');
    setBackend(tauriBackend());
  } else if (import.meta.env.DEV) {
    const bridge = new URLSearchParams(window.location.search).get('bridge');
    if (bridge) {
      const { httpBackend } = await import('./api/http');
      setBackend(httpBackend(bridge));
    } else {
      const { mockBackend } = await import('./api/mock');
      setBackend(mockBackend());
    }
  } else {
    document.getElementById('root')!.textContent = 'pgkrama needs its desktop shell. Open the app instead of this page.';
    return;
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
