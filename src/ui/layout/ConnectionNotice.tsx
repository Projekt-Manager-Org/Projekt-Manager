/** Says on every view that the app has lost the server, and since when (AC-969). */

import { useEffect, useState } from 'react';
import { STRINGS } from '@/config/strings';
import { calendarDateDE, formatMessageTimeDE, formatTimeDE } from '@/domain/dateFormat';
import { useConnectionStore } from '@/state/connectionStore';
import styles from './ConnectionNotice.module.css';

const MINUTE_MS = 60_000;

export function ConnectionNotice() {
  const lostSince = useConnectionStore((s) => s.lostSince);
  return lostSince === null ? null : <Notice since={new Date(lostSince)} />;
}

function Notice({ since }: { since: Date }) {
  // After midnight the time needs its date.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);

  const isToday = calendarDateDE(since) === calendarDateDE(now);
  return (
    <p className={styles.notice} role="status" data-testid="connection-notice">
      {STRINGS.ui.notConnected((isToday ? formatTimeDE : formatMessageTimeDE)(since.toISOString()))}
    </p>
  );
}
