/**
 * Client-side attachment pipeline parameters.
 *
 * The photo encoding parameters are `[C]` per
 * [architecture.md §12.2](../../docs/spec/architecture.md#122-company-configurable-settings),
 * read by `src/domain/imagePipeline.ts` and the server thumbnail path.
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
  /**
   * Pre-pipeline raw-input cap (bytes). Filters obvious mispicks
   * (multi-GB uploads, RAW DNGs, video files) before any decode work
   * runs. Sized for the worst credible phone JPEG: a 200 MP Galaxy Sxx
   * Ultra at maximum detail can emit ~25 MB; 50 MP Pixel/Samsung
   * captures are typically 10–15 MB. 30 MB leaves ~20% headroom for
   * outliers while still catching anything that could never compress
   * under the server cap.
   *
   * NOT coupled to `ATTACHMENT_CONFIG.perFileCapBytes` — the raw cap is "is this a
   * plausible photo source", the per-file cap is "what does the server
   * presigned-policy accept". Different concepts; tying them together
   * would silently break ordinary phone uploads if the output cap is
   * ever tightened. [C]
   */
  rawInputCapBytes: number;
}

/** [C] — customer-configurable; see module docstring for rationale. */
export const ATTACHMENT_PIPELINE: AttachmentPipelineConfig = {
  imageMaxDimension: 2560,
  imageQuality: 0.82,
  thumbnailMaxDimension: 320,
  thumbnailQuality: 0.72,
  rawInputCapBytes: 30 * 1024 * 1024,
};
