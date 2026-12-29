/**
 * Attachment policy constants — size caps, bulk-download caps,
 * orphan-reaper TTL, worker self-delete grace, reaper cadence.
 *
 * Customer-configurable **[C]** per architecture.md §12.2, pinned by
 * verification.md AC-398, AC-408, AC-411, AC-415.
 *
 * The caps and the self-delete grace are read by client and server, so
 * they are source constants (ARCHITECTURE.md § Configuration boundary).
 * The server-only reaper values may be overridden in
 * `src/server/config/env.ts`.
 */

export interface AttachmentConfig {
  /** Maximum sizeBytes of a single attachment original that is no video. [C] */
  perFileCapBytes: number;
  /**
   * Maximum sizeBytes of a single video: about a minute as it is encoded
   * (`attachmentPipeline.ts`). An export holds whole originals in memory, so
   * raising it takes a run of `npm run test:export-memory`. [C]
   */
  videoCapBytes: number;
  /**
   * Maximum sizeBytes of a single thumbnail blob. [C]
   *
   * The thumbnail pipeline (`src/config/attachmentPipeline.ts`) encodes a
   * 320 px-shortest-edge WebP at q=0.72 — real-world output sits in the
   * 3-30 KB range. Capping at 200 KB leaves an order of magnitude of
   * headroom for outliers (high-detail captures, browsers that ignore
   * the q parameter) while still keeping a thumbnail one decimal order
   * smaller than the per-file cap (1 MB). Without this separate cap a
   * client could declare a 1 MB "thumbnail" and obtain a signed PUT for
   * it — the original-side cap protects originals, not thumbs.
   */
  perThumbCapBytes: number;
  /** Maximum attachment count per bulk-fetch request (AC-415); a ZIP spans as many as it needs. [C] */
  bulkDownloadMaxFiles: number;
  /**
   * Maximum summed sizeBytes per bulk-fetch request (AC-415). Below the largest
   * cap above, a file of that size could not be downloaded in a ZIP. [C]
   */
  bulkDownloadMaxBytes: number;
  /** Pending-row age (minutes) past which the orphan reaper removes the row. [C] */
  orphanReaperTtlMinutes: number;
  /** Worker self-delete grace window (minutes) since upload. [C] */
  workerSelfDeleteGraceMinutes: number;
  /**
   * Hidden-reaper sweep cadence (minutes). Default 60 — the action it
   * takes is on a days-long window (`L`), so sub-hourly cadence is wasted. [C]
   */
  hiddenReaperIntervalMinutes: number;
  /**
   * Vollständiger Export pre-flight mobile-warning breakpoint (CSS px).
   * Below this viewport width the dialog renders a non-blocking
   * "intended for desktop" copy. UI-only [C]; no server companion.
   * (architecture.md §12.2.)
   */
  exportAllMobileWarningBreakpointPx: number;
}

/** [C] — defaults pinned by data-model.md §5.13 and architecture.md §12.2. */
export const ATTACHMENT_CONFIG: AttachmentConfig = {
  perFileCapBytes: 1 * 1024 * 1024,
  videoCapBytes: 20 * 1024 * 1024,
  perThumbCapBytes: 200 * 1024,
  bulkDownloadMaxFiles: 20,
  bulkDownloadMaxBytes: 20 * 1024 * 1024,
  orphanReaperTtlMinutes: 15,
  workerSelfDeleteGraceMinutes: 15,
  hiddenReaperIntervalMinutes: 60,
  exportAllMobileWarningBreakpointPx: 480,
};
