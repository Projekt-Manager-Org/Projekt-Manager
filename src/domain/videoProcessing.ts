/**
 * A picked video's re-encode (AC-918) and thumbnail frame. Loaded on demand
 * (`attachmentStore.ts`): Mediabunny is a large library that most visits never need.
 */

import {
  BlobSource,
  BufferTarget,
  CanvasSink,
  Conversion,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  Quality,
  QTFF,
} from 'mediabunny';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { ATTACHMENT_PIPELINE } from '@/config/attachmentPipeline';
import { encodeWebp } from './imagePipeline';

/** The frame nearest the start that is past a fade-in or black first frame. */
const THUMBNAIL_SEEK_SECONDS = 0.1;

/**
 * Rejects when the video cannot be re-encoded with its picture and sound, or `signal` aborts.
 * `onProgress` gets the share done, 0 to 1.
 */
export async function shrinkVideo(
  file: Blob,
  signal: AbortSignal,
  onProgress: (share: number) => void,
): Promise<Blob> {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
  try {
    return await convert(input, file, signal, onProgress);
  } finally {
    input.dispose();
  }
}

/**
 * A WebP frame from the start of the video, at most `thumbnailMaxDimension` on
 * its longest edge. Decoded with WebCodecs through Mediabunny rather than an
 * `<video>` element: Android Chrome does not paint a detached `<video>` to a
 * canvas, which left a transparent thumbnail.
 */
export async function encodeVideoThumbnail(file: Blob, signal: AbortSignal): Promise<Blob | null> {
  if (signal.aborted) throw new Error('thumbnail aborted');
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('thumbnail aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([extractThumbnail(input), aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    // Disposes the demuxer and closes the decoder still running on abort.
    input.dispose();
  }
}

async function extractThumbnail(input: Input): Promise<Blob | null> {
  const track = await input.getPrimaryVideoTrack();
  if (!track || !(await track.canDecode())) throw new Error('video has no decodable picture');
  const [width, height] = [await track.getDisplayWidth(), await track.getDisplayHeight()];
  if (width === 0 || height === 0) throw new Error('video has no picture');

  const maxDimension = ATTACHMENT_PIPELINE.thumbnailMaxDimension;
  const targetWidth = Math.max(1, Math.round(Math.min(width, maxDimension)));
  const targetHeight = Math.max(1, Math.round(Math.min(height, maxDimension)));
  const sink = new CanvasSink(track, {
    ...(width >= height ? { width: targetWidth } : { height: targetHeight }),
  });
  const duration = await track.computeDuration();
  const timestamp = Math.min(THUMBNAIL_SEEK_SECONDS, duration / 2 || 0);
  const frame = (await sink.getCanvas(timestamp)) ?? (await firstFrame(sink));
  if (!frame) throw new Error('video has no frame');
  const { canvas } = frame;
  return await encodeWebp(
    canvas,
    canvas.width,
    canvas.height,
    ATTACHMENT_PIPELINE.thumbnailMaxDimension,
    ATTACHMENT_PIPELINE.thumbnailQuality,
  );
}

async function firstFrame(sink: CanvasSink) {
  for await (const frame of sink.canvases()) return frame;
  return null;
}

async function convert(
  input: Input,
  file: Blob,
  signal: AbortSignal,
  onProgress: (share: number) => void,
): Promise<Blob> {
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('no video track');
  const [width, height] = [await track.getDisplayWidth(), await track.getDisplayHeight()];
  const { videoShorterEdge, videoBitrate } = ATTACHMENT_PIPELINE;
  const { averageBitrate } = await track.computePacketStats();
  // A clip from a messenger, say: encoding it again would only cost quality.
  const isSmallEnough =
    Math.min(width, height) <= videoShorterEdge && averageBitrate <= videoBitrate;
  if (isSmallEnough && (await track.getCodec()) === 'avc') return file;

  // Above its own bitrate, a video would only grow. Encoders take whole numbers only.
  const bitrate = Math.ceil(Math.min(averageBitrate, videoBitrate));
  // Too long for the cap at that bitrate: as picked, it is over the cap as well and
  // refused (AC-831). Converting it first can take a phone three times its length.
  const shrunkBytes = (bitrate * (await track.computeDuration())) / 8;
  if (shrunkBytes > ATTACHMENT_CONFIG.videoCapBytes) return file;

  const shorterEdge = Math.min(width, height, videoShorterEdge);
  // The conversion copies every tag but this one (AC-919).
  const { creationTime } = await input.getMetadataTags();

  const target = new BufferTarget();
  const conversion = await Conversion.init({
    input,
    output: new Output({
      // `udta` is where phones write the position.
      format: new Mp4OutputFormat({ fastStart: 'in-memory', metadataFormat: 'udta' }),
      target,
    }),
    tracks: 'primary',
    video: {
      ...(width >= height ? { height: shorterEdge } : { width: shorterEdge }),
      codec: 'avc',
      quality: new Quality({ bitrate }),
      forceTranscode: true,
    },
    tags: (tags) => ({ ...tags, creationTime: creationTime ?? null }),
    showWarnings: false,
  });
  // A track without a decoder or encoder is left out, and the rest still counts as valid.
  if (!conversion.isValid || conversion.discardedTracks.length > 0) {
    const reasons = conversion.discardedTracks.map((d) => `${d.track.type}: ${d.reason}`);
    throw new Error(`cannot be converted (${reasons.join(', ')})`);
  }

  const cancel = () => void conversion.cancel();
  signal.addEventListener('abort', cancel);
  try {
    if (signal.aborted) throw new Error('aborted');
    conversion.onProgress = onProgress;
    await conversion.execute();
  } finally {
    signal.removeEventListener('abort', cancel);
  }

  return new Blob([target.buffer!], { type: 'video/mp4' });
}
