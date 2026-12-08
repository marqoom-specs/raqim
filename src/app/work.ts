// Doing the work a plan describes: renaming and tagging files where they are,
// or making copies. The page calls these and shows what they report.
import { type AudioFormat, probeAudio } from '../audio/probe';
import { sha256OfBlob } from '../audio/sha256';
import { codecsFor, sourceKindOf, type Target } from '../convert/convert';
import type { JobResult } from '../convert/jobs';
import { decodeWithBrowser, loadCodecs } from '../convert/modules';
import { Cancelled, type WorkerPool } from '../convert/pool';
import { createFile, namesIn, renameIn, writeTo } from '../files/access';
import { buildZip, type ZipEntry } from '../files/zip';
import type { AudioFileRecord, Origin } from '../standard/data-file';
import { buildFileName, checkFileName } from '../standard/file-name';
import type { SurahNumber } from '../standard/registry';
import { fileTags, type RecitationTags } from '../standard/tags';
import type { Item, Row } from './plan';

export type Outcome =
  | { kind: 'renamed' }
  | { kind: 'tagged' }
  | { kind: 'renamed_and_tagged' }
  | { kind: 'unchanged' }
  | { kind: 'copied' }
  | { kind: 'copied_as_is' }
  | { kind: 'exists' }
  | { kind: 'stopped' }
  | { kind: 'failed'; reason: 'name_taken' | 'unreadable' | { message: string } };

/** A file as the work left it: enough for the data file, and for a ZIP. */
export interface Output {
  fileName: string;
  surah: SurahNumber;
  format: AudioFormat;
  bitrateKbps: number | null;
  durationMs: number | null;
  sizeBytes: number;
  sampleRateHz: number | null;
  channels: number | null;
  /** Null until the file is fingerprinted. */
  sha256: string | null;
  crc32: number | null;
  madeFrom: Origin | null;
  /** The file's bytes, wherever they are. */
  blob: Blob;
}

export interface FileResult {
  outcome: Outcome;
  output: Output | null;
  /** The item as it is now, when the work changed its name or its content. */
  item?: Item;
  /** The name the file had before the work, when the work renamed it where it is. */
  previousName?: string;
}

export type Results = ReadonlyMap<string, FileResult>;

const failure = (error: unknown): Outcome => {
  if (error instanceof Cancelled) return { kind: 'stopped' };
  const message = error instanceof Error ? error.message : String(error);
  return { kind: 'failed', reason: message === 'unreadable_source' ? 'unreadable' : { message } };
};

/** Runs tasks a few at a time, in order. No task is started once `stopped` says so. */
async function inTurn<T>(
  tasks: readonly T[],
  limit: number,
  run: (task: T) => Promise<void>,
  stopped: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < tasks.length && !stopped()) {
      const task = tasks[next++];
      if (task !== undefined) await run(task);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, lane));
}

const mismatch = (result: JobResult) => new Error(`The worker gave an unexpected answer: ${result.kind}.`);

function retagged(result: JobResult): Extract<JobResult, { kind: 'retag' }> {
  if (result.kind !== 'retag') throw mismatch(result);
  return result;
}
function fingerprinted(result: JobResult): Extract<JobResult, { kind: 'fingerprint' }> {
  if (result.kind !== 'fingerprint') throw mismatch(result);
  return result;
}
function copied(result: JobResult): Extract<JobResult, { kind: 'copy' }> {
  if (result.kind !== 'copy') throw mismatch(result);
  return result;
}

const describe = (item: Item, fileName: string, surah: SurahNumber, blob: Blob): Output => ({
  fileName,
  surah,
  format: item.facts.format,
  bitrateKbps: item.facts.bitrateKbps,
  durationMs: item.facts.durationMs,
  sizeBytes: blob.size,
  sampleRateHz: item.facts.sampleRateHz,
  channels: item.facts.channels,
  sha256: null,
  crc32: null,
  madeFrom: null,
  blob,
});

export interface WorkContext {
  pool: WorkerPool;
  /** How many files are worked on at a time. */
  atOnce: number;
  /** Called as each file finishes. */
  onResult: (id: string, result: FileResult) => void;
  /** Called with the share done of each file being worked on; `null` when it is finished. */
  onActive: (id: string, name: string, share: number | null) => void;
}

/** The rows the work will touch: the ones that are not blocked and have a name. */
export const workable = (rows: readonly Row[]): Row[] => rows.filter((row) => !row.blocked && row.newName && row.item.surah);

// --- naming in place -------------------------------------------------------

/** Writes tags into the MP3 files and renames every file, inside the folder the person gave. */
export async function renameInFolder(
  rows: readonly Row[],
  folder: FileSystemDirectoryHandle,
  tags: RecitationTags | null,
  context: WorkContext,
): Promise<void> {
  const taken = await namesIn(folder);

  await inTurn(
    workable(rows),
    context.atOnce,
    async ({ item, newName }) => {
      if (!newName || !item.surah || !item.handle) return;
      const rename = newName !== item.name;
      try {
        if (rename && taken.has(newName)) {
          context.onResult(item.id, { outcome: { kind: 'failed', reason: 'name_taken' }, output: null });
          return;
        }
        context.onActive(item.id, item.name, 0);
        let handle = item.handle;
        let sha256: string | null = null;
        let madeFrom: Origin | null = null;
        let tagged = false;

        if (tags && item.facts.format === 'mp3') {
          const result = retagged(
            await context.pool.run({ kind: 'retag', file: await handle.getFile(), tags: fileTags(tags, item.surah) }, (share) =>
              context.onActive(item.id, item.name, share),
            ),
          );
          sha256 = result.written.sha256;
          // The same fingerprint means the file already carried exactly these tags.
          if (result.written.sha256 !== result.sourceSha256) {
            await writeTo(handle, result.written.blob);
            madeFrom = { sha256: result.sourceSha256, how: 'retagged' };
            tagged = true;
          }
        }
        if (rename) {
          handle = await renameIn(folder, handle, newName);
          taken.delete(item.name);
          taken.add(newName);
        }

        const file = await handle.getFile();
        // Writing the tags may have given the file a length header: it is measured again, so the list says what it holds now.
        const headerless = item.facts.constantBitrate === true && item.facts.lengthHeader === false;
        const measured = tagged && headerless ? await probeAudio(file, newName).catch(() => null) : null;
        // What could not be measured comes back as null facts: the earlier ones are kept then.
        const facts = measured?.format === 'mp3' && measured.durationMs !== null ? measured : { ...item.facts, sizeBytes: file.size };
        const updated: Item = { ...item, name: newName, handle, file, facts };
        context.onResult(item.id, {
          outcome: { kind: rename && tagged ? 'renamed_and_tagged' : rename ? 'renamed' : tagged ? 'tagged' : 'unchanged' },
          output: { ...describe(updated, newName, item.surah, file), sha256, madeFrom },
          item: updated,
          previousName: item.name,
        });
      } catch (error) {
        context.onResult(item.id, { outcome: failure(error), output: null });
      } finally {
        context.onActive(item.id, item.name, null);
      }
    },
    () => context.pool.isStopped,
  );
}

/** The same result as copies, for a browser that cannot write into the folder: nothing on disk is changed. */
export async function nameAsCopies(rows: readonly Row[], tags: RecitationTags | null, context: WorkContext): Promise<void> {
  await inTurn(
    workable(rows),
    context.atOnce,
    async ({ item, newName }) => {
      if (!newName || !item.surah) return;
      try {
        context.onActive(item.id, item.name, 0);
        const report = (share: number) => context.onActive(item.id, item.name, share);
        const rename = newName !== item.name;

        if (tags && item.facts.format === 'mp3') {
          const result = retagged(await context.pool.run({ kind: 'retag', file: item.file, tags: fileTags(tags, item.surah) }, report));
          const tagged = result.written.sha256 !== result.sourceSha256;
          context.onResult(item.id, {
            outcome: { kind: rename && tagged ? 'renamed_and_tagged' : rename ? 'renamed' : tagged ? 'tagged' : 'unchanged' },
            output: {
              ...describe(item, newName, item.surah, result.written.blob),
              sha256: result.written.sha256,
              crc32: result.written.crc32,
              madeFrom: tagged ? { sha256: result.sourceSha256, how: 'retagged' } : null,
            },
          });
        } else {
          const result = fingerprinted(await context.pool.run({ kind: 'fingerprint', file: item.file }, report));
          context.onResult(item.id, {
            outcome: { kind: rename ? 'renamed' : 'unchanged' },
            output: { ...describe(item, newName, item.surah, item.file), sha256: result.sha256, crc32: result.crc32 },
          });
        }
      } catch (error) {
        context.onResult(item.id, { outcome: failure(error), output: null });
      } finally {
        context.onActive(item.id, item.name, null);
      }
    },
    () => context.pool.isStopped,
  );
}

// --- making copies ---------------------------------------------------------

export interface CopyPlan {
  rows: readonly Row[];
  target: Target;
  tags: RecitationTags | null;
  /** Where the copies are written. Null keeps them in memory, for a ZIP. */
  into: FileSystemDirectoryHandle | null;
}

export async function makeCopies(plan: CopyPlan, context: WorkContext): Promise<void> {
  const { target, tags, into } = plan;
  const existing = into ? await namesIn(into) : new Set<string>();

  await inTurn(
    workable(plan.rows),
    context.atOnce,
    async ({ item, newName, notes }) => {
      if (!newName || !item.surah) return;
      const surah = item.surah;
      if (existing.has(newName)) {
        context.onResult(item.id, { outcome: { kind: 'exists' }, output: null });
        return;
      }

      try {
        context.onActive(item.id, newName, 0);
        const report = (share: number) => context.onActive(item.id, newName, share);
        const fileTagSet = tags ? fileTags(tags, surah) : null;
        let output: Output;
        let outcome: Outcome;

        if (notes.some((note) => note.kind === 'copied_as_is')) {
          // The source is already an MP3 at this bitrate: encoding it again would only lose sound.
          if (fileTagSet) {
            const result = retagged(await context.pool.run({ kind: 'retag', file: item.file, tags: fileTagSet }, report));
            const changed = result.written.sha256 !== result.sourceSha256;
            output = {
              ...describe(item, newName, surah, result.written.blob),
              sha256: result.written.sha256,
              crc32: result.written.crc32,
              madeFrom: changed ? { sha256: result.sourceSha256, how: 'retagged' } : null,
            };
          } else {
            const result = fingerprinted(await context.pool.run({ kind: 'fingerprint', file: item.file }, report));
            output = { ...describe(item, newName, surah, item.file), sha256: result.sha256, crc32: result.crc32 };
          }
          outcome = { kind: 'copied_as_is' };
        } else {
          const head = new Uint8Array(await item.file.slice(0, 16).arrayBuffer());
          const kind = sourceKindOf(head, item.name);
          const modules = await loadCodecs(codecsFor(kind, target.format));
          let result: Extract<JobResult, { kind: 'copy' }>;
          if (kind) {
            // The page fingerprints the source while the worker encodes it: the copy is not kept waiting for its origin.
            const origin = sha256OfBlob(item.file);
            origin.catch(() => undefined);
            const job = {
              kind: 'copy' as const,
              file: item.file,
              fileName: item.name,
              target,
              tags: fileTagSet,
              modules,
              sourceFingerprinted: true,
            };
            result = { ...copied(await context.pool.run(job, report)), sourceSha256: await origin };
          } else {
            // A format Raqim does not read a piece at a time: the browser decodes it whole.
            const decoded = await decodeWithBrowser(item.file).catch(() => {
              throw new Error('unreadable_source');
            });
            const job = { kind: 'copy_decoded' as const, file: item.file, ...decoded, target, tags: fileTagSet, modules };
            result = copied(
              await context.pool.run(
                job,
                report,
                decoded.channels.map((channel) => channel.buffer),
              ),
            );
          }

          // The name carries the bitrate as measured. An encoder asked for 128 gives 128, but the file decides.
          const fileName = result.bitrateKbps === target.kbps ? newName : renamedForBitrate(newName, result.bitrateKbps);
          output = {
            fileName,
            surah,
            format: target.format,
            bitrateKbps: result.bitrateKbps,
            durationMs: result.durationMs,
            sizeBytes: result.written.blob.size,
            sampleRateHz: result.sampleRateHz,
            channels: result.channels,
            sha256: result.written.sha256,
            crc32: result.written.crc32,
            madeFrom: result.sourceSha256 ? { sha256: result.sourceSha256, how: 'converted' } : null,
            blob: result.written.blob,
          };
          outcome = { kind: 'copied' };
        }

        if (into) {
          const handle = await createFile(into, output.fileName, output.blob);
          output = { ...output, blob: await handle.getFile() };
          existing.add(output.fileName);
        }
        context.onResult(item.id, { outcome, output });
      } catch (error) {
        context.onResult(item.id, { outcome: failure(error), output: null });
      } finally {
        context.onActive(item.id, newName, null);
      }
    },
    () => context.pool.isStopped,
  );
}

/** The same name with another bitrate in its bitrate field. */
function renamedForBitrate(name: string, kbps: number): string {
  const { parts } = checkFileName(name);
  const { producerCode, year, reciterCode, riwayah, wajhs, effects, surahNumber, extension } = parts;
  if (!producerCode || year === undefined || !reciterCode || !riwayah || !wajhs || effects === undefined || !surahNumber || !extension) {
    return name;
  }
  const form = name.includes(`_${riwayah.replaceAll('_', '-')}_`) ? 'full' : 'short';
  return buildFileName({ producerCode, year, reciterCode, riwayah, wajhs, bitrateKbps: kbps, effects, surahNumber, extension }, form);
}

// --- what the work leaves --------------------------------------------------

/** The outputs of the files that were done, in surah order. */
export function outputsOf(results: Results): Output[] {
  return [...results.values()].flatMap((result) => (result.output ? [result.output] : [])).sort((a, b) => a.surah - b.surah);
}

/** Fingerprints the outputs that have none yet, so each can be listed in the data file or put in a ZIP. */
export async function fingerprintAll(outputs: readonly Output[], pool: WorkerPool, atOnce: number): Promise<Output[]> {
  const done: Output[] = [...outputs];
  await inTurn(
    done.map((_, index) => index),
    atOnce,
    async (index) => {
      const output = done[index];
      if (!output || (output.sha256 !== null && output.crc32 !== null)) return;
      const result = fingerprinted(await pool.run({ kind: 'fingerprint', file: output.blob }));
      done[index] = { ...output, sha256: result.sha256, crc32: result.crc32 };
    },
  );
  return done;
}

export function recordsOf(outputs: readonly Output[]): AudioFileRecord[] {
  return outputs.flatMap((output) =>
    output.sha256 === null
      ? []
      : [
          {
            fileName: output.fileName,
            surah: output.surah,
            format: output.format,
            bitrateKbps: output.bitrateKbps,
            sha256: output.sha256,
            durationMs: output.durationMs,
            sizeBytes: output.sizeBytes,
            sampleRateHz: output.sampleRateHz,
            channels: output.channels,
            madeFrom: output.madeFrom,
          },
        ],
  );
}

export function zipOf(outputs: readonly Output[]): Blob {
  const entries: ZipEntry[] = outputs.flatMap((output) =>
    output.crc32 === null ? [] : [{ name: output.fileName, blob: output.blob, crc32: output.crc32 }],
  );
  return buildZip(entries);
}
