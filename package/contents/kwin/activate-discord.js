// Loaded on demand via the org.kde.kwin.Scripting D-Bus interface (see
// main.qml's focusDiscord()) and unloaded again right after it runs.
//
// Wayland gives ordinary processes no way to raise another app's window —
// that's the compositor's call, not the launching process's. KWin's own
// scripting API is one of the few places still allowed to do it locally, so
// a deep link can navigate Discord to the right message but can't bring the
// window forward on its own; this closes that gap.
// Vesktop and Equibop (the standalone Vencord / Equicord clients) don't have
// "discord" in their window class, so they're matched by name.
var MATCH = ["discord", "vesktop", "equibop"];
var clients = workspace.windowList();
for (var i = 0; i < clients.length; i++) {
    var c = clients[i];
    var cls = c.resourceClass ? c.resourceClass.toLowerCase() : "";
    if (MATCH.some(function (m) { return cls.indexOf(m) !== -1; })) {
        workspace.activeWindow = c;
        break;
    }
}
