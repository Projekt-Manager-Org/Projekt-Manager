import fs from 'node:fs/promises';

const MB = 1_000_000;

/** Stays free, so that the live database can go on writing. */
const RESERVE_BYTES = 500_000_000;

export class NotEnoughSpaceError extends Error {
  constructor(
    readonly neededBytes: number,
    readonly freeBytes: number,
  ) {
    super(
      `needs ${Math.ceil(neededBytes / MB)} MB of free disk space, ` +
        `there are ${Math.floor(freeBytes / MB)} MB`,
    );
    this.name = 'NotEnoughSpaceError';
  }
}

/**
 * Refuses a job whose files would not leave `RESERVE_BYTES` free.
 * Everything that stages files on the server shares one disk with the live
 * database, and a full disk stops that database.
 */
export async function assertFreeSpace(dir: string, fileBytes: number): Promise<void> {
  const { bavail, bsize } = await fs.statfs(dir);
  const freeBytes = bavail * bsize;
  const neededBytes = fileBytes + RESERVE_BYTES;
  if (freeBytes < neededBytes) throw new NotEnoughSpaceError(neededBytes, freeBytes);
}
