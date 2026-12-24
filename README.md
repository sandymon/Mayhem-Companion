# Mayhem Companion

A Porofessor-style desktop companion for League of Legends **ARAM: Mayhem**. Builds come from
[metasrc.com](https://www.metasrc.com/lol/mayhem/tier-list).

It sits next to the League client and:

- **Finds your champion automatically** in champion select (and when you start it mid-game), then
  loads that champion's ARAM: Mayhem build from metasrc.
- **Build tab:** summoner spells, starting items, build order with components, slot 4/5/6
  options, boots, elixirs and the skill order.
- **Which augment to pick, in game:** when the game offers you 3 augments, the app reads their names off
  your screen and marks the best one with **BEST PICK** right on the card, plus a tier label on the other
  two. Reroll a card and the labels update within about a second. The same pick shows at the top of the
  companion window.
- **Augments tab:** metasrc's best Silver/Gold/Prismatic augments for your champion, plus every augment
  with its tier. The app opens this tab by itself when the game starts.
- **Bench tab (ARAM):** tiers for your team and the bench, and a note when the bench has a better
  pick than your champion. Click any champion to preview their build.
- **Item set import:** puts a "Mayhem &lt;Champion&gt;" item set in your in-game shop. It's on by default for
  ARAM: Mayhem games, and you can also use the button. Your own item sets are never changed.
- **Summoner spells:** one click to apply the recommended spells (Flash stays on the key you already
  use). There's an optional setting to do this automatically.
- Look up any champion by name, even when League isn't running.

## Download

For Windows 10 or 11 (64-bit). Nothing else to install.

1. Get `Mayhem-Companion-win-x64.zip` from the
   [latest release](https://github.com/sandymon/Mayhem-Companion/releases/latest).
2. Right-click the zip, choose **Extract All**, and keep the extracted files together. The app doesn't
   work from inside the zip.
3. Run `Mayhem Companion.exe`.

The app isn't code-signed, so Windows may show "Windows protected your PC" the first time. If you
downloaded it from the link above, choose **More info**, then **Run anyway**.

When you get a champion in ARAM: Mayhem, it adds an item set to your in-game shop. To stop that, open
the settings (gear icon) before you queue. To remove the app, delete its folder and
`%APPDATA%\mayhem-companion`.

## Run it from the source code

You need [Node.js](https://nodejs.org) 18 or newer.

```powershell
npm install
```

```powershell
npm start
```

### As an .exe

Build a Windows app you can start with a double-click (needs `npm install` first):

```powershell
npm run package
```

It ends up in `dist\Mayhem Companion-win32-x64\`, with `Mayhem Companion.exe` inside. That
whole folder is the app (about 360 MB). Keep the files together, or copy the whole folder
somewhere else. After changing the code, run `npm run package` again. The .exe and
`npm start` share settings and saved data, and only one of them runs at a time: starting
the second one just brings the first one's window to the front.

To put a shortcut on your desktop (it opens the .exe if you've built it, otherwise the
`npm start` version):

```powershell
powershell -ExecutionPolicy Bypass -File .\create-shortcut.ps1
```

## Using it

1. Start the companion, then League (in either order). The status line turns green once it connects.
2. Queue for ARAM: Mayhem. Your build appears when you get a champion, and it updates when you reroll
   or swap from the bench.
3. When the game offers augments, the best one gets a green **BEST PICK** label and a glow over its name.
   Reroll any card and the labels follow. This needs the game in **Borderless** or **Windowed** mode
   (in exclusive Fullscreen, nothing can be drawn over the game, but the pick still shows in the window).
4. Press **Alt+Shift+A** to show or hide the window. Turn on "Keep this window on top" (the pin)
   to keep it over the game.

Settings (the gear icon) are saved between runs. You can turn off augment reading, or only the labels
over the game.

### How the augment pick is chosen

The best pick is the augment with the highest metasrc tier **for your champion**. If metasrc has no tier
for that augment on your champion, its tier across all champions is used and labeled "all champs". Ties
go to the one metasrc lists higher for your champion. The labels show tier letters only, never win rates:
Riot doesn't allow apps to show augment win rates.

An augment metasrc doesn't know yet (new or removed) shows "?" and "no metasrc data".

### If it misses a pick

When the reader can't read all 3 cards, or the labels disappear while the cards are still up, it keeps
that screen (only the strip of your game monitor where the card names are) in this folder on your PC:

```powershell
explorer "$env:APPDATA\mayhem-companion\augment-misses"
```

Only the newest 20 are kept, and nothing is uploaded. Those screens show exactly what went wrong, so they're
the thing to share when reporting a problem. You can turn this off in settings.

## How it works

| Part | File | What it does |
| --- | --- | --- |
| Client connector | `src/lcu.js` | Reads the League client's local lockfile to get its port and token, then polls `127.0.0.1` for the game phase, queue, your champion and the bench. It also writes item sets and spells. |
| metasrc scraper | `src/metasrc.js`, `src/extractors.js` | Loads `metasrc.com/lol/mayhem/champions/<champ>/build` in a hidden Chromium window, reads the build from the page, and caches it for 3 hours. Only metasrc pages are loaded there: no ads or trackers. |
| Item sets | `src/itemset.js` | Turns a build into a League item set and the spell IDs. |
| Augment reader | `src/augments.js`, `src/ocr/`, `src/renderer/capture.*` | Only while you're in an ARAM: Mayhem game: keeps a 3-frames-per-second stream of your screen, reads the strip where the card names sit every 0.8 seconds with Windows' built-in text recognition, and matches it to metasrc's augment names. Windows' reader sometimes returns nothing for a screen full of clear text, so when an offer is up and a card is missing it reads a second, slightly smaller frame. Names only count as an offer when they're spaced like the 3 cards, so a tooltip with an augment name in it (like an upgraded item's) doesn't trigger the labels. It remembers where the 3 card names sit, so a card that's mid-flip after a reroll keeps its label and the new name is read in the same spot. Nothing is sent anywhere. |
| Labels over the game | `src/renderer/overlay.*` | A see-through window that clicks pass through. It's hidden from screen captures, so it doesn't show in your recordings or confuse the reader. |
| Window | `src/main.js`, `src/renderer/` | The app window and the settings. |

metasrc is behind Cloudflare. A real browser engine normally passes its check without you doing
anything. If metasrc ever asks for a manual check, a small window opens so you can complete it yourself.

ARAM: Mayhem is detected by queue `gameMode: KIWI` (queue IDs 2400, 2410, 3270 and 4400). In other
queues the app still shows Mayhem builds, but it says so and doesn't import anything automatically.

## Notes

- This is a separate window. It doesn't inject into or read the game process. It only uses the League
  client's local API, the same way Porofessor, Blitz and others do, and reads augment names from the
  screen like you do.
- Augment reading works on **Windows 10 or 11** with the game in **English** (names are matched against
  metasrc's English list). It needs the English text-recognition language, which Windows has when English
  is one of your languages.
- The labels over the game don't appear in screenshots or recordings (OBS, Game Bar). On Windows older than
  10 version 2004 they'd capture as a black box, so there they aren't hidden.
- If metasrc changes its page layout, the extractor in `src/extractors.js` may need an update. When you
  change it, bump the `build-vN` cache key in `src/metasrc.js`.
- Not endorsed by Riot Games or METAsrc. Please support metasrc: the "Open on metasrc" link takes you to
  the full page.

## Developer flags

```powershell
npx electron . --test-scrape jinx
```

```powershell
npx electron . --test-lcu
```

```powershell
npx electron . --snap .\snaps --lookup jinx
```

```powershell
npx electron . --test-augments .\screenshot.png --champ jinx
```

These print a scraped build, print the client connection state, save screenshots of the window, and read
the augment offer in a screenshot of the selection screen. Add `--fake-select` to `--snap` to simulate an
ARAM: Mayhem champion select with no writes to the client. Add `--offer-image <screenshot>` to `--snap` to
also save the labels drawn over that screenshot. For `--test-augments`, `--screen` times the live capture
and `--live <page.html> [--reroll <page2.html>]` runs the real loop against a page shown on screen.
`--sequence` treats the images as consecutive scans (card memory and smoothing included). Each screen in
`augment-misses` comes with a `.json` file listing what was read and the text recognized on it.
