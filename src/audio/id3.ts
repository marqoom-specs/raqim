// Reads and writes the tag at the start of an MP3 file (ID3v2.3).
//
// Every text is written as UTF-16 with a byte order mark, the form that old
// and new players alike read Arabic from. Markers an audio editor left in the
// file (GEOB frames, as Sound Forge writes) are kept, and so is every frame of
// sound. A file at a constant bitrate with no length header is given one.
import type { FileTags } from '../standard/tags';
import { ascii, type ByteSource, type Bytes, bytesSource, concat, latin1, readSynchsafe, readUint32be, synchsafe, uint32be } from './bytes';
import { missingLengthHeader } from './length-header';
import { ID3V1_SIZE, id3v2Size, isId3v1 } from './mp3-format';

const UTF16 = 1;
const LATIN1 = 0;
const FRONT_COVER = 3;
/** Room left after the tag, so a later change to it does not move the sound. */
const PADDING = 2048;
/** Frames of the old tag that are kept as they are. */
const KEPT_FRAMES = ['GEOB'];

function utf16(text: string): Bytes {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    out[2 + index * 2] = unit & 0xff;
    out[3 + index * 2] = unit >> 8;
  }
  return out;
}

const frame = (id: string, ...parts: Uint8Array[]): Bytes => {
  const body = concat(parts);
  return concat([latin1(id), uint32be(body.length), new Uint8Array(2), body]);
};
const textFrame = (id: string, text: string): Bytes => frame(id, new Uint8Array([UTF16]), utf16(text));
const UTF16_END = new Uint8Array([0, 0]);

/** The whole tag, header to padding. `kept` are frames carried over from the file's old tag. */
export function buildId3(tags: FileTags, kept: readonly Bytes[] = []): Bytes {
  const frames: Bytes[] = [textFrame('TIT2', tags.title), textFrame('TRCK', `${tags.track}/${tags.trackTotal}`)];
  if (tags.artist) frames.push(textFrame('TPE1', tags.artist), textFrame('TPE2', tags.artist));
  if (tags.album) frames.push(textFrame('TALB', tags.album));
  if (tags.publisher) {
    frames.push(textFrame('TCOM', tags.publisher), textFrame('TPUB', tags.publisher), textFrame('TCOP', tags.publisher));
  }
  if (tags.year) frames.push(textFrame('TYER', tags.year));
  if (tags.genre) frames.push(textFrame('TCON', tags.genre));
  if (tags.comment) {
    frames.push(frame('COMM', new Uint8Array([UTF16]), latin1('ara'), utf16(''), UTF16_END, utf16(tags.comment)));
  }
  if (tags.link) {
    frames.push(frame('WXXX', new Uint8Array([UTF16]), utf16(''), UTF16_END, latin1(tags.link)), frame('WOAS', latin1(tags.link)));
  }
  if (tags.cover) {
    frames.push(frame('APIC', new Uint8Array([LATIN1]), latin1('image/jpeg'), new Uint8Array([0, FRONT_COVER, 0]), tags.cover.bytes));
  }

  const body = concat([...frames, ...kept, new Uint8Array(PADDING)]);
  return concat([latin1('ID3'), new Uint8Array([3, 0, 0]), synchsafe(body.length), body]);
}

export interface OldTag {
  /** Where the sound starts: the size of the tag, 0 when the file has none. */
  size: number;
  /** The frames to carry into a new tag, each whole, in the form ID3v2.3 writes. */
  kept: Bytes[];
}

/** Reads the frames worth keeping from a tag. `tag` is the whole tag, from its first byte. */
export function readOldTag(tag: Uint8Array): OldTag {
  const size = id3v2Size(tag);
  if (!size) return { size: 0, kept: [] };

  const version = tag[3] ?? 0;
  const flags = tag[5] ?? 0;
  const kept: Bytes[] = [];
  // A tag that was unsynchronised as a whole would need undoing first; such tags are rare and their frames are let go.
  if ((version === 3 || version === 4) && !(flags & 0x80)) {
    const end = Math.min(tag.length, 10 + readSynchsafe(tag, 6));
    let at = 10;
    if (flags & 0x40) at += version === 4 ? readSynchsafe(tag, 10) : readUint32be(tag, 10) + 4;

    while (at + 10 <= end && tag[at] !== 0) {
      const id = ascii(tag, at, 4);
      const bodySize = version === 4 ? readSynchsafe(tag, at + 4) : readUint32be(tag, at + 4);
      const formatFlags = tag[at + 9] ?? 0;
      if (bodySize <= 0 || at + 10 + bodySize > end) break;
      // A frame that is compressed, encrypted or unsynchronised cannot be carried over byte for byte.
      if (KEPT_FRAMES.includes(id) && formatFlags === 0) kept.push(frame(id, tag.subarray(at + 10, at + 10 + bodySize)));
      at += 10 + bodySize;
    }
  }
  return { size, kept };
}

/**
 * The parts of the same file with new tags: the new tag, then the old file's
 * sound, every frame of it as it was. A sound at a constant bitrate that does
 * not say how many frames it holds gets the header that says so, before its
 * first frame (see `length-header.ts`). `source` reads `file`.
 */
export function retaggedParts(source: ByteSource, file: Blob, tags: FileTags): BlobPart[] {
  const tagSize = Math.min(id3v2Size(source.read(0, 10)), file.size);
  const kept = tagSize ? readOldTag(source.read(0, tagSize)).kept : [];
  const tail = file.size >= ID3V1_SIZE ? source.read(file.size - ID3V1_SIZE, 3) : new Uint8Array(0);
  const end = isId3v1(tail) ? file.size - ID3V1_SIZE : file.size;
  const start = Math.min(tagSize, end);
  const header = missingLengthHeader(source, start, end);
  const sound = header ? [file.slice(start, header.at), header.frame, file.slice(header.at, end)] : [file.slice(start, end)];
  return [buildId3(tags, kept), ...sound];
}

/** The same file with new tags, read whole: for a test, or a page with no worker. */
export async function retagMp3(file: Blob, tags: FileTags): Promise<Blob> {
  const source = bytesSource(new Uint8Array(await file.arrayBuffer()));
  return new Blob(retaggedParts(source, file, tags), { type: 'audio/mpeg' });
}
