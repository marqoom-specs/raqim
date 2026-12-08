// Measures an audio file: its format, and the bitrate, length and shape of its sound.
//
// The standard asks that these be measured from the file, never read from a
// name or a folder. Only the head and the tail of a file are read, so a folder
// of 114 files is measured in a moment.
import { ascii, type ByteSource, type Bytes, readUint32be, readUint64be } from './bytes';
import { findMp3Frame } from './length-header';
import { ID3V1_SIZE, id3v2Size, isId3v1, readMp3Frame, readMp3Info } from './mp3-format';
import { readWavLayout } from './wav';

export type AudioFormat = 'mp3' | 'm4a' | 'wav' | 'flac' | 'opus' | 'ogg' | 'aac' | 'other';

export interface AudioFacts {
  format: AudioFormat;
  sizeBytes: number;
  /** The average bitrate of the sound alone, in kilobits per second. Null when it could not be measured. */
  bitrateKbps: number | null;
  /** For MP3: whether every frame has the same bitrate. Null for the other formats. */
  constantBitrate: boolean | null;
  /**
   * For MP3: whether the file says how many frames it holds (a Xing, Info or VBRI header). Without it a player
   * reckons the length from the size, and seeks by it. Null for the other formats.
   */
  lengthHeader: boolean | null;
  /**
   * For an MP3 at a constant bitrate with no length header: whether its size and bitrate give its real length, which
   * is how a player reckons it. They do not when the frames are not padded to the bitrate. Null for every other file.
   */
  sizeTellsLength: boolean | null;
  durationMs: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  /** True when nothing of the recording was lost to compression: WAV, FLAC, ALAC. */
  lossless: boolean;
}

const EXTENSIONS: Record<string, AudioFormat> = {
  mp3: 'mp3',
  m4a: 'm4a',
  mp4: 'm4a',
  wav: 'wav',
  wave: 'wav',
  flac: 'flac',
  opus: 'opus',
  ogg: 'ogg',
  oga: 'ogg',
  aac: 'aac',
};

/** The extensions Raqim lists as audio when it reads a folder. */
export const AUDIO_FILE = /\.(mp3|m4a|wav|wave|flac|opus|ogg|oga|aac|wma)$/i;

export function formatFromName(fileName: string): AudioFormat {
  const extension = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? '';
  return EXTENSIONS[extension] ?? 'other';
}

const read = async (file: Blob, start: number, length: number): Promise<Bytes> =>
  new Uint8Array(await file.slice(Math.max(0, start), Math.min(file.size, start + length)).arrayBuffer());

const unknown = (format: AudioFormat, file: Blob): AudioFacts => ({
  format,
  sizeBytes: file.size,
  bitrateKbps: null,
  constantBitrate: null,
  lengthHeader: null,
  sizeTellsLength: null,
  durationMs: null,
  sampleRateHz: null,
  channels: null,
  lossless: false,
});

const kbps = (bytes: number, seconds: number): number | null => (seconds > 0 ? Math.round((bytes * 8) / seconds / 1000) : null);

// --- MP3 -------------------------------------------------------------------

async function probeMp3(file: Blob): Promise<AudioFacts> {
  const start = id3v2Size(await read(file, 0, 10));
  const tail = file.size >= ID3V1_SIZE ? await read(file, file.size - ID3V1_SIZE, 3) : new Uint8Array(0);
  const end = isId3v1(tail) ? file.size - ID3V1_SIZE : file.size;

  const head = await read(file, start, 128 * 1024);
  const found = findMp3Frame(head);
  if (!found) return unknown('mp3', file);
  const { frame } = found;
  const soundStart = start + found.at;
  const info = readMp3Info(head.subarray(found.at, found.at + frame.bytes), frame);
  const shape = { format: 'mp3' as const, sizeBytes: file.size, sampleRateHz: frame.sampleRate, channels: frame.channels, lossless: false };
  const seconds = (frames: number) => frames / frame.sampleRate;

  if (info?.frames) {
    const sound = info.frames * frame.samples;
    const played = info.delay != null && info.padding != null ? Math.max(0, sound - info.delay - info.padding) : sound;
    const constant = info.kind === 'Info';
    return {
      ...shape,
      constantBitrate: constant,
      lengthHeader: true,
      sizeTellsLength: null,
      // The first frame holds the header, not sound.
      bitrateKbps: constant ? frame.bitrateKbps : kbps((info.bytes ?? end - soundStart) - frame.bytes, seconds(sound)),
      durationMs: Math.round(seconds(played) * 1000),
    };
  }

  // No header: the frames at hand say whether the bitrate is constant, and how many bytes a frame takes.
  const bitrates = new Set<number>();
  let measured = 0;
  let measuredBytes = 0;
  for (let at = found.at; at + 4 <= head.length && measured < 200; measured++) {
    const next = readMp3Frame(head, at);
    if (!next || at + next.bytes > head.length) break;
    bitrates.add(next.bitrateKbps);
    measuredBytes += next.bytes;
    at += next.bytes;
  }
  if (bitrates.size <= 1 && info?.kind !== 'Xing' && info?.kind !== 'VBRI') {
    // An encoder that pads its frames keeps them within a byte of what the bitrate asks, however many there are: then
    // the size and the bitrate give the length, exactly. An editor that never pads writes frames a little smaller than
    // the bitrate asks, and more of them: those are counted by the bytes a frame takes.
    const asked = ((frame.samples / 8) * frame.bitrateKbps * 1000) / frame.sampleRate;
    const sizeTellsLength = measured === 0 || Math.abs(measuredBytes - measured * asked) <= 1;
    const sound = sizeTellsLength
      ? ((end - soundStart) * 8) / (frame.bitrateKbps * 1000)
      : seconds(Math.floor(((end - soundStart) * measured) / measuredBytes) * frame.samples);
    return {
      ...shape,
      constantBitrate: true,
      lengthHeader: false,
      sizeTellsLength,
      bitrateKbps: frame.bitrateKbps,
      durationMs: Math.round(sound * 1000),
    };
  }

  // A variable bitrate with no count of its frames: every frame has to be visited.
  let frames = 0;
  let at = soundStart;
  const PIECE = 4 * 1024 * 1024;
  while (at + 4 <= end) {
    const piece = await read(file, at, Math.min(PIECE, end - at));
    let offset = 0;
    while (offset + 4 <= piece.length) {
      const next = readMp3Frame(piece, offset);
      if (!next) {
        offset++;
        continue;
      }
      if (offset + next.bytes > piece.length && at + offset + next.bytes <= end) break;
      frames++;
      offset += next.bytes;
    }
    if (offset === 0) break;
    at += offset;
  }
  const sound = seconds(frames * frame.samples);
  return {
    ...shape,
    constantBitrate: false,
    lengthHeader: false,
    sizeTellsLength: null,
    bitrateKbps: kbps(end - soundStart, sound),
    durationMs: Math.round(sound * 1000),
  };
}

// --- M4A -------------------------------------------------------------------

interface Box {
  type: string;
  /** Where the box's content starts and ends inside the bytes it was read from. */
  start: number;
  end: number;
}

function boxes(bytes: Uint8Array, from: number, to: number): Box[] {
  const found: Box[] = [];
  for (let at = from; at + 8 <= to; ) {
    let size = readUint32be(bytes, at);
    let header = 8;
    if (size === 1) {
      size = readUint64be(bytes, at + 8);
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) break;
    found.push({ type: ascii(bytes, at + 4, 4), start: at + header, end: at + size });
    at += size;
  }
  return found;
}

function child(bytes: Uint8Array, parent: Box | undefined, ...path: string[]): Box | undefined {
  let current = parent;
  for (const type of path) {
    if (!current) return undefined;
    current = boxes(bytes, current.start, current.end).find((box) => box.type === type);
  }
  return current;
}

async function probeM4a(file: Blob): Promise<AudioFacts> {
  // Walk the top of the file to its `moov` box, which may come after the sound.
  let moovBytes: Bytes | null = null;
  for (let at = 0; at + 8 <= file.size; ) {
    const header = await read(file, at, 16);
    let size = readUint32be(header, 0);
    if (size === 1) size = readUint64be(header, 8);
    else if (size === 0) size = file.size - at;
    if (size < 8) break;
    if (ascii(header, 4, 4) === 'moov') {
      if (size > 256 * 1024 * 1024) break;
      moovBytes = await read(file, at, size);
      break;
    }
    at += size;
  }
  if (!moovBytes) return unknown('m4a', file);

  const moov = boxes(moovBytes, 0, moovBytes.length)[0];
  const sound = boxes(moovBytes, moov?.start ?? 0, moov?.end ?? 0)
    .filter((box) => box.type === 'trak')
    .find((track) => {
      const handler = child(moovBytes, track, 'mdia', 'hdlr');
      return handler && ascii(moovBytes, handler.start + 8, 4) === 'soun';
    });
  const mediaHeader = child(moovBytes, sound, 'mdia', 'mdhd');
  const table = child(moovBytes, sound, 'mdia', 'minf', 'stbl');
  const description = child(moovBytes, table, 'stsd');
  const sizes = child(moovBytes, table, 'stsz');
  const movieHeader = child(moovBytes, moov, 'mvhd');
  if (!mediaHeader || !description || !sizes || !movieHeader) return unknown('m4a', file);

  /** A duration in seconds, from a header written with 32-bit or 64-bit times. */
  const duration = (box: Box): number => {
    const wide = moovBytes[box.start] === 1;
    const at = box.start + 4 + (wide ? 16 : 8);
    const scale = readUint32be(moovBytes, at);
    const length = wide ? readUint64be(moovBytes, at + 4) : readUint32be(moovBytes, at + 4);
    return scale ? length / scale : 0;
  };

  const entry = description.start + 8;
  const codec = ascii(moovBytes, entry + 4, 4);
  const fixedSize = readUint32be(moovBytes, sizes.start + 4);
  const count = readUint32be(moovBytes, sizes.start + 8);
  let soundBytes = fixedSize * count;
  if (!fixedSize) for (let index = 0; index < count; index++) soundBytes += readUint32be(moovBytes, sizes.start + 12 + index * 4);

  return {
    format: 'm4a',
    sizeBytes: file.size,
    bitrateKbps: kbps(soundBytes, duration(mediaHeader)),
    constantBitrate: null,
    lengthHeader: null,
    sizeTellsLength: null,
    // The movie's length is what plays, after any edit list.
    durationMs: Math.round(duration(movieHeader) * 1000),
    sampleRateHz: readUint32be(moovBytes, mediaHeader.start + 4 + (moovBytes[mediaHeader.start] === 1 ? 16 : 8)) || null,
    channels: (moovBytes[entry + 8 + 16] ?? 0) * 256 + (moovBytes[entry + 8 + 17] ?? 0) || null,
    lossless: codec === 'alac',
  };
}

// --- FLAC, WAV, Ogg --------------------------------------------------------

async function probeFlac(file: Blob): Promise<AudioFacts> {
  const start = id3v2Size(await read(file, 0, 10));
  const head = await read(file, start, 42);
  if (ascii(head, 0, 4) !== 'fLaC') return unknown('flac', file);
  // STREAMINFO: 20 bits of sample rate, 3 of channels, 5 of sample size, 36 of total samples.
  const info = 8 + 10;
  const sampleRate = ((head[info] ?? 0) << 12) | ((head[info + 1] ?? 0) << 4) | ((head[info + 2] ?? 0) >> 4);
  const channels = (((head[info + 2] ?? 0) >> 1) & 7) + 1;
  const total = ((head[info + 3] ?? 0) & 0x0f) * 2 ** 32 + readUint32be(head, info + 4);
  const seconds = sampleRate ? total / sampleRate : 0;
  return {
    format: 'flac',
    sizeBytes: file.size,
    bitrateKbps: kbps(file.size - start, seconds),
    constantBitrate: null,
    lengthHeader: null,
    sizeTellsLength: null,
    durationMs: seconds ? Math.round(seconds * 1000) : null,
    sampleRateHz: sampleRate || null,
    channels,
    lossless: true,
  };
}

async function probeWav(file: Blob): Promise<AudioFacts> {
  const head = await read(file, 0, 1 << 20);
  const source: ByteSource = { size: file.size, read: (position, length) => head.slice(position, position + length) };
  const layout = readWavLayout(source);
  if (!layout) return unknown('wav', file);
  const seconds = layout.dataBytes / layout.frameBytes / layout.sampleRate;
  return {
    format: 'wav',
    sizeBytes: file.size,
    bitrateKbps: kbps(layout.dataBytes, seconds),
    constantBitrate: null,
    lengthHeader: null,
    sizeTellsLength: null,
    durationMs: Math.round(seconds * 1000),
    sampleRateHz: layout.sampleRate,
    channels: layout.channels,
    lossless: true,
  };
}

async function probeOgg(file: Blob, format: 'opus' | 'ogg'): Promise<AudioFacts> {
  const head = await read(file, 0, 128);
  if (ascii(head, 0, 4) !== 'OggS') return unknown(format, file);
  const view = new DataView(head.buffer);
  const packet = 27 + (head[26] ?? 0);
  const opus = ascii(head, packet, 8) === 'OpusHead';
  const vorbis = ascii(head, packet + 1, 6) === 'vorbis';
  if (!opus && !vorbis) return unknown(format, file);

  const channels = opus ? (head[packet + 9] ?? 0) : (head[packet + 11] ?? 0);
  // An Opus file always plays at 48,000, whatever rate it was recorded at.
  const rate = opus ? 48000 : view.getUint32(packet + 12, true);
  const preSkip = opus ? view.getUint16(packet + 10, true) : 0;

  // The last page says where the sound ends.
  const tailStart = Math.max(0, file.size - 128 * 1024);
  const tail = await read(file, tailStart, 128 * 1024);
  let last = -1;
  for (let at = tail.length - 27; at >= 0; at--) {
    if (tail[at] === 0x4f && ascii(tail, at, 4) === 'OggS') {
      last = at;
      break;
    }
  }
  if (last < 0 || !rate) return { ...unknown(opus ? 'opus' : 'ogg', file), sampleRateHz: rate || null, channels };
  const tailView = new DataView(tail.buffer);
  const end = tailView.getUint32(last + 6, true) + tailView.getUint32(last + 10, true) * 2 ** 32;
  const seconds = Math.max(0, end - preSkip) / rate;
  return {
    format: opus ? 'opus' : 'ogg',
    sizeBytes: file.size,
    bitrateKbps: kbps(file.size, seconds),
    constantBitrate: null,
    lengthHeader: null,
    sizeTellsLength: null,
    durationMs: Math.round(seconds * 1000),
    sampleRateHz: rate,
    channels,
    lossless: false,
  };
}

/** Measures a file. What cannot be measured is null: it is never guessed from the name. */
export async function probeAudio(file: Blob, fileName: string): Promise<AudioFacts> {
  const head = await read(file, 0, 12);
  const magic = ascii(head, 0, 4);
  try {
    if ((magic === 'RIFF' || magic === 'RF64') && ascii(head, 8, 4) === 'WAVE') return await probeWav(file);
    if (magic === 'fLaC') return await probeFlac(file);
    if (magic === 'OggS') return await probeOgg(file, formatFromName(fileName) === 'opus' ? 'opus' : 'ogg');
    if (ascii(head, 4, 4) === 'ftyp') return await probeM4a(file);
    const named = formatFromName(fileName);
    if (magic.startsWith('ID3') || readMp3Frame(head, 0)) {
      // A FLAC file may carry an ID3 tag before its own marker.
      return named === 'flac' ? await probeFlac(file) : await probeMp3(file);
    }
    if (named === 'mp3') return await probeMp3(file);
    return unknown(named, file);
  } catch {
    return unknown(formatFromName(fileName), file);
  }
}
