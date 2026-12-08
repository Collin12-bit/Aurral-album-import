// Album Folder Import: an Aurral plugin that imports whole albums from a folder.
//
// It works in two halves:
//  - a download source that finds an album in the import folder and hands its
//    audio files to Aurral, which matches each file to the release's tracks and
//    files it like any other download;
//  - menu actions that find the folder and request the album, so every missing
//    track comes in at once instead of one manual import at a time.

import { readdir, stat, mkdir, copyFile, link } from "node:fs/promises";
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

function titleOverlap(trackTitles, fileNames) {
  const titles = trackTitles.map((t) => normalize(stripExtras(stripFeat(t)))).filter(Boolean);
  if (titles.length === 0) return null;
  const names = fileNames.map((f) => ` ${normalize(path.parse(f).name)} `);
  const hit = titles.filter((title) => names.some((name) => name.includes(` ${title} `)));
  return { share: hit.length / titles.length, hits: hit.length };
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
// files are relative to dir. Disc folders (CD1, Disc 2) join their parent.
export async function findAlbumFolders(root) {
  const found = new Map();
  let seen = 0;
  async function walk(dir, depth) {
    if (++seen > MAX_DIRS) return;
    const entries = await listDir(dir);
    const audio = entries
      .filter((e) => e.isFile() && AUDIO.has(path.extname(e.name).toLowerCase()) && !e.name.startsWith("."))
      .map((e) => e.name);
    if (audio.length > 0) {
      const base = path.basename(dir);
      const albumDir = DISC_DIR.test(base) && dir !== root ? path.dirname(dir) : dir;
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

  let score =
    overlap === null
      ? nameScore * 0.65 + artistScore * 0.35
      : nameScore * 0.45 + artistScore * 0.25 + overlap * 0.3;
  // The folder the admin points at directly is that album when the tracks agree.
  if (folder.dir === root && (overlap ?? 0) >= 0.5 && hits >= 2) score = Math.max(score, 0.8);

  const confident =
    (nameScore >= 0.75 && (artistScore >= 0.5 || (overlap ?? 0) >= 0.4) && score >= 0.6) ||
    // Track names alone need several songs to agree: one shared title is
    // common between albums of the same artist.
    ((overlap ?? 0) >= 0.6 && hits >= 3 && (artistScore >= 0.5 || nameScore >= 0.5));
  return { score, confident, nameScore, artistScore, overlap };
}

export async function matchAlbum(root, album) {
  const folders = await findAlbumFolders(root);
  return folders
    .map((folder) => ({ folder, ...scoreFolder(album, folder, root) }))
    .filter((m) => m.confident)
    .sort((a, b) => b.score - a.score);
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

function describe(match, root) {
  const rel = path.relative(root, match.folder.dir) || ".";
  return `${rel} (${match.folder.files.length} files)`;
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
  return callApi(api, "/library/albums/request", { method: "POST", body: JSON.stringify(body) });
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

      const matches = await matchAlbum(root, {
        title: album.title,
        artist: album.artist,
        tracks: album.tracks.map((t) => ({ title: t.title })),
      });
      if (matches.length === 0) {
        throw new Error(`No folder in ${root} looks like ${album.artist ?? "Unknown"} – ${album.title}.`);
      }
      const best = matches[0];
      const covered = missing.filter((t) => titleOverlap([t.title], best.folder.files)?.hits === 1).length;
      const found = `Found ${describe(best, root)}; ${covered} of ${missing.length} missing tracks are named in it.`;

      if (settings.previewOnly) return { message: `${found} Preview only is on, so nothing was imported.` };

      const answer = await requestAlbum(api, album.id);
      console.log(`requested album ${album.id} from ${best.folder.dir}: ${JSON.stringify(answer)?.slice(0, 500)}`);
      return {
        message: `${found} Aurral is importing the ${missing.length} missing tracks now; follow them on the album page.`,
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
          .sort((a, b) => b.score - a.score)[0];
        if (!best) {
          notFound.push(entry.title);
          continue;
        }
        if (settings.previewOnly) {
          requested.push(`${entry.title} ← ${describe(best, root)}`);
          continue;
        }
        try {
          await requestAlbum(api, entry.id);
          requested.push(entry.title);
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
    async searchAlbum({ settings, album }) {
      const root = await importRoot(settings);
      const matches = await matchAlbum(root, album);
      return matches.slice(0, 5).map((m) => ({
        id: m.folder.dir,
        // The folder stands for the requested album, so report the album's own
        // names: folder names like "Artist - Album (1998) [FLAC]" would not match.
        title: album.title ?? path.basename(m.folder.dir),
        artist: album.artist ?? "Unknown",
        trackCount: m.folder.files.length,
        format: mainFormat(m.folder.files),
        data: { folder: m.folder.dir },
      }));
    },

    async downloadAlbum({ settings, result, directory }) {
      const root = await importRoot(settings);
      const folder = path.resolve(String(result?.data?.folder ?? ""));
      if (!inside(root, folder)) throw new Error(`${folder} is outside the import folder ${root}.`);
      const entry = (await findAlbumFolders(folder)).find((f) => f.dir === folder);
      if (!entry || entry.files.length === 0) throw new Error(`${folder} has no audio files any more.`);

      let linked = 0;
      let copied = 0;
      for (const rel of entry.files) {
        const from = path.join(folder, rel);
        const to = path.join(directory, rel);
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
      console.log(`gave Aurral ${entry.files.length} files from ${folder} (${linked} hardlinked, ${copied} copied)`);
    },
  },
};
