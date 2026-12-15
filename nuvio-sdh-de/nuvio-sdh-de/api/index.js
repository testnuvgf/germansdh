// Stremio-protocol subtitle addon (works with Nuvio).
// Every option is a DUAL subtitle: German SDH (spoken words only) on top, a second language (English) underneath,
// like https://github.com/awerks/stremio-double-subtitles but with German SDH as the source.
//
// Second language, two ways (SECOND_MODE):
//   files     : a real, best-rated subtitle file in the second language is merged under the German
//   translate : (default) the 3 best German SDH files, each with its own translation and the German file's own timing
//   both      : 1 = German + own translation, timed like the best-rated real English file
//               2 = German + that real English file (its timing is the master)
//               3 = German + own translation, German file's own timing (exactly what the repo does)
// Sources: OpenSubtitles.com REST API, Wyzie Subs (aggregator), SubDL.
//
// Env vars: OS_API_KEY, OS_USERNAME, OS_PASSWORD (required)
//           DEEPL_KEY    (optional, recommended: DeepL translation; otherwise Google's free web endpoint is used)
//           AZURE_TRANSLATOR_KEY, AZURE_TRANSLATOR_REGION (optional backup translator, free 2M characters/month)
//           MYMEMORY_EMAIL (optional: any e-mail, raises the free MyMemory backup to ~50,000 characters/day)
//           SECOND_LANGS (default "en:3,ar:2": second languages in the list and how many entries each gets, 0-5;
//                        "ar" keeps the right-to-left handling). SECOND_LANG only changes the first language of that default.
//           SECOND_MODE  (both | translate | files)
//           WYZIE_KEY, SUBDL_KEY (optional extra sources)
//           ADDON_SECRET (optional: puts every route under /<secret>/)
//           SYNC_OFFSET_MS, SYNC_RATIO (optional: shift / stretch every subtitle)
//           READ_MS_PER_CHAR, MIN_CUE_MS, MAX_CUE_MS (optional: how long cues stay on screen)
//           END_PAD_MS (600), BRIDGE_GAP_MS (1000): keep a line on screen a little AFTER the file's end time, and close
//                        gaps shorter than BRIDGE_GAP_MS between two lines, so text never vanishes while it is still spoken
//           DRIFT_VARIANTS=0 (optional): hide the two extra "drift" entries in the subtitle list
//           KEEP_SDH=0 (optional): remove sound descriptions [..], music and speaker names. Default 1 = KEEP them (SDH)
//           SPLIT (default 2): 2 = one speaker / one sentence per subtitle, 1 = one speaker per subtitle, 0 = as in the file
//           PLAIN_OPTIONS (default 2, 0-5): how many normal non-SDH German subtitles are listed after the SDH ones, labelled "noSDH"
//           MY_SUBS_REPO (optional): "user/repo": list your own transcripts (my-subtitles/<id>.srt) first as "My-transcript"
//           SDH_CHECK=0 (optional): do not check that the German file really contains sound descriptions
//           HIGHLIGHT=1|2|3 (or /s_hl1/ in the link): matching words get the same colour (1), the same small number (2) or both (3).
//                        Every language also gets one "-match" entry in the list (colour + number); HL_ENTRIES=0 hides them. HL_COLORS, HL_BUDGET_MS
//           SECOND_COLOR, FONT_FACE, ALIGN_SECOND=0 (optional look & feel)
//
// Settings WITHOUT redeploying: put them in the install link, e.g.
//   https://YOUR-APP.vercel.app/s_pad900_lead0_off-300/manifest.json          (no secret)
//   https://YOUR-APP.vercel.app/YOUR_SECRET/s_pad900_lead0_off-300/manifest.json
// keys: pad, bridge (ms) | lead (ms early) | off (ms, + = later) | ratio (drift, 1.04271 / 0.95904) | sdh (0/1) | split (0/1/2)
//       read (ms per char) | min, max (ms on screen). Remove and re-add the addon in Nuvio after changing the link.
//           OS_API_BASE, WYZIE_BASE (testing only)

// MY_SUBS_REPO = "user/repo" (public GitHub repo). Files from the transcription tool, my-subtitles/<imdb id>.srt (series:
// tt1234567_1_2.srt), are listed first as "My-transcript". MY_SUBS_BRANCH (main), MY_SUBS_DIR (my-subtitles).
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const zlib = require("zlib");

const UA = "NuvioSdhDe v2.17.1";
const API_DEFAULT = "https://api.opensubtitles.com/api/v1";
const WYZIE_DEFAULT = "https://sub.wyzie.io";
const SUBDL_API = "https://api.subdl.com/api/v1/subtitles";
const SUBDL_DL = "https://dl.subdl.com";

// ---- Settings you may want to change -------------------------------------
// Second languages listed, in order, with how many entries each gets. SECOND_LANGS="en:3,ar:2" (default: SECOND_LANG with 3
// entries, then Arabic with 2). The first language is the "primary" one: the noSDH and drift entries use it.
function parsePlan() {
  const first = (process.env.SECOND_LANG || "en").toLowerCase();
  const src = process.env.SECOND_LANGS || `${first}:3${first === "ar" ? "" : ",ar:2"}`;
  const out = [];
  for (const part of src.split(/[,\s]+/).filter(Boolean)) {
    const [l, n] = part.split(":");
    const lang = String(l || "").toLowerCase();
    if (!/^[a-z]{2}(-[a-z]{2,4})?$/.test(lang) || out.some((x) => x.lang === lang)) continue;
    const count = n === undefined ? 3 : Math.min(5, Math.max(0, parseInt(n, 10) || 0));
    out.push({ lang, count });
  }
  return out.length ? out : [{ lang: "en", count: 3 }];
}
const PLAN = parsePlan();
const LANGS = PLAN.map((x) => x.lang);
const SECOND_LANG = LANGS[0];          // primary second language
const isRtlLang = (l) => ["ar", "he", "fa", "ur"].includes(l);
const SECOND_MODE = ["both", "files"].includes(process.env.SECOND_MODE) ? process.env.SECOND_MODE : "translate";
const DUAL_OPTIONS = 3;            // how many dual choices to list
const FALLBACK_FILES = 2;          // extra second-language files tried when the first one fails to download or does not fit
const GOOD_FIT = 0.45;             // a real file this well aligned with the German is accepted immediately
const MIN_FIT = 0.2;               // below this the file is judged to be another episode/cut and dropped
const SECOND_SDH_ONLY = false;     // true = only use second-language files flagged SDH
const SECOND_COLOR = process.env.SECOND_COLOR || process.env.ARABIC_COLOR || "";   // e.g. "#FFEB3B"; empty = same colour
const FONT_FACE = process.env.FONT_FACE || "";         // e.g. "Arial"; many players ignore it
const ALIGN_SECOND = process.env.ALIGN_SECOND !== "0" && process.env.ALIGN_ARABIC !== "0";
const READ_MS_PER_CHAR = Number(process.env.READ_MS_PER_CHAR) || 85;  // reading time per character of BOTH languages (60 = ~17 chars/s)
const MIN_CUE_MS = Number(process.env.MIN_CUE_MS) || 2800;       // cues shorter than this are lengthened (never into the next cue)
const MAX_CUE_MS = Number(process.env.MAX_CUE_MS) || 7000;        // cues longer than this are cut (they linger on screen)
const MERGE_FRAGMENTS = process.env.MERGE_FRAGMENTS === "1";        // 1 = glue split sentences (shows words before they are spoken)
const ANCHOR_SECOND = process.env.ANCHOR !== "german";             // real-file option: timing of the second-language file is the master
const OTHER_SOURCE_PENALTY = 10;   // Wyzie / SubDL files carry no ratings, so they start slightly behind
const SYNC_OFFSET_MS = Number(process.env.SYNC_OFFSET_MS) || 0;
// Stretch all times (drift that grows over the film): 25 -> 23.976 fps = 1.04271, 23.976 -> 25 = 0.95904.
const SYNC_RATIO = Number(process.env.SYNC_RATIO) || 1;
const CACHE_V = "25";              // bump to force players/CDN to re-fetch subtitle files
const LEAD_MS = process.env.LEAD_MS === undefined ? 350 : Number(process.env.LEAD_MS) || 0;   // show each cue this much BEFORE its start
const LINE_MAX = Number(process.env.LINE_MAX) || 84;   // one line per language up to this many characters (about 95 % of the picture width); longer ones are broken in two. Lower it if your player wraps lines early.
// a cue of at most this many words that continues the previous (unfinished) sentence is merged into it; 0 = off
const ORPHAN_WORDS = process.env.ORPHAN_WORDS === undefined ? 2 : Number(process.env.ORPHAN_WORDS) || 0;
const SPACER = process.env.LANG_GAP === "0" ? "" : "\u200B\n";   // an empty line between German and the second language
// The player's own subtitle delay moves start AND end together, so it can never keep a line on screen longer.
// These two do: every cue is held END_PAD_MS past the file's end time, and a gap shorter than BRIDGE_GAP_MS between two
// cues is closed (always at least 60 ms before the next cue starts).
const END_PAD_MS = process.env.END_PAD_MS === undefined ? 600 : Number(process.env.END_PAD_MS) || 0;
const BRIDGE_GAP_MS = process.env.BRIDGE_GAP_MS === undefined ? 1000 : Number(process.env.BRIDGE_GAP_MS) || 0;
const DRIFT_VARIANTS = process.env.DRIFT_VARIANTS !== "0";   // two extra list entries for a delay that grows over the film

// Timing settings for ONE request. Defaults come from the values above; the install link can override them
// (see the header). AsyncLocalStorage keeps concurrent requests from seeing each other's settings.
const DEFAULT_CFG = {
  read: READ_MS_PER_CHAR, min: MIN_CUE_MS, max: MAX_CUE_MS, lead: LEAD_MS,
  off: SYNC_OFFSET_MS, ratio: SYNC_RATIO, pad: END_PAD_MS, bridge: BRIDGE_GAP_MS,
  sdh: process.env.KEEP_SDH === "0" ? 0 : 1,
  split: process.env.SPLIT === undefined ? 2 : Math.min(2, Math.max(0, Math.round(Number(process.env.SPLIT)) || 0)),
  sdhcheck: process.env.SDH_CHECK === "0" ? 0 : 1,
  // hl: a German word and its translation get the same colour (1), the same small number (2), or both (3).
  // Needs one extra translation of every distinct German word.
  hl: Math.min(3, Math.max(0, Math.round(Number(process.env.HIGHLIGHT)) || 0)),
  lang: 0,   // index into LANGS: which second language THIS request is about (the install link never sets it; entries do)
  // plain = how many NORMAL (non-SDH) German subtitles are listed after the SDH ones, labelled "noSDH" (0 = none)
  plain: process.env.PLAIN_OPTIONS === undefined ? 2 : Math.min(5, Math.max(0, Math.round(Number(process.env.PLAIN_OPTIONS)) || 0))
};
const CFG_LIMITS = {
  read: [0, 300], min: [0, 8000], max: [1000, 20000], lead: [0, 2000],
  off: [-60000, 60000], ratio: [0.9, 1.1], pad: [0, 3000], bridge: [0, 3000],
  sdh: [0, 1], split: [0, 2], sdhcheck: [0, 1], plain: [0, 5], hl: [0, 3], lang: [0, LANGS.length - 1]
};
// A file name that says SDH / HoH / hearing impaired (used when a source cannot tell us the flag).
const SDH_NAME = /(^|[^a-z0-9])(sdh|hoh|hearing[ ._-]?impaired)([^a-z0-9]|$)/i;
const cfgStore = new AsyncLocalStorage();
const currentCfg = () => cfgStore.getStore() || DEFAULT_CFG;
const curLang = () => LANGS[currentCfg().lang] || LANGS[0];   // second language of the request being served
const rtl = () => isRtlLang(curLang());
const CFG_SEG = /^s_[a-z0-9_.-]+$/i;
function parseCfgSeg(seg) {
  const over = {};
  for (const m of seg.slice(2).matchAll(/([a-z]+)(-?\d+(?:\.\d+)?)/gi)) {
    const k = m[1].toLowerCase(), v = Number(m[2]);
    if (CFG_LIMITS[k] && Number.isFinite(v)) over[k] = Math.min(CFG_LIMITS[k][1], Math.max(CFG_LIMITS[k][0], v));
  }
  return over;
}
const cfgSegFrom = (over) => {
  const e = Object.entries(over);
  return e.length ? "s_" + e.map(([k, v]) => `${k}${v}`).join("_") : "";
};
// ---------------------------------------------------------------------------

let token = null;
let apiBase = process.env.OS_API_BASE || API_DEFAULT;
const wyzieBase = process.env.WYZIE_BASE || WYZIE_DEFAULT;

const MANIFEST = {
  id: "community.opensubtitles.sdh.de",
  version: "2.17.1",
  name: `German SDH + ${LANGS.map((l) => l.toUpperCase()).join("/")} (dual)`,
  description: `German SDH (spoken words) on top, ${LANGS.map((l) => l.toUpperCase()).join(" or ")} underneath, in one subtitle. Sources: OpenSubtitles, Wyzie, SubDL.`,
  resources: ["subtitles"],
  types: ["movie", "series"],
  idPrefixes: ["tt"],
  catalogs: [],
  behaviorHints: { configurable: false }
};

// ===== File references =======================================================
// A "ref" identifies one subtitle file inside our own URLs:
//   digits                 -> OpenSubtitles file_id
//   "w" + base64url(url)   -> a Wyzie download URL
//   "s" + base64url(path|season|episode) -> a SubDL zip

const shortId = (ref) => crypto.createHash("sha1").update(ref).digest("hex").slice(0, 10);
const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url").toString("utf8");

const WYZIE_HOST = /(^|\.)wyzie\.(io|ru)$/i;
const SUBDL_PATH = /^\/subtitle\/[\w.\-]+\.zip$/;

function wyzieUrlFromRef(ref) {
  const url = new URL(unb64(ref.slice(1)));
  // Only ever fetch from Wyzie itself, never an arbitrary host.
  if (url.protocol !== "https:" || !WYZIE_HOST.test(url.hostname)) throw new Error("bad wyzie url");
  return url.toString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== OpenSubtitles API ====================================================

function osHeaders(extra = {}) {
  return {
    "Api-Key": process.env.OS_API_KEY || "",
    "User-Agent": UA,
    Accept: "application/json",
    ...extra
  };
}

// Only ONE login runs at a time; everybody else waits for it (OpenSubtitles answers parallel logins with 429).
let loginPromise = null;
function login() {
  if (!loginPromise) loginPromise = doLogin().finally(() => { loginPromise = null; });
  return loginPromise;
}

async function doLogin() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`${apiBase}/login`, {
      method: "POST",
      headers: osHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ username: process.env.OS_USERNAME, password: process.env.OS_PASSWORD })
    });
    if (r.status === 429) {
      const wait = Number(r.headers.get("retry-after")) || 0;
      await sleep(Math.min(5000, Math.max(1200, wait * 1000)) + attempt * 500);
      continue;
    }
    if (!r.ok) throw new Error(`login failed: ${r.status}`);
    const j = await r.json();
    token = j.token;
    if (!process.env.OS_API_BASE && j.base_url) apiBase = `https://${j.base_url}/api/v1`;
    return;
  }
  throw new Error("login failed: 429 (rate limited)");
}

// Returns every OpenSubtitles candidate for one language with the fields we rank on.
async function searchLang(type, id, extra, lang, hearing, extraParams = {}) {
  const [imdb, season, episode] = id.split(":");
  const params = { hearing_impaired: hearing, languages: lang, ...extraParams };

  if (type === "series") {
    if (!season || !episode) return [];
    params.parent_imdb_id = imdb.replace(/^tt/, "");
    params.season_number = season;
    params.episode_number = episode;
  } else {
    params.imdb_id = imdb.replace(/^tt/, "");
  }
  if (extra.videoHash) params.moviehash = extra.videoHash;

  const qs = Object.keys(params).sort().map((k) => `${k}=${encodeURIComponent(params[k])}`).join("&");
  const r = await fetch(`${apiBase}/subtitles?${qs}`, { headers: osHeaders() });
  if (!r.ok) throw new Error(`search failed (${lang}): ${r.status}`);
  const j = await r.json();

  return (j.data || [])
    .filter((d) => d.attributes && d.attributes.language === lang)
    .filter((d) => hearing !== "only" || d.attributes.hearing_impaired === true)
    .map((d) => {
      const a = d.attributes;
      const file = a.files && a.files[0];
      return {
        ref: file && file.file_id ? String(file.file_id) : null,
        source: "os",
        release: [a.release, file && file.file_name].filter(Boolean).join(" "),
        ratings: Number(a.ratings) || 0,
        downloads: a.download_count || 0,
        trusted: a.from_trusted === true,
        hashMatch: a.moviehash_match === true,
        machine: a.machine_translated === true || a.ai_translated === true,
        hiUnknown: false
      };
    })
    .filter((c) => c.ref);
}

// ===== Wyzie Subs API (aggregates several providers) =========================

// First boolean found among the possible "hearing impaired" field names, else undefined.
const hiFlag = (d) => [d.isHearingImpaired, d.hearingImpaired, d.hi].find((v) => typeof v === "boolean");

async function searchWyzie(type, id, lang, hearing) {
  const key = process.env.WYZIE_KEY;
  if (!key) return [];
  const [imdb, season, episode] = id.split(":");
  const params = { id: imdb, language: lang, format: "srt", source: "all", key };
  if (hearing) params.hi = "true";
  if (type === "series") {
    if (!season || !episode) return [];
    params.season = season;
    params.episode = episode;
  }
  const call = (p) => fetch(`${wyzieBase}/search?${Object.keys(p).map((k) => `${k}=${encodeURIComponent(p[k])}`).join("&")}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(8000)
  });
  let r = await call(params);
  if (r.status === 400) {
    // some deployments reject source=all; retry with the default source
    delete params.source;
    r = await call(params);
  }
  if (r.status === 404) return [];   // Wyzie answers 404 when it simply has nothing for this title
  if (!r.ok) throw new Error(`wyzie search failed (${lang}): ${r.status}`);
  const list = await r.json();
  if (!Array.isArray(list)) return [];

  let items = list
    .filter((d) => d && d.url && String(d.language || "").toLowerCase() === lang)
    .filter((d) => !d.format || String(d.format).toLowerCase() === "srt")
    .filter((d) => {
      try { return WYZIE_HOST.test(new URL(d.url).hostname); } catch { return false; }
    });
  // keep only flagged hearing-impaired files when the API tells us which ones they are
  const known = items.some((d) => hiFlag(d) !== undefined);
  const named = (d) => SDH_NAME.test([d.release, d.fileName, d.matchedRelease, d.media].filter(Boolean).join(" "));
  // a hearing-impaired search keeps ONLY files the source flags as SDH, or whose name says so; never unflagged ones
  if (hearing) items = items.filter((d) => (known && hiFlag(d) === true) || named(d));

  return items.map((d) => ({
    ref: "w" + b64(d.url),
    source: "wyzie",
    release: [d.matchedRelease, d.release, d.fileName, d.media].filter(Boolean).join(" "),
    ratings: 0,
    downloads: 0,
    trusted: false,
    hashMatch: false,
    machine: false,
    hiUnknown: false
  }));
}

// ===== SubDL API ==============================================================

async function searchSubdl(type, id, lang, hearing) {
  const key = process.env.SUBDL_KEY;
  if (!key) return [];
  const [imdb, season, episode] = id.split(":");
  const L = lang.toUpperCase();
  const params = { api_key: key, imdb_id: imdb, languages: L, type: type === "series" ? "tv" : "movie", subs_per_page: 30 };
  if (type === "series") {
    if (!season || !episode) return [];
    params.season_number = season;
    params.episode_number = episode;
  }
  if (hearing) params.hi = 1;
  const qs = Object.keys(params).map((k) => `${k}=${encodeURIComponent(params[k])}`).join("&");
  const r = await fetch(`${SUBDL_API}?${qs}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error(`subdl search failed (${lang}): ${r.status}`);
  const j = await r.json();
  if (!j) return [];
  if (j.status === false) {
    // "nothing found" is normal; anything else (bad key, rate limit...) is shown by /debug instead of staying silent
    const msg = String(j.error || j.message || "status false");
    if (/not ?found|can.?t find|no (subtitle|result)/i.test(msg)) return [];
    throw new Error("subdl: " + msg.slice(0, 120));
  }

  let items = (j.subtitles || [])
    .filter((d) => d && typeof d.url === "string" && SUBDL_PATH.test(d.url) && !d.full_season)
    .filter((d) => !/^[a-z]{2}$/i.test(String(d.language || "")) || String(d.language).toUpperCase() === L);
  const known = items.some((d) => typeof d.hi === "boolean");
  const named = (d) => SDH_NAME.test([d.release_name, d.name].filter(Boolean).join(" "));
  if (hearing) items = items.filter((d) => (known && d.hi === true) || named(d));

  return items.map((d) => ({
    ref: "s" + b64(`${d.url}|${season || ""}|${episode || ""}`),
    source: "subdl",
    release: [d.release_name, d.name].filter(Boolean).join(" "),
    ratings: 0,
    downloads: 0,
    trusted: false,
    hashMatch: false,
    machine: false,
    hiUnknown: false
  }));
}

// ===== Downloading ===========================================================

function decodeText(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("windows-1252").decode(buf); // older German subs
  }
}

async function downloadOs(fileId, retry = true) {
  if (!token) await login();
  const r = await fetch(`${apiBase}/download`, {
    method: "POST",
    headers: osHeaders({ "Content-Type": "application/json", Authorization: `Bearer ${token}` }),
    body: JSON.stringify({ file_id: Number(fileId), sub_format: "srt" })
  });
  if (r.status === 401 && retry) {
    token = null;
    return downloadOs(fileId, false);
  }
  if (r.status === 429 && retry) {
    await sleep(1500);
    return downloadOs(fileId, false);
  }
  if (!r.ok) throw new Error(`download request failed: ${r.status}`);
  const j = await r.json();
  if (!j.link) throw new Error("no download link (quota reached?)");

  const f = await fetch(j.link, { headers: { "User-Agent": UA } });
  if (!f.ok) throw new Error(`file fetch failed: ${f.status}`);
  return decodeText(Buffer.from(await f.arrayBuffer()));
}

async function downloadWyzie(ref) {
  const f = await fetch(wyzieUrlFromRef(ref), {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(10000)
  });
  if (!f.ok) throw new Error(`wyzie file fetch failed: ${f.status}`);
  return decodeText(Buffer.from(await f.arrayBuffer()));
}

// Minimal zip reader: returns the .srt inside a SubDL zip (for season packs, the one for this episode).
function unzipSrt(buf, season, episode) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65600); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < total; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28), xlen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    files.push({ name: buf.subarray(off + 46, off + 46 + nlen).toString("utf8"), method, csize, lho });
    off += 46 + nlen + xlen + clen;
  }
  const srts = files.filter((f) => /\.srt$/i.test(f.name));
  if (!srts.length) throw new Error("no srt in zip");
  let pick = srts[0];
  if (srts.length > 1 && episode) {
    const s = Number(season) || 0, e = Number(episode);
    const re = new RegExp(`(s0*${s}[\\s._-]*e0*${e}(?!\\d))|(\\b0*${s}x0*${e}(?!\\d))`, "i");
    pick = srts.find((f) => re.test(f.name)) || srts[0];
  }
  const ln = buf.readUInt16LE(pick.lho + 26), lx = buf.readUInt16LE(pick.lho + 28);
  const start = pick.lho + 30 + ln + lx;
  const data = buf.subarray(start, start + pick.csize);
  return pick.method === 0 ? data : zlib.inflateRawSync(data);
}

async function downloadSubdl(ref) {
  const [path, season, episode] = unb64(ref.slice(1)).split("|");
  if (!SUBDL_PATH.test(path)) throw new Error("bad subdl path");
  const f = await fetch(`${SUBDL_DL}${path}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!f.ok) throw new Error(`subdl file fetch failed: ${f.status}`);
  return decodeText(unzipSrt(Buffer.from(await f.arrayBuffer()), season, episode));
}

function download(ref) {
  if (ref.startsWith("w")) return downloadWyzie(ref);
  if (ref.startsWith("s")) return downloadSubdl(ref);
  return downloadOs(ref);
}

// ===== Ranking ================================================================

const STOP = new Set(["srt", "mkv", "mp4", "avi", "the", "de", "ger", "german", "sdh", "hi", "and", "ar", "arabic", "en", "eng", "english"]);

function tokens(s) {
  return new Set(
    String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t))
  );
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

// German: the best SDH file = exact video match, then same release name, trusted, rated, popular.
function scoreDe(c, fileTokens) {
  let s = 0;
  if (c.hashMatch) s += 1000;
  s += jaccard(tokens(c.release), fileTokens) * 100;
  if (c.trusted) s += 20;
  s += c.ratings * 5;
  s += Math.log10(c.downloads + 1) * 10;
  if (c.machine) s -= 40;
  if (c.hiUnknown) s -= 30;
  if (c.source !== "os") s -= OTHER_SOURCE_PENALTY;
  return s;
}

// Second language: the best NOTED (rated) file first, then popularity, then closeness to your video file.
function scoreSecond(c, fileTokens) {
  let s = 0;
  if (c.hashMatch) s += 1000;
  s += c.ratings * 30;
  s += Math.log10(c.downloads + 1) * 15;
  if (c.trusted) s += 20;
  s += jaccard(tokens(c.release), fileTokens) * 40;
  if (c.machine) s -= 60;
  if (c.source !== "os") s -= OTHER_SOURCE_PENALTY;
  return s;
}

function rank(list, fileTokens, scorer) {
  const seen = new Set();
  return list
    .filter((c) => (seen.has(c.ref) ? false : (seen.add(c.ref), true)))
    .map((c) => ({ ...c, score: scorer(c, fileTokens) }))
    .sort((a, b) => b.score - a.score);
}

// ===== SRT parsing ============================================================

function parseSrt(text) {
  text = text.replace(/^﻿/, "").replace(/\r/g, "");
  const cues = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const idx = lines.findIndex((l) => l.includes("-->"));
    if (idx < 0) continue;
    const m = lines[idx].match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) continue;
    const ms = (h, mi, s, f) => ((+h * 60 + +mi) * 60 + +s) * 1000 + +String(f).padEnd(3, "0").slice(0, 3);
    const body = lines.slice(idx + 1).join("\n").replace(/\{\\[^}]*\}/g, "").trim();
    if (!body) continue;
    cues.push({ start: ms(m[1], m[2], m[3], m[4]), end: ms(m[5], m[6], m[7], m[8]), text: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}

function fmtTime(t) {
  t = Math.max(0, Math.round(t));
  const ms = t % 1000, s = Math.floor(t / 1000) % 60, m = Math.floor(t / 60000) % 60, h = Math.floor(t / 3600000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

function toSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${fmtTime(c.start)} --> ${fmtTime(c.end)}\n${c.text}\n`).join("\n");
}

// LRM/RLM, LRE/RLE/PDF/LRO/RLO, and the isolate controls.
const BIDI = /[‎‏‪-‮⁦-⁩]/g;
const plain = (t) => t.replace(/<[^>]+>/g, "").replace(BIDI, "");

// ===== Cleaning: spoken words only ============================================

// [Musik] (Leute jubeln) {..} are removed, then any lone bracket characters that are left over.
function stripNoise(t) {
  return t.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, "").replace(/[\[\](){}]/g, "");
}

// ALL-CAPS speaker labels like "MAMA:" or "- ELENA:" at the start of a line.
const SPEAKER = /^(\s*(?:<[^>]+>)*\s*-?\s*(?:<[^>]+>)*\s*)[A-ZÄÖÜ][A-ZÄÖÜ0-9 .'\-]{1,24}:\s*(?:<\/[a-z]+>)?\s*/;

function balanceTags(line) {
  return ["i", "b", "u"].reduce((x, tg) => {
    const open = (x.match(new RegExp(`<${tg}>`, "g")) || []).length;
    const close = (x.match(new RegExp(`</${tg}>`, "g")) || []).length;
    return open === close ? x : x.replace(new RegExp(`</?${tg}>`, "g"), "");
  }, line);
}

// Returns the lines of one cue (possibly none). With sdh=1 (default) sound descriptions [..], music and speaker names are
// KEPT, because that is exactly what a deaf viewer needs; with sdh=0 only the spoken words stay.
function cleanLines(text, german) {
  const keep = currentCfg().sdh === 1;
  const tidy = (l) => balanceTags(l.replace(/<(\w+)[^>]*>\s*<\/\1>/g, "").replace(/\s{2,}/g, " ").trim());
  const nonEmpty = (l) => plain(l).replace(/^[-\u2013\u2014\s]+$/, "").trim();
  if (keep) return text.split("\n").map(tidy).filter(nonEmpty);
  const before = text.split("\n").filter((l) => l.trim()).length;
  const lines = stripNoise(text)
    .split("\n")
    .filter((l) => !/[\u266A\u266B]/.test(l) && !/^\s*#.*#?\s*$/.test(l))
    .map((l) => (german ? l.replace(SPEAKER, "$1") : l))
    .map(tidy)
    .filter(nonEmpty);
  // the other speaker's line was sound-only: a lone dialogue dash makes no sense any more
  if (before > 1 && lines.length === 1) lines[0] = lines[0].replace(/^((?:<[^>]+>)*)[-\u2013\u2014]\s*/, "$1");
  return lines;
}

function cleanSdh(cues) {
  const out = [];
  for (const c of cues) {
    const lines = cleanLines(c.text, true);
    if (lines.length) out.push({ ...c, text: lines.join("\n") });
  }
  return out;
}

// Joins German cues that are one sentence cut in two (no end punctuation, tiny gap).
function mergeFragments(cues) {
  const out = [];
  for (const c of cues) {
    const prev = out[out.length - 1];
    if (prev) {
      const a = plain(prev.text).trim();
      const b = plain(c.text).trim();
      const complete = /[.?!…؟»"'\])]$/.test(a);
      if (!complete && c.start - prev.end <= 400 && !/^[-–—\[(]/.test(b) && a.length + b.length <= 84) {
        prev.text = `${prev.text.replace(/\n/g, " ")} ${c.text.replace(/\n/g, " ")}`;
        prev.end = Math.max(prev.end, c.end);
        continue;
      }
    }
    out.push({ ...c });
  }
  return out;
}

const wordCount = (t) => plain(t).trim().split(/\s+/).filter(Boolean).length;
const hasDash = (t) => /(^|\n)\s*(<[^>]+>)*[-\u2013\u2014]/.test(t);
const SENTENCE_END = /[.?!\u2026:"\u00BB\u201D)\]]$/;

// A cue with only one or two words that belongs to the previous, unfinished sentence ("Ein bisschen" / "Hexengezwitscher?")
// is joined to it instead of flashing up alone. Everything else keeps the file's own timing.
function mergeOrphans(cues) {
  const out = [];
  for (const c of cues) {
    const prev = out[out.length - 1];
    if (prev && ORPHAN_WORDS) {
      const a = plain(prev.text).trim(), b = plain(c.text).trim();
      const small = wordCount(b) <= ORPHAN_WORDS || wordCount(a) <= ORPHAN_WORDS;
      if (small && !SENTENCE_END.test(a) && c.start - prev.end <= 700 && !hasDash(prev.text) && !hasDash(c.text) && a.length + b.length <= 90 && !isSoundCue(prev.text) && !isSoundCue(c.text)) {
        prev.text = `${prev.text.replace(/\n/g, " ")} ${c.text.replace(/\n/g, " ")}`;
        prev.end = Math.max(prev.end, c.end);
        continue;
      }
    }
    out.push({ ...c });
  }
  return out;
}

// Does this German file really contain SDH information (sound descriptions, music, speaker names)?
// A real SDH file has them in a few percent of its cues; a normal subtitle file has almost none.
function looksSdh(cues) {
  let marks = 0;
  for (const c of cues) {
    if (/[\[(♪♫]/.test(c.text) || c.text.split("\n").some((l) => SPEAKER.test(l))) marks++;
  }
  return marks >= Math.max(3, Math.round(cues.length * 0.012));
}

// When no German file with SDH information could be found, say so in the first quiet moment instead of staying silent.
function withNotice(srt) {
  const cues = parseSrt(srt);
  let prevEnd = 0;
  for (let i = 0; i < cues.length && cues[i].start < 15 * 60 * 1000; i++) {
    if (cues[i].start - prevEnd >= 2600) {
      const start = prevEnd + 100;
      cues.splice(i, 0, {
        start,
        end: Math.min(cues[i].start - 100, start + 5000),
        text: "Hinweis: Diese Datei enth\u00E4lt kaum Ger\u00E4uschbeschreibungen (evtl. kein echtes SDH). Bitte einen anderen Eintrag w\u00E4hlen.\n\u200BNote: this file has hardly any sound descriptions (it may not be true SDH). Try another entry."
      });
      return toSrt(cues);
    }
    prevEnd = Math.max(prevEnd, cues[i].end);
  }
  return srt;
}

// ---- one speaker / one sentence per subtitle ---------------------------------------------------
const ABBR = /(?:^|[\s(\[])(?:dr|hr|hrn|fr|frl|prof|nr|st|bzw|usw|ca|etc|vgl|evtl|ggf|sog|mr|mrs|ms|jr|sr)\.$/i;
const DOTTED = /(?:z\.\s?B|d\.\s?h|u\.\s?a|i\.\s?d\.\s?R|u\.\s?s\.\s?w|o\.\s?ä|z\.\s?T)\.$/i;

// Splits one line into sentences. Never after an abbreviation ("Dr."), an initial ("J."), a number ("3.") or an ellipsis.
function sentencesOf(line) {
  const out = [];
  const re = /([.?!…]+["'»“”’)\]]*)\s+(?=(?:<[^>]+>)*["'»„“(\[]?[A-ZÄÖÜ0-9])/g;
  let last = 0, m;
  while ((m = re.exec(line))) {
    const before = line.slice(0, m.index + 1);
    if (/\.\.\.|…/.test(m[1])) continue;
    if (m[1][0] === "." && (ABBR.test(before) || DOTTED.test(before) || /(?:^|\s)[A-ZÄÖÜ]\.$/.test(before) || /\d\.$/.test(before))) continue;
    out.push(line.slice(last, m.index + m[1].length).trim());
    last = m.index + m[0].length;
  }
  out.push(line.slice(last).trim());
  return out.filter(Boolean);
}

const MIN_PART_MS = 900;   // a part shorter than this on screen cannot be read: then the cue stays as one block

// One cue -> one cue per speaker (SPLIT >= 1) and per sentence (SPLIT = 2). The file's time is shared in proportion to the
// text length, which is a good guess for when each part is spoken. A cue too short to share is left alone.
function splitCue(c) {
  const mode = currentCfg().split;
  if (!mode) return [c];
  const lines = c.text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [c];
  let units = [];
  if (lines.some(isDashLine)) {
    for (const l of lines) {
      if (isDashLine(l) || !units.length) units.push(l);
      else units[units.length - 1] += " " + l;   // the file wrapped one speaker's line
    }
  } else {
    units = [lines.join(" ")];
  }
  if (mode >= 2) units = units.flatMap(sentencesOf);
  if (units.length < 2) return [c];

  const weights = units.map((u) => Math.max(10, plain(u).length));
  const total = weights.reduce((a, b) => a + b, 0);
  const span = c.end - c.start;
  if (weights.some((w) => (span * w) / total < MIN_PART_MS)) return [c];

  let acc = 0;
  return units.map((u, i) => {
    const start = Math.round(c.start + (span * acc) / total);
    acc += weights[i];
    const end = i === units.length - 1 ? c.end : Math.round(c.start + (span * acc) / total) - 60;
    return { start, end, text: balanceTags(u) };
  });
}

const splitCues = (cues) => cues.flatMap(splitCue);

// parse + clean + glue fragments; falls back to the uncleaned cues if cleaning would remove everything
function loadGerman(text) {
  const raw = parseSrt(text);
  const cleaned = cleanSdh(raw);
  const cues = cleaned.length ? cleaned : raw;
  return MERGE_FRAGMENTS ? mergeFragments(cues) : mergeOrphans(cues);
}

// ===== Alignment ==============================================================

function nearest(arr, t) {
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < t) lo = mid + 1; else hi = mid;
  }
  let v = arr[lo];
  if (lo > 0 && Math.abs(arr[lo - 1] - t) < Math.abs(v - t)) v = arr[lo - 1];
  return v;
}

const isSoundCue = (t) => {
  const p = plain(t).trim();
  return /^[\[(♪]/.test(p) && /[\])♪]$/.test(p);
};

// Frame-rate stretch + offset (coarse then fine search), then local drift per ~8 minutes.
// Returns { map(t) } converting a second-language timestamp to German time.
function computeMap(de, ar) {
  const identity = { map: (t) => t, ratio: 1, offset: 0 };
  if (!de.length || !ar.length) return identity;

  const ref = de.filter((c) => !isSoundCue(c.text));
  const base = ref.length >= 10 ? ref : de;
  const step = Math.max(1, Math.ceil(base.length / 600));
  const sample = base.filter((_, i) => i % step === 0);
  const ratios = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];
  const count = (scaled, off, tol) => {
    let sc = 0;
    for (const c of sample) {
      const t = c.start - off;
      if (Math.abs(nearest(scaled, t) - t) <= tol) sc++;
    }
    return sc;
  };

  let best = { r: 1, off: 0, score: -1 };
  let zero = 0;
  for (const r of ratios) {
    const scaled = ar.map((c) => c.start * r);
    for (let off = -60000; off <= 60000; off += 500) {
      const sc = count(scaled, off, 800);
      if (r === 1 && off === 0) zero = sc;
      if (sc > best.score) best = { r, off, score: sc };
    }
  }
  if (!(best.score >= zero * 1.15 && best.score >= sample.length * 0.15)) {
    if (zero < sample.length * 0.15) return identity;
    best = { r: 1, off: 0, score: zero };
  }

  const scaledBest = ar.map((c) => c.start * best.r);
  let fineBest = { off: best.off, score: -1 };
  for (let off = best.off - 600; off <= best.off + 600; off += 50) {
    const sc = count(scaledBest, off, 350);
    if (sc > fineBest.score) fineBest = { off, score: sc };
  }
  const diffs = [];
  for (const c of sample) {
    const t = c.start - fineBest.off;
    const d = t - nearest(scaledBest, t);
    if (Math.abs(d) <= 500) diffs.push(d);
  }
  diffs.sort((x, y) => x - y);
  const off0 = Math.round(fineBest.off + (diffs.length ? diffs[diffs.length >> 1] : 0));
  const map0 = (t) => t * best.r + off0;

  const aligned = ar.map((c) => map0(c.start));
  const WIN = 8 * 60 * 1000;
  const groups = new Map();
  for (const c of base) {
    const d = c.start - nearest(aligned, c.start);
    if (Math.abs(d) > 2000) continue;
    const k = Math.floor(c.start / WIN);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ t: c.start, d });
  }
  const pts = [];
  for (const g of groups.values()) {
    if (g.length < 6) continue;
    const ds = g.map((x) => x.d).sort((x, y) => x - y);
    pts.push({ t: g.reduce((a, x) => a + x.t, 0) / g.length, d: ds[ds.length >> 1] });
  }
  pts.sort((x, y) => x.t - y.t);
  if (!pts.length) return { map: map0, ratio: best.r, offset: off0 };

  const drift = (t) => {
    if (t <= pts[0].t) return pts[0].d;
    if (t >= pts[pts.length - 1].t) return pts[pts.length - 1].d;
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i].t) {
        const p = pts[i - 1], q = pts[i];
        return p.d + ((q.d - p.d) * (t - p.t)) / (q.t - p.t);
      }
    }
    return 0;
  };
  return { map: (t) => { const m = map0(t); return m + drift(m); }, ratio: best.r, offset: off0 };
}

// Alignment plus a "quality": the share of German cues that now have a second-language cue starting within 1 s.
// A low quality means the file is another episode / cut and should not be used.
function bestAlignment(de, ar) {
  const al = ALIGN_SECOND ? computeMap(de, ar) : { map: (t) => t, ratio: 1, offset: 0 };
  const ref = de.filter((c) => !isSoundCue(c.text));
  const base = ref.length >= 10 ? ref : de;
  const starts = ar.map((c) => al.map(c.start)).sort((x, y) => x - y);
  const step = Math.max(1, Math.ceil(base.length / 600));
  let n = 0, hit = 0;
  for (let i = 0; i < base.length && starts.length; i += step) {
    n++;
    if (Math.abs(nearest(starts, base[i].start) - base[i].start) <= 1000) hit++;
  }
  return { map: al.map, ratio: al.ratio, offset: al.offset, quality: n ? hit / n : 0 };
}

// ===== Look: bidi marks, joining, durations ===================================

function styled(text, color) {
  if (!color && !FONT_FACE) return text;
  const attrs = `${FONT_FACE ? ` face="${FONT_FACE}"` : ""}${color ? ` color="${color}"` : ""}`;
  return `<font${attrs}>${text}</font>`;
}

// Breaks one long line in two where it reads best: after a sentence end, else after a comma, else at the space nearest the middle.
function breakLine(text) {
  const t = text.trim();
  if (plain(t).length <= LINE_MAX) return [t];
  const mid = t.length / 2;
  let best = -1, bestScore = Infinity, inTag = false;
  for (let i = 1; i < t.length - 1; i++) {
    if (t[i] === "<") inTag = true;
    else if (t[i] === ">") inTag = false;
    else if (!inTag && t[i] === " ") {
      const pen = /[.?!\u2026]/.test(t[i - 1]) ? 0 : /[,;:]/.test(t[i - 1]) ? 8 : 20;
      const score = Math.abs(i - mid) + pen;
      if (score < bestScore) { bestScore = score; best = i; }
    }
  }
  return best < 0 ? [t] : [t.slice(0, best).trim(), t.slice(best + 1).trim()];
}

// Re-lays the lines of a cue: a sentence the file wrapped at some odd place ("Was wird / das?") is joined and broken again in
// a sensible place; dialogue with dashes keeps one line per speaker.
function layoutLines(lines) {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  const dialogue = clean.some((l) => /^(<[^>]+>)*[-\u2013\u2014]/.test(l));
  return (dialogue ? clean : [clean.join(" ")]).flatMap(breakLine).map(balanceTags).filter(Boolean);
}

// German block + empty line + second-language block
const joinLangs = (g, sec) => `${g}\n${SPACER}${sec}`;

// Right-to-left language line: an RLM at both ends keeps "." "?" "!" and the dialogue dash on the correct side.
function fixRtlLine(line) {
  let l = line.replace(BIDI, "").trim();
  if (!l) return "";
  // A question/exclamation mark typed at the logical START of the line belongs at the end.
  const m = l.match(/^(-\s*)?([?\u061F!]+)\s*(.+)$/);
  if (m) {
    const endsWithMark = /[?\u061F!]$/.test(m[3]);
    l = `${m[1] || ""}${m[3]}${endsWithMark ? "" : m[2]}`;
  }
  l = l.replace(/\?/g, "\u061F").replace(/(?<!\d),|,(?!\d)/g, "\u060C");
  return styled(`\u200F${l}\u200F`, SECOND_COLOR);
}

// The second-language lines of one cue (spoken words only).
function secondBlock(text) {
  const lines = layoutLines(cleanLines(text.replace(/<[^>]+>/g, ""), !rtl()));
  return lines.map((l) => (rtl() ? fixRtlLine(l) : styled(l.trim(), SECOND_COLOR))).filter(Boolean).join("\n");
}

// German lines of a dual cue. With a right-to-left second language an LRM at both ends keeps the final "." and the
// leading "-" on the correct side even if the player lays the whole cue out right-to-left. With English: plain text.
function germanBlock(text) {
  return layoutLines(text.split("\n"))
    .map((l) => styled(rtl() ? `\u200E${l.replace(BIDI, "")}\u200E` : l.replace(BIDI, ""), ""))
    .join("\n");
}

// Keeps the file's own timing. Cues shorter than the minimum are lengthened (never into the next cue), cues longer than
// the maximum are cut, then every cue is held a little PAST its end time and short gaps are closed, so a line does not
// vanish while the actor is still finishing the sentence.
function fixDurations(cues) {
  const cfg = currentCfg();
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const next = cues[i + 1];
    const chars = plain(c.text).replace(/\s+/g, " ").trim().length;
    const want = Math.max(cfg.min, cfg.read ? chars * cfg.read : 0);
    let end = c.end;
    if (end - c.start < want) {
      end = c.start + want;
      if (next) end = Math.min(end, Math.max(c.end, next.start - 60));
    }
    c.end = Math.min(end, c.start + cfg.max);
  }
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const next = cues[i + 1];
    if (!next) { c.end += cfg.pad; continue; }
    const room = next.start - 60;
    if (room <= c.end) {
      // touching or just overlapping the next cue (the "lead" can cause this): restore the 60 ms gap
      if (c.end - room <= 120 && room - c.start >= 400) c.end = room;
      continue;
    }
    c.end = next.start - c.end <= cfg.bridge ? room : Math.min(c.end + cfg.pad, room);
  }
  return cues;
}

function finalize(cues) {
  const cfg = currentCfg();
  cues.sort((a, b) => a.start - b.start);
  if (cfg.lead) {
    // appear a little early so reading starts with the speech; never earlier than the previous cue's end
    for (let i = 0; i < cues.length; i++) {
      const floor = i ? Math.min(cues[i - 1].end, cues[i].start) : 0;
      cues[i].start = Math.max(floor, cues[i].start - cfg.lead);
    }
  }
  fixDurations(cues);
  if (cfg.off || cfg.ratio !== 1) {
    for (const c of cues) {
      c.start = c.start * cfg.ratio + cfg.off;
      c.end = c.end * cfg.ratio + cfg.off;
    }
  }
  return toSrt(cues);
}

function germanOnly(de) {
  return finalize(de.map((c) => ({ ...c })));
}

// ===== Merging ================================================================

// Pairs each cue of `others` with the base cue it overlaps most, or the closest one within 1.5 s.
function attachNearest(base, others) {
  const TOL = 1500;
  const attached = base.map(() => []);
  const standalone = [];
  for (const a of others) {
    let bestI = -1, bestO = -Infinity;
    for (let i = 0; i < base.length; i++) {
      const d = base[i];
      if (d.start > a.end + TOL) break;
      if (d.end < a.start - TOL) continue;
      const o = Math.min(d.end, a.end) - Math.max(d.start, a.start); // negative = gap between them
      if (o > bestO) { bestO = o; bestI = i; }
    }
    if (bestI >= 0) attached[bestI].push(a); else standalone.push(a);
  }
  return { attached, standalone };
}

const shift = (cues, al) => cues.map((c) => ({ start: Math.round(al.map(c.start)), end: Math.round(al.map(c.end)), text: c.text }));

// German timing is the master (what the repo does): the second language goes under each German cue.
function mergeDual(de, sec, al) {
  const { attached, standalone } = attachNearest(de, shift(sec, al));
  const out = de.map((d, i) => ({
    start: d.start,
    end: d.end,
    text: attached[i].length ? joinLangs(germanBlock(d.text), attached[i].map((a) => a.text).join("\n")) : d.text
  }));
  for (const a of standalone) out.push(a); // far from any German cue: kept, so no line is lost
  return finalize(out);
}

// Second-language timing is the master: the German cues are mapped onto it (this also removes a 25 vs 23.976 fps drift).
function mergeAnchored(sec, de, al) {
  const { attached, standalone } = attachNearest(sec, shift(de, al));
  const out = sec.map((s, i) => ({
    start: s.start,
    end: s.end,
    text: attached[i].length ? joinLangs(germanBlock(attached[i].map((d) => d.text).join("\n")), s.text) : s.text
  }));
  for (const d of standalone) out.push({ start: d.start, end: d.end, text: d.text });
  return finalize(out);
}

// cues of a real second-language file, cleaned to spoken words (sound-only cues disappear)
const cleanSecond = (raw) => raw.map((c) => ({ ...c, text: secondBlock(c.text) })).filter((c) => c.text);

// ===== Translation of the German file itself (what the repo does) ============
// DeepL if DEEPL_KEY is set (official, best quality), otherwise Google's free web endpoint.

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

async function deeplChunk(chunk) {
  const key = process.env.DEEPL_KEY;
  const host = key.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
  const target = curLang() === "en" ? "EN-US" : curLang().toUpperCase();
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await fetch(`${host}/v2/translate`, {
      method: "POST",
      headers: { Authorization: `DeepL-Auth-Key ${key}`, "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ text: chunk, source_lang: "DE", target_lang: target }),
      signal: AbortSignal.timeout(20000)
    });
    // 429 = too many requests at once, 503 = busy: wait a moment and ask again instead of giving DeepL up
    if ((r.status === 429 || r.status === 503) && attempt < 2) { await sleep(600 * (attempt + 1)); continue; }
    break;
  }
  if (!r.ok) throw new Error(`deepl failed: ${r.status}`);
  const j = await r.json();
  return (j.translations || []).map((t) => t.text);
}

async function googleRaw(lines) {
  const r = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=de&tl=${curLang()}&dt=t`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Mozilla/5.0" },
    body: "q=" + encodeURIComponent(lines.join("\n")),
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error(`google translate failed: ${r.status}`);
  const j = await r.json();
  return (j[0] || []).map((seg) => seg[0] || "").join("").replace(/\n$/, "").split("\n");
}

async function googleChunk(chunk) {
  const lines = await googleRaw(chunk);
  if (lines.length === chunk.length) return lines;
  // line count got mangled: translate this chunk one line at a time
  return pool(chunk, 4, async (t) => (await googleRaw([t]))[0] || "");
}

// ---- backup translators that need no key. Order: DeepL (DEEPL_KEY) > Azure Translator (AZURE_TRANSLATOR_KEY) > Google > MyMemory.
// A translator that fails is skipped for a few minutes, so a blocked one does not slow every request down.
// Microsoft Azure Translator (official, free tier F0 = 2,000,000 characters/month): AZURE_TRANSLATOR_KEY + AZURE_TRANSLATOR_REGION
async function azureChunk(chunk) {
  const to = curLang() === "zh" ? "zh-Hans" : curLang();
  const r = await fetch(`https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&from=de&to=${encodeURIComponent(to)}`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": process.env.AZURE_TRANSLATOR_KEY,
      "Ocp-Apim-Subscription-Region": process.env.AZURE_TRANSLATOR_REGION || "global",
      "Content-Type": "application/json", "User-Agent": UA
    },
    body: JSON.stringify(chunk.map((Text) => ({ Text }))),
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error(`azure translate failed: ${r.status}`);
  const j = await r.json();
  return j.map((x) => (x.translations && x.translations[0] && x.translations[0].text) || "");
}
async function myMemoryChunk(chunk) {
  return pool(chunk, 4, async (t) => {
    // MYMEMORY_EMAIL (any e-mail) raises the free limit from about 5,000 to 50,000 characters per day
    const mail = process.env.MYMEMORY_EMAIL ? `&de=${encodeURIComponent(process.env.MYMEMORY_EMAIL)}` : "";
    const r = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(t.slice(0, 450))}&langpair=de|${curLang()}${mail}`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) throw new Error(`mymemory failed: ${r.status}`);
    const j = await r.json();
    const txt = j && j.responseData && j.responseData.translatedText;
    if (!txt || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(txt)) throw new Error("mymemory: " + String(txt || j.responseDetails || "no answer").slice(0, 80));
    return txt.trim();
  });
}
const TR_PROVIDERS = [
  { name: "deepl", on: () => !!process.env.DEEPL_KEY, run: deeplChunk },
  { name: "azure", on: () => !!process.env.AZURE_TRANSLATOR_KEY, run: azureChunk },
  { name: "google", run: googleChunk },     // free web endpoint: usually refuses Vercel's IPs (429), kept as a cheap try
  { name: "mymemory", noBulk: true, run: myMemoryChunk }   // one request per line: fine for a few sentences, not for word lists
];
const trBad = {};       // provider -> skip until (ms)
const trLast = {};      // provider -> last error text (shown by /trtest)
let trUsed = null;      // provider that translated last
// soft = a side job (word lookups for the colours): gentle providers only, and a failure there never makes a
// translator "bad" for the real subtitle translation.
async function translateChunk(lines, soft) {
  for (const p of TR_PROVIDERS) {
    if (p.on && !p.on()) continue;
    if (soft && p.noBulk) continue;
    if ((trBad[p.name] || 0) > Date.now()) continue;
    try {
      const r = await p.run(lines);
      if (r.length !== lines.length || r.filter(Boolean).length < lines.length * 0.6) throw new Error("answer did not match the request");
      trUsed = p.name;
      return r;
    } catch (e) {
      trLast[p.name] = String((e && e.message) || e).slice(0, 160);
      if (soft) continue;
      trBad[p.name] = Date.now() + (Number(process.env.TR_SKIP_SECONDS) || 180) * 1000;   // skipped for 3 minutes by default
      console.error(`translator ${p.name} failed:`, trLast[p.name]);
    }
  }
  return [];
}

// texts[i] -> translated text (or "" when it could not be translated)
async function translateTexts(texts, opt = {}) {
  const idx = texts.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
  const chunks = [];
  let cur = [], size = 0;
  const maxItems = process.env.DEEPL_KEY ? 50 : 40;
  for (const i of idx) {
    if (cur.length && (cur.length >= maxItems || size + texts[i].length > 3500)) {
      chunks.push(cur); cur = []; size = 0;
    }
    cur.push(i); size += texts[i].length;
  }
  if (cur.length) chunks.push(cur);

  const res = await pool(chunks, opt.concurrency || 6, async (ids) => translateChunk(ids.map((i) => texts[i]), opt.soft));
  const out = texts.map(() => "");
  chunks.forEach((ids, c) => ids.forEach((i, k) => { out[i] = (res[c] && res[c][k]) || ""; }));
  return out;
}

const isDashLine = (l) => /^\s*(<[^>]+>)*[-\u2013\u2014]/.test(l);

// What goes to the translator: dash dialogue line by line (separate speakers); a sentence that the file cut into
// several cues is translated as ONE sentence (much better than translating the halves), then shared back over those cues.
function translationPlan(de) {
  const units = [];
  for (let i = 0; i < de.length; ) {
    const lines = de[i].text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.some(isDashLine)) {
      lines.forEach((l, k) => units.push({ text: l, cues: [i], line: k }));
      i++;
      continue;
    }
    const group = [i];
    let total = plain(de[i].text).length;
    while (group.length < 3) {
      const j = group[group.length - 1], last = de[j], nxt = de[j + 1];
      if (!nxt || SENTENCE_END.test(plain(last.text).trim())) break;
      if (nxt.start - last.end > 1000 || nxt.text.split("\n").some(isDashLine)) break;
      total += plain(nxt.text).length + 1;
      if (total > 150) break;
      group.push(j + 1);
    }
    units.push({ text: group.map((j) => de[j].text.replace(/\n/g, " ")).join(" "), cues: group, line: null });
    i += group.length;
  }
  return units;
}

// Splits a translated sentence over several cues in proportion to the German parts, preferably after punctuation.
function shareOut(text, weights) {
  const words = text.split(/\s+/).filter(Boolean);
  const n = weights.length;
  if (words.length < n) return [text, ...Array(n - 1).fill("")];
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const cuts = [];
  let acc = 0, prevCut = 0;
  for (let i = 0; i < n - 1; i++) {
    acc += weights[i];
    let idx = Math.round((words.length * acc) / total);
    for (const d of [0, 1, -1, 2, -2]) {
      const j = idx + d;
      if (j > prevCut && j < words.length && /[.,;:?!\u2026]$/.test(words[j - 1])) { idx = j; break; }
    }
    idx = Math.max(prevCut + 1, Math.min(idx, words.length - (n - 1 - i)));
    cuts.push(idx);
    prevCut = idx;
  }
  const parts = [];
  let from = 0;
  for (const c of [...cuts, words.length]) { parts.push(words.slice(from, c).join(" ")); from = c; }
  return parts;
}

const trCache = new Map();   // German ref -> translated text per German cue (index-aligned with the cues)

// Translated text for every German cue, or null when translating failed.
async function getTranslations(deRef, de) {
  const cacheId = `${deRef}|${currentCfg().split}|${currentCfg().sdh}|${curLang()}`;
  if (trCache.has(cacheId)) return trCache.get(cacheId);
  const units = translationPlan(de);
  let tr;
  try { tr = await translateTexts(units.map((u) => plain(u.text).replace(/\s+/g, " ").trim())); } catch (e) { console.error(e); return null; }
  if (tr.filter(Boolean).length < units.length * 0.6) return null;
  const per = de.map(() => []);
  units.forEach((u, n) => {
    if (!tr[n]) return;
    if (u.line !== null) per[u.cues[0]][u.line] = tr[n];
    else if (u.cues.length === 1) per[u.cues[0]][0] = tr[n];
    else shareOut(tr[n], u.cues.map((j) => plain(de[j].text).length)).forEach((part, k) => { if (part) per[u.cues[k]][0] = part; });
  });
  const second = per.map((p) => p.filter(Boolean).join("\n"));
  trCache.set(cacheId, second);
  if (trCache.size > 10) trCache.delete(trCache.keys().next().value);
  return second;
}

// ===== Word colours: a German word and its translation in the same colour ==================================
// How it works: every distinct German content word is translated ON ITS OWN (same translators as the sentences, results kept in
// memory), then each cue looks for that word in the translated sentence. A word found there gets a colour on both sides.
// Function words ("der", "ist", "the", ...) are skipped, at most one colour per word and 6 colours per cue.
const HL_PALETTE = (process.env.HL_COLORS || "#FFD54F,#4FC3F7,#81C784,#F48FB1,#CE93D8,#FF8A65").split(",").map((x) => x.trim()).filter(Boolean);
const HL_ENTRIES = process.env.HL_ENTRIES !== "0";   // one "-match" entry per language in the list (HL_ENTRIES=0 hides them)
const HL_BUDGET_MS = Number(process.env.HL_BUDGET_MS) || 6000;   // longest wait for the word lookups of ONE request
const HL_MAX_WORDS = Number(process.env.HL_MAX_WORDS) || 2500;   // most new words looked up per request (the rest on later requests)
const WORD_RE = /[\p{L}\p{M}]+(?:['\u2019-][\p{L}\p{M}]+)*/gu;
const wordSet = (s) => new Set(s.split(" "));
const DE_STOP = wordSet("der die das den dem des ein eine einen einem einer eines und oder aber doch denn weil dass ob wenn als wie was wer wo wann warum ich du er sie es wir ihr mich dich ihn uns euch mir dir ihm ihnen ist sind war waren bin bist seid sein hat habe haben hatte hatten wird werden wurde wurden kann k\u00F6nnen muss m\u00FCssen soll sollen will wollen nicht kein keine auch noch schon nur mal ja nein hier da dort dann nun mit von zu bei aus nach vor f\u00FCr auf an in im am um \u00FCber unter durch gegen ohne bis zum zur vom beim ins sehr so mehr mein dein sein ihre unser euer");
const EN_STOP = wordSet("the a an and or but if so than that this these those is are was were be been being am i you he she it we they me him her us them my your his its our their to of in on at for with from by as not no do does did have has had will would can could should just very there here what who how why when where which");
const AR_STOP = wordSet("\u0641\u064A \u0645\u0646 \u0639\u0644\u0649 \u0627\u0644\u0649 \u0639\u0646 \u0645\u0639 \u0647\u0630\u0627 \u0647\u0630\u0647 \u0630\u0644\u0643 \u0647\u0648 \u0647\u064A \u0627\u0646\u0627 \u0627\u0646\u062A \u0646\u062D\u0646 \u0647\u0645 \u0643\u0627\u0646 \u0645\u0627 \u0644\u0627 \u0644\u0645 \u0644\u0646 \u0627\u0646 \u062B\u0645 \u0642\u062F \u0643\u0644 \u0644\u0643\u0646");
const normAr = (w) => w.replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[\u0623\u0625\u0622]/g, "\u0627").replace(/\u0649/g, "\u064A");
function stemOf(lang, w) {
  let x = w.toLowerCase();
  if (lang === "ar") {
    x = normAr(x);
    for (const p of ["\u0648\u0627\u0644", "\u0641\u0627\u0644", "\u0628\u0627\u0644", "\u0643\u0627\u0644", "\u0644\u0644", "\u0627\u0644", "\u0648", "\u0641", "\u0628", "\u0644", "\u0643"]) {
      if (x.startsWith(p) && x.length - p.length >= 3) { x = x.slice(p.length); break; }
    }
    for (const sfx of ["\u0647\u0627", "\u0647\u0645", "\u0646\u0627", "\u0627\u062A", "\u0648\u0646", "\u064A\u0646", "\u0647"]) {
      if (x.endsWith(sfx) && x.length - sfx.length >= 3) { x = x.slice(0, -sfx.length); break; }
    }
    return x;
  }
  if (x.length > 4) x = lang === "en" ? x.replace(/(ing|ed|es|s|ly)$/, "") : x.replace(/(es|s|x)$/, "");
  return x;
}
// every plausible base form of a word (the word itself too): "going" -> going, go; "goes" -> goes, go; "houses" -> houses, house
function formsOf(lang, w) {
  const out = new Set([stemOf(lang, w)]);
  const x = lang === "ar" ? normAr(w.toLowerCase()) : w.toLowerCase();
  out.add(x);
  if (lang !== "ar") {
    for (const sfx of ["ing", "es", "ed", "s", "d", "ly", "er", "en", "n", "e"]) {
      if (x.endsWith(sfx) && x.length - sfx.length >= 2) out.add(x.slice(0, -sfx.length));
    }
  }
  return out;
}
const isStopWord = (lang, w) => {
  const x = lang === "ar" ? stemOf("ar", w) : w.toLowerCase();
  return lang === "en" ? EN_STOP.has(x) : lang === "ar" ? AR_STOP.has(x) || AR_STOP.has(normAr(w)) : false;
};
const deWords = (text) => [...plain(text).matchAll(WORD_RE)].map((m) => m[0]).filter((w) => w.length >= 3 && !DE_STOP.has(w.toLowerCase()));

const wordCache = new Map();   // `${lang}|${german word, lower case}` -> Set of stems of its translation
const stemSet = (lang, str) => {
  const out = new Set();
  for (const m of String(str).matchAll(WORD_RE)) if (!isStopWord(lang, m[0])) for (const f of formsOf(lang, m[0])) out.add(f);
  return out;
};
const stemMatch = (forms, targets) => [...forms].some((f) => targets.has(f)) ||
  [...forms].some((f) => f.length >= 4 && [...targets].some((t) => t.length >= 4 && (t.startsWith(f) || f.startsWith(t))));
// the same word always gets the same colour (unless that colour is already taken inside this subtitle)
const hashStr = (str) => { let h = 5381; for (const ch of str) h = ((h << 5) + h + ch.codePointAt(0)) >>> 0; return h; };

// colour pairs of one cue: [{ de, sec, color }]
function cueMarks(deText, secText, lang) {
  const sec = [...plain(secText).matchAll(WORD_RE)].map((m) => m[0]).map((w) => ({ w, forms: formsOf(lang, w), stop: isStopWord(lang, w) }));
  const used = new Set(), seen = new Set(), marks = [], taken = new Set();
  for (const w of deWords(deText)) {
    if (marks.length >= HL_PALETTE.length) break;
    const low = w.toLowerCase();
    if (seen.has(low)) continue;
    const targets = wordCache.get(`${lang}|${low}`);
    if (!targets || !targets.size) continue;
    const j = sec.findIndex((t, k) => !used.has(k) && !t.stop && stemMatch(t.forms, targets));
    if (j < 0) continue;
    used.add(j); seen.add(low);
    let ci = hashStr(low) % HL_PALETTE.length;
    while (taken.has(ci)) ci = (ci + 1) % HL_PALETTE.length;
    taken.add(ci);
    marks.push({ de: w, sec: sec[j].w, color: HL_PALETTE[ci], n: marks.length + 1 });
  }
  return marks;
}

// Looks up the translation of every distinct German word that is not known yet, then builds the marks of every cue.
// `complete` is false when some words are still missing (time ran out / too many); such a result is only cached shortly.
async function computeMarks(de, second) {
  const lang = curLang();
  const all = new Map();
  de.forEach((d, i) => { if (second[i]) for (const w of deWords(d.text)) all.set(w.toLowerCase(), w); });
  const missing = [...all.keys()].filter((k) => !wordCache.has(`${lang}|${k}`));
  const batch = missing.slice(0, HL_MAX_WORDS);
  if (batch.length) {
    const lookup = translateTexts(batch, { concurrency: 2, soft: true }).then((tr) => {
      const got = tr.filter(Boolean).length;
      console.log(`word colours (${lang}): ${got}/${batch.length} words translated`);
      batch.forEach((w, k) => { if (tr[k]) wordCache.set(`${lang}|${w}`, stemSet(lang, tr[k])); });
      while (wordCache.size > 30000) wordCache.delete(wordCache.keys().next().value);
    }).catch((e) => console.error("word lookup failed:", e));
    await Promise.race([lookup, sleep(HL_BUDGET_MS)]);
  }
  const complete = [...all.keys()].every((k) => wordCache.has(`${lang}|${k}`));
  return { marks: de.map((d, i) => (second[i] ? cueMarks(d.text, second[i], lang) : [])), complete };
}

// Puts the colour tags into a finished text block. Text and tags are separated first, so a tag is never touched
// (a translated word like "color" cannot end up inside a <font color=...> tag). Each word is coloured once.
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SUP = ["\u00B9", "\u00B2", "\u00B3", "\u2074", "\u2075", "\u2076"];   // small numbers ¹ ² ³ ⁴ ⁵ ⁶ (work in every player)
function paint(text, marks, key, style) {
  const list = marks.filter((m) => m[key]);
  if (!list.length) return text;
  const byWord = new Map(list.map((m) => [m[key].toLowerCase(), m]));
  const colorOf = byWord;
  const alt = list.map((m) => escapeRe(m[key])).sort((a, b) => b.length - a.length).join("|");
  const re = new RegExp(`(?<![\\p{L}\\p{M}])(?:${alt})(?![\\p{L}\\p{M}])`, "giu");
  const done = new Set();
  return text.split(/(<[^>]*>)/).map((part) => (part.startsWith("<") ? part : part.replace(re, (w) => {
    const k = w.toLowerCase();
    if (done.has(k) || !colorOf.has(k)) return w;
    done.add(k);
    const m = byWord.get(k);
    const shown = style & 2 ? w + SUP[m.n - 1] : w;
    return style & 1 ? `<font color="${m.color}">${shown}</font>` : shown;
  }))).join("");
}

// German cue + its own translation, under the timing of `cues` (the German file's own, or re-timed).
function buildTranslated(cues, second, marks) {
  return finalize(cues.map((d, i) => {
    let block = second[i] ? secondBlock(second[i]) : "";
    let g = germanBlock(d.text);
    const mk = marks && marks[i];
    if (block && mk && mk.length) { const st = currentCfg().hl; g = paint(g, mk, "de", st); block = paint(block, mk, "sec", st); }
    return { start: d.start, end: d.end, text: block ? joinLangs(g, block) : d.text };
  }));
}

// Alignment that moves the German cues onto the timeline of a well-rated REAL second-language file (null if none fits).
// Such a file was timed from the actual speech, so this also removes constant offsets and 25 <-> 23.976 fps drift.
async function anchorMap(de, refs) {
  let best = null;
  for (const ref of refs) {
    let sec;
    try {
      sec = cleanSecond(parseSrt(await download(ref)));
    } catch (e) {
      console.error(`anchor file ${ref.slice(0, 12)} failed:`, e.message || e);
      continue;
    }
    if (sec.length < 5) continue;
    const al = bestAlignment(sec, de);   // reference = the real file, moving = the German cues
    if (!best || al.quality > best.quality) best = al;
    if (al.quality >= GOOD_FIT) break;
  }
  if (best && best.quality >= MIN_FIT) {
    console.log(`anchored: fit ${best.quality.toFixed(2)}, ratio ${best.ratio.toFixed(4)}, offset ${Math.round(best.offset)} ms`);
    return best;
  }
  console.error(`could not anchor (best fit ${best ? best.quality.toFixed(2) : "n/a"}), keeping German timing`);
  return null;
}

// German + a REAL second-language file. Tries the refs in order; keeps the first that fits the German timing
// well, otherwise the best-fitting one. Returns null when none is usable.
async function buildWithFiles(de, refs, anchorSecond) {
  let chosen = null;
  for (const ref of refs) {
    let sec;
    try {
      sec = cleanSecond(parseSrt(await download(ref)));
    } catch (e) {
      console.error(`second file ${ref.slice(0, 12)} failed:`, e.message || e);
      continue;
    }
    if (sec.length < 5) continue;
    const al = anchorSecond ? bestAlignment(sec, de) : bestAlignment(de, sec);
    if (!chosen || al.quality > chosen.al.quality) chosen = { sec, al };
    if (al.quality >= GOOD_FIT) break;
  }
  if (chosen && chosen.al.quality >= MIN_FIT) {
    const { al } = chosen;
    console.log(`fit ${al.quality.toFixed(2)}, ratio ${al.ratio.toFixed(4)}, offset ${Math.round(al.offset)} ms, master ${anchorSecond ? "second file" : "german"}`);
    return anchorSecond ? mergeAnchored(chosen.sec, de, al) : mergeDual(de, chosen.sec, al);
  }
  console.error(`no usable second-language file (best fit ${chosen ? chosen.al.quality.toFixed(2) : "n/a"})`);
  return null;
}

// ===== HTTP handler ==========================================================

function sendJson(res, status, body, cache) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (cache) res.setHeader("Cache-Control", cache);
  res.end(JSON.stringify(body));
}

// ===== "My transcript": files made by the laptop transcription tool, read from your GitHub repo =====
const recentReqs = [];   // last subtitle requests (what does the player really send?), see /recent
const MY_REPO = process.env.MY_SUBS_REPO || "";
const MY_BRANCH = process.env.MY_SUBS_BRANCH || "main";
const MY_DIR = process.env.MY_SUBS_DIR || "my-subtitles";
const mySubKey = (id) => String(id).replace(/[^A-Za-z0-9:_-]/g, "").replace(/:/g, "_");
const mySubCache = new Map();   // key -> { at, text | null }
async function mySubText(key) {
  if (!MY_REPO || !/^tt\d+(_\d+_\d+)?$/.test(key)) return null;
  const hit = mySubCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.text;
  let text = null;
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${MY_REPO}/${MY_BRANCH}/${MY_DIR}/${key}.srt`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(6000)
    });
    if (r.ok) text = await r.text();
  } catch (e) { console.error("my transcript fetch failed:", e.message || e); }
  mySubCache.set(key, { at: Date.now(), text });
  return text;
}

function sendSrt(res, text, short) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
  // Cache hard: each real download counts against the daily quota. A result made while every translator failed
  // (`short`) is only kept for a minute, so it is not stuck for a week once translating works again.
  res.setHeader("Cache-Control", short ? "public, s-maxage=60, max-age=60" : "public, s-maxage=604800, max-age=86400");
  res.end(text);
}

const outCache = new Map();
const safe = (p) => p.catch((e) => { console.error(e); return []; });

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  // On Vercel the rewrite passes the path as ?__p=... (maybe with %2F); locally it is the URL path.
  const rawUrl = req.url || "/";
  const qIndex = rawUrl.indexOf("?");
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? "" : rawUrl.slice(qIndex + 1);
  let pathString = rawPath;
  if (rawQuery.startsWith("__p=")) pathString = "/" + rawQuery.slice(4).replace(/%2F/gi, "/");
  const parts = pathString
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    });
  if (parts[0] === "api") parts.shift();

  const secret = process.env.ADDON_SECRET;
  if (secret) {
    if (parts[0] !== secret) {
      res.statusCode = 404;
      return res.end("Not found");
    }
    parts.shift();
  }

  // optional settings segment, e.g. /s_pad900_lead0_off-300/ (see the header)
  let installOver = {};
  let cfgSeg = "";
  if (parts[0] && CFG_SEG.test(parts[0])) {
    cfgSeg = parts.shift();
    installOver = parseCfgSeg(cfgSeg);
  }
  const cfg = { ...DEFAULT_CFG, ...installOver };

  const proto = req.headers["x-forwarded-proto"] || "http";
  const root = `${proto}://${req.headers.host}${secret ? "/" + encodeURIComponent(secret) : ""}`;
  const base = `${root}${cfgSeg ? "/" + cfgSeg : ""}`;

  return cfgStore.run(cfg, async () => {
  try {
    if (parts[0] === "manifest.json") {
      return sendJson(res, 200, MANIFEST, "public, max-age=3600");
    }

    // /debug/<type>/<imdb[:season:episode]>  -> what each source returned (keys are never shown)
    if (parts[0] === "debug" && parts.length >= 3) {
      const type = parts[1];
      const id = parts[2];
      const run = async (name, fn) => {
        try {
          const l = await fn();
          const via = {};
          for (const c of l) via[c.source] = (via[c.source] || 0) + 1;
          return { name, count: l.length, via, sample: l.slice(0, 2).map((c) => c.release) };
        } catch (e) { return { name, error: String(e.message || e) }; }
      };
      const out = await Promise.all([
        run("os-de-sdh", () => searchLang(type, id, {}, "de", "only", { ai_translated: "exclude", machine_translated: "exclude" })),
        run(`os-${SECOND_LANG}`, () => searchLang(type, id, {}, SECOND_LANG, SECOND_SDH_ONLY ? "only" : "include")),
        run("wyzie-de-sdh", () => searchWyzie(type, id, "de", true)),
        run(`wyzie-${SECOND_LANG}`, () => searchWyzie(type, id, SECOND_LANG, SECOND_SDH_ONLY)),
        run("subdl-de-sdh", () => searchSubdl(type, id, "de", true)),
        run(`subdl-${SECOND_LANG}`, () => searchSubdl(type, id, SECOND_LANG, SECOND_SDH_ONLY))
      ]);
      return sendJson(res, 200, {
        secondLang: SECOND_LANG, mode: SECOND_MODE, deeplKeySet: !!process.env.DEEPL_KEY, osKeySet: !!process.env.OS_API_KEY, wyzieKeySet: !!process.env.WYZIE_KEY, subdlKeySet: !!process.env.SUBDL_KEY, results: out
      });
    }

    if (parts[0] === "subtitles" && parts.length >= 3) {
      const type = parts[1];
      const id = parts[2].replace(/\.json$/, "");
      const extraRaw = (parts[3] || "").replace(/\.json$/, "");
      const extra = Object.fromEntries(new URLSearchParams(extraRaw));
      const subtitles = [];
      console.log("extra:", JSON.stringify(extra));
      recentReqs.unshift({ at: new Date().toISOString(), type, id, filename: extra.filename || null });
      recentReqs.length = Math.min(recentReqs.length, 15);   // does the player send videoHash / filename / videoSize?

      // your own transcript first (made with the laptop tool), if one exists for this movie / episode
      const myKey = mySubKey(id);
      if (MY_REPO && id.startsWith("tt") && (await mySubText(myKey))) {
        subtitles.push({ id: "My-transcript", url: `${root}/my/${myKey}.v${CACHE_V}.srt`, lang: "ger" });
      }

      if (id.startsWith("tt") && process.env.OS_API_KEY) {
        const fileTokens = tokens(extra.filename || "");
        // normal German files (not necessarily SDH), searched at the same time
        const plainP = cfg.plain > 0
          ? Promise.all([
              safe(searchLang(type, id, extra, "de", "include", { ai_translated: "exclude", machine_translated: "exclude" })),
              safe(searchWyzie(type, id, "de", false)),
              safe(searchSubdl(type, id, "de", false))
            ])
          : Promise.resolve([[], [], []]);
        // Real second-language files for EVERY language of the plan. Even in translate mode: they are the fallback that is
        // used when every translator is out of quota.
        const seP = Promise.all(PLAN.map(({ lang }) => Promise.all([
          safe(searchLang(type, id, extra, lang, SECOND_SDH_ONLY ? "only" : "include")),
          safe(searchWyzie(type, id, lang, SECOND_SDH_ONLY)),
          safe(searchSubdl(type, id, lang, SECOND_SDH_ONLY))
        ])));
        const [deOs, deWy, deSd] = await Promise.all([
          safe(searchLang(type, id, extra, "de", "only", { ai_translated: "exclude", machine_translated: "exclude" })),
          safe(searchWyzie(type, id, "de", true)),
          safe(searchSubdl(type, id, "de", true))
        ]);
        const de = rank([...deOs, ...deWy, ...deSd], fileTokens, scoreDe);
        const [pOs, pWy, pSd] = await plainP;
        const sdhRefs = new Set(de.map((c) => c.ref));
        const plainDe = rank([...pOs, ...pWy, ...pSd].filter((c) => !sdhRefs.has(c.ref)), fileTokens, scoreDe)
          .slice(0, cfg.plain).map((c) => ({ ...c, plain: true }));
        const seByLang = (await seP).map(([o, w, sd]) => rank([...o, ...w, ...sd], fileTokens, scoreSecond));

        // up to two other German SDH files travel along in the link (~g<ref>): if the chosen file turns out not to
        // contain real SDH information, the next one is used
        const alts = (i) => de.filter((_, k) => k !== i).slice(0, 2).map((c) => "~g" + c.ref).join("");
        const fb = (se) => se.slice(0, FALLBACK_FILES + 1).map((c) => "~" + c.ref).join("");

        // The options of ONE second language (`se` = its real files, `count` = how many entries).
        const buildOpts = (se, count) => {
          // translated option: needs only the German file; real files are the fallback if translating fails
          const trOpt = (i) => ({ de: de[i], kind: "translated", key: `tr-${shortId(de[i].ref)}`, path: `tr/${de[i].ref}${alts(i)}${fb(se)}` });
          // translated + re-timed to the best-rated real file (needs a real file to anchor to)
          const anchOpt = (i) => ({ de: de[i], kind: "retimed", key: `tra-${shortId(de[i].ref)}-${shortId(se[0].ref)}`, path: `tra/${de[i].ref}${alts(i)}${fb(se)}` });
          // real-file option: the j-th best file first, the others as fallbacks
          const fileOpt = (i, j) => {
            const others = se.map((_, k) => k).filter((k) => k !== j).slice(0, FALLBACK_FILES);
            return {
              de: de[i], kind: "real-file",
              key: `f-${shortId(de[i].ref)}-${shortId(se[j].ref)}`,
              path: `dual/${de[i].ref}${alts(i)}~${[se[j].ref, ...others.map((k) => se[k].ref)].join("~")}`
            };
          };
          const opts = [];
          if (SECOND_MODE === "translate") {
            for (let i = 0; i < count; i++) if (de[i]) opts.push(trOpt(i));
          } else if (SECOND_MODE === "files") {
            [[0, 0], [1, 0], [0, 1], [1, 1], [2, 0], [0, 2]]
              .filter(([i, j]) => de[i] && se[j]).slice(0, count)
              .forEach(([i, j]) => opts.push(fileOpt(i, j)));
          } else if (de[0] && se[0]) {
            // both: 1 = translation re-timed to the best-rated real file, 2 = that real file under the German,
            //       3 = translation with the German file's own timing. No real file at all: translated options.
            opts.push(anchOpt(0), fileOpt(0, 0), trOpt(0));
          } else {
            for (let i = 0; i < count; i++) if (de[i]) opts.push(trOpt(i));
          }
          return opts.slice(0, count);
        };

        // The id is what Nuvio shows under "Allemand": make it say which language and file this is.
        const SRC = { os: "OpenSubtitles", wyzie: "Wyzie", subdl: "SubDL" };
        const LANG_NAME = { en: "ENGLISH", ar: "ARABIC", fr: "FRENCH", es: "SPANISH", tr: "TURKISH", it: "ITALIAN", pt: "PORTUGUESE", ru: "RUSSIAN" };
        const labelOf = (o, n, lang, extraTag) =>
          `${LANG_NAME[lang] || lang.toUpperCase()}-${n + 1}-${SRC[o.de.source] || o.de.source}${o.de.hashMatch ? "-exact-match" : ""}-${o.kind}${o.de.plain ? "-noSDH" : ""}${extraTag || ""}-${shortId(o.key).slice(0, 4)}`;
        // entries of the primary language use the install link as it is; the others carry their language in the link
        const urlRoot = (li) => (li === 0 ? base : `${root}/${cfgSegFrom({ ...installOver, lang: li })}`);

        let primaryOpts = [];
        PLAN.forEach(({ lang, count }, li) => {
          const opts = buildOpts(seByLang[li], count);
          if (li === 0) primaryOpts = opts;
          opts.forEach((o) => {
            subtitles.push({ id: labelOf(o, subtitles.length, lang), url: `${urlRoot(li)}/${o.path}.v${CACHE_V}.srt`, lang: "ger" });
          });
          // one more entry per language: the best option again with matching words marked (same colour AND same small number),
          // so the colours can be tried without changing the install link
          if (HL_ENTRIES && opts[0] && SECOND_MODE !== "files") {
            const o = opts[0];
            const over = { ...installOver, hl: 3, ...(li ? { lang: li } : {}) };
            subtitles.push({
              id: labelOf(o, subtitles.length, lang, "-match"),
              url: `${root}/${cfgSegFrom(over)}/${o.path}.v${CACHE_V}.srt`,
              lang: "ger"
            });
          }
        });
        // the normal German files: translated like the others (primary language), labelled noSDH
        plainDe.forEach((c) => {
          const o = { de: c, kind: "translated", key: `tr-${shortId(c.ref)}`, path: `tr/${c.ref}${fb(seByLang[0])}` };
          subtitles.push({ id: labelOf(o, subtitles.length, LANGS[0]), url: `${base}/${o.path}.v${CACHE_V}.srt`, lang: "ger" });
        });
        // Two extra entries: the best file again, with its times stretched. For a delay that GROWS over the film (a fixed
        // delay cannot fix that): "early-drift" = text gets earlier and earlier, "late-drift" = later and later.
        if (DRIFT_VARIANTS && primaryOpts[0]) {
          [["early-drift", 1.04271], ["late-drift", 0.95904]].forEach(([tag, ratio]) => {
            const seg = cfgSegFrom({ ...installOver, ratio });
            subtitles.push({
              id: labelOf(primaryOpts[0], subtitles.length, LANGS[0], `-${tag}`),
              url: `${root}/${seg}/${primaryOpts[0].path}.v${CACHE_V}.srt`,
              lang: "ger"
            });
          });
        }
        // files mode and no second-language file anywhere: still offer the best German SDH
        if (!subtitles.length && de[0]) {   // (also reached only when no plain files were found either)
          subtitles.push({ id: `de-only-${shortId(de[0].ref)}`, url: `${base}/dual/${de[0].ref}${alts(0)}.v${CACHE_V}.srt`, lang: "ger" });
        }
      }
      return sendJson(res, 200, { subtitles }, MY_REPO ? "public, s-maxage=60" : "public, s-maxage=3600");
    }

    // /trtest  or  /trtest/ar : does translating work from this server (for that language)? Tries every translator on two sentences.
    if (parts[0] === "trtest") {
      const li = Math.max(0, LANGS.indexOf(String(parts[1] || "").toLowerCase()));
      const sample = ["Das stimmt nicht.", "Wo bist du gewesen?"];
      const out = {};
      await cfgStore.run({ ...cfg, lang: li }, async () => {
        for (const p of TR_PROVIDERS) {
          if (p.on && !p.on()) { out[p.name] = "not used (no key)"; continue; }
          const t0 = Date.now();
          try { out[p.name] = { ok: true, ms: Date.now() - t0, result: await p.run(sample) }; out[p.name].ms = Date.now() - t0; }
          catch (e) { out[p.name] = { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 200) }; }
        }
      });
      return sendJson(res, 200, { language: LANGS[li], languages: LANGS, lastUsed: trUsed, skippedNow: Object.keys(trBad).filter((k) => trBad[k] > Date.now()), lastErrors: trLast, test: out }, "no-store");
    }

    // /hltest  or  /hltest/ar : does the word-colour feature work on this server, with the real translators? Shows the
    // translation of a few words, the matched pairs and the finished subtitle text.
    if (parts[0] === "hltest") {
      const li = Math.max(0, LANGS.indexOf(String(parts[1] || "").toLowerCase()));
      const sample = ["Das Haus kommt heute.", "Der Mann geht heute nach Hause.", "Wir haben keine Zeit mehr."];
      const body = await cfgStore.run({ ...cfg, lang: li, hl: 3 }, async () => {
        const cuesS = sample.map((text) => ({ text }));
        const second = await translateTexts(sample);
        const hm = await computeMarks(cuesS, second);
        const lang = curLang();
        const words = {};
        for (const t of sample) for (const w of deWords(t)) { const st = wordCache.get(`${lang}|${w.toLowerCase()}`); words[w] = st ? [...st] : "(no translation)"; }
        return {
          language: lang, translatorUsed: trUsed, sentencesTranslated: second, wordLookupComplete: hm.complete,
          wordTranslations: words,
          pairs: hm.marks.map((m) => m.map((x) => `${x.n}: ${x.de} = ${x.sec} ${x.color}`)),
          rendered: cuesS.map((c, i) => (second[i] ? joinLangs(paint(germanBlock(c.text), hm.marks[i], "de", 3), paint(secondBlock(second[i]), hm.marks[i], "sec", 3)) : null)),
          errors: trLast
        };
      });
      return sendJson(res, 200, body, "no-store");
    }

    // /recent : the last subtitle requests this addon got (id and file name the player sent). For finding the right id.
    if (parts[0] === "recent") {
      return sendJson(res, 200, { note: "newest first; the id is what the file name must match (tt1:2:3 -> tt1_2_3.srt)", requests: recentReqs }, "no-store");
    }

    // /my/<imdb id>.srt : the transcript file from your repo
    if (parts[0] === "my" && parts[1]) {
      const key = parts[1].replace(/(?:\.v\d+)?\.srt$/, "");
      const text = await mySubText(key);
      if (!text) { res.statusCode = 404; return res.end("No transcript for " + key); }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
      res.setHeader("Cache-Control", "public, s-maxage=60, max-age=60");   // short: you may replace the file
      return res.end(text);
    }

    // /dual/<de>[~<file>...] real file merged | /tr/<de>[~<file>...] translated | /tra/<de>~<file>... translated + re-timed
    if (["dual", "tr", "tra"].includes(parts[0]) && parts[1]) {
      const m = parts[1].match(/^([\w-]+)((?:~[\w-]+)*)(?:\.v\d+)?\.srt$/);
      if (!m) {
        res.statusCode = 400;
        return res.end("Bad id");
      }
      const all = m[2] ? m[2].slice(1).split("~") : [];
      const deAlts = all.filter((r) => r[0] === "g").map((r) => r.slice(1));   // other German files (~g<ref>)
      const refs = all.filter((r) => r[0] !== "g");                            // second-language files
      const cacheKey = `${cfgSeg}|${parts[0]}/${parts[1]}`;
      if (outCache.has(cacheKey)) return sendSrt(res, outCache.get(cacheKey));

      // The German file: the first one that really contains SDH information. If none does, the first one that downloads.
      let pick = null, firstOk = null, lastErr = null;
      for (const r of [m[1], ...deAlts]) {
        let text;
        try { text = await download(r); } catch (e) { lastErr = e; console.error(`german file ${r.slice(0, 12)} failed:`, e.message || e); continue; }
        const raw = parseSrt(text);
        if (!raw.length) continue;
        const cand = { ref: r, text };
        if (!firstOk) firstOk = cand;
        if (!cfg.sdhcheck || looksSdh(raw)) { pick = cand; break; }
        console.error(`german file ${r.slice(0, 12)} has no sound descriptions / speaker names, trying the next one`);
      }
      const notSdh = !pick && !!firstOk;
      pick = pick || firstOk;
      if (!pick) throw lastErr || new Error("no german file");

      const deRef = pick.ref;
      const deText = pick.text;
      const de = loadGerman(deText);
      if (!de.length) return sendSrt(res, deText);

      let out = null;
      let degraded = false;   // translating failed, so this is the real-file fallback (or German only)
      if (parts[0] !== "dual") {
        const deT = splitCues(de);   // one speaker / sentence per subtitle, each with its own translation
        const second = await getTranslations(deRef, deT);
        if (second) {
          const al = parts[0] === "tra" ? await anchorMap(de, refs) : null;
          let marks = null;
          if (cfg.hl) {
            const hm = await computeMarks(deT, second);
            marks = hm.marks;
            if (!hm.complete) degraded = true;   // some word lookups missing: short cache, it gets better on the next request
          }
          out = buildTranslated(al ? shift(deT, al) : deT, second, marks);
        } else {
          degraded = true;
          console.error(`every translator failed (${curLang()}): using the real ${curLang()} files (${refs.length}) as fallback`);
        }
      }
      if (!out) out = await buildWithFiles(de, refs, parts[0] !== "tr" && ANCHOR_SECOND);
      out = out || germanOnly(de);
      if (notSdh) out = withNotice(out);
      if (!degraded) {
        outCache.set(cacheKey, out);
        if (outCache.size > 30) outCache.delete(outCache.keys().next().value);
      }
      return sendSrt(res, out, degraded);
    }

    res.statusCode = 404;
    res.end(`Not found (path seen: /${parts.join("/")}, secret ${secret ? "ON" : "OFF"})`);
  } catch (err) {
    console.error(err);
    if (parts[0] === "subtitles") return sendJson(res, 200, { subtitles: [] });
    res.statusCode = 502;
    res.end("Upstream error");
  }
  });
};
