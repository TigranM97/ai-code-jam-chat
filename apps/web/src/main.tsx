import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiRequestError } from './api';
import { App } from './App';
import { toast } from './toast';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
  queryCache: new QueryCache({
    // A first load that fails shows its own error in place. A background refresh that fails would
    // leave stale data on screen silently, so say so, but only when the server is unreachable or
    // broken: a 4xx here is an expected outcome (lost access, signed out) handled elsewhere.
    onError: (err, query) => {
      if (query.state.data === undefined) return;
      if (err instanceof ApiRequestError && err.status < 500) return;
      toast.error('Could not refresh data from the server. What you see may be out of date.', {
        key: 'refresh-failed',
      });
    },
  }),
});

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
