// Run with: node --test test/
// Builds small import folders in a temporary directory and calls the plugin
// the way Aurral does. Needs no packages and no audio tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin, { findAlbumFolders, parseFileName, readInfo, folderGuess, releasePlaces, saveClaim } from "../album-folder-import/index.js";

const root = mkdtempSync(path.join(os.tmpdir(), "afi-test-"));
const settings = { importFolder: root };

function put(rel, bytes = Buffer.from("not really audio")) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return file;
}

// A minimal MP3: an ID3v2.3 tag and one MPEG-1 Layer III frame header.
function mp3({ title, artist, album, track, lengthMs }) {
  const frame = (id, text) => {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(text, "utf8")]);
    const head = Buffer.alloc(10);
    head.write(id, 0, "latin1");
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const frames = Buffer.concat([
    frame("TIT2", title),
    frame("TPE1", artist),
    frame("TALB", album),
    frame("TRCK", String(track)),
    ...(lengthMs ? [frame("TLEN", String(lengthMs))] : []),
  ]);
  const size = frames.length;
  const header = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
  const audio = Buffer.alloc(4000);
  audio.set([0xff, 0xfb, 0x90, 0x64]); // 128 kbps, 44.1 kHz
  return Buffer.concat([header, frames, audio]);
}

// A minimal FLAC: STREAMINFO and a Vorbis comment block.
function flac(tags, seconds = 3) {
  const info = Buffer.alloc(34);
  const rate = 44100;
  const samples = rate * seconds;
  info[10] = (rate >> 12) & 0xff;
  info[11] = (rate >> 4) & 0xff;
  info[12] = (rate & 0x0f) << 4;
  info.writeUInt32BE(samples, 14);
  const vendor = Buffer.from("test");
  const entries = Object.entries(tags).map(([k, v]) => Buffer.from(`${k}=${v}`, "utf8"));
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const comment = Buffer.concat([u32(vendor.length), vendor, u32(entries.length), ...entries.flatMap((e) => [u32(e.length), e])]);
  const block = (type, body, last) => {
    const h = Buffer.alloc(4);
    h.writeUIntBE(body.length, 1, 3);
    h[0] = (last ? 0x80 : 0) | type;
    return Buffer.concat([h, body]);
  };
  return Buffer.concat([Buffer.from("fLaC"), block(0, info, false), block(4, comment, true), Buffer.alloc(64)]);
}

const titles = ["Home for Christmas", "Under My Tree", "I Never Knew the Meaning of Christmas", "Merry Christmas, Happy Holidays"];
titles.forEach((t, i) => put(`*NSYNC/NSYNC - Home For Christmas (1998) [FLAC]/0${i + 1} - ${t}.flac`, flac({ TITLE: t, ARTIST: "*NSYNC", ALBUM: "Home for Christmas", TRACKNUMBER: i + 1 })));
for (const d of [1, 2]) for (const i of [1, 2]) put(`Pink Floyd - The Wall/CD${d}/0${i} - Wall Song ${d}${i}.flac`);
put("Pink Floyd - The Wall Live/01 - In the Flesh.flac");
put("Marvin Sapp/Here I Am (2010)/Marvin Sapp - Here I Am - 06 - Wait.mp3", mp3({ title: "Wait", artist: "Marvin Sapp", album: "Here I Am", track: 6, lengthMs: 351000 }));
put("Phil Wickham/I Believe/01-06 Wait.mp3", mp3({ title: "Wait", artist: "Phil Wickham", album: "I Believe", track: 6 }));
put("Argerich/01 Concerto I.flac", Buffer.alloc(1000));
put("Argerich/01 Concerto I_639315874050506048.flac", Buffer.alloc(10)); // a cut-short retry
put("Argerich/02 Concerto II_639315874050506049.flac", Buffer.alloc(1000));
put("2012 - Piano Concerto no. 1/01-01 (TCHAIKOVSKY) Piano Concerto no. 1 in B-flat minor, op. 23_ I. Allegro non troppo.flac");
put("2012 - Piano Concerto no. 1/01-02 (TCHAIKOVSKY) Piano Concerto no. 1 in B-flat minor, op. 23_ II. Andantino semplice.flac");
put("2012 - Piano Concerto no. 1/01-05 (Frédéric Chopin) Barcarolle, op. 60.flac");
put("2012 - Piano Concerto no. 1/01-06 (Franz Schubert) Erlkönig.flac");
put("Beethoven - Sinfonie Nr. 5/1. Sinfonie Nr. 5 c-moll - Allegro con brio.flac");
put("Beethoven - Sinfonie Nr. 5/2. Sinfonie Nr. 5 c-moll - Andante con moto.flac");
put("Beethoven - Sinfonie Nr. 5/3. Sinfonie Nr. 5 c-moll - Allegro.flac");

const tracks = (names) => names.map((title, i) => ({ title, trackNumber: i + 1, discNumber: 1, durationMs: null }));
const searchAlbum = (album) => plugin.downloadSource.searchAlbum({ settings, album, upgrade: null });
const search = (track) => plugin.downloadSource.search({ settings, track: { discNumber: 1, durationMs: null, ...track }, upgrade: null });

test("finds an Artist/Album folder and copies its files", async () => {
  const album = { artist: "*NSYNC", title: "Home for Christmas", tracks: tracks(titles) };
  const [best] = await searchAlbum(album);
  assert.equal(best.title, "Home for Christmas");
  assert.equal(best.trackCount, 4);
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  await plugin.downloadSource.downloadAlbum({ settings, result: best, album, directory });
  assert.equal(readdirSync(directory).length, 4);
});

test("joins disc folders and skips a folder with fewer files than the release", async () => {
  const album = { artist: "Pink Floyd", title: "The Wall", tracks: [1, 2].flatMap((d) => [1, 2].map((i) => ({ title: `Wall Song ${d}${i}`, trackNumber: i, discNumber: d }))) };
  const results = await searchAlbum(album);
  assert.equal(results.length, 1);
  assert.equal(results[0].trackCount, 4);
});

test("keeps one file of each slskd retry, the largest", async () => {
  const folder = (await findAlbumFolders(root)).find((f) => f.dir.endsWith("Argerich"));
  assert.deepEqual(folder.files, ["01 Concerto I.flac", "02 Concerto II_639315874050506049.flac"]);
});

test("doesn't take another composer's album with the same name", async () => {
  const album = {
    artist: "Frédéric Chopin",
    title: "Piano Concerto No. 1",
    tracks: tracks(["Piano Concerto no. 1 in E minor, op. 11: I. Allegro maestoso", "Piano Concerto no. 1 in E minor, op. 11: II. Romance. Larghetto", "Piano Concerto no. 1 in E minor, op. 11: III. Rondo. Vivace"]),
  };
  assert.deepEqual(await searchAlbum(album), []);
});

test("matches a composer by surname and translated track names", async () => {
  const album = {
    artist: "Ludwig van Beethoven",
    title: "Sinfonie Nr. 5",
    tracks: tracks(["Symphony no. 5 in C minor, op. 67: I. Allegro con brio", "Symphony no. 5 in C minor, op. 67: II. Andante con moto", "Symphony no. 5 in C minor, op. 67: III. Allegro"]),
  };
  const [best] = await searchAlbum(album);
  assert.ok(best?.id.endsWith("Beethoven - Sinfonie Nr. 5"));
});

test("track search reports each file's own artist", async () => {
  const results = await search({ artist: "Marvin Sapp", title: "Wait", album: "Here I Am", trackNumber: 6 });
  assert.equal(results[0].artist, "Marvin Sapp");
  assert.equal(results[0].durationMs, 351000);
  const other = results.find((r) => r.id.includes("Phil Wickham"));
  assert.equal(other.artist, "Phil Wickham");
  assert.equal(other.data.artist, undefined, "another artist's file must not be retagged");
});

test("reads MP3 and FLAC tags", async () => {
  const info = await readInfo(path.join(root, "Marvin Sapp/Here I Am (2010)/Marvin Sapp - Here I Am - 06 - Wait.mp3"));
  assert.equal(info.title, "Wait");
  assert.equal(info.album, "Here I Am");
  const nsync = await readInfo(path.join(root, "*NSYNC/NSYNC - Home For Christmas (1998) [FLAC]/02 - Under My Tree.flac"));
  assert.equal(nsync.title, "Under My Tree");
  assert.equal(nsync.ms, 3000);
});

test("parses file and folder names", () => {
  assert.deepEqual(parseFileName("01-07 Wait.mp3"), { disc: 1, number: 7, title: "Wait" });
  assert.deepEqual(parseFileName("Marvin Sapp - Here I Am - 06 - Wait.mp3"), { disc: null, number: 6, title: "Wait" });
  assert.deepEqual(parseFileName("11. Lovin', Touchin', Squeezin'_639299225665321700.flac"), { disc: null, number: 11, title: "Lovin', Touchin', Squeezin'" });
  const dir = path.join(root, "*NSYNC/NSYNC - Home For Christmas (1998) [FLAC]");
  assert.deepEqual(folderGuess(root, dir, "01 - x.flac"), { artist: "*NSYNC", album: "Home For Christmas" });
});

test("Test names the folders it found", async () => {
  const { message } = await plugin.test({ settings });
  assert.match(message, /Found \d+ album folders/);
  assert.match(message, /Marvin Sapp\/Here I Am \(2010\)/);
});

test("numbers a one-disc download as the release's discs", async () => {
  const names = ["Alpha One", "Alpha Two", "Beta One", "Beta Two", "Beta Three"];
  const lengths = [3, 4, 5, 6, 7];
  names.forEach((t, i) =>
    put(`Evocations Box/${String(i + 1).padStart(2, "0")} ${t}.flac`, flac({ TITLE: t, ARTIST: "Pianist", ALBUM: "Evocations Box", TRACKNUMBER: `${i + 1}/5` }, lengths[i])),
  );
  const album = {
    artist: "Pianist",
    title: "Evocations Box",
    tracks: names.map((title, i) => ({ title, discNumber: i < 2 ? 1 : 2, trackNumber: i < 2 ? i + 1 : i - 1, durationMs: lengths[i] * 1000 })),
  };
  const [best] = await searchAlbum(album);
  assert.ok(best.id.endsWith("#release=tagged;copies=3"), "retagged copies are offered under an id of their own");
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  await plugin.downloadSource.downloadAlbum({ settings, result: best, album, directory });
  const third = await readInfo(path.join(directory, "2-01 Beta One.flac"));
  assert.equal(third.discnumber, "2");
  assert.equal(third.tracknumber, "1");
  assert.equal(third.title, "Beta One");
  assert.equal(third.artist, "Pianist");
  assert.equal(third.ms, 5000);
  const source = await readInfo(path.join(root, "Evocations Box/03 Beta One.flac"));
  assert.equal(source.tracknumber, "3/5", "the import folder's file is unchanged");

  // A length that disagrees means the files aren't this release: leave them.
  const off = album.tracks.map((t, i) => (i === 4 ? { ...t, durationMs: 60000 } : t));
  const files = await Promise.all(names.map(async (t, i) => ({ rel: `${String(i + 1).padStart(2, "0")} ${t}.flac`, tags: await readInfo(path.join(root, `Evocations Box/${String(i + 1).padStart(2, "0")} ${t}.flac`)) })));
  assert.equal(releasePlaces(off, files), null);
  assert.equal(releasePlaces(album.tracks, files).get("05 Beta Three.flac").track, 3);
});

test("tags copies with the release's titles and the album's artist", async () => {
  const files = ["Symphony No. 2 op. 27 (Arr. for 2 Pianos) - III. Adagio", "Suite for 2 Pianos No. 2 op. 17 - 1. Introduction"];
  files.forEach((t, i) =>
    put(`Two Pianos/0${i + 1}. ${t}.flac`, flac({ TITLE: t, ARTIST: "Daniil Trifonov", ALBUMARTIST: "Daniil Trifonov", ALBUM: "For Two", TRACKNUMBER: i + 1 }, 4 + i)),
  );
  const album = {
    artist: "Rachmaninoff",
    title: "Rachmaninoff for Two",
    releaseMbid: "3599cefd-c0b1-4bb4-917e-076a262c59de",
    tracks: [
      { title: "Symphony no. 2 in E minor, op. 27: 3. Adagio", discNumber: 1, trackNumber: 1, durationMs: 4400 },
      { title: "Suite no. 2 for 2 Pianos, op. 17: 1. Introduction. Alla marcia", discNumber: 1, trackNumber: 2, durationMs: 5000 },
    ],
  };
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  const result = { id: "x", title: album.title, artist: album.artist, data: { parts: [{ dir: path.join(root, "Two Pianos"), files: null }] } };
  await plugin.downloadSource.downloadAlbum({ settings, result, album, directory });
  const first = await readInfo(path.join(directory, "1-01 Symphony no. 2 in E minor, op. 27 3. Adagio.flac"));
  assert.equal(first.title, "Symphony no. 2 in E minor, op. 27: 3. Adagio");
  assert.equal(first.artist, "Rachmaninoff");
  assert.equal(first.album, "Rachmaninoff for Two");
  assert.equal(first.musicbrainz_albumid, album.releaseMbid);
  const source = await readInfo(path.join(root, `Two Pianos/01. ${files[0]}.flac`));
  assert.equal(source.title, files[0], "the import folder's file is unchanged");

  // With Aurral's API, each copy carries its own track's credit and recording.
  const credited = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /release-group\/rg-1\/tracks\?release=3599cefd/);
    const body = album.tracks.map((t, i) => ({
      discNumber: 1,
      trackNumber: t.trackNumber,
      releaseMbid: album.releaseMbid,
      mbid: `rec-${i + 1}`,
      credits: [{ name: i === 0 ? "Sergei Rachmaninoff" : "Other Composer", mbid: `art-${i}`, joinPhrase: "" }],
    }));
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const api = { url: "http://aurral/api", key: "k" };
    await plugin.downloadSource.downloadAlbum({ settings, api, result, album: { ...album, releaseGroupMbid: "rg-1" }, directory: credited });
  } finally {
    globalThis.fetch = realFetch;
  }
  const second = await readInfo(path.join(credited, "1-02 Suite no. 2 for 2 Pianos, op. 17 1. Introduction. Alla marcia.flac"));
  assert.equal(second.artist, "Other Composer");
  assert.equal(second.albumartist, "Rachmaninoff");
  assert.equal(second.musicbrainz_trackid, "rec-2");

  // One length more than 2 seconds off: the files keep their own tags.
  const off = { ...album, tracks: album.tracks.map((t, i) => (i === 1 ? { ...t, durationMs: 9000 } : t)) };
  const other = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  await plugin.downloadSource.downloadAlbum({ settings, result, album: off, directory: other });
  assert.equal((await readInfo(path.join(other, `01. ${files[0]}.flac`))).title, files[0]);
});

test("takes the folder chosen with Import from folder, its files in order", async () => {
  const names = ["Erste", "Zweite", "Dritte"];
  names.forEach((t, i) =>
    put(`Chosen/0${i + 1} ${t}.flac`, flac({ TITLE: t, ARTIST: "Somebody", TRACKNUMBER: i + 1 }, 3 + i)),
  );
  const album = {
    artist: "Composer",
    title: "Something Else Entirely",
    releaseMbid: "rel-1",
    releaseGroupMbid: "rg-chosen",
    // Lengths far from the files': only the person's choice ties them.
    tracks: ["First", "Second", "Third"].map((title, i) => ({ title, discNumber: 1, trackNumber: i + 1, durationMs: 60000 })),
  };
  const dataFolder = mkdtempSync(path.join(os.tmpdir(), "afi-data-"));
  assert.deepEqual(await plugin.downloadSource.searchAlbum({ settings, dataFolder, album, upgrade: null }), []);
  await saveClaim(dataFolder, album, [{ dir: path.join(root, "Chosen"), files: null }]);
  const [best] = await plugin.downloadSource.searchAlbum({ settings, dataFolder, album, upgrade: null });
  assert.equal(best.data.claimed, true);
  assert.match(best.id, /;claimed$/);
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  await plugin.downloadSource.downloadAlbum({ settings, result: best, album, directory });
  const second = await readInfo(path.join(directory, "1-02 Second.flac"));
  assert.equal(second.title, "Second");
  assert.equal(second.tracknumber, "2");
});
