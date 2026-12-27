/**
 * The one route of the data router, which `useBlocker` needs. The views are
 * the `<Routes>` inside `App`; the route table is `src/config/routes.ts`.
 */

import type { RouteObject } from 'react-router';
import { App } from './App';
import { CrashPage } from './ui/common/CrashPage';

export const APP_ROUTES: RouteObject[] = [
  { path: '*', element: <App />, errorElement: <CrashPage /> },
];
