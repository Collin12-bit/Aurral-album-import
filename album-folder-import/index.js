// Album Folder Import: an Aurral plugin that imports whole albums from a folder.
//
// It works in two halves:
//  - a download source that finds an album in the import folder and hands its
//    audio files to Aurral, which matches each file to the release's tracks and
//    files it like any other download;
//  - menu actions that find the folder and request the album, so every missing
//    track comes in at once instead of one manual import at a time.

import { readdir, stat, mkdir, copyFile, link, open } from "node:fs/promises";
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
    const audio = entries
      .filter((e) => e.isFile() && AUDIO.has(path.extname(e.name).toLowerCase()) && !e.name.startsWith("."))
      .map((e) => e.name);
    if (audio.length > 0) {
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

function scoreFolder(album, folder, root) {
  const base = path.basename(folder.dir);
  const parent = folder.dir === root ? "" : path.basename(path.dirname(folder.dir));
  const nameScore = Math.max(albumNameScore(album.title, base), albumNameScore(album.title, `${parent} ${base}`) * 0.9);
  const artist = stripFeat(album.artist ?? "");
  const context = `${parent} ${base} ${folder.files.join(" ")}`;
  const artistScore = artist ? coverage(artist, context) : 0.5;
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
    (folder.dir === root && fileShare >= 0.6 && hits >= 2);
  return { score, confident, nameScore, artistScore, overlap, fileShare, hits, named: titles?.named ?? [] };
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

// ---------- reading FLAC tags, for the log ----------

// Reads a FLAC file's length and its album, disc, track, and title tags, so the
// log shows what Aurral will see when it pairs the files with the release.
// Other formats return null.
export async function readFlacInfo(file) {
  if (path.extname(file).toLowerCase() !== ".flac") return null;
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    if (head.toString("latin1") !== "fLaC") return null;
    const info = {};
    let pos = 4;
    for (let block = 0; block < 64; block++) {
      const hdr = Buffer.alloc(4);
      const { bytesRead } = await handle.read(hdr, 0, 4, pos);
      if (bytesRead < 4) break;
      const last = (hdr[0] & 0x80) !== 0;
      const type = hdr[0] & 0x7f;
      const size = hdr.readUIntBE(1, 3);
      if (type === 0 || type === 4) {
        const body = Buffer.alloc(Math.min(size, 1 << 20));
        await handle.read(body, 0, body.length, pos + 4);
        if (type === 0 && body.length >= 18) {
          const rate = (body[10] << 12) | (body[11] << 4) | (body[12] >> 4);
          const samples = (body[13] & 0x0f) * 2 ** 32 + body.readUInt32BE(14);
          if (rate > 0) info.ms = Math.round((samples / rate) * 1000);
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
            if (["ALBUM", "ALBUMARTIST", "ARTIST", "DISCNUMBER", "TRACKNUMBER", "TITLE", "MUSICBRAINZ_ALBUMID"].includes(key)) {
              info[key.toLowerCase()] ??= text.slice(eq + 1);
            }
          }
        }
      }
      pos += 4 + size;
      if (last) break;
    }
    return info;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

// Copies a FLAC file with ARTIST and ALBUMARTIST set to `artist`, keeping the
// file's own artists as PERFORMER. Classical rips often tag the orchestra as the
// artist; Aurral checks a file's artist against the album's, so it would turn
// the file down. Returns false, copying nothing, when `from` isn't a FLAC file.
export async function copyWithArtist(from, to, artist) {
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
  const keyOf = (comment) => comment.slice(0, comment.indexOf("=")).toUpperCase();
  const valueOf = (comment) => comment.slice(comment.indexOf("=") + 1);
  const performers = new Set(comments.filter((c) => keyOf(c) === "PERFORMER").map(valueOf));
  const credited = comments.filter((c) => ["ARTIST", "ALBUMARTIST"].includes(keyOf(c))).map(valueOf);
  comments = comments.filter((c) => !["ARTIST", "ALBUMARTIST"].includes(keyOf(c)));
  for (const name of credited) {
    if (name !== artist && !performers.has(name)) {
      performers.add(name);
      comments.push(`PERFORMER=${name}`);
    }
  }
  comments.push(`ARTIST=${artist}`, `ALBUMARTIST=${artist}`);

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

function clock(ms) {
  if (ms == null) return "?";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---------- settings and helpers ----------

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

// ---------- the plugin ----------

export default {
  async test({ settings }) {
    const root = await importRoot(settings);
    const folders = await findAlbumFolders(root);
    const files = folders.reduce((n, f) => n + f.files.length, 0);
    if (folders.length === 0) return { message: `${root} is readable but holds no audio files yet.` };
    return { message: `Found ${folders.length} album folder${folders.length === 1 ? "" : "s"} with ${files} audio files in ${root}.` };
  },

  actions: {
    async "import-album"({ settings, api, album }) {
      const root = await importRoot(settings);
      const missing = album.tracks.filter((t) => !t.path);
      if (missing.length === 0) return { message: `${album.title} has every track already.` };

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

      const { info, answer } = await requestAlbum(api, album.id);
      console.log(`requested album ${album.id} from ${describe(best, root)}: ${JSON.stringify(answer)?.slice(0, 500)}`);
      const extra = await requestUnlistedTracks(api, info);
      if (extra.requested.length) console.log(`requested ${extra.requested.length} tracks the album didn't list: ${extra.requested.join("; ")}`);
      for (const failure of extra.failed) console.log(`couldn't request ${failure}`);
      const total = missing.length + extra.requested.length;
      const notes = extra.failed.length ? ` ${extra.failed.length} couldn't be requested: ${extra.failed.join("; ")}.` : "";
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
    async search({ settings, track }) {
      const root = await importRoot(settings);
      if (!track?.title) return [];
      const folders = await findAlbumFolders(root);
      const candidates = [];
      for (const folder of folders) {
        for (const rel of folder.files) {
          if (titleOverlap([track.title], [rel])?.hits === 1) candidates.push({ folder, rel });
        }
      }
      const results = [];
      for (const { folder, rel } of candidates.slice(0, 200)) {
        const file = path.join(folder.dir, rel);
        const tags = (await readFlacInfo(file)) ?? {};
        const disc = parseInt(tags.discnumber ?? "", 10) || (isDisc(folder.dir) ? parseInt(path.basename(folder.dir).replace(/\D+/g, ""), 10) || null : null);
        const number = parseInt(tags.tracknumber ?? "", 10) || parseInt(path.basename(rel), 10) || null;
        let rank = 0;
        if (track.album) rank += coverage(tags.album ?? path.basename(folder.dir), track.album) + coverage(track.album, tags.album ?? path.basename(folder.dir));
        if (track.trackNumber && number === track.trackNumber) rank += 1;
        if (track.discNumber && disc === track.discNumber) rank += 1;
        if (track.durationMs && tags.ms) rank += Math.max(0, 1 - Math.abs(track.durationMs - tags.ms) / 30000);
        if (track.artist) rank += coverage(stripFeat(track.artist), `${tags.albumartist ?? ""} ${tags.artist ?? ""} ${folder.dir}`) * 0.5;
        // A file in the album's own folder, at the track's place or under the
        // album's name, stands for the requested track even when its artist tag
        // names the performers: report and tag it with the album's artist.
        const folderAlbum = tags.album ?? path.basename(isDisc(folder.dir) ? path.dirname(folder.dir) : folder.dir);
        const sameAlbum = track.album && Math.max(coverage(folderAlbum, track.album), coverage(track.album, folderAlbum)) >= 0.6;
        const samePlace = track.trackNumber && number === track.trackNumber && (!track.discNumber || !disc || disc === track.discNumber);
        const claim = track.artist && (sameAlbum || samePlace) ? track.artist : null;
        results.push({
          rank,
          id: file,
          title: tags.title ?? path.parse(rel).name.replace(/^\d+[\s.-]*/, ""),
          artist: claim ?? tags.artist ?? tags.albumartist ?? track.artist ?? "Unknown",
          album: tags.album ?? path.basename(folder.dir),
          durationMs: tags.ms ?? null,
          format: path.extname(rel).slice(1).toLowerCase() || null,
          data: claim ? { file, artist: claim } : { file },
        });
      }
      return results
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 10)
        .map(({ rank, ...result }) => result);
    },

    async download({ settings, result, directory }) {
      const root = await importRoot(settings);
      const file = path.resolve(String(result?.data?.file ?? ""));
      if (!inside(root, file)) throw new Error(`${file} is outside the import folder ${root}.`);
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

    async searchAlbum({ settings, album }) {
      const root = await importRoot(settings);
      const plans = await planImports(root, album);
      return plans.slice(0, 5).map((plan) => ({
        id: plan.parts.map((p) => p.dir).join("|"),
        // The folders stand for the requested album, so report the album's own
        // names: folder names like "Artist - Album (1998) [FLAC]" would not match.
        title: album.title ?? path.basename(plan.parts[0].dir),
        artist: album.artist ?? "Unknown",
        trackCount: fileCount(plan),
        format: mainFormat(plan.parts.flatMap((p) => p.files)),
        data: { parts: plan.parts },
      }));
    },

    async downloadAlbum({ settings, result, directory }) {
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
        for (const rel of wanted) {
          const from = path.join(folder, rel);
          const to = path.join(into, rel);
          if (!inside(folder, from)) continue;
          await mkdir(path.dirname(to), { recursive: true });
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
        for (const rel of wanted) {
          const tags = await readFlacInfo(path.join(folder, rel));
          if (tags) {
            console.log(
              `${path.basename(folder)}/${rel}: ${clock(tags.ms)}, disc ${tags.discnumber ?? "-"}, track ${tags.tracknumber ?? "-"}, ` +
                `title "${tags.title ?? "-"}", album "${tags.album ?? "-"}", album artist "${tags.albumartist ?? tags.artist ?? "-"}"` +
                (tags.musicbrainz_albumid ? `, release ${tags.musicbrainz_albumid}` : ""),
            );
          }
        }
      }
      console.log(`gave Aurral ${linked + copied} files from ${parts.map((p) => p.dir).join(", ")} (${linked} hardlinked, ${copied} copied)`);
    },
  },
};
