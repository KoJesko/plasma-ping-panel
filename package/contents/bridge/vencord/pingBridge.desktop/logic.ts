/*
 * Ping Panel bridge for Vencord: capture logic.
 * Copyright (c) 2026 Ari Kotler
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Pure functions, no imports. This is a port of the decision logic in
 * ../../PingBridge.plugin.js (the BetterDiscord bridge); the two must produce
 * the same pings.json records, because one widget reads both.
 *
 * Kept import-free on purpose: tests/vencord-test.mjs loads this file straight
 * into Node (which strips the types) without needing a Vencord checkout.
 */

/** Must match package/metadata.json; tools/package.sh refuses to build if not. */
export const BRIDGE_VERSION = "1.1.0";

export const MAX_PINGS = 200;

/*
 * Every ID that reaches a Discord API URL goes through this. Commands arrive
 * from files on disk, and an ID like "../../guilds/123" would otherwise turn
 * an "ack" into an authenticated request to an arbitrary endpoint.
 */
const SNOWFLAKE = /^\d{1,20}$/;
export function isSnowflake(v: unknown): v is string {
    return typeof v === "string" && SNOWFLAKE.test(v);
}

export type PingKind = "dm" | "direct" | "reply" | "role" | "everyone" | "keyword";

export interface PingRecord {
    id: string;
    channelId: string;
    guildId: string | null;
    guildName: string;
    channelName: string;
    authorId: string;
    authorName: string;
    avatarUrl: string;
    content: string;
    timestamp: number;
    kind: PingKind;
    read: boolean;
}

export interface ClassifyContext {
    selfId: string | undefined;
    /** Role IDs the current user holds in a guild. */
    myRoles(guildId: string | undefined): string[];
    keywords: string[];
    captureEveryone: boolean;
}

export function keywordList(raw: unknown): string[] {
    return String(raw || "")
        .split(",")
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}

/**
 * Decide whether a message is a ping for us and, if so, what kind.
 * Returns null when the message should be ignored.
 */
export function classifyPing(msg: any, channel: any, ctx: ClassifyContext): PingKind | null {
    const me = ctx.selfId;
    if (!msg || !me) return null;
    if (msg.author?.id === me) return null;                 // never ping ourselves
    if (msg.flags & 64) return null;                        // ephemeral

    const isDM = channel && (channel.type === 1 || channel.type === 3);
    if (isDM) return "dm";

    const mentionsMe = (msg.mentions || []).some((u: any) => (u?.id ?? u) === me);
    if (mentionsMe) {
        if (msg.referenced_message?.author?.id === me) return "reply";
        return "direct";
    }
    if (msg.referenced_message?.author?.id === me) return "reply";

    const guildId = msg.guild_id || channel?.guild_id;
    const roles: string[] = msg.mention_roles || [];
    if (roles.length && ctx.myRoles(guildId).some(r => roles.includes(r))) return "role";

    if (msg.mention_everyone && ctx.captureEveryone) return "everyone";

    if (ctx.keywords.length) {
        const body = String(msg.content || "").toLowerCase();
        if (ctx.keywords.some(k => body.includes(k))) return "keyword";
    }
    return null;
}

export function avatarUrl(author: any): string {
    if (!author?.id) return "";
    if (author.avatar) {
        const ext = String(author.avatar).startsWith("a_") ? "gif" : "png";
        return `https://cdn.discordapp.com/avatars/${author.id}/${author.avatar}.${ext}?size=64`;
    }
    // Default avatars: legacy accounts index by discriminator, pomelo by id.
    try {
        const idx = author.discriminator && author.discriminator !== "0"
            ? Number(author.discriminator) % 5
            : Number((BigInt(author.id) >> 22n) % 6n);
        return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
    } catch {
        return "";
    }
}

/** Flatten mentions/emoji/newlines so the widget can show a one-line preview. */
export function plainText(msg: any): string {
    let text = String(msg.content || "");
    for (const u of msg.mentions || []) {
        const name = u?.global_name || u?.username;
        if (u?.id && name) text = text.split(`<@${u.id}>`).join(`@${name}`).split(`<@!${u.id}>`).join(`@${name}`);
    }
    text = text.replace(/<a?:(\w+):\d+>/g, ":$1:").replace(/\s+/g, " ").trim();
    if (!text && (msg.attachments || []).length) text = `[${msg.attachments.length} attachment(s)]`;
    if (!text && (msg.embeds || []).length) text = "[embed]";
    return text;
}

export function toRecord(msg: any, channel: any, kind: PingKind, guildName: string | null): PingRecord {
    const guildId = msg.guild_id || channel?.guild_id || null;
    const author = msg.author || {};

    let channelName: string;
    if (!channel) channelName = "unknown";
    else if (channel.type === 1) channelName = "Direct Message";
    else if (channel.type === 3) channelName = channel.name || "Group DM";
    else channelName = "#" + (channel.name || channel.id);

    return {
        id: msg.id,
        channelId: msg.channel_id,
        guildId,
        guildName: guildName || (guildId ? guildId : "Direct Messages"),
        channelName,
        authorId: author.id,
        authorName: author.global_name || author.username || "unknown",
        avatarUrl: avatarUrl(author),
        content: plainText(msg),
        timestamp: Date.parse(msg.timestamp) || Date.now(),
        kind,
        read: false,
    };
}

/** Insert at the top, replacing any earlier copy, and cap the list. */
export function addPing(list: PingRecord[], record: PingRecord): PingRecord[] {
    const out = list.filter(p => p.id !== record.id);
    out.unshift(record);
    if (out.length > MAX_PINGS) out.length = MAX_PINGS;
    return out;
}

/** Commands the widget may send. Anything else is dropped before it runs. */
export type Command =
    | { op: "ack"; messageId: string; channelId: string; }
    | { op: "dismiss"; messageId: string; }
    | { op: "ackAll"; }
    | { op: "clear"; }
    | { op: "refresh"; };

/** Validate one parsed command file. Returns null for anything not well-formed. */
export function parseCommand(raw: any): Command | null {
    switch (raw?.op) {
        case "ack":
            return isSnowflake(raw.messageId) && isSnowflake(raw.channelId)
                ? { op: "ack", messageId: raw.messageId, channelId: raw.channelId } : null;
        case "dismiss":
            return isSnowflake(raw.messageId) ? { op: "dismiss", messageId: raw.messageId } : null;
        case "ackAll":
        case "clear":
        case "refresh":
            return { op: raw.op };
        default:
            return null;
    }
}
