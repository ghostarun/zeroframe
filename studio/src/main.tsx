import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';

const isStreamOverlay = (() => {
  try {
    const params = new URLSearchParams(window.location.search);
    return (
      params.get('view') === 'stream-overlay' ||
      window.location.pathname.replace(/\/+$/, '') === '/stream-overlay'
    );
  } catch {
    return false;
  }
})();

if (isStreamOverlay) {
  // OBS Browser Source entry: loads ONLY the transparent overlay chunk — zero Studio UI/CSS loaded!
  const LazyStreamOverlay = lazy(() => import('./stream/StreamOverlayView'));
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary scope="Stream Overlay">
        <Suspense fallback={null}>
          <LazyStreamOverlay />
        </Suspense>
      </ErrorBoundary>
    </StrictMode>,
  );
} else {
  // Standard Clip Studio entry: Stream Extension chunks stay 100% unloaded until explicitly enabled!
  void import('./App').then(({ App }) => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <ErrorBoundary scope="ZeroFrame Studio">
          <App />
        </ErrorBoundary>
      </StrictMode>,
    );
  });
}
