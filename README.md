# Ping Panel — Plasma 6 widget

Browse your Discord mentions from the panel, by keyboard. `Meta+Shift+D` opens
the list, `j`/`k` moves, `Enter` jumps straight to that message in Discord.

```
┌──────────────────────────────────────────┐
│ Search pings…              [✓ read] [⟳]  │
├──────────────────────────────────────────┤
│ ▎1  alex        DM              4m       │
│    hey, are you around later?            │
│    Direct Message                        │
├──────────────────────────────────────────┤
│ ▎2  sam         mentioned you   12m      │
│    @you can you take a look at…          │
│    Work · #backend                       │
└──────────────────────────────────────────┘
  j/k move · Enter open · x read · d dismiss
```

## Requirements

- **Plasma 6** (Wayland or X11)
- One of these client mods:
  - **[BetterDiscord](https://betterdiscord.app)** on the Discord desktop app.
    The widget installs its bridge for you.
  - **[Vencord](https://vencord.dev)** on the Discord desktop app, or
    **[Vesktop](https://github.com/Vencord/Vesktop)**, or the
    **[Equicord](https://equicord.org)** / Equibop forks. The bridge is a
    Vencord *userplugin*, so you build Vencord from source once
    ([details](#vencord-vesktop-equicord)).

Discord has no plugin API and no read-only "give me my mentions" endpoint for
normal accounts, so reading your pings means running code inside the client.
A client mod is how that's done without a bot.

> **Know what you're installing.** BetterDiscord, Vencord and their forks all
> modify the Discord client, which Discord's Terms of Service do not permit.
> Discord has not historically pursued users over client mods, but they
> reserve the right to act on any account that uses one. That risk comes from
> the client mod, not from this widget — but this widget doesn't work without
> one, so it's your risk either way. Decide before you install, not after.

## How it works

Two halves talking through a file:

```
 Discord (running, BetterDiscord or Vencord)
   └─ PingBridge  (PingBridge.plugin.js, or the pingBridge.desktop userplugin)
        subscribes to Flux: MESSAGE_CREATE, MESSAGE_ACK
        writes ──► ~/.local/share/discord-pings/pings.json
                                │
                     reads      │      writes commands/*.json
        Plasma widget ──────────┴──────────────► back to the bridge
                                │
                     Meta+Shift+D → popup → Enter → discord://…
```

The bridge reads Discord's **own in-memory stores**, so capturing a ping costs
zero network requests. Backfill and mark-as-read go through Discord's internal
HTTP module, meaning they ride the real client's session — the same requests the
client already makes when you open the Inbox.

**There is no account token anywhere in this project**, and nothing logs in on
its own. That is deliberate: driving the Discord API with a user token is the
classic self-bot pattern and the thing accounts actually get banned for.

Both bridges write the same file in the same format, so the widget doesn't
care which client mod you run. The Vencord bridge does its file IO from
Electron's main process (a plugin `native.ts`), because Vencord plugins
themselves run in the page and have no filesystem.

Consequence: pings are captured while Discord is running. The list persists
across restarts (it's a file), and `r` backfills recent mentions from the Inbox
when the client comes back.

## Install

### From the KDE Store (easiest)

Right-click your panel → **Add Widgets** → **Get New Widgets** → **Download New
Plasma Widgets** → search *Ping Panel* → Install. Then add it to the panel.

The store only ships the widget, so the first time you open it, it will offer an
**Install bridge plugin** button — that copies the bundled `PingBridge` into
BetterDiscord for you. After that:

> Discord → Settings → BetterDiscord → Plugins → enable **PingBridge**

On Vencord, Vesktop or Equicord the popup says so and links here instead; see
[below](#vencord-vesktop-equicord). The bridge files ship inside the widget
package either way.

### From a release file

Download `pingpanel-<version>.tar.gz` from
[Releases](https://github.com/KoJesko/plasma-ping-panel/releases), then:

```bash
kpackagetool6 --type Plasma/Applet --install pingpanel-<version>.tar.gz
# already have it? use --upgrade instead of --install
```

Same first-run flow as the store — press **Install bridge plugin** in the popup.

### From source

```bash
git clone https://github.com/KoJesko/plasma-ping-panel
cd plasma-ping-panel
./install.sh              # or ./install.sh --link to develop against the repo
```

This installs the applet, copies the bridge into BetterDiscord, and links the
`dpings` helper into `~/.local/bin`. Nothing is hardcoded to a clone location —
put the repo wherever you like.

Then:

1. Discord → Settings → BetterDiscord → Plugins → enable **PingBridge**
2. Right-click the panel → Add Widgets → **Ping Panel**
3. Press `Meta+Shift+D`

`./install.sh --uninstall` reverses all of it and leaves your ping history alone.

### Vencord, Vesktop, Equicord

Vencord can't load a plugin file dropped into a folder. Third-party plugins
("userplugins") are compiled into Vencord, so this is a from-source build. It
works the same for Vencord on the Discord desktop app, Vesktop, Equicord and
Equibop.

1. **Get a Vencord source checkout** (skip if you already build Vencord):

   ```bash
   git clone https://github.com/Vendicated/Vencord   # or Equicord/Equicord
   cd Vencord && pnpm install --frozen-lockfile
   ```

2. **Add the bridge and build.** With this repo cloned:

   ```bash
   dpings vencord ~/path/to/Vencord
   ```

   Or by hand: copy
   [`package/contents/bridge/vencord/pingBridge.desktop`](package/contents/bridge/vencord/pingBridge.desktop)
   into `Vencord/src/userplugins/` and run `pnpm build`. (If you installed from
   the store, the same folder is in
   `~/.local/share/plasma/plasmoids/com.github.kojesko.pingpanel/contents/bridge/vencord/`.)

3. **Load your build:**
   - Discord desktop app: `pnpm inject` in the Vencord folder. Re-run it after
     Discord updates.
   - Vesktop / Equibop: Settings → Vesktop Settings → **Vencord Location** →
     pick the `dist` folder of your checkout, then restart.

4. Settings → Vencord → Plugins → enable **PingBridge**.

**Flatpak Vesktop** can't write outside its sandbox by default. Give it the
one folder the bridge uses:

```bash
flatpak override --user --filesystem=xdg-data/discord-pings:create dev.vencord.Vesktop
```

**Updating:** when the widget updates, re-run `dpings vencord <checkout>` (or
copy the folder again) and rebuild. `dpings status` shows which bridge version
wrote the state file.

The folder name ends in `.desktop` because that is Vencord's marker for
desktop-only plugins: the browser-extension build has no filesystem, so it
skips the plugin rather than shipping one that can't work.

## Keys

| Key | Action |
|-----|--------|
| `Meta+Shift+D` | open/close the list (rebindable: widget settings → Shortcuts) |
| `j` / `k`, `↓` / `↑` | next / previous ping |
| `Enter` | open in Discord |
| `1`–`9` | jump to the Nth ping and open it |
| `x` | mark read |
| `d` / `Del` | dismiss |
| `a` | mark all read |
| `r` | backfill from Discord's Inbox |
| `g` / `G` | first / last |
| `/` | search |
| `Esc` | clear search, then close |

Middle-click the panel icon marks everything read without opening anything.

`Meta+D` is deliberately *not* the default — Plasma uses it for Show Desktop.

## Configuring

Widget settings has three pages: **General** (poll interval, open in app vs
browser, badge, notifications), **Filters** (which ping kinds appear, muted
server IDs), **Shortcuts**.

Filters split by kind: direct `@you`, DMs, replies, `@role`, `@everyone`, and
keyword matches. `@everyone` is **off** by default — on a busy server it buries
everything that actually matters.

Keywords themselves are set in the PingBridge plugin's settings inside Discord
(BetterDiscord → Plugins, or Vencord → Plugins → PingBridge), since that's what
decides which messages get captured at all. The widget's
keyword toggle only controls whether captured ones are shown.

## Tuning the sort order

`package/contents/ui/PingModel.js` → `scorePing()` decides the list order.
Higher sorts first. It ships as plain recency, which means a two-minute-old
`@everyone` outranks an hour-old DM.

Iterate without restarting plasmashell:

```bash
dpings sort     # just the resulting order
dpings test     # model + bridge test suites
```

## The `dpings` helper

`install.sh` links `bin/dpings` into `~/.local/bin`. It resolves the repo from
its own path, so it works from any directory and survives the repo being moved
(set `DPINGS_REPO` to override).

| Command | Does |
|---------|------|
| `dpings doctor` | check every part of the install and say what's broken |
| `dpings status` | bridge up/down, ping count, breakdown by kind |
| `dpings clear` | empty the list — **run this before enabling PingBridge for real**, or leftover fixtures persist into your real pings |
| `dpings mock` | write fake pings to test the UI with Discord closed |
| `dpings watch` | fake pings + print every command the widget sends (verifies `x` / `d` / `a` land) |
| `dpings sync` | push repo edits to the bridge into BetterDiscord |
| `dpings vencord <dir>` | copy the Vencord userplugin into a Vencord/Equicord checkout and build it |
| `dpings inject` | re-inject BetterDiscord after a Discord update |
| `dpings sort` | print the current `scorePing()` ordering |
| `dpings test` | run all three test suites |
| `dpings reload` | restart plasmashell to pick up QML changes |
| `dpings edit` | open `PingModel.js` in `$EDITOR` |
| `dpings package` | build the store archive |

`dpings doctor` walks the chain in dependency order — applet, data-directory
permissions, BetterDiscord or Vencord, injection, bridge state, URL handler —
so the **first** FAIL is the real cause.

## Layout

```
package/                             everything the KDE Store ships
  metadata.json                      applet id, version, license
  contents/bridge/
    PingBridge.plugin.js             BetterDiscord bridge: capture, ack, backfill, state file
    setup.sh                         finds BetterDiscord / Vencord, installs the BD plugin
    vencord/pingBridge.desktop/      Vencord userplugin: same bridge, compiled into Vencord
      index.ts                       plugin glue (Flux, settings, RestAPI)
      logic.ts                       capture logic, kept import-free so Node can test it
      native.ts                      file IO, runs in Electron's main process
  contents/ui/
    main.qml                         state, polling, commands, bridge setup
    CompactRepresentation.qml        panel icon + unread badge
    FullRepresentation.qml           popup, search, all keyboard handling
    PingDelegate.qml                 one row
    PingModel.js                     filter / sort / format  ← scorePing lives here
    Config*.qml                      settings pages
bin/dpings, bin/common.sh            helper CLI
tools/package.sh                     builds the store archive
tools/mock-bridge.mjs                fake bridge for UI testing
tests/*.mjs                          model, BetterDiscord bridge, Vencord bridge tests
docs/PUBLISHING.md                   how to cut a release
```

The bridge lives **inside** `package/` on purpose: a KDE Store install delivers
that directory and nothing else, so anything outside it may as well not exist
for most users.

## Why this isn't on the BetterDiscord plugin store (or in Vencord)

The bridge isn't a Discord plugin in any useful sense — on its own it writes a
JSON file nobody reads. It's one half of a widget, and the two halves share a
state-file format that changes together. Listing it separately would let people
install a version of the plugin that doesn't match their widget, which is a
support problem with no upside.

It ships inside the widget package instead, and the widget installs it. If you
want the plugin by itself, take
[`package/contents/bridge/PingBridge.plugin.js`](package/contents/bridge/PingBridge.plugin.js)
and drop it in your plugins folder.

The same reasoning applies to Vencord, plus one more: Vencord's built-in
plugins are things any Discord user can use, and this one is useless without a
KDE panel. It stays a userplugin.

## Troubleshooting

Start with `dpings doctor`. Beyond that:

**Icon is dimmed / "Bridge offline"** — Discord isn't running, or PingBridge is
disabled. The widget dims rather than showing an empty list so a dead bridge
doesn't look like "no pings".

**"Add PingBridge to Vencord"** — the widget found Vencord, Vesktop or Equicord
but no running bridge. Follow [the Vencord steps](#vencord-vesktop-equicord);
the popup clears itself once the bridge writes its first state file.

**Vencord: PingBridge is enabled but the widget stays offline** — open the
console (`Ctrl+Shift+I`) and filter for `PingBridge`. *"no native helper"*
means a web build of Vencord got loaded instead of the desktop one. A write
error on Flatpak Vesktop means the sandbox permission above is missing.

**"Bridge error"** — PingBridge couldn't resolve a Discord internal module
(Discord changed its internals). The specific module names are in the message
and in Discord's console (`Ctrl+Shift+I`).

**`Enter` doesn't jump to the message** — check `xdg-mime query default
x-scheme-handler/discord` returns `discord.desktop`.

**`dpings doctor` says the data directory is readable by other users** —
1.0.0 created it with default permissions. Updating to 1.1.0 fixes it
automatically the next time the bridge starts; `./install.sh` or
`chmod 700 ~/.local/share/discord-pings` does it immediately.

**The widget vanished after upgrading to 1.0.0** — the applet ID changed (see
below). Re-add it: right-click the panel → Add Widgets → Ping Panel.

### The name and applet ID changed before 1.0.0 shipped

The widget was called *Discord Pings* during development, under two earlier IDs.
Both were wrong to publish:

| Was | Why it changed |
|---|---|
| `org.kde.plasma.discordpings` | `org.kde` is reserved for widgets KDE itself ships, and the ID doubles as the install directory — so it would collide with KDE's own packages |
| `com.github.kojesko.discordpings` | Discord's brand guidelines forbid putting their mark in a product name, and store.kde.org makes the uploader warrant no trademark infringement |

It's now **Ping Panel**, `com.github.kojesko.pingpanel`, with a generic `@` icon
instead of the Discord-logo-derived one it started with.

`install.sh` removes copies under either old ID automatically, and `dpings
doctor` flags any it finds. Because Plasma tracks panel contents by ID, an old
panel instance disappears along with it and has to be re-added once — settings
and the shortcut are re-applied on first run.

The bridge's data directory is still `~/.local/share/discord-pings`. That's a
private path rather than user-facing branding, and renaming it would orphan
existing ping history for no benefit.

### When Discord updates and BetterDiscord disappears

Discord overwrites `discord_desktop_core/index.js` on every update, which undoes
the BetterDiscord injection — and takes PingBridge with it. Symptom: the widget
dims and says "Bridge offline".

```bash
dpings inject     # then fully quit Discord (tray icon → Quit) and relaunch
```

`betterdiscordctl install` may fail here with:

```
ERROR: Directory 'discord_desktop_core' not found in: ~/.config/discord/app-X/modules
```

That's a bug in `betterdiscordctl`, not a broken Discord install — it hardcodes
`discord_desktop_core-1` while current Discord ships `discord_desktop_core-2`.
`dpings inject` globs the suffix instead, so it keeps working.

### BetterDiscord's require() is not Node's

`betterdiscord.js` implements `require` as a switch over a fixed list:

```
request  https  original-fs  fs  path  events
electron  process  vm  module  buffer  crypto
```

Anything else falls through to its file loader, which resolves the name as a
path relative to the plugins folder. So `require("os")` becomes
`realpathSync("~/.config/BetterDiscord/plugins/os")` and throws
`ENOENT: no such file or directory, lstat` — **at load time**, which BD reports
only as the generic "An error was encountered while trying to load this plugin",
with no stack in the console or `debug.log`.

There is no `os`, so use `process.env.HOME` rather than `os.homedir()`.
`tests/bridge-test.mjs` asserts this; run `dpings test` after touching imports.

## Security and privacy

The widget handles text written by strangers (anyone who can ping you) and
holds your DMs on disk. What it does about that, as of 1.1.0:

- **Everything in `pings.json` is untrusted.** Message text, names and
  server names are rendered as plain text, never HTML, so a message can't make
  the widget load images or links. Notifications escape it too. IDs must be
  numeric Discord snowflakes before they go into a `discord://` link, and
  avatars load only from `cdn.discordapp.com`.
- **The bridge only acts on well-formed commands.** Every ID it puts in a
  Discord API path is checked to be a snowflake, so a tampered command can't
  redirect a mark-as-read to some other endpoint of your account. Command
  files that are symlinks or oversized are deleted unread.
- **Your pings are private.** `~/.local/share/discord-pings` is `0700` and
  `pings.json` is `0600`. Earlier versions left them world-readable; 1.1.0
  tightens them on first start.
- **The "Bridge directory" setting can't run commands.** It's quoted as a
  path, and only a leading `$HOME` or `~` expands.
- **No account token, no network calls of its own.** API requests go through
  the running client's session; the widget itself only reads a local file.

Found a problem? Please report it privately via
[GitHub security advisories](https://github.com/KoJesko/plasma-ping-panel/security/advisories/new)
rather than a public issue.

### Upgrading from 1.0.x

Update the widget, then update the bridge: press **Update bridge plugin** in
the popup (BetterDiscord), or re-run `dpings vencord <checkout>` (Vencord).
The security fixes live on both sides, so update both.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).

## Trademarks

Not affiliated with, endorsed by, or sponsored by Discord Inc. "Discord" is a
trademark of Discord Inc., used here only to say what this widget works with.

The icon is deliberately a generic `@` glyph rather than anything resembling
Discord's logo: their brand guidelines forbid editing, recoloring or
reconfiguring it, and no part of this project is licensed to use their marks.
