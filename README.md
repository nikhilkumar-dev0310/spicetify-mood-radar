# Mood Radar

A Spicetify extension that reads your mood while you listen and keeps reordering the playlist to match it. It only plays songs from the playlist you're playing (or Liked Songs), nothing from outside.

![Mood Radar preview](preview.png)

## How to use

1. Start any song from a playlist or Liked Songs. That song sets the starting mood.
   Pick a level (playlist only, its artists, or all of Spotify) in the panel if you want more than the playlist.
2. Click the **Mood Radar** pill in the bottom-right corner (or press **Cmd+Shift+Y** / **Ctrl+Shift+Y**, or use the profile menu).
3. Listen normally. Finish what you like, skip what doesn't fit, ♥ what you love. The queue updates after every song.

Click the pill to open the panel. The mood wheel at the top shows the 16 moods around its edge and where your listening sits inside it, with energy going up and positivity going right. Each song you finish leaves a filled dot and each skip a hollow one, and the colour follows the mood. Below it you choose where songs come from, switch on other languages, and see what's up next and why. *How well it's working* has the accuracy numbers, the weights and the self-test. Click ✕ on the pill to turn Mood Radar off. It stays on between restarts and follows you if you switch playlists.

## Moods

Mood Radar knows 16 moods. Each one is a typical sound, described by the features that matter for it: energy, positivity, danceability, tempo, acousticness, speechiness (how rap-like), instrumentalness and loudness.

| | Moods |
|---|---|
| Bright and energetic | Hype, Party, Groovy, Feel-good |
| Dark and energetic | Rage, Intense, Gritty, Swagger |
| Dark and calm | Moody, Late night, Heartbreak, Melancholic |
| Bright and calm | Chill, Romantic, Dreamy, Focus |

Your current mood is whichever one your recent listening sounds closest to. When a second mood is nearly as close, the panel says *Leaning Late night*, for example. A new mood has to be clearly closer before the label changes, so it doesn't flicker between neighbours. In the panel they sit around a wheel, each with its own colour, and the pill and panel take on the colour of your current mood.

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

The ranking follows the same idea as the CineMatch recommender: a transparent weighted sum of scores between 0 and 1, so every pick can be explained.

```
Score = 0.30 Sound + 0.15 Provenance + 0.15 Library + 0.15 ArtistTaste + 0.10 SongMemory + 0.15 Freshness
```

| Part | What it measures |
|---|---|
| **Sound** | Cosine similarity between the song and your taste profile |
| **Provenance** | How many of your seed songs (the first song and songs you finished) have this song among their 8 closest-sounding songs |
| **Library** | How much this song and its artist share your *other* playlists with your seed songs. Your playlists are groups you made yourself, so they show which genres and moods go together for you |
| **ArtistTaste** | How often you finish vs skip this artist: (finished + 1) / (finished + skipped + 2), halved per skip this session |
| **SongMemory** | The same for the song itself across sessions, fading over 30 days. Being in Liked Songs counts as half a finish |
| **Freshness** | How different it sounds from what you skipped this session |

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

- **Mood changes:** if you skip 3 songs in a row, Radar assumes your mood changed, drops the old profile and follows what you do next. The pill shows *finding it…* until you finish two songs.
- **Time of day:** Radar remembers the usual sound of what you finish in the morning, afternoon, evening and at night, and uses it as a starting point.
- **Smooth transitions:** the next few songs avoid big jumps in energy, tempo and loudness, near-duplicates, and the same artist twice in a row.

### Measuring accuracy

- **Baseline:** about 1 in 20 picks is a random song from the playlist, on purpose. The panel compares how often Radar's picks get skipped vs random ones, which is a fair "Radar vs plain shuffle" test.
- **Ranking accuracy (AUC):** how often a song you finished was ranked above one you skipped. 50% is a coin flip.
- **Learned weights:** after 100 clear finishes and skips, Radar fits its own weights with logistic regression on your history. It checks them on your newest 20% of listening and only switches if they rank at least 2 points better than the defaults.
- **Run self-test** checks every part that depends on your Spotify version (audio features, queue control, artist pages, song radio, whether outside songs really play) and shows ✅/❌ for each, with a button to copy the results.
- **Copy log** exports everything. **Reset learning** forgets it, but keeps the audio analysis.

All data stays in Spotify on your computer.

## Works well with Mood Shuffle

Use [Mood Shuffle](https://github.com/nikhilkumar-dev0310/spicetify-mood-shuffle) to pick an artist to start with. With Mood Radar on, their first song becomes the seed and Radar takes over the order from there.

## Install

**Marketplace:** search for **Mood Radar** and click Install.

**Manual:**

```bash
cp moodRadar.js ~/.config/spicetify/Extensions/
spicetify config extensions moodRadar.js
spicetify apply
```

## Notes

- Spotify's shuffle button turns off while Mood Radar is on, because Radar sets the order itself.
- Spotify's public audio-features API is closed, so Mood Radar uses the internal endpoint the Spotify app itself uses. If that ever stops working, it keeps learning from your skips and finishes per artist.
