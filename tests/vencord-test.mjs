#!/usr/bin/env node
/*
 * Tests the Vencord bridge without a Vencord checkout. logic.ts has no
 * imports and native.ts only imports Node builtins (plus a type-only electron
 * import), so Node can load both directly: it strips TypeScript types itself
 * (Node >= 23.6; on 22.x run with --experimental-strip-types).
 *
 * index.ts is not loaded here: it is glue over Vencord's own modules. It is
 * type-checked by building it inside Vencord; see docs/PUBLISHING.md.
 *
 *   node tests/vencord-test.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

// native.ts resolves its data dir from os.homedir() at import time.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "pingbridge-vencord-test-"));
process.env.HOME = SANDBOX;
process.on("exit", () => fs.rmSync(SANDBOX, { recursive: true, force: true }));

const DIR = "../package/contents/bridge/vencord/pingBridge.desktop/";
const L = await import(new URL(DIR + "logic.ts", import.meta.url));
const N = await import(new URL(DIR + "native.ts", import.meta.url));

const DATA = path.join(SANDBOX, ".local", "share", "discord-pings");
const CMDS = path.join(DATA, "commands");

let failures = 0;
const check = (name, fn) => {
    try { fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

// --- parity with the BetterDiscord bridge -----------------------------------
const ME = "111";
const ctx = {
    selfId: ME,
    myRoles: () => ["500"],
    keywords: L.keywordList("deploy, Incident "),
    captureEveryone: true,
};
const text = { id: "10", type: 0, name: "general", guild_id: "900" };
const msg = (over = {}) => ({
    id: "1", channel_id: "10", guild_id: "900",
    author: { id: "222", username: "sam", global_name: "Sam", avatar: "abc" },
    content: "hello", timestamp: new Date(0).toISOString(),
    mentions: [], mention_roles: [], mention_everyone: false, ...over,
});
const classify = (over, channel = text) => L.classifyPing(msg(over), channel, ctx);

console.log("\nclassification (must match PingBridge.plugin.js)");
check("plain chatter is not a ping", () => assert.equal(classify(), null));
check("own message is never a ping", () => assert.equal(classify({ author: { id: ME }, mentions: [{ id: ME }] }), null));
check("ephemeral is ignored", () => assert.equal(classify({ flags: 64, mentions: [{ id: ME }] }), null));
check("direct mention", () => assert.equal(classify({ mentions: [{ id: ME }] }), "direct"));
check("DM", () => assert.equal(classify({}, { id: "11", type: 1 }), "dm"));
check("reply", () => assert.equal(classify({ referenced_message: { author: { id: ME } } }), "reply"));
check("role I hold", () => assert.equal(classify({ mention_roles: ["500"] }), "role"));
check("role I don't hold", () => assert.equal(classify({ mention_roles: ["501"] }), null));
check("@everyone", () => assert.equal(classify({ mention_everyone: true }), "everyone"));
check("keyword, case-insensitive and trimmed", () => assert.equal(classify({ content: "big INCIDENT" }), "keyword"));

console.log("\nrecords");
check("record shape matches the widget's expectations", () => {
    const r = L.toRecord(msg({ mentions: [{ id: ME }] }), text, "direct", "My Server");
    assert.deepEqual(Object.keys(r).sort(), [
        "authorId", "authorName", "avatarUrl", "channelId", "channelName", "content",
        "guildId", "guildName", "id", "kind", "read", "timestamp",
    ]);
    assert.equal(r.channelName, "#general");
    assert.equal(r.guildName, "My Server");
    assert.match(r.avatarUrl, /^https:\/\/cdn\.discordapp\.com\/avatars\/222\/abc\.png/);
});
check("mentions and emoji flatten in previews", () =>
    assert.equal(L.plainText(msg({ content: "hey <@111> <:kek:1>", mentions: [{ id: "111", global_name: "Me" }] })), "hey @Me :kek:"));
check("addPing dedupes and puts newest first", () => {
    const a = L.toRecord(msg({ id: "1" }), text, "direct", null);
    const b = L.toRecord(msg({ id: "2" }), text, "direct", null);
    const out = L.addPing(L.addPing(L.addPing([], a), b), a);
    assert.deepEqual(out.map(p => p.id), ["1", "2"]);
});

console.log("\ncommand validation");
check("ack with snowflakes passes", () =>
    assert.deepEqual(L.parseCommand({ op: "ack", messageId: "1", channelId: "2", extra: 1 }), { op: "ack", messageId: "1", channelId: "2" }));
check("ack with a traversal id is rejected", () =>
    assert.equal(L.parseCommand({ op: "ack", messageId: "1", channelId: "../../guilds/1" }), null));
check("dismiss with a non-string id is rejected", () =>
    assert.equal(L.parseCommand({ op: "dismiss", messageId: 12345 }), null));
check("unknown ops are rejected", () => assert.equal(L.parseCommand({ op: "eval", code: "x" }), null));
check("version constant matches metadata.json", () => {
    const meta = JSON.parse(fs.readFileSync(new URL("../package/metadata.json", import.meta.url), "utf8"));
    assert.equal(L.BRIDGE_VERSION, meta.KPlugin.Version);
});

console.log("\nnative file io");
check("writeState creates a private dir and file", () => {
    N.writeState(null, JSON.stringify({ version: 1, client: "vencord", pings: [] }));
    assert.equal(fs.statSync(DATA).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(DATA, "pings.json")).mode & 0o777, 0o600);
});
check("writeState tightens a 0755 dir left by 1.0.0", () => {
    fs.chmodSync(DATA, 0o755);
    N.writeState(null, JSON.stringify({ pings: [] }));
    assert.equal(fs.statSync(DATA).mode & 0o777, 0o700);
});
check("writeState rejects non-strings, non-objects and missing pings", () => {
    assert.throws(() => N.writeState(null, { pings: [] }));
    assert.throws(() => N.writeState(null, "[]"));
    assert.throws(() => N.writeState(null, JSON.stringify({ nope: 1 })));
});
check("readState round-trips", () => {
    N.writeState(null, JSON.stringify({ pings: [{ id: "1" }] }));
    assert.deepEqual(JSON.parse(N.readState(null)).pings, [{ id: "1" }]);
});
check("drainCommands reads and deletes command files", () => {
    fs.mkdirSync(CMDS, { recursive: true });
    fs.writeFileSync(path.join(CMDS, "1.json"), JSON.stringify({ op: "refresh" }));
    assert.deepEqual(N.drainCommands(null), [{ op: "refresh" }]);
    assert.deepEqual(fs.readdirSync(CMDS), []);
});
check("drainCommands drops symlinks and oversized files without reading them", () => {
    const target = path.join(SANDBOX, "secret.json");
    fs.writeFileSync(target, JSON.stringify({ op: "clear" }));
    fs.symlinkSync(target, path.join(CMDS, "link.json"));
    fs.writeFileSync(path.join(CMDS, "big.json"), JSON.stringify({ op: "clear", pad: "x".repeat(10000) }));
    assert.deepEqual(N.drainCommands(null), []);
    assert.deepEqual(fs.readdirSync(CMDS), []);
    assert.equal(fs.existsSync(target), true);
});
check("half-written command files are left for the next drain", () => {
    const f = path.join(CMDS, "2.json");
    fs.writeFileSync(f, "{ \"op\": ");
    assert.deepEqual(N.drainCommands(null), []);
    assert.equal(fs.existsSync(f), true);
    fs.rmSync(f);
});

console.log(failures ? `\n${failures} check(s) failed\n` : "\nall checks passed\n");
process.exit(failures ? 1 : 0);
