#!/usr/bin/env node
/*
 * Exercises PingModel.js outside Plasma so you can tune scorePing() without
 * restarting plasmashell. Run:  node tests/model-test.mjs
 *
 * PingModel.js is a QML .js library (`.pragma library`, no module.exports), so
 * we strip the pragma and evaluate it in a VM context to get at its functions.
 */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const SRC = new URL("../package/contents/ui/PingModel.js", import.meta.url);
const code = fs.readFileSync(SRC, "utf8").replace(/^\s*\.pragma\s+library\s*$/m, "");
const M = vm.createContext({});
vm.runInContext(code, M);

// --- fixtures ---------------------------------------------------------------
const NOW = 1_700_000_000_000;
const min = (n) => NOW - n * 60_000;

const PINGS = [
    { id: "106", kind: "everyone", timestamp: min(2),    read: false, authorName: "raidbot",  guildName: "Big Server",  channelName: "#announce", content: "@everyone event starting" },
    { id: "105", kind: "role",     timestamp: min(9),    read: false, authorName: "mod",      guildName: "Big Server",  channelName: "#general",  content: "@devs standup" },
    { id: "104", kind: "direct",   timestamp: min(35),   read: false, authorName: "sam",      guildName: "Work",        channelName: "#backend",  content: "@you can you look at this" },
    { id: "103", kind: "dm",       timestamp: min(70),   read: false, authorName: "alex",     guildName: "Direct Messages", channelName: "Direct Message", content: "hey, free tonight?" },
    { id: "102", kind: "reply",    timestamp: min(120),  read: true,  authorName: "jordan",   guildName: "Work",        channelName: "#backend",  content: "yeah that works" },
    { id: "101", kind: "keyword",  timestamp: min(300),  read: false, authorName: "ci",       guildName: "Work",        channelName: "#builds",   content: "deploy finished" },
];

const ALL_ON = {
    showDMs: true, showDirect: true, showReplies: true, showRoles: true,
    showEveryone: true, showKeywords: true, mutedGuilds: "", maxItems: 50,
};

// --- assertions -------------------------------------------------------------
let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

console.log("\nfilters");
check("everything on keeps all pings", () => {
    assert.equal(M.buildList(PINGS, ALL_ON, NOW).length, PINGS.length);
});
check("showEveryone:false drops @everyone", () => {
    const out = M.buildList(PINGS, { ...ALL_ON, showEveryone: false }, NOW);
    assert.ok(!out.some(p => p.kind === "everyone"));
    assert.equal(out.length, PINGS.length - 1);
});
check("showDMs:false drops DMs", () => {
    const out = M.buildList(PINGS, { ...ALL_ON, showDMs: false }, NOW);
    assert.ok(!out.some(p => p.kind === "dm"));
});
check("maxItems caps the list", () => {
    assert.equal(M.buildList(PINGS, { ...ALL_ON, maxItems: 3 }, NOW).length, 3);
});
check("mutedGuilds filters by guild id", () => {
    const withGuild = PINGS.map(p => ({ ...p, guildId: p.guildName === "Work" ? "G_WORK" : "G_OTHER" }));
    const out = M.buildList(withGuild, { ...ALL_ON, mutedGuilds: "G_WORK" }, NOW);
    assert.ok(!out.some(p => p.guildId === "G_WORK"));
});

console.log("\nsort stability");
check("ordering is deterministic across runs", () => {
    const a = M.buildList(PINGS, ALL_ON, NOW).map(p => p.id).join(",");
    const b = M.buildList([...PINGS].reverse(), ALL_ON, NOW).map(p => p.id).join(",");
    assert.equal(a, b, `input order changed the result:\n  ${a}\n  ${b}`);
});

console.log("\nhelpers");
check("relativeTime", () => {
    assert.equal(M.relativeTime(min(3), NOW), "3m");
    assert.equal(M.relativeTime(min(150), NOW), "2h");
});
check("deepLink builds a guild url", () => {
    assert.equal(
        M.deepLink({ guildId: "1", channelId: "2", id: "3" }, "app"),
        "discord://-/channels/1/2/3");
});
check("deepLink uses @me for DMs", () => {
    assert.equal(
        M.deepLink({ guildId: null, channelId: "2", id: "3" }, "app"),
        "discord://-/channels/@me/2/3");
});

console.log("\nbridge setup probe");
check("compareVersions orders numerically, not lexically", () => {
    assert.ok(M.compareVersions("1.10.0", "1.9.0") > 0, "1.10.0 must beat 1.9.0");
    assert.equal(M.compareVersions("1.0", "1.0.0"), 0, "missing segments are zero");
    assert.ok(M.compareVersions("0.1.0", "1.0.0") < 0);
});
check("no BetterDiscord", () =>
    assert.equal(M.parseProbe("\n\n1.0.0").state, "no-betterdiscord"));
check("BetterDiscord present, bridge missing", () =>
    assert.equal(M.parseProbe("/home/u/.config/BetterDiscord/plugins\n\n1.0.0").state, "not-installed"));
check("older installed bridge is outdated", () =>
    assert.equal(M.parseProbe("/bd\n0.1.0\n1.0.0").state, "outdated"));
check("matching version is ok", () =>
    assert.equal(M.parseProbe("/bd\n1.0.0\n1.0.0").state, "ok"));
check("a NEWER installed bridge is left alone, not clobbered", () =>
    assert.equal(M.parseProbe("/bd\n2.0.0\n1.0.0").state, "ok"));
check("empty probe output does not throw", () =>
    assert.equal(M.parseProbe("").state, "no-betterdiscord"));
check("Vencord without BetterDiscord is its own state", () =>
    assert.equal(M.parseProbe("\n\n1.1.0\nvesktop").state, "vencord"));
check("BetterDiscord wins when both are present", () =>
    assert.equal(M.parseProbe("/bd\n1.1.0\n1.1.0\nvencord").state, "ok"));

console.log("\nuntrusted state file");
const stateOf = (pings, extra = {}) => M.parseState(JSON.stringify({ bridgeUp: true, pings, ...extra }));
const good = { id: "3", channelId: "2", guildId: "1", authorName: "sam", content: "hi", kind: "direct", timestamp: 5 };
check("a well-formed ping survives", () =>
    assert.equal(stateOf([good]).pings.length, 1));
check("pings with non-snowflake ids are dropped", () => {
    const out = stateOf([
        { ...good, id: "3; rm -rf ~" },
        { ...good, channelId: "../../x" },
        { ...good, guildId: "1/../../evil" },
    ]).pings;
    assert.equal(out.length, 0);
});
check("non-Discord avatar URLs are blanked (no tracking pixels)", () => {
    const out = stateOf([{ ...good, avatarUrl: "https://attacker.example/p.png" }]).pings;
    assert.equal(out[0].avatarUrl, "");
});
check("Discord CDN avatars are kept", () => {
    const url = "https://cdn.discordapp.com/avatars/1/abc.png?size=64";
    assert.equal(stateOf([{ ...good, avatarUrl: url }]).pings[0].avatarUrl, url);
});
check("unknown kinds and truthy-but-not-true read are normalised", () => {
    const p = stateOf([{ ...good, kind: "__proto__", read: "yes" }]).pings[0];
    assert.equal(p.kind, "direct");
    assert.equal(p.read, false);
});
check("client field is passed through", () =>
    assert.equal(stateOf([], { client: "vencord" }).client, "vencord"));
check("deepLink refuses ids that are not snowflakes", () =>
    assert.equal(M.deepLink({ guildId: null, channelId: "2 --foo", id: "3" }, "app"), ""));

// --- the part you actually care about ---------------------------------------
console.log("\ncurrent ordering from scorePing():\n");
const ordered = M.buildList(PINGS, ALL_ON, NOW);
const pad = (s, n) => String(s).padEnd(n);
console.log("  " + pad("#", 3) + pad("kind", 10) + pad("age", 6) + pad("from", 10) + pad("read", 6) + "score");
for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i];
    console.log("  " + pad(i + 1, 3) + pad(p.kind, 10)
        + pad(M.relativeTime(p.timestamp, NOW), 6)
        + pad(p.authorName, 10) + pad(p.read ? "yes" : "no", 6)
        + M.scorePing(p, NOW));
}

console.log(failures ? `\n${failures} check(s) failed\n` : "\nall checks passed\n");
process.exit(failures ? 1 : 0);
