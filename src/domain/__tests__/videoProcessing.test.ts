import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { expect, test } from 'vitest';
import { ATTACHMENT_CONFIG } from '@/config/attachmentConfig';
import { shrinkVideo } from '../videoProcessing';

/** A 1080p video with one packet a second; only its sizes and times are real. */
async function videoOf(seconds: number, bitrate: number): Promise<Blob> {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const source = new EncodedVideoPacketSource('vp9');
  output.addVideoTrack(source);
  await output.start();
  const data = new Uint8Array(bitrate / 8);
  for (let second = 0; second < seconds; second++) {
    await source.add(new EncodedPacket(data, 'key', second, 1), {
      decoderConfig: { codec: 'vp09.00.40.08', codedWidth: 1920, codedHeight: 1080 },
    });
  }
  await output.finalize();
  return new Blob([target.buffer!], { type: 'video/mp4' });
}

/** Seconds of picture that fill the cap at the configured 2.5 Mbit/s. */
const LONGEST = (ATTACHMENT_CONFIG.videoCapBytes * 8) / 2_500_000;

// Node has no video encoder: a conversion that starts here rejects.
test.each([
  ['above', 4_000_000, LONGEST + 2],
  ['below', 1_000_000, LONGEST * 2.5 + 2],
])(
  '#1531: a video too long for the cap, %s the configured bitrate, is not converted first',
  async (_, bitrate, seconds) => {
    const video = await videoOf(seconds, bitrate);

    expect(await shrinkVideo(video, new AbortController().signal, () => {})).toBe(video);
  },
);

test.each([
  ['above', 4_000_000, LONGEST - 2],
  ['below', 1_000_000, LONGEST * 2],
])(
  '#1531: a video that fits the cap once shrunk, %s the configured bitrate, is converted',
  async (_, bitrate, seconds) => {
    const video = await videoOf(seconds, bitrate);

    await expect(shrinkVideo(video, new AbortController().signal, () => {})).rejects.toThrow(
      'cannot be converted',
    );
  },
);
