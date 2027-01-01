import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { APP_ROUTES } from './router';
import { applyBranding } from './styles/applyBranding';
import { startThemeRuntime } from './styles/themeRuntime';
import { initDebugConsole } from './initDebugConsole';
import { startClickShield } from './ui/common/clickShield';
import './index.css';

// Order matters: applyBranding populates --brand-accent-* so the theme
// cascade resolves accent tokens correctly on the same frame. Both run
// before React mount, so in practice the ordering is a same-frame nuance.
applyBranding();
startThemeRuntime();
initDebugConsole();
startClickShield();

// Eager Service Worker registration. The SW intercepts
// `/encrypted-storage/*` requests (ADR-0024) and must be active
// before the SPA renders any `<img src="/encrypted-storage/...">`.
// Push opt-in surfaces failure on click via `pushClient`; first paint
// must not block on SW readiness, so the promise is fire-and-forget.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((err) => {
    console.warn('SW registration failed:', err);
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={createBrowserRouter(APP_ROUTES)} />
  </StrictMode>,
);
