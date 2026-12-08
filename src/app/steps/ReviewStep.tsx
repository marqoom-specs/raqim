import { useMemo, useState } from 'react';
import { automaticWorkers } from '../../convert/pool';
import { canWriteFolders, download } from '../../files/access';
import { csv, shellScript, windowsScript } from '../../files/scripts';
import { buildDataFile, dataFileName } from '../../standard/data-file';
import { surahField } from '../../standard/file-name';
import { surahOf } from '../../standard/registry';
import { recitationTags } from '../../standard/tags';
import { FileTable } from '../FileTable';
import { useI18n } from '../i18n';
import { type Item, planNames, type Row, summarize } from '../plan';
import { useSession } from '../session';
import { Button, Notice, Tag } from '../ui';
import type { Work } from '../useWork';
import { type FileResult, fingerprintAll, nameAsCopies, outputsOf, recordsOf, renameInFolder, workable, zipOf } from '../work';

/** The table of old and new names, for a spreadsheet. */
function namesTable(rows: readonly Row[]): string {
  return csv(
    ['old_name', 'surah_number', 'surah_ar', 'surah_en', 'new_name'],
    rows.map(({ item, newName }) => {
      const surah = item.surah ? surahOf(item.surah) : null;
      return [item.name, surah ? surahField(surah.number) : '', surah?.ar ?? '', surah?.en ?? '', newName ?? ''];
    }),
  );
}

export function Progress({ work, total }: { work: Work; total: number }) {
  const { t } = useI18n();
  const done = work.results.size;
  const partial = work.active.reduce((sum, file) => sum + file.share, 0);
  return (
    <div className="progress" role="status" aria-live="polite">
      <div className="actions">
        <span>{t.review.working(done, total)}</span>
        <Button size="small" onClick={work.stop}>
          {t.review.stop}
        </Button>
      </div>
      <div className="progress-bar">
        <div style={{ width: `${total ? Math.min(100, ((done + partial) / total) * 100) : 0}%` }} />
      </div>
      <div className="progress-lines">
        {work.active.map((file) => (
          <div className="progress-line" key={file.id}>
            <span className="code">{file.name}</span>
            <span className="code">{Math.round(file.share * 100)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The data file: every finished file with its fingerprint. Offered once there are finished files. */
export function DataFileButton({ work }: { work: Work }) {
  const { t } = useI18n();
  const { session } = useSession();
  const [busy, setBusy] = useState(false);
  const outputs = outputsOf(work.results);
  if (!outputs.length || work.running) return null;

  const save = async () => {
    setBusy(true);
    try {
      const size = automaticWorkers();
      const complete = await fingerprintAll(outputs, work.poolFor(size), size);
      const data = buildDataFile(session.recitation, recordsOf(complete), __RAQIM_VERSION__);
      if (data) download(dataFileName(session.recitation), new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="takeaway">
      <Button disabled={busy} onClick={() => void save()}>
        {busy ? t.review.fingerprinting : t.review.dataFile}
      </Button>
      <p className="hint">{t.review.dataFileHint}</p>
    </div>
  );
}

export function ReviewStep({ work }: { work: Work }) {
  const { t } = useI18n();
  const { session, dispatch } = useSession();
  const [copied, setCopied] = useState(false);
  const { recitation, riwayahForm, items, folder, writeTags } = session;

  const rows = useMemo(() => planNames(items, recitation, riwayahForm), [items, recitation, riwayahForm]);
  const summary = summarize(rows);
  const tags = writeTags ? recitationTags(recitation, session.tagOverrides, session.cover) : null;
  const todo = workable(rows);
  const toRename = todo.filter((row) => row.newName !== row.item.name);
  const toTag = tags ? todo.filter((row) => row.item.facts.format === 'mp3') : [];
  // A file that already has its name still needs its tags.
  const touched = new Set([...toRename, ...toTag].map((row) => row.item.id)).size;
  const headerless = todo.filter((row) => row.notes.some((note) => note.kind === 'no_length_header')).length;
  const finished = !work.running && work.results.size > 0;
  const failed = [...work.results.values()].filter((result) => result.outcome.kind === 'failed').length;

  const apply = () =>
    work.start('auto', async (context) => {
      if (!folder) return;
      const changed: Item[] = [];
      await renameInFolder(rows, folder.handle, tags, {
        ...context,
        onResult: (id, result) => {
          context.onResult(id, result);
          if (result.item) changed.push(result.item);
        },
      });
      // The list now shows the files under their new names.
      dispatch({ type: 'replace_items', items: changed });
    });

  const asZip = () =>
    work.start('auto', async (context) => {
      const made = new Map<string, FileResult>();
      await nameAsCopies(rows, tags, {
        ...context,
        onResult: (id, result) => {
          context.onResult(id, result);
          made.set(id, result);
        },
      });
      const outputs = outputsOf(made);
      if (outputs.length) download(dataFileName(recitation).replace(/\.json$/, '.zip'), zipOf(outputs));
    });

  const renames = toRename.flatMap((row) => (row.newName ? [{ from: row.item.name, to: row.newName }] : []));

  return (
    <div className="grid gap-5">
      <div className="summary-row">
        <Tag>{t.files.count(summary.files)}</Tag>
        {summary.missing.length === 0 ? (
          <Tag level="ok">{t.files.whole}</Tag>
        ) : (
          <Tag level="info" title={summary.missing.map(surahField).join(', ')}>
            {t.files.missing(summary.missing.length, summary.missing.length <= 12 ? summary.missing.map(surahField).join(', ') : '')}
          </Tag>
        )}
      </div>
      <FileTable rows={rows} mode="names" results={work.results} locked={work.running} />

      {work.running && <Progress work={work} total={todo.length} />}

      {!work.running && (
        <div className="grid gap-4">
          {finished ? (
            <Notice tone={failed ? 'stop' : 'done'}>
              {t.review.done(work.results.size - failed)} {failed > 0 && t.review.failed(failed)}{' '}
              {summary.blocked > 0 && t.review.left(summary.blocked)}
            </Notice>
          ) : (
            <p className="prose-line">
              {touched === 0 ? (
                t.review.nothing
              ) : folder ? (
                <>
                  {toRename.length > 0 && t.review.willRename(toRename.length, folder.name)}{' '}
                  {toTag.length > 0 && t.review.willTag(toTag.length)}
                </>
              ) : null}{' '}
              {summary.blocked > 0 && t.review.left(summary.blocked)}
            </p>
          )}
          {!finished && headerless > 0 && <p className="prose-line">{t.review.noLengthHeader(headerless)}</p>}

          {folder && !finished && touched > 0 && (
            <div className="actions">
              <Button kind="primary" onClick={() => void apply()}>
                {toTag.length === 0
                  ? t.review.apply(toRename.length)
                  : toRename.length === 0
                    ? t.review.applyTagsOnly(toTag.length)
                    : t.review.applyWithTags(touched)}
              </Button>
            </div>
          )}

          <div className="takeaways">
            {!folder && (
              <>
                <div className="takeaway">
                  <Button kind="primary" disabled={todo.length === 0} onClick={() => void asZip()}>
                    {t.review.zip}
                  </Button>
                  <p className="hint">{t.review.zipHint}</p>
                </div>
                <div className="takeaway">
                  <div className="actions">
                    <Button
                      disabled={!renames.length}
                      onClick={() => download('rename.bat', new Blob([windowsScript(renames)], { type: 'application/octet-stream' }))}
                    >
                      {t.review.scriptWindows}
                    </Button>
                    <Button
                      disabled={!renames.length}
                      onClick={() => download('rename.sh', new Blob([shellScript(renames)], { type: 'application/octet-stream' }))}
                    >
                      {t.review.scriptUnix}
                    </Button>
                  </div>
                  <p className="hint">
                    {t.review.script}. {t.review.scriptHint}
                  </p>
                </div>
              </>
            )}

            <DataFileButton work={work} />

            <div className="takeaway">
              <div className="actions">
                <Button
                  onClick={() =>
                    download(
                      dataFileName(recitation).replace(/\.json$/, '.csv'),
                      new Blob([namesTable(rows)], { type: 'text/csv;charset=utf-8' }),
                    )
                  }
                >
                  {t.review.table}
                </Button>
                <Button
                  onClick={() => {
                    const names = rows.flatMap((row) => (row.newName ? [row.newName] : [])).join('\n');
                    void navigator.clipboard.writeText(names).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    });
                  }}
                >
                  {copied ? t.review.copied : t.review.copyNames}
                </Button>
              </div>
            </div>
          </div>
          {!folder && canWriteFolders && <Notice>{t.files.filesOnly}</Notice>}
        </div>
      )}
    </div>
  );
}
