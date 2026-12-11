// Run with: node --test test/
// Builds small import folders in a temporary directory and calls the plugin
// the way Aurral does. Needs no packages and no audio tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin, { findAlbumFolders, parseFileName, readInfo, folderGuess, matchAlbum, releasePlaces, saveClaim, watchClaimedAlbum, WATCH, lengthForReview, copyWithArtist, copyFlacWithComments } from "../album-folder-import/index.js";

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
  assert.ok(best.id.endsWith("#release=tagged;copies=4"), "retagged copies are offered under an id of their own");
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

// A minimal M4A: ftyp, moov (mvhd, one trak with a stco pointing into mdat,
// udta/meta/ilst), then mdat.
function m4a({ title, artist, album, track, seconds = 3 }) {
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const data = (code, payload) => {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(code);
    return box("data", h, payload);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  const trkn = Buffer.alloc(8);
  trkn.writeUInt16BE(track, 2);
  const ilst = box(
    "ilst",
    box("©nam", data(1, Buffer.from(title))),
    box("©ART", data(1, Buffer.from(artist))),
    box("©alb", data(1, Buffer.from(album))),
    box("trkn", data(0, trkn)),
    box("covr", data(13, Buffer.from("JPEGDATA"))),
  );
  const build = (offset) => {
    const stco = Buffer.alloc(12);
    stco.writeUInt32BE(1, 4);
    stco.writeUInt32BE(offset, 8);
    const trak = box("trak", box("mdia", box("minf", box("stbl", box("stco", stco)))));
    return box("moov", box("mvhd", mvhd), trak, box("udta", box("meta", Buffer.alloc(4), ilst)));
  };
  const ftyp = box("ftyp", Buffer.from("M4A \0\0\0\0M4A "));
  const moovLength = build(0).length;
  const audioAt = ftyp.length + moovLength + 8;
  return Buffer.concat([ftyp, build(audioAt), box("mdat", Buffer.from("AUDIODATA-AUDIODATA"))]);
}

test("retags MP3 and M4A copies the way it retags FLAC", async () => {
  const { copyWithComments } = await import("../album-folder-import/index.js");
  const edit = (comments) => [
    ...comments.filter((c) => !/^(TITLE|ARTIST|TRACKNUMBER|DISCNUMBER)=/i.test(c)),
    "TITLE=Release Title – ünïcode",
    "ARTIST=The Composer",
    "ALBUMARTIST=The Album Artist",
    "TRACKNUMBER=4",
    "TRACKTOTAL=12",
    "DISCNUMBER=2",
    "DISCTOTAL=2",
    "MUSICBRAINZ_TRACKID=rec-4",
    "MUSICBRAINZ_ALBUMID=rel-1",
  ];
  const out = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));

  const mp3From = put("Retag/one.mp3", Buffer.concat([mp3({ title: "Old", artist: "Old Artist", album: "Old Album", track: 1, lengthMs: 3000 }), Buffer.from("TAG"), Buffer.alloc(125)]));
  assert.equal(await copyWithComments(mp3From, path.join(out, "one.mp3"), edit), true);
  const mp3Info = await readInfo(path.join(out, "one.mp3"));
  assert.equal(mp3Info.title, "Release Title – ünïcode");
  assert.equal(mp3Info.artist, "The Composer");
  assert.equal(mp3Info.albumartist, "The Album Artist");
  assert.equal(mp3Info.album, "Old Album", "tags the edit keeps stay");
  assert.equal(mp3Info.tracknumber, "4/12");
  assert.equal(mp3Info.discnumber, "2/2");
  assert.equal(mp3Info.ms, 3000, "TLEN, a frame the edit doesn't see, is kept");
  const mp3Bytes = readFileSync(path.join(out, "one.mp3"));
  assert.ok(mp3Bytes.includes(Buffer.from("http://musicbrainz.org\0rec-4", "latin1")), "the recording goes in a MusicBrainz UFID frame");
  assert.ok(!mp3Bytes.subarray(-128).toString("latin1").startsWith("TAG"), "the old ID3v1 tag is left out");
  assert.ok(mp3Bytes.includes(Buffer.from([0xff, 0xfb, 0x90, 0x64])), "the audio is copied");

  const m4aFrom = put("Retag/two.m4a", m4a({ title: "Old", artist: "Old Artist", album: "Old Album", track: 1 }));
  assert.equal(await copyWithComments(m4aFrom, path.join(out, "two.m4a"), edit), true);
  const m4aInfo = await readInfo(path.join(out, "two.m4a"));
  assert.equal(m4aInfo.title, "Release Title – ünïcode");
  assert.equal(m4aInfo.artist, "The Composer");
  assert.equal(m4aInfo.albumartist, "The Album Artist");
  assert.equal(m4aInfo.album, "Old Album");
  assert.equal(m4aInfo.tracknumber, "4");
  assert.equal(m4aInfo.discnumber, "2");
  assert.equal(m4aInfo.ms, 3000);
  const m4aBytes = readFileSync(path.join(out, "two.m4a"));
  assert.ok(m4aBytes.includes(Buffer.from("MusicBrainz Track Id")) && m4aBytes.includes(Buffer.from("rec-4")));
  assert.ok(m4aBytes.includes(Buffer.from("JPEGDATA")), "cover art is kept");
  // The chunk offset still points at the audio, which moved as moov grew.
  const stco = m4aBytes.indexOf(Buffer.from("stco"));
  const offset = m4aBytes.readUInt32BE(stco + 12);
  assert.equal(m4aBytes.toString("latin1", offset, offset + 9), "AUDIODATA");
});

test("retags an MP3 album folder that lines up with the release", async () => {
  ["Prelude", "Serenade", "Nocturne"].forEach((t, i) =>
    put(`Silver Hours/0${i + 1} ${t}.mp3`, mp3({ title: `${t} (live)`, artist: "Player", album: "Silver Hours", track: i + 1, lengthMs: 4000 + i * 1000 })),
  );
  const album = {
    artist: "Composer",
    title: "Silver Hours",
    releaseMbid: "rel-mp3",
    tracks: [
      { title: "Prelude", discNumber: 1, trackNumber: 1, durationMs: 4000 },
      { title: "Serenade", discNumber: 1, trackNumber: 2, durationMs: 5000 },
      { title: "Nocturne", discNumber: 1, trackNumber: 3, durationMs: 6000 },
    ],
  };
  const [best] = await plugin.downloadSource.searchAlbum({ settings, album, upgrade: null });
  assert.ok(best.id.includes(";copies="), `offered as copies to retag: ${best.id}`);
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  await plugin.downloadSource.downloadAlbum({ settings, result: best, album, directory });
  const two = await readInfo(path.join(directory, "1-02 Serenade.mp3"));
  assert.equal(two.title, "Serenade");
  assert.equal(two.artist, "Composer");
  assert.equal(two.tracknumber, "2/3");
  assert.equal((await readInfo(path.join(root, "Silver Hours/02 Serenade.mp3"))).title, "Serenade (live)", "the import folder's file is unchanged");
});

test("finds a folder named for the performer when its name and track count match the release", async () => {
  ["Serenade in A - I. Hymne", "Serenade in A - II. Romanza", "Sarcasms op. 17 - 1. Tempestoso"].forEach((t, i) =>
    put(`Daniil Trifonov - Golden Age/0${i + 1}. ${t}.flac`, flac({ TITLE: t, ARTIST: "Daniil Trifonov", ALBUM: "Golden Age", TRACKNUMBER: String(i + 1) })),
  );
  const tracks = ["Serenade: Hymne", "Serenade: Romanza", "Sarcasms: Tempestoso"].map((title, i) => ({ title, discNumber: 1, trackNumber: i + 1 }));
  const found = await matchAlbum(root, { artist: "Alexander Scriabin", title: "Golden Age", tracks });
  assert.deepEqual(found.map((m) => path.basename(m.folder.dir)), ["Daniil Trifonov - Golden Age"]);
  const fewer = await matchAlbum(root, { artist: "Alexander Scriabin", title: "Golden Age", tracks: [...tracks, { title: "Encore", discNumber: 1, trackNumber: 4 }] });
  assert.equal(fewer.length, 0, "a folder with a different number of files needs more evidence");
});

test("Import from folder searches a failed track again and reports the review queue", async () => {
  const realFetch = globalThis.fetch;
  const posts = [];
  let polls = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === "POST") posts.push(url);
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (url.endsWith("/playlists/jobs?status=failed")) {
      polls++;
      return json(
        polls === 2
          ? [
              { id: "job-2", albumMbid: "rg-1", discNumber: 1, trackNumber: 2, trackName: "Two" },
              { id: "other", albumMbid: "rg-other", discNumber: 1, trackNumber: 2, trackName: "Elsewhere" },
            ]
          : [],
      );
    }
    if (url.endsWith("/retry")) return json({ success: true });
    if (url.endsWith("/status")) {
      return json({ counts: polls < 3 ? { total: 2, available: 1, pending: 1 } : { total: 2, available: 1, blocked: 1, pending: 0 } });
    }
    return new Response("{}", { status: 404 });
  };
  const everyMs = WATCH.everyMs;
  WATCH.everyMs = 1;
  try {
    const message = await watchClaimedAlbum({ url: "http://aurral", key: "k" }, { id: 7, title: "Album", releaseGroupMbid: "rg-1" }, 5000);
    assert.deepEqual(posts, ["http://aurral/playlists/jobs/job-2/retry"]);
    assert.equal(message, "Album: 1 of 2 tracks imported, 1 wait in the review queue for you to approve.");
  } finally {
    globalThis.fetch = realFetch;
    WATCH.everyMs = everyMs;
  }
});

test("a track search for a claimed album offers the file at its place, tagged for review", async () => {
  ["Hymne", "Romanza"].forEach((t, i) =>
    put(`Claimed Pianist - Bronze Age/0${i + 1}. ${t}.flac`, flac({ TITLE: t, ARTIST: "Igor Stravinsky", ALBUM: "Bronze Age", TRACKNUMBER: String(i + 1), MUSICBRAINZ_TRACKID: "old-rec" }, 3 + i)),
  );
  const dataFolder = mkdtempSync(path.join(os.tmpdir(), "afi-data-"));
  const dir = path.join(root, "Claimed Pianist - Bronze Age");
  await saveClaim(dataFolder, { artist: "Alexander Scriabin", title: "Bronze Age", releaseGroupMbid: "rg-bronze" }, [{ dir, files: null }],
    new Map([["1-1", path.join(dir, "01. Hymne.flac")], ["2-1", path.join(dir, "02. Romanza.flac")]]));
  const track = { title: "Serenade: II. Romance", artist: "Alexander Scriabin", album: "Bronze Age", albumMbid: "rg-bronze", discNumber: 2, trackNumber: 1, durationMs: 9000 };
  const [first] = await plugin.downloadSource.search({ settings, track, dataFolder });
  assert.equal(first.data.file, path.join(dir, "02. Romanza.flac"));
  assert.equal(first.title, "Serenade: II. Romance");
  const directory = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  const { path: name } = await plugin.downloadSource.download({ settings, result: first, directory });
  assert.equal(name, "2-01 Serenade II. Romance.flac");
  const info = await readInfo(path.join(directory, name));
  assert.equal(info.title, "Serenade: II. Romance");
  assert.equal(info.artist, "Alexander Scriabin");
  assert.equal(info.discnumber, "2");
  assert.equal(info.musicbrainz_trackid, undefined, "no recording ID, so Aurral checks the length");
  assert.equal((await readInfo(path.join(dir, "02. Romanza.flac"))).title, "Romanza", "the import folder's file is unchanged");
  const unclaimed = await plugin.downloadSource.search({ settings, track: { ...track, albumMbid: "rg-else", album: "Else" }, dataFolder });
  assert.ok(unclaimed.every((r) => !r.data.claimedTrack), "another album's search gets no claimed file");
});

test("a file at the track's place states no length when only the review queue would take it", () => {
  assert.equal(lengthForReview(624000, 639000), null, "15 seconds off: Aurral would drop it, so it measures it after download");
  assert.equal(lengthForReview(635037, 639000), 635037, "4 seconds off: stated, Aurral downloads it and sends it to review");
  assert.equal(lengthForReview(600000, 639000), 600000, "39 seconds off: stated, so Aurral turns it down");
  assert.equal(lengthForReview(635037, null), 635037);
});

test("the artist rewrite moves ARTISTS to PERFORMER, so the copy names only the requested artist", async () => {
  const from = put("Artists Tag/05 Seventh.flac", flac({ TITLE: "Seventh", ARTIST: "Ludwig van Beethoven", ARTISTS: "Carlos Kleiber", MUSICBRAINZ_ARTISTID: "id-1", ALBUM: "Fifth and Seventh" }));
  const dir = mkdtempSync(path.join(os.tmpdir(), "afi-out-"));
  const to = path.join(dir, "05 Seventh.flac");
  assert.equal(await copyWithArtist(from, to, "Beethoven; Wiener Philharmoniker, Carlos Kleiber"), true);
  let comments = [];
  await copyFlacWithComments(to, path.join(dir, "read.flac"), (c) => (comments = c));
  const keys = (k) => comments.filter((c) => c.startsWith(`${k}=`)).map((c) => c.slice(k.length + 1));
  assert.deepEqual(keys("ARTIST"), ["Beethoven; Wiener Philharmoniker, Carlos Kleiber"]);
  assert.deepEqual(keys("ARTISTS"), []);
  assert.deepEqual(keys("MUSICBRAINZ_ARTISTID"), []);
  assert.deepEqual(keys("PERFORMER").sort(), ["Carlos Kleiber", "Ludwig van Beethoven"]);
  assert.deepEqual(keys("TITLE"), ["Seventh"]);
});

test("a folder typed into Manual Search lists all its files, the track's own first", async () => {
  put("Typed/Odd Rip (2003)/01 aaa.mp3", mp3({ title: "aaa", artist: "Uploader", album: "Rip", track: 1 }));
  put("Typed/Odd Rip (2003)/02 bbb.mp3", mp3({ title: "bbb", artist: "Uploader", album: "Rip", track: 2 }));
  put("Typed/Odd Rip (2003)/03 Real Title.mp3", mp3({ title: "Real Title", artist: "Uploader", album: "Rip", track: 3 }));
  const typed = (input, track) => plugin.downloadSource.search({ settings, upgrade: null, input,
    track: { artist: "Requested", album: "The Album", discNumber: 1, durationMs: null, ...track } });

  // By number: the file at the track's place takes the requested artist.
  const byNumber = await typed("Typed/Odd Rip (2003)", { title: "Nothing alike", trackNumber: 2 });
  assert.deepEqual(byNumber.map((r) => r.title), ["bbb", "aaa", "Real Title"]);
  assert.equal(byNumber[0].artist, "Requested");
  assert.equal(byNumber[1].artist, "Uploader");
  // By title, given as a full path with a trailing slash.
  const byTitle = await typed(` ${path.join(root, "Typed", "Odd Rip (2003)")}/ `, { title: "Real Title", trackNumber: 9 });
  assert.equal(byTitle[0].title, "Real Title");
  assert.equal(byTitle[0].artist, "Requested");
  assert.equal(byTitle.length, 3);
  // Only folders inside the import folder.
  await assert.rejects(typed("../elsewhere", { title: "x" }), /isn't inside the import folder/);
  await assert.rejects(typed(os.tmpdir(), { title: "x" }), /isn't inside the import folder/);
  await assert.rejects(typed("Typed/Missing", { title: "x" }), /There's no folder Typed\/Missing/);
});
