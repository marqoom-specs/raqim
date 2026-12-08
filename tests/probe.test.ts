import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Bytes, bytesSource, concat } from '../src/audio/bytes';
import { retagMp3 } from '../src/audio/id3';
import { id3v2Size } from '../src/audio/mp3-format';
import { probeAudio } from '../src/audio/probe';
import { sha256OfBlob } from '../src/audio/sha256';
import { encode, openSource } from '../src/convert/convert';
import type { FileTags } from '../src/standard/tags';
import { decode, ffmpeg, hasFfmpeg, makeSound, makeWav, modules, probe, surah, writeOut } from './helpers';

const sound = makeSound(44100, 20, 2);
const wav = makeWav(sound, 44100, 16);
const wavPath = writeOut('probe-source.wav', [wav]);

/**
 * Frames of silence at 128 kbps and 44.1 kHz, none with the padding byte, as Sound Forge writes them: each is 417
 * bytes where the bitrate asks 417.96, so the size says 0.23% less sound than there is.
 */
function unpaddedMp3(frames: number): Bytes {
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  return concat(Array.from({ length: frames }, () => frame));
}

/**
 * The same frames padded as an encoder pads them, so they keep to 128 kbps on average: 417.96 bytes a frame, most of
 * them 418 and some 417. With no header, the size and the bitrate give the length exactly.
 */
function paddedMp3(frames: number): Blob {
  const exact = (144 * 128000) / 44100;
  const short = unpaddedMp3(1);
  const long = new Uint8Array(418);
  long.set([0xff, 0xfb, 0x92, 0x00]);
  return new Blob(
    Array.from({ length: frames }, (_, index) => (Math.floor((index + 1) * exact) - Math.floor(index * exact) === 418 ? long : short)),
  );
}

const made = (name: string, args: string[]) => {
  const path = writeOut(name, []);
  ffmpeg(['-i', wavPath, ...args, path]);
  return { path, blob: new Blob([readFileSync(path)]) };
};

describe.skipIf(!hasFfmpeg)('measuring a file', () => {
  it('a WAV file', async () => {
    expect(await probeAudio(new Blob([wav]), 'x.wav')).toMatchObject({
      format: 'wav',
      durationMs: 20000,
      sampleRateHz: 44100,
      channels: 2,
      lossless: true,
      bitrateKbps: 1411,
    });
  });

  it('an MP3 at a constant bitrate, with the header LAME writes', async () => {
    const { blob } = made('probe-cbr.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k']);
    expect(await probeAudio(blob, 'x.mp3')).toMatchObject({
      format: 'mp3',
      bitrateKbps: 128,
      constantBitrate: true,
      durationMs: 20000,
      sampleRateHz: 44100,
      channels: 2,
      lossless: false,
    });
  });

  it('an MP3 at a constant bitrate, with no header and with tags at both ends', async () => {
    const { blob } = made('probe-bare.mp3', [
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      '-write_xing',
      '0',
      '-write_id3v1',
      '1',
      '-metadata',
      'title=x',
    ]);
    const facts = await probeAudio(blob, 'x.mp3');
    expect(facts).toMatchObject({ bitrateKbps: 64, constantBitrate: true });
    // With nothing recorded, the length includes the silence the encoder added.
    expect(facts.durationMs).toBeGreaterThanOrEqual(20000);
    expect(facts.durationMs).toBeLessThan(20080);
  });

  it('an MP3 whose frames all lack the padding byte: counted by the bytes a frame takes, not by its bitrate', async () => {
    const facts = await probeAudio(new Blob([unpaddedMp3(1000)]), 'x.mp3');
    // 1000 frames of 1152 samples: 26.122 s. By size and bitrate it would be 26.0625 s.
    expect(facts).toMatchObject({
      bitrateKbps: 128,
      constantBitrate: true,
      lengthHeader: false,
      sizeTellsLength: false,
      durationMs: 26122,
    });
  });

  it('an MP3 with no header whose frames are padded as usual: by its size and bitrate, exact however long it is', async () => {
    // 60000 frames of 1152 samples: 1567.347 s. Reckoned from the first 200 frames it would be 26 ms more.
    const facts = await probeAudio(paddedMp3(60000), 'x.mp3');
    expect(facts).toMatchObject({
      bitrateKbps: 128,
      constantBitrate: true,
      lengthHeader: false,
      sizeTellsLength: true,
      durationMs: 1567347,
    });
  });

  it('an MP3 at a variable bitrate: the average, as ffprobe gives it', async () => {
    const { path, blob } = made('probe-vbr.mp3', ['-c:a', 'libmp3lame', '-q:a', '5']);
    const facts = await probeAudio(blob, 'x.mp3');
    expect(facts.constantBitrate).toBe(false);
    expect(facts.durationMs).toBe(20000);
    expect(facts.bitrateKbps).toBeCloseTo(Number(probe(path).streams[0]?.bit_rate) / 1000, 0);
  });

  it('an MP3 at a variable bitrate with no header: every frame is counted', async () => {
    const { path, blob } = made('probe-vbr-bare.mp3', ['-c:a', 'libmp3lame', '-q:a', '5', '-write_xing', '0']);
    const facts = await probeAudio(blob, 'x.mp3');
    expect(facts.constantBitrate).toBe(false);
    // ffprobe only estimates here, from the first frames. The truth is the size over the decoded length.
    const seconds = decode(path).length / 44100;
    expect(facts.durationMs).toBeCloseTo(seconds * 1000, -1);
    expect(facts.bitrateKbps).toBeCloseTo((blob.size * 8) / seconds / 1000, 0);
  });

  it('an M4A file, whether its index is first or last', async () => {
    for (const flags of [['-movflags', '+faststart'], []]) {
      const { blob } = made('probe.m4a', ['-c:a', 'aac', '-b:a', '128k', ...flags]);
      const facts = await probeAudio(blob, 'x.m4a');
      expect(facts).toMatchObject({ format: 'm4a', sampleRateHz: 44100, channels: 2, lossless: false });
      expect(facts.durationMs).toBeCloseTo(20000, -2);
      expect(facts.bitrateKbps).toBeGreaterThan(110);
      expect(facts.bitrateKbps).toBeLessThan(140);
    }
  });

  it('a FLAC file and an Opus file', async () => {
    expect(await probeAudio(made('probe.flac', ['-c:a', 'flac']).blob, 'x.flac')).toMatchObject({
      format: 'flac',
      durationMs: 20000,
      sampleRateHz: 44100,
      channels: 2,
      lossless: true,
    });
    const opus = await probeAudio(made('probe.opus', ['-c:a', 'libopus', '-b:a', '48k']).blob, 'x.opus');
    expect(opus).toMatchObject({ format: 'opus', durationMs: 20000, sampleRateHz: 48000, channels: 2, lossless: false });
    expect(opus.bitrateKbps).toBeGreaterThan(40);
    expect(opus.bitrateKbps).toBeLessThan(60);
  });

  it('the copies Raqim writes measure as what they were asked to be', async () => {
    for (const format of ['mp3', 'm4a'] as const) {
      for (const kbps of [64, 128, 256, 320]) {
        const copy = encode(openSource('wav', bytesSource(wav), modules), modules, { target: { format, kbps, mp3Quality: 2 }, tags: null });
        const facts = await probeAudio(new Blob(copy.parts), `x.${format}`);
        expect([format, facts.bitrateKbps, facts.durationMs, facts.sampleRateHz]).toEqual([format, kbps, 20000, 44100]);
        expect(copy).toMatchObject({ bitrateKbps: kbps, durationMs: 20000 });
      }
    }
  });

  it('says nothing about a file that is not audio', async () => {
    expect(await probeAudio(new Blob(['not audio at all']), 'x.mp3')).toMatchObject({ format: 'mp3', bitrateKbps: null, durationMs: null });
    expect(await probeAudio(new Blob([]), 'x.wav')).toMatchObject({ format: 'wav', bitrateKbps: null });
  });
});

describe.skipIf(!hasFfmpeg)('writing tags on an MP3 that exists', () => {
  const tags: FileTags = {
    title: '002 - Al-Baqarah (The Cow) سورة البقرة',
    track: surah(2),
    trackTotal: 114,
    artist: 'ماهر المعيقلي - Maher Al Meaqli',
    album: 'المصحف المرتل برواية حفص عن عاصم',
    publisher: 'جهة الإنتاج',
    link: '',
    comment: '',
    year: '',
    genre: 'Quran',
    cover: null,
  };

  it('replaces the tags, keeps the sound byte for byte, and changes the fingerprint', async () => {
    const { path, blob } = made('retag-source.mp3', [
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      '-metadata',
      'title=old title',
      '-metadata',
      'artist=old',
      '-write_id3v1',
      '1',
    ]);
    const tagged = await retagMp3(blob, tags);
    const taggedPath = writeOut('retagged.mp3', [new Uint8Array(await tagged.arrayBuffer())]);

    const found = probe(taggedPath).format.tags ?? {};
    expect(found).toMatchObject({ title: tags.title, artist: tags.artist, album: tags.album, track: '2/114', genre: 'Quran' });
    expect(decode(taggedPath)).toEqual(decode(path));
    expect(await sha256OfBlob(tagged)).not.toBe(await sha256OfBlob(blob));

    // The frames of sound are the same bytes.
    const frames = (file: string) =>
      ffmpeg(['-i', file, '-c', 'copy', '-map_metadata', '-1', '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3', '-']);
    expect(frames(taggedPath).equals(frames(path))).toBe(true);
    expect(await probeAudio(tagged, 'x.mp3')).toMatchObject({ bitrateKbps: 128, constantBitrate: true, durationMs: 20000 });
  });

  it('tagging twice gives the same file as tagging once', async () => {
    const { blob } = made('retag-twice.mp3', ['-c:a', 'libmp3lame', '-b:a', '64k']);
    const once = await retagMp3(blob, tags);
    const twice = await retagMp3(once, tags);
    expect(await sha256OfBlob(twice)).toBe(await sha256OfBlob(once));
  });

  it("keeps an audio editor's markers", async () => {
    const { blob } = made('retag-markers.mp3', ['-c:a', 'libmp3lame', '-b:a', '64k', '-id3v2_version', '0']);
    const marker = new Uint8Array([0x47, 0x45, 0x4f, 0x42, 0, 0, 0, 6, 0, 0, 1, 2, 3, 4, 5, 6]);
    const tag = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, marker.length, ...marker]);
    const tagged = await retagMp3(new Blob([tag, blob]), tags);
    const bytes = new Uint8Array(await tagged.arrayBuffer());
    const text = Buffer.from(bytes).toString('latin1');
    expect(text.indexOf('GEOB')).toBeGreaterThan(0);
    expect([...bytes.slice(text.indexOf('GEOB') + 10, text.indexOf('GEOB') + 16)]).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('gives a sound with no length header one, and leaves every sample where it was', async () => {
    const { path, blob } = made('retag-bare.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0']);
    expect(await probeAudio(blob, 'x.mp3')).toMatchObject({ lengthHeader: false });
    const tagged = await retagMp3(blob, tags);
    const taggedPath = writeOut('retagged-bare.mp3', [new Uint8Array(await tagged.arrayBuffer())]);

    const facts = await probeAudio(tagged, 'x.mp3');
    expect(facts).toMatchObject({ bitrateKbps: 128, constantBitrate: true, lengthHeader: true });
    // The header has no LAME fields, so a player skips nothing: the same samples, from the same first one.
    const before = decode(path);
    const after = decode(taggedPath);
    expect(after.length).toBe(before.length);
    expect(after).toEqual(before);
    // The length the header gives is the length played.
    expect(Math.abs(Number(probe(taggedPath).format.duration) * 44100 - before.length)).toBeLessThan(2);
    expect(Math.abs((facts.durationMs ?? 0) - (before.length / 44100) * 1000)).toBeLessThan(1);
    // Tagging again adds no second header.
    expect(await sha256OfBlob(await retagMp3(tagged, tags))).toBe(await sha256OfBlob(tagged));
  });

  it('gives the frames Sound Forge writes their true length', async () => {
    const source = new Blob([unpaddedMp3(1000)]);
    const tagged = await retagMp3(source, tags);
    const taggedPath = writeOut('retagged-unpadded.mp3', [new Uint8Array(await tagged.arrayBuffer())]);
    expect(await probeAudio(tagged, 'x.mp3')).toMatchObject({ lengthHeader: true, durationMs: 26122 });
    expect(Number(probe(taggedPath).format.duration)).toBeCloseTo(26.122, 3);
  });

  it('does not count a last frame the end of the file cuts short, before the header or in it', async () => {
    const whole = unpaddedMp3(1000);
    const source = new Blob([whole, whole.subarray(0, 300)]);
    expect(await probeAudio(source, 'x.mp3')).toMatchObject({ lengthHeader: false, durationMs: 26122 });
    const tagged = await retagMp3(source, tags);
    const taggedPath = writeOut('retagged-cut.mp3', [new Uint8Array(await tagged.arrayBuffer())]);
    expect(await probeAudio(tagged, 'x.mp3')).toMatchObject({ lengthHeader: true, durationMs: 26122 });
    expect(Number(probe(taggedPath).format.duration)).toBeCloseTo(26.122, 3);
  });

  it('leaves a sound at a variable bitrate with no header as it is', async () => {
    const { blob } = made('retag-vbr-bare.mp3', ['-c:a', 'libmp3lame', '-q:a', '5', '-write_xing', '0', '-id3v2_version', '0']);
    const tagged = await retagMp3(blob, tags);
    const bytes = new Uint8Array(await tagged.arrayBuffer());
    const size = id3v2Size(bytes);
    expect(tagged.size - size).toBe(blob.size);
  });
});
