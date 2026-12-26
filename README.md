# Mayhem Companion

A Porofessor-style desktop companion for League of Legends **ARAM: Mayhem**. Builds come from
[metasrc.com](https://www.metasrc.com/lol/mayhem/tier-list).

It sits next to the League client and:

- **Finds your champion automatically** in champion select (and when you start it mid-game), then
  loads that champion's ARAM: Mayhem build from metasrc.
- **Build tab:** summoner spells, starting items, build order with components, slot 4/5/6
  options, boots, elixirs and the skill order.
- **Which augment to pick, in game:** when the game offers you augments (3, or 4 with the Maestro Headliner),
  the app reads their names off your screen and marks the best one with **BEST PICK** right on the card,
  plus a tier label on the others. Reroll a card and the labels update within about a second. The same pick shows at the top of the
  companion window.
- **Augments tab:** metasrc's best Silver/Gold/Prismatic augments for your champion, plus every augment
  with its tier. The app opens this tab by itself when the game starts.
- **Bench tab (ARAM):** tiers for your team and the bench, and a note when the bench has a better
  pick than your champion. Click any champion to preview their build.
- **Item set import:** puts a "Mayhem &lt;Champion&gt;" item set in your in-game shop. It's on by default for
  ARAM: Mayhem games, and you can also use the button. Your own item sets are never changed. League only stores
  about 30 sets, so the oldest ones made by this app are dropped to make room.
- **Gold and next item, in game:** a small strip over the game shows your gold, the next item of the build, how
  much gold it still needs (counting the parts you own) and which parts are in reach. You can move it or turn it
  off in settings.
- **Summoner spells:** one click to apply the recommended spells (Flash stays on the key you already
  use). There's an optional setting to do this automatically.
- Look up any champion by name, even when League isn't running.

## Download

For Windows 10 or 11 (64-bit). Nothing else to install.

1. Get `Mayhem-Companion-Setup-<version>.exe` from the
   [latest release](https://github.com/sandymon/Mayhem-Companion/releases/latest).
2. Run it. It installs for your Windows user only (no admin rights needed), adds a shortcut to your desktop and
   Start menu, and opens the app.

The app isn't code-signed, so Windows may show "Windows protected your PC" the first time. If you
downloaded it from the link above, choose **More info**, then **Run anyway**.

**Coming from the 1.0.0 zip?** Close the old app, run the installer, then delete the old folder. Your settings
are kept.

When you get a champion in ARAM: Mayhem, it adds an item set to your in-game shop. To stop that, open
the settings (gear icon) before you queue. To remove the app, uninstall it in Windows' settings (Apps). Your
settings stay in `%APPDATA%\mayhem-companion`; delete that folder too if you don't want them.

### Updates

The app looks for a new version on GitHub when it starts and every 6 hours. When there is one, a notice at the
top of the window offers **Install update**: it downloads the new version, installs it and reopens the app.
Nothing is downloaded until you press it, and during a match it waits for you to press **Restart**. You can also
look yourself: settings (gear icon) > **Check for updates**.

## Run it from the source code

You need [Node.js](https://nodejs.org) 18 or newer. The helper is built with the C# compiler that comes with
Windows, so there's nothing else to install.

```powershell
npm install
```

```powershell
npm start
```

### As an .exe

Build the installer and the app itself (needs `npm install` first):

```powershell
npm run package
```

The installer ends up in `dist\`, and the app in `dist\win-unpacked\`, with `Mayhem Companion.exe` inside. That
whole folder is the app (about 310 MB). After changing the code, run `npm run package` again, with the app closed.
The .exe and `npm start` share settings and saved data, and only one of them runs at a time: starting
the second one just brings the first one's window to the front.

To publish a new version: raise `version` in `package.json`, build, and make a GitHub release tagged `v<version>`
with the installer, its `.blockmap` and `latest.yml` attached. Installed apps look at `latest.yml` to see that
there's an update, so without that file they don't find it.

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
4. Press **Ctrl+X** in the match to see the companion over the game, and again to put it away. This also needs
   Borderless or Windowed mode.
5. Turn on "Keep this window on top" (the pin) if you'd rather keep the window over the game all the time.

| Shortcut | What it does |
| --- | --- |
| **Alt+Shift+A** | Brings the window up over the game without taking your keys away from it. Again to hide it. |
| **Ctrl+X** in a match | Shows the companion over the game. Again to put it away. |
| **Ctrl+Z** in a match | Next tab, while the companion is over the game |
| **Ctrl+X** / **Ctrl+Z** in champion select, or in the companion itself | Next / previous tab (Build, Augments, Bench) |

Over the game, the companion sits at the top, above the augment cards. You can click and scroll it, but not type
in it: your keys stay with the game. It hides when you switch to another program, comes back with the game, and
goes back to its usual place when the match ends.

Everywhere else, and in the companion's text boxes, Ctrl+X and Ctrl+Z are cut and undo as usual. In champion
select that also means Ctrl+X doesn't cut text in the client's chat. You can turn these two off in settings.

League blocks ordinary shortcuts while you play, so in a match the helper listens for these three key
combinations itself, only while the game is in front. It doesn't record or pass on anything else you type. The
game still gets the keys too: by default League uses Ctrl+Z for chat history. If that bothers you, change it in
League's hotkey settings.

Settings (the gear icon) are saved between runs. You can turn off augment reading, or only the labels
over the game.

### How the augment pick is chosen

The best pick is the augment with the highest metasrc tier **for your champion**. If metasrc has no tier
for that augment on your champion, its tier across all champions is used and labeled "all champs". Ties
go to the one metasrc lists higher for your champion. The labels show tier letters only, never win rates:
Riot doesn't allow apps to show augment win rates.

An augment metasrc doesn't know yet (new or removed) shows "?" and "no metasrc data".

### If it misses a pick

When the reader can't read every card, or the labels disappear while the cards are still up, it keeps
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
| Augment reader | `src/augments.js`, `src/cards.js`, `src/scanner.js`, `src/native/` | Only while you're in an ARAM: Mayhem game. About every 0.4 seconds, a small helper (`ScanHelper.exe`, built from `ScanHelper.cs`) finds the game's window, copies the row where the card names sit and reads it with Windows' built-in text recognition. `cards.js` matches the text to metasrc's augment names. Names only count as an offer when they're spaced and centered like 3 or 4 cards, so a tooltip with an augment name in it doesn't trigger the labels. If a card is missing, a taller strip is read as a second try. A card that's mid-flip after a reroll keeps its label for a moment. Nothing is sent anywhere. |
| Fallback reader | `src/capture.js`, `src/ocr/`, `src/renderer/capture.*` | Used by itself when the helper can't run or can't see the game: a low-frame-rate stream of each monitor, read by a PowerShell script. Same result, more memory. |
| Gold and next item | `src/livegame.js`, `src/shopping.js`, `src/renderer/buys.*` | During a match, asks the game's own local API (Riot's Live Client Data API on `127.0.0.1:2999`) for your gold and items once a second. Prices and recipes come from the League client. |
| Labels over the game | `src/renderer/overlay.*` | A see-through window that clicks pass through. It's hidden from screen captures, so it doesn't show in your recordings or confuse the reader. |
| Updates | `src/updater.js` | Looks for a newer GitHub release and installs it with [electron-updater](https://www.electron.build/auto-update) when you ask. The download is checked against the checksum in the release. |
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
- Not endorsed by METAsrc. Please support metasrc: the "Open on metasrc" link takes you to the full page.
- Mayhem Companion isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone
  officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are
  trademarks or registered trademarks of Riot Games, Inc.

## Tests and developer flags

```powershell
npm test
```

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
also save the labels drawn over that screenshot. For `--test-augments`, `--screen` times a few looks at the running game
and `--live <page.html> [--reroll <page2.html>]` runs the real loop against a page shown on screen.
`--sequence` treats the images as consecutive scans (card memory and smoothing included). Each screen in
`augment-misses` comes with a `.json` file listing what was read and the text recognized on it.
