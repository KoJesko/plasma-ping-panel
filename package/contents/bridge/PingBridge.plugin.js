/**
 * @name PingBridge
 * @author kojesko
 * @version 1.1.0
 * @description Mirrors your mentions to ~/.local/share/discord-pings/ so the Plasma "Ping Panel" widget can browse them from the panel. Not affiliated with Discord Inc.
 * @source https://github.com/KoJesko/plasma-ping-panel
 */

/*
 * MODULE SCOPE MUST NOT THROW.
 *
 * This file is evaluated the instant BetterDiscord loads it. Anything that
 * throws here surfaces only as the generic "An error was encountered while
 * trying to load this plugin" — no line, no stack, nothing in debug.log. That
 * makes it undebuggable from outside Discord, so every fallible operation up
 * here is guarded and its failure recorded for start() to report.
 */

/*
 * BetterDiscord's require() is NOT Node's. It is a switch over a fixed list:
 *
 *   request  https  original-fs  fs  path  events
 *   electron  process  vm  module  buffer  crypto
 *
 * Anything else falls through to its file loader, which resolves the name as a
 * path relative to the plugins folder — so require("os") becomes
 * realpathSync("~/.config/BetterDiscord/plugins/os") and throws
 * "ENOENT: no such file or directory, lstat". There is no "os" case, so
 * os.homedir() is simply unavailable here; the home directory comes from
 * process.env instead.
 */
let fs = null, path = null, proc = null;
let nodeError = null;
try {
    fs = require("fs");
    path = require("path");
    proc = require("process");
} catch (err) {
    nodeError = err;   // reported by start(); see reportNodeFailure()
}

const HOME = (() => {
    try {
        const env = (proc && proc.env) || (typeof process !== "undefined" && process.env) || {};
        return env.HOME || env.USERPROFILE || "";
    } catch (_) { return ""; }
})();
const join = (...parts) => (path ? path.join(...parts) : parts.join("/"));

const DATA_DIR = join(HOME, ".local", "share", "discord-pings");
const STATE_FILE = join(DATA_DIR, "pings.json");
const STATE_TMP = STATE_FILE + ".tmp";
const CMD_DIR = join(DATA_DIR, "commands");

const MAX_PINGS = 200;

// pings.json holds DM and message text. Many distros still create $HOME 0755,
// so the default umask would leave it readable by every local user.
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Make the data dir (and commands/) exist and be private to this user. */
function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // mkdirSync's mode does not apply to a directory that already exists.
    try { fs.chmodSync(dir, DIR_MODE); } catch (_) { /* not ours; best effort */ }
}

/** Discord IDs are decimal snowflakes; anything else must not reach a URL path. */
const isSnowflake = (v) => typeof v === "string" && /^\d{1,20}$/.test(v);
const WRITE_DEBOUNCE_MS = 250;
const CMD_SWEEP_MS = 2000;
// The widget's commands are a few dozen bytes. Anything bigger is not ours.
const MAX_CMD_BYTES = 4096;

/** Stores get renamed across Discord builds, so look them up two ways. */
function findStore(W, name) {
    try {
        if (typeof W.getStore === "function") {
            const s = W.getStore(name);
            if (s) return s;
        }
    } catch (_) { /* fall through to the generic lookup */ }
    try {
        return W.getModule(m => m?.getName?.() === name, { searchExports: true });
    } catch (_) {
        return null;   // a throwing filter must not take the whole plugin down
    }
}

module.exports = class PingBridge {
    constructor(meta) {
        this.meta = meta;
        this.pings = [];
        this.writeTimer = null;
        this.watcher = null;
        this.sweepTimer = null;
        this.subscriptions = [];
        this.settings = { keywords: "", captureEveryone: true, backfillOnStart: true };
        // Reading saved settings is best-effort: a failure here must not stop
        // the plugin from loading, or we're back to the opaque load error.
        try {
            Object.assign(this.settings, BdApi.Data.load("PingBridge", "settings") || {});
        } catch (_) { /* first run, or BdApi.Data not ready yet */ }
    }

    // ---------------------------------------------------------------- lifecycle

    /*
     * BetterDiscord catches start() exceptions into an in-memory store that
     * reaches neither the console nor debug.log — only the settings UI. So we
     * never throw: any failure is written to the state file instead, where the
     * widget shows it and `dpings status` can print it.
     */
    start() {
        if (nodeError) return this.reportNodeFailure();
        try {
            this.startInternal();
        } catch (err) {
            const detail = (err && (err.stack || err.message)) || String(err);
            this.writeError(`PingBridge.start() threw: ${detail}`);
            try { BdApi.Logger.error("PingBridge", "start failed", err); } catch (_) { /* logger gone too */ }
            try { BdApi.UI.showToast("PingBridge failed to start — see dpings status", { type: "error" }); } catch (_) { /* no UI */ }
        }
    }

    /*
     * Without fs we cannot write the state file, so this is the one failure we
     * can only announce in-client. Says so explicitly rather than leaving the
     * widget sitting on a stale file looking healthy.
     */
    reportNodeFailure() {
        const detail = (nodeError && (nodeError.stack || nodeError.message)) || String(nodeError);
        try { BdApi.Logger.error("PingBridge", "require() failed", nodeError); } catch (_) { /* no logger */ }
        try {
            BdApi.UI.alert("PingBridge cannot start",
                "A module require() failed, so the bridge cannot write its state file. "
                + "BetterDiscord supports only a fixed set of modules (fs, path, process, electron, "
                + "events, vm, module, buffer, crypto, https, request, original-fs); anything else is "
                + "resolved as a file path and throws ENOENT.\n\n```\n" + detail + "\n```");
        } catch (_) { /* no UI either */ }
    }

    startInternal() {
        const W = BdApi.Webpack;
        this.modules = {
            /*
             * searchExports:true is REQUIRED — the Flux dispatcher lives in a
             * nested export, so a plain getByKeys never finds it. Key set and
             * flag both taken from BetterDiscord's own core module map:
             *   Dispatcher: {filter: byKeys(["dispatch","subscribe","register"]),
             *                searchExports: true}
             */
            Dispatcher: W.getByKeys("dispatch", "subscribe", "register", { searchExports: true })
                || W.getByKeys("dispatch", "subscribe", { searchExports: true })
                || W.getModule(m => m?.dispatch && m?.subscribe, { searchExports: true }),
            UserStore: findStore(W, "UserStore"),
            ChannelStore: findStore(W, "ChannelStore"),
            GuildStore: findStore(W, "GuildStore"),
            GuildMemberStore: findStore(W, "GuildMemberStore"),
            HTTP: W.getByKeys("getAPIBaseURL", "get", { searchExports: true })
                || W.getByKeys("get", "post", "patch", "del", { searchExports: true })
                || W.getByKeys("get", "post", "patch", "del"),
        };

        /*
         * Only these three are load-bearing. Missing GuildStore just costs us
         * server names, GuildMemberStore costs role-ping detection, and HTTP
         * costs backfill and mark-as-read — none of which is a reason to refuse
         * to capture pings at all. Degrade, don't abort.
         */
        const REQUIRED = ["Dispatcher", "UserStore", "ChannelStore"];
        const missing = Object.entries(this.modules).filter(([, v]) => !v).map(([k]) => k);
        const fatal = missing.filter(k => REQUIRED.includes(k));

        if (fatal.length) {
            // Written to the state file so the widget surfaces it, rather than
            // sitting on an empty list forever with no explanation.
            this.writeError(`PingBridge could not resolve: ${fatal.join(", ")}. Discord likely changed its internals.`);
            try { BdApi.UI.showToast(`PingBridge: missing ${fatal.join(", ")}`, { type: "error" }); } catch (_) { /* no UI */ }
            return;
        }
        if (missing.length) {
            this.degraded = missing;
            BdApi.Logger?.warn?.("PingBridge", `running degraded, missing: ${missing.join(", ")}`);
        }

        ensurePrivateDir(DATA_DIR);
        ensurePrivateDir(CMD_DIR);
        this.loadState();

        this.onMessage = this.handleMessageCreate.bind(this);
        this.onAck = this.handleAck.bind(this);
        this.subscribe("MESSAGE_CREATE", this.onMessage);
        this.subscribe("MESSAGE_ACK", this.onAck);
        this.subscribe("CHANNEL_ACK", this.onAck);

        this.watchCommands();
        if (this.settings.backfillOnStart) this.backfill();
        this.scheduleWrite();
        BdApi.Logger?.info?.("PingBridge", `bridging to ${STATE_FILE}`);
    }

    stop() {
        for (const [event, cb] of this.subscriptions) {
            try { this.modules.Dispatcher.unsubscribe(event, cb); } catch (_) { /* already gone */ }
        }
        this.subscriptions = [];
        if (this.watcher) { this.watcher.close(); this.watcher = null; }
        if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
        if (this.writeTimer) { clearTimeout(this.writeTimer); this.writeTimer = null; }
        this.flush();
    }

    subscribe(event, cb) {
        this.modules.Dispatcher.subscribe(event, cb);
        this.subscriptions.push([event, cb]);
    }

    // ---------------------------------------------------------------- capture

    get selfId() {
        return this.modules.UserStore.getCurrentUser()?.id;
    }

    myRoles(guildId) {
        if (!guildId) return [];
        try {
            return this.modules.GuildMemberStore.getSelfMember(guildId)?.roles || [];
        } catch (_) {
            return [];
        }
    }

    get keywordList() {
        return String(this.settings.keywords || "")
            .split(",")
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
    }

    /**
     * Decide whether a message is a ping for us and, if so, what kind.
     * Returns a kind string, or null when the message should be ignored.
     *
     * Kinds: "dm" | "direct" | "reply" | "role" | "everyone" | "keyword"
     */
    classifyPing(msg, channel) {
        const me = this.selfId;
        if (!msg || !me) return null;
        if (msg.author?.id === me) return null;                 // never ping ourselves
        if (msg.flags & 64) return null;                        // ephemeral

        const isDM = channel && (channel.type === 1 || channel.type === 3);
        if (isDM) return "dm";

        const mentionsMe = (msg.mentions || []).some(u => (u?.id ?? u) === me);
        if (mentionsMe) {
            // A reply that pings you arrives as a normal mention; distinguish it
            // so the widget can show "replied to you" rather than "mentioned you".
            if (msg.referenced_message?.author?.id === me) return "reply";
            return "direct";
        }
        if (msg.referenced_message?.author?.id === me) return "reply";

        const guildId = msg.guild_id || channel?.guild_id;
        const roles = msg.mention_roles || [];
        if (roles.length && this.myRoles(guildId).some(r => roles.includes(r))) return "role";

        if (msg.mention_everyone && this.settings.captureEveryone) return "everyone";

        const kws = this.keywordList;
        if (kws.length) {
            const body = String(msg.content || "").toLowerCase();
            if (kws.some(k => body.includes(k))) return "keyword";
        }
        return null;
    }

    handleMessageCreate(event) {
        const msg = event?.message;
        if (!msg) return;
        const channel = this.modules.ChannelStore.getChannel(msg.channel_id);
        const kind = this.classifyPing(msg, channel);
        if (!kind) return;
        this.addPing(this.toRecord(msg, channel, kind));
    }

    handleAck(event) {
        const channelId = event?.channelId;
        if (!channelId) return;
        let changed = false;
        for (const p of this.pings) {
            if (p.channelId === channelId && !p.read) { p.read = true; changed = true; }
        }
        if (changed) this.scheduleWrite();
    }

    toRecord(msg, channel, kind) {
        const guildId = msg.guild_id || channel?.guild_id || null;
        // GuildStore is optional; without it we fall back to showing the raw id.
        let guild = null;
        try {
            if (guildId) guild = this.modules.GuildStore?.getGuild?.(guildId) || null;
        } catch (_) { /* store went away mid-session */ }
        const author = msg.author || {};

        let channelName;
        if (!channel) channelName = "unknown";
        else if (channel.type === 1) channelName = "Direct Message";
        else if (channel.type === 3) channelName = channel.name || "Group DM";
        else channelName = "#" + (channel.name || channel.id);

        return {
            id: msg.id,
            channelId: msg.channel_id,
            guildId,
            guildName: guild?.name || (guildId ? guildId : "Direct Messages"),
            channelName,
            authorId: author.id,
            authorName: author.global_name || author.username || "unknown",
            avatarUrl: this.avatarUrl(author),
            content: this.plainText(msg),
            timestamp: Date.parse(msg.timestamp) || Date.now(),
            kind,
            read: false,
        };
    }

    avatarUrl(author) {
        if (!author?.id) return "";
        if (author.avatar) {
            const ext = String(author.avatar).startsWith("a_") ? "gif" : "png";
            return `https://cdn.discordapp.com/avatars/${author.id}/${author.avatar}.${ext}?size=64`;
        }
        // Default avatars: legacy accounts index by discriminator, pomelo by id.
        const idx = author.discriminator && author.discriminator !== "0"
            ? Number(author.discriminator) % 5
            : Number((BigInt(author.id) >> 22n) % 6n);
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    }

    /** Flatten mentions/emoji/newlines so the widget can show a one-line preview. */
    plainText(msg) {
        let text = String(msg.content || "");
        for (const u of msg.mentions || []) {
            const name = u.global_name || u.username;
            if (u.id && name) text = text.split(`<@${u.id}>`).join(`@${name}`).split(`<@!${u.id}>`).join(`@${name}`);
        }
        text = text.replace(/<a?:(\w+):\d+>/g, ":$1:").replace(/\s+/g, " ").trim();
        if (!text && (msg.attachments || []).length) text = `[${msg.attachments.length} attachment(s)]`;
        if (!text && (msg.embeds || []).length) text = "[embed]";
        return text;
    }

    addPing(record) {
        const existing = this.pings.findIndex(p => p.id === record.id);
        if (existing !== -1) this.pings.splice(existing, 1);
        this.pings.unshift(record);
        if (this.pings.length > MAX_PINGS) this.pings.length = MAX_PINGS;
        this.scheduleWrite();
    }

    // ---------------------------------------------------------------- backfill

    /**
     * Pull recent mentions through Discord's own HTTP module on startup, so the
     * list isn't empty until someone pings you. This is the same request the
     * client makes when you open the Inbox, on the same session.
     */
    backfill() {
        const { HTTP } = this.modules;
        if (!HTTP?.get) return;
        HTTP.get({
            url: "/users/@me/mentions",
            query: { limit: 25, roles: true, everyone: !!this.settings.captureEveryone },
        }).then(res => {
            const body = res?.body || [];
            let added = 0;
            for (const msg of body) {
                if (this.pings.some(p => p.id === msg.id)) continue;
                const channel = this.modules.ChannelStore.getChannel(msg.channel_id);
                const kind = this.classifyPing(msg, channel) || "direct";
                this.pings.push(this.toRecord(msg, channel, kind));
                added++;
            }
            if (added) {
                this.pings.sort((a, b) => b.timestamp - a.timestamp);
                if (this.pings.length > MAX_PINGS) this.pings.length = MAX_PINGS;
                this.scheduleWrite();
            }
            BdApi.Logger?.info?.("PingBridge", `backfilled ${added} mention(s)`);
        }).catch(err => {
            BdApi.Logger?.warn?.("PingBridge", "backfill failed", err);
        });
    }

    // ---------------------------------------------------------------- commands

    /** The widget drops JSON files into commands/; we execute and delete them. */
    watchCommands() {
        const run = () => this.drainCommands();
        try {
            this.watcher = fs.watch(CMD_DIR, () => setTimeout(run, 20));
        } catch (err) {
            BdApi.Logger?.warn?.("PingBridge", "fs.watch unavailable, polling only", err);
        }
        this.sweepTimer = setInterval(run, CMD_SWEEP_MS);
    }

    drainCommands() {
        let files;
        try { files = fs.readdirSync(CMD_DIR); } catch (_) { return; }
        for (const file of files) {
            if (!file.endsWith(".json")) continue;
            const full = path.join(CMD_DIR, file);
            // lstat, not stat: a symlink or a huge file is never something the
            // widget wrote, so drop it rather than follow or read it.
            let st;
            try { st = fs.lstatSync(full); } catch (_) { continue; }
            if (!st.isFile() || st.size > MAX_CMD_BYTES) {
                try { fs.unlinkSync(full); } catch (_) { /* already removed */ }
                continue;
            }
            let cmd;
            try {
                cmd = JSON.parse(fs.readFileSync(full, "utf8"));
            } catch (_) {
                // Half-written file; the next sweep will pick it up complete.
                continue;
            }
            try { fs.unlinkSync(full); } catch (_) { /* already removed */ }
            try { this.execute(cmd); } catch (err) {
                BdApi.Logger?.warn?.("PingBridge", "command failed", cmd, err);
            }
        }
    }

    execute(cmd) {
        // Ops that name a message must name a real one; see SNOWFLAKE above.
        if ((cmd?.op === "ack" || cmd?.op === "dismiss") && !isSnowflake(cmd.messageId)) {
            BdApi.Logger?.warn?.("PingBridge", "rejected command with invalid id", cmd);
            return;
        }
        switch (cmd?.op) {
            case "ack":
                this.ack(cmd.channelId, cmd.messageId);
                this.mark(cmd.messageId, { read: true });
                break;
            case "dismiss":
                this.pings = this.pings.filter(p => p.id !== cmd.messageId);
                this.removeFromInbox(cmd.messageId);
                this.scheduleWrite();
                break;
            case "ackAll":
                for (const p of this.pings) {
                    if (!p.read) { this.ack(p.channelId, p.id); p.read = true; }
                }
                this.scheduleWrite();
                break;
            case "clear":
                this.pings = [];
                this.scheduleWrite();
                break;
            case "refresh":
                this.backfill();
                break;
            default:
                BdApi.Logger?.warn?.("PingBridge", "unknown op", cmd);
        }
    }

    mark(messageId, patch) {
        const p = this.pings.find(x => x.id === messageId);
        if (p) { Object.assign(p, patch); this.scheduleWrite(); }
    }

    ack(channelId, messageId) {
        const { HTTP } = this.modules;
        // These come from command files, so they are validated before being
        // put into a path: "../" in either would aim the authenticated
        // request at some other API endpoint.
        if (!HTTP?.post || !isSnowflake(channelId) || !isSnowflake(messageId)) return;
        HTTP.post({
            url: `/channels/${channelId}/messages/${messageId}/ack`,
            body: { token: null },
        }).catch(err => BdApi.Logger?.warn?.("PingBridge", "ack failed", err));
    }

    removeFromInbox(messageId) {
        const { HTTP } = this.modules;
        if (!HTTP?.del || !isSnowflake(messageId)) return;
        HTTP.del({ url: `/users/@me/mentions/${messageId}` })
            .catch(err => BdApi.Logger?.warn?.("PingBridge", "inbox delete failed", err));
    }

    // ---------------------------------------------------------------- state io

    loadState() {
        try {
            const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
            if (Array.isArray(raw?.pings)) this.pings = raw.pings;
        } catch (_) {
            this.pings = [];   // first run, or a corrupted file we can safely rebuild
        }
    }

    scheduleWrite() {
        if (this.writeTimer) return;
        this.writeTimer = setTimeout(() => {
            this.writeTimer = null;
            this.flush();
        }, WRITE_DEBOUNCE_MS);
    }

    flush() {
        const me = this.modules?.UserStore?.getCurrentUser?.();
        this.writeState({
            version: 1,
            client: "betterdiscord",
            bridgeVersion: this.meta?.version || null,
            updatedAt: Date.now(),
            bridgeUp: true,
            // Non-fatal missing modules, so `dpings status` can explain why a
            // feature (server names, role pings, backfill) isn't working.
            degraded: this.degraded || null,
            self: me ? { id: me.id, name: me.global_name || me.username } : null,
            pings: this.pings,
        });
    }

    /** Keep any pings we already had; an error must not wipe the list. */
    writeError(message) {
        this.writeState({
            version: 1,
            updatedAt: Date.now(),
            bridgeUp: false,
            error: message,
            pings: this.pings || [],
        });
    }

    /** Atomic write so the widget never reads a half-written file. */
    writeState(obj) {
        try {
            ensurePrivateDir(DATA_DIR);
            fs.writeFileSync(STATE_TMP, JSON.stringify(obj), { encoding: "utf8", mode: FILE_MODE });
            // mode only applies on create; tighten a tmp file left by an older version.
            fs.chmodSync(STATE_TMP, FILE_MODE);
            fs.renameSync(STATE_TMP, STATE_FILE);
        } catch (err) {
            BdApi.Logger?.error?.("PingBridge", "state write failed", err);
        }
    }

    // ---------------------------------------------------------------- settings

    getSettingsPanel() {
        return BdApi.UI.buildSettingsPanel({
            settings: [
                {
                    type: "text", id: "keywords", name: "Keyword pings",
                    note: "Comma-separated. Messages containing one are captured even without an @mention.",
                    value: this.settings.keywords,
                },
                {
                    type: "switch", id: "captureEveryone", name: "Capture @everyone / @here",
                    note: "Leave on to capture them; you can still hide them in the widget's filters.",
                    value: this.settings.captureEveryone,
                },
                {
                    type: "switch", id: "backfillOnStart", name: "Backfill on start",
                    note: "Fetch recent mentions from the Inbox when Discord launches.",
                    value: this.settings.backfillOnStart,
                },
            ],
            onChange: (_category, id, value) => {
                this.settings[id] = value;
                BdApi.Data.save("PingBridge", "settings", this.settings);
            },
        });
    }
};
