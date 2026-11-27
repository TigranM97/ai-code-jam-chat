import { useEffect, useState } from 'react';
import { Route, Routes } from 'react-router';
import type { HealthResponse } from '@chat/shared';

function Home() {
  const [health, setHealth] = useState<HealthResponse | 'error' | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => (r.ok ? (r.json() as Promise<HealthResponse>) : Promise.reject(r.status)))
      .then(setHealth)
      .catch(() => setHealth('error'));
  }, []);

  return (
    <main className="placeholder">
      <h1>Chat</h1>
      <p data-testid="server-status">
        Server: {health === null ? 'checking…' : health === 'error' ? 'unreachable' : health.status}
      </p>
    </main>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="*" element={<Home />} />
    </Routes>
  );
}
