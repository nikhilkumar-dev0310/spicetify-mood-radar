// NAME: Mood Radar
// AUTHOR: Nikhil Kumar
// DESCRIPTION: Turn it on while a playlist plays. The song you start with sets the mood, then Mood Radar learns from what you skip, finish, replay or like, and keeps reordering what's next to match. Choose how far it reaches: your playlist, its artists, or all of Spotify, and optionally explore other languages.

// This file is a small loader. It asks GitHub for the newest commit and loads the real code
// (src/moodRadar.core.js) pinned to that commit, so every update reaches you after a Spotify restart
// without waiting for jsDelivr's cache of @main to expire.
(async function moodRadarLoader() {
  if (window.__moodRadarRunning || window.__moodRadarLoading) return;
  window.__moodRadarLoading = true;
  const REPO = "nikhilkumar-dev0310/spicetify-mood-radar";
  const FILE = "src/moodRadar.core.js";
  const KEY = "moodRadar:loaderSha";
  const load = (ref) =>
    new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.charset = "utf-8"; // the code has non-English letters (Hindi, Punjabi word lists)
      s.src = `https://cdn.jsdelivr.net/gh/${REPO}@${ref}/${FILE}`;
      s.onload = resolve;
      s.onerror = () => (s.remove(), reject(new Error("couldn't load " + ref)));
      document.head.appendChild(s);
    });

  let sha = null;
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, { headers: { Accept: "application/vnd.github.sha" } });
    if (r.ok) sha = (await r.text()).trim();
  } catch (_) {}
  if (sha && /^[0-9a-f]{40}$/.test(sha)) localStorage.setItem(KEY, sha);
  else sha = localStorage.getItem(KEY); // offline or rate-limited: use the last version we saw

  for (const ref of [sha, "main"].filter(Boolean)) {
    try {
      await load(ref);
      console.log("[Mood Radar] loaded version", ref.slice(0, 7));
      return;
    } catch (e) {
      console.warn("[Mood Radar]", e.message);
    }
  }
})();
