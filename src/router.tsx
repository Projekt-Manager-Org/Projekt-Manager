/**
 * The one route of the data router, which `useBlocker` needs. The views are
 * the `<Routes>` inside `App`; the route table is `src/config/routes.ts`.
 */

import type { RouteObject } from 'react-router';
import { App } from './App';
import { CrashPage } from './ui/common/CrashPage';
import { LeaveGuard } from './ui/common/LeaveGuard';
import { OpenedPush } from './ui/common/OpenedPush';

export const APP_ROUTES: RouteObject[] = [
  {
    path: '*',
    element: (
      <>
        <LeaveGuard />
        <OpenedPush />
        <App />
      </>
    ),
    errorElement: <CrashPage />,
  },
];
