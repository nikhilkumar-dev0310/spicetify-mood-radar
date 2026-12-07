// NAME: Mood Radar
// AUTHOR: Nikhil Kumar
// DESCRIPTION: Turn it on while a playlist plays. The song you start with sets the mood, then Mood Radar learns from what you skip, finish, replay or like, and keeps reordering what's next to match. Choose how far it reaches: your playlist, its artists, or all of Spotify, and optionally explore other languages.

(async function moodRadar() {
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
    model: "moodRadar:model", // weights learned from the log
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

  const settings = Object.assign({ on: false, level: 1, otherLangs: false }, loadJSON(KEYS.settings, {}));
  const saveSettings = () => localStorage.setItem(KEYS.settings, JSON.stringify(settings));
  const featCache = loadJSON(KEYS.feat, {});
  const taste = loadJSON(KEYS.taste, {});
  const songMem = loadJSON(KEYS.songs, {});
  const slots = loadJSON(KEYS.slots, {});
  let log = loadJSON(KEYS.log, []);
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

  function contextPlaylist() {
    const ctx = Spicetify.Player.data?.context?.uri || Spicetify.Player.data?.context_uri || "";
    if (ctx.startsWith("spotify:playlist:") || ctx === LIKED_URI) return ctx;
    if (/^spotify:user:[^:]+:collection$/.test(ctx)) return LIKED_URI;
    if (/^spotify:user:[^:]+:playlist:/.test(ctx)) return "spotify:playlist:" + ctx.split(":").pop();
    return null;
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
    return items.map(normaliseTrack).filter((t) => t && !seen.has(t.uri) && seen.add(t.uri));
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

  function moodName(c) {
    if (!c) return null;
    const [e, v] = c;
    if (e >= 0.7) return v >= 0.5 ? "Hype" : "Intense";
    if (e >= 0.45) return v >= 0.5 ? "Feel-good" : "Moody";
    return v >= 0.5 ? "Chill" : "Mellow";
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
      if (!t?.uri || s.byUri.has(t.uri)) continue;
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
  //   profile = seedWeight × first song + 0.35 × usual sound for this time of day
  //           + 1.0 × average(songs you finished or liked) − 0.8 × average(songs you skipped)
  const seedWeight = () => (session.seedDropped ? 0 : Math.max(0.2, 1 - 0.2 * session.skipped.length));
  function profile() {
    const p = new Array(D).fill(0);
    const seed = vecOf(session.seedUri);
    if (seed) z(seed).forEach((x, i) => (p[i] += seedWeight() * x));
    const prior = slotPrior();
    if (prior && !session.seedDropped) z(prior).forEach((x, i) => (p[i] += 0.35 * x));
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
  // Like CineMatch's recommend.ts: a transparent weighted sum of sub-scores between 0 and 1.
  //
  //   Score = 0.30 Sound + 0.15 Provenance + 0.15 Library + 0.15 ArtistTaste + 0.10 SongMemory + 0.15 Freshness
  //
  //   Sound        cosine similarity to your taste profile, scaled to 0..1
  //   Provenance   share of your seeds (first song + songs you finished) that have this song among their 8 closest sounds
  //   Library      how much this song and its artist share your other playlists with your seeds
  //   ArtistTaste  (finished + 1) / (finished + skipped + 2) for the artist, halved per skip of theirs this session
  //   SongMemory   same for the song itself across sessions (fades over 30 days); being in Liked Songs counts as half a finish
  //   Freshness    1 − how close it sounds to what you skipped this session
  //
  // Once there's enough logged data, the weights are re-learned from your own finishes and skips
  // (logistic regression), and only used if they rank better than these on recent data.
  const PARTS = ["sound", "provenance", "library", "artist", "song", "fresh"];
  const HAND = { sound: 0.3, provenance: 0.15, library: 0.15, artist: 0.15, song: 0.1, fresh: 0.15 };
  const weights = () => (model?.use ? model.w : HAND);
  const NEIGHBOURS = 8;
  const CFG = Object.assign({ explore: 0.05, probes: 0, smooth: 0.3 }, window.__moodRadarCfg || {});

  function seedList() {
    const out = [];
    if (seedWeight() > 0.5) out.push({ uri: session.seedUri, v: vecOf(session.seedUri), first: true });
    for (const e of session.liked) if (e.w >= 1 && e.uri !== session.seedUri) out.push(e);
    return out.slice(-10);
  }

  function artistTaste(t) {
    const parts = t.artists.map((a) => {
      const k = a.name?.toLowerCase();
      const [f, s] = taste[k] || [0, 0];
      return ((f + 1) / (f + s + 2)) * Math.pow(0.5, session.artistSkips.get(k) || 0);
    });
    return parts.length ? mean(parts) : 0.5;
  }
  function songMemory(uri) {
    let [f, s] = memGet(idOf(uri));
    if (lib?.liked.has(uri)) f += 0.5; // in Liked Songs: a small nudge, not mood-specific
    return (f + 1) / (f + s + 2);
  }

  function scoreAll() {
    const now = nowPlayingUri();
    const prof = profile();
    const pool = [...session.byUri.keys()].filter((u) => u !== now && !session.played.has(u));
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

    const w = weights();
    const usual = settings.otherLangs ? usualLangs().usual : null;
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
        const raw = PARTS.reduce((s, k) => s + w[k] * p[k], 0);
        const origin = t.origin || "playlist";
        const lang = langOf(t);
        // Explore other languages: lift songs outside your usual languages, still ranked by mood
        const langBonus = settings.otherLangs && lang ? (usual.has(lang) ? -0.05 : 0.14) : 0;
        const s = raw + Math.random() * 0.03 + (ORIGIN_BONUS[origin] || 0) + langBonus;
        return { u, p, raw, s, zv: v, rv: vecOf(u), artist, origin, lang };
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
      first = list[0];
      first.src = "radar";
    }
    if (first) session.nextPick = { u: first.u, src: first.src || "radar" };

    // The rest: diversity + smooth transitions for the next 40 slots
    const rest = list.filter((c) => c !== first);
    const head = rest.slice(0, 40), tail = rest.slice(40);
    const out = first ? [first] : [];
    let prev = first || { zv: vecOf(now) && z(vecOf(now)), rv: vecOf(now), artist: session.byUri.get(now)?.artists[0]?.name?.toLowerCase() };
    while (head.length) {
      let bi = 0, bv = -Infinity;
      head.forEach((c, i) => {
        let val = c.s;
        if (c.zv && prev.zv) val -= Math.max(0, cosine(c.zv, prev.zv) - 0.9) * 1.5; // near-duplicate
        if (c.artist && c.artist === prev.artist) val -= 0.08; // same artist twice
        if (!session.shifted) val -= CFG.smooth * Math.max(0, jump(c.rv, prev.rv) - 0.25); // big jump in energy/tempo/loudness (not while the mood is changing)
        if (val > bv) (bv = val), (bi = i);
      });
      prev = head.splice(bi, 1)[0];
      out.push(prev);
    }
    const ranked = [...out, ...tail];

    // Explainable "Up next" (match % only with enough real data, like CineMatch)
    const strong = prof && session.liked.filter((e) => e.w >= 1).length >= 2;
    session.upNext = ranked.slice(0, 3).map((c, i) => {
      const t = session.byUri.get(c.u);
      const tags = [
        c.origin === "artist" ? `more from ${t?.artists[0]?.name}` : c.origin === "discover" ? "new find" : null,
        settings.otherLangs && c.lang ? LANG_NAMES[c.lang] : null,
      ].filter(Boolean);
      const name = (t?.name || "?") + (tags.length ? ` (${tags.join(", ")})` : "");
      if (i === 0 && session.nextPick.src === "random") return `${name} · random pick (keeps the stats honest)`;
      if (i === 0 && session.nextPick.src === "probe") return `${name} · trying a different sound`;
      if (!strong) return name;
      const pct = Math.min(97, Math.max(65, Math.round(65 + c.raw * 32)));
      const seed = bestSeed.get(c.u)?.[1];
      const seedName = seed && session.byUri.get(seed.uri)?.name;
      const why = seedName ? (seed.first ? ` · like ${seedName}` : ` · because you finished ${seedName}`) : "";
      return `${name} — ${pct}% match${why}`;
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
    console.log("[Mood Radar] queue re-ranked", { mood: moodName(session.centroid), upNext: session.upNext });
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
    log.push({
      t: Date.now(), id: idOf(uri), src: meta.src || "radar", sig: r3(sig), slot: slotOf(),
      raw: pick ? r3(pick.raw) : null, p: pick ? PARTS.map((k) => r3(pick.p[k])) : null, why: meta.why || null,
      o: t.origin || "playlist", lv: settings.level, lang: langOf(t), xl: settings.otherLangs ? 1 : 0,
    });
    if (log.length > 4000) log = log.slice(-4000);
    saveJSON(KEYS.log, log);
    if (sig === 0) return;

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
    updateMood(true);
    if ((log.length - (model?.fittedAt || 0)) >= 25) fitModel();
  }

  function updateMood(announce) {
    const name = moodName(session.centroid);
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
  const decisive = (e) => e.p && e.sig !== 0 && Math.abs(e.sig) >= 0.3;

  function metrics(days = 30) {
    const since = Date.now() - days * DAY;
    const recent = log.filter((e) => e.t >= since && e.sig !== 0);
    const group = (src) => {
      const g = recent.filter((e) => e.src === src);
      return { n: g.length, skip: g.length ? g.filter((e) => e.sig < 0).length / g.length : null, finish: g.length ? g.filter((e) => e.sig >= 1).length / g.length : null };
    };
    const w = weights();
    const scored = recent.filter(decisive).map((e) => ({ y: e.sig > 0 ? 1 : 0, s: PARTS.reduce((s, k, i) => s + w[k] * e.p[i], 0) }));
    return { radar: group("radar"), random: group("random"), probe: group("probe"), total: recent.length, auc: auc(scored) };
  }

  // Re-learn the weights from your own finishes and skips. Logistic regression on the six sub-scores,
  // trained on the older 80% of the log and checked on the newest 20%. Only used if it ranks clearly better.
  function fitModel() {
    const data = log.filter(decisive).map((e) => ({ x: e.p, y: e.sig > 0 ? 1 : 0 }));
    const fittedAt = log.length;
    if (data.length < 100 || data.filter((d) => d.y).length < 20 || data.filter((d) => !d.y).length < 20) {
      model = { ...(model || {}), fittedAt, n: data.length };
      saveJSON(KEYS.model, model);
      return;
    }
    const cut = Math.floor(data.length * 0.8);
    const train = data.slice(0, cut), test = data.slice(cut);
    const b = new Array(PARTS.length).fill(0);
    let b0 = 0;
    for (let it = 0; it < 600; it++) {
      const g = new Array(PARTS.length).fill(0);
      let g0 = 0;
      for (const d of train) {
        const zz = b0 + d.x.reduce((s, x, i) => s + b[i] * x, 0);
        const err = 1 / (1 + Math.exp(-zz)) - d.y;
        g0 += err;
        d.x.forEach((x, i) => (g[i] += err * x));
      }
      b0 -= (0.5 * g0) / train.length;
      b.forEach((_, i) => (b[i] -= 0.5 * (g[i] / train.length + 0.01 * b[i])));
    }
    const pos = b.map((x) => Math.max(0.02, x));
    const sum = pos.reduce((x, y) => x + y, 0);
    const learned = Object.fromEntries(PARTS.map((k, i) => [k, r3(pos[i] / sum)]));
    const evalW = (w) => auc(test.map((d) => ({ y: d.y, s: PARTS.reduce((s, k, i) => s + w[k] * d.x[i], 0) })));
    const aucLearned = evalW(learned), aucHand = evalW(HAND);
    const use = aucLearned != null && aucHand != null && aucLearned >= aucHand + 0.02;
    model = { w: learned, use, aucLearned, aucHand, n: data.length, fittedAt, at: Date.now() };
    saveJSON(KEYS.model, model, 0);
    console.log("[Mood Radar] model refit", model);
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
        playlistTracks: tracks, radioSeeds: new Set(), expanding: false, expandToken: null,
        played: new Set([seedUri]), judged: new Set(), userQueued: new Set(),
        centroid: null, mood: null, heard: 0, liked: [], skipped: [], artistSkips: new Map(),
        featCount: 0, statsAt: -1, skipStreak: 0, shifted: false, probe: 0, probes: [], nextPick: null,
        current: { uri: seedUri, src: "seed", score: null },
      };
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
  let cur = { uri: null, pos: 0, dur: 0, likedAtStart: false }, last = null, lastChangeAt = 0;
  Spicetify.Player.addEventListener("onprogress", () => {
    const uri = nowPlayingUri();
    if (uri !== cur.uri) {
      last = cur;
      cur = { uri, pos: 0, dur: 0, likedAtStart: false };
    }
    cur.pos = Spicetify.Player.getProgress?.() || 0;
    cur.dur = Spicetify.Player.getDuration?.() || cur.dur;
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
      startSession(true);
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
    if (!session.byUri.has(now) && !session.userQueued.has(now)) {
      session = null; // switched playlists: follow it, seeded by the new song
      startSession(true);
      return;
    }
    if (session.judged.has(now)) {
      // You went back to a song: replaying it is a strong "yes"
      session.judged.delete(now);
      learn(now, 0.8, { src: "replay", score: null, why: "replayed" });
    }
    session.played.add(now);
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
  const CSS = `
  .mrd-pill { position:fixed; right:24px; bottom:166px; z-index:9999; display:flex; align-items:center; gap:8px;
    padding:6px 6px 6px 12px; border-radius:999px; background:rgba(24,24,24,.92); color:#fff; font:600 12px/1 system-ui, sans-serif;
    box-shadow:0 4px 12px rgba(0,0,0,.5); border:1px solid rgba(255,255,255,.12); cursor:pointer; user-select:none; }
  .mrd-pill:hover { border-color:rgba(255,255,255,.3); }
  .mrd-pill.off { padding:6px 12px; color:#b3b3b3; }
  .mrd-pill button { border:none; background:rgba(255,255,255,.1); color:#fff; width:20px; height:20px; border-radius:50%; cursor:pointer; font-size:11px; }
  .mrd-pill button:hover { background:rgba(255,255,255,.25); }
  .mrd-dot { width:8px; height:8px; border-radius:50%; background:var(--spice-button, #1db954); animation:mrd-pulse 1.6s infinite ease-in-out; }
  .mrd-pill.off .mrd-dot { background:#666; animation:none; }
  @keyframes mrd-pulse { 50% { opacity:.4 } }
  .mrd-panel { position:fixed; right:24px; bottom:206px; z-index:9999; width:340px; max-height:calc(100vh - 240px); overflow:auto; padding:16px 18px;
    border-radius:14px; background:#181818; color:#fff; font:13px/1.45 system-ui, sans-serif; box-shadow:0 16px 48px rgba(0,0,0,.6);
    border:1px solid rgba(255,255,255,.1); }
  .mrd-panel h3 { margin:0 0 2px; font-size:16px; }
  .mrd-panel .sub { color:#b3b3b3; font-size:12px; margin-bottom:10px; }
  .mrd-panel .sec { margin-top:12px; font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:#8a8a8a; }
  .mrd-panel .row { display:flex; justify-content:space-between; gap:10px; padding:3px 0; }
  .mrd-panel .row b { font-weight:600; }
  .mrd-panel .bar { height:6px; border-radius:3px; background:#2a2a2a; margin:2px 0 6px; overflow:hidden; }
  .mrd-panel .bar i { display:block; height:100%; background:var(--spice-button, #1db954); }
  .mrd-panel .bar.grey i { background:#777; }
  .mrd-panel .note { color:#8a8a8a; font-size:11px; margin-top:4px; }
  .mrd-panel ol { margin:4px 0 0; padding-left:18px; }
  .mrd-seg { display:flex; gap:4px; margin-top:6px; background:#242424; padding:3px; border-radius:999px; }
  .mrd-seg button { flex:1; border:none; background:none; color:#b3b3b3; padding:6px 4px; border-radius:999px; cursor:pointer; font:600 11px system-ui, sans-serif; }
  .mrd-seg button.on { background:#fff; color:#000; }
  .mrd-check { display:flex; align-items:center; gap:8px; margin-top:10px; cursor:pointer; font-weight:600; }
  .mrd-check input { accent-color:var(--spice-button, #1db954); width:15px; height:15px; }
  .mrd-test { white-space:pre-wrap; background:#0d0d0d; border-radius:8px; padding:8px; font:11px/1.45 ui-monospace, Menlo, monospace; margin:10px 0 0; color:#ddd; }
  .mrd-panel .btns { display:flex; gap:8px; margin-top:14px; }
  .mrd-panel .btns button { flex:1; border:1px solid rgba(255,255,255,.2); background:none; color:#fff; border-radius:999px; padding:7px 10px; cursor:pointer; font-size:12px; font-weight:600; }
  .mrd-panel .btns button:hover { border-color:#fff; }
  .mrd-panel .btns button.danger.armed { background:#e22134; border-color:#e22134; }`;
  const st = document.createElement("style");
  st.textContent = CSS;
  document.head.appendChild(st);

  const pill = document.createElement("div");
  pill.className = "mrd-pill";
  pill.innerHTML = `<span class="mrd-dot"></span><span class="mrd-text"></span><button title="Turn Mood Radar off">✕</button>`;
  pill.onclick = (e) => {
    if (e.target.tagName === "BUTTON" || !settings.on) toggle();
    else togglePanel();
  };
  document.body.appendChild(pill);

  function renderPill() {
    const on = settings.on;
    pill.classList.toggle("off", !on);
    pill.querySelector("button").style.display = on ? "" : "none";
    const text = pill.querySelector(".mrd-text");
    if (!on) {
      text.textContent = "Mood Radar";
      pill.title = "Turn on Mood Radar: it learns your mood from what you skip and finish, and reorders the playlist to match";
      return;
    }
    pill.title = "Click for details";
    if (!session) text.textContent = starting ? "Reading playlist…" : "Radar: waiting for a playlist";
    else if (session.shifted) text.textContent = "Mood: finding it…";
    else text.textContent = session.mood ? `Mood: ${session.mood}` : featBroken ? "Learning from your skips" : "Reading your mood…";
    if (session && (settings.level > 1 || settings.otherLangs)) text.textContent += ` · L${settings.level}${settings.otherLangs ? " 🌐" : ""}`;
    if (panel) renderPanel();
  }

  let panel = null;
  let lastTest = null;
  function hidePanel() {
    panel?.remove();
    panel = null;
  }
  function togglePanel() {
    if (panel) return hidePanel();
    panel = document.createElement("div");
    panel.className = "mrd-panel";
    document.body.appendChild(panel);
    renderPanel();
  }
  const pct = (x) => (x == null ? "–" : Math.round(x * 100) + "%");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function renderPanel() {
    if (!panel) return;
    const m = metrics();
    const c = session?.centroid;
    const like = c && closestPlaylist(c);
    const usual = slotPrior();
    const w = weights();
    const fair = m.random.n >= 15 && m.radar.n >= 30;
    panel.innerHTML = `
      <h3>${esc(session?.mood ? "Mood: " + session.mood : "Mood Radar")}</h3>
      <div class="sub">${session ? `${session.heard} songs judged this session` : "Play something from a playlist"}${like ? ` · feels like your “${esc(like)}” playlist` : ""}</div>
      <div class="sec">Songs from</div>
      <div class="mrd-seg">${[1, 2, 3].map((l) => `<button data-level="${l}" class="${settings.level === l ? "on" : ""}">${l}. ${LEVELS[l]}</button>`).join("")}</div>
      <div class="note">${{ 1: "Only songs in the playlist you're playing.", 2: "Also other popular songs by the artists in this playlist.", 3: "Also Spotify's song radio and related artists, for songs you may never have heard." }[settings.level]}${session?.expanding ? " Finding songs…" : ""}</div>
      <label class="mrd-check"><input type="checkbox" class="xl" ${settings.otherLangs ? "checked" : ""}> Explore other languages</label>
      ${settings.otherLangs ? (() => {
        const u = usualLangs();
        const list = u.shares.slice(0, 3).map(([l, sh]) => `${LANG_NAMES[l] || l} ${pct(sh)}`).join(", ");
        return `<div class="note">${list ? `You mostly listen in ${esc(list)}. ` : ""}Songs in other languages get pushed up, still matched to your mood.${settings.level === 1 ? " Works best with level 2 or 3, since one playlist rarely has many." : ""}</div>`;
      })() : ""}
      ${c ? `<div class="sec">Current sound</div>
        ${[["Energy", c[0]], ["Positivity", c[1]], ["Danceability", c[2]], ["Rap / speech", c[5]]].map(([n, x]) => `<div class="row"><span>${n}</span><b>${pct(x)}</b></div><div class="bar"><i style="width:${pct(x)}"></i></div>`).join("")}` : ""}
      ${usual ? `<div class="note">Usually ${esc(moodName(usual))} in the ${slotOf()}, so that's the starting point at this time.</div>` : ""}
      ${session?.upNext?.length ? `<div class="sec">Up next</div><ol>${session.upNext.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : ""}
      <div class="sec">Accuracy, last 30 days</div>
      <div class="row"><span>Radar picks skipped</span><b>${pct(m.radar.skip)} <span style="color:#8a8a8a">of ${m.radar.n}</span></b></div>
      <div class="bar"><i style="width:${pct(m.radar.skip)}"></i></div>
      <div class="row"><span>Random picks skipped</span><b>${pct(m.random.skip)} <span style="color:#8a8a8a">of ${m.random.n}</span></b></div>
      <div class="bar grey"><i style="width:${pct(m.random.skip)}"></i></div>
      <div class="note">${fair
        ? m.radar.skip < m.random.skip
          ? `Radar picks get skipped ${Math.round((m.random.skip - m.radar.skip) * 100)} points less than plain shuffle.`
          : "Radar isn't beating plain shuffle yet. It needs more listening, or this playlist is very uniform."
        : "About 1 in 20 picks is random on purpose, to compare against plain shuffle. Needs ~15 random picks for a fair comparison."}</div>
      <div class="row" style="margin-top:6px"><span title="How often a song you finished was ranked above one you skipped. 50% = coin flip.">Ranking accuracy (AUC)</span><b>${m.auc == null ? "needs more data" : pct(m.auc)}</b></div>
      <div class="sec">Weights ${model?.use ? "(learned from you)" : "(default)"}</div>
      ${PARTS.map((k) => `<div class="row"><span>${{ sound: "Sound match", provenance: "Near your seeds", library: "Shares your playlists", artist: "Artist you finish", song: "Song you finish", fresh: "Unlike your skips" }[k]}</span><b>${pct(w[k])}</b></div>`).join("")}
      <div class="note">${model?.aucLearned != null
        ? `Learned weights: ${pct(model.aucLearned)} vs default ${pct(model.aucHand)} on your newest data. ${model.use ? "Using learned." : "Keeping default (not clearly better)."}`
        : `Re-learns the weights from your listening after 100 clear finishes/skips (${log.filter(decisive).length} so far).`}</div>
      ${lib ? `<div class="note">Library: ${lib.pls.length} playlists, ${lib.trackPl.size} songs indexed.</div>` : ""}
      <div class="btns"><button class="test">Run self-test</button><button class="copy">Copy log</button><button class="danger reset">Reset learning</button></div>
      ${lastTest ? `<pre class="mrd-test">${esc(lastTest)}</pre><div class="btns"><button class="copytest">Copy self-test results</button></div>` : ""}`;
    panel.querySelectorAll(".mrd-seg button").forEach((b) => (b.onclick = () => setLevel(+b.dataset.level)));
    panel.querySelector(".xl").onchange = (e) => {
      settings.otherLangs = e.target.checked;
      saveSettings();
      if (session) scheduleRequeue(0);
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
        reset.textContent = "Click again to reset";
        setTimeout(() => reset.isConnected && (reset.classList.remove("armed"), (reset.textContent = "Reset learning")), 3000);
        return;
      }
      for (const o of [taste, songMem, slots]) for (const k of Object.keys(o)) delete o[k];
      log = [];
      model = null;
      [KEYS.taste, KEYS.songs, KEYS.slots, KEYS.log, KEYS.model].forEach((k) => localStorage.removeItem(k));
      Spicetify.showNotification("Mood Radar forgot what it learned (audio analysis is kept).");
      renderPanel();
    };
  }
  document.addEventListener("mousedown", (e) => {
    if (panel && !panel.contains(e.target) && !pill.contains(e.target)) hidePanel();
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
  if (model == null && log.length >= 100) fitModel();
  if (settings.on) setTimeout(() => startSession(true), 2000);
  setTimeout(() => settings.on && !lib && buildLibrary(), 4000);
})();
