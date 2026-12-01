/// <reference lib="webworker" />
// Runs one job at a time, off the page, so the page stays responsive while a surah is encoded.
import type { ByteSource, Bytes } from '../audio/bytes';
import { retaggedParts } from '../audio/id3';
import { Sha256, sha256OfSource } from '../audio/sha256';
import { crc32 } from '../files/crc32';
import { decodedSource, encode, keptFramesOf, openSource, sourceKindOf } from './convert';
import type { Job, JobResult, WorkerReply, WorkerRequest } from './jobs';

declare const self: DedicatedWorkerGlobalScope;

const PIECE = 4 * 1024 * 1024;

/** A file read a piece at a time, without waiting. Pieces are held so a decoder's many small reads cost one each. */
function fileSource(file: Blob): ByteSource {
  const reader = new FileReaderSync();
  let heldAt = -1;
  let held: Bytes = new Uint8Array(0);
  const load = (position: number, length: number): Bytes =>
    new Uint8Array(reader.readAsArrayBuffer(file.slice(position, Math.min(file.size, position + length))));
  return {
    size: file.size,
    read(position, length) {
      if (length >= PIECE) return load(position, length);
      if (position < heldAt || position + length > heldAt + held.length || heldAt < 0) {
        heldAt = position;
        held = load(position, PIECE);
      }
      return held.slice(position - heldAt, position - heldAt + length);
    },
  };
}

/** The fingerprint and the ZIP checksum of a blob, read once. */
function identify(blob: Blob, onProgress?: (share: number) => void): { sha256: string; crc32: number } {
  const reader = new FileReaderSync();
  const hash = new Sha256();
  let crc = 0;
  for (let position = 0; position < blob.size; position += PIECE) {
    const piece = new Uint8Array(reader.readAsArrayBuffer(blob.slice(position, position + PIECE)));
    hash.update(piece);
    crc = crc32(piece, crc);
    onProgress?.(Math.min(1, (position + PIECE) / blob.size));
  }
  return { sha256: hash.digest(), crc32: crc };
}

const checksum = (parts: readonly Bytes[]): number => parts.reduce((crc, part) => crc32(part, crc), 0);

/** The source is fingerprinted first; that is a small share of the work. */
const FINGERPRINT_SHARE = 0.04;

function run(job: Job, progress: (share: number) => void): JobResult {
  switch (job.kind) {
    case 'copy':
    case 'copy_decoded': {
      const source = fileSource(job.file);
      // The source is only fingerprinted: its ZIP checksum is never used. The page does it when it can, while this worker encodes.
      const ownFingerprint = !(job.kind === 'copy' && job.sourceFingerprinted);
      const share = ownFingerprint ? FINGERPRINT_SHARE : 0;
      const sourceSha256 = ownFingerprint ? sha256OfSource(source, (done) => progress(done * share)) : null;
      const onProgress = (done: number) => progress(share + done * (1 - share));

      let copy: ReturnType<typeof encode>;
      if (job.kind === 'copy') {
        const kind = sourceKindOf(source.read(0, 16), job.fileName);
        if (!kind) throw new Error('unreadable_source');
        copy = encode(openSource(kind, source, job.modules), job.modules, {
          target: job.target,
          tags: job.tags,
          keptFrames: kind === 'mp3' ? keptFramesOf(source) : [],
          onProgress,
        });
      } else {
        const [left, right] = job.channels;
        if (!left) throw new Error('unreadable_source');
        copy = encode(decodedSource(job.sampleRate, right ? [left, right] : [left]), job.modules, {
          target: job.target,
          tags: job.tags,
          onProgress,
        });
      }
      return {
        kind: 'copy',
        written: { blob: new Blob(copy.parts, { type: copy.mime }), sha256: copy.sha256, crc32: checksum(copy.parts) },
        sourceSha256,
        bitrateKbps: copy.bitrateKbps,
        durationMs: copy.durationMs,
        sampleRateHz: copy.sampleRateHz,
        channels: copy.channels,
      };
    }

    case 'retag': {
      const source = fileSource(job.file);
      const before = identify(job.file, (share) => progress(share / 2));
      // The new file is the new tag, then the old file's sound, untouched (with a length header when it had none).
      const blob = new Blob(retaggedParts(source, job.file, job.tags), { type: 'audio/mpeg' });
      const after = identify(blob, (share) => progress(0.5 + share / 2));
      return { kind: 'retag', written: { blob, ...after }, sourceSha256: before.sha256 };
    }

    case 'fingerprint':
      return { kind: 'fingerprint', ...identify(job.file, progress) };

    default: {
      const _exhaustive: never = job;
      return _exhaustive;
    }
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const { id, job } = event.data;
  const reply = (message: WorkerReply) => self.postMessage(message);
  let lastShare = -1;
  try {
    const result = run(job, (share) => {
      // A hundred steps are enough for a progress bar.
      const step = Math.floor(share * 100) / 100;
      if (step === lastShare) return;
      lastShare = step;
      reply({ id, type: 'progress', share: step });
    });
    reply({ id, type: 'done', result });
  } catch (error) {
    reply({ id, type: 'failed', message: error instanceof Error ? error.message : String(error) });
  }
});
