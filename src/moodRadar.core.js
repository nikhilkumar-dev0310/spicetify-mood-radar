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

  const settings = Object.assign({ on: false, level: 1, otherLangs: false, variety: 2 }, loadJSON(KEYS.settings, {}));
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
    if (!added && failed) Spicetify.showNotification("Mood Radar couldn't reach artist pages in this Spotify version, so it's staying inside the playlist.");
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
    return p.some((x) => x !== 0) ? p : null;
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
    for (const e of session.liked) if (e.w >= 1 && e.uri !== session.seedUri) out.push(e);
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
      return u !== now && k !== nowKey && !session.played.has(u) && !playedKeys.has(k);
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
        const bonus = 5 * (ORIGIN_BONUS[origin] || 0) + langBonus + variety;
        const s = logit + Math.random() * 0.15 + bonus;
        return { u, p, A, b, raw, s, bonus, zv: v, rv: vecOf(u), artist, origin, lang };
      }),
    };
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

    // Explainable "Up next" (match % only with enough real data, like CineMatch)
    const strong = prof && session.liked.filter((e) => e.w >= 1).length >= 2;
    session.upNext = ranked.slice(0, 4).map((c, i) => {
      const t = session.byUri.get(c.u);
      const item = {
        name: t?.name || "Unknown song",
        artist: t?.artists?.map((a) => a.name).filter(Boolean).join(", ") || "",
        tag: c.origin === "artist" ? "More from this artist" : c.origin === "discover" ? "New find" : null,
        lang: settings.otherLangs && c.lang && !(usualLangs().usual.has(c.lang)) ? LANG_NAMES[c.lang] : null,
        pct: null,
        why: null,
      };
      if (i === 0 && session.nextPick.src === "random") return { ...item, why: "Random pick, to compare against shuffle" };
      if (i === 0 && session.nextPick.src === "probe") return { ...item, why: "Trying a different sound" };
      if (!strong) return item;
      item.pct = Math.min(97, Math.max(65, Math.round(65 + c.raw * 32)));
      const seed = bestSeed.get(c.u)?.[1];
      const seedName = seed && session.byUri.get(seed.uri)?.name;
      if (seedName) item.why = seed.first ? `Sounds like ${seedName}` : `Because you finished ${seedName}`;
      return item;
    });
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

  async function requeue() {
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
  function learn(uri, sig, meta = {}) {
    const t = session.byUri.get(uri);
    if (!t) return;
    const pick = meta.score;
    // Log every real decision, with the score parts it had, so accuracy can be measured
    // pred = what it expected BEFORE seeing this outcome, so accuracy measured on it is honest
    log.push({
      t: Date.now(), id: idOf(uri), src: meta.src || "radar", sig: r3(sig), slot: slotOf(),
      pred: pick ? r3(sigmoid(predictLogit(pick.A, pick.b))) : null, A: pick ? r3(pick.A) : null, b: pick ? pick.b : null,
      why: meta.why || null, o: t.origin || "playlist", lv: settings.level, lang: langOf(t), xl: settings.otherLangs ? 1 : 0,
    });
    if (log.length > 4000) log = log.slice(-4000);
    saveJSON(KEYS.log, log);
    if (sig === 0) return;

    // Learn from it (only clear outcomes; confidence = how strong the signal was)
    if (pick && Math.abs(sig) >= 0.3) updateModel(pick.A, pick.b, sig > 0 ? 1 : 0, Math.min(Math.abs(sig), 1.5));
    const ak = t.artists[0]?.name?.toLowerCase();
    if (sig >= 1) (session.lastFinArtist = ak), (session.lastFinUri = uri);
    if (sig <= -0.6) session.lastSkipArtist = ak;
    session.skipRate = 0.6 * session.skipRate + 0.4 * (sig < 0 ? 1 : 0);

    session.heard++;
    const v = vecOf(uri);
    if (v) {
      if (sig > 0) session.liked.push({ uri, v, w: Math.min(sig, 1.5) });
      else session.skipped.push({ uri, v, w: -sig });
      if (session.liked.length > 25) session.liked.shift();
      if (session.skipped.length > 15) session.skipped.shift();
      if (sig >= 1) slotUpdate(v);
    }
    if (sig >= 1 && session.liked.filter((e) => e.w >= 1).length % 3 === 0) radioFrom(uri);
    recordTaste(t, sig);
    memAdd(idOf(uri), sig);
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
      session.seedDropped = true; // the first song no longer describes how you feel
      session.liked = [];
      session.probe = CFG.probes;
      session.probes = [];
      Spicetify.showNotification("Mood Radar: seems your mood changed. Trying a few different sounds to find it.");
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
    session.liked.forEach((e) => (e.w *= 0.25));
    session.liked = session.liked.filter((e) => e.w >= 0.15);
    session.liked.push({ uri, v, w: STEER_W, user: true });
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
    log.push({ t: Date.now(), id: idOf(uri), src: "user", sig: 1, slot: slotOf(), pred: null, A: null, b: null, why: "queued", o: "user", lv: settings.level });
    saveJSON(KEYS.log, log);
    updateMood(false);
    Spicetify.showNotification(before && session.mood && before !== session.mood
      ? `Mood Radar: following “${name}”, ${before} → ${session.mood}`
      : `Mood Radar: songs after “${name}” will match it`);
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

  function updateMood(announce) {
    const name = moodName(session.centroid, session.mood);
    if (announce && name && session.mood && name !== session.mood) Spicetify.showNotification(`Mood Radar: ${session.mood} → ${name}`);
    session.mood = name || session.mood;
    renderPill();
  }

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
      if (!quiet) Spicetify.showNotification("Mood Radar: play a song from a playlist or Liked Songs first.");
      return;
    }
    starting = true;
    renderPill();
    try {
      const tracks = await loadTracks(playlistUri);
      if (!settings.on) return;
      if (Spicetify.Player.getShuffle?.()) {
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
        nameHint: null,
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
      wantFeatures([seedUri], "first");
      wantFeatures(tracks.map((t) => t.uri));
      if (!lib || Date.now() - lib.builtAt > 6 * 3600000) buildLibrary();
      resetLangCaches();
      renderPill();
      await requeue();
      expandCandidates();
      const reach = settings.level === 1 ? `${tracks.length} songs` : settings.level === 2 ? `${tracks.length} songs plus more from their artists` : `${tracks.length} songs plus new finds from all of Spotify`;
      if (!quiet) Spicetify.showNotification(`Mood Radar is on for ${reach}. Skip what doesn't fit, it learns as you go.`);
    } catch (e) {
      console.error("[Mood Radar] couldn't start", e);
      Spicetify.showNotification("Mood Radar couldn't read this playlist.", true);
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
      stopSession();
      hidePanel();
      Spicetify.showNotification("Mood Radar is off. The queue stays as it is.");
    }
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
    if (!settings.on || !now) return;
    if (!session) {
      if (!isAutoplay()) startSession(true);
      return;
    }

    if (prev?.uri && prev.uri !== now && session.byUri.has(prev.uri) && !session.judged.has(prev.uri)) {
      session.judged.add(prev.uri);
      session.played.add(prev.uri);
      const { pos, dur } = prev;
      const finished = dur > 0 && (pos >= dur - 15000 || pos / dur >= 0.8);
      let sig, why = null;
      if (gap < 2500 && pos < 2500) (sig = 0), (why = "browsing");
      else if (finished) sig = 1;
      else if (pos < 10000) sig = -1;
      else if (pos < 30000) sig = -0.6;
      else if (dur > 0 && pos / dur < 0.5) sig = -0.3;
      else sig = 0.4;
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
  const accentOf = (mood) => {
    const m = MOOD_BY_NAME.get(mood);
    return m ? `hsl(${m.hue} 72% 62%)` : IDLE_COLOR;
  };

  const CSS = `
  .mrd-pill, .mrd-panel { --mrd-accent:${IDLE_COLOR}; font-family:var(--encore-body-font-stack, var(--font-family, "SpotifyMixUI", "CircularSp", system-ui, sans-serif)); -webkit-font-smoothing:antialiased; }
  .mrd-pill { position:fixed; right:24px; bottom:166px; z-index:9999; display:flex; align-items:center; gap:9px; height:36px;
    padding:0 6px 0 8px; border-radius:999px; background:#1f1f1f; color:#fff; font-size:13px; font-weight:700;
    box-shadow:0 8px 24px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.07); cursor:pointer; user-select:none;
    transition:box-shadow .2s; }
  .mrd-pill:hover { box-shadow:0 8px 24px rgba(0,0,0,.45), inset 0 0 0 1px color-mix(in srgb, var(--mrd-accent) 55%, transparent); }
  .mrd-pill:focus-visible, .mrd-panel :focus-visible { outline:2px solid #fff; outline-offset:2px; }
  .mrd-pill.off { padding:0 14px 0 8px; color:#a7a7a7; font-weight:600; }
  .mrd-glyph { width:22px; height:22px; flex:none; }
  .mrd-pill .mrd-name { white-space:nowrap; }
  .mrd-badge { font-size:11px; font-weight:700; color:var(--mrd-accent); background:color-mix(in srgb, var(--mrd-accent) 16%, transparent); padding:3px 7px; border-radius:999px; }
  .mrd-x { border:none; background:transparent; color:#a7a7a7; width:24px; height:24px; border-radius:50%; cursor:pointer; font-size:12px; line-height:1; }
  .mrd-x:hover { background:rgba(255,255,255,.1); color:#fff; }

  .mrd-panel { position:fixed; right:24px; bottom:212px; z-index:9999; width:360px; max-height:calc(100vh - 250px); overflow:auto;
    border-radius:16px; background:#181818; color:#fff; font-size:13px; line-height:1.45;
    box-shadow:0 24px 64px rgba(0,0,0,.65), inset 0 0 0 1px rgba(255,255,255,.06); scrollbar-width:thin; }
  .mrd-hero { padding:18px 18px 16px; background:radial-gradient(120% 80% at 50% 0%, color-mix(in srgb, var(--mrd-accent) 22%, #181818) 0%, #181818 70%); }
  .mrd-scope { display:block; width:100%; height:auto; }
  .mrd-scope .zone-label { font-size:9.5px; font-weight:700; fill:rgba(255,255,255,.4); }
  .mrd-scope .zone-label.here { fill:var(--mrd-accent); }
  .mrd-scope .axis { font-size:9px; fill:rgba(255,255,255,.35); }
  .mrd-scope .me { transition:transform .7s cubic-bezier(.2,.8,.2,1); }
  .mrd-mood { margin:12px 0 0; font-size:30px; font-weight:800; letter-spacing:-.02em; line-height:1.05; color:#fff; }
  .mrd-mood small { display:block; margin-top:6px; font-size:13px; font-weight:500; letter-spacing:0; color:#b3b3b3; line-height:1.4; }
  .mrd-from { margin:10px 0 0; font-size:12px; font-weight:600; color:#d6d6d6; background:rgba(255,255,255,.06); border-radius:8px; padding:7px 10px; }
  .mrd-sec { padding:14px 18px; border-top:1px solid rgba(255,255,255,.06); }
  .mrd-sec h4 { margin:0 0 10px; font-size:14px; font-weight:700; color:#fff; }
  .mrd-seg { display:grid; grid-template-columns:repeat(3,1fr); gap:2px; background:#242424; padding:3px; border-radius:10px; }
  .mrd-seg button { border:none; background:none; color:#b3b3b3; padding:8px 4px; border-radius:8px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; }
  .mrd-seg button:hover { color:#fff; }
  .mrd-seg button.on { background:#3a3a3a; color:#fff; box-shadow:inset 0 -2px 0 var(--mrd-accent); }
  .mrd-hint { margin:8px 0 0; color:#a7a7a7; font-size:12px; }
  .mrd-switch { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:14px; cursor:pointer; font-weight:700; }
  .mrd-switch input { position:absolute; opacity:0; pointer-events:none; }
  .mrd-switch .track { width:34px; height:20px; border-radius:999px; background:#4d4d4d; position:relative; flex:none; transition:background .2s; }
  .mrd-switch .track::after { content:""; position:absolute; top:3px; left:3px; width:14px; height:14px; border-radius:50%; background:#fff; transition:transform .2s; }
  .mrd-switch input:checked + .track { background:var(--mrd-accent); }
  .mrd-switch input:checked + .track::after { transform:translateX(14px); }
  .mrd-switch input:focus-visible + .track { outline:2px solid #fff; outline-offset:2px; }
  .mrd-langs { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .mrd-chip { font-size:11.5px; font-weight:600; color:#d6d6d6; background:#2a2a2a; padding:4px 9px; border-radius:999px; }
  .mrd-next { list-style:none; margin:0; padding:0; display:grid; gap:12px; }
  .mrd-next li { display:grid; grid-template-columns:1fr auto; gap:2px 12px; align-items:baseline; }
  .mrd-next .t { font-weight:700; color:#fff; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-next .a { grid-column:1; color:#a7a7a7; font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .mrd-next .w { grid-column:1 / -1; color:#a7a7a7; font-size:12px; }
  .mrd-next .tags { grid-column:1 / -1; display:flex; gap:6px; margin-top:3px; }
  .mrd-next .tags span { font-size:11px; font-weight:700; color:var(--mrd-accent); }
  .mrd-match { grid-row:1 / span 2; grid-column:2; text-align:right; font-size:15px; font-weight:800; color:var(--mrd-accent); font-variant-numeric:tabular-nums; }
  .mrd-empty { color:#a7a7a7; font-size:12.5px; margin:0; }
  .mrd-panel details > summary { list-style:none; cursor:pointer; display:flex; justify-content:space-between; align-items:center; font-size:14px; font-weight:700; padding:2px 0; border-radius:6px; }
  .mrd-panel details > summary::-webkit-details-marker { display:none; }
  .mrd-panel details > summary:hover .ic::before, .mrd-panel details > summary:hover .ic::after { background:#fff; }
  .mrd-panel .ic { position:relative; width:12px; height:12px; flex:none; transition:transform .35s cubic-bezier(.2,.8,.2,1); }
  .mrd-panel .ic::before, .mrd-panel .ic::after { content:""; position:absolute; left:0; top:5px; width:12px; height:2px; border-radius:1px; background:#a7a7a7; transition:transform .35s cubic-bezier(.2,.8,.2,1), background .2s; }
  .mrd-panel .ic::after { transform:rotate(90deg); }
  .mrd-panel details[data-state="open"] .ic { transform:rotate(180deg); }
  .mrd-panel details[data-state="open"] .ic::after { transform:rotate(0deg); }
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
  .mrd-next.mrd-fresh li { animation:mrd-rise .38s cubic-bezier(.2,.8,.2,1) both; animation-delay:calc(var(--i, 0) * 55ms); }
  .mrd-seg button.on.just { animation:mrd-pop .32s cubic-bezier(.2,.8,.2,1.4); }
  @keyframes mrd-pop { from { transform:scale(.9); } }
  .mrd-mood.just { animation:mrd-rise .45s cubic-bezier(.2,.8,.2,1) both; }

  /* Live radar: a soft ping around your mood */
  .mrd-scope .pulse { transform-box:fill-box; transform-origin:center; animation:mrd-ping 2.6s ease-out infinite; }
  @keyframes mrd-ping { 0% { transform:scale(.6); opacity:.9; } 100% { transform:scale(2.2); opacity:0; } }
  .mrd-vs { display:grid; grid-template-columns:auto 1fr auto; gap:8px 10px; align-items:center; margin-top:12px; font-size:12.5px; }
  .mrd-vs .bar { height:8px; border-radius:4px; background:#2a2a2a; overflow:hidden; }
  .mrd-vs .bar i { display:block; height:100%; background:var(--mrd-accent); border-radius:4px; }
  .mrd-vs .bar.shuffle i { background:#6a6a6a; }
  .mrd-vs b { font-variant-numeric:tabular-nums; }
  .mrd-kv { display:flex; justify-content:space-between; gap:10px; padding:4px 0; font-size:12.5px; color:#cfcfcf; }
  .mrd-kv b { color:#fff; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .mrd-kv b.mrd-w.pos { color:var(--mrd-accent); }
  .mrd-kv b.mrd-w.neg { color:#f3727f; }
  .mrd-kv b.mrd-w.zero { color:#7a7a7a; font-weight:600; }
  .mrd-small { color:#8f8f8f; font-size:11.5px; margin:6px 0 0; }
  .mrd-btns { display:flex; flex-wrap:wrap; gap:8px; margin-top:14px; }
  .mrd-btns button { border:none; background:#2a2a2a; color:#fff; border-radius:999px; padding:8px 14px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; }
  .mrd-btns button:hover { background:#3a3a3a; }
  .mrd-btns button.primary { background:#fff; color:#000; }
  .mrd-btns button.armed { background:#e22134; }
  .mrd-test { white-space:pre-wrap; background:#121212; border-radius:10px; padding:10px; font:11px/1.5 ui-monospace, Menlo, monospace; margin:12px 0 0; color:#d6d6d6; }
  @media (prefers-reduced-motion: reduce) {
    .mrd-panel, .mrd-panel *, .mrd-pill, .mrd-pill * { animation:none !important; transition:none !important; }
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

  // Small wheel for the pill
  function glyphSVG(c, accent) {
    const [x, y] = c ? wheelXY(c, 11, 11, 9) : [11, 11];
    return `<svg class="mrd-glyph" viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="11" cy="11" r="10" fill="none" stroke="rgba(255,255,255,.22)" stroke-width="1.2"/>
      <circle cx="11" cy="11" r="5.5" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="1"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="${accent}"/></svg>`;
  }

  // Big mood wheel for the panel
  function scopeSVG() {
    const W = 360, H = 300, cx = W / 2, cy = H / 2, R = 96;
    const c = session?.centroid;
    const mood = session?.mood;
    const accent = accentOf(mood);
    const rad = (deg) => (deg * Math.PI) / 180;
    const pt = (deg, r) => [cx + Math.cos(rad(deg)) * r, cy - Math.sin(rad(deg)) * r];
    // coloured rim: one short arc per mood
    const rim = MOODS.map((m) => {
      const here = m.name === mood;
      const [x1, y1] = pt(m.angle - 9, R + 6), [x2, y2] = pt(m.angle + 9, R + 6);
      return `<path d="M${x1.toFixed(1)},${y1.toFixed(1)} A${R + 6},${R + 6} 0 0 0 ${x2.toFixed(1)},${y2.toFixed(1)}" stroke="hsl(${m.hue} 72% 62%)" stroke-width="${here ? 5 : 3}" stroke-opacity="${here ? 1 : 0.35}" stroke-linecap="round" fill="none"/>`;
    }).join("");
    const labels = MOODS.map((m) => {
      const here = m.name === mood;
      const [x, y] = pt(m.angle, R + 19);
      const cos = Math.cos(rad(m.angle));
      const anchor = cos > 0.1 ? "start" : cos < -0.1 ? "end" : "middle";
      return `<text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="${anchor}" class="zone-label${here ? " here" : ""}">${m.name}</text>`;
    }).join("");
    const rings = [0.33, 0.66, 1].map((k) => `<circle cx="${cx}" cy="${cy}" r="${R * k}" fill="none" stroke="rgba(255,255,255,${k === 1 ? 0.1 : 0.06})"/>`).join("") +
      `<line x1="${cx - R}" x2="${cx + R}" y1="${cy}" y2="${cy}" stroke="rgba(255,255,255,.06)"/><line y1="${cy - R}" y2="${cy + R}" x1="${cx}" x2="${cx}" stroke="rgba(255,255,255,.06)"/>`;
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
        : `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="none" stroke="#9a9a9a" stroke-opacity="${op.toFixed(2)}" stroke-width="1.2"><title>Skipped: ${esc(h.name)}</title></circle>`;
    }).join("");
    const path = session?.path?.length > 1
      ? `<polyline points="${session.path.map((p) => wheelXY(p, cx, cy, R).map((n) => n.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="${accent}" stroke-opacity=".45" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`
      : "";
    const me = c
      ? (() => {
          const [x, y] = wheelXY(c, cx, cy, R);
          return `<g class="me" style="transform:translate(${x.toFixed(1)}px,${y.toFixed(1)}px)">
          <circle r="16" fill="${accent}" fill-opacity=".14"/><circle class="pulse" r="10" fill="none" stroke="${accent}" stroke-opacity=".5"/>
          <circle r="6" fill="${accent}"/><circle r="6" fill="none" stroke="#181818" stroke-width="2"/></g>`;
        })()
      : `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="rgba(255,255,255,.45)" font-size="12">${session ? "Listening for your mood…" : "Play a playlist to start"}</text>`;
    return `<svg class="mrd-scope" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(mood ? `Mood: ${mood}` : "Mood not known yet")}">
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="rgba(0,0,0,.22)"/>
      ${sector}${rings}${rim}${labels}${path}${hist}${me}
      <text class="axis" x="${cx}" y="${cy - R + 13}" text-anchor="middle">energetic</text>
      <text class="axis" x="${cx}" y="${cy + R - 6}" text-anchor="middle">calm</text>
      <text class="axis" x="${cx + R - 6}" y="${cy - 4}" text-anchor="end">bright</text>
      <text class="axis" x="${cx - R + 6}" y="${cy - 4}">dark</text></svg>`;
  }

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

  function moodLine() {
    if (!session) return starting ? "Reading playlist…" : "Waiting for a playlist";
    if (session.autoplay) return "Paused: Spotify autoplay";
    if (session.shifted) return "Finding your mood…";
    return session.mood || (featBroken ? "Learning from skips" : "Reading your mood…");
  }

  function renderPill() {
    const on = settings.on;
    const accent = on ? accentOf(session?.mood) : IDLE_COLOR;
    pill.style.setProperty("--mrd-accent", accent);
    pill.classList.toggle("off", !on);
    if (!on) {
      pill.innerHTML = `${glyphSVG(null, "#5a5a5a")}<span class="mrd-name">Mood Radar</span>`;
      pill.title = "Turn on Mood Radar: it learns your mood from what you skip and finish, and reorders what's next";
      pill.setAttribute("aria-label", "Turn on Mood Radar");
      return;
    }
    const badges = [settings.level === 2 ? "+ artists" : settings.level === 3 ? "All Spotify" : null, settings.otherLangs ? "New languages" : null].filter(Boolean);
    pill.innerHTML = `${glyphSVG(session?.centroid, accent)}<span class="mrd-name">${esc(moodLine())}</span>${badges.map((b) => `<span class="mrd-badge">${b}</span>`).join("")}<button class="mrd-x" title="Turn Mood Radar off" aria-label="Turn Mood Radar off">✕</button>`;
    pill.title = "Open Mood Radar";
    pill.setAttribute("aria-label", `Mood Radar: ${moodLine()}. Open details`);
    if (panel) renderPanel();
  }

  let panel = null;
  let lastTest = null;
  let statsOpen = false;
  const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  let firstRender = false, lastUpKey = "", lastLevelShown = null, lastMoodShown = null, lastMeTransform = null;
  let accBusy = false, renderPending = false;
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
    statsOpen = opening;
    if (reduceMotion()) {
      details.open = opening;
      return;
    }
    accBusy = true;
    if (opening) {
      details.open = true;
      const h = acc.scrollHeight;
      revealStats(inner);
      acc.animate([{ height: "0px", opacity: 0.4 }, { height: h + "px", opacity: 1 }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" }).onfinish = done;
      setTimeout(() => panel?.scrollBy?.({ top: Math.min(h, 260), behavior: "smooth" }), 120);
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
  const FEAT_NAMES = {
    library: "Shares your playlists", artist: "Artists you finish", song: "Songs you finish",
    sameFin: "Same artist as your last finished song", sameSkip: "Same artist as your last skip",
    plLast: "In a playlist with your last finished song", skipSong: "Favourite songs when you're skipping a lot",
    skipArtist: "Favourite artists when you're skipping a lot", earlySong: "Favourite songs at the start of a session",
  };

  function renderPanel() {
    if (!panel) return;
    if (accBusy) return void (renderPending = true);
    const accent = accentOf(session?.mood);
    panel.style.setProperty("--mrd-accent", accent);
    const scrollTop = panel.scrollTop;
    const c = session?.centroid;
    const like = c && closestPlaylist(c);
    const usualSlot = slotPrior();
    const sub = !session
      ? "Play a song from a playlist or Liked Songs, and Mood Radar will start reading the mood."
      : session.steer && (session.userQueue.some((x) => x.uri === session.steer.uri) || nowPlayingUri() === session.steer.uri)
      ? `Following your pick “${esc(session.steer.name)}”.`
      : session.shifted
      ? "You skipped a few in a row, so it's trying different sounds."
      : leaningOf(c, session.mood) && like
      ? `Leaning ${esc(leaningOf(c, session.mood))}. Feels like your “${esc(like)}” playlist.`
      : leaningOf(c, session.mood)
      ? `Leaning ${esc(leaningOf(c, session.mood))}.`
      : like
      ? `Feels like your “${esc(like)}” playlist.`
      : session.heard
      ? `Learned from ${session.heard} song${session.heard === 1 ? "" : "s"} so far.`
      : "Skip what doesn't fit. It learns from every song.";
    const u = settings.otherLangs ? usualLangs() : null;
    const nowU = nowPlayingUri();
    const mine = (session?.userQueue || []).filter((x) => x.uri !== nowU).map((x) => ({
      name: x.name || "A song you added", artist: x.artist || "", tag: "You added", pct: null, why: null, user: true,
    }));
    if (mine.length) mine[mine.length - 1].why = "Plays first. The picks after it match its sound";
    const up = [...mine, ...(session?.upNext || [])].slice(0, Math.max(4, mine.length + 2));
    const m = metrics();
    const fair = m.random.n >= 15 && m.radar.n >= 30;
    panel.innerHTML = `
      <div class="mrd-hero">
        ${scopeSVG()}
        <p class="mrd-mood">${esc(session?.shifted ? "Finding it…" : session?.mood || "Mood Radar")}<small>${sub}</small></p>
        ${session ? `<p class="mrd-from">${session.autoplay ? "Spotify autoplay is playing its own picks, so Mood Radar is paused. Play your playlist to pick up again." : `Playing from “${esc(session.plName || (session.playlistUri === LIKED_URI ? "Liked Songs" : "this playlist"))}”${settings.level === 2 ? " plus its artists" : settings.level === 3 ? " plus new finds from all of Spotify" : ""}`}</p>` : ""}
      </div>

      <div class="mrd-sec">
        <h4>Where songs come from</h4>
        <div class="mrd-seg" role="radiogroup" aria-label="Where songs come from">
          ${[["Playlist", 1], ["+ Artists", 2], ["All Spotify", 3]].map(([label, l]) => `<button role="radio" aria-checked="${settings.level === l}" data-level="${l}" class="${settings.level === l ? "on" : ""}">${label}</button>`).join("")}
        </div>
        <p class="mrd-hint">${LEVEL_HINTS[settings.level]}${session?.expanding ? " Finding songs now…" : ""}</p>
        <h4 style="margin:16px 0 10px">Variety</h4>
        <div class="mrd-seg mrd-var" role="radiogroup" aria-label="Variety">
          ${[["Familiar", 1], ["Balanced", 2], ["Explore", 3]].map(([label, v]) => `<button role="radio" aria-checked="${settings.variety === v}" data-variety="${v}" class="${settings.variety === v ? "on" : ""}">${label}</button>`).join("")}
        </div>
        <p class="mrd-hint">${{ 1: "Sticks closer to your favourites, but still avoids repeating songs.", 2: "Spreads artists out and keeps recent songs from coming back too soon.", 3: "Pushes hard for artists and songs you haven't heard lately." }[settings.variety]}</p>
        <label class="mrd-switch"><span>Explore other languages</span><input type="checkbox" class="xl" ${settings.otherLangs ? "checked" : ""}><span class="track"></span></label>
        ${u ? `<div class="mrd-langs">${u.shares.slice(0, 3).map(([l, sh]) => `<span class="mrd-chip">${esc(LANG_NAMES[l] || l)} ${pct(sh)}</span>`).join("")}</div>
          <p class="mrd-hint">These are your usual languages. Songs in anything else move up, still matched to your mood.${settings.level === 1 ? " One playlist rarely has many, so try + Artists or All Spotify." : ""}</p>` : ""}
      </div>

      <div class="mrd-sec">
        <h4>Up next</h4>
        ${up.length ? `<ol class="mrd-next">${up.map((x) => `
          <li>
            <span class="t">${esc(x.name)}</span>
            ${x.pct ? `<span class="mrd-match" title="How well it fits your mood right now">${x.pct}%</span>` : ""}
            <span class="a">${esc(x.artist)}</span>
            ${x.why ? `<span class="w">${esc(x.why)}</span>` : ""}
            ${x.tag || x.lang ? `<span class="tags">${[x.tag, x.lang].filter(Boolean).map((t) => `<span>${esc(t)}</span>`).join("")}</span>` : ""}
          </li>`).join("")}</ol>
          ${up.some((x) => x.pct) ? "" : `<p class="mrd-small">Match scores show up once you've finished two songs.</p>`}`
        : `<p class="mrd-empty">${session ? "Working out what fits…" : "Nothing queued yet."}</p>`}
        ${session?.nameHint && !session.seedDropped && session.liked.filter((e) => e.w >= 1).length < 2 ? `<p class="mrd-small">Starting from your playlist's name: “${esc(session.plName)}” sounds ${esc(session.nameHint)}.</p>` : ""}
        ${usualSlot ? `<p class="mrd-small">You're usually ${esc(moodName(usualSlot))} in the ${slotOf()}, so that's where it starts at this time.</p>` : ""}
      </div>

      <div class="mrd-sec">
        <details ${statsOpen ? "open" : ""} data-state="${statsOpen ? "open" : "closed"}">
          <summary aria-label="How well it's working">How well it's working<span class="ic" aria-hidden="true"></span></summary>
          <div class="mrd-acc"><div class="mrd-acc-in">
          <div class="mrd-vs">
            <span>Mood Radar picks skipped</span><div class="bar"><i style="width:${pct(m.radar.skip ?? 0)}"></i></div><b ${m.radar.skip != null ? `data-count="${Math.round(m.radar.skip * 100)}" data-suf="%"` : ""}>${pct(m.radar.skip)}</b>
            <span>Random picks skipped</span><div class="bar shuffle"><i style="width:${pct(m.random.skip ?? 0)}"></i></div><b ${m.random.skip != null ? `data-count="${Math.round(m.random.skip * 100)}" data-suf="%"` : ""}>${pct(m.random.skip)}</b>
          </div>
          <p class="mrd-small">${fair
            ? m.radar.skip < m.random.skip
              ? `You skip its picks ${Math.round((m.random.skip - m.radar.skip) * 100)} points less often than random ones.`
              : "Not beating random picks yet. It needs more listening, or this playlist all sounds alike."
            : `About 1 in 20 picks is random, as a fair comparison. ${m.random.n} of the 15 random picks needed so far.`}</p>
          <div class="mrd-kv" style="margin-top:10px"><span title="How often a song you finished was predicted higher than one you skipped, using only predictions made before each song played. 50% is a coin flip.">Prediction accuracy</span><b ${m.auc != null ? `data-count="${Math.round(m.auc * 100)}" data-suf="%"` : ""}>${m.auc == null ? "Needs more listening" : pct(m.auc)}</b></div>
          <div class="mrd-kv"><span>Songs it has learned from</span><b data-count="${log.filter(decisive).length}">${log.filter(decisive).length}</b></div>
          ${lib ? `<div class="mrd-kv"><span>Your library</span><b>${lib.pls.length} playlists, ${lib.trackPl.size} songs</b></div>` : ""}
          <h4 style="margin:14px 0 6px">What it has learned about you</h4>
          ${BFEATS.map((k, i) => ({ k, m: model.m[i], sd: 1 / Math.sqrt(model.q[i]) })).sort((x, y) => Math.abs(y.m) - Math.abs(x.m)).map((x) => `<div class="mrd-kv"><span>${FEAT_NAMES[x.k]}</span><b class="mrd-w ${x.m >= 0.05 ? "pos" : x.m <= -0.05 ? "neg" : "zero"}" title="${x.m >= 0.05 ? "Makes a song more likely to come up" : x.m <= -0.05 ? "Makes a song less likely to come up" : "No effect yet"} (± ${x.sd.toFixed(2)} uncertainty)" data-count="${Math.abs(x.m).toFixed(2)}" data-dec="2" data-pre="${x.m >= 0 ? "+" : "−"}">${x.m >= 0 ? "+" : "−"}${Math.abs(x.m).toFixed(2)}</b></div>`).join("")}
          <p class="mrd-small">Plus means it makes a song more likely to come up, minus less likely; grey hasn't mattered yet. Updated after every song you finish or skip (${model.n} so far), starting from sensible defaults. How the songs sound is matched separately and never learned from.</p>
          <div class="mrd-btns"><button class="test primary">Run self-test</button><button class="copy">Copy log</button><button class="reset">Reset learning</button></div>
          ${lastTest ? `<pre class="mrd-test">${esc(lastTest)}</pre><div class="mrd-btns"><button class="copytest">Copy results</button></div>` : ""}
          </div></div>
        </details>
      </div>`;
    panel.scrollTop = scrollTop;
    const det = panel.querySelector("details");
    det.querySelector("summary").onclick = (e) => {
      e.preventDefault();
      toggleStats(det);
    };

    // Motion that answers a change: new up-next list, new level, new mood, the dot gliding to its new place
    const anim = !reduceMotion();
    const ol = panel.querySelector(".mrd-next");
    const upKey = up.map((x) => x.name).join("|");
    if (anim && ol && (firstRender || upKey !== lastUpKey)) {
      [...ol.children].forEach((li, i) => li.style.setProperty("--i", i));
      ol.classList.add("mrd-fresh");
    }
    lastUpKey = upKey;
    if (anim && lastLevelShown !== null && lastLevelShown !== settings.level) panel.querySelector(".mrd-seg button.on")?.classList.add("just");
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
      (Spicetify.Platform.ClipboardAPI?.copy?.(lastTest) ?? navigator.clipboard.writeText(lastTest));
      Spicetify.showNotification("Self-test results copied");
    };
    panel.querySelector(".copy").onclick = () => {
      const text = JSON.stringify({ log, model, slots }, null, 0);
      (Spicetify.Platform.ClipboardAPI?.copy?.(text) ?? navigator.clipboard.writeText(text));
      Spicetify.showNotification(`Copied ${log.length} log entries`);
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
      model = freshModel();
      for (const k of Object.keys(plays)) delete plays[k];
      [KEYS.taste, KEYS.songs, KEYS.slots, KEYS.log, KEYS.model, KEYS.plays].forEach((k) => localStorage.removeItem(k));
      Spicetify.showNotification("Mood Radar forgot what it learned. Song analysis is kept.");
      renderPanel();
    };
  }
  document.addEventListener("mousedown", (e) => {
    if (panel && !panel.contains(e.target) && !pill.contains(e.target)) hidePanel();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel) hidePanel();
  });

  // ---------- Entry points ----------
  try {
    if (Spicetify.Menu?.Item) new Spicetify.Menu.Item("Mood Radar", settings.on, (item) => {
      toggle();
      item.setState?.(settings.on);
    }).register();
  } catch (_) {}
  try {
    const mac = navigator.platform.includes("Mac");
    Spicetify.Keyboard?.registerShortcut?.({ key: "y", ctrl: !mac, meta: mac, shift: true }, toggle);
  } catch (_) {}

  renderPill();
  if (settings.on) setTimeout(() => startSession(true), 2000);
  setTimeout(() => settings.on && !lib && buildLibrary(), 4000);
})();
