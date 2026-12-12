pragma ComponentBehavior: Bound

import QtQuick
import org.kde.plasma.plasmoid
import org.kde.plasma.core as PlasmaCore
import org.kde.plasma.plasma5support as Plasma5Support
import org.kde.kirigami as Kirigami
import "PingModel.js" as PingModel

PlasmoidItem {
    id: root

    // ------------------------------------------------------------------ state
    property var allPings: []          // everything the bridge knows about
    property var visiblePings: []      // after filters + sort, what we render
    property bool bridgeUp: false
    property string bridgeError: ""
    property double lastUpdate: 0
    property double now: Date.now()
    property string selfName: ""
    property string bridgeClient: ""     // "betterdiscord" | "vencord" | "" (1.0.x bridge)
    property int unread: PingModel.unreadCount(visiblePings)

    readonly property string bridgeDir: Plasmoid.configuration.bridgeDir || "$HOME/.local/share/discord-pings"

    // ---------------------------------------------------------- bridge setup
    // Installing from the KDE Store delivers this package and nothing else —
    // no install.sh, no dpings — so the widget has to be able to put its own
    // bridge plugin into BetterDiscord. contents/bridge/ ships both the plugin
    // and the script that installs it.
    //
    // Qt.resolvedUrl() is relative to this QML file, so it finds them whether
    // the package was installed by kpackagetool6 or symlinked from a checkout.
    readonly property string setupScript:
        String(Qt.resolvedUrl("../bridge/setup.sh")).replace(/^file:\/\//, "")

    property string bdDir: ""                   // BetterDiscord plugins folder
    property string vencordClient: ""           // vencord | vesktop | equicord | equibop | ""
    property string bridgeSetup: "unknown"      // see PingModel.parseProbe
    property string setupError: ""

    // Rebuilt whenever data or any filter changes.
    function rebuild() {
        const cfg = {
            showDMs: Plasmoid.configuration.showDMs,
            showDirect: Plasmoid.configuration.showDirect,
            showReplies: Plasmoid.configuration.showReplies,
            showRoles: Plasmoid.configuration.showRoles,
            showEveryone: Plasmoid.configuration.showEveryone,
            showKeywords: Plasmoid.configuration.showKeywords,
            mutedGuilds: Plasmoid.configuration.mutedGuilds,
            maxItems: Plasmoid.configuration.maxItems
        };
        visiblePings = PingModel.buildList(allPings, cfg, now);
    }

    // ------------------------------------------------------------- plasma glue
    switchWidth: Kirigami.Units.gridUnit * 16
    switchHeight: Kirigami.Units.gridUnit * 16
    preferredRepresentation: compactRepresentation

    Plasmoid.status: {
        if (!bridgeUp) return PlasmaCore.Types.PassiveStatus;
        if (unread > 0) return PlasmaCore.Types.ActiveStatus;
        if (Plasmoid.configuration.hideWhenEmpty && visiblePings.length === 0)
            return PlasmaCore.Types.HiddenStatus;
        return PlasmaCore.Types.PassiveStatus;
    }

    toolTipMainText: i18n("Ping Panel")
    toolTipSubText: {
        if (bridgeError) return bridgeError;
        if (!bridgeUp) return i18n("Bridge offline — is Discord running with the PingBridge plugin enabled?");
        if (visiblePings.length === 0) return i18n("No pings");
        return i18n("%1 ping(s), %2 unread", visiblePings.length, unread);
    }

    // `applet: root` is bound here, in main.qml's scope, because a QML id is
    // not visible inside the representation's own file.
    compactRepresentation: CompactRepresentation { applet: root }
    fullRepresentation: FullRepresentation { applet: root }

    /** Re-stamp the clock the relative-time labels read from. */
    function tick() { now = Date.now(); }

    // ------------------------------------------------------------------- shell
    // Plasma has no file-read QML API, so we shell out. The configured bridge
    // directory is never spliced into shell source: it is passed to `sh -c` as
    // a positional argument ($1), and only a leading $HOME, ${HOME} or ~ is
    // expanded (by dirPrelude). Splicing it in would let a `"`, `$(…)` or
    // backtick in the setting run as a command.
    Plasma5Support.DataSource {
        id: shell
        engine: "executable"
        connectedSources: []
        // Results come back keyed by the exact command string that produced
        // them, which is why each operation below is a stable readonly property
        // rather than a string built at call time.
        onNewData: function (source, data) {
            disconnectSource(source);
            if (source === root.readCommand) {
                root.applyState(data["stdout"] || "");
            } else if (source === root.probeCommand) {
                root.applyProbe(data["stdout"] || "");
            } else if (source === root.installBridgeCommand) {
                root.setupError = (data["exit code"] || 0) === 0
                    ? "" : (String(data["stderr"] || "").trim() || i18n("Could not install the bridge plugin."));
                root.probeBridge();
            }
        }
        function exec(cmd) {
            connectSource(cmd);
        }
    }

    function shQuote(s) {
        return "'" + String(s).replace(/'/g, "'\\''") + "'";
    }

    // Sets $d to the bridge dir taken from $1, expanding a leading $HOME/~.
    readonly property string dirPrelude:
        'd=$1; case $d in ' +
        "'$HOME'|'$HOME'/*) d=$HOME${d#'$HOME'} ;; " +
        "'${HOME}'|'${HOME}'/*) d=$HOME${d#'${HOME}'} ;; " +
        "'~'|'~'/*) d=$HOME${d#'~'} ;; " +
        'esac; '

    readonly property string readCommand:
        "sh -c " + shQuote(dirPrelude + 'cat -- "$d/pings.json" 2>/dev/null') +
        " sh " + shQuote(bridgeDir)
    readonly property string probeCommand:
        "sh " + shQuote(setupScript) + " probe"
    readonly property string installBridgeCommand:
        "sh " + shQuote(setupScript) + " install"

    function reload() {
        now = Date.now();
        shell.exec(readCommand);
    }

    function probeBridge() { shell.exec(probeCommand); }

    function applyProbe(text) {
        const probe = PingModel.parseProbe(text);
        bdDir = probe.bdDir;
        vencordClient = probe.vencord;
        bridgeSetup = probe.state;
    }

    /** Copy the bundled bridge into BetterDiscord, then re-probe to confirm. */
    function installBridge() {
        setupError = "";
        shell.exec(installBridgeCommand);
    }

    function applyState(text) {
        const state = PingModel.parseState(text);
        bridgeUp = state.bridgeUp;
        bridgeError = state.error;
        lastUpdate = state.updatedAt;
        selfName = state.self ? state.self.name : "";
        bridgeClient = state.client;

        const previousIds = allPings.map(p => p.id);
        allPings = state.pings;
        rebuild();

        if (Plasmoid.configuration.notifyNew && previousIds.length > 0) {
            const fresh = visiblePings.filter(p => !p.read && previousIds.indexOf(p.id) === -1);
            if (fresh.length > 0) notifier.notify(fresh);
        }
    }

    // ---------------------------------------------------------------- commands
    // Each command is a JSON file the bridge picks up, executes, and deletes.
    // Written to .tmp then moved so the bridge never reads a partial file.
    property int commandSeq: 0
    function sendCommand(obj) {
        commandSeq += 1;
        const name = Date.now() + "-" + commandSeq + ".json";
        const payload = JSON.stringify(obj);
        // $1 = bridge dir, $2 = file name, $3 = payload; nothing interpolated.
        // umask 077: the bridge keeps commands/ private (0700); don't create
        // it, or the files in it, any more open than that.
        const script = dirPrelude +
            'umask 077 && c="$d/commands" && mkdir -p -- "$c" && ' +
            'printf %s "$3" > "$c/.$2" && ' +
            'mv -- "$c/.$2" "$c/$2"';
        shell.exec("sh -c " + shQuote(script) + " sh " +
                   shQuote(bridgeDir) + " " + shQuote(name) + " " + shQuote(payload));
    }

    // `xdg-open` resolves discord:// through the desktop's own scheme-handler
    // config (~/.config/mimeapps.list), which several real installs turn out
    // to simply be missing an entry for — xdg-open then falls back to the
    // default browser, which can neither parse the scheme nor show anything
    // useful. Try known Discord binaries directly first so a broken or absent
    // handler association never surfaces a browser window; xdg-open stays the
    // fallback for non-discord: links and for installs (Flatpak, Snap) that
    // don't put a "discord" binary on PATH.
    function openUrl(url) {
        if (!url) return;
        if (url.indexOf("discord://") !== 0) {
            shell.exec("xdg-open " + shQuote(url));
            return;
        }
        const script =
            'for b in discord discordcanary discord-canary discordptb discord-ptb discorddevelopment vesktop equibop; do ' +
                'p=$(command -v "$b" 2>/dev/null) && exec "$p" --url -- ' + shQuote(url) + ' >/dev/null 2>&1; ' +
            'done; ' +
            'exec xdg-open ' + shQuote(url) + ' >/dev/null 2>&1';
        shell.exec("sh -c " + shQuote(script));
    }

    readonly property string activateScript:
        String(Qt.resolvedUrl("kwin/activate-discord.js")).replace(/^file:\/\//, "")

    // Best-effort window raise via KWin's own scripting D-Bus interface — see
    // contents/kwin/activate-discord.js for why this needs KWin at all under
    // Wayland. Silently does nothing outside a KWin session (no qdbus6, or
    // the D-Bus calls just fail) rather than surfacing an error anywhere.
    function focusDiscord() {
        const script =
            'command -v qdbus6 >/dev/null 2>&1 || exit 0; ' +
            'id=$(qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript ' +
                shQuote(activateScript) + ' pingpanel-activate 2>/dev/null) || exit 0; ' +
            '[ -n "$id" ] || exit 0; ' +
            'qdbus6 org.kde.KWin "/Scripting/Script$id" org.kde.kwin.Script.run >/dev/null 2>&1; ' +
            'qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript ' +
                shQuote(activateScript) + ' >/dev/null 2>&1 || true';
        shell.exec("sh -c " + shQuote(script));
    }

    function openPing(ping) {
        if (!ping) return;
        openUrl(PingModel.deepLink(ping, Plasmoid.configuration.openTarget));
        if (Plasmoid.configuration.openTarget !== "web" && Plasmoid.configuration.focusOnOpen) focusDiscord();
        if (Plasmoid.configuration.markReadOnOpen) markRead(ping);
        if (Plasmoid.configuration.dismissOnOpen) dismiss(ping);
        root.expanded = false;
    }

    function markRead(ping) {
        if (!ping) return;
        // Optimistic local update so the UI reacts instantly; the bridge
        // confirms it on the next poll.
        for (let i = 0; i < allPings.length; i++) {
            if (allPings[i].id === ping.id) allPings[i].read = true;
        }
        rebuild();
        sendCommand({ op: "ack", messageId: ping.id, channelId: ping.channelId });
    }

    function dismiss(ping) {
        if (!ping) return;
        allPings = allPings.filter(p => p.id !== ping.id);
        rebuild();
        sendCommand({ op: "dismiss", messageId: ping.id, channelId: ping.channelId });
    }

    function markAllRead() {
        for (let i = 0; i < allPings.length; i++) allPings[i].read = true;
        rebuild();
        sendCommand({ op: "ackAll" });
    }

    function refreshFromDiscord() {
        sendCommand({ op: "refresh" });
        reloadTimer.restart();
    }

    // ------------------------------------------------------------------ timers
    Timer {
        id: reloadTimer
        interval: Math.max(1, Plasmoid.configuration.refreshInterval) * 1000
        running: true
        repeat: true
        triggeredOnStart: true
        onTriggered: root.reload()
    }

    // Keeps the "3m ago" labels honest without re-reading the file.
    Timer {
        interval: 30000
        running: root.expanded
        repeat: true
        onTriggered: root.now = Date.now()
    }

    Notifier { id: notifier; applet: root }

    // ------------------------------------------------------------ config hooks
    Connections {
        target: Plasmoid.configuration
        function onShowDMsChanged() { root.rebuild(); }
        function onShowDirectChanged() { root.rebuild(); }
        function onShowRepliesChanged() { root.rebuild(); }
        function onShowRolesChanged() { root.rebuild(); }
        function onShowEveryoneChanged() { root.rebuild(); }
        function onShowKeywordsChanged() { root.rebuild(); }
        function onMutedGuildsChanged() { root.rebuild(); }
        function onMaxItemsChanged() { root.rebuild(); }
    }

    Plasmoid.contextualActions: [
        PlasmaCore.Action {
            text: i18n("Mark all as read")
            icon.name: "mail-mark-read"
            enabled: root.unread > 0
            onTriggered: root.markAllRead()
        },
        PlasmaCore.Action {
            text: i18n("Refresh from Discord")
            icon.name: "view-refresh"
            onTriggered: root.refreshFromDiscord()
        }
    ]

    Component.onCompleted: {
        // Set the default shortcut exactly once, so a rebind in the config
        // dialog isn't clobbered on every login.
        // Plasma 6 persists KConfigPropertyMap writes itself — there is no
        // writeConfig() on it, so assignment alone is the whole operation.
        if (!Plasmoid.configuration.shortcutInitialized) {
            Plasmoid.globalShortcut = "Meta+Shift+D";
            Plasmoid.configuration.shortcutInitialized = true;
        }
        reload();
        probeBridge();
    }

    // Re-probe on open, but only while something is unresolved — it's how the
    // popup notices that BetterDiscord got installed since last time. Once the
    // bridge is in place this costs nothing, since polling pings.json already
    // tells us whether it's actually running.
    // `root.expanded`, not bare `expanded`: inside a change handler QML resolves
    // the bare name as an injected signal parameter, which is deprecated and
    // warns at load.
    onExpandedChanged: if (root.expanded && root.bridgeSetup !== "ok") root.probeBridge()
}
