import { Play } from 'lucide-react';
import { useRef } from 'react';
import type { AudioFacts } from '../audio/probe';
import { surahField } from '../standard/file-name';
import { isSurahNumber, surahs } from '../standard/registry';
import { useI18n } from './i18n';
import type { Messages } from './i18n/en';
import { NOTE_LEVEL, type Note, type Row } from './plan';
import { useSession } from './session';
import { Button, type Level, NameText, Tag } from './ui';
import type { Outcome, Output, Results } from './work';

function noteText(note: Note, t: Messages): string {
  switch (note.kind) {
    case 'source_below_copy':
      return t.notes.source_below_copy(note.sourceKbps);
    case 'extension_differs':
      return t.notes.extension_differs(note.format);
    case 'copied_as_is':
      return t.notes.copied_as_is(note.kbps);
    default:
      return t.notes[note.kind];
  }
}

function outcomeTag(outcome: Outcome, t: Messages): { level: Level; text: string } {
  switch (outcome.kind) {
    case 'renamed':
      return { level: 'ok', text: t.outcomes.renamed };
    case 'tagged':
      return { level: 'ok', text: t.outcomes.tagged };
    case 'renamed_and_tagged':
      return { level: 'ok', text: t.outcomes.renamedAndTagged };
    case 'unchanged':
      return { level: 'info', text: t.outcomes.unchanged };
    case 'copied':
      return { level: 'ok', text: t.outcomes.copied };
    case 'copied_as_is':
      return { level: 'ok', text: t.outcomes.copiedAsIs };
    case 'exists':
      return { level: 'info', text: t.outcomes.exists };
    case 'stopped':
      return { level: 'warning', text: t.outcomes.stopped };
    case 'failed': {
      const reason =
        outcome.reason === 'name_taken'
          ? t.outcomes.nameTaken
          : outcome.reason === 'unreadable'
            ? t.outcomes.unreadable
            : outcome.reason.message;
      return { level: 'error', text: t.outcomes.failed(reason) };
    }
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function Measured({ facts }: { facts: AudioFacts }) {
  const { t } = useI18n();
  const rate = facts.sampleRateHz ? t.table.khz(Math.round(facts.sampleRateHz / 100) / 10) : null;
  return (
    <span className="measured code">
      <span>{facts.format === 'other' ? '?' : facts.format}</span>
      {facts.lossless ? <small>{rate}</small> : <span>{facts.bitrateKbps === null ? '?' : t.table.kbps(facts.bitrateKbps)}</span>}
      {facts.format === 'mp3' && facts.constantBitrate === false && <small>{t.table.variable}</small>}
    </span>
  );
}

/**
 * The list of files. `mode` decides what it shows beside each one: nothing
 * more while the files are being chosen, the new name when naming, the copy's
 * name when copying.
 */
export function FileTable({
  rows,
  mode,
  results,
  locked = false,
  onPlay,
  playing,
}: {
  rows: readonly Row[];
  mode: 'files' | 'names' | 'copies';
  results?: Results;
  locked?: boolean;
  /** Given when a finished copy can be listened to. */
  onPlay?: (output: Output) => void;
  /** The name of the copy being played. */
  playing?: string | null;
}) {
  const { t, language } = useI18n();
  const { session, dispatch } = useSession();
  const lastClicked = useRef<number | null>(null);
  const { selected } = session;
  const all = rows.length > 0 && rows.every((row) => selected.has(row.item.id));
  const some = rows.some((row) => selected.has(row.item.id));

  const toggle = (index: number, on: boolean, range: boolean) => {
    const from = range && lastClicked.current !== null ? Math.min(lastClicked.current, index) : index;
    const to = range && lastClicked.current !== null ? Math.max(lastClicked.current, index) : index;
    dispatch({ type: 'select', ids: rows.slice(from, to + 1).map((row) => row.item.id), on });
    lastClicked.current = index;
  };

  return (
    <div className="grid gap-3">
      {!locked && (
        <div className="table-tools">
          <Button size="small" disabled={!some} onClick={() => dispatch({ type: 'remove_selected' })}>
            {t.table.remove(selected.size)}
          </Button>
          <Button size="small" disabled={!some} onClick={() => dispatch({ type: 'keep_selected' })}>
            {t.table.keepOnly}
          </Button>
          {session.removed.length > 0 && (
            <Button size="small" onClick={() => dispatch({ type: 'restore' })}>
              {t.table.restore(session.items.length + session.removed.length)}
            </Button>
          )}
          <span className="hint">{t.table.removeHint}</span>
        </div>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              {!locked && (
                <th className="col-check">
                  <input
                    type="checkbox"
                    className="check-all"
                    aria-label={t.table.selectAll}
                    checked={all}
                    ref={(input) => {
                      if (input) input.indeterminate = some && !all;
                    }}
                    onChange={(event) => dispatch({ type: 'select', ids: rows.map((row) => row.item.id), on: event.target.checked })}
                  />
                </th>
              )}
              <th className="col-number">#</th>
              <th>{mode === 'copies' ? t.table.source : t.table.current}</th>
              <th>{t.table.surah}</th>
              <th>{t.table.measured}</th>
              {mode !== 'files' && <th>{mode === 'names' ? t.table.newName : t.table.copyName}</th>}
              <th>{t.table.status}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const { item } = row;
              const result = results?.get(item.id);
              const shown = mode === 'files' ? row.notes.filter((note) => note.kind.startsWith('surah')) : row.notes;
              const done = result ? outcomeTag(result.outcome, t) : null;
              return (
                <tr
                  key={item.id}
                  data-selected={selected.has(item.id) || (playing != null && playing === result?.output?.fileName)}
                  data-blocked={row.blocked}
                >
                  {!locked && (
                    <td className="cell-check">
                      <input
                        type="checkbox"
                        aria-label={`${t.table.select}: ${item.name}`}
                        checked={selected.has(item.id)}
                        onChange={() => undefined}
                        onClick={(event) => toggle(index, event.currentTarget.checked, event.shiftKey)}
                      />
                    </td>
                  )}
                  <td className="cell-number">{index + 1}</td>
                  <td className="cell-name">
                    <NameText name={result?.previousName ?? item.name} />
                  </td>
                  <td className="cell-surah">
                    <select
                      className="input"
                      aria-label={`${t.table.surah}: ${item.name}`}
                      disabled={locked}
                      value={item.surah ?? ''}
                      onChange={(event) => {
                        const number = Number(event.target.value);
                        dispatch({ type: 'set_surah', id: item.id, surah: isSurahNumber(number) ? number : null });
                      }}
                    >
                      <option value="">{t.table.chooseSurah}</option>
                      {surahs.map((surah) => (
                        <option key={surah.number} value={surah.number}>
                          {surahField(surah.number)} {language === 'ar' ? surah.ar : surah.en}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="cell-measured">
                    <Measured facts={item.facts} />
                  </td>
                  {mode !== 'files' && (
                    <td className="cell-new">
                      <NameText name={result?.output?.fileName ?? row.newName ?? ''} />
                    </td>
                  )}
                  <td className="cell-status">
                    <span className="tags-row">
                      {done ? (
                        <>
                          <Tag level={done.level}>{done.text}</Tag>
                          {onPlay && result?.output && (
                            <Button size="small" onClick={() => result.output && onPlay(result.output)}>
                              <Play size={12} aria-hidden />
                              {t.copies.play}
                            </Button>
                          )}
                        </>
                      ) : shown.length ? (
                        shown.map((note) => (
                          <Tag
                            key={note.kind}
                            level={NOTE_LEVEL[note.kind]}
                            title={note.kind === 'no_length_header' ? t.noteHints.no_length_header : undefined}
                          >
                            {noteText(note, t)}
                          </Tag>
                        ))
                      ) : (
                        <Tag>{t.table.ready}</Tag>
                      )}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
