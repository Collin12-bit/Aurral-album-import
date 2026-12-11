// Album Folder Import: an Aurral plugin that imports whole albums from a folder.
//
// It works in two halves:
//  - a download source that finds an album in the import folder and hands its
//    audio files to Aurral, which matches each file to the release's tracks and
//    files it like any other download;
//  - menu actions that find the folder and request the album, so every missing
//    track comes in at once instead of one manual import at a time.

import { readdir, stat, mkdir, copyFile, link, open, readFile, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";

const AUDIO = new Set([
  ".flac", ".mp3", ".m4a", ".aac", ".alac", ".ogg", ".oga", ".opus",
  ".wav", ".wv", ".ape", ".aif", ".aiff", ".wma", ".dsf", ".dff",
]);
const DISC_DIR = /^(cd|disc|disk|side)[\s._-]*\w{1,3}$/i;
const MAX_DEPTH = 4;
const MAX_DIRS = 20000;

// ---------- text matching ----------

function normalize(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/&/g, " and ")
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Drops bracketed extras such as "[FLAC]", "(2012)", "(feat. X)".
function stripExtras(text) {
  return String(text ?? "").replace(/\s*[[({][^\])}]*[\])}]/g, " ");
}

function stripFeat(text) {
  return String(text ?? "").split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/i)[0];
}

const STOP = new Set(["the", "a", "an", "and", "of"]);
function tokens(text) {
  return normalize(text).split(" ").filter((t) => t && !STOP.has(t));
}

// Share of `wanted`'s tokens found in `have`, 0..1.
function coverage(wanted, have) {
  const want = tokens(wanted);
  if (want.length === 0) return 0;
  const set = new Set(tokens(have));
  return want.filter((t) => set.has(t)).length / want.length;
}

function albumNameScore(albumTitle, folderName) {
  const full = normalize(albumTitle);
  const bare = normalize(stripExtras(albumTitle));
  const folder = normalize(folderName);
  const folderBare = normalize(stripExtras(folderName));
  if (bare && (folderBare === bare || folderBare.endsWith(` ${bare}`) || folder === full)) return 1;
  // Score how much of the title the folder holds, and lightly penalise folders
  // whose name has many extra words (another album that shares a word).
  const cov = Math.max(coverage(albumTitle, folderName), coverage(stripExtras(albumTitle), folderName));
  const extra = Math.max(0, tokens(stripExtras(folderName)).length - tokens(albumTitle).length - 4);
  return Math.max(0, cov - extra * 0.05);
}

// Catalog numbers ("op. 60", "BWV 988", "K. 525") are written many ways and
// often left out of file names, so names are also compared without them.
const CATALOG = /\b(?:op|opus|bwv|kv|k|d|hob|rv|woo|sz|bb|s|l|hwv|twv)\s*\d+[a-z]?(?:\s+no\s+\d+)?\b/g;
function variants(text) {
  const full = normalize(stripExtras(stripFeat(text)));
  const bare = full.replace(CATALOG, " ").replace(/\s+/g, " ").trim();
  return [...new Set([full, bare].filter((v) => v.length >= 3))];
}

function nameHas(name, title) {
  return name.includes(` ${title} `);
}

// How the album's track names and a folder's file names agree: `share` and
// `hits` count album tracks named by some file; `fileShare` is the part of the
// folder's files that name an album track, which stays high for one disc of a
// multi-disc album.
function titleOverlap(trackTitles, fileNames) {
  const titles = trackTitles.map(variants).filter((v) => v.length > 0);
  if (titles.length === 0) return null;
  const names = fileNames.map((f) => {
    const n = normalize(path.parse(f).name);
    return [` ${n} `, ` ${n.replace(CATALOG, " ").replace(/\s+/g, " ").trim()} `];
  });
  const matches = (title, name) => title.some((t) => name.some((n) => nameHas(n, t)));
  const hits = titles.filter((title) => names.some((name) => matches(title, name))).length;
  const named = fileNames.filter((_, i) => titles.some((title) => matches(title, names[i])));
  return {
    share: hits / titles.length,
    hits,
    fileShare: names.length ? named.length / names.length : 0,
    named,
  };
}

// ---------- finding album folders ----------

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// slskd saves a file it already has as "Name_639315828204239346.flac", so a
// track downloaded again sits next to its earlier tries, which may be cut
// short. Keep one file of each name: the largest, then the newest.
const RETRY_SUFFIX = /_\d{15,}(?=\.[^.]+$)/;
export function baseName(name) {
  return name.replace(RETRY_SUFFIX, "");
}

async function dropRetryCopies(dir, names) {
  const groups = new Map();
  for (const name of names) {
    const key = baseName(name).toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const kept = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    const sized = [];
    for (const name of group) {
      try {
        const info = await stat(path.join(dir, name));
        sized.push({ name, size: info.size, time: info.mtimeMs });
      } catch {
        // Gone since the folder was listed.
      }
    }
    sized.sort((a, b) => b.size - a.size || b.time - a.time);
    if (sized[0]) kept.push(sized[0].name);
  }
  return kept;
}

// Every folder under root that holds audio files, as { dir, files }, where
// files are relative to dir. Disc folders (CD1, Disc 2) join their parent,
// except in a folder of albums, where "CD 01" next to "CD 02" may be different
// albums' discs.
export async function findAlbumFolders(root) {
  const found = new Map();
  let seen = 0;
  const top = await listDir(root);
  const topDirs = top.filter((e) => e.isDirectory() && !e.name.startsWith("."));
  const rootIsAlbum =
    top.some((e) => e.isFile() && AUDIO.has(path.extname(e.name).toLowerCase())) ||
    (topDirs.length > 0 && topDirs.every((e) => DISC_DIR.test(e.name)));
  async function walk(dir, depth) {
    if (++seen > MAX_DIRS) return;
    const entries = await listDir(dir);
    let audio = entries
      .filter((e) => e.isFile() && AUDIO.has(path.extname(e.name).toLowerCase()) && !e.name.startsWith("."))
      .map((e) => e.name);
    if (audio.length > 0) {
      audio = await dropRetryCopies(dir, audio);
      const base = path.basename(dir);
      const parent = path.dirname(dir);
      const rollUp = DISC_DIR.test(base) && dir !== root && (parent !== root || rootIsAlbum);
      const albumDir = rollUp ? parent : dir;
      const prefix = albumDir === dir ? "" : `${base}/`;
      const entry = found.get(albumDir) ?? { dir: albumDir, files: [] };
      entry.files.push(...audio.map((name) => prefix + name));
      found.set(albumDir, entry);
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("@")) {
        await walk(path.join(dir, e.name), depth + 1);
      }
    }
  }
  await walk(root, 0);
  for (const entry of found.values()) entry.files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return [...found.values()];
}

// Words that say nothing about what a file holds.
const FILLER = new Set(["track", "tracks", "audio", "cd", "disc", "disk", "side", "title", "untitled", "flac", "mp3", "remaster", "remastered", "version", "mono", "stereo", "bonus"]);

// The share of the words in a folder's file names that also appear in the
// album's title, artist, or track titles; null when the names have no words.
function fileWordShare(album, files) {
  const have = new Set(
    files.flatMap((f) => tokens(path.parse(baseName(f)).name)).filter((t) => t.length > 2 && !/^\d+$/.test(t) && !/^[ivxl]+$/.test(t) && !FILLER.has(t)),
  );
  if (have.size === 0) return null;
  const known = new Set(tokens([album.title, album.artist, ...(album.tracks ?? []).map((t) => t.title)].join(" ")));
  return [...have].filter((t) => known.has(t)).length / have.size;
}

function scoreFolder(album, folder, root) {
  const base = path.basename(folder.dir);
  const parent = folder.dir === root ? "" : path.basename(path.dirname(folder.dir));
  const nameScore = Math.max(albumNameScore(album.title, base), albumNameScore(album.title, `${parent} ${base}`) * 0.9);
  const artist = stripFeat(album.artist ?? "");
  const context = `${parent} ${base} ${folder.files.join(" ")}`;
  // Folders often name a composer or person by surname alone ("Beethoven -
  // Sinfonie Nr. 5" for Ludwig van Beethoven).
  const surname = tokens(artist).at(-1);
  const bySurname = surname && surname.length >= 4 && tokens(artist).length >= 2 && new Set(tokens(context)).has(surname) ? 0.6 : 0;
  const artistScore = artist ? Math.max(coverage(artist, context), bySurname) : 0.5;
  const titles = titleOverlap((album.tracks ?? []).map((t) => t.title), folder.files);
  const overlap = titles?.share ?? null;
  const hits = titles?.hits ?? 0;
  const fileShare = titles?.fileShare ?? 0;
  const trackScore = Math.max(overlap ?? 0, fileShare * 0.9);

  let score =
    overlap === null
      ? nameScore * 0.65 + artistScore * 0.35
      : nameScore * 0.45 + artistScore * 0.25 + trackScore * 0.3;
  // The folder the admin points at directly is that album when the tracks agree.
  if (folder.dir === root && (overlap >= 0.5 || fileShare >= 0.6) && hits >= 2) score = Math.max(score, 0.8);

  const confident =
    (nameScore >= 0.75 && (artistScore >= 0.5 || (overlap ?? 0) >= 0.4) && score >= 0.6) ||
    // Track names alone need several songs to agree: one shared title is
    // common between albums of the same artist.
    ((overlap ?? 0) >= 0.6 && hits >= 3 && (artistScore >= 0.5 || nameScore >= 0.5)) ||
    // Most of the folder's files are this album's tracks, such as one disc
    // folder ("CD 01") of a box set, whatever the folder is called.
    (fileShare >= 0.6 && hits >= 3) ||
    (folder.dir === root && fileShare >= 0.6 && hits >= 2) ||
    // The folder carries the album's name and exactly its number of tracks,
    // though it names the performer where the release names the composer
    // ("Daniil Trifonov - Silver Age" for Scriabin's). Copies are only made
    // when the files' lengths line up with the release's tracks.
    (nameScore >= 0.9 && (album.tracks?.length ?? 0) >= 3 && folder.files.length === album.tracks.length);
  // The files are named, but for none of the album's tracks: when their words
  // are mostly not the album's either, the folder is another album with a
  // similar name, like another composer's "Piano Concerto No. 1".
  const words = fileWordShare(album, folder.files);
  const otherMusic = (album.tracks?.length ?? 0) >= 3 && hits === 0 && words !== null && words < 0.5;
  return {
    score,
    confident: confident && !otherMusic,
    nameScore,
    artistScore,
    overlap,
    fileShare,
    hits,
    named: titles?.named ?? [],
  };
}

export async function matchAlbum(root, album) {
  return (await scoreFolders(root, album)).filter((m) => m.confident);
}

async function scoreFolders(root, album) {
  const folders = await findAlbumFolders(root);
  return folders
    .map((folder) => ({ folder, ...scoreFolder(album, folder, root) }))
    .sort((a, b) => b.score - a.score);
}

const isDisc = (dir) => DISC_DIR.test(path.basename(dir));

// The ways to import an album, best first. Each is a list of parts: a folder,
// and either all its audio files or only the named ones. When an album's discs
// sit in separate disc folders ("CD 01", "CD 03"), and maybe one shares a
// folder with another album, the first plan takes every disc at once.
export async function planImports(root, album) {
  const scored = await scoreFolders(root, album);
  const confident = scored.filter((m) => m.confident);
  const plans = confident.slice(0, 5).map((m) => ({ parts: [{ dir: m.folder.dir, files: m.folder.files }], score: m.score }));

  const discs = confident.filter((m) => isDisc(m.folder.dir));
  if (discs.length > 0) {
    const parent = path.dirname(discs[0].folder.dir);
    const whole = discs.filter((m) => path.dirname(m.folder.dir) === parent);
    // A disc folder that also holds another album gives only the files named
    // for this album's tracks.
    const partial = scored.filter(
      (m) => !m.confident && isDisc(m.folder.dir) && path.dirname(m.folder.dir) === parent && m.hits >= 1 && m.named.length > 0,
    );
    if (whole.length + partial.length >= 2) {
      const parts = [
        ...whole.map((m) => ({ dir: m.folder.dir, files: m.folder.files })),
        ...partial.map((m) => ({ dir: m.folder.dir, files: m.named })),
      ].sort((a, b) => a.dir.localeCompare(b.dir, undefined, { numeric: true }));
      plans.unshift({ parts, score: 1 });
    }
  }

  // The folder pointed at holds this album among other music: take its tracks.
  const self = scored.find((m) => m.folder.dir === root);
  if (plans.length === 0 && self && self.hits >= 2 && self.named.length > 0) {
    plans.push({ parts: [{ dir: root, files: self.named }], score: self.score });
  }
  return plans;
}

function fileCount(plan) {
  return plan.parts.reduce((n, p) => n + p.files.length, 0);
}

// ---------- reading tags ----------

const TAG_KEYS = ["ALBUM", "ALBUMARTIST", "ARTIST", "DISCNUMBER", "TRACKNUMBER", "TITLE", "MUSICBRAINZ_ALBUMID", "MUSICBRAINZ_TRACKID"];

// Reads a file's length and its album, artist, disc, track, and title tags from
// FLAC, MP3 (ID3v2), or MP4/M4A files. Returns null for other formats or when
// the file can't be read.
export async function readInfo(file) {
  const ext = path.extname(file).toLowerCase();
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return null;
  }
  try {
    if (ext === ".flac") return await readFlac(handle);
    if (ext === ".mp3") return await readMp3(handle);
    if ([".m4a", ".mp4", ".alac", ".aac"].includes(ext)) return await readMp4(handle);
    return null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

// Kept for the log lines and older callers.
export const readFlacInfo = readInfo;

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function readFlac(handle) {
  let pos = 0;
  // Some taggers put an ID3 tag in front of the FLAC stream.
  const id3 = await readAt(handle, 0, 10);
  if (id3.length === 10 && id3.toString("latin1", 0, 3) === "ID3") {
    pos = 10 + synchsafe(id3, 6) + (id3[5] & 0x10 ? 10 : 0);
  }
  if ((await readAt(handle, pos, 4)).toString("latin1") !== "fLaC") return null;
  const info = {};
  pos += 4;
  for (let block = 0; block < 64; block++) {
    const hdr = await readAt(handle, pos, 4);
    if (hdr.length < 4) break;
    const last = (hdr[0] & 0x80) !== 0;
    const type = hdr[0] & 0x7f;
    const size = hdr.readUIntBE(1, 3);
    if (type === 0 || type === 4) {
      const body = await readAt(handle, pos + 4, Math.min(size, 1 << 20));
      if (type === 0 && body.length >= 18) {
        const rate = (body[10] << 12) | (body[11] << 4) | (body[12] >> 4);
        const samples = (body[13] & 0x0f) * 2 ** 32 + body.readUInt32BE(14);
        if (rate > 0 && samples > 0) info.ms = Math.round((samples / rate) * 1000);
      } else if (type === 4) {
        let o = 0;
        const vendor = body.readUInt32LE(o);
        o += 4 + vendor;
        const count = body.readUInt32LE(o);
        o += 4;
        for (let i = 0; i < count && o + 4 <= body.length; i++) {
          const len = body.readUInt32LE(o);
          const text = body.toString("utf8", o + 4, Math.min(body.length, o + 4 + len));
          o += 4 + len;
          const eq = text.indexOf("=");
          const key = text.slice(0, eq).toUpperCase();
          if (TAG_KEYS.includes(key)) info[key.toLowerCase()] ??= text.slice(eq + 1);
        }
      }
    }
    pos += 4 + size;
    if (last) break;
  }
  return info;
}

function synchsafe(buffer, offset) {
  return ((buffer[offset] & 0x7f) << 21) | ((buffer[offset + 1] & 0x7f) << 14) | ((buffer[offset + 2] & 0x7f) << 7) | (buffer[offset + 3] & 0x7f);
}

function id3Text(body) {
  const encoding = body[0];
  let text;
  if (encoding === 1 || encoding === 2) {
    let data = body.subarray(1);
    let bigEndian = encoding === 2;
    if (data[0] === 0xfe && data[1] === 0xff) {
      bigEndian = true;
      data = data.subarray(2);
    } else if (data[0] === 0xff && data[1] === 0xfe) {
      data = data.subarray(2);
    }
    data = Buffer.from(data.subarray(0, data.length - (data.length % 2)));
    if (bigEndian) data.swap16();
    text = data.toString("utf16le");
  } else {
    text = body.toString(encoding === 3 ? "utf8" : "latin1", 1);
  }
  // ID3v2.4 separates several values with NUL; keep the first.
  return text.split("\0")[0].trim();
}

const ID3_FRAMES = {
  TIT2: "title", TT2: "title",
  TPE1: "artist", TP1: "artist",
  TPE2: "albumartist", TP2: "albumartist",
  TALB: "album", TAL: "album",
  TRCK: "tracknumber", TRK: "tracknumber",
  TPOS: "discnumber", TPA: "discnumber",
  TLEN: "tlen", TLE: "tlen",
};

async function readMp3(handle) {
  const info = {};
  let audioStart = 0;
  const head = await readAt(handle, 0, 10);
  if (head.length === 10 && head.toString("latin1", 0, 3) === "ID3") {
    const major = head[3];
    const flags = head[5];
    const size = synchsafe(head, 6);
    audioStart = 10 + size + (flags & 0x10 ? 10 : 0);
    const tag = await readAt(handle, 10, Math.min(size, 4 << 20));
    let o = 0;
    if (flags & 0x40 && major >= 3) o += major === 4 ? synchsafe(tag, 0) : tag.readUInt32BE(0) + 4;
    const idLength = major === 2 ? 3 : 4;
    const headerLength = major === 2 ? 6 : 10;
    while (o + headerLength <= tag.length) {
      const id = tag.toString("latin1", o, o + idLength);
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const frameSize =
        major === 2 ? tag.readUIntBE(o + 3, 3) : major === 4 ? synchsafe(tag, o + 4) : tag.readUInt32BE(o + 4);
      const body = tag.subarray(o + headerLength, o + headerLength + frameSize);
      const key = ID3_FRAMES[id];
      if (key && body.length > 1) info[key] ??= id3Text(body);
      o += headerLength + frameSize;
    }
  }
  if (info.tlen && Number(info.tlen) > 0) info.ms = Number(info.tlen);
  delete info.tlen;
  if (info.ms == null) {
    const ms = await mp3Length(handle, audioStart);
    if (ms) info.ms = ms;
  }
  return info;
}

// The length of an MP3 from its Xing/Info or VBRI header, or from its bitrate.
async function mp3Length(handle, start) {
  const chunk = await readAt(handle, start, 64 * 1024);
  let i = 0;
  while (i + 4 <= chunk.length && !(chunk[i] === 0xff && (chunk[i + 1] & 0xe0) === 0xe0)) i++;
  if (i + 4 > chunk.length) return null;
  const b1 = chunk[i + 1];
  const b2 = chunk[i + 2];
  const b3 = chunk[i + 3];
  const version = (b1 >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layer = (b1 >> 1) & 3; // 1 = Layer III
  if (version === 1 || layer !== 1) return null;
  const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }[version];
  const rate = rates[(b2 >> 2) & 3];
  if (!rate) return null;
  const mono = (b3 >> 6) === 3;
  const samplesPerFrame = version === 3 ? 1152 : 576;
  const sideInfo = version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const xing = i + 4 + sideInfo;
  const tag = chunk.toString("latin1", xing, xing + 4);
  if ((tag === "Xing" || tag === "Info") && chunk[xing + 7] & 1) {
    const frames = chunk.readUInt32BE(xing + 8);
    return Math.round((frames * samplesPerFrame * 1000) / rate);
  }
  if (chunk.toString("latin1", i + 36, i + 40) === "VBRI") {
    const frames = chunk.readUInt32BE(i + 36 + 14);
    return Math.round((frames * samplesPerFrame * 1000) / rate);
  }
  const kbps =
    version === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][(b2 >> 4) & 15]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][(b2 >> 4) & 15];
  if (!kbps) return null;
  const { size } = await handle.stat();
  return Math.round(((size - start - i) * 8) / kbps);
}

const MP4_KEYS = {
  "©nam": "title",
  "©ART": "artist",
  aART: "albumartist",
  "©alb": "album",
};

async function readMp4(handle) {
  const { size: fileSize } = await handle.stat();
  // Find moov among the top-level boxes; it may be at the end of the file.
  let pos = 0;
  let moov = null;
  for (let n = 0; n < 1000 && pos + 8 <= fileSize; n++) {
    const hdr = await readAt(handle, pos, 16);
    if (hdr.length < 8) break;
    let size = hdr.readUInt32BE(0);
    const type = hdr.toString("latin1", 4, 8);
    let headerLength = 8;
    if (size === 1 && hdr.length >= 16) {
      size = Number(hdr.readBigUInt64BE(8));
      headerLength = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerLength) break;
    if (type === "moov") {
      moov = await readAt(handle, pos + headerLength, Math.min(size - headerLength, 32 << 20));
      break;
    }
    pos += size;
  }
  if (!moov) return null;
  const info = {};
  const boxes = (buffer, from, to, visit) => {
    let o = from;
    while (o + 8 <= to) {
      const size = buffer.readUInt32BE(o);
      const type = buffer.toString("latin1", o + 4, o + 8);
      if (size < 8 || o + size > to) break;
      visit(type, o + 8, o + size);
      o += size;
    }
  };
  boxes(moov, 0, moov.length, (type, start, end) => {
    if (type === "mvhd") {
      const version = moov[start];
      const scale = version === 1 ? moov.readUInt32BE(start + 20) : moov.readUInt32BE(start + 12);
      const duration = version === 1 ? Number(moov.readBigUInt64BE(start + 24)) : moov.readUInt32BE(start + 16);
      if (scale > 0 && duration > 0) info.ms = Math.round((duration / scale) * 1000);
    }
    if (type !== "udta") return;
    boxes(moov, start, end, (type, start, end) => {
      if (type !== "meta") return;
      boxes(moov, start + 4, end, (type, start, end) => {
        if (type !== "ilst") return;
        boxes(moov, start, end, (key, start, end) => {
          boxes(moov, start, end, (type, start, end) => {
            if (type !== "data" || end - start < 8) return;
            const value = moov.subarray(start + 8, end);
            if (MP4_KEYS[key]) info[MP4_KEYS[key]] ??= value.toString("utf8").trim();
            if ((key === "trkn" || key === "disk") && value.length >= 4) {
              const number = value.readUInt16BE(2);
              if (number) info[key === "trkn" ? "tracknumber" : "discnumber"] ??= String(number);
            }
          });
        });
      });
    });
  });
  return info;
}

// Disc, track number and title from a file name such as "01 - Title.flac",
// "1-07 Title.flac", "Artist - Album - 06 - Title.mp3", or "2. Title.m4a".
export function parseFileName(rel) {
  const name = path.parse(baseName(path.basename(rel))).name.trim();
  let m = name.match(/^(\d{1,2})[-.](\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/);
  if (m) return { disc: Number(m[1]), number: Number(m[2]), title: m[3].trim() };
  m = name.match(/^(\d{1,3})(?:\s*[-.)_]\s*|\s+)(.+)$/);
  if (m) return { disc: null, number: Number(m[1]), title: m[2].trim() };
  m = name.match(/^.+?\s-\s(\d{1,3})\s-\s(.+)$/);
  if (m) return { disc: null, number: Number(m[1]), title: m[2].trim() };
  return { disc: null, number: null, title: name };
}

// An album or artist name from a folder name: drops a year or format in
// brackets, like "Here I Am (2010)" or "Album [FLAC 24-96]".
function cleanFolderName(name) {
  return String(name ?? "")
    .replace(/\s*[[({]\s*(?:\d{4}|flac|mp3|m4a|aac|alac|wav|web|cd|vinyl|\d{2,3}\s*kbps|v0|320|24[- ]?bit|16[- ]?bit|[\d.]+\s*-\s*[\d.]+|[^\])}]*\b(?:flac|mp3|kbps|bit|khz)\b[^\])}]*)\s*[\])}]/gi, "")
    .replace(/_/g, " ")
    .trim();
}

// Copies a FLAC file with ARTIST and ALBUMARTIST set to `artist`, keeping the
// file's own artists as PERFORMER. Classical rips often tag the orchestra as the
// artist; Aurral checks a file's artist against the album's, so it would turn
// the file down. Returns false, copying nothing, when `from` isn't a FLAC file.
export async function copyWithArtist(from, to, artist) {
  return copyWithComments(from, to, (comments) => {
    const keyOf = (comment) => comment.slice(0, comment.indexOf("=")).toUpperCase();
    const valueOf = (comment) => comment.slice(comment.indexOf("=") + 1);
    const performers = new Set(comments.filter((c) => keyOf(c) === "PERFORMER").map(valueOf));
    // Aurral reads a file's artists from ARTISTS too, so those move to
    // PERFORMER with the rest: a leftover "Carlos Kleiber" there makes the
    // copy's artist only partly match the requested one.
    const credited = comments.filter((c) => ["ARTIST", "ALBUMARTIST", "ARTISTS"].includes(keyOf(c))).map(valueOf);
    const kept = comments.filter((c) => !["ARTIST", "ALBUMARTIST", "ARTISTS", "MUSICBRAINZ_ARTISTID", "MUSICBRAINZ_ALBUMARTISTID"].includes(keyOf(c)));
    for (const name of credited) {
      if (name !== artist && !performers.has(name)) {
        performers.add(name);
        kept.push(`PERFORMER=${name}`);
      }
    }
    kept.push(`ARTIST=${artist}`, `ALBUMARTIST=${artist}`);
    return kept;
  });
}

// Copies a FLAC file with its Vorbis comments changed by `edit`, which gets
// and returns the comments as "KEY=value" strings. The audio is copied as is.
// Returns false, copying nothing, when `from` isn't a plain FLAC file.
export async function copyFlacWithComments(from, to, edit) {
  const handle = await open(from, "r");
  const blocks = [];
  let audioStart = 0;
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    if (head.toString("latin1") !== "fLaC") return false;
    let pos = 4;
    for (;;) {
      const hdr = Buffer.alloc(4);
      const { bytesRead } = await handle.read(hdr, 0, 4, pos);
      if (bytesRead < 4) return false;
      const size = hdr.readUIntBE(1, 3);
      const body = Buffer.alloc(size);
      await handle.read(body, 0, size, pos + 4);
      blocks.push({ type: hdr[0] & 0x7f, body });
      pos += 4 + size;
      if (hdr[0] & 0x80) break;
    }
    audioStart = pos;
  } finally {
    await handle.close();
  }

  let vendor = Buffer.from("Album Folder Import");
  let comments = [];
  const old = blocks.find((b) => b.type === 4);
  if (old) {
    const body = old.body;
    const vendorLength = body.readUInt32LE(0);
    vendor = body.subarray(4, 4 + vendorLength);
    let o = 4 + vendorLength;
    const count = body.readUInt32LE(o);
    o += 4;
    for (let i = 0; i < count && o + 4 <= body.length; i++) {
      const length = body.readUInt32LE(o);
      comments.push(body.toString("utf8", o + 4, o + 4 + length));
      o += 4 + length;
    }
  }
  comments = edit(comments);

  const parts = [];
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  parts.push(u32(vendor.length), vendor, u32(comments.length));
  for (const c of comments) {
    const text = Buffer.from(c, "utf8");
    parts.push(u32(text.length), text);
  }
  const comment = { type: 4, body: Buffer.concat(parts) };
  const kept = blocks.filter((b) => b.type !== 4);
  kept.splice(old ? blocks.indexOf(old) : 1, 0, comment);

  const header = [Buffer.from("fLaC", "latin1")];
  kept.forEach((b, i) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUIntBE(b.body.length, 1, 3);
    hdr[0] = (i === kept.length - 1 ? 0x80 : 0) | b.type;
    header.push(hdr, b.body);
  });
  const out = await open(to, "w");
  try {
    await out.write(Buffer.concat(header));
  } finally {
    await out.close();
  }
  await pipeline(createReadStream(from, { start: audioStart }), createWriteStream(to, { flags: "a" }));
  return true;
}

// Copies an audio file with its tags changed by `edit`, which gets and returns
// the tags as Vorbis-style "KEY=value" strings, whatever the format: FLAC
// comments, MP3 ID3v2 frames, or MP4/M4A iTunes atoms. Tags the edit doesn't
// see, such as cover art, are kept. The audio is copied as is. Returns false,
// copying nothing, for a format or a file it can't rewrite.
export async function copyWithComments(from, to, edit) {
  const ext = path.extname(from).toLowerCase();
  if (ext === ".flac") return copyFlacWithComments(from, to, edit);
  if (ext === ".mp3") return copyMp3WithComments(from, to, edit);
  if (MP4_EXTENSIONS.includes(ext)) return copyMp4WithComments(from, to, edit);
  return false;
}

const MP4_EXTENSIONS = [".m4a", ".mp4", ".alac", ".aac"];
export const TAGGABLE = [".flac", ".mp3", ...MP4_EXTENSIONS];

// Writes `head`, then bytes start..end-1 of `from`, to `to`.
async function writeWithAudio(to, head, from, start, end, tail = null) {
  const out = await open(to, "w");
  try {
    await out.write(head);
  } finally {
    await out.close();
  }
  if (end > start) {
    await pipeline(createReadStream(from, { start, end: end - 1 }), createWriteStream(to, { flags: "a" }));
  }
  if (tail) {
    const again = await open(to, "a");
    try {
      await again.write(tail);
    } finally {
      await again.close();
    }
  }
}

// The keys an edit sees, and how each format stores them. Any other key is
// kept in a free-form field: TXXX in ID3, "----" in MP4.
const ID3_TEXT = { TITLE: "TIT2", ARTIST: "TPE1", ALBUMARTIST: "TPE2", ALBUM: "TALB", SUBTITLE: "TIT3" };
const FREEFORM_NAMES = {
  MUSICBRAINZ_ALBUMID: "MusicBrainz Album Id",
  MUSICBRAINZ_ARTISTID: "MusicBrainz Artist Id",
  MUSICBRAINZ_ALBUMARTISTID: "MusicBrainz Album Artist Id",
  MUSICBRAINZ_RELEASEGROUPID: "MusicBrainz Release Group Id",
  MUSICBRAINZ_RELEASETRACKID: "MusicBrainz Release Track Id",
};
const MUSICBRAINZ_UFID = "http://musicbrainz.org";

function freeformKey(name) {
  const known = Object.entries(FREEFORM_NAMES).find(([, n]) => n.toLowerCase() === name.toLowerCase());
  if (known) return known[0];
  if (name.toLowerCase() === "musicbrainz track id") return "MUSICBRAINZ_TRACKID";
  return name.toUpperCase();
}

function freeformName(key) {
  return FREEFORM_NAMES[key] ?? key;
}

// Splits "3/12" into the number and the total.
function numberAndTotal(text) {
  const [number, total] = String(text ?? "").split("/").map((s) => s.trim());
  return { number: number || null, total: total || null };
}

function groupComments(comments) {
  const values = new Map();
  for (const c of comments) {
    const eq = c.indexOf("=");
    if (eq <= 0) continue;
    const key = c.slice(0, eq).toUpperCase();
    if (!values.has(key)) values.set(key, []);
    values.get(key).push(c.slice(eq + 1));
  }
  return values;
}

// ---- MP3 (ID3v2) ----

function id3Strings(body, encoding) {
  // The NUL-separated strings of a text body in its encoding.
  if (encoding === 1 || encoding === 2) {
    const out = [];
    let start = 0;
    for (let i = 0; i + 1 < body.length; i += 2) {
      if (body[i] === 0 && body[i + 1] === 0) {
        out.push(body.subarray(start, i));
        start = i + 2;
      }
    }
    out.push(body.subarray(start));
    return out.map((part) => {
      let data = part;
      let bigEndian = encoding === 2;
      if (data[0] === 0xfe && data[1] === 0xff) {
        bigEndian = true;
        data = data.subarray(2);
      } else if (data[0] === 0xff && data[1] === 0xfe) {
        bigEndian = false;
        data = data.subarray(2);
      }
      data = Buffer.from(data.subarray(0, data.length - (data.length % 2)));
      if (bigEndian) data.swap16();
      return data.toString("utf16le");
    });
  }
  return body.toString(encoding === 3 ? "utf8" : "latin1").split("\0");
}

function readId3Frames(tag, major) {
  const frames = [];
  let o = 0;
  while (o + 10 <= tag.length) {
    const id = tag.toString("latin1", o, o + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = major === 4 ? synchsafe(tag, o + 4) : tag.readUInt32BE(o + 4);
    if (o + 10 + size > tag.length) break;
    frames.push({ id, flags: tag.subarray(o + 8, o + 10), body: tag.subarray(o + 10, o + 10 + size) });
    o += 10 + size;
  }
  return frames;
}

function synchsafeBytes(n) {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

function id3Frame(id, body, major) {
  const head = Buffer.alloc(10);
  head.write(id, 0, "latin1");
  if (major === 4) synchsafeBytes(body.length).copy(head, 4);
  else head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

// A text value in the tag's encoding: UTF-8 in ID3v2.4, UTF-16 in ID3v2.3.
function id3Encode(text, major) {
  if (major === 4) return Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function id3Nul(major) {
  return Buffer.alloc(major === 4 ? 1 : 2);
}

function id3TextFrame(id, values, major) {
  const encoding = Buffer.from([major === 4 ? 3 : 1]);
  const text = major === 4 ? values.join("\0") : values.join("/");
  return id3Frame(id, Buffer.concat([encoding, id3Encode(text, major)]), major);
}

function id3UserFrame(name, values, major) {
  const encoding = Buffer.from([major === 4 ? 3 : 1]);
  const value = major === 4 ? values.join("\0") : values.join("/");
  return id3Frame("TXXX", Buffer.concat([encoding, id3Encode(name, major), id3Nul(major), id3Encode(value, major)]), major);
}

export async function copyMp3WithComments(from, to, edit) {
  const handle = await open(from, "r");
  let major = 4;
  let kept = [];
  let audioStart = 0;
  let audioEnd;
  const comments = [];
  try {
    const { size: fileSize } = await handle.stat();
    audioEnd = fileSize;
    const head = await readAt(handle, 0, 10);
    if (head.length === 10 && head.toString("latin1", 0, 3) === "ID3") {
      const version = head[3];
      const flags = head[5];
      const size = synchsafe(head, 6);
      audioStart = 10 + size + (flags & 0x10 ? 10 : 0);
      // Keep the old frames only from a plain ID3v2.3 or v2.4 tag; others,
      // such as v2.2 or a tag with unsynchronisation, are replaced whole.
      if ((version === 3 || version === 4) && !(flags & 0x80)) {
        major = version;
        let tag = await readAt(handle, 10, size);
        if (flags & 0x40) tag = tag.subarray(version === 4 ? synchsafe(tag, 0) : tag.readUInt32BE(0) + 4);
        for (const frame of readId3Frames(tag, version)) {
          const encoding = frame.body[0];
          const textKey = Object.keys(ID3_TEXT).find((k) => ID3_TEXT[k] === frame.id);
          // A frame with compression, encryption or its own unsynchronisation
          // is kept as it is.
          const plain = frame.flags[1] === 0;
          if (plain && textKey) {
            for (const v of id3Strings(frame.body.subarray(1), encoding)) if (v) comments.push(`${textKey}=${v}`);
          } else if (plain && (frame.id === "TRCK" || frame.id === "TPOS")) {
            const [text] = id3Strings(frame.body.subarray(1), encoding);
            const { number, total } = numberAndTotal(text);
            const [n, t] = frame.id === "TRCK" ? ["TRACKNUMBER", "TRACKTOTAL"] : ["DISCNUMBER", "DISCTOTAL"];
            if (number) comments.push(`${n}=${number}`);
            if (total) comments.push(`${t}=${total}`);
          } else if (plain && frame.id === "TXXX") {
            const [name, ...values] = id3Strings(frame.body.subarray(1), encoding);
            const key = freeformKey(name);
            for (const v of values) if (v) comments.push(`${key}=${v}`);
          } else if (plain && frame.id === "UFID" && frame.body.toString("latin1", 0, MUSICBRAINZ_UFID.length + 1) === `${MUSICBRAINZ_UFID}\0`) {
            comments.push(`MUSICBRAINZ_TRACKID=${frame.body.toString("latin1", MUSICBRAINZ_UFID.length + 1)}`);
          } else {
            kept.push(frame);
          }
        }
      }
    }
    // An ID3v1 tag, and an APEv2 tag before it, at the end of the file would
    // still hold the old tags: leave them out of the copy.
    if (audioEnd - audioStart >= 128 && (await readAt(handle, audioEnd - 128, 3)).toString("latin1") === "TAG") audioEnd -= 128;
    if (audioEnd - audioStart >= 32) {
      const footer = await readAt(handle, audioEnd - 32, 32);
      if (footer.toString("latin1", 0, 8) === "APETAGEX") {
        const apeSize = footer.readUInt32LE(12) + (footer.readUInt32LE(20) & 0x80000000 ? 32 : 0);
        if (apeSize <= audioEnd - audioStart) audioEnd -= apeSize;
      }
    }
  } finally {
    await handle.close();
  }

  const values = groupComments(edit(comments));
  const frames = [];
  for (const [key, list] of values) {
    if (ID3_TEXT[key]) frames.push(id3TextFrame(ID3_TEXT[key], list, major));
  }
  for (const [n, t, id] of [["TRACKNUMBER", "TRACKTOTAL", "TRCK"], ["DISCNUMBER", "DISCTOTAL", "TPOS"]]) {
    const number = values.get(n)?.[0];
    const total = values.get(t)?.[0];
    if (number) frames.push(id3TextFrame(id, [total ? `${number}/${total}` : number], major));
  }
  const recording = values.get("MUSICBRAINZ_TRACKID")?.[0];
  if (recording) frames.push(id3Frame("UFID", Buffer.concat([Buffer.from(`${MUSICBRAINZ_UFID}\0`, "latin1"), Buffer.from(recording, "latin1")]), major));
  const handled = new Set([...Object.keys(ID3_TEXT), "TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL", "MUSICBRAINZ_TRACKID"]);
  for (const [key, list] of values) {
    if (!handled.has(key)) frames.push(id3UserFrame(freeformName(key), list, major));
  }
  for (const frame of kept) frames.push(id3Frame(frame.id, frame.body, major).fill(frame.flags[0], 8, 9).fill(frame.flags[1], 9, 10));
  const body = Buffer.concat([...frames, Buffer.alloc(512)]);
  const header = Buffer.concat([Buffer.from("ID3", "latin1"), Buffer.from([major, 0, 0]), synchsafeBytes(body.length)]);
  await writeWithAudio(to, Buffer.concat([header, body]), from, audioStart, audioEnd);
  return true;
}

// ---- MP4 / M4A (iTunes atoms) ----

const MP4_TEXT = { TITLE: "©nam", ARTIST: "©ART", ALBUMARTIST: "aART", ALBUM: "©alb" };
const ITUNES = "com.apple.iTunes";

function mp4Box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}

function mp4Children(buffer, from = 0, to = buffer.length) {
  const out = [];
  let o = from;
  while (o + 8 <= to) {
    const size = buffer.readUInt32BE(o);
    const type = buffer.toString("latin1", o + 4, o + 8);
    if (size < 8 || o + size > to) return null;
    out.push({ type, start: o, end: o + size, body: buffer.subarray(o + 8, o + size) });
    o += size;
  }
  return o === to ? out : null;
}

function mp4Data(typeCode, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(typeCode, 0);
  return mp4Box("data", head, payload);
}

function mp4TextItem(type, values) {
  return mp4Box(type, ...values.map((v) => mp4Data(1, Buffer.from(v, "utf8"))));
}

function mp4NumberItem(type, number, total) {
  const payload = Buffer.alloc(type === "trkn" ? 8 : 6);
  payload.writeUInt16BE(Math.min(65535, Number(number) || 0), 2);
  payload.writeUInt16BE(Math.min(65535, Number(total) || 0), 4);
  return mp4Box(type, mp4Data(0, payload));
}

function mp4FreeformItem(name, values) {
  const full = (type, text) => mp4Box(type, Buffer.alloc(4), Buffer.from(text, "utf8"));
  return mp4Box("----", full("mean", ITUNES), full("name", name), ...values.map((v) => mp4Data(1, Buffer.from(v, "utf8"))));
}

function mp4Values(item) {
  return (mp4Children(item.body) ?? []).filter((c) => c.type === "data" && c.body.length >= 8).map((c) => c.body.subarray(8));
}

const MP4_HDLR = mp4Box("hdlr", Buffer.alloc(8), Buffer.from("mdir", "latin1"), Buffer.from("appl", "latin1"), Buffer.alloc(9));

// Adds `delta` to every chunk offset (stco, co64) in a moov body.
function shiftChunkOffsets(moov, delta) {
  const walk = (from, to) => {
    for (const box of mp4Children(moov, from, to) ?? []) {
      if (["trak", "mdia", "minf", "stbl"].includes(box.type)) walk(box.start + 8, box.end);
      if (box.type === "stco") {
        const count = moov.readUInt32BE(box.start + 12);
        for (let i = 0; i < count; i++) {
          const at = box.start + 16 + i * 4;
          moov.writeUInt32BE(moov.readUInt32BE(at) + delta, at);
        }
      }
      if (box.type === "co64") {
        const count = moov.readUInt32BE(box.start + 12);
        for (let i = 0; i < count; i++) {
          const at = box.start + 16 + i * 8;
          moov.writeBigUInt64BE(moov.readBigUInt64BE(at) + BigInt(delta), at);
        }
      }
    }
  };
  walk(0, moov.length);
}

export async function copyMp4WithComments(from, to, edit) {
  const handle = await open(from, "r");
  let top = [];
  let fileSize;
  let moov;
  try {
    ({ size: fileSize } = await handle.stat());
    let pos = 0;
    for (let n = 0; n < 1000 && pos + 8 <= fileSize; n++) {
      const hdr = await readAt(handle, pos, 16);
      let size = hdr.readUInt32BE(0);
      const type = hdr.toString("latin1", 4, 8);
      let headerLength = 8;
      if (size === 1) {
        size = Number(hdr.readBigUInt64BE(8));
        headerLength = 16;
      } else if (size === 0) {
        size = fileSize - pos;
      }
      if (size < headerLength || pos + size > fileSize) return false;
      top.push({ type, start: pos, end: pos + size, headerLength });
      pos += size;
    }
    if (pos !== fileSize) return false;
    const box = top.find((b) => b.type === "moov");
    if (!box || box.headerLength !== 8 || box.end - box.start > 64 << 20) return false;
    moov = await readAt(handle, box.start + 8, box.end - box.start - 8);
  } finally {
    await handle.close();
  }
  const moovBox = top.find((b) => b.type === "moov");
  const children = mp4Children(moov);
  if (!children) return false;

  // moov > udta > meta (a full box) > ilst
  const udta = children.find((c) => c.type === "udta");
  const udtaChildren = udta ? mp4Children(udta.body) : [];
  if (!udtaChildren) return false;
  const meta = udtaChildren.find((c) => c.type === "meta");
  const metaChildren = meta ? mp4Children(meta.body, 4) : [];
  if (!metaChildren) return false;
  const ilst = metaChildren.find((c) => c.type === "ilst");
  const items = ilst ? mp4Children(ilst.body) : [];
  if (!items) return false;

  const comments = [];
  const keptItems = [];
  for (const item of items) {
    const textKey = Object.keys(MP4_TEXT).find((k) => MP4_TEXT[k] === item.type);
    if (textKey) {
      for (const v of mp4Values(item)) comments.push(`${textKey}=${v.toString("utf8")}`);
    } else if (item.type === "trkn" || item.type === "disk") {
      const [v] = mp4Values(item);
      const [n, t] = item.type === "trkn" ? ["TRACKNUMBER", "TRACKTOTAL"] : ["DISCNUMBER", "DISCTOTAL"];
      if (v?.length >= 6) {
        if (v.readUInt16BE(2)) comments.push(`${n}=${v.readUInt16BE(2)}`);
        if (v.readUInt16BE(4)) comments.push(`${t}=${v.readUInt16BE(4)}`);
      }
    } else if (item.type === "----") {
      const parts = mp4Children(item.body) ?? [];
      const mean = parts.find((p) => p.type === "mean")?.body.toString("utf8", 4);
      const name = parts.find((p) => p.type === "name")?.body.toString("utf8", 4);
      if (mean === ITUNES && name) {
        for (const v of mp4Values(item)) comments.push(`${freeformKey(name)}=${v.toString("utf8")}`);
      } else {
        keptItems.push(item);
      }
    } else {
      keptItems.push(item);
    }
  }

  const values = groupComments(edit(comments));
  const newItems = [];
  for (const [key, list] of values) if (MP4_TEXT[key]) newItems.push(mp4TextItem(MP4_TEXT[key], list));
  for (const [n, t, type] of [["TRACKNUMBER", "TRACKTOTAL", "trkn"], ["DISCNUMBER", "DISCTOTAL", "disk"]]) {
    const number = values.get(n)?.[0];
    if (number) newItems.push(mp4NumberItem(type, number, values.get(t)?.[0]));
  }
  const handled = new Set([...Object.keys(MP4_TEXT), "TRACKNUMBER", "TRACKTOTAL", "DISCNUMBER", "DISCTOTAL"]);
  for (const [key, list] of values) {
    if (handled.has(key)) continue;
    newItems.push(mp4FreeformItem(key === "MUSICBRAINZ_TRACKID" ? "MusicBrainz Track Id" : freeformName(key), list));
  }
  for (const item of keptItems) newItems.push(item.body.length + 8 === item.end - item.start ? Buffer.from(ilst.body.subarray(item.start, item.end)) : mp4Box(item.type, item.body));

  const newIlst = mp4Box("ilst", ...newItems);
  const metaParts = [];
  if (!metaChildren.some((c) => c.type === "hdlr")) metaParts.push(MP4_HDLR);
  let placed = false;
  for (const c of metaChildren) {
    if (c.type === "ilst") {
      metaParts.push(newIlst);
      placed = true;
    } else {
      metaParts.push(meta.body.subarray(c.start, c.end));
    }
  }
  if (!placed) metaParts.push(newIlst);
  const newMeta = mp4Box("meta", meta ? meta.body.subarray(0, 4) : Buffer.alloc(4), ...metaParts);
  const udtaParts = [];
  placed = false;
  for (const c of udtaChildren) {
    if (c.type === "meta") {
      udtaParts.push(newMeta);
      placed = true;
    } else {
      udtaParts.push(udta.body.subarray(c.start, c.end));
    }
  }
  if (!placed) udtaParts.push(newMeta);
  const newUdta = mp4Box("udta", ...udtaParts);
  const moovParts = [];
  placed = false;
  for (const c of children) {
    if (c.type === "udta") {
      moovParts.push(newUdta);
      placed = true;
    } else {
      moovParts.push(moov.subarray(c.start, c.end));
    }
  }
  if (!placed) moovParts.push(newUdta);
  const newMoov = mp4Box("moov", ...moovParts);

  // When the audio comes after moov, it moves by as much as moov grew.
  const delta = newMoov.length - (moovBox.end - moovBox.start);
  if (delta !== 0 && top.some((b) => b.type === "mdat" && b.start > moovBox.start)) {
    const body = newMoov.subarray(8);
    shiftChunkOffsets(body, delta);
  }
  // Copy everything before moov, the new moov, then everything after it.
  const before = moovBox.start;
  const out = await open(to, "w");
  try {
    await out.close();
  } catch {
    // ignore
  }
  if (before > 0) {
    await pipeline(createReadStream(from, { start: 0, end: before - 1 }), createWriteStream(to));
  }
  const append = await open(to, "a");
  try {
    await append.write(newMoov);
  } finally {
    await append.close();
  }
  if (moovBox.end < fileSize) {
    await pipeline(createReadStream(from, { start: moovBox.end }), createWriteStream(to, { flags: "a" }));
  }
  return true;
}

// Aurral takes an album only when it can pair every file with a release
// track by title, artist, place, and length. Rips are often tagged with other
// wording ("Symphony No. 2 ... (Arr. for 2 Pianos) - III. Adagio" for
// "Symphony no. 2 in E minor, op. 27: 3. Adagio"), the performers as artist,
// or, for a multi-disc album, every track on one disc. When the folder lines
// up with the release track for track (as many files as tracks, in order, and
// each length within 2 seconds of its track), return the release's place and
// title for each file, so the copies can be tagged the way a tagger would.
// The tags of each FLAC, MP3 or M4A file, for releasePlaces.
async function fileInfos(folder, rels) {
  const infos = [];
  for (const rel of rels) {
    const tags = TAGGABLE.includes(path.extname(rel).toLowerCase()) ? await readInfo(path.join(folder, rel)).catch(() => null) : null;
    infos.push({ rel, tags });
  }
  return infos;
}

// With { claimed: true } the person said the folder is this album, so its
// files take the release's places in order whatever their lengths.
export function releasePlaces(albumTracks, files, { claimed = false } = {}) {
  const release = [...(albumTracks ?? [])]
    .filter((t) => t.trackNumber)
    .sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1) || a.trackNumber - b.trackNumber);
  if (release.length === 0 || release.length !== files.length) return null;
  if (!files.every((f) => TAGGABLE.includes(path.extname(f.rel).toLowerCase()) && f.tags)) return null;
  const numbered = files.map((f) => ({
    ...f,
    disc: parseInt(f.tags.discnumber ?? "", 10) || 1,
    number: parseInt(f.tags.tracknumber ?? "", 10) || parseFileName(f.rel).number,
  }));
  if (numbered.some((f) => !f.number)) return null;
  const order = numbered.sort((a, b) => a.disc - b.disc || a.number - b.number);
  for (let i = 1; i < order.length; i++) {
    if (order[i].disc === order[i - 1].disc && order[i].number === order[i - 1].number) return null;
  }
  let timed = 0;
  for (let i = 0; i < order.length && !claimed; i++) {
    const want = release[i].durationMs;
    const have = order[i].tags.ms;
    if (want && have) {
      if (Math.abs(want - have) > 2000) return null;
      timed++;
    }
  }
  if (!claimed && timed < order.length * 0.8) return null;
  const discs = new Set(release.map((t) => t.discNumber ?? 1));
  const perDisc = {};
  for (const t of release) perDisc[t.discNumber ?? 1] = (perDisc[t.discNumber ?? 1] ?? 0) + 1;
  return new Map(
    order.map((f, i) => {
      const t = release[i];
      const disc = t.discNumber ?? 1;
      return [f.rel, { disc, track: t.trackNumber, tracks: perDisc[disc], discs: discs.size, title: t.title }];
    }),
  );
}

const PLACE_KEYS = ["DISCNUMBER", "TRACKNUMBER", "TRACKTOTAL", "TOTALTRACKS", "DISCTOTAL", "TOTALDISCS", "TITLE", "ALBUM"];

// Tags a copy with its release place and title, the album's title, and the
// album's artist, keeping the file's own artists as PERFORMER and its own
// title as SUBTITLE when it differs.
// Each track's credits and recording on the release, from Aurral, keyed by
// "disc-track". Null when Aurral's API isn't available or doesn't answer.
export async function releaseCredits(api, album) {
  if (!api || !album?.releaseGroupMbid || !album?.releaseMbid) return null;
  try {
    const tracks = await callApi(
      api,
      `/artists/release-group/${encodeURIComponent(album.releaseGroupMbid)}/tracks?release=${encodeURIComponent(album.releaseMbid)}`,
    );
    if (!Array.isArray(tracks)) return null;
    const credits = new Map();
    for (const t of tracks) {
      if (t?.releaseMbid && t.releaseMbid !== album.releaseMbid) return null;
      const list = Array.isArray(t?.credits) ? t.credits.filter((c) => c?.name) : [];
      credits.set(`${t.discNumber ?? 1}-${t.trackNumber}`, {
        artist: list.map((c) => `${c.name}${c.joinPhrase ?? ""}`).join("").trim() || null,
        names: list.map((c) => c.name),
        artistMbids: list.map((c) => c.mbid).filter(Boolean),
        recordingMbid: t?.mbid ?? null,
      });
    }
    return credits;
  } catch (error) {
    console.log(`couldn't read the release's track credits from Aurral: ${error?.message ?? error}`);
    return null;
  }
}

// The version of how retagged copies are written: their tags and names. An
// album result's id carries it, so Aurral doesn't hold an earlier version's
// rejected copies against these.
const COPY_SCHEME = 4;

// "2-06 Title.flac": the disc, track and title Aurral reads from a file name.
export function releaseFileName(place, rel) {
  const title = String(place.title ?? path.basename(rel, path.extname(rel)))
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150)
    .replace(/[. ]+$/, "");
  return `${place.disc}-${String(place.track).padStart(2, "0")} ${title || "Track"}${path.extname(rel).toLowerCase()}`;
}

function releaseTags(place, album) {
  return (comments) => {
    const keyOf = (c) => c.slice(0, c.indexOf("=")).toUpperCase();
    const valueOf = (c) => c.slice(c.indexOf("=") + 1);
    const oldTitle = comments.find((c) => keyOf(c) === "TITLE");
    let out = comments.filter((c) => !PLACE_KEYS.includes(keyOf(c)));
    if (album?.artist) {
      const performers = new Set(out.filter((c) => keyOf(c) === "PERFORMER").map(valueOf));
      const credited = out.filter((c) => ["ARTIST", "ALBUMARTIST"].includes(keyOf(c))).map(valueOf);
      out = out.filter((c) => !["ARTIST", "ALBUMARTIST"].includes(keyOf(c)));
      for (const name of credited) {
        if (name !== album.artist && !performers.has(name)) {
          performers.add(name);
          out.push(`PERFORMER=${name}`);
        }
      }
      // The track's own credit when Aurral gave one: a release can hold
      // other composers' pieces, each credited to its composer.
      const artist = place.credit?.artist || album.artist;
      out = out.filter((c) => !["ARTISTS", "MUSICBRAINZ_ARTISTID"].includes(keyOf(c)));
      out.push(`ARTIST=${artist}`, `ALBUMARTIST=${album.artist}`);
      for (const name of place.credit?.names ?? []) out.push(`ARTISTS=${name}`);
      for (const id of place.credit?.artistMbids ?? []) out.push(`MUSICBRAINZ_ARTISTID=${id}`);
    }
    if (place.credit?.recordingMbid) {
      out = out.filter((c) => keyOf(c) !== "MUSICBRAINZ_TRACKID");
      out.push(`MUSICBRAINZ_TRACKID=${place.credit.recordingMbid}`);
    }
    if (oldTitle && place.title && valueOf(oldTitle) !== place.title && !out.some((c) => keyOf(c) === "SUBTITLE")) {
      out.push(`SUBTITLE=${valueOf(oldTitle)}`);
    }
    out.push(
      `TITLE=${place.title ?? (oldTitle ? valueOf(oldTitle) : "")}`,
      `DISCNUMBER=${place.disc}`,
      `TRACKNUMBER=${place.track}`,
      `TRACKTOTAL=${place.tracks}`,
      `DISCTOTAL=${place.discs}`,
    );
    if (album?.title) out.push(`ALBUM=${album.title}`);
    if (album?.releaseMbid && !out.some((c) => keyOf(c) === "MUSICBRAINZ_ALBUMID")) {
      out.push(`MUSICBRAINZ_ALBUMID=${album.releaseMbid}`);
    }
    return out;
  };
}

function clock(ms) {
  if (ms == null) return "?";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---------- settings and helpers ----------

// Folders a person chose for an album with Import from folder, kept in the
// plugin's data folder so the download that follows takes that folder.
const CLAIMS_FILE = "claims.json";
const CLAIM_DAYS = 30;

function claimKeys(album) {
  const keys = [];
  if (album?.releaseGroupMbid) keys.push(`rg:${album.releaseGroupMbid}`);
  if (album?.title) keys.push(`name:${normalize(album.artist ?? "")}|${normalize(album.title)}`);
  return keys;
}

async function readClaims(dataFolder) {
  if (!dataFolder) return {};
  try {
    const claims = JSON.parse(await readFile(path.join(dataFolder, CLAIMS_FILE), "utf8"));
    return claims && typeof claims === "object" ? claims : {};
  } catch {
    return {};
  }
}

export async function saveClaim(dataFolder, album, parts, places = null) {
  if (!dataFolder) return;
  const claims = await readClaims(dataFolder);
  const cutoff = Date.now() - CLAIM_DAYS * 86400000;
  for (const [key, claim] of Object.entries(claims)) if (!(claim?.at > cutoff)) delete claims[key];
  const claim = { parts: parts.map((p) => ({ dir: p.dir, files: p.files ?? null })), title: album.title, at: Date.now() };
  // The file for each of the release's places ("disc-track"), so a search for
  // one track of the album finds its file even when its length is off.
  if (places?.size) claim.places = Object.fromEntries(places);
  for (const key of claimKeys(album)) claims[key] = claim;
  await mkdir(dataFolder, { recursive: true });
  await writeFile(path.join(dataFolder, CLAIMS_FILE), JSON.stringify(claims, null, 1));
}

export async function findClaim(dataFolder, album) {
  const claims = await readClaims(dataFolder);
  const cutoff = Date.now() - CLAIM_DAYS * 86400000;
  for (const key of claimKeys(album)) {
    const claim = claims[key];
    if (claim?.at > cutoff && Array.isArray(claim.parts) && claim.parts.length) return claim;
  }
  return null;
}

async function importRoot(settings) {
  const root = String(settings.importFolder ?? "").trim();
  if (!root) throw new Error("Set the import folder on the plugin's page first.");
  if (!path.isAbsolute(root)) throw new Error(`The import folder must be a full path, like /downloads/albums. "${root}" isn't.`);
  let info;
  try {
    info = await stat(root);
  } catch {
    throw new Error(`Aurral can't open the import folder ${root}. Check that it is mounted in Aurral's container.`);
  }
  if (!info.isDirectory()) throw new Error(`The import folder ${root} isn't a folder.`);
  return path.resolve(root);
}

// A folder typed into Manual Search: relative to the import folder, or a
// full path inside it.
async function chosenFolder(root, input) {
  const typed = String(input).trim().replace(/^["']|["']$/g, "");
  const dir = path.resolve(root, typed);
  if (!inside(root, dir)) throw new Error(`${typed} isn't inside the import folder ${root}.`);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`There's no folder ${path.relative(root, dir) || typed} in the import folder ${root}.`);
  return dir;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function mainFormat(files) {
  const counts = {};
  for (const f of files) {
    const ext = path.extname(f).slice(1).toLowerCase();
    counts[ext] = (counts[ext] ?? 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

async function callApi(api, route, options = {}) {
  if (!api) throw new Error("This needs Aurral's API. Turn on API access on the plugin's page.");
  const response = await fetch(`${api.url}${route}`, {
    ...options,
    headers: { "X-Api-Key": api.key, "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    const detail = body && typeof body === "object" ? body.message ?? body.error ?? JSON.stringify(body) : text;
    throw new Error(`Aurral answered ${response.status} for ${route}: ${String(detail).slice(0, 300)}`);
  }
  return body;
}

// The file the person's chosen folder holds at a searched track's place, as
// a search result, or null.
async function claimedTrackResult(root, dataFolder, track) {
  if (!dataFolder || !track?.trackNumber) return null;
  const claim = await findClaim(dataFolder, { releaseGroupMbid: track.albumMbid, artist: track.artist, title: track.album });
  const disc = track.discNumber ?? 1;
  const file = claim?.places?.[`${disc}-${track.trackNumber}`];
  if (!file || !inside(root, path.resolve(file))) return null;
  const tags = await readInfo(file);
  if (!tags) return null;
  return {
    id: `${file}#claimed=${disc}-${track.trackNumber}`,
    title: track.title,
    artist: track.artist ?? "Unknown",
    album: track.album ?? null,
    durationMs: lengthForReview(tags.ms, track.durationMs),
    format: path.extname(file).slice(1).toLowerCase() || null,
    data: { file, claimedTrack: { title: track.title, artist: track.artist ?? null, album: track.album ?? null, disc, track: track.trackNumber } },
  };
}

// Aurral drops a search result whose stated length is more than 10 seconds
// off before downloading it, but a downloaded file whose measured length is
// up to 30 seconds off, with the right title and artist, goes to the review
// queue. A file at the track's own place on its album states no length in
// that window, so Aurral measures it and asks the person. Closer files keep
// their length: Aurral downloads them and its own check sends them to review.
export function lengthForReview(fileMs, trackMs) {
  if (!fileMs) return null;
  if (!trackMs) return fileMs;
  const gap = Math.abs(fileMs - trackMs);
  return gap > 10000 && gap <= 30000 ? null : fileMs;
}

// Tags for a claimed file offered to one track: the track's title, artist and
// place, the file's own artists kept as performers, and no recording ID.
function claimedTrackTags(t) {
  return (comments) => {
    const keyOf = (c) => c.slice(0, c.indexOf("=")).toUpperCase();
    const valueOf = (c) => c.slice(c.indexOf("=") + 1);
    const drop = new Set([...PLACE_KEYS, "ARTIST", "ARTISTS", "ALBUMARTIST", "MUSICBRAINZ_ARTISTID", "MUSICBRAINZ_TRACKID", "MUSICBRAINZ_ALBUMID"]);
    const performers = new Set(comments.filter((c) => keyOf(c) === "PERFORMER").map(valueOf));
    const out = comments.filter((c) => !drop.has(keyOf(c)));
    for (const c of comments.filter((c) => keyOf(c) === "ARTIST")) {
      const name = valueOf(c);
      if (name !== t.artist && !performers.has(name)) {
        performers.add(name);
        out.push(`PERFORMER=${name}`);
      }
    }
    const oldTitle = comments.find((c) => keyOf(c) === "TITLE");
    if (oldTitle && valueOf(oldTitle) !== t.title && !out.some((c) => keyOf(c) === "SUBTITLE")) out.push(`SUBTITLE=${valueOf(oldTitle)}`);
    out.push(`TITLE=${t.title}`, `DISCNUMBER=${t.disc}`, `TRACKNUMBER=${t.track}`);
    if (t.artist) out.push(`ARTIST=${t.artist}`, `ALBUMARTIST=${t.artist}`);
    if (t.album) out.push(`ALBUM=${t.album}`);
    return out;
  };
}

// How long Import from folder waits for Aurral before it stops watching.
export const WATCH = { ms: 25 * 60 * 1000, everyMs: 20 * 1000 };

// The claimed folder's file for each of the album's places, "disc-track" →
// full path, when the folder holds exactly one file per track.
async function claimedFiles(album, plan) {
  if (plan.parts.length !== 1) return null;
  const part = plan.parts[0];
  const tracks = (album.tracks ?? []).filter((t) => t.trackNumber).map((t) => ({ ...t, discNumber: t.discNumber ?? 1 }));
  const places = releasePlaces(tracks, await fileInfos(part.dir, part.files), { claimed: true });
  if (!places) return null;
  const byPlace = new Map();
  for (const [rel, place] of places) byPlace.set(`${place.disc}-${place.track}`, path.join(part.dir, rel));
  return byPlace;
}

const OPEN = new Set(["pending", "downloading", "cancel_requested", "queued", "searching", "processing"]);

// Watches the album's tracks until Aurral is done with them. A track Aurral
// gave up on is searched once more, so the plugin can offer it the file at
// its place for review. Returns a sentence for the action's message.
export async function watchClaimedAlbum(api, album, limitMs = WATCH.ms) {
  const retried = new Set();
  const until = Date.now() + limitMs;
  let counts = null;
  let settled = false;
  while (true) {
    try {
      const failed = await callApi(api, "/playlists/jobs?status=failed");
      for (const job of Array.isArray(failed) ? failed : []) {
        if (!job?.id || job.albumMbid !== album.releaseGroupMbid || retried.has(job.id)) continue;
        retried.add(job.id);
        try {
          await callApi(api, `/playlists/jobs/${encodeURIComponent(job.id)}/retry`, { method: "POST" });
          console.log(`searching ${job.trackName} again, to offer the file at its place in the chosen folder`);
          settled = false;
        } catch (error) {
          console.log(`couldn't search ${job.trackName} again: ${error.message}`);
        }
      }
    } catch (error) {
      console.log(`couldn't list the failed tracks: ${error.message}`);
    }
    try {
      counts = (await callApi(api, `/library/albums/${encodeURIComponent(album.id)}/status`))?.counts ?? null;
    } catch (error) {
      console.log(`couldn't read the album's status: ${error.message}`);
    }
    const open = counts ? Object.entries(counts).filter(([k]) => OPEN.has(k)).reduce((n, [, v]) => n + (v || 0), 0) : 1;
    if (open === 0) {
      // One more look after Aurral is done, for tracks that failed last.
      if (settled) break;
      settled = true;
    } else if (Date.now() >= until) {
      return `Aurral is still importing ${album.title}; tracks whose length is off land in the review queue.`;
    }
    await new Promise((resolve) => setTimeout(resolve, WATCH.everyMs));
  }
  const n = (k) => counts?.[k] ?? 0;
  const parts = [`${n("available")} of ${n("total")} tracks imported`];
  if (n("blocked")) parts.push(`${n("blocked")} wait in the review queue for you to approve`);
  if (n("failed")) parts.push(`${n("failed")} failed`);
  return `${album.title}: ${parts.join(", ")}.`;
}

function describe(plan, root) {
  return plan.parts
    .map((p) => `${path.relative(root, p.dir) || path.basename(p.dir)} (${p.files.length} file${p.files.length === 1 ? "" : "s"})`)
    .join(" + ");
}

// Asks Aurral to fetch an album's missing tracks. With this plugin as the first
// download source, Aurral takes them from the import folder.
async function requestAlbum(api, libraryAlbumId) {
  const info = await callApi(api, `/library/albums/${encodeURIComponent(libraryAlbumId)}`);
  if (!info?.releaseGroupMbid || !info?.artistMbid) {
    throw new Error(
      `${info?.title ?? "This album"} has no MusicBrainz match, so Aurral can't request it. ` +
        "Match it on its album page, or use Settings > Library > Import a folder.",
    );
  }
  const body = {
    albumMbid: info.releaseGroupMbid,
    albumName: info.title ?? info.albumName,
    artistMbid: info.artistMbid,
    artistName: info.artistName,
  };
  if (info.mbid) body.releaseMbid = info.mbid;
  const answer = await callApi(api, "/library/albums/request", { method: "POST", body: JSON.stringify(body) });
  return { info, answer };
}

// An album request only queues the tracks the Library lists for the album. A
// release track it doesn't list (an edition's extra disc, say) is requested on
// its own, as its download button would.
async function requestUnlistedTracks(api, info) {
  const { release, unlisted } = await unlistedTracks(api, info);
  const requested = [];
  const failed = [];
  for (const t of unlisted) {
    const body = {
      artistName: info.artistName,
      trackName: t.title ?? t.trackName,
      albumName: info.title ?? info.albumName,
      artistMbid: info.artistMbid,
      albumMbid: info.releaseGroupMbid,
      releaseMbid: info.mbid ?? t.releaseMbid ?? null,
      trackMbid: t.mbid ?? t.id ?? null,
      durationMs: t.length ?? null,
      trackNumber: t.trackNumber ?? null,
      discNumber: t.discNumber ?? null,
      albumTrackCount: release.length,
    };
    try {
      await callApi(api, "/library/downloads/track", { method: "POST", body: JSON.stringify(body) });
      requested.push(body.trackName);
    } catch (error) {
      failed.push(`${body.trackName}: ${error.message}`);
    }
  }
  return { requested, failed };
}

// The release's tracks the Library doesn't list for the album, such as one
// whose file was deleted along with its row.
async function unlistedTracks(api, info) {
  if (!info?.releaseGroupMbid) return { release: [], unlisted: [] };
  const query = info.mbid ? `?release=${encodeURIComponent(info.mbid)}` : "";
  const answer = await callApi(api, `/artists/release-group/${encodeURIComponent(info.releaseGroupMbid)}/tracks${query}`);
  const release = Array.isArray(answer) ? answer : (answer?.tracks ?? []);
  const rows = await callApi(api, `/library/tracks?albumId=${encodeURIComponent(info.id)}`);
  const listed = Array.isArray(rows) ? rows : (rows?.tracks ?? []);
  const places = new Set(listed.map((t) => `${t.discNumber ?? 1}-${t.trackNumber}`));
  const mbids = new Set(listed.map((t) => t.mbid).filter(Boolean));
  const unlisted = release.filter(
    (t) => !(t.mbid && mbids.has(t.mbid)) && !places.has(`${t.discNumber ?? 1}-${t.trackNumber}`),
  );
  return { release, unlisted };
}

// The album folders of the import folder, kept for a short while: Aurral
// searches track by track, and each search would walk the whole folder again.
const FOLDER_CACHE_MS = 30 * 1000;
const folderCache = new Map();
async function cachedAlbumFolders(root) {
  const hit = folderCache.get(root);
  if (hit && Date.now() - hit.at < FOLDER_CACHE_MS) return hit.folders;
  const folders = await findAlbumFolders(root);
  folderCache.set(root, { at: Date.now(), folders });
  return folders;
}

// The artist and album a file's folders suggest, for files without tags:
// "Artist/Album/01 - Title", "Artist - Album (1998)/01 - Title", or
// "Artist - Album - 01 - Title".
export function folderGuess(root, dir, rel) {
  const albumDir = isDisc(dir) && dir !== root ? path.dirname(dir) : dir;
  const name = cleanFolderName(path.basename(albumDir));
  const dash = name.split(/\s+-\s+/);
  let artist = null;
  let album = name || null;
  if (albumDir !== root && path.dirname(albumDir) !== root && inside(root, path.dirname(albumDir))) {
    artist = cleanFolderName(path.basename(path.dirname(albumDir))) || null;
    if (dash.length === 2 && artist && coverage(dash[0], artist) >= 0.5) album = dash[1];
  } else if (dash.length === 2) {
    [artist, album] = dash;
  } else {
    const parts = path.parse(rel).name.split(/\s+-\s+/);
    if (parts.length >= 4) [artist, album] = parts;
  }
  return { artist: artist?.trim() || null, album: album?.trim() || null };
}

// ---------- the plugin ----------

export default {
  async test({ settings }) {
    const root = await importRoot(settings);
    const folders = await findAlbumFolders(root);
    const files = folders.reduce((n, f) => n + f.files.length, 0);
    if (folders.length === 0) return { message: `${root} is readable but holds no audio files yet.` };
    // Name a few folders, so the admin can see the path points where they meant.
    const names = folders
      .map((f) => path.relative(root, f.dir) || path.basename(f.dir))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const shown = names.slice(0, 8).join("; ");
    const more = names.length > 8 ? `; and ${names.length - 8} more` : "";
    return {
      message: `Found ${folders.length} album folder${folders.length === 1 ? "" : "s"} with ${files} audio files in ${root}: ${shown}${more}.`,
    };
  },

  actions: {
    async "import-album"({ settings, api, album, dataFolder }) {
      const root = await importRoot(settings);
      const missing = album.tracks.filter((t) => !t.path);
      if (missing.length === 0) {
        // Deleting a track's file can take its row off the album, so check the
        // release's own track list too.
        const info = await callApi(api, `/library/albums/${encodeURIComponent(album.id)}`).catch(() => null);
        const { unlisted } = await unlistedTracks(api, info).catch(() => ({ unlisted: [] }));
        if (unlisted.length === 0) return { message: `${album.title} has every track already.` };
      }

      const plans = await planImports(root, {
        title: album.title,
        artist: album.artist,
        tracks: album.tracks.map((t) => ({ title: t.title })),
      });
      if (plans.length === 0) {
        throw new Error(`No folder in ${root} looks like ${album.artist ?? "Unknown"} – ${album.title}.`);
      }
      const best = plans[0];
      const bestFiles = best.parts.flatMap((p) => p.files);
      const covered = missing.filter((t) => titleOverlap([t.title], bestFiles)?.hits === 1).length;
      const found = `Found ${describe(best, root)}; ${covered} of ${missing.length} missing tracks are named there.`;

      if (settings.previewOnly) return { message: `${found} Preview only is on, so nothing was imported.` };

      // The person picked this album: the download that follows takes this
      // folder, its files in order, without guessing again.
      const byPlace = await claimedFiles(album, best);
      await saveClaim(dataFolder, album, best.parts, byPlace);
      console.log(`${album.title}: claimed ${describe(best, root)} for this album`);
      const { info, answer } = await requestAlbum(api, album.id);
      console.log(`requested album ${album.id} from ${describe(best, root)}: ${JSON.stringify(answer)?.slice(0, 500)}`);
      const extra = await requestUnlistedTracks(api, info);
      if (extra.requested.length) console.log(`requested ${extra.requested.length} tracks the album didn't list: ${extra.requested.join("; ")}`);
      for (const failure of extra.failed) console.log(`couldn't request ${failure}`);
      const total = missing.length + extra.requested.length;
      let notes = extra.failed.length ? ` ${extra.failed.length} couldn't be requested: ${extra.failed.join("; ")}.` : "";
      if (bestFiles.length < album.tracks.length) {
        notes += ` The folder has ${bestFiles.length} file${bestFiles.length === 1 ? "" : "s"} for ${album.tracks.length} tracks, so Aurral takes those track by track and looks for the rest in your other download sources.`;
      }
      // Aurral turns an album down when one track's length is off by more
      // than 2 seconds, even when the person said this folder is the album.
      // It then fetches the tracks one by one, and the plugin offers each the
      // file at its place, tagged with the track's title and artist: a track
      // whose length is off waits in the review queue for the person.
      if (byPlace) {
        const watched = await watchClaimedAlbum(api, album);
        return { message: `${found} ${watched}${notes}` };
      }
      return {
        message: `${found} Aurral is importing the ${total} missing tracks now; follow them on the album page.${notes}`,
      };
    },

    async "import-artist"({ settings, api, artist }) {
      const root = await importRoot(settings);
      const folders = await findAlbumFolders(root);
      const requested = [];
      const notFound = [];
      const failed = [];
      for (const entry of artist.albums) {
        const info = await callApi(api, `/library/albums/${encodeURIComponent(entry.id)}`);
        const stats = info?.statistics ?? {};
        if (stats.trackCount && stats.trackFileCount >= stats.trackCount) continue;
        const target = { title: entry.title, artist: artist.name, tracks: [] };
        const best = folders
          .map((folder) => ({ folder, ...scoreFolder(target, folder, root) }))
          .filter((m) => m.confident)
          .sort((a, b) => b.score - a.score)
          .map((m) => ({ parts: [{ dir: m.folder.dir, files: m.folder.files }] }))[0];
        if (!best) {
          notFound.push(entry.title);
          continue;
        }
        if (settings.previewOnly) {
          requested.push(`${entry.title} ← ${describe(best, root)}`);
          continue;
        }
        try {
          const { info } = await requestAlbum(api, entry.id);
          const extra = await requestUnlistedTracks(api, info);
          requested.push(entry.title);
          for (const failure of extra.failed) failed.push(`${entry.title}: ${failure}`);
        } catch (error) {
          failed.push(`${entry.title}: ${error.message}`);
        }
      }
      const parts = [];
      if (requested.length) {
        parts.push(`${settings.previewOnly ? "Would import" : "Importing"} ${requested.length}: ${requested.join("; ")}.`);
      }
      if (notFound.length) parts.push(`No folder for ${notFound.length}: ${notFound.join("; ")}.`);
      if (failed.length) parts.push(`Failed ${failed.length}: ${failed.join("; ")}.`);
      if (parts.length === 0) return { message: `Every album by ${artist.name} is complete.` };
      if (requested.length === 0 && failed.length > 0) throw new Error(parts.join(" "));
      return { message: parts.join(" ") };
    },
  },

  downloadSource: {
    // One track: the files in the import folder named for it. Aurral checks
    // each one's length and tags, and a file that is close but not exact goes
    // to the review queue instead of failing the whole album.
    // With a folder typed into Manual Search, only that folder is searched,
    // every file in it is listed, and the person's choice stands for the
    // album: files named or numbered for the track take its artist.
    async search({ settings, track, dataFolder, input }) {
      const root = await importRoot(settings);
      if (!track?.title) return [];
      const chosen = typeof input === "string" && input.trim() ? await chosenFolder(root, input) : null;
      const claimed = chosen ? null : await claimedTrackResult(root, dataFolder, track);
      const folders = chosen ? await findAlbumFolders(chosen) : await cachedAlbumFolders(root);
      if (chosen && !folders.length) throw new Error(`${path.relative(root, chosen) || chosen} holds no audio files.`);
      const wantArtist = stripFeat(track.artist ?? "");
      const candidates = [];
      for (const folder of folders) {
        for (const rel of folder.files) {
          const titled = titleOverlap([track.title], [rel])?.hits === 1;
          if (!titled && !chosen) continue;
          // Cheap first ranking by path, so a common title like "Intro" keeps
          // the files from the right album among the ones whose tags are read.
          const where = path.relative(root, path.join(folder.dir, rel));
          const hint = (titled ? 2 : 0) + (track.album ? coverage(track.album, where) : 0) + (wantArtist ? coverage(wantArtist, where) : 0);
          candidates.push({ folder, rel, hint, titled });
        }
      }
      candidates.sort((a, b) => b.hint - a.hint);
      const results = [];
      for (const { folder, rel, titled } of candidates.slice(0, 100)) {
        const file = path.join(folder.dir, rel);
        const tags = (await readInfo(file)) ?? {};
        const named = parseFileName(rel);
        const guess = folderGuess(root, folder.dir, rel);
        const discFolder = isDisc(path.dirname(file)) ? parseInt(path.basename(path.dirname(file)).replace(/\D+/g, ""), 10) || null : null;
        const disc = parseInt(tags.discnumber ?? "", 10) || named.disc || discFolder;
        const number = parseInt(tags.tracknumber ?? "", 10) || named.number;
        const fileAlbum = tags.album ?? guess.album;
        const fileArtist = tags.albumartist ?? tags.artist ?? guess.artist;
        const where = `${tags.albumartist ?? ""} ${tags.artist ?? ""} ${path.relative(root, file)}`;
        const artistShare = wantArtist ? coverage(wantArtist, where) : 0;
        const albumShare = track.album && fileAlbum ? Math.max(coverage(fileAlbum, track.album), coverage(track.album, fileAlbum)) : 0;

        let rank = chosen && titled ? 2 : 0;
        if (track.album && fileAlbum) rank += coverage(fileAlbum, track.album) + coverage(track.album, fileAlbum);
        if (track.trackNumber && number === track.trackNumber) rank += 1;
        if (track.discNumber && disc === track.discNumber) rank += 1;
        if (track.durationMs && tags.ms) rank += Math.max(0, 1 - Math.abs(track.durationMs - tags.ms) / 30000);
        rank += artistShare * 0.5;

        // A file in the requested album's own folder, at the track's place or
        // under the album's artist, stands for the requested track even when its
        // artist tag names the performers (classical rips often tag the
        // orchestra): report and tag it with the album's artist. A file from
        // another album keeps its own artist, so Aurral can turn it down.
        const sameAlbum = chosen ? true : albumShare >= 0.6;
        const samePlace = track.trackNumber && number === track.trackNumber && (!track.discNumber || !disc || disc === track.discNumber);
        if (chosen && samePlace) rank += 2;
        const claim = track.artist && sameAlbum && (samePlace || (chosen ? titled : artistShare >= 0.5)) ? track.artist : null;
        results.push({
          rank,
          id: file,
          title: tags.title ?? named.title,
          artist: claim ?? fileArtist ?? "Unknown",
          album: fileAlbum ?? null,
          durationMs: sameAlbum && samePlace ? lengthForReview(tags.ms, track.durationMs) : tags.ms ?? null,
          format: path.extname(rel).slice(1).toLowerCase() || null,
          data: claim ? { file, artist: claim } : { file },
        });
      }
      const ranked = results
        .sort((a, b) => b.rank - a.rank)
        .map(({ rank, ...result }) => result)
        .filter((result) => result.data.file !== claimed?.data.file);
      if (chosen) console.log(`${track.title}: listed ${ranked.length} files from ${path.relative(root, chosen) || chosen}, the folder you typed`);
      return (claimed ? [claimed, ...ranked] : ranked).slice(0, chosen ? 50 : 10);
    },

    async download({ settings, result, directory }) {
      const root = await importRoot(settings);
      const file = path.resolve(String(result?.data?.file ?? ""));
      if (!inside(root, file)) throw new Error(`${file} is outside the import folder ${root}.`);
      const claimedTrack = result?.data?.claimedTrack;
      if (claimedTrack) {
        // Named and tagged as the requested track, without a recording ID, so
        // Aurral checks its length and asks the person when it is off.
        const place = { disc: claimedTrack.disc, track: claimedTrack.track, title: claimedTrack.title };
        const name = releaseFileName(place, file);
        if (await copyWithComments(file, path.join(directory, name), claimedTrackTags(claimedTrack))) {
          console.log(`gave Aurral ${file} for ${claimedTrack.title} (disc ${claimedTrack.disc}, track ${claimedTrack.track}) from the folder you chose`);
          return { path: name };
        }
      }
      const target = path.join(directory, path.basename(file));
      const artist = result?.data?.artist ? String(result.data.artist) : null;
      if (artist) {
        let tagged = false;
        try {
          tagged = await copyWithArtist(file, target, artist);
        } catch (error) {
          throw new Error(`Couldn't copy ${file}: ${error.message}`);
        }
        if (tagged) {
          console.log(`gave Aurral ${file}, tagged with artist ${artist}`);
          return { path: path.basename(file) };
        }
      }
      if (settings.hardlink) {
        try {
          await link(file, target);
          return { path: path.basename(file) };
        } catch {
          // Different filesystems can't hardlink: copy instead.
        }
      }
      try {
        await copyFile(file, target);
      } catch {
        throw new Error(`${file} is no longer in the import folder.`);
      }
      console.log(`gave Aurral ${file}`);
      return { path: path.basename(file) };
    },

    async searchAlbum({ settings, api, album, dataFolder }) {
      const root = await importRoot(settings);
      const plans = await planImports(root, album);
      const claim = await findClaim(dataFolder, album);
      if (claim && claim.parts.every((p) => inside(root, path.resolve(p.dir)))) {
        const parts = [];
        for (const part of claim.parts) {
          const entry = (await findAlbumFolders(path.resolve(part.dir))).find((f) => f.dir === path.resolve(part.dir));
          if (!entry) break;
          parts.push({ dir: entry.dir, files: part.files ? part.files.filter((f) => entry.files.includes(f)) : entry.files });
        }
        if (parts.length === claim.parts.length) {
          const same = (plan) => plan.parts.map((p) => p.dir).join("|") === parts.map((p) => p.dir).join("|");
          plans.splice(0, plans.length, { parts, score: 1, claimed: true }, ...plans.filter((plan) => !same(plan)));
        }
      }
      // Aurral takes an album only when every track of the release pairs with
      // a file, so a folder with fewer files can't be the album. Leave those to
      // the track-by-track searches, which take each file that is there.
      const needed = album?.tracks?.length ?? 0;
      const whole = plans.filter((plan) => fileCount(plan) >= needed);
      for (const plan of plans.filter((p) => !whole.includes(p)).slice(0, 3)) {
        console.log(`${describe(plan, root)} has fewer files than the ${needed} tracks of ${album.title}; leaving its tracks to track searches`);
      }
      console.log(
        `album search for ${album?.artist ?? "?"} - ${album?.title ?? "?"} (${needed} tracks): ` +
          (whole.length ? `offered ${whole.slice(0, 5).map((plan) => describe(plan, root) + (plan.claimed ? " (the folder you chose)" : "")).join("; ")}` : "no folder holds it"),
      );
      const offers = [];
      for (const plan of whole.slice(0, 5)) {
        const id = plan.parts.map((p) => p.dir).join("|");
        // Aurral remembers a result it rejected for these tracks, by its id,
        // even after the album is removed and added again. Copies tagged with
        // the release's titles and places are different files from the ones
        // an earlier version handed over, so they get an id of their own.
        const tagged =
          plan.parts.length === 1 &&
          releasePlaces(album?.tracks, await fileInfos(plan.parts[0].dir, plan.parts[0].files ?? []), { claimed: plan.claimed });
        // COPY_SCHEME changes whenever the copies are written differently.
        const credits = api && album?.releaseGroupMbid && album?.releaseMbid ? ";credits" : "";
        const claimed = plan.claimed ? ";claimed" : "";
        offers.push({ plan, id: tagged ? `${id}#release=${album?.releaseMbid ?? "tagged"};copies=${COPY_SCHEME}${credits}${claimed}` : id });
      }
      return offers.map(({ plan, id }) => ({
        id,
        // The folders stand for the requested album, so report the album's own
        // names: folder names like "Artist - Album (1998) [FLAC]" would not match.
        title: album.title ?? path.basename(plan.parts[0].dir),
        artist: album.artist ?? "Unknown",
        trackCount: fileCount(plan),
        format: mainFormat(plan.parts.flatMap((p) => p.files)),
        data: { parts: plan.parts, claimed: plan.claimed === true },
      }));
    },

    async downloadAlbum({ settings, api, result, album, directory }) {
      const root = await importRoot(settings);
      // Older results carried one folder: take all its files.
      const parts = result?.data?.parts ?? [{ dir: result?.data?.folder, files: null }];
      const several = parts.length > 1;

      let linked = 0;
      let copied = 0;
      for (const part of parts) {
        const folder = path.resolve(String(part.dir ?? ""));
        if (!inside(root, folder)) throw new Error(`${folder} is outside the import folder ${root}.`);
        const entry = (await findAlbumFolders(folder)).find((f) => f.dir === folder);
        const present = new Set(entry?.files ?? []);
        const wanted = part.files ? part.files.filter((f) => present.has(f)) : [...present];
        if (wanted.length === 0) throw new Error(`${folder} has none of the album's audio files any more.`);
        // Keep each disc in its own folder so Aurral can tell the discs apart.
        const into = several ? path.join(directory, path.basename(folder)) : directory;
        const infos = await fileInfos(folder, wanted);
        const places = several ? null : releasePlaces(album?.tracks, infos, { claimed: result?.data?.claimed === true });
        const credits = places ? await releaseCredits(api, album) : null;
        if (places && credits) {
          for (const place of places.values()) place.credit = credits.get(`${place.disc}-${place.track}`) ?? null;
        }
        if (places) {
          console.log(
            result?.data?.claimed === true
              ? `${path.basename(folder)} is the folder you chose for ${album?.title}; its files take the release's tracks in order, tagged with the release's titles, places and credits`
              : `${path.basename(folder)} lines up with the release track for track; tagging the copies with the release's titles, places and the album's artist`,
          );
        }
        for (const rel of wanted) {
          const from = path.join(folder, rel);
          // Aurral also reads a title from the file name, so a retagged copy
          // is named for its place and title on the release.
          const to = path.join(into, places?.has(rel) ? releaseFileName(places.get(rel), rel) : rel);
          if (!inside(folder, from)) continue;
          await mkdir(path.dirname(to), { recursive: true });
          // A retagged copy is written fresh, never hardlinked, so the
          // import folder's file keeps its own tags.
          if (places?.has(rel) && (await copyWithComments(from, to, releaseTags(places.get(rel), album)))) {
            copied++;
            continue;
          }
          if (settings.hardlink) {
            try {
              await link(from, to);
              linked++;
              continue;
            } catch {
              // Different filesystems can't hardlink: copy instead.
            }
          }
          await copyFile(from, to);
          copied++;
        }
        for (const { rel, tags } of infos) {
          if (tags) {
            console.log(
              `${path.basename(folder)}/${rel}: ${clock(tags.ms)}, disc ${tags.discnumber ?? "-"}, track ${tags.tracknumber ?? "-"}, ` +
                `title "${tags.title ?? "-"}", album "${tags.album ?? "-"}", artist "${tags.artist ?? "-"}", album artist "${tags.albumartist ?? "-"}"` +
                (tags.musicbrainz_albumid ? `, release ${tags.musicbrainz_albumid}` : "") +
                (places?.has(rel) ? `; copy tagged disc ${places.get(rel).disc}, track ${places.get(rel).track}, "${places.get(rel).title}"${places.get(rel).credit?.artist ? `, artist "${places.get(rel).credit.artist}"` : ""}` : ""),
            );
          }
        }
      }
      console.log(`gave Aurral ${linked + copied} files from ${parts.map((p) => p.dir).join(", ")} (${linked} hardlinked, ${copied} copied)`);
    },
  },
};
