/** The files an archive lacks, each with its project (ui/daten.md §8.11). */

import type { MissingFile } from '@/domain/dataExchange';
import styles from './MissingFiles.module.css';

export function MissingFiles({ heading, files }: { heading: string; files: MissingFile[] }) {
  if (files.length === 0) return null;
  return (
    <div className={styles.missing} data-testid="missing-files">
      <p className={styles.heading}>{heading}</p>
      <ul className={styles.list}>
        {files.map(({ fileName, project }, i) => (
          <li key={i}>
            {fileName} – {project}
          </li>
        ))}
      </ul>
    </div>
  );
}
