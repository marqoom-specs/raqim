import { describe, expect, it } from 'vitest';
import { copiesFolder, type Item, planCopies, planNames, recitationFromNames, summarize } from '../src/app/plan';
import type { AudioFacts } from '../src/audio/probe';
import { emptyRecitation, type Recitation } from '../src/standard/recitation';
import { findReciter } from '../src/standard/registry';
import { surah } from './helpers';

const recitation: Recitation = {
  ...emptyRecitation,
  reciter: findReciter('ibrahim-dosari') ?? null,
  wajhs: ['tawassut_al_munfasil'],
  producerCode: 'SC',
  producerName: 'x',
  year: '1447',
  effects: true,
};

const mp3 = (kbps: number | null, constant = true): AudioFacts => ({
  format: 'mp3',
  sizeBytes: 1,
  bitrateKbps: kbps,
  constantBitrate: constant,
  lengthHeader: true,
  sizeTellsLength: null,
  durationMs: 1000,
  sampleRateHz: 44100,
  channels: 2,
  lossless: false,
});
const wav: AudioFacts = { ...mp3(1411), format: 'wav', constantBitrate: null, lengthHeader: null, lossless: true };

let next = 0;
const item = (name: string, number: number | null, facts: AudioFacts, source: Item['surahSource'] = 'number'): Item => ({
  id: String(next++),
  name,
  file: new File([], name),
  handle: null,
  facts,
  surah: number ? surah(number) : null,
  surahSource: number ? source : null,
});
const kinds = (rows: { notes: { kind: string }[] }[]) => rows.map((row) => row.notes.map((note) => note.kind));

describe('naming files that are ready', () => {
  it('names each file by its own measured bitrate', () => {
    const rows = planNames(
      [
        item('001.mp3', 1, mp3(128)),
        item('002.mp3', 2, mp3(64)),
        item('003.m4a', 3, { ...mp3(187), format: 'm4a', constantBitrate: null }),
      ],
      recitation,
      'short',
    );
    expect(rows.map((row) => row.newName)).toEqual([
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_64kbps_FX_002.mp3',
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_187kbps_FX_003.m4a',
    ]);
    expect(rows.every((row) => !row.blocked)).toBe(true);
  });

  it('points out an MP3 with no length header whose size does not give its length, and no other file', () => {
    // As Sound Forge writes it: no header, and frames that are not padded to the bitrate.
    const unpadded = { ...mp3(128), lengthHeader: false, sizeTellsLength: false };
    // No header either, but padded as usual: a player reckons its length right.
    const padded = { ...mp3(128), lengthHeader: false, sizeTellsLength: true };
    const rows = planNames(
      [
        item('1.mp3', 1, unpadded),
        item('2.mp3', 2, padded),
        item('3.mp3', 3, mp3(128)),
        item('4.mp3', 4, { ...mp3(187, false), lengthHeader: false }),
        item('5.wav', 5, wav),
      ],
      recitation,
      'short',
    );
    expect(kinds(rows)).toEqual([['no_length_header'], [], [], ['variable_bitrate'], []]);
    expect(rows.every((row) => !row.blocked)).toBe(true);
    expect(summarize(rows).warnings).toBe(1);

    const target = { format: 'mp3', kbps: 128, mp3Quality: 0 } as const;
    // A copy that is encoded anew gets its header from the encoder: only the one copied as it is has the note.
    const copies = planCopies(
      [item('1.mp3', 1, unpadded), item('2.mp3', 2, padded), item('3.mp3', 3, { ...unpadded, bitrateKbps: 320 })],
      recitation,
      'short',
      target,
      null,
    );
    expect(kinds(copies)).toEqual([['copied_as_is', 'no_length_header'], ['copied_as_is'], []]);
  });

  it('leaves alone a file whose surah is unknown or repeated, or whose bitrate could not be measured', () => {
    const rows = planNames(
      [item('a.mp3', null, mp3(128)), item('1.mp3', 1, mp3(128)), item('1b.mp3', 1, mp3(128)), item('2.mp3', 2, mp3(null))],
      recitation,
      'short',
    );
    expect(kinds(rows)).toEqual([['surah_missing'], ['surah_repeated'], ['surah_repeated'], ['bitrate_unmeasured']]);
    expect(rows.map((row) => [row.blocked, row.newName])).toEqual([
      [true, null],
      [true, null],
      [true, null],
      [true, null],
    ]);
  });

  it('points out a guessed surah, a variable bitrate, a wrong extension and a name that is already right', () => {
    const rows = planNames(
      [
        item('track 5.mp3', 5, mp3(128), 'number_guess'),
        item('006.mp3', 6, mp3(133, false)),
        item('007.mp3', 7, { ...mp3(128), format: 'm4a' }),
        item('QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_008.mp3', 8, mp3(128), 'standard_name'),
      ],
      recitation,
      'short',
    );
    expect(kinds(rows)).toEqual([['surah_guessed'], ['variable_bitrate'], ['extension_differs'], ['already_named']]);
    expect(rows[1]?.newName).toContain('_133kbps_');
    expect(rows.some((row) => row.blocked)).toBe(false);
  });

  it('gives no names until the recitation is described', () => {
    expect(planNames([item('001.mp3', 1, mp3(128))], emptyRecitation, 'short')[0]).toMatchObject({ newName: null, blocked: false });
  });

  it('counts what is in the list and what is missing from it', () => {
    const rows = planNames(
      [item('001.mp3', 1, mp3(128)), item('x.mp3', null, mp3(128)), item('5.mp3', 5, mp3(128), 'number_guess')],
      recitation,
      'short',
    );
    const summary = summarize(rows);
    expect(summary).toMatchObject({ files: 3, blocked: 1, warnings: 1 });
    expect(summary.missing).toHaveLength(112);
    expect(summary.missing.slice(0, 3)).toEqual([2, 3, 4]);
  });
});

describe('making copies', () => {
  const m4a = { format: 'm4a', kbps: 128, mp3Quality: 0 } as const;
  const mp3Target = { format: 'mp3', kbps: 128, mp3Quality: 0 } as const;

  it('names the copy by the bitrate asked for, in the format asked for', () => {
    expect(planCopies([item('001.wav', 1, wav)], recitation, 'short', m4a, null)[0]?.newName).toBe(
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.m4a',
    );
    expect(planCopies([item('001.wav', 1, wav)], recitation, 'full', mp3Target, null)[0]?.newName).toBe(
      'QR_SC1447_ibrahim-dosari_hafs-an-asim_mdd_128kbps_FX_001.mp3',
    );
  });

  it('makes an M4A only from a lossless source, or a lossy one at 256 or more', () => {
    const rows = planCopies(
      [
        item('1.wav', 1, wav),
        item('2.mp3', 2, mp3(320)),
        item('3.mp3', 3, mp3(256)),
        item('4.mp3', 4, mp3(192)),
        item('5.mp3', 5, mp3(null)),
      ],
      recitation,
      'short',
      m4a,
      null,
    );
    expect(rows.map((row) => row.blocked)).toEqual([false, false, false, true, true]);
    expect(rows[3]?.notes).toEqual([{ kind: 'source_below_m4a', sourceKbps: 192 }]);
  });

  it('makes an MP3 from a higher bitrate, copies an equal one as it is, and refuses a lower one', () => {
    const rows = planCopies(
      [
        item('1.mp3', 1, mp3(320)),
        item('2.mp3', 2, mp3(128)),
        item('3.mp3', 3, mp3(64)),
        item('4.mp3', 4, mp3(128, false)),
        item('5.opus', 5, { ...mp3(160), format: 'opus', constantBitrate: null }),
      ],
      recitation,
      'short',
      mp3Target,
      null,
    );
    expect(kinds(rows)).toEqual([[], ['copied_as_is'], ['source_below_copy'], [], ['lossy_source']]);
    expect(rows.map((row) => row.blocked)).toEqual([false, false, true, false, false]);
  });

  it('marks the copies that are already there', () => {
    const existing = new Set(['QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.m4a']);
    expect(kinds(planCopies([item('001.wav', 1, wav), item('002.wav', 2, wav)], recitation, 'short', m4a, existing))).toEqual([
      ['copy_exists'],
      [],
    ]);
  });

  it('names the folder after the format, the bitrate and the effects', () => {
    expect(copiesFolder(m4a, false)).toBe('m4a_128');
    expect(copiesFolder({ ...mp3Target, kbps: 64 }, true)).toBe('mp3_64_fx');
  });
});

describe('reading a recitation from names that follow the standard', () => {
  it('reads names in the old form, and finds the reciter in the registry', () => {
    const names = [1, 2, 3].map((number) => `QR_SC1447_Ibrahim-Addosari_As-Hf_mdd_BR128_FX_00${number}.mp3`);
    expect(recitationFromNames(names)).toEqual({
      producerCode: 'SC',
      year: '1447',
      reciter: findReciter('ibrahim-dosari'),
      riwayah: 'hafs_an_asim',
      wajhs: ['tawassut_al_munfasil'],
      effects: true,
      oldForm: true,
    });
  });

  it('reads names in the new form', () => {
    expect(recitationFromNames(['QR_TH_maher-muaiqly_Na-Wa_64kbps_001.m4a', 'QR_TH_maher-muaiqly_Na-Wa_64kbps_002.m4a'])).toMatchObject({
      producerCode: 'TH',
      year: '',
      riwayah: 'warsh_an_nafi',
      wajhs: [],
      effects: false,
      oldForm: false,
      reciter: { code: 'maher-muaiqly' },
    });
  });

  it("reads nothing from names that are not the standard's", () => {
    expect(recitationFromNames(['001.mp3', '002.mp3'])).toBeNull();
    expect(recitationFromNames(['QR_SC_ibrahim-dosari_As-Hf_128kbps_001.mp3', '002.mp3', '003.mp3'])).toBeNull();
    expect(recitationFromNames([])).toBeNull();
  });
});
