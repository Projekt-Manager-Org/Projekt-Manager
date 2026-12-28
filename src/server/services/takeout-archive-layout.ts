/**
 * The export archive's entries and names (data-model.md §5.8), shared by the
 * export builder and the importer.
 */

import { splitFileName, validateMime } from '../../domain/attachments.js';
import { createDistinctNamer } from '../../domain/filename.js';

export const OVERVIEW_PATH = 'Übersicht.html';
export const DATA_PATH = 'Technik/data.json';
export const MANIFEST_PATH = 'Technik/manifest.json';
const PROJECTS_FOLDER = 'Projekte';

export const MANIFEST_VERSION = 2;

export interface ManifestFileEntry {
  zipPath: string;
  sizeBytes: number;
  sha256: string;
  attachmentId?: string;
}

/** An attachment that is not in the archive (AC-907). */
export interface MissingAttachment {
  attachmentId: string;
  projectId: string;
  fileName: string;
}

export interface Manifest {
  manifestVersion: number;
  /** The commit the exporting application was built from; `null` when unknown. */
  appVersion: string | null;
  exportedAt: string;
  totalFiles: number;
  totalBytes: number;
  files: ManifestFileEntry[];
  missing: MissingAttachment[];
}

// `Projekte/` + folder + `/` + stem + extension stays within the 140
// characters of §5.8, with room for a ` (2)` on the folder and a ` (999)`
// on the file.
const FOLDER_MAX = 50;
const STEM_MAX = 58;
const RESERVED_ON_WINDOWS = /^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i;

/** `raw` as a name Windows accepts, at most `max` characters long. */
function windowsName(raw: string, max: number): string {
  const name = raw
    .normalize('NFC')
    // Direction controls: they can make `exe.pdf` read as `fdp.exe`.
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    // The cut can halve a character outside the BMP.
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/[ .]+$/, '');
  return (name || '_').replace(RESERVED_ON_WINDOWS, '_$1');
}

/**
 * Hands out the paths of one archive: per call, a path for one more file in
 * the project's folder.
 */
export function createArchivePaths(): (
  project: { id: string; number: string; title: string },
  file: { fileName: string; mimeType: string },
) => string {
  const distinctFolder = createDistinctNamer();
  const folders = new Map<string, { path: string; distinctFile: (name: string) => string }>();

  return ({ id, number, title }, { fileName, mimeType }) => {
    let folder = folders.get(id);
    if (!folder) {
      const name = distinctFolder(windowsName(`${number} ${title}`, FOLDER_MAX));
      folder = { path: `${PROJECTS_FOLDER}/${name}`, distinctFile: createDistinctNamer() };
      folders.set(id, folder);
    }
    // By its type: a double click must not run what a user named `.html`.
    const [stem, extension] = splitFileName(fileName, validateMime(mimeType));
    return `${folder.path}/${folder.distinctFile(windowsName(stem, STEM_MAX) + extension)}`;
  };
}
