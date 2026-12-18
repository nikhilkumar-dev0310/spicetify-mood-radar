# Mood Radar

A Spicetify extension that reads your mood while you listen and keeps reordering the playlist to match it. It only plays songs from the playlist you're playing (or Liked Songs), nothing from outside.

![Mood Radar preview](preview.png)

## How to use

1. Start any song from a playlist or Liked Songs. That song sets the starting mood.
   Pick a level (playlist only, its artists, or all of Spotify) in the panel if you want more than the playlist.
2. Click the **Mood Radar** pill in the bottom-right corner, or its button next to the heart in the player bar (or press **Cmd+Shift+Y** / **Ctrl+Shift+Y**, or use the profile menu).
3. Listen normally. Finish what you like, skip what doesn't fit, ♥ what you love. The queue updates after every song.

The first time you open the panel, a short card explains how it works.

Click the pill to open the panel. The mood wheel at the top shows the 16 moods around its edge and where your listening sits inside it, with energy going up and positivity going right. Each song you finish leaves a filled dot and each skip a hollow one, and the colour follows the mood. Below it you choose where songs come from, switch on other languages, and see what's up next and why. *How well it's working* has the accuracy numbers, the weights and the self-test. Click ✕ on the pill to turn Mood Radar off. It stays on between restarts and follows you if you switch playlists. The panel shows which playlist it's working on. When a playlist runs out and Spotify autoplay starts playing its own picks, Mood Radar pauses instead of adopting them, and picks up again when you play your playlist.

## Correcting it

The mood is a guess, so every guess is easy to correct. Each change shows up in Up next straight away, and you can undo it.

- **Up next** can be collapsed with the + / − on its header. Collapsed, it still shows the next song, and it stays the way you left it. Hover a song for **Not this mood** (fine song, wrong for right now) or **Not for me** (hidden for 30 days). Each song has a label instead of a percentage: **Strong**, **Good** or **Exploring**. Hover the label for the odds. Once it has about 20 songs of history, those are real odds from your own listening: "about 7 in 10 songs scored like this get finished". Each song gets one specific reason, taken from your strongest signal: a song you added, liked or replayed counts more than one you only finished.
- **Steer it:** **More upbeat**, **Calmer**, **More like this song**, **Less** plus the current artist (for 7 days) and **Other languages**. Or type it: "sad", "hindi", "more upbeat", "no Badshah", "more Seedhe Maut". Nudges fade over the next five songs.
- **Mood goal:** **Match my mood** follows you. **Take me to…** lets you pick a mood, and it gets there over 2 to 4 songs, one step at a time, starting from where you are. The route is drawn on the wheel. If the goal is a low mood such as Heartbreak, it goes back to following you after 8 songs there.
- **What it thinks:** the current guess, how sure it is, and the three strongest reasons, from your own listening only. **More of this** and **Less of this** confirm or reject it. Everything you've hidden is listed with its date, with an Undo for each.
- **Restore playlist order** turns Mood Radar off and puts your playlist's own order back from the current song. Turning it off from the pill offers the same thing.

## Privacy and control

- **Don't learn from this session:** it still follows what you do now, but nothing carries over.
- **Right-click any song → Mood Radar: don't learn from this song:** for a song someone else played, or one you played for a one-off reason.
- **Quiet mode:** no pop-ups except Undo and errors. Even without it, mood changes are only announced once the new mood has held for two songs, at most every 3 minutes, and one pop-up replaces the last.
- **Show the floating pill:** switch it off to use only the player bar button.

## Moods

Mood Radar knows 16 moods. Each one is a typical sound, described by the features that matter for it: energy, positivity, danceability, tempo, acousticness, speechiness (how rap-like), instrumentalness and loudness.

| | Moods |
|---|---|
| Bright and energetic | Hype, Party, Groovy, Feel-good |
| Dark and energetic | Rage, Intense, Gritty, Swagger |
| Dark and calm | Moody, Late night, Heartbreak, Melancholic |
| Bright and calm | Chill, Romantic, Dreamy, Focus |

Your current mood is whichever one your recent listening sounds closest to. A soft halo around the dot on the wheel shows how sure it is: wider means less sure. Colours follow how most people match music to colour: energetic, happy moods are lighter and more saturated, calm, sad ones darker and greyer. Once a mood holds, the panel gives your listening a name in the style of Spotify's daylist, such as *late-night melancholy friday*. When a second mood is nearly as close, the panel says *Leaning Late night*, for example. A new mood has to be clearly closer before the label changes, so it doesn't flicker between neighbours. In the panel they sit around a wheel, each with its own colour, and the pill and panel take on the colour of your current mood.

## Variety

Mood Radar never plays the same song twice in a session, and keeps anything you've heard in the last 4 hours out of the queue, even across Spotify restarts. It also recognises the same song under different Spotify IDs (single, album, deluxe or regional copies), so those don't sneak back in as "new" songs.

On top of that, the **Variety** setting in the panel decides how much it mixes things up:

| Setting | What it does |
|---|---|
| **Familiar** | Sticks closer to your favourite artists |
| **Balanced** (default) | Spreads artists out and keeps recent songs from coming back too soon |
| **Explore** | Pushes hard for artists and songs you haven't heard lately |

These are fixed rules, separate from the learning, so learning what you like can't turn into the same few artists on loop.

## Songs you add to the queue

Anything you add with **Add to queue** always plays before Mood Radar's picks. Its own next pick waits until your song ends.

Mood Radar also takes your song as a strong sign of how you feel right now:

- It reads your song's sound and moves the mood towards it straight away. Your pick counts 2.5 times as much as a song you finished, and the older picture of your mood fades.
- The songs after yours are re-picked to match it. You'll see a notification such as "following “Tum Hi Ho”, Swagger → Melancholic".
- In the panel, your songs appear at the top of Up next, tagged "You added".
- If you skip your own pick in its first 30%, Mood Radar takes that as a change of heart and stops following it.

## Levels: how far it reaches

Open the panel (click the pill) and pick where songs can come from:

| Level | Songs from |
|---|---|
| **1. This playlist** | Only the playlist you're playing (default) |
| **2. + its artists** | Also other popular songs by the main artists in that playlist |
| **3. + all of Spotify** | Also Spotify's song radio and related artists, for songs you may never have heard. Every few songs you finish, it pulls in that song's radio too, so new finds follow your mood |

Everything is still ranked by your mood. Songs from your own playlist get a slight edge, so outside songs have to fit a little better to come first. The panel's *Up next* marks them as *more from …* or *new find*. Going back to a lower level removes the outside songs from the queue.

## Explore other languages

Tick **Explore other languages** in the panel to hear songs in languages you don't usually listen to, still matched to your mood. Mood Radar works out your usual languages from your library and shows them (for example *Hindi/Urdu 62%, Punjabi 21%*). Anything under 15% of your library counts as "other" and gets pushed up.

Spotify doesn't say what language a song is in, so Mood Radar guesses from the title: its script (Devanagari, Gurmukhi, Tamil, Hangul…) or common words (Hindi, Punjabi, Spanish, English and others). For short or unclear titles it goes by what that artist usually sings in. It works best with level 2 or 3, since one playlist rarely has many songs in other languages.

## How it works

The ranking follows the same idea as the CineMatch recommender: a transparent weighted sum, so every pick can be explained. It's split into a part about how songs **sound**, which is fixed, and a part about what you **do**, which it learns.

```
Score = 5 × (0.30 Sound + 0.15 Provenance + 0.15 Freshness)      fixed, never learned
      + learned weights × behaviour features                      learned from what you do
```

| Sound part (fixed) | What it measures |
|---|---|
| **Sound** | Cosine similarity between the song and your taste profile |
| **Provenance** | How many of your seed songs (the first song and songs you finished) have this song among their 8 closest-sounding songs |
| **Freshness** | How different it sounds from what you skipped this session |

| Behaviour part (learned) | What it measures |
|---|---|
| **Shares your playlists** | How much this song and its artist share your *other* playlists with your seed songs. Your playlists are groups you made yourself, so they show which genres and moods go together for you |
| **Artists you finish** | (finished + 1) / (finished + skipped + 2), with a head start for artists you've put in several playlists, halved per skip this session |
| **Songs you finish** | The same for the song itself, fading over 30 days. Liked Songs and songs that are in several of your playlists get a head start |
| **Same artist as your last finished song / last skip** | What just happened in this session |
| **In a playlist with your last finished song** | Follows the thread of what you're enjoying right now |
| **Favourites when you're skipping a lot** | Whether your favourite songs and artists matter more when nothing seems to fit |
| **Favourites at the start of a session** | Whether you like to start with songs you know |

**How it learns.** After every song you finish or skip, the behaviour weights are updated a little (an online Bayesian logistic regression). They start at sensible defaults, old evidence slowly fades so it keeps up with you, and it keeps track of how sure it is about each one. The next song is picked with Thompson sampling: each pick uses weights drawn from what it currently believes, so it tries things it's unsure about early on and settles down once it's sure. The panel's *What it has learned about you* shows each weight and whether it helps or hurts.

**A cold start that isn't cold.** Before it has heard you, it already uses your curation: artists and songs you've put in several playlists start ahead, Liked Songs count, and a playlist name like *Gym*, *sad songs* or *late night* nudges the first picks towards that mood. The name hint fades as soon as you've finished two songs.

### What it learns from

| You… | Signal |
|---|---|
| Finish a song | +1 |
| ♥ it while it plays | +1.5 (or +1 if you skip it after) |
| Go back and replay it | +0.8 |
| Hear most of it | +0.4 |
| Skip after 30 s | −0.3 |
| Skip in 10–30 s | −0.6 |
| Skip in under 10 s | −1 |
| Skip quickly through songs while browsing | ignored |

### Sound

Each song gets 10 audio features: energy, positivity, danceability, tempo, acousticness, speechiness (rap vs singing), instrumentalness, loudness, liveness and major/minor key. They're standardised within the playlist, so even an all-hip-hop playlist spreads out into softer and harder songs. Your whole library is analysed slowly in the background and saved, so it's only done once.

### Mood changes and time of day

- **Mood changes:** if you skip 3 songs in a row, Radar assumes your mood changed, drops the old profile and follows what you do next. While it's finding the new mood, familiar artists and songs count less, since your old favourites may not fit now. The pill shows *finding it…* until you finish two songs.
- **Time of day:** Radar remembers the usual sound of what you finish in the morning, afternoon, evening and at night, and uses it as a starting point.
- **Smooth transitions:** the next few songs avoid big jumps in energy, tempo and loudness, near-duplicates, and the same artist twice in a row.

### Measuring accuracy

- **Your own baseline:** while Mood Radar is off, it notes how often you skip songs from playlists. Once it has 15 of those, the panel compares your skips with and without Mood Radar.
- **Random baseline:** about 1 in 20 picks is a random song from the playlist, on purpose. The panel compares how often Radar's picks get skipped vs random ones, which is a fair "Radar vs plain shuffle" test.
- **What it has learned** is a plain sentence first. The raw weights, self-test, log and reset are under *Advanced*.
- **Prediction accuracy (AUC):** how often a song you finished was predicted higher than one you skipped. Every prediction is logged *before* that song's outcome is learned, so the number can't flatter itself. 50% is a coin flip.
- **Run self-test** checks every part that depends on your Spotify version (audio features, queue control, artist pages, song radio, whether outside songs really play, the player bar button and the right-click menu) and shows ✅/❌ for each, with a button to copy the results.
- **Copy log** exports everything. **Reset learning** forgets it, but keeps the audio analysis.

All data stays in Spotify on your computer.

## Your week in moods

*How well it's working → Your week in moods* shows a receipt of your week: the share of each mood, the song you finished most in each, how many skips it saved you compared with random picks, and your languages. Copy it as an image or text to share it. It's worked out on your computer from Mood Radar's own log.

## Works well with Mood Shuffle

Use [Mood Shuffle](https://github.com/nikhilkumar-dev0310/spicetify-mood-shuffle) to pick an artist to start with. With Mood Radar on, their first song becomes the seed and Radar takes over the order from there.

## Install

**Marketplace:** search for **Mood Radar** and click Install.

**Manual:**

```bash
cp src/moodRadar.core.js ~/.config/spicetify/Extensions/moodRadar.js
spicetify config extensions moodRadar.js
spicetify apply
```

## Notes

- The `moodRadar.js` the Marketplace installs is a small loader: it asks GitHub for the newest commit and loads `src/moodRadar.core.js` pinned to it, so updates arrive after a Spotify restart. The real code is in `src/`.

- Only the behaviour part is learned. Spotify's terms don't allow training machine-learning models on Spotify content, so the sound part uses fixed weights and is never learned from.

- Spotify's shuffle button turns off while Mood Radar is on, because Radar sets the order itself.
- Spotify's public audio-features API is closed, so Mood Radar uses the internal endpoint the Spotify app itself uses. If that ever stops working, it keeps learning from your skips and finishes per artist.
