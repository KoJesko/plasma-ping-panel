/*
 * Ping Panel bridge for Vencord: file IO.
 * Copyright (c) 2026 Ari Kotler
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Vencord plugins run in Discord's renderer, which has no filesystem. A
 * plugin's native.ts runs in Electron's main process instead, and Vencord
 * exposes its exports to the renderer as VencordNative.pluginHelpers.PingBridge.
 *
 * Treat everything in here as reachable from any script in the Discord page,
 * not just from this plugin: pluginHelpers sits on a global. So the surface is
 * deliberately tiny: one fixed file to read and write, one fixed directory to
 * drain. No path, size or shape comes from the caller unchecked.
 *
 * Same on-disk contract as the BetterDiscord bridge (pings.json and
 * commands/*.json under ~/.local/share/discord-pings), so the widget can't tell
 * them apart, apart from the "client" field.
 */

import type { IpcMainInvokeEvent } from "electron";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// Not XDG_DATA_HOME: the BetterDiscord bridge and the widget's default both
// use ~/.local/share, and all three must agree.
const DATA_DIR = join(homedir(), ".local", "share", "discord-pings");
const STATE_FILE = join(DATA_DIR, "pings.json");
const STATE_TMP = STATE_FILE + ".tmp";
const CMD_DIR = join(DATA_DIR, "commands");

const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_CMD_BYTES = 4096;
const MAX_CMDS_PER_DRAIN = 100;

// pings.json holds DM text: private to the user.
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function ensurePrivateDir(dir: string) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    try { chmodSync(dir, DIR_MODE); } catch { /* still usable */ }
}

/** The previous state, so pings survive a restart. null on first run. */
export function readState(_: IpcMainInvokeEvent): string | null {
    try {
        const st = lstatSync(STATE_FILE);
        if (!st.isFile() || st.size > MAX_STATE_BYTES) return null;
        return readFileSync(STATE_FILE, "utf8");
    } catch {
        return null;
    }
}

/** Atomically replace pings.json. Throws (rejecting the IPC call) on bad input. */
export function writeState(_: IpcMainInvokeEvent, json: unknown): void {
    if (typeof json !== "string" || json.length > MAX_STATE_BYTES)
        throw new Error("PingBridge: state must be a string under 4 MiB");
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.pings))
        throw new Error("PingBridge: state must be an object with a pings array");

    ensurePrivateDir(DATA_DIR);
    // Re-serialise what was parsed rather than writing the caller's string.
    writeFileSync(STATE_TMP, JSON.stringify(parsed), { encoding: "utf8", mode: FILE_MODE });
    chmodSync(STATE_TMP, FILE_MODE);   // mode only applies on create
    renameSync(STATE_TMP, STATE_FILE);
}

/**
 * Read and delete every command the widget dropped into commands/. Returns
 * the parsed objects; the renderer validates each op before acting on it.
 */
export function drainCommands(_: IpcMainInvokeEvent): unknown[] {
    const out: unknown[] = [];
    let names: string[];
    try {
        ensurePrivateDir(CMD_DIR);
        names = readdirSync(CMD_DIR).filter(n => n.endsWith(".json")).sort();
    } catch {
        return out;
    }
    for (const name of names.slice(0, MAX_CMDS_PER_DRAIN)) {
        const full = join(CMD_DIR, name);
        let st;
        try { st = lstatSync(full); } catch { continue; }
        // Symlinks and oversized files were never written by the widget.
        if (!st.isFile() || st.size > MAX_CMD_BYTES) {
            try { unlinkSync(full); } catch { /* gone */ }
            continue;
        }
        let cmd: unknown;
        try {
            cmd = JSON.parse(readFileSync(full, "utf8"));
        } catch {
            continue;   // half-written; the next drain gets it whole
        }
        try { unlinkSync(full); } catch { /* gone */ }
        out.push(cmd);
    }
    return out;
}
