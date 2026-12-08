// What Raqim is about to do with each file, worked out before anything is
// touched: its new name, and everything worth knowing about it first.
import type { AudioFacts, AudioFormat } from '../audio/probe';
import { formatFromName } from '../audio/probe';
import type { Target } from '../convert/convert';
import { buildFileName, checkFileName, type FileNameParts, type RiwayahForm } from '../standard/file-name';
import { type Recitation, recitationIssues } from '../standard/recitation';
import { findReciter, type Reciter, type SurahNumber, surahNumbers } from '../standard/registry';
import type { DetectionSource } from '../standard/surah-detect';

export interface Item {
  id: string;
  /** The name the file has now. */
  name: string;
  file: File;
  handle: FileSystemFileHandle | null;
  facts: AudioFacts;
  surah: SurahNumber | null;
  /** How the surah was found. `chosen` when the person picked it. */
  surahSource: DetectionSource | 'chosen' | null;
}

export type Note =
  // These stop a file from being named or copied.
  | { kind: 'surah_missing' }
  | { kind: 'surah_repeated' }
  | { kind: 'bitrate_unmeasured' }
  | { kind: 'source_below_copy'; sourceKbps: number }
  | { kind: 'source_below_m4a'; sourceKbps: number | null }
  // These are worth a look.
  | { kind: 'surah_guessed' }
  | { kind: 'extension_differs'; format: AudioFormat }
  | { kind: 'lossy_source' }
  | { kind: 'no_length_header' }
  // These only inform.
  | { kind: 'variable_bitrate' }
  | { kind: 'already_named' }
  | { kind: 'copied_as_is'; kbps: number }
  | { kind: 'copy_exists' };

export type NoteLevel = 'error' | 'warning' | 'info';

export const NOTE_LEVEL: Record<Note['kind'], NoteLevel> = {
  surah_missing: 'error',
  surah_repeated: 'error',
  bitrate_unmeasured: 'error',
  source_below_copy: 'error',
  source_below_m4a: 'error',
  surah_guessed: 'warning',
  extension_differs: 'warning',
  lossy_source: 'warning',
  no_length_header: 'warning',
  variable_bitrate: 'info',
  already_named: 'info',
  copied_as_is: 'info',
  copy_exists: 'info',
};

export interface Row {
  item: Item;
  /** Null when the recitation is not described yet, or the file cannot be named. */
  newName: string | null;
  notes: Note[];
  /** True when a note is an error: the file is left as it is. */
  blocked: boolean;
}

const EXTENSION: Partial<Record<AudioFormat, string>> = {
  mp3: '.mp3',
  m4a: '.m4a',
  wav: '.wav',
  flac: '.flac',
  opus: '.opus',
  ogg: '.ogg',
  aac: '.aac',
};
const extensionOf = (name: string) => /\.[A-Za-z0-9]+$/.exec(name)?.[0].toLowerCase() ?? '';

function partsFor(recitation: Recitation): Omit<FileNameParts, 'bitrateKbps' | 'surahNumber' | 'extension'> | null {
  if (recitationIssues(recitation).length || !recitation.reciter) return null;
  return {
    producerCode: recitation.producerCode,
    year: recitation.year,
    reciterCode: recitation.reciter.code,
    riwayah: recitation.riwayah,
    wajhs: recitation.wajhs,
    effects: recitation.effects,
  };
}

function surahNotes(item: Item, counts: Map<SurahNumber, number>): Note[] {
  if (!item.surah) return [{ kind: 'surah_missing' }];
  const notes: Note[] = [];
  if ((counts.get(item.surah) ?? 0) > 1) notes.push({ kind: 'surah_repeated' });
  if (item.surahSource === 'number_guess' || item.surahSource === 'name_guess') notes.push({ kind: 'surah_guessed' });
  return notes;
}

function countSurahs(items: readonly Item[]): Map<SurahNumber, number> {
  const counts = new Map<SurahNumber, number>();
  for (const item of items) if (item.surah) counts.set(item.surah, (counts.get(item.surah) ?? 0) + 1);
  return counts;
}

/**
 * An MP3 that does not say how many frames it holds, and whose size does not tell either: a player gets its length
 * wrong. Writing its tags gives it the header, when one fits in a frame.
 */
const lengthHeaderNote = (facts: AudioFacts): Note[] =>
  facts.format === 'mp3' && facts.lengthHeader === false && facts.sizeTellsLength === false ? [{ kind: 'no_length_header' }] : [];

const finish = (item: Item, newName: string | null, notes: Note[]): Row => {
  const blocked = notes.some((note) => NOTE_LEVEL[note.kind] === 'error');
  return { item, newName: blocked ? null : newName, notes, blocked };
};

/** Each file's name by the standard, written from its own measured bitrate. */
export function planNames(items: readonly Item[], recitation: Recitation, form: RiwayahForm): Row[] {
  const parts = partsFor(recitation);
  const counts = countSurahs(items);
  return items.map((item) => {
    const notes = surahNotes(item, counts);
    const { facts } = item;
    if (facts.bitrateKbps === null) notes.push({ kind: 'bitrate_unmeasured' });
    if (facts.format === 'mp3' && facts.constantBitrate === false) notes.push({ kind: 'variable_bitrate' });
    notes.push(...lengthHeaderNote(facts));
    const named = formatFromName(item.name);
    if (facts.format !== 'other' && named !== 'other' && named !== facts.format) {
      notes.push({ kind: 'extension_differs', format: facts.format });
    }

    let newName: string | null = null;
    if (parts && item.surah && facts.bitrateKbps !== null) {
      newName = buildFileName(
        {
          ...parts,
          bitrateKbps: facts.bitrateKbps,
          surahNumber: item.surah,
          extension: extensionOf(item.name) || (EXTENSION[facts.format] ?? ''),
        },
        form,
      );
      if (newName === item.name) notes.push({ kind: 'already_named' });
    }
    return finish(item, newName, notes);
  });
}

/** A lossy source gives an M4A copy only from this bitrate up, so compression is not laid on compression. */
export const M4A_SOURCE_KBPS = 256;

/** The folder the copies go into, beside the sources: `m4a_128`, `mp3_128_fx`. */
export function copiesFolder(target: Target, effects: boolean): string {
  return `${target.format}_${target.kbps}${effects ? '_fx' : ''}`;
}

/** Each file's copy: its name, and whether the source is fit to make it. `existing` are the names already in the copies' folder. */
export function planCopies(
  items: readonly Item[],
  recitation: Recitation,
  form: RiwayahForm,
  target: Target,
  existing: ReadonlySet<string> | null,
): Row[] {
  const parts = partsFor(recitation);
  const counts = countSurahs(items);
  return items.map((item) => {
    const notes = surahNotes(item, counts);
    const { facts } = item;

    if (!facts.lossless) {
      const source = facts.bitrateKbps;
      if (target.format === 'm4a') {
        if (source === null || source < M4A_SOURCE_KBPS) notes.push({ kind: 'source_below_m4a', sourceKbps: source });
      } else if (source !== null && source < target.kbps) {
        notes.push({ kind: 'source_below_copy', sourceKbps: source });
      } else if (facts.format === 'mp3' && facts.constantBitrate && source === target.kbps) {
        notes.push({ kind: 'copied_as_is', kbps: target.kbps }, ...lengthHeaderNote(facts));
      } else if (facts.format !== 'mp3') {
        notes.push({ kind: 'lossy_source' });
      }
    }

    let newName: string | null = null;
    if (parts && item.surah) {
      newName = buildFileName({ ...parts, bitrateKbps: target.kbps, surahNumber: item.surah, extension: `.${target.format}` }, form);
      if (existing?.has(newName)) notes.push({ kind: 'copy_exists' });
    }
    return finish(item, newName, notes);
  });
}

export interface Summary {
  files: number;
  blocked: number;
  warnings: number;
  /** The surahs no file in the list holds. Empty when the recitation is whole. */
  missing: SurahNumber[];
}

export function summarize(rows: readonly Row[]): Summary {
  const present = new Set(rows.map((row) => row.item.surah));
  return {
    files: rows.length,
    blocked: rows.filter((row) => row.blocked).length,
    warnings: rows.filter((row) => !row.blocked && row.notes.some((note) => NOTE_LEVEL[note.kind] === 'warning')).length,
    missing: surahNumbers.filter((number) => !present.has(number)),
  };
}

/** What the names of a folder already say about its recitation, when they follow the standard, in its new form or its old. */
export interface NamedRecitation {
  producerCode: string;
  year: string;
  reciter: Reciter | null;
  riwayah: string;
  wajhs: string[];
  effects: boolean;
  /** True when the names are in the form Raqim 1 wrote. */
  oldForm: boolean;
}

function mostCommon<T>(values: readonly T[]): T | undefined {
  const counts = new Map<string, { value: T; count: number }>();
  for (const value of values) {
    const key = JSON.stringify(value);
    const seen = counts.get(key);
    if (seen) seen.count++;
    else counts.set(key, { value, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)[0]?.value;
}

export function recitationFromNames(names: readonly string[]): NamedRecitation | null {
  const checks = names
    .map(checkFileName)
    .filter((check) => check.fields[0]?.text === 'QR' && check.parts.riwayah && check.parts.producerCode);
  // The names have to agree for most of the folder, or they are not one recitation's names.
  if (!checks.length || checks.length < names.length / 2) return null;

  const producerCode = mostCommon(checks.map((check) => check.parts.producerCode ?? ''));
  const riwayah = mostCommon(checks.map((check) => check.parts.riwayah ?? ''));
  if (!producerCode || !riwayah) return null;
  const reciterCode = mostCommon(checks.flatMap((check) => (check.parts.reciterCode ? [check.parts.reciterCode] : [])));

  return {
    producerCode,
    year: mostCommon(checks.map((check) => check.parts.year ?? '')) ?? '',
    reciter: reciterCode ? (findReciter(reciterCode) ?? null) : null,
    riwayah,
    wajhs: [...(mostCommon(checks.map((check) => check.parts.wajhs ?? [])) ?? [])],
    effects: mostCommon(checks.map((check) => check.parts.effects ?? false)) ?? false,
    oldForm: checks.some((check) => check.oldForm),
  };
}
