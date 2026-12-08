// The length header of an MP3 file at a constant bitrate: the `Info` frame LAME writes first, which tells a player how
// many frames of sound follow.
//
// Without it a player reckons the length from the file's size and its bitrate. That is right only when the frames
// average exactly that bitrate, which needs the padding byte LAME adds to some of them. Some editors (Sound Forge)
// write every frame without it: at 128 kbps and 44.1 kHz each frame is 417 bytes where the bitrate asks 417.96, so a
// player takes the sound for 0.23% shorter than it is, and a browser's seek lands 0.23% further on than it reports.
//
// The header written here holds the count of frames, the count of bytes and a table to seek by. It has no LAME fields:
// a player that reads it skips this frame and nothing else, so the sound starts on the same sample as before.
import { type ByteSource, type Bytes, concat, latin1, uint32be } from './bytes';
import { type Mp3Frame, readMp3Frame, readMp3Info } from './mp3-format';

/** The first frame at or after `from` that is followed by another frame. */
export function findMp3Frame(bytes: Uint8Array, from = 0): { at: number; frame: Mp3Frame } | null {
  for (let at = from; at + 4 <= bytes.length; at++) {
    const frame = readMp3Frame(bytes, at);
    if (!frame) continue;
    const next = at + frame.bytes;
    if (next + 4 > bytes.length || readMp3Frame(bytes, next)) return { at, frame };
  }
  return null;
}

const PIECE = 4 * 1024 * 1024;

/** Every whole frame from `start` to `end`, counted: how many there are and the bitrates they have. */
export function walkMp3Frames(source: ByteSource, start: number, end: number): { frames: number; bitrates: Set<number> } {
  const bitrates = new Set<number>();
  let frames = 0;
  let at = start;
  walk: while (at + 4 <= end) {
    const piece = source.read(at, Math.min(PIECE, end - at));
    let offset = 0;
    while (offset + 4 <= piece.length) {
      const next = readMp3Frame(piece, offset);
      if (!next) {
        offset++;
        continue;
      }
      // A frame the end of the file cuts short is not sound: a player drops it.
      if (at + offset + next.bytes > end) break walk;
      if (offset + next.bytes > piece.length) break;
      frames++;
      bitrates.add(next.bitrateKbps);
      offset += next.bytes;
    }
    if (offset === 0) break;
    at += offset;
  }
  return { frames, bitrates };
}

/** Room the header needs after the side information: its name, flags, two counts and the table. */
const HEADER_BYTES = 4 + 4 + 4 + 4 + 100;

/** The `Info` frame for `frames` frames of sound in `soundBytes` bytes, in the shape of `first`. Null when it would not fit. */
export function buildInfoFrame(first: Uint8Array, frames: number, soundBytes: number): Bytes | null {
  // The same version, bitrate, rate and channels as the sound; no checksum and no padding byte.
  const header = new Uint8Array([0xff, (first[1] ?? 0) | 0x01, (first[2] ?? 0) & ~0x02, first[3] ?? 0]);
  const frame = readMp3Frame(header, 0);
  if (!frame || frame.bytes < frame.dataStart + HEADER_BYTES) return null;
  const total = soundBytes + frame.bytes;
  // At a constant bitrate a point in time is the same share of the bytes.
  const table = Uint8Array.from({ length: 100 }, (_, percent) => Math.min(255, Math.floor((percent * 256) / 100)));
  const body = concat([latin1('Info'), uint32be(0x7), uint32be(frames), uint32be(total), table]);
  const out = new Uint8Array(frame.bytes);
  out.set(header, 0);
  out.set(body, frame.dataStart);
  return out;
}

/**
 * The length header an MP3 stream lacks, and where it goes: before its first frame. Null when the stream has a
 * header already, or its bitrate is not constant, or there is no sound in it. `start` and `end` bound the stream,
 * tags left out.
 */
export function missingLengthHeader(source: ByteSource, start: number, end: number): { at: number; frame: Bytes } | null {
  const head = source.read(start, Math.min(128 * 1024, end - start));
  const found = findMp3Frame(head);
  if (!found || readMp3Info(head.subarray(found.at, found.at + found.frame.bytes), found.frame)) return null;
  const { frames, bitrates } = walkMp3Frames(source, start + found.at, end);
  if (!frames || bitrates.size !== 1) return null;
  const frame = buildInfoFrame(head.subarray(found.at, found.at + 4), frames, end - start - found.at);
  return frame ? { at: start + found.at, frame } : null;
}
