// Drives the built app in a real browser, start to finish, and checks what it
// leaves on disk with ffprobe.
//
//   npm run build && node tests/e2e/flows.mjs
//
// It needs ffmpeg, and Chrome or Chromium (CHROME_PATH says where, when it is
// not in a usual place). The folder the app is "given" is a folder in the
// browser's own private file system, which has the same interface as a folder
// the person chooses.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';

const chrome =
  process.env.CHROME_PATH ??
  ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].find(existsSync);
if (!chrome) throw new Error('Set CHROME_PATH to a Chrome or Chromium.');

// RAQIM_E2E_TMP says where the test keeps its sound files and downloads, when the system's temp folder is not the place.
const work = mkdtempSync(join(process.env.RAQIM_E2E_TMP ?? tmpdir(), 'raqim-e2e-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const shots = process.env.RAQIM_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok || !detail ? '' : `\n         ${detail}`}`);
};
const same = (name, actual, expected) =>
  check(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}\n         got      ${JSON.stringify(actual)}`,
  );

// --- sound to work on ------------------------------------------------------

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const probe = (path) =>
  JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], { encoding: 'utf8' }));
const tone = (seconds, frequency) => ['-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}:sample_rate=44100`, '-ac', '2'];
function make(name, seconds, frequency, ...encoding) {
  const path = join(work, name);
  ffmpeg(...tone(seconds, frequency), ...encoding, path);
  return { name, bytes: readFileSync(path) };
}

const ready = [
  make('001.mp3', 4, 300, '-c:a', 'libmp3lame', '-b:a', '128k', '-metadata', 'title=old title'),
  make('002.mp3', 5, 320, '-c:a', 'libmp3lame', '-b:a', '64k'),
  make('Al-Kahf.mp3', 4, 340, '-c:a', 'libmp3lame', '-q:a', '6'),
  make('سورة يس.mp3', 3, 360, '-c:a', 'libmp3lame', '-b:a', '128k'),
  make('114.m4a', 3, 380, '-c:a', 'aac', '-b:a', '96k'),
  { name: 'notes.txt', bytes: Buffer.from('not audio') },
];
const originals = [
  make('001.wav', 4, 300, '-c:a', 'pcm_s16le'),
  make('002.flac', 5, 320, '-c:a', 'flac'),
  make('surah 3.wav', 3, 340, '-c:a', 'pcm_s24le'),
  make('036.mp3', 4, 360, '-c:a', 'libmp3lame', '-b:a', '320k'),
  make('112.mp3', 3, 380, '-c:a', 'libmp3lame', '-b:a', '64k'),
];
const oldForm = [1, 2, 3].map((number) =>
  make(`QR_SC1447_Ibrahim-Addosari_As-Hf_mdd_BR128_FX_00${number}.mp3`, 2, 300 + number * 20, '-c:a', 'libmp3lame', '-b:a', '128k'),
);
// Frames of silence with no padding byte and no length header, as Sound Forge writes them: at 128 kbps and 44.1 kHz,
// 417 bytes each where the bitrate asks 417.96, so the size says less sound than there is.
const silentFrames = (count, bytes, header) => {
  const out = Buffer.alloc(bytes * count);
  for (let frame = 0; frame < count; frame++) out.set(header, frame * bytes);
  return out;
};
const UNPADDED_FRAMES = 3000;
const unpadded = silentFrames(UNPADDED_FRAMES, 417, [0xff, 0xfb, 0x90, 0x00]);
const headerless = [
  // No header, but padded as an encoder pads: a player reckons its length right, and it is not pointed out.
  make('001.mp3', 4, 300, '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0'),
  { name: '067.mp3', bytes: unpadded },
  // Unpadded at 32 kbps, mono: a frame of 104 bytes has no room for the header.
  { name: '112.mp3', bytes: silentFrames(1000, 104, [0xff, 0xfb, 0x10, 0xc0]) },
];
const cover = join(work, 'cover.png');
ffmpeg('-f', 'lavfi', '-i', 'color=c=0x8c6a2c:s=1200x900', '-frames:v', '1', cover);

// --- the browser -----------------------------------------------------------

let browser = null;
const server = await preview({ preview: { port: 0, host: '127.0.0.1' }, logLevel: 'silent' });
const address = server.resolvedUrls.local[0];
browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--no-sandbox'] });

const pages = new Set();
const within = (milliseconds, promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, milliseconds))]);
// When a step cannot be taken, the page as it stood says why.
async function giveUp(error) {
  console.error(error);
  for (const page of pages) {
    if (shots && !page.isClosed())
      await within(
        5000,
        page.screenshot({ path: join(shots, 'failed.png') }).catch(() => undefined),
      );
  }
  await within(
    5000,
    browser?.close().catch(() => undefined),
  );
  process.exit(1);
}
process.on('uncaughtException', giveUp);
// No step waits this long: past it, something is stuck.
setTimeout(() => giveUp(new Error('The run did not finish in four minutes.')), 240_000).unref();

async function open({ folder = null, canWrite = true, language = 'en', theme = 'light', route = '' } = {}) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 1360, height: 900 });
  const downloads = mkdtempSync(join(work, 'downloads-'));
  const session = await page.createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId: context.id });
  pages.add(page);
  page.on('pageerror', (error) => check(`no page error (${error.message})`, false));
  page.on('console', (message) => {
    if (message.type() === 'error') check(`no console error (${message.text()})`, false);
  });

  await page.evaluateOnNewDocument(
    (settings) => {
      localStorage.setItem('raqim.language', settings.language);
      localStorage.setItem('raqim.theme', settings.theme);
      if (!settings.canWrite) delete window.showDirectoryPicker;
    },
    { language, theme, canWrite },
  );
  await page.goto(`${address}#/${route}`, { waitUntil: 'networkidle0' });

  if (folder) {
    // Fill a folder in the browser's private file system, and hand it over when the app asks for a folder.
    await page.evaluate(
      async (files) => {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle('recitation', { create: true });
        for (const file of files) {
          const handle = await directory.getFileHandle(file.name, { create: true });
          const writable = await handle.createWritable();
          await writable.write(Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0)));
          await writable.close();
        }
        window.showDirectoryPicker = async () => directory;
      },
      folder.map((file) => ({ name: file.name, base64: file.bytes.toString('base64') })),
    );
  }
  return { page, downloads, context };
}

/** The files of the given folder as they are now, under `path` inside it. */
async function read(page, path = '') {
  const files = await page.evaluate(async (inside) => {
    const root = await navigator.storage.getDirectory();
    let directory = await root.getDirectoryHandle('recitation');
    for (const part of inside.split('/').filter(Boolean)) directory = await directory.getDirectoryHandle(part);
    const found = [];
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind !== 'file') {
        found.push({ name: `${name}/`, base64: '' });
        continue;
      }
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      let text = '';
      for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
      found.push({ name, base64: btoa(text) });
    }
    return found;
  }, path);
  return new Map(files.sort((a, b) => a.name.localeCompare(b.name)).map((file) => [file.name, Buffer.from(file.base64, 'base64')]));
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const onDisk = (name, bytes) => {
  const path = join(work, `out-${name.replaceAll('/', '_')}`);
  writeFileSync(path, bytes);
  return path;
};
const button = (page, text) => page.locator(`button::-p-text(${text})`).click();
const shot = async (page, name) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
};
const field = async (page, label, value) => {
  const input = page.locator(`::-p-aria(${label})`);
  await input.fill(value);
};
async function waitForDownload(directory, pattern, timeout = 60_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const name = readdirSync(directory).find((file) => pattern.test(file) && !file.endsWith('.crdownload'));
    if (name) return join(directory, name);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`No download matching ${pattern}`);
}
// A folder read cleanly, with the recitation still to describe, opens the Recitation step by itself.
async function toRecitation(page, { straight }) {
  if (straight) {
    await page.waitForSelector('input[role="combobox"]');
    check('goes straight to the recitation when every file is read', (await text(page)).includes('found the surah of each from its name'));
  } else {
    await button(page, 'Next: Recitation');
  }
}
async function describeRecitation(page) {
  await page.locator('input[role="combobox"]').fill('dosari');
  await page.locator('[role="option"] ::-p-text(ibrahim-dosari)').click();
  await field(page, "Producer's code", 'SC');
  await field(page, 'Year', '1447');
  await field(page, "Producer's name", 'المركز السعودي للتلاوات');
  await page.locator('button.choice ::-p-text(mdd)').click();
  await page.locator('label.switch').click();
}
// What a person can read on the page: only what is shown.
// biome-ignore lint/performance/useDomNodeTextContent: textContent would include what is hidden
const text = (page) => page.evaluate(() => document.body.innerText);

// --- 1. naming and tagging files in their folder ----------------------------

console.log('\nNaming files in their folder');
{
  const { page, downloads, context } = await open({ folder: ready, route: 'name' });
  await button(page, 'Choose a folder');
  await toRecitation(page, { straight: true });
  await button(page, 'See the files');
  await page.waitForSelector('table.table tbody tr');
  same('lists the five audio files, and not the text file', await page.$$eval('tbody tr', (rows) => rows.length), 5);
  same(
    'finds each surah from its name',
    await page.$$eval('tbody tr', (rows) =>
      rows.map((row) => [row.querySelector('.cell-name').textContent, row.querySelector('select').value]),
    ),
    [
      ['001.mp3', '1'],
      ['002.mp3', '2'],
      ['Al-Kahf.mp3', '18'],
      ['سورة يس.mp3', '36'],
      ['114.m4a', '114'],
    ],
  );
  await shot(page, 'name-1-files');

  await button(page, 'Next: Recitation');
  await describeRecitation(page);
  same(
    'draws the name of surah 1 as it is described',
    await page.$eval('.namebar .fname', (name) => name.textContent),
    'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
  );
  await shot(page, 'name-2-recitation');

  await button(page, 'Next: Tags');
  await (await page.$('input[type="file"][accept^="image"]')).uploadFile(cover);
  await page.waitForSelector('.player-cover img');
  check('says the cover was cropped to a square', (await text(page)).includes('cropped from its centre'));
  await shot(page, 'name-3-tags');

  await button(page, 'Next: Review');
  same(
    'names each file by its own measured bitrate',
    await page.$$eval('tbody tr .cell-new', (cells) => cells.map((cell) => cell.textContent)),
    [
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_64kbps_FX_002.mp3',
      await page.$eval('tbody tr:nth-child(3) .cell-new', (cell) => cell.textContent),
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_036.mp3',
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_96kbps_FX_114.m4a',
    ],
  );
  check('marks the variable bitrate file', (await text(page)).includes('Variable bitrate'));
  await shot(page, 'name-4-review');

  await button(page, 'Rename and tag 5 files');
  await page.waitForSelector('.notice[data-tone="gold"] ::-p-text(5 files are done.)');
  await shot(page, 'name-5-done');

  const files = await read(page);
  const names = [...files.keys()];
  check(
    'renames every audio file and leaves the text file',
    names.length === 6 &&
      names.includes('notes.txt') &&
      names.filter((name) => name.startsWith('QR_SC1447_ibrahim-dosari_As-Hf_mdd_')).length === 5,
    names.join(', '),
  );
  const firstName = 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3';
  const first = probe(onDisk('named-001.mp3', files.get(firstName)));
  same(
    'writes the tags of the standard',
    {
      title: first.format.tags.title,
      artist: first.format.tags.artist,
      album: first.format.tags.album,
      publisher: first.format.tags.publisher,
      track: first.format.tags.track,
      genre: first.format.tags.genre,
    },
    {
      title: '001 - Al-Fatihah (The Opening) سورة الفاتحة',
      artist: 'إبراهيم الدوسري - Ibrahim Aldosari',
      album: 'المصحف المرتل برواية حفص عن عاصم بالتوسط',
      publisher: 'المركز السعودي للتلاوات',
      track: '1/114',
      genre: 'Quran',
    },
  );
  const picture = first.streams.find((stream) => stream.codec_type === 'video');
  same('writes the cover as an 800 by 800 JPEG', [picture?.codec_name, picture?.width, picture?.height], ['mjpeg', 800, 800]);
  same('keeps the sound as it was', Number(first.streams.find((stream) => stream.codec_type === 'audio').bit_rate), 128000);
  const m4aName = 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_96kbps_FX_114.m4a';
  same('renames the M4A file without changing a byte', sha(files.get(m4aName)), sha(ready[4].bytes));

  await button(page, 'Download the data file');
  const data = JSON.parse(readFileSync(await waitForDownload(downloads, /\.json$/), 'utf8'));
  if (shots) writeFileSync(join(shots, 'data-file.json'), `${JSON.stringify(data, null, 2)}\n`);
  same(
    'names the data file after the recitation',
    readdirSync(downloads).filter((name) => name.endsWith('.json')),
    ['QR_SC1447_ibrahim-dosari_As-Hf.json'],
  );
  same(
    'describes the recitation in the data file',
    [
      data.reciter.code,
      data.recitation.riwayahs,
      data.recitation.wajh,
      data.recitation.recorded.year,
      data.recitation.producer.code,
      data.standard.version,
    ],
    ['ibrahim-dosari', ['hafs_an_asim'], ['tawassut_al_munfasil'], 1447, 'SC', 'v0.1'],
  );
  same(
    'gives each file its fingerprint as it is now',
    data.audio_files.map((file) => [file.file_name, file.sha256]),
    [...files]
      .filter(([name]) => name !== 'notes.txt')
      .map(([name, bytes]) => [name, sha(bytes)])
      .sort(
        (a, b) =>
          data.audio_files.findIndex((file) => file.file_name === a[0]) - data.audio_files.findIndex((file) => file.file_name === b[0]),
      ),
  );
  const origin = data.audio_files.find((file) => file.surah_number === 1).made_from;
  same('says a tagged file was made from the file before tagging', origin, { sha256: sha(ready[0].bytes), how: 'retagged' });
  same(
    'says nothing of the origin of a file that was only renamed',
    data.audio_files.find((file) => file.surah_number === 114).made_from,
    null,
  );
  same(
    'gives the bitrate and the effects of each file',
    data.audio_files.map((file) => [file.surah_number, file.bitrate_kbps, file.effects, file.format]).slice(0, 2),
    [
      [1, 128, true, 'mp3'],
      [2, 64, true, 'mp3'],
    ],
  );
  await context.close();
}

// --- 2. files named by Raqim 1 ----------------------------------------------

console.log('\nFiles named in the older form');
{
  const { page, context } = await open({ folder: oldForm, route: 'name' });
  await button(page, 'Choose a folder');
  await page.waitForSelector('table.table tbody tr');
  check('says it read the recitation from the names', (await text(page)).includes("named in the standard's older form"));
  await button(page, 'Next: Recitation');
  same(
    'fills in the recitation from the names',
    await page.$eval('.namebar .fname', (name) => name.textContent),
    'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
  );
  await field(page, "Producer's name", 'المركز السعودي للتلاوات');
  await button(page, 'Next: Tags');
  await button(page, 'Next: Review');
  await button(page, 'Rename and tag 3 files');
  await page.waitForSelector('.notice[data-tone="gold"] ::-p-text(3 files are done.)');
  same(
    'writes the names in the new form',
    [...(await read(page)).keys()],
    [1, 2, 3].map((number) => `QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_00${number}.mp3`),
  );
  await context.close();
}

// --- 2b. files with no length header ----------------------------------------

console.log('\nFiles with no length header');
{
  const { page, context } = await open({ folder: headerless, route: 'name' });
  const statuses = () =>
    page.$$eval('tbody tr .cell-status', (cells) => cells.map((cell) => [...cell.querySelectorAll('.tag')].map((tag) => tag.textContent)));
  const trueSeconds = (UNPADDED_FRAMES * 1152) / 44100;
  await button(page, 'Choose a folder');
  await page.waitForSelector('table.table tbody tr, input[role="combobox"]');
  if (!(await page.$('input[role="combobox"]'))) await button(page, 'Next: Recitation');
  await describeRecitation(page);
  await button(page, 'Next: Tags');
  await button(page, 'Next: Review');
  await page.waitForSelector('table.table tbody tr');
  same('points out the two files whose length a player gets wrong, and not the padded one', await statuses(), [
    ['Ready'],
    ['No length header'],
    ['No length header'],
  ]);
  check('says what writing the tags does for them', (await text(page)).includes('2 files have no length header'));
  await shot(page, 'headerless-1-review');

  await button(page, 'Rename and tag 3 files');
  await page.waitForSelector('.notice[data-tone="gold"] ::-p-text(3 files are done.)');
  const files = await read(page);
  const named = (ending) => files.get([...files.keys()].find((name) => name.endsWith(ending)));
  const tagged = named('_067.mp3');
  same(
    'gives the unpadded file its true length',
    Number(probe(onDisk('067-after.mp3', tagged)).format.duration).toFixed(3),
    trueSeconds.toFixed(3),
  );
  const tagSize = (bytes) =>
    bytes.subarray(0, 3).toString('latin1') === 'ID3' ? 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]) : 0;
  same('adds one frame to it and changes none', sha(tagged.subarray(tagSize(tagged) + 417)), sha(unpadded));
  const small = named('_112.mp3');
  same('leaves the sound of the file with no room for a header as it was', sha(small.subarray(tagSize(small))), sha(headerless[2].bytes));

  // The list is read again after the work: it says what each file holds now.
  await button(page, 'Back');
  await button(page, 'Next: Review');
  await page.waitForSelector('table.table tbody tr');
  same('no longer points out the file that was given a header, and still the one that was not', await statuses(), [
    ['Already named'],
    ['Already named'],
    ['No length header', 'Already named'],
  ]);
  await shot(page, 'headerless-2-after');
  await context.close();
}

// --- 3. making copies ------------------------------------------------------

console.log('\nMaking copies');
{
  const { page, context } = await open({ folder: originals, route: 'copy' });
  await button(page, 'Choose a folder');
  await page.waitForSelector('table.table tbody tr');
  await button(page, 'Next: Recitation');
  await describeRecitation(page);
  await button(page, 'Next: Tags');
  await button(page, 'Next: Copies');
  same(
    'draws the name of the copy',
    await page.$eval('.namebar .fname', (name) => name.textContent),
    'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.m4a',
  );
  check('leaves out the 64 kbps MP3 as a source for M4A', (await text(page)).includes('M4A needs a lossless source'));
  await shot(page, 'copy-4-copies');

  await button(page, 'Make 4 copies');
  await page.waitForSelector('.notice[data-tone="gold"] ::-p-text(Finished in)', { timeout: 120_000 });
  await page.locator('tbody button::-p-text(Play)').click();
  await page.waitForSelector('.playbar audio');
  check(
    'plays a finished copy',
    await page.$eval(
      '.playbar audio',
      (audio) =>
        new Promise((resolve) =>
          audio.readyState >= 1
            ? resolve(audio.duration > 3.9)
            : audio.addEventListener('loadedmetadata', () => resolve(audio.duration > 3.9)),
        ),
    ),
  );
  await shot(page, 'copy-5-done');
  const m4a = await read(page, 'm4a_128_fx');
  same(
    'saves four M4A copies in a folder named after them',
    [...m4a.keys()],
    [1, 2, 3, 36].map((number) => `QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_${String(number).padStart(3, '0')}.m4a`),
  );
  for (const [name, seconds] of [
    ['001', 4],
    ['002', 5],
    ['003', 3],
    ['036', 4],
  ]) {
    const info = probe(onDisk(`copy-${name}.m4a`, m4a.get(`QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_${name}.m4a`)));
    const stream = info.streams[0];
    same(
      `copy ${name}: AAC-LC, the length of its source, with its title`,
      [stream.codec_name, stream.profile, Number(info.format.duration).toFixed(3), info.format.tags.title.slice(0, 3)],
      ['aac', 'LC', seconds.toFixed(3), name],
    );
  }
  same(
    'leaves the originals as they were',
    [...(await read(page))].filter(([name]) => !name.endsWith('/')).map(([name, bytes]) => [name, sha(bytes)]),
    originals.map((file) => [file.name, sha(file.bytes)]).sort((a, b) => a[0].localeCompare(b[0])),
  );

  // The same again: nothing is made twice.
  await page.waitForFunction(() => ![...document.querySelectorAll('button')].some((item) => item.textContent.startsWith('Make ')));
  check('has nothing left to make', true);
  await page.locator('::-p-aria(Bitrate)').fill('256');
  await page.locator('::-p-aria(Bitrate)').fill('128');
  await page.waitForSelector('tbody ::-p-text(The copy is already there)');
  same(
    'finds the copies that are already there',
    await page.$$eval('tbody tr', (rows) => rows.filter((row) => row.textContent.includes('The copy is already there')).length),
    4,
  );

  // MP3 copies, at 64: the 64 kbps MP3 is copied as it is, with tags.
  // The table above this button is redrawn as copies are found, which moves it: it is pressed where it is, not where it was.
  await page.$$eval('.toggle button', (buttons) => buttons.find((item) => item.textContent === 'MP3').click());
  await page.waitForFunction(() => document.querySelector('.namebar .fname').textContent.endsWith('.mp3'));
  await page.locator('::-p-aria(Bitrate)').fill('64');
  await page.waitForSelector('tbody ::-p-text(copied as it is)');
  await button(page, 'Make 5 copies');
  await page.waitForSelector('.notice[data-tone="gold"] ::-p-text(Finished in)', { timeout: 120_000 });
  const mp3 = await read(page, 'mp3_64_fx');
  same('saves five MP3 copies', mp3.size, 5);
  const copied = probe(onDisk('copy-112.mp3', mp3.get('QR_SC1447_ibrahim-dosari_As-Hf_mdd_64kbps_FX_112.mp3')));
  same(
    'the copy made as it is carries the tags',
    [copied.format.tags.title, Number(copied.streams[0].bit_rate)],
    ['112 - Al-Ikhlas (The Sincerity) سورة الإخلاص', 64000],
  );
  const encoded = probe(onDisk('copy-001.mp3', mp3.get('QR_SC1447_ibrahim-dosari_As-Hf_mdd_64kbps_FX_001.mp3')));
  same(
    'an encoded MP3 copy: 64 kbps, joint stereo, the length of its source',
    [
      encoded.streams[0].codec_name,
      Number(encoded.streams[0].bit_rate),
      encoded.streams[0].channels,
      Number(encoded.format.duration).toFixed(2),
    ],
    ['mp3', 64000, 2, '4.00'],
  );
  await context.close();
}

// --- 3b. stopping the work -------------------------------------------------

console.log('\nStopping the work');
{
  const { page, context } = await open({ folder: [], route: 'copy' });
  // Six surahs of a minute each, made in the page: long enough for a stop to land between them.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('recitation', { create: true });
    const rate = 44100;
    const frames = rate * 60;
    const bytes = new Uint8Array(44 + frames * 4);
    const view = new DataView(bytes.buffer);
    const text = (at, value) => {
      for (let index = 0; index < value.length; index++) view.setUint8(at + index, value.charCodeAt(index));
    };
    text(0, 'RIFF');
    view.setUint32(4, 36 + frames * 4, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 4, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, frames * 4, true);
    let state = 1;
    for (let at = 44; at < bytes.length; at += 2) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      view.setInt16(at, (state >> 18) - 8192, true);
    }
    for (let surah = 1; surah <= 6; surah++) {
      const handle = await directory.getFileHandle(`00${surah}.wav`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    }
    window.showDirectoryPicker = async () => directory;
  });
  await button(page, 'Choose a folder');
  await toRecitation(page, { straight: true });
  await describeRecitation(page);
  await button(page, 'Next: Tags');
  await button(page, 'Next: Copies');
  await page.$$eval('.toggle button', (buttons) => buttons.find((item) => item.textContent === 'MP3').click());
  // One file at a time, so the files after the stop are plainly not started.
  await page.locator('::-p-aria(Files at once)').fill('1');
  await button(page, 'Make 6 copies');
  await page.waitForSelector('tbody ::-p-text(Copy made)', { timeout: 120_000 });
  await button(page, 'Stop');
  await page.waitForSelector('.notice ::-p-text(Stopped after)');
  const made = [...(await read(page, 'mp3_128_fx')).keys()];
  check(
    'stops: some copies are made, and the rest are not started',
    made.length >= 1 && made.length < 6,
    `${made.length} copies in the folder`,
  );
  await new Promise((resolve) => setTimeout(resolve, 4000));
  same('makes no more copies after the stop', [...(await read(page, 'mp3_128_fx')).keys()].length, made.length);
  // Starting again takes up what is left, and only that.
  await page.waitForSelector(`button::-p-text(Make ${6 - made.length} cop)`);
  check('offers to make what is left', true);
  await context.close();
}

// --- 4. a browser that cannot write into a folder ----------------------------

console.log('\nA browser that gives files to read only');
{
  const { page, downloads, context } = await open({ canWrite: false, route: 'name' });
  check('says the result will be a ZIP', (await text(page)).includes('gives you the result as a ZIP file'));
  const paths = ready.slice(0, 3).map((file) => join(work, file.name));
  await (await page.$('input[type="file"][accept^="audio"]')).uploadFile(...paths);
  await toRecitation(page, { straight: true });
  await describeRecitation(page);
  await button(page, 'Next: Tags');
  await button(page, 'Next: Review');
  await shot(page, 'zip-4-review');
  await button(page, 'Download the files as a ZIP');
  const zip = await waitForDownload(downloads, /\.zip$/);
  const listing = execFileSync(
    'python3',
    [
      '-I',
      '-c',
      'import sys, zipfile, json\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps(sorted(z.namelist())))',
      zip,
    ],
    { encoding: 'utf8' },
  );
  check(
    'gives a ZIP of the named files, whole',
    JSON.parse(listing).length === 3 && JSON.parse(listing)[0] === 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
    listing,
  );
  execFileSync('python3', [
    '-I',
    '-c',
    'import sys, zipfile\nzipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
    zip,
    join(work, 'unzipped'),
  ]);
  same(
    'the files in the ZIP carry their tags',
    probe(join(work, 'unzipped', 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_64kbps_FX_002.mp3')).format.tags.title,
    '002 - Al-Baqarah (The Cow) سورة البقرة',
  );
  await button(page, 'For Windows (.bat)');
  const script = readFileSync(await waitForDownload(downloads, /\.bat$/), 'utf8');
  check(
    'gives a rename script',
    script.includes('if exist "001.mp3" if not exist "QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3" ren'),
  );
  await context.close();
}

// --- 5. checking names -----------------------------------------------------

console.log('\nChecking names');
{
  const { page, context } = await open({ route: 'check', language: 'ar', theme: 'dark' });
  // Put in as a paste puts it in.
  await page.focus('textarea');
  await page.keyboard.sendCharacter(
    [
      'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3',
      'QR_SC1447_Ibrahim-Addosari_As-Hf_mdd_BR128_FX_002.mp3',
      'QR_SC_ibrahim-dosari_As-Xx_128kbps_300.mp3',
    ].join('\n'),
  );
  await button(page, 'افحص');
  await page.waitForSelector('.check-item');
  same('judges each name', await page.$$eval('.check-item', (items) => items.map((item) => item.dataset.result)), ['ok', 'old', 'wrong']);
  same(
    'gives the older name in the new form',
    await page.$eval('.check-item[data-result="old"] .check-fixed .code', (code) => code.textContent),
    'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_002.mp3',
  );
  same(
    'marks the wrong fields',
    await page.$$eval('.check-item[data-result="wrong"] code[data-state="wrong"]', (codes) => codes.map((code) => code.textContent)),
    ['As-Xx', '300'],
  );
  same('is laid out right to left', await page.evaluate(() => [document.documentElement.dir, document.documentElement.lang]), [
    'rtl',
    'ar',
  ]);
  await shot(page, 'check-ar-dark');
  await context.close();
}

// --- 6. files dropped on the checker, and a name its file contradicts -------

console.log('\nFiles dropped on the checker');
{
  const { page, context } = await open({ route: 'check' });
  const dropped = [
    { name: 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_001.mp3', base64: ready[0].bytes.toString('base64') },
    // This one is named 128 and is a 64 kbps file.
    { name: 'QR_SC1447_ibrahim-dosari_As-Hf_mdd_128kbps_FX_002.mp3', base64: ready[1].bytes.toString('base64') },
  ];
  await page.evaluate((files) => {
    const data = new DataTransfer();
    for (const file of files)
      data.items.add(new File([Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))], file.name, { type: 'audio/mpeg' }));
    document.querySelector('textarea').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, dropped);
  await page.waitForSelector('.check-item');
  same('reads the dropped files', await page.$$eval('.check-item', (items) => items.map((item) => item.dataset.result)), ['ok', 'wrong']);
  check('says where a name and its file disagree', (await text(page)).includes('The name says 128 kbps, and the file measures 64.'));
  await context.close();
}

// --- 7. no connection -------------------------------------------------------

console.log('\nWithout a connection');
{
  const { page, context } = await open();
  await page.evaluate(() => navigator.serviceWorker.ready);
  const kept = await page.evaluate(async () => {
    const urls = [];
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    return urls;
  });
  same('keeps the five codec files for later', kept.filter((url) => url.endsWith('.wasm')).length, 5);
  await page.setOfflineMode(true);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('h1.title');
  check('opens again with no connection', (await text(page)).includes("Prepare a recitation's files for publishing"));
  same(
    'still has its codecs',
    await page.evaluate(
      async (urls) => (await Promise.all(urls.map((url) => fetch(url).then((response) => response.ok)))).every(Boolean),
      kept.filter((url) => url.endsWith('.wasm')),
    ),
    true,
  );
  await context.close();
}

console.log(failures ? `\n${failures} checks failed.` : '\nEvery check passed.');
await within(5000, browser.close());
process.exit(failures ? 1 : 0);
