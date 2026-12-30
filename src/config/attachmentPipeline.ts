/**
 * Client-side attachment pipeline parameters.
 *
 * The encoding parameters are `[C]` per
 * [architecture.md §12.2](../../docs/spec/architecture.md#122-company-configurable-settings),
 * read by `src/domain/imagePipeline.ts` and `videoProcessing.ts`.
 * Longest edge and quality are calibrated so a worker phone photo fits
 * well within the per-file cap (`ATTACHMENT_CONFIG.perFileCapBytes`)
 * with EXIF (including GPS) preserved. The caps themselves live in
 * `attachmentConfig.ts`, shared with the server.
 *
 * Layer note: this module sits in the config layer (eslint CONFIG_BANNED).
 * It exports plain values — no domain imports — so the domain pipeline
 * imports these constants freely.
 */

export interface AttachmentPipelineConfig {
  /** Longest edge (pixels) applied to the re-encoded original. [C] */
  imageMaxDimension: number;
  /** JPEG / WebP quality (0..1) applied to the re-encoded original. [C] */
  imageQuality: number;
  /** Longest edge (pixels) applied to the WebP thumbnail. [C] */
  thumbnailMaxDimension: number;
  /** WebP quality (0..1) applied to the thumbnail. [C] */
  thumbnailQuality: number;
  /** Shorter edge (pixels) a video is shrunk to. [C] */
  videoShorterEdge: number;
  /** Bits per second aimed for in a shrunk video's picture; encoders can overshoot. [C] */
  videoBitrate: number;
}

/** [C] — customer-configurable; see module docstring for rationale. */
export const ATTACHMENT_PIPELINE: AttachmentPipelineConfig = {
  imageMaxDimension: 2560,
  imageQuality: 0.82,
  thumbnailMaxDimension: 320,
  thumbnailQuality: 0.72,
  videoShorterEdge: 720,
  videoBitrate: 2_500_000,
};
