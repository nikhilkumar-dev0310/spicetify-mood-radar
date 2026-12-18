// NAME: Mood Radar
// AUTHOR: Nikhil Kumar
// DESCRIPTION: Turn it on while a playlist plays. The song you start with sets the mood, then Mood Radar learns from what you skip, finish, replay or like, and keeps reordering what's next to match. Choose how far it reaches: your playlist, its artists, or all of Spotify, and optionally explore other languages.

(async function moodRadar() {
  // Only one copy may run, even if both the Marketplace loader and a local copy are installed
  if (window.__moodRadarRunning) return;
  window.__moodRadarRunning = true;
  while (!Spicetify?.Player || !Spicetify?.Platform || !Spicetify?.CosmosAsync || !document.body) {
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log("[Mood Radar] loaded");

  // ---------- Storage ----------
  const KEYS = {
    settings: "moodRadar:settings",
    feat: "moodRadar:features2", // v2: 10 audio features per song
    taste: "moodRadar:taste", // artist -> [finished, skipped]
    songs: "moodRadar:songs", // track id -> [finished, skipped, last update]
    slots: "moodRadar:slots", // time of day -> usual mood
    log: "moodRadar:log", // every decision, for measuring accuracy
    model: "moodRadar:model2", // what it has learned from your behaviour (updated after every song)
    plays: "moodRadar:plays", // track id -> when it last played (for variety across restarts)
    ignored: "moodRadar:ignored", // track id -> {name, artist, at}: songs it never learns from
    muted: "moodRadar:muted", // song key or "a:artist" -> {name, artist, at, until}: "Not for me" and "less of this artist"
    off: "moodRadar:offStats", // how often you skip with Mood Radar off, as your own baseline
  };
  const loadJSON = (k, fallback) => {
    try {
      const v = JSON.parse(localStorage.getItem(k) || "null");
      return v ?? fallback;
    } catch (_) {
      return fallback;
    }
  };
  const saveTimers = {};
  const saveJSON = (k, v, delay = 1000) => {
    clearTimeout(saveTimers[k]);
    saveTimers[k] = setTimeout(() => {
      try {
        localStorage.setItem(k, JSON.stringify(v));
      } catch (e) {
        console.warn("[Mood Radar] couldn't save", k, e);
      }
    }, delay);
  };

  const settings = Object.assign({ on: false, level: 1, otherLangs: false, variety: 2, quiet: false, pill: true, introSeen: false, upOpen: true }, loadJSON(KEYS.settings, {}));
  const saveSettings = () => localStorage.setItem(KEYS.settings, JSON.stringify(settings));
  const featCache = loadJSON(KEYS.feat, {});
  const taste = loadJSON(KEYS.taste, {});
  const songMem = loadJSON(KEYS.songs, {});
  const slots = loadJSON(KEYS.slots, {});
  let log = loadJSON(KEYS.log, []);
  const plays = loadJSON(KEYS.plays, {});
  function notePlay(uri) {
    const t = session?.byUri.get(uri) || { uri, name: Spicetify.Player.data?.item?.name, artists: Spicetify.Player.data?.item?.artists };
    const id = songKey(t);
    if (!id) return;
    plays[id] = Date.now();
    const ids = Object.keys(plays);
    if (ids.length > 4000) ids.sort((a, b) => plays[a] - plays[b]).slice(0, 800).forEach((x) => delete plays[x]);
    saveJSON(KEYS.plays, plays, 0); // save straight away, so a restart right after can't lose it
  }
  let model = loadJSON(KEYS.model, null);
  const ignored = loadJSON(KEYS.ignored, {});
  const muted = loadJSON(KEYS.muted, {});
  let offStats = loadJSON(KEYS.off, []);
  const isMutedSong = (t) => {
    const e = muted[songKey(t)];
    return !!(e && e.until > Date.now());
  };
  const isMutedArtist = (name) => {
    const e = name && muted["a:" + name.toLowerCase()];
    return !!(e && e.until > Date.now());
  };
  function pruneMuted() {
    for (const [k, e] of Object.entries(muted)) if (!e || e.until <= Date.now()) delete muted[k];
    saveJSON(KEYS.muted, muted, 0);
  }
  pruneMuted();

  const LIKED_URI = "spotify:collection:tracks";
  const DAY = 86400000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nowPlayingUri = () => Spicetify.Player.data?.item?.uri || Spicetify.Player.data?.track?.uri || null;
  const idOf = (uri) => (uri || "").split(":")[2];
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const r3 = (n) => Math.round(n * 1000) / 1000;
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

  // ---------- Reading playlists ----------

  // Spotify autoplay: when a playlist ends, Spotify keeps playing its own picks. Mood Radar shouldn't adopt those.
  function isAutoplay() {
    const d = Spicetify.Player.data || {};
    const md = d.item?.metadata || {};
    const ctx = d.context?.uri || d.context_uri || "";
    return md["autoplay.is_autoplay"] === "true" || md.is_autoplay === "true" || d.item?.provider === "autoplay" || /:station:|autoplay/.test(ctx);
  }
  function contextPlaylist() {
    const ctx = Spicetify.Player.data?.context?.uri || Spicetify.Player.data?.context_uri || "";
    if (ctx.startsWith("spotify:playlist:") || ctx === LIKED_URI) return ctx;
    if (/^spotify:user:[^:]+:collection$/.test(ctx)) return LIKED_URI;
    if (/^spotify:user:[^:]+:playlist:/.test(ctx)) return "spotify:playlist:" + ctx.split(":").pop();
    return null;
  }

  // One song can exist under several Spotify IDs (single, album, deluxe, regional copies).
  // This key treats them as the same song: title without "(feat. …)", "- Remastered" etc., plus the main artist.
  function songKey(t) {
    if (!t?.name) return t?.uri || "";
    const title = t.name.toLowerCase().replace(/\s*[([].*?[)\]]/g, "").replace(/\s+-\s+.*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return title + "|" + (t.artists?.[0]?.name || "").toLowerCase();
  }
  function normaliseTrack(t) {
    if (!t?.uri || !t.uri.startsWith("spotify:track:") || t.isPlayable === false) return null;
    return { uri: t.uri, name: t.name, artists: (t.artists || []).map((a) => ({ name: a.name, uri: a.uri })) };
  }

  async function loadTracks(uri) {
    let items = [];
    if (uri === LIKED_URI) {
      for (let offset = 0; ; offset += 500) {
        const res = await Spicetify.Platform.LibraryAPI.getTracks({ offset, limit: 500 });
        const page = res?.items || [];
        items.push(...page);
        if (page.length < 500) break;
      }
    } else {
      items = (await Spicetify.Platform.PlaylistAPI.getContents(uri, { limit: 9999 }))?.items || [];
    }
    const seen = new Set();
    return items.map(normaliseTrack).filter((t) => t && !seen.has(t.uri) && !seen.has(songKey(t)) && seen.add(t.uri) && seen.add(songKey(t)));
  }

  async function isLiked(uri) {
    try {
      const r = await Spicetify.Platform.LibraryAPI.contains(uri);
      return Array.isArray(r) ? !!r[0] : !!r;
    } catch (_) {
      return lib?.liked.has(uri) || false;
    }
  }

  const queueItem = (uri) => ({
    contextTrack: { uri, uid: "", metadata: { is_queued: "false" } },
    removed: [],
    blocked: [],
    provider: "context",
  });

  // ---------- Audio features ----------
  // From Spotify's internal audio-attributes endpoint (the public one is closed). 10 numbers per song, all 0..1.
  const FEATURES = ["energy", "positivity", "danceability", "tempo", "acousticness", "speechiness", "instrumentalness", "loudness", "liveness", "major key"];
  const D = FEATURES.length;
  const FW = [1.3, 1.0, 0.6, 0.6, 0.6, 0.8, 0.5, 0.4, 0.2, 0.3]; // how much each feature counts for "sounds alike"

  function toVec(f) {
    if (!f || typeof f.energy !== "number" || typeof f.valence !== "number") return null;
    return [
      f.energy,
      f.valence,
      f.danceability ?? 0.5,
      clamp01(((f.tempo ?? 120) - 60) / 140),
      f.acousticness ?? 0.3,
      f.speechiness ?? 0.1, // separates rap from sung songs
      f.instrumentalness ?? 0,
      clamp01(((f.loudness ?? -8) + 30) / 30),
      f.liveness ?? 0.15,
      f.mode ?? 1,
    ].map(r3);
  }
  const vecOf = (uri) => featCache[idOf(uri)] || null;

  // Fetcher: songs in the current playlist first, the rest of your library slowly in the background.
  const featHigh = [], featLow = [];
  const featWanted = new Set(), featMissing = new Set();
  let featRunning = 0, featPausedUntil = 0, featFailsInRow = 0, featBroken = false;

  function wantFeatures(uris, priority = "normal") {
    if (featBroken) return;
    const ids = uris.map(idOf).filter((id) => id && !(id in featCache) && !featMissing.has(id) && !featWanted.has(id));
    ids.forEach((id) => featWanted.add(id));
    if (priority === "first") featHigh.unshift(...ids);
    else if (priority === "low") featLow.push(...ids);
    else featHigh.push(...ids);
    pumpFeatures();
  }

  async function fetchFeature(id) {
    const r = await Spicetify.CosmosAsync.get(`https://spclient.wg.spotify.com/audio-attributes/v1/audio-features/${id}`);
    const code = r?.code ?? r?.status ?? r?.error?.status;
    if (code === 429) throw Object.assign(new Error("rate limited"), { rate: true });
    if (typeof code === "number" && code >= 400) throw new Error("HTTP " + code);
    return toVec(r);
  }

  function pumpFeatures() {
    while (featRunning < 2 && (featHigh.length || featLow.length) && !featBroken) {
      const wait = featPausedUntil - Date.now();
      if (wait > 0) {
        setTimeout(pumpFeatures, wait + 50);
        return;
      }
      const low = !featHigh.length;
      const id = low ? featLow.shift() : featHigh.shift();
      featRunning++;
      fetchFeature(id)
        .then((v) => {
          featFailsInRow = 0;
          if (v) {
            featCache[id] = v;
            saveJSON(KEYS.feat, featCache, 2000);
            if (session) session.featCount++;
            if (!low) onFeatureArrived();
          } else featMissing.add(id);
        })
        .catch((e) => {
          if (e.rate) {
            (low ? featLow : featHigh).push(id);
            featPausedUntil = Date.now() + 8000;
            return;
          }
          featMissing.add(id);
          if (++featFailsInRow >= 15) {
            featBroken = true;
            renderPill();
            console.warn("[Mood Radar] audio features unavailable, learning from skips only", e);
          }
        })
        .finally(() => {
          featWanted.delete(id);
          featRunning--;
          setTimeout(pumpFeatures, low ? 250 : 80); // background fetching is gentler
        });
    }
  }

  function weightedMean(list) {
    if (!list.length) return null;
    const out = new Array(D).fill(0);
    let total = 0;
    list.forEach(({ v, w }, i) => {
      const k = (w ?? 1) * Math.pow(0.85, list.length - 1 - i); // newer counts more
      total += k;
      v.forEach((x, j) => (out[j] += k * x));
    });
    return total ? out.map((x) => x / total) : null;
  }

  // 16 moods, each a typical sound. Only the features that define a mood are listed; the rest don't matter for it.
  // f: e energy, v positivity, d danceability, t tempo, a acousticness, s speechiness (rap), i instrumental, l loudness.
  // angle: where the mood sits on the radar wheel (0° = right/positive, 90° = top/energetic), hue: its colour.
  const MOODS = [
    { name: "Feel-good", angle: 10, hue: 145, f: { e: 0.62, v: 0.78, d: 0.65, a: 0.2 } },
    { name: "Groovy", angle: 32, hue: 100, f: { e: 0.62, v: 0.6, d: 0.86, t: 0.4 } },
    { name: "Party", angle: 55, hue: 62, f: { e: 0.8, v: 0.72, d: 0.85, s: 0.1 } },
    { name: "Hype", angle: 78, hue: 42, f: { e: 0.88, v: 0.68, d: 0.72, l: 0.85 } },
    { name: "Swagger", angle: 100, hue: 26, f: { e: 0.7, v: 0.5, d: 0.8, s: 0.3 } },
    { name: "Rage", angle: 122, hue: 4, f: { e: 0.93, v: 0.25, l: 0.92, t: 0.6 } },
    { name: "Intense", angle: 145, hue: 350, f: { e: 0.8, v: 0.32, d: 0.55, s: 0.12 } },
    { name: "Gritty", angle: 168, hue: 330, f: { e: 0.68, v: 0.36, s: 0.4, d: 0.65 } },
    { name: "Moody", angle: 190, hue: 295, f: { e: 0.55, v: 0.3, d: 0.55, a: 0.25 } },
    { name: "Late night", angle: 212, hue: 268, f: { e: 0.48, v: 0.38, d: 0.7, a: 0.15 } },
    { name: "Heartbreak", angle: 235, hue: 245, f: { e: 0.45, v: 0.2, s: 0.05, a: 0.35 } },
    { name: "Melancholic", angle: 258, hue: 222, f: { e: 0.3, v: 0.2, a: 0.62, s: 0.05 } },
    { name: "Focus", angle: 280, hue: 205, f: { e: 0.42, i: 0.75, s: 0.03 } },
    { name: "Dreamy", angle: 302, hue: 188, f: { e: 0.35, v: 0.45, a: 0.55, i: 0.35 } },
    { name: "Romantic", angle: 325, hue: 172, f: { e: 0.42, v: 0.55, a: 0.5, s: 0.05, d: 0.55 } },
    { name: "Chill", angle: 348, hue: 158, f: { e: 0.38, v: 0.65, a: 0.45 } },
  ];
  const MOOD_BY_NAME = new Map(MOODS.map((m) => [m.name, m]));
  const MOOD_DIMS = { e: [0, 1.4], v: [1, 1.2], d: [2, 0.8], t: [3, 0.4], a: [4, 0.7], s: [5, 1.0], i: [6, 1.0], l: [7, 0.5] };
  function moodDist(c, m) {
    let sum = 0, wsum = 0;
    for (const [k, target] of Object.entries(m.f)) {
      const [idx, w] = MOOD_DIMS[k];
      if (c[idx] == null) continue;
      sum += w * (c[idx] - target) ** 2;
      wsum += w;
    }
    return wsum ? Math.sqrt(sum / wsum) : Infinity;
  }
  function rankMoods(c) {
    if (!c) return [];
    return MOODS.map((m) => ({ m, d: moodDist(c, m) })).sort((a, b) => a.d - b.d);
  }
  // prev: the mood shown now. A new mood has to be clearly closer before it takes over, so the label doesn't flicker.
  function moodName(c, prev) {
    const r = rankMoods(c);
    if (!r.length) return null;
    if (prev && r[0].m.name !== prev) {
      const cur = r.find((x) => x.m.name === prev);
      if (cur && cur.d - r[0].d < 0.025) return prev;
    }
    return r[0].m.name;
  }
  function leaningOf(c, mood) {
    const r = rankMoods(c).filter((x) => x.m.name !== mood);
    const top = rankMoods(c)[0];
    return r.length && top && r[0].d - top.d < 0.05 ? r[0].m.name : null;
  }

  // ---------- Your library: playlists as taste groups ----------
  // Every playlist you made or saved is a group of songs you put together yourself. Songs (and artists) that share
  // playlists are close in your taste, and the spread of all of them shows how wide your taste runs.
  let lib = null; // { pls:[{uri,name}], trackPl: Map(uri -> idx[]), artistPl: Map(artist -> Map(idx -> n)), liked:Set, likedIdx }
  let libBuilding = false;

  function flattenRootlist(items, out = []) {
    for (const item of items || []) {
      if (item.type === "folder") flattenRootlist(item.items, out);
      else if (item.type === "playlist") out.push(item);
    }
    return out;
  }

  async function buildLibrary() {
    if (libBuilding) return;
    libBuilding = true;
    try {
      const root = await Spicetify.Platform.RootlistAPI.getContents();
      const pls = flattenRootlist(root?.items).map((p) => ({ uri: p.uri, name: p.name || "Untitled" }));
      pls.push({ uri: LIKED_URI, name: "Liked Songs" });
      const trackPl = new Map(), artistPl = new Map(), trackInfo = new Map();
      let liked = new Set();
      for (let i = 0; i < pls.length; i++) {
        let tracks;
        try {
          tracks = await loadTracks(pls[i].uri);
        } catch (_) {
          continue;
        }
        if (pls[i].uri === LIKED_URI) liked = new Set(tracks.map((t) => t.uri));
        for (const t of tracks) {
          if (!trackPl.has(t.uri)) trackPl.set(t.uri, []);
          trackPl.get(t.uri).push(i);
          trackInfo.set(t.uri, t);
          for (const a of t.artists) {
            const k = a.name?.toLowerCase();
            if (!k) continue;
            if (!artistPl.has(k)) artistPl.set(k, new Map());
            const m = artistPl.get(k);
            m.set(i, (m.get(i) || 0) + 1);
          }
        }
        await sleep(30);
      }
      lib = { pls, trackPl, artistPl, trackInfo, liked, likedIdx: pls.length - 1, builtAt: Date.now(), plCentres: null };
      resetLangCaches();
      console.log(`[Mood Radar] library indexed: ${pls.length} playlists, ${trackPl.size} songs, ${artistPl.size} artists`);
      wantFeatures([...trackPl.keys()].slice(0, 4000), "low"); // learn the sound of your whole library over time
      if (session) {
        session.curIdx = pls.findIndex((p) => p.uri === session.playlistUri);
        scheduleRequeue(0, 10000);
      }
    } catch (e) {
      console.warn("[Mood Radar] couldn't index your library", e);
    } finally {
      libBuilding = false;
    }
  }

  // Liked Songs holds everything you like regardless of mood, so it isn't treated as a taste group here
  const others = (idxs) => (idxs || []).filter((i) => i !== session.curIdx && i !== lib.likedIdx);
  function jaccard(a, b) {
    if (!a.length || !b.length) return 0;
    const sb = new Set(b);
    const inter = a.filter((x) => sb.has(x)).length;
    return inter / (a.length + b.length - inter);
  }
  function mapCosine(a, b) {
    if (!a || !b) return 0;
    let d = 0, na = 0, nb = 0;
    for (const [k, v] of a) {
      if (k === session.curIdx || k === lib.likedIdx) continue;
      na += v * v;
      const w = b.get(k);
      if (w) d += v * w;
    }
    for (const [k, v] of b) if (k !== session.curIdx && k !== lib.likedIdx) nb += v * v;
    return na && nb ? d / Math.sqrt(na * nb) : 0;
  }

  // Average sound of each of your playlists, to say "this feels like your Gym playlist"
  function playlistCentres() {
    if (!lib) return [];
    if (lib.plCentres && Date.now() - lib.plCentresAt < 60000) return lib.plCentres;
    const groups = lib.pls.map(() => []);
    for (const [uri, idxs] of lib.trackPl) {
      const v = vecOf(uri);
      if (v) idxs.forEach((i) => groups[i].push(v));
    }
    lib.plCentres = groups.map((g, i) => (g.length >= 10 && i !== lib.likedIdx ? { i, c: weightedMean(g.map((v) => ({ v }))), n: g.length } : null)).filter(Boolean);
    lib.plCentresAt = Date.now();
    return lib.plCentres;
  }
  function closestPlaylist(c) {
    if (!c || !session) return null;
    let best = null, bestD = Infinity;
    for (const p of playlistCentres()) {
      if (p.i === session.curIdx) continue;
      const d = Math.sqrt(p.c.reduce((s, x, j) => s + FW[j] * (x - c[j]) ** 2, 0));
      if (d < bestD) (bestD = d), (best = p);
    }
    return best && bestD < 0.35 ? lib.pls[best.i].name : null;
  }

  // ---------- Long-term memory ----------
  // Artists: (finished + 1) / (finished + skipped + 2). Songs: same, but fading with a 30-day half-life.
  function recordTaste(track, sig) {
    for (const a of track.artists) {
      const k = a.name?.toLowerCase();
      if (!k) continue;
      const t = taste[k] || (taste[k] = [0, 0]);
      if (sig > 0) t[0] = r3(t[0] + sig);
      else t[1] = r3(t[1] - sig);
    }
    saveJSON(KEYS.taste, taste);
  }

  function memGet(id) {
    const e = songMem[id];
    if (!e) return [0, 0];
    const k = Math.pow(0.5, (Date.now() - e[2]) / (30 * DAY));
    return [e[0] * k, e[1] * k];
  }
  function memAdd(id, sig) {
    const [f, s] = memGet(id);
    songMem[id] = [r3(f + Math.max(0, sig)), r3(s + Math.max(0, -sig)), Date.now()];
    const ids = Object.keys(songMem);
    if (ids.length > 6000) ids.sort((a, b) => songMem[a][2] - songMem[b][2]).slice(0, 1000).forEach((x) => delete songMem[x]);
    saveJSON(KEYS.songs, songMem);
  }

  // Time of day: the usual sound of what you finish in the morning, afternoon, evening and at night
  const slotOf = (d = new Date()) => {
    const h = d.getHours();
    return h >= 5 && h < 12 ? "morning" : h >= 12 && h < 17 ? "afternoon" : h >= 17 && h < 22 ? "evening" : "night";
  };
  function slotUpdate(v) {
    const name = slotOf();
    const s = slots[name] || { c: v.slice(), n: 0 };
    const a = Math.max(0.03, 1 / (s.n + 1));
    s.c = s.c.map((x, i) => r3(x + a * (v[i] - x)));
    s.n++;
    slots[name] = s;
    saveJSON(KEYS.slots, slots);
  }
  const slotPrior = () => {
    const s = slots[slotOf()];
    return s && s.n >= 10 && s.c.length === D ? s.c : null;
  };

  // ---------- Languages ----------
  // Spotify doesn't say what language a song is in, so it's worked out from the title's script (Devanagari,
  // Gurmukhi, Hangul…) or common words, and for short or unclear titles from what the artist usually sings in.
  const LANG_NAMES = {
    en: "English", hi: "Hindi/Urdu", pa: "Punjabi", bn: "Bengali", gu: "Gujarati", ta: "Tamil", te: "Telugu", kn: "Kannada",
    ml: "Malayalam", ar: "Arabic/Urdu script", ko: "Korean", ja: "Japanese", zh: "Chinese", ru: "Russian", es: "Spanish",
    pt: "Portuguese", fr: "French", de: "German", it: "Italian", tr: "Turkish",
  };
  const SCRIPTS = [
    [/[਀-੿]/, "pa"], [/[ऀ-ॿ]/, "hi"], [/[ঀ-৿]/, "bn"], [/[઀-૿]/, "gu"],
    [/[஀-௿]/, "ta"], [/[ఀ-౿]/, "te"], [/[ಀ-೿]/, "kn"], [/[ഀ-ൿ]/, "ml"],
    [/[؀-ۿ]/, "ar"], [/[가-힯ᄀ-ᇿ]/, "ko"], [/[぀-ヿ]/, "ja"], [/[一-鿿]/, "zh"],
    [/[Ѐ-ӿ]/, "ru"],
  ];
  const WORDS = {
    hi: "dil mera meri mere tera teri tere tum hum main hai hain nahi nahin pyaar pyar ishq yaara saath zindagi kya kyun jaana jaane raat baat sapne sapna dard aankhen aankhon sanam mohabbat tujhe mujhe kahin kabhi phir bhi zara jaan dilbar duniya chal chalo aaja aaj kal sab sun suno raja rani diwana deewana mohabbatein yaadein khwab bechain tanha ke ki ka ko se ne ye wo jo hoon hun ho tu tumhe tumse mujhse tujhse kaise kaisa kahaan kaun kuch bas bin bina jab ab abhi sirf raha rahe rahi gaya gayi hua hui karo kar kare dekho dekh mil mile laage lage lagi naina nain jiya judaai tanhaai yaad intezaar bekhayali galliyan gali dhoop hawa paani aag sheher shehar mitti apna apni apne humsafar kesariya ishq baarish baarishein kasoor ranjha raanjhana saiyaan sajna mahi maahi khuda rabba khwaab junoon safar musafir nazar nazrein nasha nashe jaadu chaand chand aasmaan zameen dil-e machayenge saza bhai bandeya tujhko mujhko",
    pa: "jatt jatti kudi kudiye mainu tainu tenu menu naal gallan sohni munda gabru pind putt laggi rabb ni ve vich kithe hun tere_naal velly yaari jaaniye sardar pagg",
    es: "amor corazón corazon quiero vida noche bailar contigo besame bésame mami papi siempre nunca cuando porque tengo eres sola solo baila fuego",
    pt: "saudade coração você voce não meu minha amanhã beijo",
    fr: "je moi toi amour nuit avec mon pas c'est tout jamais toujours",
    de: "ich liebe nicht und der die das mein dich mich",
    it: "amore cuore sempre notte ancora vita mia",
    tr: "aşk sevda gece benim seni",
    en: "the you me my love baby your night heart don't i'm it's you're can't won't we know feel want with all never dance time life world girl boy like one in on of to for is be up out down so what when how go get back way day light dark fire devil angel disguise dream dreams eyes away home girls boys lonely blue gold rain sky sun moon star stars summer forever alone better without everything nothing someone tonight again over under through into from this that these those just still only right wrong lost found free wild young old new last first little big good bad sweet crazy",
  };
  const WORD_LANG = new Map();
  for (const [lang, list] of Object.entries(WORDS)) for (const w of list.split(" ")) WORD_LANG.set(w.replace("_", " "), lang);

  function detectLang(title) {
    if (!title) return null;
    const clean = title.replace(/\((feat|ft|with|from)[^)]*\)|\[[^\]]*\]| - .*$/gi, " ");
    for (const [re, lang] of SCRIPTS) if (re.test(clean)) return lang;
    const hits = {};
    for (const w of clean.toLowerCase().match(/[a-zà-ÿşğ']+/g) || []) {
      const lang = WORD_LANG.get(w);
      if (lang) hits[lang] = (hits[lang] || 0) + (lang === "en" ? 0.8 : 1);
    }
    const best = Object.entries(hits).sort((a, b) => b[1] - a[1]);
    if (!best.length || (best[1] && best[1][1] === best[0][1])) return null;
    return best[0][0];
  }

  let artistLangs = null; // artist -> {lang: count}, from every title we've seen by them
  function artistLangOf(name) {
    if (!name) return null;
    if (!artistLangs) {
      artistLangs = new Map();
      const all = [...(lib?.trackInfo?.values() || []), ...(session ? session.byUri.values() : [])];
      for (const t of all) {
        const l = detectLang(t.name);
        const a = t.artists[0]?.name?.toLowerCase();
        if (!l || !a) continue;
        if (!artistLangs.has(a)) artistLangs.set(a, {});
        const m = artistLangs.get(a);
        m[l] = (m[l] || 0) + 1;
      }
    }
    const m = artistLangs.get(name.toLowerCase());
    if (!m) return null;
    const [best, n] = Object.entries(m).sort((a, b) => b[1] - a[1])[0];
    const total = Object.values(m).reduce((x, y) => x + y, 0);
    return n >= 2 && n / total >= 0.6 ? best : null;
  }
  const langCache = new Map();
  function langOf(t) {
    if (!t) return null;
    if (!langCache.has(t.uri)) langCache.set(t.uri, detectLang(t.name) || artistLangOf(t.artists[0]?.name));
    return langCache.get(t.uri);
  }
  const resetLangCaches = () => {
    artistLangs = null;
    langCache.clear();
    usualCache = null;
  };

  // Your usual languages: anything that's at least 15% of the songs in your library (or this playlist if not indexed yet)
  let usualCache = null;
  function usualLangs() {
    if (usualCache && Date.now() - usualCache.at < 60000) return usualCache;
    const tracks = lib ? [...lib.trackInfo.values()] : session ? [...session.byUri.values()].filter((t) => !t.origin) : [];
    const counts = {};
    let known = 0;
    for (const t of tracks) {
      const l = langOf(t);
      if (l) (counts[l] = (counts[l] || 0) + 1), known++;
    }
    const shares = Object.entries(counts).map(([l, n]) => [l, n / (known || 1)]).sort((a, b) => b[1] - a[1]);
    const usual = new Set(shares.filter(([, sh]) => sh >= 0.15).map(([l]) => l));
    if (!usual.size && shares.length) usual.add(shares[0][0]);
    usualCache = { usual, shares, known, total: tracks.length, at: Date.now() };
    return usualCache;
  }

  // ---------- Levels: how far Mood Radar reaches ----------
  // 1 = only this playlist · 2 = + other songs by the playlist's artists · 3 = + Spotify's song radio and related artists
  const LEVELS = { 1: "This playlist", 2: "+ its artists", 3: "+ all of Spotify" };
  // Variety setting: how strongly it avoids repeats and spreads artists out (1 Familiar, 2 Balanced, 3 Explore)
  const VARIETY = { 1: 0.2, 2: 1, 3: 1.7 };
  const ORIGIN_BONUS = { playlist: 0.04, artist: 0, discover: -0.02 }; // a slight lean towards songs you chose yourself

  const artistCache = new Map();
  async function artistOverview(uri) {
    if (artistCache.has(uri)) return artistCache.get(uri);
    const def = Spicetify.GraphQL?.Definitions?.queryArtistOverview;
    if (!def || !Spicetify.GraphQL?.Request) throw new Error("artist lookup not available in this Spotify version");
    const res = await Spicetify.GraphQL.Request(def, { uri, locale: Spicetify.Locale?.getLocale?.() || "en", includePrerelease: false });
    if (res?.errors?.length) throw new Error(res.errors[0].message);
    const a = res?.data?.artistUnion;
    const top = (a?.discography?.topTracks?.items || [])
      .map((x) => x.track)
      .filter((t) => t?.uri && t.playability?.playable !== false)
      .map((t) => ({ uri: t.uri, name: t.name, artists: (t.artists?.items || []).map((x) => ({ name: x.profile?.name, uri: x.uri })) }));
    const related = (a?.relatedContent?.relatedArtists?.items || []).map((x) => x.uri).filter(Boolean);
    const out = { top, related };
    artistCache.set(uri, out);
    return out;
  }

  // Spotify's own "Go to song radio" for a track: a playlist of songs like it
  async function songRadio(trackUri) {
    const r = await Spicetify.CosmosAsync.get(`https://spclient.wg.spotify.com/inspiredby-mix/v2/seed_to_playlist/${trackUri}?response-format=json`);
    const pl = r?.mediaItems?.[0]?.uri;
    return pl ? loadTracks(pl) : [];
  }

  function addCandidates(s, tracks, origin) {
    let n = 0;
    for (const t of tracks) {
      if (!t?.uri || s.byUri.has(t.uri) || s.keys.has(songKey(t))) continue; // same song under another ID
      s.keys.add(songKey(t));
      s.byUri.set(t.uri, { ...t, origin });
      n++;
    }
    if (n) {
      wantFeatures(tracks.map((t) => t.uri));
      artistLangs = null;
    }
    return n;
  }

  async function expandCandidates() {
    const s = session;
    if (!s || settings.level < 2) return;
    const token = (s.expandToken = Math.random());
    const alive = () => session === s && s.expandToken === token;
    s.expanding = true;
    renderPill();
    const counts = new Map();
    for (const t of s.playlistTracks) for (const a of t.artists.slice(0, 1)) if (a.uri) counts.set(a.uri, (counts.get(a.uri) || 0) + 1);
    const artists = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map((x) => x[0]);
    let added = 0, related = [], failed = 0;
    for (const uri of artists) {
      if (!alive()) return;
      try {
        const o = await artistOverview(uri);
        added += addCandidates(s, o.top.slice(0, 10), "artist");
        related.push(...o.related.slice(0, 3));
      } catch (e) {
        if (++failed === 1) console.warn("[Mood Radar] artist lookup failed", e);
      }
      await sleep(150);
    }
    if (settings.level >= 3 && alive()) {
      related = [...new Set(related)].filter((u) => !counts.has(u)).slice(0, 18);
      for (const uri of related) {
        if (!alive()) return;
        try {
          added += addCandidates(s, (await artistOverview(uri)).top.slice(0, 5), "discover");
        } catch (_) {}
        await sleep(150);
      }
      try {
        added += addCandidates(s, (await songRadio(s.seedUri)).slice(0, 50), "discover");
      } catch (e) {
        console.warn("[Mood Radar] song radio failed", e);
      }
    }
    if (!alive()) return;
    s.expanding = false;
    console.log(`[Mood Radar] level ${settings.level}: added ${added} songs from outside the playlist`);
    if (!added && failed) notify("Mood Radar couldn't reach artist pages in this Spotify version, so it's staying inside the playlist.", { important: true });
    renderPill();
    scheduleRequeue(0, 3000);
  }

  // Level 3: every few songs you finish, pull in that song's radio too, so new finds follow your mood
  async function radioFrom(uri) {
    const s = session;
    if (!s || settings.level < 3 || s.radioSeeds.has(uri) || s.radioSeeds.size >= 6) return;
    s.radioSeeds.add(uri);
    try {
      const n = addCandidates(s, (await songRadio(uri)).slice(0, 30), "discover");
      if (n && session === s) scheduleRequeue(0, 5000);
    } catch (_) {}
  }

  function setLevel(level) {
    if (level === settings.level) return;
    const wider = level > settings.level;
    settings.level = level;
    saveSettings();
    if (!session) return;
    if (!wider) {
      // narrowing: drop the songs that came from outside this level (the current song stays)
      const now = nowPlayingUri();
      for (const [u, t] of session.byUri) {
        if (u === now) continue;
        if ((level < 2 && t.origin) || (level < 3 && t.origin === "discover")) session.byUri.delete(u);
      }
      session.expandToken = null;
      session.expanding = false;
      scheduleRequeue(0);
    } else expandCandidates();
    renderPill();
  }

  // ---------- Live session ----------
  let session = null;
  let starting = false;

  // Standardise features within this playlist (z-scores), so even a one-genre playlist spreads out
  function stats() {
    if (session.statsAt === session.featCount) return session.stats;
    const vs = [...session.byUri.keys()].map(vecOf).filter(Boolean);
    const m = [...Array(D).keys()].map((i) => mean(vs.map((v) => v[i])));
    const sd = [...Array(D).keys()].map((i) => Math.sqrt(mean(vs.map((v) => (v[i] - m[i]) ** 2))) || 0.1);
    session.stats = { mean: m, sd };
    session.statsAt = session.featCount;
    return session.stats;
  }
  const z = (v) => {
    const { mean: m, sd } = stats();
    return v.map((x, i) => (Math.sqrt(FW[i]) * (x - m[i])) / Math.max(sd[i], 0.05));
  };
  function cosine(a, b) {
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      d += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return na && nb ? d / Math.sqrt(na * nb) : 0;
  }

  // Taste profile (relevance feedback):
  //   profile = seedWeight × first song + 0.35 × usual sound for this time of day + up to 0.3 × the playlist name's mood
  //           + 1.0 × average(songs you finished or liked) − 0.8 × average(songs you skipped)
  const seedWeight = () => (session.seedDropped ? 0 : Math.max(0.2, 1 - 0.2 * session.skipped.length));
  function profile() {
    const p = new Array(D).fill(0);
    const seed = vecOf(session.seedUri);
    if (seed) z(seed).forEach((x, i) => (p[i] += seedWeight() * x));
    const prior = slotPrior();
    if (prior && !session.seedDropped) z(prior).forEach((x, i) => (p[i] += 0.35 * x));
    // Playlist-name hint: only a nudge for the very start, gone once you've finished two songs
    const hintW = 0.3 * Math.max(0, 1 - session.liked.filter((e) => e.w >= 1).length / 2);
    const hint = hintW > 0 && session.nameHint && !session.seedDropped && moodVector(session.nameHint);
    if (hint) z(hint).forEach((x, i) => (p[i] += hintW * x));
    const liked = weightedMean(session.liked.map((e) => ({ v: z(e.v), w: e.w })));
    const skipped = weightedMean(session.skipped.map((e) => ({ v: z(e.v), w: e.w })));
    if (liked) liked.forEach((x, i) => (p[i] += x));
    if (skipped) skipped.forEach((x, i) => (p[i] -= 0.8 * x));
    // "Take me to…" and nudges pull the target towards a point you asked for
    const pull = steerPoint();
    if (pull) {
      const zp = z(pull.v);
      return p.map((x, i) => pull.keep * x + pull.w * zp[i]);
    }
    return p.some((x) => x !== 0) ? p : null;
  }
  function steerPoint() {
    if (session.journey) return { v: journeyPoint(session.journey), w: 2.2, keep: 0.35 };
    const n = session.nudge;
    if (n && n.left > 0) {
      const base = session.centroid || stats().mean;
      return { v: base.map((x, i) => clamp01(x + n.d[i] * (0.5 + 0.5 * (n.left / n.total)))), w: 1.6, keep: 0.6 };
    }
    return null;
  }
  function rawCentre() {
    const seed = vecOf(session.seedUri);
    const list = [...(seed && !session.seedDropped ? [{ v: seed, w: 1 }] : []), ...session.liked];
    return weightedMean(list);
  }

  // ---------- Scoring ----------
  // Like CineMatch's recommend.ts, the score is a transparent weighted sum, here on a log-odds scale
  // ("how likely you are to finish this song"):
  //
  //   score = 5 × (0.30 Sound + 0.15 Provenance + 0.15 Freshness)      ← sound-based, FIXED, never learned
  //         + learned weights × behaviour features                      ← learned from what you do
  //
  //   Sound        cosine similarity to your taste profile, scaled to 0..1
  //   Provenance   share of your seeds (first song + songs you finished) that have this song among their 8 closest sounds
  //   Freshness    1 − how close it sounds to what you skipped this session
  //
  // Behaviour features (centred so a typical song is 0; none of them use Spotify's audio data):
  //   library     how much this song and its artist share your other playlists with your seeds
  //   artist      (finished + 1) / (finished + skipped + 2) for the artist, with a head start for artists
  //               you've put in several playlists, halved per skip of theirs this session
  //   song        the same for the song itself (fades over 30 days); Liked Songs and multi-playlist songs get a head start
  //   sameFin     same artist as the last song you finished
  //   sameSkip    same artist as the last song you skipped
  //   plLast      shares one of your playlists with the last song you finished
  //   skipSong    how much you're skipping right now × song   (when you're skipping, favourites matter more)
  //   skipArtist  how much you're skipping right now × artist
  //   earlySong   start of a session × song                   (start with songs you know you like)
  //
  // The learned weights are a Bayesian logistic regression updated after every song (Laplace approximation,
  // Chapelle & Li 2011). They start at the old hand-set weights, old evidence slowly fades, and the next song
  // is picked by Thompson sampling: each pick uses weights drawn from what it currently believes, so it tries
  // things it's unsure about and stops once it's sure.
  const AUDIO_SCALE = 5;
  const AUDIO_W = { sound: 0.3, provenance: 0.15, fresh: 0.15 };
  const BFEATS = ["library", "artist", "song", "sameFin", "sameSkip", "plLast", "skipSong", "skipArtist", "earlySong"];
  const PRIOR_M = [0.75, 1.5, 1.0, 0, 0, 0, 0, 0, 0];
  const PRIOR_Q = 3; // prior precision (1 / variance) for each weight: early updates move it gently
  const PRIOR_QB = 0.25;
  const FORGET = 0.995; // per update: evidence fades towards the prior (half-life ≈ 140 songs)
  function freshModel() {
    return { m: PRIOR_M.slice(), q: PRIOR_M.map(() => PRIOR_Q), b0: 0, qb: PRIOR_QB, n: 0, at: Date.now() };
  }
  if (!model || !Array.isArray(model.m) || model.m.length !== BFEATS.length) model = freshModel();
  const sigmoid = (x) => 1 / (1 + Math.exp(-x));
  const dot = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);
  function randn() {
    let u = 0, v = 0;
    while (!u) u = Math.random();
    while (!v) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  // Tempered Thompson sampling: draws use half the uncertainty, so early picks don't wander too far
  const sampleWeights = () => model.m.map((mi, i) => mi + (CFG.ts * randn()) / Math.sqrt(model.q[i]));
  const predictLogit = (A, b, w = model.m) => A + dot(w, b) + model.b0;

  function updateModel(A, b, y, c) {
    const p = sigmoid(predictLogit(A, b));
    for (let i = 0; i < b.length; i++) model.q[i] = PRIOR_Q + (model.q[i] - PRIOR_Q) * FORGET;
    model.qb = PRIOR_QB + (model.qb - PRIOR_QB) * FORGET;
    const g = c * (y - p), h = c * p * (1 - p);
    for (let i = 0; i < b.length; i++) {
      model.q[i] += h * b[i] * b[i];
      model.m[i] += (g * b[i]) / model.q[i];
    }
    model.qb += h;
    model.b0 += g / model.qb;
    model.n++;
    model.at = Date.now();
    saveJSON(KEYS.model, model);
  }

  const NEIGHBOURS = 8;
  const CFG = Object.assign({ explore: 0.05, probes: 0, smooth: 0.3, ts: 0.5 }, window.__moodRadarCfg || {});

  // Playlist names as a starting hint ("Gym" → Hype, "sad songs" → Heartbreak …)
  const NAME_HINTS = [
    [/gym|workout|pump|beast|grind|running|\brun\b/i, "Hype"], [/party|club|dance|bhangra|wedding|baraat/i, "Party"],
    [/sad|cry|heart ?break|broken|dard|lonely|alone/i, "Heartbreak"], [/chill|lo-?fi|relax|calm|sukoon|vibe/i, "Chill"],
    [/focus|study|coding|concentrat|deep work/i, "Focus"], [/love|romantic|ishq|pyaar|date night/i, "Romantic"],
    [/night|late|midnight|3 ?am|raat/i, "Late night"], [/rap|hip ?hop|drill|bars|desi hip/i, "Gritty"],
    [/drive|road ?trip|car\b/i, "Groovy"], [/rage|angry|aggressive|metal/i, "Rage"], [/sleep|dream|ambient/i, "Dreamy"],
    [/happy|good vibes|feel ?good|sunny|summer/i, "Feel-good"], [/hype|banger|energy|pump/i, "Hype"],
  ];
  const nameHintOf = (name) => (name ? NAME_HINTS.find(([re]) => re.test(name))?.[1] || null : null);
  // A mood's typical sound as a full feature vector: the mood's own values, the playlist's average for the rest
  function moodVector(moodName) {
    const m = MOOD_BY_NAME.get(moodName);
    if (!m) return null;
    const v = stats().mean.slice();
    for (const [k, target] of Object.entries(m.f)) v[MOOD_DIMS[k][0]] = target;
    return v;
  }

  function seedList() {
    const out = [];
    if (seedWeight() > 0.5) out.push({ uri: session.seedUri, v: vecOf(session.seedUri), first: true });
    for (const e of session.liked) if (e.w >= 1 && e.uri !== session.seedUri && e.v) out.push(e);
    return out.slice(-10);
  }

  // Head start from your own curation: artists you've put in several playlists, songs that are in several
  function artistCuration(k) {
    const m = lib?.artistPl.get(k);
    if (!m) return 0;
    let n = 0;
    for (const i of m.keys()) if (i !== session.curIdx && i !== lib.likedIdx) n++;
    return Math.min(1.5, 0.5 * Math.log2(1 + n));
  }
  function artistTaste(t) {
    const parts = t.artists.map((a) => {
      const k = a.name?.toLowerCase();
      let [f, s] = taste[k] || [0, 0];
      f += artistCuration(k);
      return ((f + 1) / (f + s + 2)) * Math.pow(0.5, session.artistSkips.get(k) || 0);
    });
    return parts.length ? mean(parts) : 0.5;
  }
  function songMemory(uri) {
    let [f, s] = memGet(idOf(uri));
    if (lib?.liked.has(uri)) f += 0.5; // in Liked Songs: a small nudge, not mood-specific
    const n = lib ? others(lib.trackPl.get(uri)).length : 0;
    if (n >= 2) f += Math.min(1.2, 0.4 * (n - 1)); // you put it in several playlists
    return (f + 1) / (f + s + 2);
  }

  function scoreAll() {
    const now = nowPlayingUri();
    const prof = profile();
    const nowKey = songKey(session.byUri.get(now) || { uri: now });
    const playedKeys = new Set([...session.played].map((u) => songKey(session.byUri.get(u) || { uri: u })));
    let pool = [...session.byUri.keys()].filter((u) => {
      const k = songKey(session.byUri.get(u));
      return u !== now && k !== nowKey && !session.played.has(u) && !playedKeys.has(k) && !session.hidden.has(u) && !isMutedSong(session.byUri.get(u));
    });
    // Songs heard in the last 4 hours (even before a restart) stay out, unless that would leave too few to choose from
    const fresh = pool.filter((u) => !(Date.now() - (plays[songKey(session.byUri.get(u))] || 0) < 4 * 3600000));
    if (fresh.length >= 15) pool = fresh;
    const zv = new Map(pool.filter(vecOf).map((u) => [u, z(vecOf(u))]));
    const seeds = seedList();
    const seedsZ = seeds.filter((s) => s.v).map((s) => ({ ...s, zv: z(s.v) }));

    // Provenance: each seed recommends its 8 nearest-sounding songs
    const votes = new Map(), bestSeed = new Map();
    for (const s of seedsZ) {
      const near = [...zv].map(([u, v]) => [u, cosine(v, s.zv)]).sort((a, b) => b[1] - a[1]);
      near.slice(0, NEIGHBOURS).forEach(([u]) => votes.set(u, (votes.get(u) || 0) + 1));
      for (const [u, c] of near) if (!bestSeed.has(u) || bestSeed.get(u)[0] < c) bestSeed.set(u, [c, s]);
    }
    const skippedZ = session.skipped.filter((e) => e.w >= 0.6).map((e) => z(e.v));

    // Library: shared playlists with the seeds
    const seedPl = lib ? seeds.map((s) => others(lib.trackPl.get(s.uri))) : [];
    const seedArtists = lib ? seeds.map((s) => session.byUri.get(s.uri)?.artists[0]?.name?.toLowerCase()) : [];
    const artistLink = new Map();
    const linkOf = (artist) => {
      if (!artistLink.has(artist)) {
        const am = lib.artistPl.get(artist);
        artistLink.set(artist, mean(seedArtists.map((sa) => (sa === artist ? 1 : mapCosine(am, lib.artistPl.get(sa))))));
      }
      return artistLink.get(artist);
    };

    const usual = settings.otherLangs ? usualLangs().usual : null;
    const recentArtistCount = new Map();
    for (const a of session.recentPlayedArtists.slice(-10)) recentArtistCount.set(a, (recentArtistCount.get(a) || 0) + 1);
    const lastFinPl = lib && session.lastFinUri ? others(lib.trackPl.get(session.lastFinUri)) : [];
    const early = Math.max(0, 1 - session.heard / 4);
    return {
      prof,
      bestSeed,
      list: pool.map((u) => {
        const t = session.byUri.get(u);
        const v = zv.get(u);
        const artist = t.artists[0]?.name?.toLowerCase();
        const p = {
          sound: prof && v ? (cosine(v, prof) + 1) / 2 : 0.5,
          provenance: seedsZ.length ? (votes.get(u) || 0) / seedsZ.length : 0,
          library: lib && seeds.length ? 0.6 * mean(seedPl.map((sp) => jaccard(others(lib.trackPl.get(u)), sp))) + 0.4 * (artist ? linkOf(artist) : 0) : 0.5,
          artist: artistTaste(t),
          song: songMemory(u),
          fresh: v && skippedZ.length ? 1 - Math.max(0, ...skippedZ.map((k) => cosine(v, k))) : 1,
        };
        // Sound-based part: fixed weights, never learned
        const A = AUDIO_SCALE * (AUDIO_W.sound * p.sound + AUDIO_W.provenance * p.provenance + AUDIO_W.fresh * p.fresh);
        // Behaviour features for the learned part
        // Centred, so a typical song scores 0 and only real signals (a familiar artist, a song you skip) move the score
        // While it's finding a new mood, familiar artists and songs count less: your old favourites may not fit now
        const fam = session.shifted ? 0.3 : 1;
        const ca = (p.artist - 0.5) * fam, cs = (p.song - 0.5) * fam;
        const b = [
          p.library - 0.15, ca, cs,
          artist && artist === session.lastFinArtist ? 1 : 0,
          artist && artist === session.lastSkipArtist ? 1 : 0,
          lastFinPl.length && jaccard(others(lib.trackPl.get(u)), lastFinPl) > 0 ? 1 : 0,
          session.skipRate * cs, session.skipRate * ca, early * cs,
        ].map(r3);
        const logit = predictLogit(A, b);
        const raw = sigmoid(logit); // chance you'll finish it, as it believes now
        const origin = t.origin || "playlist";
        const lang = langOf(t);
        // Explore other languages: lift songs outside your usual languages, still ranked by mood
        const langBonus = settings.otherLangs && lang ? (usual.has(lang) ? -0.25 : 0.7) : 0;
        // Variety (fixed rules, never learned, so learning can't undo them):
        //   just played → pushed down hard, fading over about a day (remembered across restarts)
        //   an artist you've heard a lot in the last 10 songs → pushed down per play
        //   not heard for a week or more (or never through Mood Radar) → a gentle lift
        const vk = VARIETY[settings.variety] || VARIETY[2];
        const lastPlay = plays[songKey(t)];
        const hrs = lastPlay ? (Date.now() - lastPlay) / 3600000 : Infinity;
        const recency = lastPlay ? Math.exp(-hrs / 8) : 0;
        const novelty = lastPlay ? Math.min(1, hrs / (24 * 7)) : 1;
        const artistLoad = artist ? recentArtistCount.get(artist) || 0 : 0;
        const variety = vk * (-2.5 * recency - 0.45 * artistLoad + 0.35 * novelty);
        // What you asked for: a language, more of an artist, less of an artist
        const askBonus = (session.langPref ? (lang === session.langPref ? 1.4 : lang ? -0.7 : 0) : 0) +
          (session.artistBoost && t.artists.some((a) => a.name?.toLowerCase() === session.artistBoost) ? 1.2 : 0) +
          (t.artists.some((a) => isMutedArtist(a.name)) ? -4 : 0);
        const bonus = 5 * (ORIGIN_BONUS[origin] || 0) + langBonus + variety + askBonus;
        const s = logit + Math.random() * 0.15 + bonus;
        return { u, p, A, b, raw, s, bonus, zv: v, rv: vecOf(u), artist, origin, lang };
      }),
    };
  }

  // Calibration: how often songs it scored like this were actually finished (only its own past predictions, last 60 days)
  let calCache = null;
  function calibration() {
    if (calCache && calCache.n === log.length) return calCache.rows >= 20 ? calCache : null;
    const since = Date.now() - 60 * DAY;
    const rows = log.filter((e) => e.t >= since && decisive(e) && e.pred != null && (e.src === "radar" || e.src === "random"));
    const ys = rows.map((e) => (e.sig > 0 ? 1 : 0));
    const overall = ys.length ? mean(ys) : 0.6;
    const bins = [...Array(10).keys()].map((b) => {
      const ix = rows.map((e, i) => (Math.min(9, Math.floor(e.pred * 10)) === b ? i : -1)).filter((i) => i >= 0);
      return (ix.reduce((a, i) => a + ys[i], 0) + 8 * overall) / (ix.length + 8); // pulled towards the average when there are few
    });
    calCache = { n: log.length, rows: rows.length, overall, bins };
    return calCache.rows >= 20 ? calCache : null;
  }
  const keepChance = (cal, p) => cal.bins[Math.min(9, Math.max(0, Math.floor(p * 10)))];

  // One specific reason per song. Seeds you added, liked or replayed are stronger signals than a finish.
  const FEAT_WORDS = [[0, "energy"], [1, "mood"], [3, "tempo"], [5, "rap vocals"], [4, "acoustic feel"]];
  function sharedTraits(a, b) {
    if (!a || !b) return null;
    const close = FEAT_WORDS.filter(([i]) => Math.abs(a[i] - b[i]) < (i === 3 ? 0.06 : 0.09))
      .filter(([i]) => (i === 5 ? a[5] > 0.2 && b[5] > 0.2 : i === 4 ? a[4] > 0.4 && b[4] > 0.4 : true))
      .map(([, w]) => w);
    return close.length ? close.slice(0, 2).join(" and ") : null;
  }
  function reasonFor(c, seed, cos) {
    if (seed && cos >= 0.3) {
      const nm = seed.name || session.byUri.get(seed.uri)?.name;
      if (nm) {
        if (seed.user) return `Close to “${nm}”, which you added`;
        if (seed.chosen) return seed.uri ? `Close to “${nm}”, which you asked for` : `Fits ${nm}, as you asked`;
        if (seed.hearted) return `Sounds like “${nm}”, which you liked`;
        if (seed.replay) return `Sounds like “${nm}”, which you replayed`;
        if (seed.first) return `Sounds like “${nm}”, the song you started with`;
        const shared = sharedTraits(c.rv, seed.v);
        return shared ? `Same ${shared} as “${nm}”` : `A similar sound to “${nm}”`;
      }
    }
    if (session.journey) return `A step towards ${session.journey.target}`;
    if (session.langPref && c.lang === session.langPref) return `In ${LANG_NAMES[c.lang]}, as you asked`;
    const m = c.rv && rankMoods(c.rv)[0]?.m.name;
    return m ? `Fits ${m}` : null;
  }

  // How big a jump in energy, tempo and loudness two songs are (for smooth transitions)
  const jump = (a, b) => (a && b ? Math.sqrt(1.5 * (a[0] - b[0]) ** 2 + (a[3] - b[3]) ** 2 + 0.5 * (a[7] - b[7]) ** 2) : 0);

  function rankRemaining(pickNext) {
    const now = nowPlayingUri();
    const { prof, bestSeed, list } = scoreAll();
    list.sort((a, b) => b.s - a.s);
    session.scores = new Map(list.map((c, i) => [c.u, c]));

    // Next song: the top pick, or an exploration pick (10% random baseline / probing after a mood change)
    let first = null;
    const keep = session.nextPick && list.find((c) => c.u === session.nextPick.u);
    if (!pickNext && keep) (first = keep), (first.src = session.nextPick.src);
    else if (session.probe > 0 && list.length > 3) {
      // Mood just changed: try a clearly different sound from what you skipped and from earlier probes
      const avoid = [...session.skipped.slice(-3).map((e) => z(e.v)), ...session.probes.map((u) => vecOf(u) && z(vecOf(u))).filter(Boolean)];
      let best = null, bestVal = -Infinity;
      for (const c of list.slice(0, Math.ceil(list.length * 0.7))) {
        if (!c.zv) continue;
        const far = avoid.length ? Math.min(...avoid.map((a) => 1 - cosine(c.zv, a))) : 1;
        const val = far + 0.5 * c.raw;
        if (val > bestVal) (bestVal = val), (best = c);
      }
      first = best || list[0];
      first.src = "probe";
      session.probe--;
      session.probes.push(first.u);
    } else if (Math.random() < CFG.explore && list.length > 2 && session.heard >= 5 && !session.shifted) {
      first = list[Math.floor(Math.random() * list.length)];
      first.src = "random"; // baseline: lets the stats compare Radar against plain shuffle
    } else if (list.length) {
      // Thompson sampling: rank by weights drawn from what it currently believes
      const w = sampleWeights();
      let best = list[0], bestVal = -Infinity;
      const nowArtist = session.byUri.get(now)?.artists[0]?.name?.toLowerCase();
      for (const c of list) {
        const val = predictLogit(c.A, c.b, w) + c.bonus - (c.artist && c.artist === nowArtist ? 0.8 : 0); // not the same artist twice in a row
        if (val > bestVal) (bestVal = val), (best = c);
      }
      first = best;
      first.src = "radar";
    }
    if (first) session.nextPick = { u: first.u, src: first.src || "radar" };

    // The rest: diversity + smooth transitions for the next 40 slots
    const rest = list.filter((c) => c !== first);
    const head = rest.slice(0, 40), tail = rest.slice(40);
    const out = first ? [first] : [];
    let prev = first || { zv: vecOf(now) && z(vecOf(now)), rv: vecOf(now), artist: session.byUri.get(now)?.artists[0]?.name?.toLowerCase() };
    const recentArtists = [session.byUri.get(now)?.artists[0]?.name?.toLowerCase()].filter(Boolean);
    while (head.length) {
      let bi = 0, bv = -Infinity;
      head.forEach((c, i) => {
        let val = c.s;
        // Scores are on the log-odds scale (about 5× the old 0..1 scale), so these penalties are scaled to match
        if (c.zv && prev.zv) val -= Math.max(0, cosine(c.zv, prev.zv) - 0.9) * 7.5; // near-duplicate
        if (c.artist && c.artist === prev.artist) val -= 0.8; // same artist twice in a row
        else if (c.artist && recentArtists.includes(c.artist)) val -= 0.35; // same artist again within 3 songs
        if (!session.shifted) val -= 5 * CFG.smooth * Math.max(0, jump(c.rv, prev.rv) - 0.25); // big jump in energy/tempo/loudness (not while the mood is changing)
        if (val > bv) (bv = val), (bi = i);
      });
      prev = head.splice(bi, 1)[0];
      recentArtists.push(prev.artist);
      if (recentArtists.length > 3) recentArtists.shift();
      out.push(prev);
    }
    const ranked = [...out, ...tail];

    // Explainable "Up next": a coarse label (Strong / Good / Exploring) instead of a precise-looking percentage, and one
    // specific reason taken from your strongest signal for it (a song you added > liked > replayed > the first song > sound)
    const cal = calibration();
    // Before there's enough data for real odds: how close it sounds compared with everything else it could play
    const sounds = list.map((c) => c.p.sound).sort((a, b) => b - a);
    const soundRank = (c) => (sounds.length > 1 ? sounds.findIndex((x) => x <= c.p.sound) / (sounds.length - 1) : 0);
    session.upNext = ranked.slice(0, 5).map((c, i) => {
      const t = session.byUri.get(c.u);
      const keep = cal ? keepChance(cal, c.raw) : null;
      let label = keep != null
        ? keep >= cal.overall + 0.07 ? "Strong" : keep <= cal.overall - 0.07 ? "Exploring" : "Good"
        : !prof ? "Good" : soundRank(c) <= 0.15 ? "Strong" : soundRank(c) <= 0.5 ? "Good" : "Exploring";
      const item = {
        uri: c.u,
        name: t?.name || "Unknown song",
        artist: t?.artists?.map((a) => a.name).filter(Boolean).join(", ") || "",
        tag: c.origin === "artist" ? "More from this artist" : c.origin === "discover" ? "New find" : null,
        outside: c.origin !== "playlist",
        lang: settings.otherLangs && c.lang && !(usualLangs().usual.has(c.lang)) ? LANG_NAMES[c.lang] : session.langPref && c.lang === session.langPref ? LANG_NAMES[c.lang] : null,
        label, keep,
        why: null,
      };
      if (i === 0 && session.nextPick.src === "random") return { ...item, label: "Exploring", why: "Random pick, to compare against shuffle" };
      if (i === 0 && session.nextPick.src === "probe") return { ...item, label: "Exploring", why: "Trying a different sound" };
      const bs = bestSeed.get(c.u);
      item.why = reasonFor(c, bs?.[1], bs?.[0]);
      return item;
    });
    // For the hints: how many of the next 20 come from outside the playlist, and how many songs are left in this mood
    session.outsideNext = ranked.slice(0, 20).filter((c) => c.origin !== "playlist").length;
    session.moodPool = session.mood ? list.filter((c) => c.rv && rankMoods(c.rv)[0]?.m.name === session.mood).length : null;
    return ranked.map((c) => c.u);
  }

  let requeueTimer = null, lastRequeue = 0, requeuePickNext = false;
  function scheduleRequeue(delay = 400, minGap = 0, pickNext = false) {
    if (!session) return;
    requeuePickNext = requeuePickNext || pickNext;
    clearTimeout(requeueTimer);
    const wait = Math.max(delay, lastRequeue + minGap - Date.now());
    requeueTimer = setTimeout(() => requeue().catch((e) => console.warn("[Mood Radar] requeue failed", e)), wait);
  }

  async function requeue(why = null) {
    if (!session) return;
    const q = Spicetify.Platform.PlayerAPI?._queue;
    if (!q?._client?.setQueue || !q?._queue) {
      console.warn("[Mood Radar] queue internals not available");
      return;
    }
    lastRequeue = Date.now();
    const pick = requeuePickNext;
    requeuePickNext = false;
    const order = rankRemaining(pick).slice(0, 400);
    const current = q._queue;
    const userQueued = (current.nextTracks || []).filter((t) => t.provider === "queue"); // songs you added yourself stay first
    userQueued.forEach((t) => t.contextTrack?.uri && session.userQueued.add(t.contextTrack.uri));
    const nextTracks = [...userQueued, ...[...order, "spotify:delimiter"].map(queueItem)];
    // How many of the next 10 changed place, so the panel can say what moved
    const before = (current.nextTracks || []).filter((t) => t.provider !== "queue").map((t) => t.contextTrack?.uri).slice(0, 10);
    const moved = before.length ? order.slice(0, 10).filter((u, i) => before[i] !== u).length : 0;
    if (moved && why) session.lastMove = { n: moved, at: Date.now(), why }; // only shown for changes you asked for
    await q._client.setQueue({ nextTracks, prevTracks: current.prevTracks, queueRevision: current.queueRevision });
    console.log("[Mood Radar] queue re-ranked", { mood: moodName(session.centroid), upNext: session.upNext.map((x) => x.name) });
    renderPill();
  }

  let featTimer = null;
  function onFeatureArrived() {
    if (!session) return;
    clearTimeout(featTimer);
    featTimer = setTimeout(() => {
      if (!session) return;
      if (!session.centroid) {
        session.centroid = rawCentre();
        if (session.centroid) updateMood(false);
      }
      scheduleRequeue(0, 10000);
    }, 1500);
  }

  // ---------- Learning from what you do ----------
  // Signal: finished +1 · heard most +0.4 · skipped after 30 s −0.3 · skipped in 10–30 s −0.6 · skipped in < 10 s −1
  //         liked (♥) while playing → at least +1.5 · replayed → +0.8 · fast skipping while browsing → ignored
  // Long-term learning can be switched off for a session, or for single songs (right-click → don't learn from this song).
  // The current session still follows what you do; only the memory that carries over is left alone.
  const keepsMemory = (uri) => !session?.noLearn && !ignored[idOf(uri)];

  function learn(uri, sig, meta = {}) {
    const t = session.byUri.get(uri);
    if (!t) return;
    const pick = meta.score;
    const persist = keepsMemory(uri);
    // Log every real decision, with the score parts it had, so accuracy can be measured
    // pred = what it expected BEFORE seeing this outcome, so accuracy measured on it is honest
    if (persist) {
      log.push({
        t: Date.now(), id: idOf(uri), src: meta.src || "radar", sig: r3(sig), slot: slotOf(),
        pred: pick ? r3(sigmoid(predictLogit(pick.A, pick.b))) : null, A: pick ? r3(pick.A) : null, b: pick ? pick.b : null,
        why: meta.why || null, o: t.origin || "playlist", lv: settings.level, lang: langOf(t), xl: settings.otherLangs ? 1 : 0,
        md: session.mood || null, nm: (t.name || "").slice(0, 60), ar: (t.artists[0]?.name || "").slice(0, 40),
      });
      if (log.length > 4000) log = log.slice(-4000);
      saveJSON(KEYS.log, log);
    }
    if (sig === 0) return;
    session.events.push({ t: Date.now(), sig, name: t.name, artist: t.artists[0]?.name || "", why: meta.why || meta.src || null, v: vecOf(uri) });
    if (session.events.length > 40) session.events.shift();

    // Learn from it (only clear outcomes; confidence = how strong the signal was)
    if (persist && pick && Math.abs(sig) >= 0.3) updateModel(pick.A, pick.b, sig > 0 ? 1 : 0, Math.min(Math.abs(sig), 1.5));
    const ak = t.artists[0]?.name?.toLowerCase();
    if (sig >= 1) (session.lastFinArtist = ak), (session.lastFinUri = uri);
    if (sig <= -0.6) session.lastSkipArtist = ak;
    session.skipRate = 0.6 * session.skipRate + 0.4 * (sig < 0 ? 1 : 0);

    session.heard++;
    const v = vecOf(uri);
    if (v) {
      if (sig > 0) session.liked.push({ uri, v, w: Math.min(sig, 1.5), name: t.name, hearted: meta.why === "liked", replay: meta.src === "replay" });
      else session.skipped.push({ uri, v, w: -sig });
      if (session.liked.length > 25) session.liked.shift();
      if (session.skipped.length > 15) session.skipped.shift();
      if (sig >= 1 && persist) slotUpdate(v);
    }
    if (sig >= 1 && session.liked.filter((e) => e.w >= 1).length % 3 === 0) radioFrom(uri);
    if (persist) {
      recordTaste(t, sig);
      memAdd(idOf(uri), sig);
    }
    if (sig <= -0.6) {
      for (const a of t.artists) {
        const k = a.name?.toLowerCase();
        if (k) session.artistSkips.set(k, (session.artistSkips.get(k) || 0) + 1);
      }
    }

    // Mood change: 3 real skips in a row → stop trusting the old profile and probe a few different sounds
    if (sig <= -0.6) session.skipStreak++;
    else if (sig > 0) session.skipStreak = 0;
    if (session.skipStreak >= 3) {
      session.skipStreak = 0;
      session.shifted = true; // searching for the new mood
      session.shiftWhy = "skips";
      session.seedDropped = true; // the first song no longer describes how you feel
      session.liked = [];
      session.probe = CFG.probes;
      session.probes = [];
      notify("Seems your mood changed. Trying a few different sounds to find it.");
    }
    if (sig > 0 && session.probe === 0 && session.shifted && session.liked.length >= 2) session.shifted = false; // found it

    session.centroid = rawCentre() || session.centroid;
    if (v) {
      session.history.push({ v, sig, name: t.name });
      if (session.history.length > 30) session.history.shift();
    }
    if (session.centroid) {
      session.path.push(session.centroid.slice(0, 2));
      if (session.path.length > 12) session.path.shift();
    }
    updateMood(true);
  }

  // ---------- Songs you add to the queue ----------
  // A song you queue yourself always plays before Mood Radar's picks (they wait until it ends), and it's read as a
  // strong sign of the mood you're in: the songs after it are re-picked to match its sound.
  const STEER_W = 2.5; // vs 1 for a song you finished
  const queuedName = (t) => {
    const md = t?.contextTrack?.metadata || t?.metadata || {};
    return { name: md.title || md.name || null, artist: md.artist_name || md.album_artist_name || "" };
  };
  function isUserQueuedNow() {
    const d = Spicetify.Player.data || {};
    const md = d.item?.metadata || {};
    return d.item?.provider === "queue" || md.is_queued === "true";
  }
  function scanUserQueue() {
    if (!session) return;
    const q = Spicetify.Platform.PlayerAPI?._queue?._queue;
    const items = (q?.nextTracks || []).filter((t) => t.provider === "queue" && t.contextTrack?.uri);
    const list = items.map((t) => ({ uri: t.contextTrack.uri, ...queuedName(t) }));
    const changed = list.map((x) => x.uri).join() !== session.userQueue.map((x) => x.uri).join();
    session.userQueue = list;
    for (const x of list) {
      session.userQueued.add(x.uri);
      if (!session.steered.has(x.uri)) steerTo(x.uri, x);
    }
    if (changed) renderPill();
  }
  async function steerTo(uri, info = {}) {
    if (!session || session.steered.has(uri)) return;
    session.steered.add(uri);
    session.userQueued.add(uri);
    if (session.byUri.has(uri)) session.played.add(uri); // it's yours to play now, so Mood Radar won't queue it again
    const s0 = session;
    let v = vecOf(uri);
    if (!v && !featBroken) {
      try {
        v = await fetchFeature(idOf(uri));
        if (v) (featCache[idOf(uri)] = v), saveJSON(KEYS.feat, featCache, 2000);
      } catch (_) {}
    }
    if (session !== s0) return;
    const name = info.name || session.byUri.get(uri)?.name || "your pick";
    session.steer = { uri, name, at: Date.now() };
    if (!v) {
      scheduleRequeue(300, 0, true); // no sound data: it still plays first, the picks after it just don't change
      return;
    }
    // Strong mood change: the old picture fades, your pick leads
    const before = session.mood;
    const beforeSteer = snap();
    session.liked.forEach((e) => (e.w *= 0.25));
    session.liked = session.liked.filter((e) => e.w >= 0.15);
    session.liked.push({ uri, v, w: STEER_W, user: true, name });
    if (session.journey) session.journey = null; // you took over the direction
    if (session.liked.length > 25) session.liked.shift();
    session.skipped.forEach((e) => (e.w *= 0.4));
    session.seedDropped = true;
    session.shifted = false;
    session.probe = 0;
    session.skipStreak = 0;
    session.centroid = rawCentre() || session.centroid;
    if (session.centroid) {
      session.path.push(session.centroid.slice(0, 2));
      if (session.path.length > 12) session.path.shift();
    }
    session.history.push({ v, sig: 1, name });
    if (session.history.length > 30) session.history.shift();
    if (keepsMemory(uri)) {
      log.push({ t: Date.now(), id: idOf(uri), src: "user", sig: 1, slot: slotOf(), pred: null, A: null, b: null, why: "queued", o: "user", lv: settings.level, md: null, nm: name.slice(0, 60), ar: (info.artist || "").slice(0, 40) });
      saveJSON(KEYS.log, log);
    }
    session.events.push({ t: Date.now(), sig: 1, name, artist: info.artist || "", why: "added", v });
    updateMood(false, true);
    const undoSnap = beforeSteer;
    notify(before && session.mood && before !== session.mood
      ? `Following “${name}”: ${before} → ${session.mood}`
      : `Songs after “${name}” will match it`, { undo: () => restoreSnap(undoSnap, `Stopped following “${name}”`) });
    scheduleRequeue(300, 0, true);
  }
  // You skipped your own pick quickly: you changed your mind, so it stops steering
  function unsteer(uri) {
    const n = session.liked.length;
    session.liked = session.liked.filter((e) => !(e.user && e.uri === uri));
    if (session.liked.length === n) return;
    session.centroid = rawCentre() || session.centroid;
    if (session.steer?.uri === uri) session.steer = null;
    updateMood(true);
  }

  // ---------- Your corrections ----------
  // Every correction changes Up next straight away and can be undone.
  function snap() {
    const s = session;
    return {
      s, liked: s.liked.map((e) => ({ ...e })), skipped: s.skipped.map((e) => ({ ...e })), hidden: new Set(s.hidden),
      nudge: s.nudge && { ...s.nudge }, journey: s.journey && { ...s.journey }, centroid: s.centroid && s.centroid.slice(),
      seedDropped: s.seedDropped, shifted: s.shifted, shiftWhy: s.shiftWhy, mood: s.mood, confirmedMood: s.confirmedMood, title: s.title,
      langPref: s.langPref, artistBoost: s.artistBoost, goalMode: s.goalMode, steer: s.steer, otherLangs: settings.otherLangs,
    };
  }
  function restoreSnap(x, msg) {
    if (!session || session !== x.s) return;
    const { s, otherLangs, ...rest } = x;
    Object.assign(session, rest, { hidden: new Set(rest.hidden) });
    settings.otherLangs = otherLangs;
    saveSettings();
    scheduleRequeue(0, 0, true);
    if (msg) notify(msg, { quiet: true });
    renderPill();
  }
  // Run a change to the session, re-pick Up next, and offer an undo
  function correct(msg, fn, extraUndo) {
    if (!session) return;
    const before = snap();
    const beforeUp = (session.upNext || []).map((x) => x.uri).join();
    fn();
    session.centroid = session.centroid || rawCentre();
    renderPill();
    requeueNow().then(() => {
      const after = (session?.upNext || []).map((x) => x.uri).join();
      const changed = beforeUp && after !== beforeUp;
      notify(changed ? msg : `${msg} (Up next already fit)`, { undo: () => (extraUndo?.(), restoreSnap(before, "Undone")) });
    });
  }
  async function requeueNow() {
    clearTimeout(requeueTimer);
    requeuePickNext = true;
    try {
      await requeue("because you asked");
    } catch (e) {
      console.warn("[Mood Radar] requeue failed", e);
    }
  }
  const trackName = (uri) => session?.byUri.get(uri)?.name || lib?.trackInfo?.get(uri)?.name || "this song";

  // "Not this mood": the song is fine, just wrong for right now. Its sound counts against the current mood.
  function notThisMood(uri) {
    const t = session?.byUri.get(uri);
    if (!t) return;
    correct(`“${t.name}” won't come up in this mood`, () => {
      session.hidden.add(uri);
      const v = vecOf(uri);
      if (v) session.skipped.push({ uri, v, w: 1 });
      if (session.skipped.length > 15) session.skipped.shift();
      if (session.nextPick?.u === uri) session.nextPick = null;
    });
  }
  // "Not for me": hidden for 30 days everywhere, and remembered as a song you don't want
  function notForMe(uri) {
    const t = session?.byUri.get(uri);
    if (!t) return;
    const key = songKey(t), id = idOf(uri), oldMem = songMem[id] ? songMem[id].slice() : null;
    muted[key] = { name: t.name, artist: t.artists[0]?.name || "", at: Date.now(), until: Date.now() + 30 * DAY };
    saveJSON(KEYS.muted, muted, 0);
    if (keepsMemory(uri)) memAdd(id, -1);
    // undoing also has to bring back the stored dislike
    correct(`Hid “${t.name}” for 30 days`, () => {
      if (session.nextPick?.u === uri) session.nextPick = null;
    }, () => {
      delete muted[key];
      saveJSON(KEYS.muted, muted, 0);
      if (oldMem) songMem[id] = oldMem;
      else delete songMem[id];
      saveJSON(KEYS.songs, songMem);
    });
  }
  function muteArtist(name, days = 7) {
    if (!name || !session) return;
    const k = "a:" + name.toLowerCase();
    muted[k] = { name, artist: name, at: Date.now(), until: Date.now() + days * DAY, artistOnly: true };
    saveJSON(KEYS.muted, muted, 0);
    correct(`Less ${name} for ${days} days`, () => {
      if (session.artistBoost === name.toLowerCase()) session.artistBoost = null;
    }, () => {
      delete muted[k];
      saveJSON(KEYS.muted, muted, 0);
    });
  }
  function unmute(key) {
    delete muted[key];
    saveJSON(KEYS.muted, muted, 0);
    if (session) scheduleRequeue(0, 0, true);
    renderPanel();
  }

  // Nudges: a push in one direction that fades over the next five songs
  const NUDGES = {
    up: { label: "More upbeat", done: "Picking more upbeat songs", d: { 0: 0.16, 1: 0.16, 2: 0.06, 3: 0.05 } },
    calm: { label: "Calmer", done: "Picking calmer songs", d: { 0: -0.2, 3: -0.08, 4: 0.1, 7: -0.12 } },
    bright: { label: "Brighter", done: "Picking brighter, happier songs", d: { 1: 0.22 } },
    dark: { label: "Darker", done: "Picking darker songs", d: { 1: -0.22 } },
  };
  function nudge(kind) {
    const n = NUDGES[kind];
    if (!n || !session) return;
    correct(n.done, () => {
      const d = new Array(D).fill(0);
      for (const [i, x] of Object.entries(n.d)) d[+i] = x;
      session.nudge = { kind, label: n.label, d, left: 5, total: 5 };
      session.journey = null;
      session.goalMode = "match";
    });
  }
  // "More like this": the song playing now leads, like a song you added yourself
  function moreLikeThis() {
    const now = nowPlayingUri();
    const v = vecOf(now);
    if (!session || !v) return notify("No sound data for this song yet.", { quiet: true });
    const name = Spicetify.Player.data?.item?.name || trackName(now);
    correct(`More like “${name}”`, () => {
      session.liked.forEach((e) => (e.w *= 0.5));
      session.liked.push({ uri: now, v, w: 2, name, chosen: true });
      if (session.liked.length > 25) session.liked.shift();
      session.seedDropped = true;
      session.shifted = false;
      session.journey = null;
      session.centroid = rawCentre() || session.centroid;
      updateMood(false, true);
    });
  }
  // "More of this mood" / "Less of this mood" on the "What it thinks" card
  function moreOfThis() {
    if (!session?.centroid) return;
    correct(`Staying with ${session.mood}`, () => {
      session.liked.push({ uri: null, v: session.centroid.slice(), w: 2, name: session.mood, chosen: true });
      if (session.liked.length > 25) session.liked.shift();
      session.shifted = false;
      session.nudge = null;
    });
  }
  function lessOfThis() {
    if (!session?.centroid) return;
    const mood = session.mood;
    correct(`Moving away from ${mood}`, () => {
      session.skipped.push({ uri: null, v: session.centroid.slice(), w: 1.5 });
      session.liked = session.liked.filter((e) => e.user);
      session.seedDropped = true;
      session.shifted = true;
      session.shiftWhy = "asked";
      session.nudge = null;
      session.journey = null;
    });
  }
  function setLangPref(code) {
    correct(code ? `Picking more ${LANG_NAMES[code] || code} songs` : "Any language again", () => (session.langPref = code));
  }
  function setArtistBoost(name) {
    correct(name ? `More ${name}` : "No artist preference", () => (session.artistBoost = name ? name.toLowerCase() : null));
  }

  // "Take me to…": start where you are and step through neighbouring moods to the one you picked (the iso principle
  // from music therapy: meet the mood first, then move it gradually)
  function startJourney(target) {
    if (!session || !MOOD_BY_NAME.has(target)) return;
    const from = (session.centroid || stats().mean).slice();
    const to = moodVector(target);
    const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const steps = dist < 0.08 ? 1 : Math.max(2, Math.min(4, Math.ceil(dist / 0.18)));
    correct(steps === 1 ? `Staying in ${target}` : `Heading to ${target} over about ${steps} songs`, () => {
      session.journey = { target, from, to, steps, i: 0, atTarget: 0 };
      session.goalMode = "to";
      session.nudge = null;
    });
  }
  function stopJourney() {
    if (!session) return;
    correct("Back to matching your mood", () => {
      session.journey = null;
      session.goalMode = "match";
    });
  }
  function advanceJourney() {
    const j = session?.journey;
    if (!j) return;
    if (j.i < j.steps - 1) j.i++;
    else j.atTarget++;
    // Don't hold a low-positivity mood forever: after 8 songs there, go back to following you
    const low = MOOD_BY_NAME.get(j.target)?.f.v <= 0.3;
    if (low && j.atTarget >= 8) {
      session.journey = null;
      session.goalMode = "match";
      notify(`You've been in ${j.target} for a while, so it's following your mood again.`, {
        action: { label: "Keep going", run: () => startJourney(j.target) },
      });
    }
  }
  const journeyPoint = (j) => {
    const k = Math.min(1, (j.i + 1) / j.steps);
    return j.from.map((x, i) => x + (j.to[i] - x) * k);
  };

  // Free text: "something calmer", "hindi", "sad", "no badshah", "more seedhe maut"
  const VIBE_MOODS = [
    [/\b(sad|cry|crying|heart ?broken|heartbreak|dard)\b/, "Heartbreak"], [/\b(melanchol|gloomy|rainy|blue)\w*/, "Melancholic"],
    [/\b(angry|rage|aggressive|furious)\b/, "Rage"], [/\b(gym|workout|hype|pump|beast)\b/, "Hype"], [/\b(party|club|dance|dancing)\b/, "Party"],
    [/\b(chill|relax|relaxed|calm down|sukoon)\b/, "Chill"], [/\b(focus|study|studying|coding|work)\b/, "Focus"],
    [/\b(love|romantic|romance|date)\b/, "Romantic"], [/\b(late ?night|midnight|night drive)\b/, "Late night"], [/\b(dream|dreamy|sleep|sleepy)\b/, "Dreamy"],
    [/\b(happy|feel ?good|good vibes|sunny)\b/, "Feel-good"], [/\b(rap|bars|gritty|street)\b/, "Gritty"], [/\b(groove|groovy|funky)\b/, "Groovy"],
    [/\b(swag|swagger|confident)\b/, "Swagger"], [/\b(intense|dark)\b/, "Intense"], [/\b(moody)\b/, "Moody"],
  ];
  const VIBE_LANGS = { hindi: "hi", urdu: "hi", punjabi: "pa", english: "en", tamil: "ta", telugu: "te", kannada: "kn", malayalam: "ml", bengali: "bn", gujarati: "gu", korean: "ko", spanish: "es", japanese: "ja" };
  function vibe(text) {
    const q = (text || "").toLowerCase().trim();
    if (!q || !session) return;
    const artists = new Map();
    for (const t of session.byUri.values()) for (const a of t.artists) if (a.name) artists.set(a.name.toLowerCase(), a.name);
    const findArtist = (s) => [...artists.keys()].find((k) => k.length > 2 && s.includes(k));
    let m;
    if ((m = q.match(/\b(?:no|less|not|without|skip)\b\s+(.+)/)) && findArtist(m[1])) return muteArtist(artists.get(findArtist(m[1])));
    if ((m = q.match(/\b(?:more|only|play)\b\s+(.+)/)) && findArtist(m[1])) return setArtistBoost(artists.get(findArtist(m[1])));
    for (const [word, code] of Object.entries(VIBE_LANGS)) if (q.includes(word)) return setLangPref(code);
    if (/\b(any language|all languages)\b/.test(q)) return setLangPref(null);
    if (/\b(upbeat|faster|energy|energetic|louder|pump it)\b/.test(q)) return nudge("up");
    if (/\b(calmer|slower|softer|quieter|less intense)\b/.test(q)) return nudge("calm");
    if (/\b(happier|brighter|positive)\b/.test(q)) return nudge("bright");
    if (/\b(darker|sadder)\b/.test(q)) return nudge("dark");
    for (const mood of MOODS) if (q.includes(mood.name.toLowerCase())) return startJourney(mood.name);
    for (const [re, mood] of VIBE_MOODS) if (re.test(q)) return startJourney(mood);
    notify("Didn't catch that. Try a mood (“chill”, “sad”), “more upbeat”, a language, or “no” plus an artist.", { quiet: true });
  }

  // Turn Mood Radar off and put the playlist's own order back from the song playing now
  async function restoreOrder(s = session) {
    if (!s) return;
    const q = Spicetify.Platform.PlayerAPI?._queue;
    if (settings.on) {
      settings.on = false;
      saveSettings();
      stopSession();
    }
    try {
      if (s.wasShuffled) {
        Spicetify.Player.setShuffle(true);
      } else if (q?._client?.setQueue && q._queue) {
        const now = nowPlayingUri();
        const list = s.playlistTracks.map((t) => t.uri);
        const i = list.indexOf(now);
        const rest = i >= 0 ? list.slice(i + 1) : list;
        const current = q._queue;
        const userQueued = (current.nextTracks || []).filter((t) => t.provider === "queue");
        await q._client.setQueue({ nextTracks: [...userQueued, ...[...rest, "spotify:delimiter"].map(queueItem)], prevTracks: current.prevTracks, queueRevision: current.queueRevision });
      }
      notify(s.wasShuffled ? "Shuffle is back on, as you had it." : "Playlist order restored from this song.", { important: true });
    } catch (e) {
      notify("Couldn't restore the order in this Spotify version.", { important: true, error: true });
    }
    renderPill();
    renderWidget();
  }

  // The mood label follows every song, but a change is only "confirmed" (named in the title, announced) once it has
  // held for two songs in a row, or straight away when you asked for it. Announcements come at most every 3 minutes.
  let lastMoodNote = 0;
  function updateMood(announce, force = false) {
    const name = moodName(session.centroid, session.mood);
    session.mood = name || session.mood;
    if (announce || force) {
      const st = session.moodStreak;
      session.moodStreak = st && st.name === session.mood ? { name: st.name, n: st.n + 1 } : { name: session.mood, n: 1 };
    }
    if (session.mood && session.mood !== session.confirmedMood && (force || !session.confirmedMood || session.moodStreak?.n >= 2)) {
      const old = session.confirmedMood;
      confirmMood(session.mood);
      if (old && announce && !force && Date.now() - lastMoodNote > 180000) {
        lastMoodNote = Date.now();
        notify(`Mood Radar: ${old} → ${session.mood}`, { quiet: true });
      }
      pulsePill();
    }
    renderPill();
  }
  // daylist-style title for the confirmed mood: "late-night melancholy friday"
  const MOOD_WORDS = {
    "Feel-good": "feel-good", Groovy: "groove", Party: "party", Hype: "hype", Swagger: "swagger", Rage: "rage", Intense: "intensity",
    Gritty: "grit", Moody: "moods", "Late night": "after-hours", Heartbreak: "heartbreak", Melancholic: "melancholy", Focus: "focus",
    Dreamy: "daydream", Romantic: "romance", Chill: "chill",
  };
  const SLOT_WORDS = { morning: "morning", afternoon: "afternoon", evening: "evening", night: "late-night" };
  function confirmMood(name) {
    session.confirmedMood = name;
    const d = new Date();
    const day = d.toLocaleDateString("en", { weekday: "long" }).toLowerCase();
    session.title = `${SLOT_WORDS[slotOf(d)]} ${MOOD_WORDS[name] || name.toLowerCase()} ${day}`;
  }
  // How sure it is: how clearly the top mood beats the next one, and how much listening it's based on
  function confidence() {
    if (!session?.centroid) return 0;
    const r = rankMoods(session.centroid);
    const margin = r.length > 1 ? clamp01((r[1].d - r[0].d) / 0.06) : 0;
    const evidence = clamp01((session.liked.reduce((a, e) => a + e.w, 0) + (session.seedDropped ? 0 : 1)) / 4);
    return 0.25 + 0.75 * Math.sqrt(margin * evidence);
  }
  const sureWord = (c) => (c >= 0.7 ? "Fairly sure" : c >= 0.45 ? "Somewhat sure" : "Not sure yet");

  // ---------- Measuring accuracy ----------
  // AUC: the chance that a song you finished was scored higher than a song you skipped (0.5 = coin flip, 1 = perfect)
  function auc(scored) {
    const pos = scored.filter((x) => x.y === 1).map((x) => x.s);
    const neg = scored.filter((x) => x.y === 0).map((x) => x.s);
    if (pos.length < 5 || neg.length < 5) return null;
    let wins = 0;
    for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
    return wins / (pos.length * neg.length);
  }
  const decisive = (e) => e.sig !== 0 && Math.abs(e.sig) >= 0.3;

  function metrics(days = 30) {
    const since = Date.now() - days * DAY;
    const recent = log.filter((e) => e.t >= since && e.sig !== 0);
    const group = (src) => {
      const g = recent.filter((e) => e.src === src);
      return { n: g.length, skip: g.length ? g.filter((e) => e.sig < 0).length / g.length : null, finish: g.length ? g.filter((e) => e.sig >= 1).length / g.length : null };
    };
    // Honest accuracy: each prediction was made before the song's outcome was learned
    const scored = recent.filter((e) => decisive(e) && e.pred != null).map((e) => ({ y: e.sig > 0 ? 1 : 0, s: e.pred }));
    return { radar: group("radar"), random: group("random"), probe: group("probe"), total: recent.length, auc: auc(scored), aucN: scored.length };
  }

  // ---------- Session lifecycle ----------
  async function startSession(quiet) {
    if (starting) return;
    const playlistUri = contextPlaylist();
    const seedUri = nowPlayingUri();
    if (!playlistUri || !seedUri) {
      session = null;
      renderPill();
      if (!quiet) notify("Mood Radar: play a song from a playlist or Liked Songs first.", { important: true });
      return;
    }
    starting = true;
    renderPill();
    try {
      const tracks = await loadTracks(playlistUri);
      if (!settings.on) return;
      const wasShuffled = !!Spicetify.Player.getShuffle?.();
      if (wasShuffled) {
        Spicetify.Player.setShuffle(false); // Spotify's shuffle would fight our order
        await sleep(600);
      }
      session = {
        playlistUri, seedUri,
        curIdx: lib ? lib.pls.findIndex((p) => p.uri === playlistUri) : -1,
        byUri: new Map(tracks.map((t) => [t.uri, t])),
        keys: new Set(tracks.map(songKey)),
        playlistTracks: tracks, radioSeeds: new Set(), expanding: false, expandToken: null,
        played: new Set([seedUri]), judged: new Set(), userQueued: new Set(), steered: new Set(), userQueue: [], steer: null,
        centroid: null, mood: null, heard: 0, liked: [], skipped: [], artistSkips: new Map(),
        featCount: 0, statsAt: -1, skipStreak: 0, shifted: false, probe: 0, probes: [], nextPick: null,
        current: { uri: seedUri, src: "seed", score: null },
        recentPlayedArtists: [],
        history: [], path: [], skipRate: 0.3, lastFinArtist: null, lastSkipArtist: null, lastFinUri: null,
        nameHint: null, wasShuffled,
        events: [], hidden: new Set(), nudge: null, journey: null, langPref: null, artistBoost: null, noLearn: false,
        confirmedMood: null, moodStreak: null, title: null, goalMode: "match", lastMove: null,
      };
      const plName = lib?.pls.find((p) => p.uri === playlistUri)?.name ||
        (playlistUri !== LIKED_URI ? (await Spicetify.Platform.PlaylistAPI.getMetadata?.(playlistUri).catch(() => null))?.name : null);
      session.nameHint = nameHintOf(plName);
      session.plName = plName || null;
      notePlay(seedUri);
      const seedA = session.byUri.get(seedUri)?.artists[0]?.name?.toLowerCase();
      if (seedA) session.recentPlayedArtists.push(seedA);
      session.centroid = rawCentre();
      session.mood = moodName(session.centroid);
      if (session.mood) confirmMood(session.mood);
      wantFeatures([seedUri], "first");
      wantFeatures(tracks.map((t) => t.uri));
      if (!lib || Date.now() - lib.builtAt > 6 * 3600000) buildLibrary();
      resetLangCaches();
      renderPill();
      await requeue();
      expandCandidates();
      const reach = settings.level === 1 ? `${tracks.length} songs` : settings.level === 2 ? `${tracks.length} songs plus more from their artists` : `${tracks.length} songs plus new finds from all of Spotify`;
      if (!quiet) notify(`Mood Radar is on for ${reach}. Skip what doesn't fit, it learns as you go.`, { important: true });
    } catch (e) {
      console.error("[Mood Radar] couldn't start", e);
      notify("Mood Radar couldn't read this playlist.", { important: true, error: true });
    } finally {
      starting = false;
      renderPill();
    }
  }

  function stopSession() {
    session = null;
    clearTimeout(requeueTimer);
    renderPill();
  }

  function toggle() {
    settings.on = !settings.on;
    saveSettings();
    if (settings.on) startSession(false);
    else {
      const s = session;
      stopSession();
      hidePanel();
      notify("Mood Radar is off. The queue stays as it is.", {
        important: true,
        action: s ? { label: "Restore playlist order", run: () => restoreOrder(s) } : null,
      });
    }
    renderWidget();
  }

  // What a song's ending says: finished (+1), skipped early (−1) … or just browsing (0)
  function outcomeOf(prev, gap) {
    const { pos, dur } = prev;
    const finished = dur > 0 && (pos >= dur - 15000 || pos / dur >= 0.8);
    let sig, why = null;
    if (gap < 2500 && pos < 2500) (sig = 0), (why = "browsing");
    else if (finished) sig = 1;
    else if (pos < 10000) sig = -1;
    else if (pos < 30000) sig = -0.6;
    else if (dur > 0 && pos / dur < 0.5) sig = -0.3;
    else sig = 0.4;
    return { sig, why, finished };
  }

  // Track how far into each song you got, and whether you liked it while it played
  let cur = { uri: null, pos: 0, dur: 0, likedAtStart: false }, last = null, lastChangeAt = 0, lastQueueScan = 0;
  Spicetify.Player.addEventListener("onprogress", () => {
    const uri = nowPlayingUri();
    if (uri !== cur.uri) {
      last = cur;
      cur = { uri, pos: 0, dur: 0, likedAtStart: false };
    }
    cur.pos = Spicetify.Player.getProgress?.() || 0;
    cur.dur = Spicetify.Player.getDuration?.() || cur.dur;
    if (session && settings.on && Date.now() - lastQueueScan > 1500) {
      lastQueueScan = Date.now();
      scanUserQueue();
    }
  });

  Spicetify.Player.addEventListener("songchange", async () => {
    const now = nowPlayingUri();
    const prev = cur.uri && cur.uri !== now ? cur : last;
    last = prev;
    const gap = Date.now() - lastChangeAt;
    lastChangeAt = Date.now();
    cur = { uri: now, pos: 0, dur: 0, likedAtStart: false };
    if (now) isLiked(now).then((l) => cur.uri === now && (cur.likedAtStart = l));
    if (!settings.on) {
      // Your own baseline: how often you skip with Mood Radar off (songs from playlists, not autoplay)
      if (prev?.uri && prev.uri !== now && prev.dur > 0 && prev.fromPlaylist) {
        const o = outcomeOf(prev, gap);
        if (o.sig !== 0 && Math.abs(o.sig) >= 0.3) {
          offStats.push({ t: Date.now(), s: o.sig < 0 ? 1 : 0 });
          if (offStats.length > 600) offStats = offStats.slice(-600);
          saveJSON(KEYS.off, offStats);
        }
      }
      cur.fromPlaylist = !!contextPlaylist() && !isAutoplay();
      return;
    }
    if (!now) return;
    if (!session) {
      if (!isAutoplay()) startSession(true);
      return;
    }

    if (prev?.uri && prev.uri !== now && session.byUri.has(prev.uri) && !session.judged.has(prev.uri)) {
      session.judged.add(prev.uri);
      session.played.add(prev.uri);
      let { sig, why, finished } = outcomeOf(prev, gap);
      const likedNow = await isLiked(prev.uri);
      if (likedNow && !prev.likedAtStart) {
        sig = Math.max(sig, 0) + (finished ? 1.5 : 1);
        why = "liked";
        lib?.liked.add(prev.uri);
      }
      if (!session) return;
      const info = session.current?.uri === prev.uri ? session.current : { src: "radar", score: null };
      learn(prev.uri, sig, { src: info.src, score: info.score, why });
    }

    if (!session) return;
    if (prev?.uri && prev.uri !== now && session.steered.has(prev.uri) && prev.dur > 0 && prev.pos / prev.dur < 0.3 && prev.pos < 45000) unsteer(prev.uri);
    if (session.userQueue.length) session.userQueue = session.userQueue.filter((x) => x.uri !== now);
    if (!session.byUri.has(now) && isUserQueuedNow()) session.userQueued.add(now);
    // Self-test stat: when the next pick came from outside the playlist, did Spotify actually play it?
    const np = session.nextPick && session.byUri.get(session.nextPick.u);
    if (np?.origin && gap > 2500) {
      session.outsideExpected = (session.outsideExpected || 0) + 1;
      if (now === session.nextPick.u) session.outsidePlayed = (session.outsidePlayed || 0) + 1;
    }
    // Remember how the new song was chosen and how it scored, so its outcome can be logged against that
    session.current = {
      uri: now,
      src: session.nextPick?.u === now ? session.nextPick.src : session.userQueued.has(now) ? "user" : "radar",
      score: session.scores?.get(now) || null,
    };
    if (!session.byUri.has(now)) {
      // Spotify sometimes plays a regional copy of a playlist song under another ID: treat it as the same song
      const item = Spicetify.Player.data?.item;
      const k = songKey({ uri: now, name: item?.name, artists: item?.artists });
      const same = k && [...session.byUri.values()].find((t) => songKey(t) === k);
      if (same) session.byUri.set(now, { ...same, uri: now });
    }
    if (!session.byUri.has(now) && !session.userQueued.has(now) && isAutoplay()) {
      // Spotify autoplay took over: don't follow it. Mood Radar picks up again when you play your playlist.
      session.autoplay = true;
      renderPill();
      return;
    }
    session.autoplay = false;
    if (session.userQueued.has(now)) {
      // Your own pick is playing: Mood Radar's next pick waits, and is re-chosen to match this song
      const item = Spicetify.Player.data?.item;
      if (!session.steered.has(now)) steerTo(now, { name: item?.name });
      else if (session.steer?.uri !== now && session.liked.some((e) => e.user && e.uri === now)) session.steer = { uri: now, name: item?.name || "your pick", at: Date.now() };
      if (!session.byUri.has(now)) {
        scheduleRequeue(400, 0, true);
        return;
      }
    }
    if (!session.byUri.has(now) && !session.userQueued.has(now)) {
      session = null; // you switched playlists: follow it, seeded by the new song
      startSession(true);
      return;
    }
    if (session.judged.has(now)) {
      // You went back to a song: replaying it is a strong "yes"
      session.judged.delete(now);
      learn(now, 0.8, { src: "replay", score: null, why: "replayed" });
    }
    session.played.add(now);
    notePlay(now);
    const nowA = session.byUri.get(now)?.artists[0]?.name?.toLowerCase();
    if (nowA) {
      session.recentPlayedArtists.push(nowA);
      if (session.recentPlayedArtists.length > 20) session.recentPlayedArtists.shift();
    }
    if (!(gap < 2500 && (prev?.pos || 0) < 2500)) {
      advanceJourney();
      if (session.nudge && --session.nudge.left <= 0) session.nudge = null;
    }
    if ([...session.byUri.keys()].every((u) => session.played.has(u))) {
      session.played = new Set([now]); // went through everything: start over
      session.judged = new Set();
    }
    scheduleRequeue(400, 0, true);
  });

  // ---------- Self-test (checks everything that only real Spotify can answer) ----------
  async function selfTest() {
    const now = nowPlayingUri();
    const t0 = Date.now();
    const out = [`Mood Radar self-test · Spotify ${Spicetify.Platform?.version || Spicetify.Platform?.PlatformData?.client_version_triple || "?"} · ${new Date().toISOString()}`];
    const check = async (name, fn) => {
      const t = Date.now();
      try {
        const msg = await fn();
        out.push(`✅ ${name}: ${msg} (${Date.now() - t} ms)`);
      } catch (e) {
        out.push(`❌ ${name}: ${String(e?.message || e).slice(0, 160)}`);
      }
    };
    const id = idOf(now);
    await check("Now playing", async () => {
      if (!now) throw new Error("nothing playing");
      return `${Spicetify.Player.data?.item?.name || now} · context ${contextPlaylist() || "not a playlist"}`;
    });
    await check("Playing from", async () => {
      const md = Spicetify.Player.data?.item?.metadata || {};
      const auto = Object.keys(md).filter((k) => /autoplay/i.test(k)).map((k) => `${k}=${md[k]}`).join(", ");
      return `${session?.plName || contextPlaylist() || "not a playlist"} · autoplay: ${isAutoplay() ? "yes" : "no"}${auto ? ` (${auto})` : ""} · context ${Spicetify.Player.data?.context?.uri || "?"}`;
    });
    await check("Audio features", async () => {
      const v = await fetchFeature(id);
      if (!v) throw new Error("no features returned");
      return `energy ${v[0]}, positivity ${v[1]}, speechiness ${v[5]}`;
    });
    await check("Queue control", async () => {
      const q = Spicetify.Platform.PlayerAPI?._queue;
      if (!q?._client?.setQueue || !q?._queue) throw new Error("setQueue not available");
      return `${(q._queue.nextTracks || []).length} songs in next-up`;
    });
    await check("Library index", async () => {
      if (!lib) await buildLibrary();
      if (!lib) throw new Error("couldn't read playlists");
      return `${lib.pls.length} playlists, ${lib.trackPl.size} songs`;
    });
    await check("Language guess", async () => {
      const u = usualLangs();
      const t = { uri: now, name: Spicetify.Player.data?.item?.name, artists: (Spicetify.Player.data?.item?.artists || []).map((a) => ({ name: a.name })) };
      return `this song: ${LANG_NAMES[langOf(t)] || "unknown"} · usual: ${u.shares.slice(0, 3).map(([l, sh]) => `${LANG_NAMES[l] || l} ${Math.round(sh * 100)}%`).join(", ") || "unknown"} (${u.known}/${u.total} songs detected)`;
    });
    const artistUri = Spicetify.Player.data?.item?.artists?.[0]?.uri;
    await check("Level 2 · artist songs", async () => {
      if (!artistUri) throw new Error("no artist on this song");
      artistCache.delete(artistUri);
      const o = await artistOverview(artistUri);
      if (!o.top.length) throw new Error("artist page returned no top songs");
      return `${o.top.length} top songs, ${o.related.length} related artists (e.g. ${o.top[0].name})`;
    });
    await check("Level 3 · song radio", async () => {
      const r = await songRadio(now);
      if (!r.length) throw new Error("radio returned no songs");
      return `${r.length} songs (e.g. ${r[0].name} – ${r[0].artists[0]?.name})`;
    });
    await check("Player bar button", async () => {
      if (!widget) throw new Error("not available in this Spotify version, so the floating pill stays on");
      if (!widget.element?.isConnected) throw new Error("created but not on screen");
      return "next to the heart";
    });
    await check("Right-click menu", async () => {
      if (!Spicetify.ContextMenu?.Item) throw new Error("not available in this Spotify version");
      return `${Object.keys(ignored).length} song(s) set to not learn from`;
    });
    await check("Outside songs actually play", async () => {
      if (!session?.outsideExpected) return "not measured yet: use level 2 or 3 for a few songs, then run this again";
      const ok = session.outsidePlayed || 0;
      if (ok < session.outsideExpected) throw new Error(`only ${ok} of ${session.outsideExpected} outside songs that were next actually played`);
      return `${ok} of ${session.outsideExpected} played as planned`;
    });
    out.push(`Session: ${session ? `level ${settings.level}, ${session.byUri.size} candidates (${[...session.byUri.values()].filter((t) => t.origin).length} from outside), ${session.heard} judged, mood ${session.mood || "?"}` : "not running"} · log ${log.length} entries · total ${Date.now() - t0} ms`);
    return out.join("\n");
  }

  // ---------- UI ----------
  // The radar is a mood wheel: each mood sits at its own angle and colour around the edge, and your current
  // sound is placed inside it by positivity (left→right) and energy (bottom→top).
  const IDLE_COLOR = "#8A8A8A";
  // Colour follows how music maps to colour for most people: energetic, positive moods are lighter and more saturated,
  // calm, negative moods darker and greyer (Palmer et al. 2013). Hue keeps each mood recognisable around the wheel.
  const accentOf = (mood) => {
    const m = MOOD_BY_NAME.get(mood);
    if (!m) return IDLE_COLOR;
    const e = m.f.e ?? 0.5, v = m.f.v ?? 0.5;
    return `hsl(${m.hue} ${Math.round(48 + 38 * e)}% ${Math.round(55 + 12 * v)}%)`;
  };
  const SLOT_TINT = { morning: 42, afternoon: 55, evening: 18, night: 235 };

  const CSS = `
  @property --mrd-accent { syntax:"<color>"; inherits:true; initial-value:${IDLE_COLOR}; }
  .mrd-pill, .mrd-panel, .mrd-toast, .mrd-modal {
    --mrd-accent:${IDLE_COLOR};
    --mrd-bg:var(--spice-main, #181818); --mrd-fg:var(--spice-text, #ffffff); --mrd-sub:var(--spice-subtext, #b3b3b3);
    --mrd-raised:color-mix(in srgb, var(--mrd-fg) 7%, var(--mrd-bg)); --mrd-raised2:color-mix(in srgb, var(--mrd-fg) 13%, var(--mrd-bg));
    --mrd-line:color-mix(in srgb, var(--mrd-fg) 8%, transparent); --mrd-faint:color-mix(in srgb, var(--mrd-fg) 45%, var(--mrd-bg));
    font-family:var(--encore-body-font-stack, var(--font-family, "SpotifyMixUI", "CircularSp", system-ui, sans-serif)); -webkit-font-smoothing:antialiased;
    transition:--mrd-accent .9s ease;
  }
  .mrd-pill { position:fixed; right:24px; bottom:166px; z-index:9999; display:flex; align-items:center; gap:9px; height:36px;
    padding:0 6px 0 8px; border-radius:999px; background:var(--mrd-raised); color:var(--mrd-fg); font-size:13px; font-weight:700;
    box-shadow:0 8px 24px rgba(0,0,0,.4), inset 0 0 0 1px var(--mrd-line); cursor:pointer; user-select:none;
    transition:--mrd-accent .9s ease, box-shadow .2s; }
  .mrd-pill:hover { box-shadow:0 8px 24px rgba(0,0,0,.4), inset 0 0 0 1px color-mix(in srgb, var(--mrd-accent) 55%, transparent); }
  .mrd-pill.hidden { display:none; }
  .mrd-pill:focus-visible, .mrd-panel :focus-visible, .mrd-toast :focus-visible, .mrd-modal :focus-visible { outline:2px solid var(--mrd-fg); outline-offset:2px; }
  .mrd-pill.off { padding:0 14px 0 8px; color:var(--mrd-sub); font-weight:600; }
  .mrd-pill.mrd-changed { animation:mrd-ring 1.1s ease-out; }
  @keyframes mrd-ring { 0% { box-shadow:0 8px 24px rgba(0,0,0,.4), 0 0 0 0 color-mix(in srgb, var(--mrd-accent) 70%, transparent); }
    100% { box-shadow:0 8px 24px rgba(0,0,0,.4), 0 0 0 14px transparent; } }
  .mrd-glyph { width:22px; height:22px; flex:none; }
  .mrd-pill .mrd-name { white-space:nowrap; }
  .mrd-badge { font-size:11px; font-weight:700; color:var(--mrd-accent); background:color-mix(in srgb, var(--mrd-accent) 16%, transparent); padding:3px 7px; border-radius:999px; white-space:nowrap; }
  .mrd-x { border:none; background:transparent; color:var(--mrd-sub); width:24px; height:24px; border-radius:50%; cursor:pointer; font-size:12px; line-height:1; }
  .mrd-x:hover { background:var(--mrd-line); color:var(--mrd-fg); }

  .mrd-panel { position:fixed; right:24px; bottom:212px; z-index:9999; width:372px; max-height:calc(100vh - 250px); overflow:auto;
    border-radius:16px; background:var(--mrd-bg); color:var(--mrd-fg); font-size:13px; line-height:1.45;
    box-shadow:0 24px 64px rgba(0,0,0,.6), inset 0 0 0 1px var(--mrd-line); scrollbar-width:thin; }
  .mrd-panel.nopill { bottom:100px; max-height:calc(100vh - 140px); }
  .mrd-hero { padding:16px 18px 16px; background:radial-gradient(120% 80% at 50% 0%, color-mix(in srgb, var(--mrd-accent) 22%, var(--mrd-bg)) 0%, var(--mrd-bg) 70%); position:relative; }
  .mrd-hero::before { content:""; position:absolute; inset:0; pointer-events:none; background:linear-gradient(180deg, hsl(var(--mrd-tint, 220) 80% 50% / .06), transparent 60%); }
  .mrd-scope { display:block; width:100%; height:auto; }
  .mrd-scope .zone-label { font-size:9.5px; font-weight:700; fill:var(--mrd-faint); }
  .mrd-scope .zone-label.here { fill:var(--mrd-accent); }
  .mrd-scope .zone-label.goal { fill:var(--mrd-fg); }
  .mrd-scope .axis { font-size:9px; fill:var(--mrd-faint); }
  .mrd-scope .me { transition:transform .7s cubic-bezier(.2,.8,.2,1); }
  .mrd-title { margin:8px 0 0; font-size:12px; font-weight:600; color:var(--mrd-sub); }
  .mrd-mood { margin:2px 0 0; font-size:30px; font-weight:800; letter-spacing:-.02em; line-height:1.05; color:var(--mrd-fg); }
  .mrd-mood small { display:block; margin-top:6px; font-size:13px; font-weight:500; letter-spacing:0; color:var(--mrd-sub); line-height:1.4; }
  .mrd-from { margin:10px 0 0; font-size:12px; font-weight:600; color:var(--mrd-fg); background:var(--mrd-line); border-radius:8px; padding:7px 10px; }
  .mrd-learn { margin:10px 0 0; display:grid; grid-template-columns:1fr auto; gap:6px 10px; align-items:center; font-size:12px; color:var(--mrd-sub); }
  .mrd-learn .bar { grid-column:1 / -1; height:4px; border-radius:2px; background:var(--mrd-line); overflow:hidden; }
  .mrd-learn .bar i { display:block; height:100%; background:var(--mrd-accent); border-radius:2px; }
  .mrd-status { margin:10px 0 0; display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:12.5px; color:var(--mrd-fg);
    background:color-mix(in srgb, var(--mrd-accent) 14%, var(--mrd-bg)); border-radius:8px; padding:6px 6px 6px 10px; }
  .mrd-status.enter { animation:mrd-rise .3s cubic-bezier(.2,.8,.2,1) both; }
  .mrd-link { border:none; background:none; color:var(--mrd-fg); font:inherit; font-weight:700; text-decoration:underline; text-underline-offset:2px; cursor:pointer; padding:4px 6px; border-radius:6px; white-space:nowrap; }
  .mrd-link:hover { background:var(--mrd-line); }
  .mrd-sec { padding:14px 18px; border-top:1px solid var(--mrd-line); }
  .mrd-sec h4 { margin:0 0 10px; font-size:14px; font-weight:700; color:var(--mrd-fg); }
  .mrd-sec h4 .sub, .mrd-panel summary .sub { font-weight:500; color:var(--mrd-sub); font-size:12px; margin-left:6px; }
  .mrd-seg { display:grid; grid-template-columns:repeat(var(--n, 3),1fr); gap:2px; background:var(--mrd-raised); padding:3px; border-radius:10px; }
  .mrd-seg button { border:none; background:none; color:var(--mrd-sub); padding:8px 4px; border-radius:8px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; }
  .mrd-seg button:hover { color:var(--mrd-fg); }
  .mrd-seg button.on { background:var(--mrd-raised2); color:var(--mrd-fg); box-shadow:inset 0 -2px 0 var(--mrd-accent); }
  .mrd-hint { margin:8px 0 0; color:var(--mrd-sub); font-size:12px; }
  .mrd-switch { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:12px; cursor:pointer; font-weight:700; }
  .mrd-switch span small { display:block; font-weight:500; color:var(--mrd-sub); font-size:11.5px; }
  .mrd-switch input { position:absolute; opacity:0; pointer-events:none; }
  .mrd-switch .track { width:34px; height:20px; border-radius:999px; background:var(--mrd-raised2); position:relative; flex:none; transition:background .2s; }
  .mrd-switch .track::after { content:""; position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background:var(--mrd-fg); transition:transform .2s; }
  .mrd-switch input:checked + .track { background:var(--mrd-accent); }
  .mrd-switch input:checked + .track::after { transform:translateX(14px); background:#fff; }
  .mrd-switch input:focus-visible + .track { outline:2px solid var(--mrd-fg); outline-offset:2px; }
  .mrd-switch input:disabled + .track { opacity:.4; }
  .mrd-langs, .mrd-chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .mrd-chip { font-size:11.5px; font-weight:600; color:var(--mrd-fg); background:var(--mrd-raised); padding:4px 9px; border-radius:999px; }
  .mrd-chips button { border:1px solid var(--mrd-line); background:var(--mrd-raised); color:var(--mrd-fg); border-radius:999px; padding:6px 11px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; }
  .mrd-chips button:hover { background:var(--mrd-raised2); }
  .mrd-chips button.active { background:color-mix(in srgb, var(--mrd-accent) 22%, var(--mrd-bg)); border-color:color-mix(in srgb, var(--mrd-accent) 50%, transparent); }
  .mrd-chips button .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; vertical-align:0; }
  .mrd-chips.moods { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; }
  .mrd-chips.moods button { padding:7px 6px; font-size:11.5px; text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .mrd-vibe { display:flex; gap:6px; margin-top:10px; }
  .mrd-vibe input { flex:1; min-width:0; background:var(--mrd-raised); border:1px solid var(--mrd-line); color:var(--mrd-fg); border-radius:8px; padding:7px 10px; font:inherit; font-size:12.5px; }
  .mrd-vibe input::placeholder { color:var(--mrd-sub); }
  .mrd-vibe button { border:none; background:var(--mrd-fg); color:var(--mrd-bg); border-radius:8px; padding:0 12px; font:inherit; font-size:12px; font-weight:700; cursor:pointer; }
  .mrd-journey { display:flex; align-items:center; gap:10px; margin-top:4px; }
  .mrd-journey .steps { display:flex; gap:4px; }
  .mrd-journey .steps i { width:18px; height:4px; border-radius:2px; background:var(--mrd-line); }
  .mrd-journey .steps i.done { background:var(--mrd-accent); }
  .mrd-journey p { margin:0; flex:1; font-size:12.5px; }
  .mrd-next { list-style:none; margin:0; padding:0; display:grid; gap:4px; }
  .mrd-next li { display:grid; grid-template-columns:1fr auto; gap:2px 12px; align-items:baseline; padding:7px 8px; margin:0 -8px; border-radius:8px; position:relative; }
  .mrd-next li:hover, .mrd-next li:focus-within { background:var(--mrd-raised); }
  .mrd-next .t { font-weight:700; color:var(--mrd-fg); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-next .a { grid-column:1; color:var(--mrd-sub); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-next .w { grid-column:1 / -1; color:var(--mrd-sub); font-size:12px; }
  .mrd-next .tags { grid-column:1 / -1; display:flex; gap:8px; margin-top:2px; }
  .mrd-next .tags span { font-size:11px; font-weight:700; color:var(--mrd-accent); }
  .mrd-label { grid-row:1; grid-column:2; justify-self:end; font-size:11px; font-weight:800; padding:2px 8px; border-radius:999px; white-space:nowrap; cursor:default; }
  .mrd-label.Strong { color:var(--mrd-bg); background:var(--mrd-accent); }
  .mrd-label.Good { color:var(--mrd-accent); background:color-mix(in srgb, var(--mrd-accent) 16%, transparent); }
  .mrd-label.Exploring { color:var(--mrd-sub); background:var(--mrd-line); }
  .mrd-label.Yours { color:var(--mrd-fg); background:var(--mrd-raised2); }
  .mrd-acts { grid-column:1 / -1; display:none; gap:6px; margin-top:6px; }
  .mrd-next li:hover .mrd-acts, .mrd-next li:focus-within .mrd-acts { display:flex; }
  .mrd-acts button { border:1px solid var(--mrd-line); background:var(--mrd-bg); color:var(--mrd-fg); border-radius:999px; padding:4px 10px; cursor:pointer; font:inherit; font-size:11.5px; font-weight:700; }
  .mrd-acts button:hover { background:var(--mrd-raised2); }
  .mrd-empty { color:var(--mrd-sub); font-size:12.5px; margin:0; }
  .mrd-card { background:var(--mrd-raised); border-radius:12px; padding:12px 14px; }
  .mrd-card ul { margin:6px 0 0; padding:0 0 0 16px; color:var(--mrd-fg); font-size:12.5px; }
  .mrd-card li { margin:2px 0; }
  .mrd-card li::marker { color:var(--mrd-accent); }
  .mrd-intro { margin:14px 18px 0; border:1px solid color-mix(in srgb, var(--mrd-accent) 40%, transparent); }
  .mrd-intro ol { margin:6px 0 10px; padding-left:18px; font-size:12.5px; }
  .mrd-muted { display:grid; gap:6px; margin-top:8px; }
  .mrd-muted div { display:flex; justify-content:space-between; align-items:center; gap:10px; font-size:12px; }
  .mrd-muted div span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-muted div small { color:var(--mrd-sub); }
  .mrd-panel details > summary { list-style:none; cursor:pointer; display:flex; justify-content:space-between; align-items:center; font-size:14px; font-weight:700; padding:2px 0; border-radius:6px; }
  .mrd-panel details > summary::-webkit-details-marker { display:none; }
  .mrd-panel details > summary:hover .ic::before, .mrd-panel details > summary:hover .ic::after { background:var(--mrd-fg); }
  .mrd-panel details.small > summary { font-size:12.5px; color:var(--mrd-sub); margin-top:10px; }
  .mrd-panel .ic { position:relative; width:12px; height:12px; flex:none; transition:transform .35s cubic-bezier(.2,.8,.2,1); }
  .mrd-panel .ic::before, .mrd-panel .ic::after { content:""; position:absolute; left:0; top:5px; width:12px; height:2px; border-radius:1px; background:var(--mrd-sub); transition:transform .35s cubic-bezier(.2,.8,.2,1), background .2s; }
  .mrd-panel .ic::after { transform:rotate(90deg); }
  .mrd-panel details[data-state="open"] > summary .ic { transform:rotate(180deg); }
  .mrd-panel details[data-state="open"] > summary .ic::after { transform:rotate(0deg); }
  .mrd-panel details.small[open] > summary .ic { transform:rotate(180deg); }
  .mrd-panel details.small[open] > summary .ic::after { transform:rotate(0deg); }
  .mrd-acc { overflow:hidden; }

  /* Panel rises out of the pill */
  .mrd-panel { transform-origin:85% 100%; }
  .mrd-panel.mrd-enter { animation:mrd-panel-in .32s cubic-bezier(.2,.8,.2,1) both; }
  .mrd-panel.mrd-leave { animation:mrd-panel-out .16s ease-in both; pointer-events:none; }
  @keyframes mrd-panel-in { from { opacity:0; transform:translateY(12px) scale(.96); } to { opacity:1; transform:none; } }
  @keyframes mrd-panel-out { to { opacity:0; transform:translateY(8px) scale(.98); } }
  .mrd-panel.mrd-enter .mrd-hero .mrd-scope { animation:mrd-scope-in .6s .05s cubic-bezier(.2,.8,.2,1) both; }
  @keyframes mrd-scope-in { from { opacity:0; transform:scale(.9) rotate(-12deg); } }
  .mrd-panel.mrd-enter .mrd-mood { animation:mrd-rise .45s .12s cubic-bezier(.2,.8,.2,1) both; }

  /* Things that appear one after another (--i set from JS) */
  @keyframes mrd-rise { from { opacity:0; transform:translateY(8px); } }
  .mrd-reveal > * { animation:mrd-rise .42s cubic-bezier(.2,.8,.2,1) both; animation-delay:calc(var(--i, 0) * 32ms + 60ms); }
  .mrd-reveal .bar i { animation:mrd-grow .8s cubic-bezier(.2,.8,.2,1) both; animation-delay:.18s; transform-origin:left center; }
  .mrd-reveal .bar.shuffle i { animation-delay:.3s; }
  @keyframes mrd-grow { from { transform:scaleX(0); } }
  .mrd-next li.mrd-new { animation:mrd-rise .38s cubic-bezier(.2,.8,.2,1) both; animation-delay:calc(var(--i, 0) * 55ms); }
  .mrd-seg button.on.just { animation:mrd-pop .32s cubic-bezier(.2,.8,.2,1.4); }
  @keyframes mrd-pop { from { transform:scale(.9); } }
  .mrd-mood.just { animation:mrd-rise .45s cubic-bezier(.2,.8,.2,1) both; }

  /* Live radar: a soft ping around your mood */
  .mrd-scope .pulse { transform-box:fill-box; transform-origin:center; animation:mrd-ping 2.6s ease-out infinite; }
  @keyframes mrd-ping { 0% { transform:scale(.6); opacity:.9; } 100% { transform:scale(2.2); opacity:0; } }
  .mrd-scope .route { stroke-dasharray:3 5; animation:mrd-march 1.4s linear infinite; }
  @keyframes mrd-march { to { stroke-dashoffset:-16; } }
  .mrd-vs { display:grid; grid-template-columns:auto 1fr auto; gap:8px 10px; align-items:center; margin-top:12px; font-size:12.5px; }
  .mrd-vs .bar { height:8px; border-radius:4px; background:var(--mrd-raised); overflow:hidden; }
  .mrd-vs .bar i { display:block; height:100%; background:var(--mrd-accent); border-radius:4px; }
  .mrd-vs .bar.shuffle i { background:var(--mrd-faint); }
  .mrd-vs b { font-variant-numeric:tabular-nums; }
  .mrd-kv { display:flex; justify-content:space-between; gap:10px; padding:4px 0; font-size:12.5px; color:var(--mrd-fg); }
  .mrd-kv span { color:color-mix(in srgb, var(--mrd-fg) 82%, var(--mrd-bg)); }
  .mrd-kv b { color:var(--mrd-fg); font-variant-numeric:tabular-nums; white-space:nowrap; }
  .mrd-kv b.mrd-w.pos { color:var(--mrd-accent); }
  .mrd-kv b.mrd-w.neg { color:#f3727f; }
  .mrd-kv b.mrd-w.zero { color:var(--mrd-faint); font-weight:600; }
  .mrd-small { color:var(--mrd-sub); font-size:11.5px; margin:6px 0 0; }
  .mrd-plain { font-size:12.5px; margin:8px 0 0; }
  .mrd-btns { display:flex; flex-wrap:wrap; gap:8px; margin-top:14px; }
  .mrd-btns button { border:none; background:var(--mrd-raised2); color:var(--mrd-fg); border-radius:999px; padding:8px 14px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; }
  .mrd-btns button:hover { filter:brightness(1.15); }
  .mrd-btns button.primary { background:var(--mrd-fg); color:var(--mrd-bg); }
  .mrd-btns button.armed { background:#e22134; color:#fff; }
  .mrd-test { white-space:pre-wrap; background:var(--mrd-raised); border-radius:10px; padding:10px; font:11px/1.5 ui-monospace, Menlo, monospace; margin:12px 0 0; color:var(--mrd-fg); }

  /* Toasts: one at a time, merged, with Undo when something changed */
  .mrd-toast { position:fixed; left:50%; bottom:104px; z-index:10000; transform:translateX(-50%); display:flex; align-items:center; gap:6px;
    max-width:min(560px, calc(100vw - 48px)); background:var(--mrd-raised2); color:var(--mrd-fg); border-radius:10px; padding:8px 8px 8px 14px;
    font-size:13px; font-weight:600; box-shadow:0 12px 32px rgba(0,0,0,.45), inset 3px 0 0 var(--mrd-accent); animation:mrd-toast-in .28s cubic-bezier(.2,.8,.2,1); }
  .mrd-toast.err { box-shadow:0 12px 32px rgba(0,0,0,.45), inset 3px 0 0 #e22134; }
  .mrd-toast span { padding-right:6px; }
  .mrd-toast.out { animation:mrd-toast-out .2s ease-in both; }
  @keyframes mrd-toast-in { from { opacity:0; transform:translate(-50%, 10px); } }
  @keyframes mrd-toast-out { to { opacity:0; transform:translate(-50%, 6px); } }

  /* Weekly mood receipt */
  .mrd-modal { color:var(--mrd-fg); }
  .mrd-receipt { width:min(380px, 100%); margin:0 auto; background:#f4f1ea; color:#1d1d1d; border-radius:6px; padding:22px 22px 18px;
    font:13px/1.5 ui-monospace, Menlo, Consolas, monospace; box-shadow:0 10px 30px rgba(0,0,0,.35); }
  .mrd-receipt h3 { margin:0; font:800 18px/1.2 var(--encore-body-font-stack, system-ui, sans-serif); text-align:center; }
  .mrd-receipt .rc-sub { text-align:center; color:#666; margin:4px 0 12px; font-size:12px; }
  .mrd-receipt hr { border:none; border-top:1px dashed #9a9a9a; margin:10px 0; }
  .mrd-receipt .rc-row { display:flex; justify-content:space-between; gap:10px; }
  .mrd-receipt .rc-row b { font-weight:700; }
  .mrd-receipt .rc-song { color:#555; font-size:11.5px; margin:-2px 0 6px 14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-receipt .rc-sw { display:inline-block; width:9px; height:9px; border-radius:2px; margin-right:6px; }
  .mrd-receipt .rc-foot { text-align:center; color:#666; font-size:11px; margin-top:10px; }
  .mrd-modal .mrd-btns { justify-content:center; }
  .mrd-modal .mrd-btns button { background:var(--spice-button, #1ed760); color:#000; }
  .mrd-modal .mrd-btns button.alt { background:var(--mrd-raised2); color:var(--mrd-fg); }

  @media (prefers-reduced-motion: reduce) {
    .mrd-panel, .mrd-panel *, .mrd-pill, .mrd-pill *, .mrd-toast { animation:none !important; transition:none !important; }
    .mrd-scope .pulse { display:none; }
  }`;
  const st = document.createElement("style");
  st.textContent = CSS;
  document.head.appendChild(st);

  // Place a sound (energy, positivity) inside a wheel of radius r around (cx, cy)
  function wheelXY(c, cx, cy, r) {
    let dx = (clamp01(c[1]) - 0.5) * 2, dy = (clamp01(c[0]) - 0.5) * 2;
    const len = Math.hypot(dx, dy);
    if (len > 0.92) (dx *= 0.92 / len), (dy *= 0.92 / len);
    return [cx + dx * r, cy - dy * r];
  }

  // Small wheel for the pill. The soft halo is wider when it's less sure.
  function glyphSVG(c, accent, conf = 1) {
    const [x, y] = c ? wheelXY(c, 11, 11, 9) : [11, 11];
    const halo = c ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(3.6 + 3.4 * (1 - conf)).toFixed(1)}" fill="${accent}" fill-opacity=".28"/>` : "";
    return `<svg class="mrd-glyph" viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="11" cy="11" r="10" fill="none" stroke="currentColor" stroke-opacity=".25" stroke-width="1.2"/>
      <circle cx="11" cy="11" r="5.5" fill="none" stroke="currentColor" stroke-opacity=".13" stroke-width="1"/>
      ${halo}<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="${accent}"/></svg>`;
  }

  // Big mood wheel for the panel
  function scopeSVG() {
    const W = 360, H = 300, cx = W / 2, cy = H / 2, R = 96;
    const c = session?.centroid;
    const mood = session?.mood;
    const accent = accentOf(mood);
    const goal = session?.journey?.target;
    const conf = confidence();
    const rad = (deg) => (deg * Math.PI) / 180;
    const pt = (deg, r) => [cx + Math.cos(rad(deg)) * r, cy - Math.sin(rad(deg)) * r];
    // coloured rim: one short arc per mood
    const rim = MOODS.map((m) => {
      const here = m.name === mood, isGoal = m.name === goal;
      const [x1, y1] = pt(m.angle - 9, R + 6), [x2, y2] = pt(m.angle + 9, R + 6);
      return `<path d="M${x1.toFixed(1)},${y1.toFixed(1)} A${R + 6},${R + 6} 0 0 0 ${x2.toFixed(1)},${y2.toFixed(1)}" stroke="${accentOf(m.name)}" stroke-width="${here || isGoal ? 5 : 3}" stroke-opacity="${here || isGoal ? 1 : 0.35}" stroke-linecap="round" fill="none"/>`;
    }).join("");
    const labels = MOODS.map((m) => {
      const here = m.name === mood, isGoal = m.name === goal;
      const [x, y] = pt(m.angle, R + 19);
      const cos = Math.cos(rad(m.angle));
      const anchor = cos > 0.1 ? "start" : cos < -0.1 ? "end" : "middle";
      return `<text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="${anchor}" class="zone-label${here ? " here" : isGoal ? " goal" : ""}">${m.name}</text>`;
    }).join("");
    const rings = [0.33, 0.66, 1].map((k) => `<circle cx="${cx}" cy="${cy}" r="${R * k}" fill="none" stroke="currentColor" stroke-opacity="${k === 1 ? 0.1 : 0.06}"/>`).join("") +
      `<line x1="${cx - R}" x2="${cx + R}" y1="${cy}" y2="${cy}" stroke="currentColor" stroke-opacity=".06"/><line y1="${cy - R}" y2="${cy + R}" x1="${cx}" x2="${cx}" stroke="currentColor" stroke-opacity=".06"/>`;
    const sector = mood && MOOD_BY_NAME.get(mood)
      ? (() => {
          const a = MOOD_BY_NAME.get(mood).angle;
          const [x1, y1] = pt(a - 11, R), [x2, y2] = pt(a + 11, R);
          return `<path d="M${cx},${cy} L${x1.toFixed(1)},${y1.toFixed(1)} A${R},${R} 0 0 0 ${x2.toFixed(1)},${y2.toFixed(1)} Z" fill="${accent}" fill-opacity=".12"/>`;
        })()
      : "";
    const hist = (session?.history || []).map((h, i, arr) => {
      const op = 0.35 + 0.65 * ((i + 1) / arr.length);
      const [x, y] = wheelXY(h.v, cx, cy, R);
      return h.sig > 0
        ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="${accent}" fill-opacity="${(op * 0.75).toFixed(2)}"><title>Finished: ${esc(h.name)}</title></circle>`
        : `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="none" stroke="currentColor" stroke-opacity="${(op * 0.6).toFixed(2)}" stroke-width="1.2"><title>Skipped: ${esc(h.name)}</title></circle>`;
    }).join("");
    const path = session?.path?.length > 1
      ? `<polyline points="${session.path.map((p) => wheelXY(p, cx, cy, R).map((n) => n.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="${accent}" stroke-opacity=".45" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`
      : "";
    // "Take me to…": a marching dotted route from where you started to the goal, with a dot per step
    const route = session?.journey
      ? (() => {
          const j = session.journey, ga = accentOf(j.target);
          const [x1, y1] = wheelXY(j.from, cx, cy, R), [x2, y2] = wheelXY(j.to, cx, cy, R);
          const stepsDots = [...Array(j.steps).keys()].map((k) => {
            const kk = (k + 1) / j.steps;
            const [x, y] = wheelXY(j.from.map((v, i) => v + (j.to[i] - v) * kk), cx, cy, R);
            return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${k === j.steps - 1 ? 5 : 3}" fill="${k <= j.i ? ga : "none"}" stroke="${ga}" stroke-width="1.5"/>`;
          }).join("");
          return `<line class="route" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${ga}" stroke-opacity=".8" stroke-width="1.6" stroke-linecap="round"/>${stepsDots}`;
        })()
      : "";
    const me = c
      ? (() => {
          const [x, y] = wheelXY(c, cx, cy, R);
          // halo: wider and fainter when it's less sure
          const hr = (11 + 13 * (1 - conf)).toFixed(1), ho = (0.1 + 0.12 * conf).toFixed(2);
          return `<g class="me" style="transform:translate(${x.toFixed(1)}px,${y.toFixed(1)}px)">
          <circle r="${hr}" fill="${accent}" fill-opacity="${ho}"/><circle class="pulse" r="10" fill="none" stroke="${accent}" stroke-opacity=".5"/>
          <circle r="6" fill="${accent}"/><circle r="6" fill="none" stroke="var(--mrd-bg)" stroke-width="2"/></g>`;
        })()
      : `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="currentColor" fill-opacity=".45" font-size="12">${session ? "Listening for your mood…" : "Play a playlist to start"}</text>`;
    return `<svg class="mrd-scope" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(mood ? `Mood wheel. Sounds ${mood}${goal ? `, heading to ${goal}` : ""}. ${sureWord(conf)}.` : "Mood not known yet")}">
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="currentColor" fill-opacity=".05"/>
      ${sector}${rings}${rim}${labels}${path}${hist}${route}${me}
      <text class="axis" x="${cx}" y="${cy - R + 13}" text-anchor="middle">energetic</text>
      <text class="axis" x="${cx}" y="${cy + R - 6}" text-anchor="middle">calm</text>
      <text class="axis" x="${cx + R - 6}" y="${cy - 4}" text-anchor="end">bright</text>
      <text class="axis" x="${cx - R + 6}" y="${cy - 4}">dark</text></svg>`;
  }

  // ---------- Toasts ----------
  // One at a time: a new message replaces the old one. Routine notes only show while the panel is closed, and
  // quiet mode keeps everything but important notes and undos in the panel.
  let toastEl = null, toastTimer = null, status = null, toastUndo = null;
  function notify(msg, opts = {}) {
    const undo = opts.undo || null, action = opts.action || null;
    toastUndo = undo;
    status = { msg, undo, action, at: Date.now() };
    const panelOpen = !!panel;
    const show = opts.important || opts.error || (undo && !panelOpen) || (!settings.quiet && !(opts.quiet && panelOpen));
    if (panel) renderPanel();
    if (!show) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement("div");
      toastEl.className = "mrd-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      document.body.appendChild(toastEl);
    } else {
      toastEl.classList.remove("out");
      toastEl.style.animation = "none";
      void toastEl.offsetWidth;
      toastEl.style.animation = "";
    }
    toastEl.style.setProperty("--mrd-accent", accentOf(session?.mood));
    toastEl.classList.toggle("err", !!opts.error);
    toastEl.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button class="mrd-link" data-t="undo">Undo</button>` : ""}${action ? `<button class="mrd-link" data-t="act">${esc(action.label)}</button>` : ""}<button class="mrd-x" data-t="close" aria-label="Dismiss">✕</button>`;
    const close = () => {
      clearTimeout(toastTimer);
      if (!toastEl) return;
      const el = toastEl;
      toastEl = null;
      if (reduceMotion()) return el.remove();
      el.classList.add("out");
      setTimeout(() => el.remove(), 200);
    };
    toastEl.onclick = (e) => {
      const t = e.target.closest("button")?.dataset.t;
      if (t === "undo") undo?.();
      if (t === "act") action?.run();
      if (t) {
        if (t !== "close") status = null;
        close();
      }
    };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(close, undo || action ? 9000 : 5000);
  }

  // ---------- Pill ----------
  const pill = document.createElement("div");
  pill.className = "mrd-pill";
  pill.tabIndex = 0;
  pill.setAttribute("role", "button");
  pill.onclick = (e) => {
    if (e.target.closest(".mrd-x") || !settings.on) toggle();
    else togglePanel();
  };
  pill.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") (e.preventDefault(), pill.click());
  };
  document.body.appendChild(pill);
  function pulsePill() {
    if (reduceMotion()) return;
    pill.classList.remove("mrd-changed");
    void pill.offsetWidth;
    pill.classList.add("mrd-changed");
    setTimeout(() => pill.classList.remove("mrd-changed"), 1200);
  }

  function moodLine() {
    if (!session) return starting ? "Reading playlist…" : "Waiting for a playlist";
    if (session.autoplay) return "Paused: Spotify autoplay";
    if (session.shifted) return "Finding your mood…";
    return session.mood || (featBroken ? "Learning from skips" : "Reading your mood…");
  }
  const learnedCount = () => log.filter(decisive).length;
  const shortcutText = () => (navigator.platform.includes("Mac") ? "⇧⌘Y" : "Ctrl+Shift+Y");

  function renderPill() {
    const on = settings.on;
    const accent = on ? accentOf(session?.mood) : IDLE_COLOR;
    pill.style.setProperty("--mrd-accent", accent);
    pill.classList.toggle("off", !on);
    pill.classList.toggle("hidden", !settings.pill && !!widget);
    renderWidget();
    if (!on) {
      pill.innerHTML = `${glyphSVG(null, "#5a5a5a")}<span class="mrd-name">Mood Radar</span>`;
      pill.title = `Turn on Mood Radar (${shortcutText()}): it learns your mood from what you skip and finish, and reorders what's next`;
      pill.setAttribute("aria-label", "Turn on Mood Radar");
      if (panel) renderPanel();
      return;
    }
    const n = learnedCount();
    const badges = [
      session?.journey ? `→ ${session.journey.target}` : null,
      session?.noLearn ? "Not learning" : null,
      n < 10 && session && !session.noLearn ? "Learning" : null,
      settings.level === 2 ? "+ artists" : settings.level === 3 ? "All Spotify" : null,
      settings.otherLangs ? "New languages" : session?.langPref ? LANG_NAMES[session.langPref] : null,
    ].filter(Boolean).slice(0, 2);
    pill.innerHTML = `${glyphSVG(session?.centroid, accent, confidence())}<span class="mrd-name">${esc(moodLine())}</span>${badges.map((b) => `<span class="mrd-badge">${esc(b)}</span>`).join("")}<button class="mrd-x" title="Turn Mood Radar off (${shortcutText()})" aria-label="Turn Mood Radar off">✕</button>`;
    pill.title = "Open Mood Radar";
    pill.setAttribute("aria-label", `Mood Radar: ${moodLine()}. Open details`);
    if (panel) renderPanel();
  }

  // ---------- Player bar button (Spicetify's own widget next to the heart) ----------
  let widget = null, widgetKey = "";
  function widgetIcon(accent, c) {
    const [x, y] = c ? wheelXY(c, 8, 8, 6.5) : [8, 8];
    return `<svg role="img" height="16" width="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-opacity=".7" stroke-width="1.3"/><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.1" fill="${accent}"/></svg>`;
  }
  try {
    if (Spicetify.Playbar?.Widget) {
      widget = new Spicetify.Playbar.Widget("Mood Radar", widgetIcon(IDLE_COLOR, null), () => (settings.on ? togglePanel() : toggle()), false, false, true);
      if (widget.element && !widget.element.querySelector("svg")) widget.element.innerHTML = widgetIcon(IDLE_COLOR, null);
    }
  } catch (e) {
    widget = null;
    console.warn("[Mood Radar] player bar button not available", e);
  }
  function renderWidget() {
    if (!widget) return;
    try {
      const on = settings.on;
      const accent = on ? accentOf(session?.mood) : "currentColor";
      const c = on ? session?.centroid : null;
      const key = accent + (c ? c[0].toFixed(2) + c[1].toFixed(2) : "");
      if (key !== widgetKey) {
        widgetKey = key;
        widget.icon = widgetIcon(accent, c);
        if (widget.element && !widget.element.querySelector("svg")) widget.element.innerHTML = widgetIcon(accent, c);
      }
      const label = on ? `Mood Radar: ${moodLine()}` : `Turn on Mood Radar (${shortcutText()})`;
      if (widget.label !== label) widget.label = label;
      widget.active = on;
    } catch (_) {}
  }

  // ---------- Panel ----------
  let panel = null;
  let lastTest = null;
  let statsOpen = false;
  const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  let firstRender = false, lastLevelShown = null, lastMoodShown = null, lastMeTransform = null, lastStatusAt = 0;
  let accBusy = false, renderPending = false;
  const openSmall = new Set(); // small <details> the user opened (kept open across re-renders)
  function hidePanel() {
    if (!panel) return;
    const old = panel;
    panel = null;
    if (reduceMotion()) return old.remove();
    old.classList.remove("mrd-enter");
    old.classList.add("mrd-leave");
    setTimeout(() => old.remove(), 170);
  }
  function togglePanel() {
    if (panel) return hidePanel();
    panel = document.createElement("div");
    panel.className = "mrd-panel mrd-enter";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Mood Radar");
    document.body.appendChild(panel);
    firstRender = true;
    lastMeTransform = null;
    renderPanel();
    setTimeout(() => panel?.classList.remove("mrd-enter"), 700);
  }

  // Count a number up from 0 (used when the stats open)
  function countUp(el) {
    const target = parseFloat(el.dataset.count);
    if (!isFinite(target)) return;
    const dec = +(el.dataset.dec || 0), pre = el.dataset.pre || "", suf = el.dataset.suf || "";
    const t0 = performance.now(), dur = 750;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      el.textContent = pre + (target * e).toFixed(dec) + suf;
      if (k < 1 && el.isConnected) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  function revealStats(inner) {
    if (reduceMotion()) return;
    [...inner.children].forEach((el, i) => el.style.setProperty("--i", i));
    inner.classList.remove("mrd-reveal");
    void inner.offsetWidth;
    inner.classList.add("mrd-reveal");
    inner.querySelectorAll("[data-count]").forEach(countUp);
  }
  // Smoothly open or close "How well it's working"
  function toggleStats(details) {
    const acc = details.querySelector(".mrd-acc"), inner = acc.firstElementChild;
    const opening = details.dataset.state !== "open";
    details.dataset.state = opening ? "open" : "closed";
    const isQueue = details.classList.contains("upnext");
    if (isQueue) {
      settings.upOpen = opening;
      saveSettings();
      renderPending = true; // refresh the summary line ("Next: …") once the animation ends
    } else statsOpen = opening;
    if (reduceMotion()) {
      details.open = opening;
      return;
    }
    accBusy = true;
    if (opening) {
      details.open = true;
      const h = acc.scrollHeight;
      if (!isQueue) revealStats(inner);
      acc.animate([{ height: "0px", opacity: 0.4 }, { height: h + "px", opacity: 1 }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" }).onfinish = done;
      if (!isQueue) setTimeout(() => panel?.scrollBy?.({ top: Math.min(h, 260), behavior: "smooth" }), 120);
    } else {
      const h = acc.scrollHeight;
      acc.animate([{ height: h + "px", opacity: 1 }, { height: "0px", opacity: 0 }], { duration: 260, easing: "cubic-bezier(.4,0,.2,1)" }).onfinish = () => {
        details.open = false;
        done();
      };
    }
    function done() {
      accBusy = false;
      if (renderPending) (renderPending = false), renderPanel();
    }
  }
  const pct = (x) => (x == null ? "–" : Math.round(x * 100) + "%");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));


  const LEVEL_HINTS = {
    1: "Only songs from the playlist you're playing.",
    2: "Adds popular songs by the artists in this playlist.",
    3: "Adds Spotify's song radio and related artists, so you hear things you haven't before.",
  };
  const VARIETY_HINTS = {
    1: "Sticks closer to your favourites, but still avoids repeating songs.",
    2: "Spreads artists out and keeps recent songs from coming back too soon.",
    3: "Pushes hard for artists and songs you haven't heard lately.",
  };
  const FEAT_NAMES = {
    library: "Shares your playlists", artist: "Artists you finish", song: "Songs you finish",
    sameFin: "Same artist as your last finished song", sameSkip: "Same artist as your last skip",
    plLast: "In a playlist with your last finished song", skipSong: "Favourite songs when you're skipping a lot",
    skipArtist: "Favourite artists when you're skipping a lot", earlySong: "Favourite songs at the start of a session",
  };
  // The same, as plain words for the summary sentence
  const FEAT_PLAIN = {
    library: "songs that share playlists with ones you finished", artist: "artists you usually finish", song: "songs you usually finish",
    sameFin: "staying with an artist you just finished", sameSkip: "the artist you just skipped",
    plLast: "songs from the same playlists as your last finish", skipSong: "your favourite songs when you're skipping",
    skipArtist: "your favourite artists when you're skipping", earlySong: "favourites at the start of a session",
  };
  const listWords = (a) => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
  function plainLearned() {
    if (model.n < 5) return "Too early to say. It starts from sensible defaults and adjusts after every song you finish or skip.";
    const w = BFEATS.map((k, i) => ({ k, m: model.m[i] }));
    const pos = w.filter((x) => x.m >= 0.15).sort((a, b) => b.m - a.m).slice(0, 3).map((x) => FEAT_PLAIN[x.k]);
    const neg = w.filter((x) => x.m <= -0.15).sort((a, b) => a.m - b.m).slice(0, 2).map((x) => FEAT_PLAIN[x.k]);
    return `${pos.length ? `It leans on ${listWords(pos)}.` : "Nothing stands out yet."}${neg.length ? ` It holds back ${listWords(neg)}.` : ""}`;
  }

  // "What it thinks": the current guess and the three strongest reasons for it, from your own listening only
  function thinkSignals() {
    if (!session) return [];
    const out = [];
    const ev = session.events.slice(-12);
    if (session.journey) out.push(`You asked to head to ${session.journey.target}`);
    if (session.steer && Date.now() - session.steer.at < 30 * 60000) out.push(`You added “${session.steer.name}” to the queue`);
    const chosen = [...session.liked].reverse().find((e) => e.chosen);
    if (chosen) out.push(chosen.uri ? `You asked for more like “${chosen.name}”` : `You asked to stay with ${chosen.name}`);
    const hearted = [...ev].reverse().find((e) => e.why === "liked");
    if (hearted) out.push(`You liked “${hearted.name}”`);
    const replay = [...ev].reverse().find((e) => e.why === "replay");
    if (replay) out.push(`You replayed “${replay.name}”`);
    const fins = new Map();
    for (const e of ev.slice(-8)) if (e.sig >= 1 && e.artist) fins.set(e.artist, (fins.get(e.artist) || 0) + 1);
    const topFin = [...fins].sort((a, b) => b[1] - a[1])[0];
    if (topFin && topFin[1] >= 2) out.push(`You finished ${topFin[1]} songs by ${topFin[0]}`);
    else {
      const lastFin = [...ev].reverse().find((e) => e.sig >= 1);
      if (lastFin) out.push(`You finished “${lastFin.name}”`);
    }
    const skips = ev.slice(-5).filter((e) => e.sig <= -0.6 && e.v);
    if (skips.length >= 2) {
      const moods = new Map();
      for (const e of skips) {
        const m = rankMoods(e.v)[0]?.m.name;
        if (m) moods.set(m, (moods.get(m) || 0) + 1);
      }
      const top = [...moods].sort((a, b) => b[1] - a[1])[0];
      out.push(top && top[1] >= 2 ? `You skipped ${top[1]} songs that sounded ${top[0]}` : `You skipped ${skips.length} of the last 5`);
    }
    if (!session.seedDropped) out.push(`You started with “${session.byUri.get(session.seedUri)?.name || "this song"}”`);
    const prior = slotPrior();
    if (prior) out.push(`Your ${slotOf()}s usually sound ${moodName(prior)}`);
    if (session.nameHint && !session.seedDropped) out.push(`Your playlist's name, “${session.plName}”, sounds ${session.nameHint}`);
    return out.slice(0, 3);
  }

  function mutedList() {
    const now = Date.now();
    const rows = Object.entries(muted).filter(([, e]) => e && e.until > now)
      .map(([k, e]) => ({ k, kind: e.artistOnly ? "artist" : "song", text: e.artistOnly ? `Less ${e.name}` : `${e.name}${e.artist ? ` · ${e.artist}` : ""}`, until: e.until, at: e.at }));
    const ign = Object.entries(ignored).map(([id, e]) => ({ k: "i:" + id, kind: "ignored", text: `${e.name || "A song"}${e.artist ? ` · ${e.artist}` : ""}`, at: e.at }));
    return [...rows, ...ign].sort((a, b) => b.at - a.at);
  }
  const shortDate = (t) => new Date(t).toLocaleDateString("en", { day: "numeric", month: "short" });

  function renderPanel() {
    if (!panel) return;
    if (accBusy) return void (renderPending = true);
    panel.classList.toggle("nopill", pill.classList.contains("hidden"));
    const accent = accentOf(session?.mood);
    panel.style.setProperty("--mrd-accent", accent);
    panel.style.setProperty("--mrd-tint", SLOT_TINT[slotOf()]);
    const scrollTop = panel.scrollTop;
    // keep typing and focus safe across re-renders
    const active = document.activeElement && panel.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = active?.dataset?.fk || null;
    const vibeVal = panel.querySelector(".mrd-vibe input")?.value || "";
    const selStart = active?.selectionStart;
    // where each Up next row was, so moved rows can glide to their new place
    const oldRows = new Map([...panel.querySelectorAll(".mrd-next li[data-key]")].map((li) => [li.dataset.key, li.getBoundingClientRect().top]));

    const c = session?.centroid;
    const conf = confidence();
    const like = c && closestPlaylist(c);
    const usualSlot = slotPrior();
    const lean = c && leaningOf(c, session.mood);
    const sub = !session
      ? "Play a song from a playlist or Liked Songs, and Mood Radar will start reading the mood."
      : session.autoplay
      ? "Paused while Spotify autoplay plays its own picks."
      : session.journey
      ? `Heading to ${esc(session.journey.target)}: step ${Math.min(session.journey.i + 1, session.journey.steps)} of ${session.journey.steps}.`
      : session.steer && (session.userQueue.some((x) => x.uri === session.steer.uri) || nowPlayingUri() === session.steer.uri)
      ? `Following your pick “${esc(session.steer.name)}”.`
      : session.shifted
      ? session.shiftWhy === "asked" ? "You said that isn't your mood, so it's trying different sounds." : "You skipped a few in a row, so it's trying different sounds."
      : c
      ? `Best guess: ${sureWord(conf).toLowerCase()}${lean ? `, leaning ${esc(lean)}` : ""}.${like ? ` Feels like your “${esc(like)}” playlist.` : ""}`
      : "Skip what doesn't fit. It learns from every song.";
    const u = settings.otherLangs ? usualLangs() : null;
    const nowU = nowPlayingUri();
    const mine = (session?.userQueue || []).filter((x) => x.uri !== nowU).map((x) => ({
      uri: x.uri, name: x.name || "A song you added", artist: x.artist || "", tag: null, label: "Yours", user: true, why: null,
    }));
    if (mine.length) mine[mine.length - 1].why = "Plays first. The picks after it match its sound";
    const up = [...mine, ...(session?.upNext || [])].slice(0, Math.max(5, mine.length + 3));
    const m = metrics();
    const fair = m.random.n >= 15 && m.radar.n >= 30;
    const off = offBaseline();
    const n = learnedCount();
    const showStatus = status && Date.now() - status.at < 15000;
    const nowArtist = Spicetify.Player.data?.item?.artists?.[0]?.name;
    const mutedRows = mutedList();
    const moodPoolHint = session && session.mood && session.moodPool != null && session.moodPool < 6 && !session.journey
      ? settings.level === 1
        ? `Only ${session.moodPool} ${session.mood} song${session.moodPool === 1 ? "" : "s"} left in this playlist. + Artists adds similar ones.`
        : session.expanding ? `Not enough ${session.mood} here, so it's adding songs from ${settings.level === 2 ? "these artists" : "all of Spotify"}…` : null
      : null;

    panel.innerHTML = `
      ${!settings.introSeen ? `<div class="mrd-card mrd-intro">
        <h4 style="margin:0">How Mood Radar works</h4>
        <ol><li>It guesses your mood from what's playing and reorders what's next. Your playlist itself never changes.</li>
        <li>Skip what doesn't fit and finish what does. Hover a song in Up next to say “Not this mood”.</li>
        <li>Add a song to the queue, or tap a nudge below, to steer it right away.</li></ol>
        <div class="mrd-btns" style="margin-top:0"><button class="primary" data-a="intro">Got it</button></div></div>` : ""}
      <div class="mrd-hero">
        ${scopeSVG()}
        ${session?.title && !session.shifted && settings.on ? `<p class="mrd-title">${esc(session.title)}</p>` : ""}
        <p class="mrd-mood">${esc(!settings.on ? "Mood Radar is off" : session?.shifted ? "Finding it…" : session?.mood || "Mood Radar")}<small>${sub}</small></p>
        ${session && n < 10 ? `<div class="mrd-learn"><span>Learning your taste: ${n} of 10 songs</span><span>${n < 3 ? "Early guesses" : "Getting there"}</span><div class="bar"><i style="width:${n * 10}%"></i></div></div>` : ""}
        ${session ? `<p class="mrd-from">${session.autoplay ? "Spotify autoplay is playing its own picks, so Mood Radar is paused. Play your playlist to pick up again." : `Playing from “${esc(session.plName || (session.playlistUri === LIKED_URI ? "Liked Songs" : "this playlist"))}”${settings.level === 2 ? " plus its artists" : settings.level === 3 ? " plus new finds from all of Spotify" : ""}`}</p>` : ""}
        ${showStatus ? `<div class="mrd-status${status.at !== lastStatusAt ? " enter" : ""}" role="status"><span>${esc(status.msg)}</span>${status.undo ? `<button class="mrd-link" data-a="undo">Undo</button>` : status.action ? `<button class="mrd-link" data-a="act">${esc(status.action.label)}</button>` : ""}</div>` : ""}
      </div>

      <div class="mrd-sec">
        <details class="upnext" ${settings.upOpen ? "open" : ""} data-state="${settings.upOpen ? "open" : "closed"}">
        <summary aria-label="Up next"><span>Up next${!settings.upOpen && up[0] ? `<span class="sub">${esc(up[0].name)}${up.length > 1 ? ` and ${up.length - 1} more` : ""}</span>` : session?.lastMove && Date.now() - session.lastMove.at < 90000 ? `<span class="sub">${session.lastMove.n} of the next 10 reordered ${esc(session.lastMove.why)}</span>` : ""}</span><span class="ic" aria-hidden="true"></span></summary>
        <div class="mrd-acc"><div class="mrd-acc-in" style="padding-top:10px">
        ${up.length ? `<ol class="mrd-next">${up.map((x, i) => `
          <li data-key="${esc(x.uri || x.name)}" style="--i:${i}">
            <span class="t">${esc(x.name)}</span>
            ${x.label ? `<span class="mrd-label ${x.label}" title="${esc(x.user ? "You added this" : x.keep != null ? `About ${Math.round(x.keep * 10)} in 10 songs it scored like this get finished (${Math.round(x.keep * 100)}%)` : "Ranked against the other songs here. Real odds show up after about 20 songs.")}">${x.user ? "You added" : x.label}</span>` : ""}
            <span class="a">${esc(x.artist)}</span>
            ${x.why ? `<span class="w">${esc(x.why)}</span>` : ""}
            ${x.tag || x.lang ? `<span class="tags">${x.tag ? `<span>✦ ${esc(x.tag)}</span>` : ""}${x.lang ? `<span>${esc(x.lang)}</span>` : ""}</span>` : ""}
            ${!x.user && x.uri ? `<span class="mrd-acts"><button data-notmood="${esc(x.uri)}" title="Fine song, wrong for right now">Not this mood</button><button data-notme="${esc(x.uri)}" title="Hide it for 30 days">Not for me</button></span>` : ""}
          </li>`).join("")}</ol>`
        : `<p class="mrd-empty">${!settings.on ? "Turn Mood Radar on to see what it picks." : session ? "Working out what fits…" : "Nothing queued yet."}</p>`}
        ${session?.nameHint && !session.seedDropped && session.liked.filter((e) => e.w >= 1).length < 2 ? `<p class="mrd-small">Starting from your playlist's name: “${esc(session.plName)}” sounds ${esc(session.nameHint)}.</p>` : ""}
        ${usualSlot && session && !session.seedDropped ? `<p class="mrd-small">You're usually ${esc(moodName(usualSlot))} in the ${slotOf()}, so that's where it starts at this time.</p>` : ""}
        ${moodPoolHint ? `<p class="mrd-small">${esc(moodPoolHint)}</p>` : ""}
        ${session ? `<div class="mrd-btns" style="margin-top:10px"><button data-a="restore" title="Turns Mood Radar off and puts your playlist's own order back from this song">Restore playlist order</button></div>` : ""}
        </div></div></details>
      </div>

      ${session && settings.on ? `<div class="mrd-sec">
        <h4>Steer it</h4>
        <div class="mrd-chips">
          <button data-nudge="up" class="${session.nudge?.kind === "up" ? "active" : ""}">More upbeat</button>
          <button data-nudge="calm" class="${session.nudge?.kind === "calm" ? "active" : ""}">Calmer</button>
          <button data-a="like" title="Make the song playing now lead">More like this song</button>
          ${nowArtist ? `<button data-a="lessartist" data-artist="${esc(nowArtist)}" title="Fewer songs by ${esc(nowArtist)} for 7 days">Less ${esc(nowArtist)}</button>` : ""}
          <button data-a="langs" class="${settings.otherLangs ? "active" : ""}" title="Lift songs in languages you don't usually play">Other languages</button>
        </div>
        ${session.nudge || session.langPref || session.artistBoost ? `<div class="mrd-chips" aria-label="Active requests">
          ${session.nudge ? `<button class="active" data-clear="nudge" title="Stop this nudge">${esc(session.nudge.label)} · ${session.nudge.left} more ✕</button>` : ""}
          ${session.langPref ? `<button class="active" data-clear="lang">${esc(LANG_NAMES[session.langPref] || session.langPref)} songs ✕</button>` : ""}
          ${session.artistBoost ? `<button class="active" data-clear="artist">More ${esc([...session.byUri.values()].flatMap((t) => t.artists).find((a) => a.name?.toLowerCase() === session.artistBoost)?.name || session.artistBoost)} ✕</button>` : ""}
        </div>` : ""}
        <form class="mrd-vibe"><input data-fk="vibe" placeholder="Or say it: “sad”, “hindi”, “no Badshah”" aria-label="Describe a vibe" value="${esc(vibeVal)}"><button type="submit">Go</button></form>

        <h4 style="margin:16px 0 10px">Mood goal</h4>
        <div class="mrd-seg" style="--n:2" role="radiogroup" aria-label="Mood goal">
          <button role="radio" aria-checked="${session.goalMode !== "to"}" data-goal="match" class="${session.goalMode !== "to" ? "on" : ""}" title="Keep playing what fits how you feel now">Match my mood</button>
          <button role="radio" aria-checked="${session.goalMode === "to"}" data-goal="to" class="${session.goalMode === "to" ? "on" : ""}" title="Move gradually towards a mood you pick">Take me to…</button>
        </div>
        ${session.journey ? `<div class="mrd-journey" style="margin-top:10px"><span class="steps">${[...Array(session.journey.steps).keys()].map((k) => `<i class="${k <= session.journey.i ? "done" : ""}"></i>`).join("")}</span>
            <p>${session.journey.i >= session.journey.steps - 1 ? `In ${esc(session.journey.target)} now` : `On the way to ${esc(session.journey.target)}`}</p><button class="mrd-link" data-a="stopj">Stop</button></div>
          <p class="mrd-hint">It starts from where you are and moves a step at a time, so the change doesn't jar.</p>`
        : session.goalMode === "to" ? `<div class="mrd-chips moods" style="margin-top:10px">${MOODS.map((mm) => `<button data-target="${esc(mm.name)}" class="${mm.name === session.mood ? "active" : ""}"><span class="dot" style="background:${accentOf(mm.name)}"></span>${esc(mm.name)}</button>`).join("")}</div>
          <p class="mrd-hint">Pick where you want to end up. It gets there over 2 to 4 songs.</p>` : ""}
      </div>` : ""}

      ${session && settings.on ? `<div class="mrd-sec">
        <div class="mrd-card">
          <h4 style="margin:0">What it thinks</h4>
          <p class="mrd-plain" style="margin-top:4px">${c ? `Your mood sounds <b>${esc(session.mood)}</b> (${sureWord(conf).toLowerCase()}).${thinkSignals().length ? " Based on:" : ""}` : "No guess yet. Give it a song or two."}</p>
          ${thinkSignals().length ? `<ul>${thinkSignals().map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
          ${c ? `<div class="mrd-btns" style="margin-top:10px"><button data-a="more" title="Keep playing this mood">More of this</button><button data-a="less" title="This isn't my mood, move away from it">Less of this</button></div>` : ""}
        </div>
        ${mutedRows.length ? `<details class="small" data-k="muted" ${openSmall.has("muted") ? "open" : ""}><summary>Hidden and not learned from (${mutedRows.length})<span class="ic" aria-hidden="true"></span></summary>
          <div class="mrd-muted">${mutedRows.map((r) => `<div><span>${esc(r.text)} <small>${r.kind === "ignored" ? "not learned from" : `until ${shortDate(r.until)}`}</small></span><button class="mrd-link" data-unmute="${esc(r.k)}">${r.kind === "ignored" ? "Learn again" : "Undo"}</button></div>`).join("")}</div>
        </details>` : ""}
      </div>` : ""}

      <div class="mrd-sec">
        <h4>Where songs come from</h4>
        <div class="mrd-seg" role="radiogroup" aria-label="Where songs come from">
          ${[["Playlist", 1], ["+ Artists", 2], ["All Spotify", 3]].map(([label, l]) => `<button role="radio" aria-checked="${settings.level === l}" data-level="${l}" class="${settings.level === l ? "on" : ""}" title="${esc(LEVEL_HINTS[l])}">${label}</button>`).join("")}
        </div>
        <p class="mrd-hint">${LEVEL_HINTS[settings.level]}${session && settings.level > 1 && session.outsideNext != null ? ` Right now ${session.outsideNext} of the next 20 come from outside the playlist, marked ✦.` : ""}${session?.expanding ? " Finding songs now…" : ""}</p>
        <h4 style="margin:16px 0 10px">Variety</h4>
        <div class="mrd-seg mrd-var" role="radiogroup" aria-label="Variety">
          ${[["Familiar", 1], ["Balanced", 2], ["Explore", 3]].map(([label, v]) => `<button role="radio" aria-checked="${settings.variety === v}" data-variety="${v}" class="${settings.variety === v ? "on" : ""}" title="${esc(VARIETY_HINTS[v])}">${label}</button>`).join("")}
        </div>
        <p class="mrd-hint">${VARIETY_HINTS[settings.variety]}</p>
        <label class="mrd-switch"><span>Explore other languages</span><input type="checkbox" class="xl" ${settings.otherLangs ? "checked" : ""}><span class="track"></span></label>
        ${u ? `<div class="mrd-langs">${u.shares.slice(0, 3).map(([l, sh]) => `<span class="mrd-chip">${esc(LANG_NAMES[l] || l)} ${pct(sh)}</span>`).join("")}</div>
          <p class="mrd-hint">These are your usual languages. Songs in anything else move up, still matched to your mood.${settings.level === 1 ? " One playlist rarely has many, so try + Artists or All Spotify." : ""}</p>` : ""}
        <label class="mrd-switch"><span>Don't learn from this session<small>It still follows you now, but remembers nothing afterwards.</small></span><input type="checkbox" class="nolearn" ${session?.noLearn ? "checked" : ""} ${session ? "" : "disabled"}><span class="track"></span></label>
        <label class="mrd-switch"><span>Quiet mode<small>No pop-ups except Undo and errors. Changes show here instead.</small></span><input type="checkbox" class="quiet" ${settings.quiet ? "checked" : ""}><span class="track"></span></label>
        ${widget ? `<label class="mrd-switch"><span>Show the floating pill<small>Off: open Mood Radar from its button next to the heart in the player bar.</small></span><input type="checkbox" class="showpill" ${settings.pill ? "checked" : ""}><span class="track"></span></label>` : ""}
        <p class="mrd-small">Turn on or off anytime with ${shortcutText()}. Right-click any song to stop Mood Radar learning from it.</p>
      </div>

      <div class="mrd-sec">
        <details ${statsOpen ? "open" : ""} data-state="${statsOpen ? "open" : "closed"}" class="stats">
          <summary aria-label="How well it's working">How well it's working<span class="ic" aria-hidden="true"></span></summary>
          <div class="mrd-acc"><div class="mrd-acc-in">
          ${off.n >= 15 && m.radar.n >= 10 ? `<div class="mrd-vs">
            <span>With Mood Radar</span><div class="bar"><i style="width:${pct(m.radar.skip ?? 0)}"></i></div><b data-count="${Math.round((m.radar.skip ?? 0) * 100)}" data-suf="%">${pct(m.radar.skip)}</b>
            <span>Without it</span><div class="bar shuffle"><i style="width:${pct(off.skip)}"></i></div><b data-count="${Math.round(off.skip * 100)}" data-suf="%">${pct(off.skip)}</b>
          </div>
          <p class="mrd-small">Share of songs you skipped, compared with your own listening while it was off (last 30 days, ${off.n} songs).</p>` : ""}
          <div class="mrd-vs">
            <span>Its picks skipped</span><div class="bar"><i style="width:${pct(m.radar.skip ?? 0)}"></i></div><b ${m.radar.skip != null ? `data-count="${Math.round(m.radar.skip * 100)}" data-suf="%"` : ""}>${pct(m.radar.skip)}</b>
            <span>Random picks skipped</span><div class="bar shuffle"><i style="width:${pct(m.random.skip ?? 0)}"></i></div><b ${m.random.skip != null ? `data-count="${Math.round(m.random.skip * 100)}" data-suf="%"` : ""}>${pct(m.random.skip)}</b>
          </div>
          <p class="mrd-small">${fair
            ? m.radar.skip < m.random.skip
              ? `You skip its picks ${Math.round((m.radar.skip != null ? m.random.skip - m.radar.skip : 0) * 100)} points less often than random ones.`
              : "Not beating random picks yet. It needs more listening, or this playlist all sounds alike."
            : `About 1 in 20 picks is random, as a fair test. ${m.random.n} of the 15 random picks needed so far.${off.n < 15 ? ` Listening with it off also builds your own baseline (${off.n} of 15 songs).` : ""}`}</p>
          <div class="mrd-kv" style="margin-top:10px"><span title="How often a song you finished was predicted higher than one you skipped, using only predictions made before each song played. 50% is a coin flip.">Prediction accuracy</span><b ${m.auc != null ? `data-count="${Math.round(m.auc * 100)}" data-suf="%"` : ""}>${m.auc == null ? "Needs more listening" : pct(m.auc)}</b></div>
          <div class="mrd-kv"><span>Songs it has learned from</span><b data-count="${n}">${n}</b></div>
          ${lib ? `<div class="mrd-kv"><span>Your library</span><b>${lib.pls.length} playlists, ${lib.trackPl.size} songs</b></div>` : ""}
          <h4 style="margin:14px 0 4px">What it has learned about you</h4>
          <p class="mrd-plain">${esc(plainLearned())}</p>
          <div class="mrd-btns"><button class="primary" data-a="receipt">Your week in moods</button></div>
          <details class="small" data-k="adv" ${openSmall.has("adv") ? "open" : ""}><summary>Advanced<span class="ic" aria-hidden="true"></span></summary>
            ${BFEATS.map((k, i) => ({ k, m: model.m[i], sd: 1 / Math.sqrt(model.q[i]) })).sort((x, y) => Math.abs(y.m) - Math.abs(x.m)).map((x) => `<div class="mrd-kv"><span>${FEAT_NAMES[x.k]}</span><b class="mrd-w ${x.m >= 0.05 ? "pos" : x.m <= -0.05 ? "neg" : "zero"}" title="${x.m >= 0.05 ? "Makes a song more likely to come up" : x.m <= -0.05 ? "Makes a song less likely to come up" : "No effect yet"} (± ${x.sd.toFixed(2)} uncertainty)">${x.m >= 0 ? "+" : "−"}${Math.abs(x.m).toFixed(2)}</b></div>`).join("")}
            <p class="mrd-small">Learned weights after ${model.n} songs. Plus makes a song more likely to come up, minus less likely. How songs sound is matched separately and never learned from.</p>
            <div class="mrd-btns"><button class="test primary">Run self-test</button><button class="copy">Copy log</button><button class="reset">Reset learning</button></div>
            ${lastTest ? `<pre class="mrd-test">${esc(lastTest)}</pre><div class="mrd-btns"><button class="copytest">Copy results</button></div>` : ""}
          </details>
          </div></div>
        </details>
      </div>`;
    panel.scrollTop = scrollTop;
    if (showStatus) lastStatusAt = status.at;
    if (focusKey) {
      const el = panel.querySelector(`[data-fk="${focusKey}"]`);
      if (el) {
        el.focus();
        if (selStart != null && el.setSelectionRange) el.setSelectionRange(selStart, selStart);
      }
    }
    for (const det of panel.querySelectorAll("details.stats, details.upnext")) {
      det.querySelector("summary").onclick = (e) => {
        e.preventDefault();
        toggleStats(det);
      };
    }
    panel.querySelectorAll("details.small").forEach((d) => (d.ontoggle = () => (d.open ? openSmall.add(d.dataset.k) : openSmall.delete(d.dataset.k))));

    // Motion that answers a change: rows glide to their new place (new ones rise in), new level, new mood, the dot gliding
    const anim = !reduceMotion();
    panel.querySelectorAll(".mrd-next li[data-key]").forEach((li) => {
      const before = oldRows.get(li.dataset.key);
      if (!anim) return;
      if (before == null) {
        if (firstRender || oldRows.size) li.classList.add("mrd-new");
        return;
      }
      const dy = before - li.getBoundingClientRect().top;
      if (Math.abs(dy) > 2) li.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 380, easing: "cubic-bezier(.2,.8,.2,1)" });
    });
    if (anim && lastLevelShown !== null && lastLevelShown !== settings.level) panel.querySelector(".mrd-seg button[data-level].on")?.classList.add("just");
    lastLevelShown = settings.level;
    const moodNow = session?.shifted ? "shifted" : session?.mood || null;
    if (anim && !firstRender && lastMoodShown !== moodNow) panel.querySelector(".mrd-mood")?.classList.add("just");
    lastMoodShown = moodNow;
    const me = panel.querySelector(".mrd-scope .me");
    if (me) {
      const to = me.style.transform;
      if (anim && lastMeTransform && lastMeTransform !== to) {
        me.style.transition = "none";
        me.style.transform = lastMeTransform;
        void me.getBoundingClientRect();
        me.style.transition = "";
        me.style.transform = to;
      }
      lastMeTransform = to;
    }
    firstRender = false;

    // ---- actions
    const on = (sel, fn) => panel.querySelectorAll(sel).forEach((el) => (el.onclick = (e) => fn(el, e)));
    on("[data-a]", (el) => {
      const a = el.dataset.a;
      if (a === "intro") {
        settings.introSeen = true;
        saveSettings();
        renderPanel();
      } else if (a === "undo") {
        const fn = status?.undo;
        status = null;
        fn?.();
        renderPanel();
      } else if (a === "act") {
        const fn = status?.action?.run;
        status = null;
        fn?.();
      } else if (a === "like") moreLikeThis();
      else if (a === "lessartist") muteArtist(el.dataset.artist);
      else if (a === "langs") {
        const before = snap();
        settings.otherLangs = !settings.otherLangs;
        saveSettings();
        requeueNow().then(() => notify(settings.otherLangs ? "Lifting songs in other languages" : "Back to your usual languages", { undo: () => restoreSnap(before, "Undone") }));
        renderPill();
      } else if (a === "stopj") stopJourney();
      else if (a === "more") moreOfThis();
      else if (a === "less") lessOfThis();
      else if (a === "restore") restoreOrder();
      else if (a === "receipt") showReceipt();
    });
    on("[data-nudge]", (el) => nudge(el.dataset.nudge));
    on("[data-clear]", (el) => {
      const k = el.dataset.clear;
      correct(k === "nudge" ? "Nudge stopped" : k === "lang" ? "Any language again" : "No artist preference", () => {
        if (k === "nudge") session.nudge = null;
        if (k === "lang") session.langPref = null;
        if (k === "artist") session.artistBoost = null;
      });
    });
    on("[data-goal]", (el) => {
      if (el.dataset.goal === "match") {
        if (session.journey) stopJourney();
        else (session.goalMode = "match"), renderPanel();
      } else {
        session.goalMode = "to";
        renderPanel();
      }
    });
    on("[data-target]", (el) => startJourney(el.dataset.target));
    on("[data-notmood]", (el) => notThisMood(el.dataset.notmood));
    on("[data-notme]", (el) => notForMe(el.dataset.notme));
    on("[data-unmute]", (el) => {
      const k = el.dataset.unmute;
      if (k.startsWith("i:")) {
        delete ignored[k.slice(2)];
        saveJSON(KEYS.ignored, ignored, 0);
        renderPanel();
      } else unmute(k);
    });
    const vf = panel.querySelector(".mrd-vibe");
    if (vf) vf.onsubmit = (e) => {
      e.preventDefault();
      const inp = vf.querySelector("input");
      const q = inp.value;
      inp.value = "";
      vibe(q);
    };
    panel.querySelectorAll(".mrd-seg button[data-level]").forEach((b) => (b.onclick = () => setLevel(+b.dataset.level)));
    panel.querySelectorAll(".mrd-seg button[data-variety]").forEach((b) => (b.onclick = () => {
      settings.variety = +b.dataset.variety;
      saveSettings();
      if (session) scheduleRequeue(0);
      renderPanel();
    }));
    panel.querySelector(".xl").onchange = (e) => {
      settings.otherLangs = e.target.checked;
      saveSettings();
      if (session) scheduleRequeue(0);
      renderPill();
      renderPanel();
    };
    panel.querySelector(".nolearn").onchange = (e) => {
      if (!session) return;
      session.noLearn = e.target.checked;
      notify(session.noLearn ? "Not learning from this session. It still follows what you do now." : "Learning from this session again.", { quiet: true });
      renderPill();
    };
    panel.querySelector(".quiet").onchange = (e) => {
      settings.quiet = e.target.checked;
      saveSettings();
      renderPanel();
    };
    const sp = panel.querySelector(".showpill");
    if (sp) sp.onchange = (e) => {
      settings.pill = e.target.checked;
      saveSettings();
      renderPill();
    };
    panel.querySelector(".test").onclick = async (e) => {
      e.target.textContent = "Testing…";
      e.target.disabled = true;
      lastTest = await selfTest();
      console.log("[Mood Radar] self-test\n" + lastTest);
      renderPanel();
      panel?.querySelector(".mrd-test")?.scrollIntoView({ block: "nearest" });
    };
    const ct = panel.querySelector(".copytest");
    if (ct) ct.onclick = () => {
      copyText(lastTest);
      notify("Self-test results copied", { quiet: true });
    };
    panel.querySelector(".copy").onclick = () => {
      copyText(JSON.stringify({ log, model, slots }, null, 0));
      notify(`Copied ${log.length} log entries`, { quiet: true });
    };
    const reset = panel.querySelector(".reset");
    reset.onclick = () => {
      if (!reset.classList.contains("armed")) {
        reset.classList.add("armed");
        reset.textContent = "Click again to forget everything";
        setTimeout(() => reset.isConnected && (reset.classList.remove("armed"), (reset.textContent = "Reset learning")), 3000);
        return;
      }
      for (const o of [taste, songMem, slots]) for (const k of Object.keys(o)) delete o[k];
      log = [];
      offStats = [];
      calCache = null;
      model = freshModel();
      for (const k of Object.keys(plays)) delete plays[k];
      [KEYS.taste, KEYS.songs, KEYS.slots, KEYS.log, KEYS.model, KEYS.plays, KEYS.off].forEach((k) => localStorage.removeItem(k));
      notify("Mood Radar forgot what it learned. Song analysis, hidden songs and settings are kept.", { important: true });
      renderPanel();
    };
  }
  const copyText = (text) => {
    try {
      return Spicetify.Platform.ClipboardAPI?.copy?.(text) ?? navigator.clipboard.writeText(text);
    } catch (_) {}
  };
  // Your own baseline: skip rate while Mood Radar was off (last 30 days)
  function offBaseline() {
    const since = Date.now() - 30 * DAY;
    const r = offStats.filter((e) => e.t >= since);
    return { n: r.length, skip: r.length ? mean(r.map((e) => e.s)) : null };
  }

  document.addEventListener("mousedown", (e) => {
    if (panel && !panel.contains(e.target) && !pill.contains(e.target) && !widget?.element?.contains(e.target) && !toastEl?.contains(e.target)) hidePanel();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel) hidePanel();
  });

  // ---------- Your week in moods (a shareable receipt) ----------
  function weekReceipt() {
    const since = Date.now() - 7 * DAY;
    const rows = log.filter((e) => e.t >= since && e.sig !== 0 && e.md && e.src !== "user");
    const by = new Map();
    for (const e of rows) {
      const g = by.get(e.md) || { n: 0, fin: 0, songs: new Map() };
      g.n++;
      if (e.sig >= 1) {
        g.fin++;
        if (e.nm) {
          const k = `${e.nm}|${e.ar || ""}`;
          g.songs.set(k, (g.songs.get(k) || 0) + 1);
        }
      }
      by.set(e.md, g);
    }
    const moods = [...by].sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([name, g]) => {
      const top = [...g.songs].sort((a, b) => b[1] - a[1])[0];
      return { name, n: g.n, share: g.n / rows.length, top: top ? { name: top[0].split("|")[0], artist: top[0].split("|")[1] } : null };
    });
    const langs = new Map();
    for (const e of rows) if (e.lang) langs.set(e.lang, (langs.get(e.lang) || 0) + 1);
    const langTotal = [...langs.values()].reduce((a, b) => a + b, 0);
    const m = metrics(7);
    const avoided = m.random.n >= 8 && m.radar.n >= 15 && m.radar.skip < m.random.skip ? Math.round((m.random.skip - m.radar.skip) * m.radar.n) : null;
    const slotsCount = new Map();
    for (const e of rows) if (e.slot) slotsCount.set(e.slot, (slotsCount.get(e.slot) || 0) + 1);
    const topSlot = [...slotsCount].sort((a, b) => b[1] - a[1])[0]?.[0];
    return {
      total: rows.length, finished: rows.filter((e) => e.sig >= 1).length, moods, avoided, topSlot,
      langs: [...langs].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l, k]) => ({ name: LANG_NAMES[l] || l, share: k / langTotal })),
      title: moods[0] ? `a mostly ${MOOD_WORDS[moods[0].name] || moods[0].name.toLowerCase()} week` : "a quiet week",
      range: `${shortDate(since)} – ${shortDate(Date.now())}`,
    };
  }
  function receiptText(r) {
    return [`MOOD RADAR · ${r.title.toUpperCase()}`, r.range, "",
      ...r.moods.map((x) => `${x.name.padEnd(14, ".")} ${Math.round(x.share * 100)}%${x.top ? `  (${x.top.name})` : ""}`), "",
      `Songs: ${r.total} · finished ${r.finished}`, r.avoided ? `Skips avoided vs random: about ${r.avoided}` : null,
      r.langs.length ? `Languages: ${r.langs.map((l) => `${l.name} ${Math.round(l.share * 100)}%`).join(", ")}` : null,
      r.topSlot ? `Mostly in the ${r.topSlot}` : null].filter((x) => x !== null).join("\n");
  }
  function receiptHTML(r) {
    if (!r.total) return `<div class="mrd-receipt"><h3>Your week in moods</h3><p class="rc-sub">${esc(r.range)}</p><hr><p>Not enough listening with Mood Radar this week yet. Finish or skip a few songs and check back.</p></div>`;
    return `<div class="mrd-receipt">
      <h3>${esc(r.title)}</h3><p class="rc-sub">Mood Radar · ${esc(r.range)}</p><hr>
      ${r.moods.map((x) => `<div class="rc-row"><span><span class="rc-sw" style="background:${accentOf(x.name)}"></span>${esc(x.name)}</span><b>${Math.round(x.share * 100)}%</b></div>${x.top ? `<div class="rc-song">♪ ${esc(x.top.name)}${x.top.artist ? ` · ${esc(x.top.artist)}` : ""}</div>` : ""}`).join("")}
      <hr>
      <div class="rc-row"><span>Songs</span><b>${r.total}</b></div>
      <div class="rc-row"><span>Finished</span><b>${r.finished}</b></div>
      ${r.avoided ? `<div class="rc-row"><span>Skips avoided vs random</span><b>~${r.avoided}</b></div>` : ""}
      ${r.langs.length ? `<div class="rc-row"><span>Languages</span><b>${r.langs.map((l) => `${esc(l.name)} ${Math.round(l.share * 100)}%`).join(", ")}</b></div>` : ""}
      ${r.topSlot ? `<div class="rc-row"><span>Mostly in the</span><b>${r.topSlot}</b></div>` : ""}
      <hr><p class="rc-foot">Worked out on your computer. Nothing left Spotify.</p></div>`;
  }
  // Draw the receipt as a picture to share
  function receiptCanvas(r) {
    const W = 760, lineH = 34, pad = 48;
    const lines = 6 + r.moods.length * 2 + 5;
    const H = pad * 2 + lines * lineH;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const g = cv.getContext("2d");
    g.fillStyle = "#f4f1ea";
    g.fillRect(0, 0, W, H);
    let y = pad + 10;
    const mono = "ui-monospace, Menlo, Consolas, monospace";
    g.fillStyle = "#1d1d1d";
    g.textAlign = "center";
    g.font = `800 34px system-ui, sans-serif`;
    g.fillText(r.title, W / 2, y + 18);
    y += lineH + 14;
    g.font = `22px ${mono}`;
    g.fillStyle = "#666";
    g.fillText(`Mood Radar · ${r.range}`, W / 2, y);
    y += lineH;
    const dash = () => {
      g.strokeStyle = "#9a9a9a";
      g.setLineDash([6, 6]);
      g.beginPath();
      g.moveTo(pad, y);
      g.lineTo(W - pad, y);
      g.stroke();
      g.setLineDash([]);
      y += lineH;
    };
    dash();
    g.textAlign = "left";
    for (const x of r.moods) {
      g.fillStyle = accentOf(x.name);
      g.fillRect(pad, y - 16, 16, 16);
      g.fillStyle = "#1d1d1d";
      g.font = `24px ${mono}`;
      g.fillText(x.name, pad + 28, y);
      g.textAlign = "right";
      g.font = `bold 24px ${mono}`;
      g.fillText(`${Math.round(x.share * 100)}%`, W - pad, y);
      g.textAlign = "left";
      y += lineH - 4;
      g.fillStyle = "#555";
      g.font = `19px ${mono}`;
      if (x.top) g.fillText(`♪ ${x.top.name}${x.top.artist ? ` · ${x.top.artist}` : ""}`.slice(0, 52), pad + 28, y);
      y += lineH;
    }
    dash();
    const row = (a, b) => {
      g.fillStyle = "#1d1d1d";
      g.font = `22px ${mono}`;
      g.textAlign = "left";
      g.fillText(a, pad, y);
      g.textAlign = "right";
      g.font = `bold 22px ${mono}`;
      g.fillText(b, W - pad, y);
      y += lineH;
    };
    row("Songs", String(r.total));
    row("Finished", String(r.finished));
    if (r.avoided) row("Skips avoided vs random", `~${r.avoided}`);
    if (r.langs.length) row("Languages", r.langs.map((l) => `${l.name} ${Math.round(l.share * 100)}%`).join(", ").slice(0, 34));
    return cv;
  }
  function openModal(title, el) {
    if (Spicetify.PopupModal?.display) {
      Spicetify.PopupModal.display({ title, content: el, isLarge: true });
      return () => Spicetify.PopupModal.hide?.();
    }
    // fallback: our own overlay
    const ov = document.createElement("div");
    ov.style.cssText = "position:fixed;inset:0;z-index:10001;background:rgba(0,0,0,.6);display:grid;place-items:center;";
    const box = document.createElement("div");
    box.className = "mrd-modal";
    box.style.cssText = "background:var(--mrd-bg);border-radius:14px;padding:22px;max-width:480px;width:90vw;max-height:85vh;overflow:auto;";
    box.innerHTML = `<h2 style="margin:0 0 14px;font-size:18px">${esc(title)}</h2>`;
    box.appendChild(el);
    ov.appendChild(box);
    ov.onclick = (e) => e.target === ov && ov.remove();
    document.body.appendChild(ov);
    return () => ov.remove();
  }
  function showReceipt() {
    const r = weekReceipt();
    const el = document.createElement("div");
    el.className = "mrd-modal";
    el.style.setProperty("--mrd-accent", accentOf(session?.mood));
    el.innerHTML = `${receiptHTML(r)}${r.total ? `<div class="mrd-btns"><button data-r="img">Copy as image</button><button data-r="save" class="alt">Save image</button><button data-r="txt" class="alt">Copy as text</button></div>` : ""}`;
    el.onclick = async (e) => {
      const k = e.target.closest("button")?.dataset.r;
      if (!k) return;
      try {
        if (k === "txt") {
          copyText(receiptText(r));
          notify("Copied your week in moods", { important: true });
        } else {
          const blob = await new Promise((res) => receiptCanvas(r).toBlob(res, "image/png"));
          if (k === "img") {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            notify("Image copied. Paste it anywhere.", { important: true });
          } else {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = "mood-radar-week.png";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          }
        }
      } catch (err) {
        copyText(receiptText(r));
        notify("Couldn't make the image here, so the text version was copied instead.", { important: true });
      }
    };
    openModal("Your week in moods", el);
  }

  // ---------- Entry points ----------
  try {
    if (Spicetify.Menu?.Item) {
      new Spicetify.Menu.Item("Mood Radar", settings.on, (item) => {
        toggle();
        item.setState?.(settings.on);
      }).register();
      new Spicetify.Menu.Item("Open Mood Radar", false, () => {
        if (!panel) togglePanel();
      }).register();
    }
  } catch (_) {}
  try {
    const mac = navigator.platform.includes("Mac");
    Spicetify.Keyboard?.registerShortcut?.({ key: "y", ctrl: !mac, meta: mac, shift: true }, toggle);
  } catch (_) {}
  // Right-click a song: stop or resume learning from it
  try {
    if (Spicetify.ContextMenu?.Item) {
      const oneTrack = (uris) => uris?.length === 1 && String(uris[0]).startsWith("spotify:track:");
      const infoOf = (uri) => {
        const t = session?.byUri.get(uri) || lib?.trackInfo?.get(uri) || (Spicetify.Player.data?.item?.uri === uri ? Spicetify.Player.data.item : null);
        return { name: t?.name || null, artist: t?.artists?.[0]?.name || "" };
      };
      new Spicetify.ContextMenu.Item("Mood Radar: don't learn from this song", ([uri]) => {
        const i = infoOf(uri);
        ignored[idOf(uri)] = { ...i, at: Date.now() };
        saveJSON(KEYS.ignored, ignored, 0);
        notify(`Mood Radar won't learn from ${i.name ? `“${i.name}”` : "that song"}`, {
          undo: () => {
            delete ignored[idOf(uri)];
            saveJSON(KEYS.ignored, ignored, 0);
            renderPanel();
          },
        });
      }, (uris) => oneTrack(uris) && !ignored[idOf(uris[0])]).register();
      new Spicetify.ContextMenu.Item("Mood Radar: learn from this song again", ([uri]) => {
        delete ignored[idOf(uri)];
        saveJSON(KEYS.ignored, ignored, 0);
        notify("Mood Radar will learn from that song again", { quiet: true });
        renderPanel();
      }, (uris) => oneTrack(uris) && !!ignored[idOf(uris[0])]).register();
    }
  } catch (e) {
    console.warn("[Mood Radar] right-click menu not available", e);
  }

  renderPill();
  if (settings.on) setTimeout(() => startSession(true), 2000);
  setTimeout(() => settings.on && !lib && buildLibrary(), 4000);
})();
