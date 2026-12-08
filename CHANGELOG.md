# Changelog

## Unreleased

- **An MP3 with no length header is measured right, and given one.** Some editors (Sound Forge) write an MP3 at a constant bitrate with no header and without the padding byte in any frame: at 128 kbps every frame is 417 bytes where the bitrate asks 417.96. Measured by its size and bitrate such a file seemed 0.23% shorter than it is (al-Mulk: 394.75 s for 395.65 s), and a browser seeks in it as far off: nearly a second at the end of al-Mulk, about 16 s at the end of al-Baqarah. Raqim now counts the frames of such a file by the bytes a frame takes and points it out in the file list. When it writes the tags of an MP3 at a constant bitrate with no length header, it puts an `Info` header before the first frame, with the count of frames and a table to seek by. Every frame of sound stays as it was and the header has no LAME fields, so a player starts on the same sample as before. A file whose frames are too small to hold the header (most files at 40 kbps or less) is left as it is.
- **A long surah is made into an M4A.** A source longer than about 45 minutes failed at the end with "Maximum call stack size exceeded", so al-Baqarah had no M4A copy.
- **English surah names written another way are read**: long vowels (`Al-Faatiha`, `An-Noor`), doubled letters (`As-Saf`), `Al-Lail`, `Ad-Dhuhaa`, a dropped last `h` (`Al-Baqara`). A name one vowel from a spelling in use (`Al-Anbya`) is read too, and marked to check.
- **The reciter is offered from the file names**: when the files or their folder carry a reciter's name, like `Ibrahim Addosari - 001.mp3`, the Recitation step offers that reciter above the search.
- **A reciter other than the one kept from last time is pointed out**: when the file names point at another reciter, the Recitation step offers the change in one click.
- **Producers are remembered**: a producer's code and name, once used, are offered on the device from then on, and typing the code brings the name. Names in the standard's form bring the producer's name the same way.
- **Skip ahead**: when the recitation is already described, the Files and Recitation steps offer to go straight to the last step.
- **Fewer steps on a first run**: choosing a task on the start page opens the folder picker; a folder whose files are all read cleanly opens the Recitation step by itself; and the cover can be chosen in the Recitation step, so the Tags step can be skipped. The Review step shows the count of files and the missing surahs.
- **A faster MP3 encoder**: where the browser has 128-bit vector instructions, Raqim uses a build of LAME that uses them. It writes the same bytes about 5% sooner.
- **Faster fingerprints**: SHA-256 runs about five times faster in the browser, and the page fingerprints each source while its worker encodes it, so a copy takes no longer than the encoding itself.
- Up to 12 missing surahs are named in the Files step. It was 8.
- The summary after making copies counts the files that were left out.

## 2.0.0

Raqim is rebuilt from the start on the [Marqoom audio standard, v0.1](https://marqoom-specs.com/docs/audio). It does what Raqim 1 did, by the new standard, and it is now a web app in place of a single HTML file.

### What follows the new standard

- **The reciter** is written by the code in the reciter registry (`ibrahim-dosari`), chosen by searching any of the reciter's names. Raqim 1 wrote a typed English name (`Ibrahim-Addosari`).
- **The bitrate** is written as it is measured, then `kbps` (`128kbps`). Raqim 1 wrote `BR128`. A file is always named by its own measured bitrate, so naming has no bitrate to choose.
- **The riwayah** may be written by its short code (`As-Hf`) or its full code (`hafs-an-asim`). Al-Bazzi is `Ik-Ba`.
- **The album tag** names the style, the riwayah and the wajh: «المصحف المرتل برواية حفص عن عاصم بالتوسط». The style (murattal, mujawwad, muallim) is new.
- **The reciters, riwayahs, wajhs and surahs** are read from the standard's own registries at a recorded commit, not kept as lists inside the tool.
- **Names Raqim 1 wrote are read**: give Raqim a folder named in the older form and it fills in the recitation from the names and writes them in the new form. The checker shows each older name with its new form.

### New

- **The data file**: every finished file with its fingerprint (sha256), measured bitrate, length, size, sample rate and origin, with the reciter and the recitation, in the shape of the standard's examples.
- **Firefox and Safari**: where the browser cannot write into a folder, Raqim gives the named and tagged files, or the copies, as a ZIP. A rename script is offered for macOS and Linux as well as Windows.
- **FLAC sources** are read a piece at a time, like WAV, and MP3 sources are decoded by Raqim itself in every browser.
- **An MP3 copy records the silence its encoder added** (the LAME header), so a player that reads it starts on the same sample as the source. An M4A copy does this through its edit list, as before.
- **The checker measures files**: given files and not only names, it reports a name that its file contradicts, like `128kbps` on a file that measures 64.
- **English and Arabic**, light and dark, in the look of the Marqoom docs. It installs as an app and works with no connection.
- A phone-sized screen is supported for checking names and reading results.

### Changed

- The steps start with the files: Raqim reads them first, then asks about the recitation.
- M4A is the copy offered first, as the standard recommends it for publishing. MP3 is still there.
- A lossy source is not made into a copy at a higher bitrate than its own.
- The producer's code and name are typed, and remembered on the device. Raqim keeps no list of producers, because the standard has none.
- The MP3 and AAC encoders are the same libraries (LAME 3.100 and FDK AAC), rebuilt from their sources as separate files with a script that checks the result.

### Not carried over

- The Windows program (`Raqim.exe`). The web app installs from the browser and works offline.
- The single-file download. Raqim is opened at its address.
