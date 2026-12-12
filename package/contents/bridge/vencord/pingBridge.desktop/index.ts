/*
 * Ping Panel bridge for Vencord, Vesktop and Equicord.
 * Copyright (c) 2026 Ari Kotler
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Mirrors your mentions to ~/.local/share/discord-pings/ so the Plasma
 * "Ping Panel" widget can browse them from the panel. Not affiliated with
 * Discord Inc.
 *
 * This is a Vencord *userplugin*: copy this folder into Vencord's
 * src/userplugins/ and rebuild. The folder name ends in ".desktop" so web
 * builds skip it, because a browser extension has no filesystem to write to.
 *
 * Same behaviour and file format as the BetterDiscord bridge
 * (../../PingBridge.plugin.js). Capture logic lives in ./logic.ts and file IO
 * in ./native.ts, which runs in Electron's main process.
 */

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { ChannelStore, GuildMemberStore, GuildStore, RestAPI, UserStore } from "@webpack/common";

import {
    addPing, BRIDGE_VERSION, classifyPing, ClassifyContext, isSnowflake, keywordList,
    MAX_PINGS, parseCommand, PingRecord, toRecord,
} from "./logic";

const Native = VencordNative.pluginHelpers.PingBridge as PluginNative<typeof import("./native")>;
const logger = new Logger("PingBridge");

const WRITE_DEBOUNCE_MS = 250;
const CMD_POLL_MS = 2000;

const settings = definePluginSettings({
    keywords: {
        type: OptionType.STRING,
        description: "Keyword pings, comma-separated. Messages containing one are captured even without an @mention.",
        default: "",
    },
    captureEveryone: {
        type: OptionType.BOOLEAN,
        description: "Capture @everyone / @here. Leave on; you can still hide them in the widget's filters.",
        default: true,
    },
    backfillOnStart: {
        type: OptionType.BOOLEAN,
        description: "Fetch recent mentions from the Inbox when Discord starts.",
        default: true,
    },
});

let pings: PingRecord[] = [];
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

function context(): ClassifyContext {
    return {
        selfId: UserStore.getCurrentUser()?.id,
        myRoles: guildId => {
            if (!guildId) return [];
            try { return GuildMemberStore.getSelfMember(guildId)?.roles ?? []; } catch { return []; }
        },
        keywords: keywordList(settings.store.keywords),
        captureEveryone: settings.store.captureEveryone,
    };
}

function guildName(msg: any, channel: any): string | null {
    const id = msg.guild_id || channel?.guild_id;
    if (!id) return null;
    try { return GuildStore.getGuild(id)?.name ?? null; } catch { return null; }
}

function record(msg: any, kindFallback?: "direct"): PingRecord | null {
    const channel = ChannelStore.getChannel(msg.channel_id);
    const kind = classifyPing(msg, channel, context()) ?? kindFallback ?? null;
    return kind ? toRecord(msg, channel, kind, guildName(msg, channel)) : null;
}

// ------------------------------------------------------------------ state io

function scheduleWrite() {
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
        writeTimer = null;
        flush(true);
    }, WRITE_DEBOUNCE_MS);
}

function flush(bridgeUp: boolean, error?: string) {
    const me = UserStore.getCurrentUser();
    const state = {
        version: 1,
        client: "vencord",
        bridgeVersion: BRIDGE_VERSION,
        updatedAt: Date.now(),
        bridgeUp,
        ...(error ? { error } : {}),
        self: me ? { id: me.id, name: (me as any).globalName || me.username } : null,
        pings,
    };
    Native.writeState(JSON.stringify(state)).catch(err => logger.error("state write failed", err));
}

async function loadState() {
    try {
        const text = await Native.readState();
        const raw = text ? JSON.parse(text) : null;
        if (Array.isArray(raw?.pings)) pings = raw.pings.slice(0, MAX_PINGS);
    } catch {
        pings = [];   // corrupted file: rebuild it
    }
}

// ------------------------------------------------------------------ discord

function ack(channelId: unknown, messageId: unknown) {
    if (!isSnowflake(channelId) || !isSnowflake(messageId)) return;
    RestAPI.post({ url: `/channels/${channelId}/messages/${messageId}/ack`, body: { token: null } })
        .catch((err: unknown) => logger.warn("ack failed", err));
}

function removeFromInbox(messageId: unknown) {
    if (!isSnowflake(messageId)) return;
    RestAPI.del({ url: `/users/@me/mentions/${messageId}` })
        .catch((err: unknown) => logger.warn("inbox delete failed", err));
}

/** Same request the client makes when you open the Inbox, on the same session. */
function backfill() {
    RestAPI.get({
        url: "/users/@me/mentions",
        query: { limit: 25, roles: true, everyone: !!settings.store.captureEveryone },
    }).then((res: any) => {
        let added = 0;
        for (const msg of res?.body ?? []) {
            if (pings.some(p => p.id === msg.id)) continue;
            const r = record(msg, "direct");
            if (r) { pings.push(r); added++; }
        }
        if (added) {
            pings.sort((a, b) => b.timestamp - a.timestamp);
            if (pings.length > MAX_PINGS) pings.length = MAX_PINGS;
            scheduleWrite();
        }
        logger.info(`backfilled ${added} mention(s)`);
    }).catch((err: unknown) => logger.warn("backfill failed", err));
}

// ----------------------------------------------------------------- commands

async function drainCommands() {
    let raw: unknown[];
    try { raw = await Native.drainCommands(); } catch { return; }
    for (const item of raw) {
        const cmd = parseCommand(item);
        if (!cmd) { logger.warn("rejected command", item); continue; }
        switch (cmd.op) {
            case "ack":
                ack(cmd.channelId, cmd.messageId);
                markRead(p => p.id === cmd.messageId);
                break;
            case "dismiss":
                pings = pings.filter(p => p.id !== cmd.messageId);
                removeFromInbox(cmd.messageId);
                scheduleWrite();
                break;
            case "ackAll":
                for (const p of pings) if (!p.read) ack(p.channelId, p.id);
                markRead(() => true);
                break;
            case "clear":
                pings = [];
                scheduleWrite();
                break;
            case "refresh":
                backfill();
                break;
        }
    }
}

function markRead(match: (p: PingRecord) => boolean) {
    let changed = false;
    for (const p of pings) if (!p.read && match(p)) { p.read = true; changed = true; }
    if (changed) scheduleWrite();
}

// ------------------------------------------------------------------- plugin

export default definePlugin({
    name: "PingBridge",
    description: "Mirrors your mentions to ~/.local/share/discord-pings/ for the Plasma \"Ping Panel\" widget. Not affiliated with Discord Inc.",
    authors: [{ name: "kojesko", id: 0n }],
    settings,

    flux: {
        MESSAGE_CREATE({ message, optimistic }: { message: any; optimistic?: boolean; }) {
            if (!running || optimistic || !message) return;
            const r = record(message);
            if (r) { pings = addPing(pings, r); scheduleWrite(); }
        },
        MESSAGE_ACK({ channelId }: { channelId?: string; }) {
            if (running && channelId) markRead(p => p.channelId === channelId);
        },
        CHANNEL_ACK({ channelId }: { channelId?: string; }) {
            if (running && channelId) markRead(p => p.channelId === channelId);
        },
    },

    async start() {
        if (!Native) {
            // Only reachable on a build that ignored the .desktop suffix.
            logger.error("no native helper: PingBridge needs the desktop app (Vencord desktop, Vesktop or Equibop)");
            return;
        }
        await loadState();
        running = true;
        pollTimer = setInterval(drainCommands, CMD_POLL_MS);
        if (settings.store.backfillOnStart) backfill();
        scheduleWrite();
        logger.info("bridging to ~/.local/share/discord-pings/pings.json");
    },

    stop() {
        running = false;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
        // Disabled, not crashed: tell the widget so it dims instead of
        // showing a list that will never update.
        if (Native) flush(false);
    },
});
