import { definePluginSettings } from "@api/Settings";
import { SpotifyStore } from "@plugins/spotifyControls/SpotifyStore";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import * as WebpackCommon from "@webpack/common";
import { React, useEffect, useMemo, useRef, useState } from "@webpack/common";

const Native = VencordNative.pluginHelpers.SpotifyLiveLyrics as PluginNative<typeof import("./native")>;

const PresenceStore = findStoreLazy("PresenceStore");
const UserStore = findStoreLazy("UserStore");
const ReactDOMClientLazy = findByPropsLazy("createRoot", "hydrateRoot");

interface WordToken {
    time: number;
    endTime: number;
    word: string;
}

interface LyricLine {
    time: number;
    endTime: number;
    text: string;
    words: WordToken[];
    hasNativeWordSync: boolean;
    isInstrumental?: boolean;
}

interface TrackInfo {
    syncId: string;
    title: string;
    artist: string;
    album: string;
    coverUrl: string | null;
    durationMs: number;
}

interface LyricsResult {
    synced: LyricLine[];
    plain: string | null;
    source: string;
    quality: number;
}

interface ScatteredChar {
    char: string;
    appearTime: number;
    xOffset: number;
    yOffset: number;
    rotate: number;
    scale: number;
    isSpace: boolean;
    isAccent: boolean;
    waveDelaySec?: number;
}

interface ScatteredLineLayout {
    baseX: number;
    baseY: number;
    tilt: number;
    chars: ScatteredChar[];
}

interface FadingScatterEntry {
    id: string;
    line: LyricLine;
    layout: ScatteredLineLayout;
    fadedAtMs: number;
}

interface CoverPalette {
    primary: string;
    accent: string;
    glow: string;
}

const DEFAULT_PALETTE: CoverPalette = {
    primary: "#f3ede0",
    accent: "#f7d488",
    glow: "rgba(212, 56, 44, 0.85)",
};

const HERO_SWITCH_MS = 60000; // 1:00, when she stops riding and starts walking
const HERO_WALK_END_MS = 107000; // 1:47, when the walking stops
const HERO_RISE_MS = 142000; // 2:22, she gets up and her lance forms
const CLASH_DURATION_MS = 2400; // raise this to make the clash last longer
const WALTZ_SECONDS = 5.4; // one trip across and back
const LINGER_DURATION_MS = 3200;
const MAX_LINGERING_LINES = 4;
const NOTE_GLYPHS = ["♪", "♫", "♬", "♩"];

const lyricsCache = new Map<string, LyricsResult>();
const paletteCache = new Map<string, CoverPalette>();

const SOURCES = [
    { id: "auto", label: "Auto (Instant Synced Race)" },
    { id: "spotify", label: "Spotify (Official)" },
    { id: "lrclib", label: "LRCLIB (Synced)" },
    { id: "netease", label: "NetEase (Word/Line Sync)" },
    { id: "kugou", label: "Kugou (Synced)" },
    { id: "genius", label: "Genius.com" },
];

const settings = definePluginSettings({
    spotifySpDcCookie: {
        type: OptionType.STRING,
        description: "Optional: Paste your Spotify 'sp_dc' cookie from spotify.com for official Spotify lyrics",
        default: "",
    },
    timeOffsetMs: {
        type: OptionType.NUMBER,
        description: "Fine-tune sync offset in milliseconds (positive = earlier, negative = later)",
        default: 0,
    },
    buttonLeftPx: {
        type: OptionType.NUMBER,
        description: "Horizontal position (left in px) of the top-left toggle button",
        default: 150,
    },
    minimizedScatterOverlay: {
        type: OptionType.BOOLEAN,
        description: "Show Limbus/LoR-style letter-by-letter lyrics on screen when minimized",
        default: true,
    },
    minimizedOverlayScale: {
        type: OptionType.SLIDER,
        description: "Size scale for the minimized kinetic lyrics overlay",
        markers: [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0],
        default: 1.0,
        stickToMarkers: false,
    },
    rendezvousWaltzSpriteUrl: {
        type: OptionType.STRING,
        description: "Exclusive to Mili - Rendezvous: Image/GIF URL for the Meursault & Jeanne waltz sprite",
        default: "",
    },
    rendezvousClashSpriteUrl: {
        type: OptionType.STRING,
        description: "Exclusive to Mili - Rendezvous: Image/GIF URL for the Meursault & Jeanne clash sprite",
        default: "",
    },
    rendezvousClashVfxUrl: {
        type: OptionType.STRING,
        description: "Optional: your own image/GIF link for the clash effect (blank = simple sparks)",
        default: "",
    },
    heroSpriteUrl: {
        type: OptionType.STRING,
        description: "Mili - Hero: image/GIF link for the rider (she should face right)",
        default: "",
    },
    heroDefeatedSpriteUrl: {
        type: OptionType.STRING,
        description: "Mili - Hero: image/GIF link for defeated Sancho after 1:00 (facing right)",
        default: "",
    },
    heroRiseSpriteUrl: {
        type: OptionType.STRING,
        description: "Mili - Hero: image/GIF link for her standing up at 2:22",
        default: "",
    },
    rendezvousSpriteScale: {
        type: OptionType.SLIDER,
        description: "Size scale for the Rendezvous waltz & clash sprites",
        markers: [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0],
        default: 1.0,
        stickToMarkers: false,
    },
    autoEstimatePlainSync: {
        type: OptionType.BOOLEAN,
        description: "Animate word-by-word on unsynced lyrics only when no synced source exists",
        default: true,
    },
});

function isRendezvousTrack(track: TrackInfo | null): boolean {
    if (!track) return false;
    const t = track.title.toLowerCase();
    const a = track.artist.toLowerCase();
    return t.includes("rendezvous") && a.includes("mili");
}

function getLineSungEndMs(line: LyricLine): number {
    if (line.words.length > 0) {
        return line.words[line.words.length - 1].endTime;
    }
    return Math.min(line.endTime, line.time + Math.max(900, line.text.length * 75));
}

function extractCoverPalette(coverUrl: string | null): Promise<CoverPalette> {
    if (!coverUrl) return Promise.resolve(DEFAULT_PALETTE);
    if (paletteCache.has(coverUrl)) return Promise.resolve(paletteCache.get(coverUrl)!);

    return new Promise(resolve => {
        const img = new Image();
        img.crossOrigin = "Anonymous";
        img.onload = () => {
            try {
                const canvas = document.createElement("canvas");
                canvas.width = 32;
                canvas.height = 32;
                const ctx = canvas.getContext("2d");
                if (!ctx) {
                    resolve(DEFAULT_PALETTE);
                    return;
                }
                ctx.drawImage(img, 0, 0, 32, 32);
                const data = ctx.getImageData(0, 0, 32, 32).data;

                let bestScore = -1;
                let bestR = 235;
                let bestG = 215;
                let bestB = 180;

                for (let i = 0; i < data.length; i += 4) {
                    const r = data[i];
                    const g = data[i + 1];
                    const b = data[i + 2];
                    const a = data[i + 3];
                    if (a < 128) continue;

                    const max = Math.max(r, g, b);
                    const min = Math.min(r, g, b);
                    const lum = (max + min) / 2;
                    const sat = max === min ? 0 : (max - min) / (lum > 127 ? 510 - max - min : max + min);

                    if (lum < 35 || lum > 240) continue;
                    const score = sat * 2.2 + (lum / 255) * 0.8;
                    if (score > bestScore) {
                        bestScore = score;
                        bestR = r;
                        bestG = g;
                        bestB = b;
                    }
                }

                const lift = (c: number) => Math.min(255, Math.round(c + (255 - c) * 0.35));
                const soft = (c: number) => Math.min(255, Math.round(c + (255 - c) * 0.72));

                const palette: CoverPalette = {
                    primary: `rgb(${soft(bestR)}, ${soft(bestG)}, ${soft(bestB)})`,
                    accent: `rgb(${lift(bestR)}, ${lift(bestG)}, ${lift(bestB)})`,
                    glow: `rgba(${bestR}, ${bestG}, ${bestB}, 0.9)`,
                };
                paletteCache.set(coverUrl, palette);
                resolve(palette);
            } catch {
                resolve(DEFAULT_PALETTE);
            }
        };
        img.onerror = () => resolve(DEFAULT_PALETTE);
        img.src = coverUrl;
    });
}

function seededRandom(seed: number): () => number {
    let s = seed % 2147483647;
    if (s <= 0) s += 2147483646;
    return () => {
        s = (s * 16807) % 2147483647;
        return (s - 1) / 2147483646;
    };
}

function getCharAdvance(ch: string): number {
    if ("ilI1.,'!:;|".includes(ch)) return 9;
    if ("fjrt()-[]\"".includes(ch)) return 11;
    if ("mwMW@#%&".includes(ch)) return 21;
    if (ch >= "A" && ch <= "Z") return 17;
    return 14.5;
}

function buildScatteredLayout(
    line: LyricLine,
    lineIndex: number,
    overlayScale: number,
    occupiedYs: number[] = []
): ScatteredLineLayout {
    const rand = seededRandom((line.time || 1) + lineIndex * 9973);
    const s = Math.max(0.4, overlayScale || 1);

    const tilt = (rand() - 0.5) * 6;
    const chars: ScatteredChar[] = [];

    const pickY = () => {
        let bestCandidate = 16 + rand() * 64;
        let bestMinDist = -1;

        for (let attempt = 0; attempt < 12; attempt++) {
            const candidate = 16 + rand() * 64;
            if (occupiedYs.length === 0) return candidate;
            const minDist = Math.min(...occupiedYs.map(y => Math.abs(candidate - y)));
            if (minDist >= 14) return candidate;
            if (minDist > bestMinDist) {
                bestMinDist = minDist;
                bestCandidate = candidate;
            }
        }
        return bestCandidate;
    };

    if (line.isInstrumental) {
        const soloSpan = Math.max(2500, line.endTime - line.time);
        const noteCount = soloSpan >= 12000 ? 5 : soloSpan >= 7000 ? 4 : 3;
        const staggerStep = Math.min(900, Math.floor((soloSpan * 0.45) / noteCount));

        for (let n = 0; n < noteCount; n++) {
            const glyph = NOTE_GLYPHS[(n + Math.floor(rand() * NOTE_GLYPHS.length)) % NOTE_GLYPHS.length];
            chars.push({
                char: glyph,
                appearTime: line.time + n * staggerStep,
                xOffset: (n * 54 + (rand() - 0.5) * 20) * s,
                yOffset: (rand() - 0.5) * 34 * s,
                rotate: (rand() - 0.5) * 18,
                scale: 1.05 + rand() * 0.35,
                isSpace: false,
                isAccent: n % 2 === 0,
                waveDelaySec: Number((n * 0.42 + rand() * 0.25).toFixed(2)),
            });
        }

        return {
            baseX: 16 + rand() * 46,
            baseY: pickY(),
            tilt: 0,
            chars,
        };
    }

    const words = line.words.length > 0 ? line.words : buildInterpolatedWords(line.text, line.time, line.endTime);
    let cursorX = 0;

    words.forEach((wt, wIdx) => {
        const letters = Array.from(wt.word);
        const wordSpan = Math.max(80, (wt.endTime - wt.time) * 0.85);
        const step = letters.length > 1 ? wordSpan / letters.length : 0;

        letters.forEach((ch, cIdx) => {
            const jitterY = (rand() - 0.5) * 5 * s;
            const rot = (rand() - 0.5) * 8;
            const scale = 0.96 + rand() * 0.12;
            const isAccent = cIdx === 0 && (wIdx === 0 || rand() > 0.65);

            chars.push({
                char: ch,
                appearTime: wt.time + cIdx * step,
                xOffset: cursorX,
                yOffset: jitterY,
                rotate: rot,
                scale,
                isSpace: false,
                isAccent,
            });

            cursorX += getCharAdvance(ch) * s;
        });

        if (wIdx < words.length - 1) {
            chars.push({
                char: " ",
                appearTime: wt.endTime,
                xOffset: cursorX,
                yOffset: 0,
                rotate: 0,
                scale: 1,
                isSpace: true,
                isAccent: false,
            });
            cursorX += 13 * s;
        }
    });

    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const widthPct = Math.min(78, (cursorX / vw) * 100);
    const maxStartPct = Math.max(10, 88 - widthPct);
    const baseX = 8 + rand() * Math.max(2, maxStartPct - 8);
    const baseY = pickY();

    return { baseX, baseY, tilt, chars };
}

function cleanTrackTitle(title: string): string {
    return title
        .replace(/\s*\([^)]*(?:feat|ft|remaster|version|edit|mix|live|deluxe|bonus|cover)[^)]*\)/gi, "")
        .replace(/\s*-\s*(?:remaster|single|live|acoustic|radio edit|deluxe|cover).*$/i, "")
        .trim();
}

function formatTime(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function buildInterpolatedWords(text: string, startTime: number, endTime: number): WordToken[] {
    const rawWords = text.split(/\s+/).filter(Boolean);
    if (rawWords.length === 0) return [];

    const effectiveEnd = Math.min(endTime, startTime + Math.max(1000, Math.min(5000, endTime - startTime)));
    const span = Math.max(250, effectiveEnd - startTime);

    const weights = rawWords.map(w => Math.max(2, w.replace(/[^a-zA-Z0-9]/g, "").length));
    const totalWeight = weights.reduce((a, b) => a + b, 0);

    let cursor = startTime;
    return rawWords.map((word, idx) => {
        const slice = (weights[idx] / totalWeight) * span;
        const wStart = cursor;
        const wEnd = cursor + slice;
        cursor = wEnd;
        return { time: wStart, endTime: wEnd, word };
    });
}

function injectInstrumentalBreaks(lines: LyricLine[], trackDurationMs = 0): LyricLine[] {
    if (lines.length === 0) return lines;
    const result: LyricLine[] = [];

    const INTRO_THRESHOLD_MS = 2500;
    const GAP_THRESHOLD_MS = 4500;

    if (lines[0].time > INTRO_THRESHOLD_MS) {
        result.push({
            time: 0,
            endTime: lines[0].time,
            text: "♪ ♫ ♪",
            words: [],
            hasNativeWordSync: false,
            isInstrumental: true,
        });
    }

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const isOnlyNote = /^[♪♫♩♬\s]+$/.test(line.text);

        if (isOnlyNote) {
            result.push({
                ...line,
                text: "♪ ♫ ♪",
                words: [],
                isInstrumental: true,
            });
            continue;
        }

        const nextLineStart =
            i + 1 < lines.length
                ? lines[i + 1].time
                : trackDurationMs > line.time
                  ? trackDurationMs
                  : line.endTime;

        const sungEnd =
            line.hasNativeWordSync && line.words.length > 0
                ? line.words[line.words.length - 1].endTime
                : Math.min(nextLineStart, line.time + Math.max(2500, Math.min(5500, line.text.length * 90)));

        const silentGap = nextLineStart - sungEnd;
        if (silentGap >= GAP_THRESHOLD_MS) {
            const breakStart = Math.round(sungEnd + 600);
            result.push({
                ...line,
                endTime: breakStart,
            });
            result.push({
                time: breakStart,
                endTime: nextLineStart,
                text: "♪ ♫ ♪",
                words: [],
                hasNativeWordSync: false,
                isInstrumental: true,
            });
        } else {
            result.push(line);
        }
    }

    return result;
}

function parseLRC(lrc: string, trackDurationMs = 0): LyricLine[] {
    const rawEntries: { time: number; rawBody: string }[] = [];
    const lineTagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const rawLine of lrc.split(/\r?\n/)) {
        const matches = [...rawLine.matchAll(lineTagRegex)];
        if (matches.length === 0) continue;

        const body = rawLine.replace(lineTagRegex, "").trim();
        if (!body) continue;

        for (const match of matches) {
            const minutes = parseInt(match[1], 10);
            const seconds = parseInt(match[2], 10);
            const msStr = (match[3] || "0").padEnd(3, "0").slice(0, 3);
            const ms = parseInt(msStr, 10);
            rawEntries.push({
                time: minutes * 60 * 1000 + seconds * 1000 + ms,
                rawBody: body,
            });
        }
    }

    rawEntries.sort((a, b) => a.time - b.time);

    const dedupedEntries: { time: number; rawBody: string }[] = [];
    for (const entry of rawEntries) {
        const prev = dedupedEntries[dedupedEntries.length - 1];
        if (prev && Math.abs(prev.time - entry.time) <= 50) {
            continue;
        }
        dedupedEntries.push(entry);
    }

    const wordTagRegex = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/g;

    const parsedLines = dedupedEntries.map((entry, idx) => {
        const nextTime =
            idx + 1 < dedupedEntries.length
                ? dedupedEntries[idx + 1].time
                : trackDurationMs > entry.time
                  ? trackDurationMs
                  : entry.time + 3500;

        const wordMatches = [...entry.rawBody.matchAll(wordTagRegex)];
        if (wordMatches.length > 0) {
            const tokens: WordToken[] = [];
            for (let i = 0; i < wordMatches.length; i++) {
                const wm = wordMatches[i];
                const wMin = parseInt(wm[1], 10);
                const wSec = parseInt(wm[2], 10);
                const wMs = parseInt((wm[3] || "0").padEnd(3, "0").slice(0, 3), 10);
                const wTime = wMin * 60 * 1000 + wSec * 1000 + wMs;
                const wText = wm[4].trim();
                if (!wText) continue;

                const nextWTime =
                    i + 1 < wordMatches.length
                        ? (() => {
                              const n = wordMatches[i + 1];
                              return (
                                  parseInt(n[1], 10) * 60 * 1000 +
                                  parseInt(n[2], 10) * 1000 +
                                  parseInt((n[3] || "0").padEnd(3, "0").slice(0, 3), 10)
                              );
                          })()
                        : nextTime;

                tokens.push({ time: wTime, endTime: Math.max(wTime + 120, nextWTime), word: wText });
            }

            const cleanText = tokens.map(t => t.word).join(" ");
            return {
                time: entry.time,
                endTime: nextTime,
                text: cleanText,
                words: tokens,
                hasNativeWordSync: true,
            };
        }

        const cleanText = entry.rawBody.replace(/<[^>]+>/g, "").trim();
        return {
            time: entry.time,
            endTime: nextTime,
            text: cleanText,
            words: buildInterpolatedWords(cleanText, entry.time, nextTime),
            hasNativeWordSync: false,
        };
    });

    return injectInstrumentalBreaks(parsedLines, trackDurationMs);
}

function estimateSyncedFromPlain(plain: string, durationMs: number): LyricLine[] {
    const rawLines = plain
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l.length > 0 && !/^\[.*\]$/.test(l));

    if (rawLines.length === 0 || durationMs <= 0) return [];

    const startPad = 3000;
    const usableDuration = Math.max(1000, durationMs - 6000);
    const step = usableDuration / rawLines.length;

    const estimated = rawLines.map((text, i) => {
        const start = Math.round(startPad + i * step);
        const end = Math.round(start + step);
        return {
            time: start,
            endTime: end,
            text,
            words: buildInterpolatedWords(text, start, end),
            hasNativeWordSync: false,
        };
    });

    return injectInstrumentalBreaks(estimated, durationMs);
}

function streamAllLyrics(
    title: string,
    artist: string,
    durationMs: number,
    preferredSource: string,
    spotifyTrackId: string,
    spotifySpDc: string,
    bypassCache: boolean,
    onUpdate: (res: LyricsResult, isFinal: boolean) => void
): () => void {
    let cancelled = false;
    const cacheKey = `${preferredSource}:${spotifyTrackId}:${title.toLowerCase()}:${artist.toLowerCase()}`;

    if (!bypassCache && lyricsCache.has(cacheKey)) {
        onUpdate(lyricsCache.get(cacheKey)!, true);
        return () => {
            cancelled = true;
        };
    }

    if (!Native?.searchNativeLyrics) {
        onUpdate({ synced: [], plain: null, source: "Native helper unavailable", quality: 0 }, true);
        return () => {
            cancelled = true;
        };
    }

    Native.searchNativeLyrics(title, artist, preferredSource, spotifyTrackId, spotifySpDc)
        .then(r => {
            if (cancelled) return;
            if (!r?.syncedLrc && !r?.plain) {
                onUpdate(
                    {
                        synced: [],
                        plain: null,
                        source:
                            preferredSource === "spotify" && !spotifySpDc.trim()
                                ? "Set sp_dc cookie in Settings"
                                : "None found",
                        quality: 0,
                    },
                    true
                );
                return;
            }

            const parsed = r.syncedLrc ? parseLRC(r.syncedLrc, durationMs) : [];
            const res: LyricsResult = {
                synced: parsed,
                plain: r.plain,
                source: r.source,
                quality: parsed.length > 0 ? 3 : 1,
            };
            lyricsCache.set(cacheKey, res);
            onUpdate(res, true);
        })
        .catch(() => {
            if (cancelled) return;
            onUpdate({ synced: [], plain: null, source: "Lookup failed", quality: 0 }, true);
        });

    return () => {
        cancelled = true;
    };
}

function getLiveSpotifyPlayback(): { track: TrackInfo; positionMs: number; isPlaying: boolean; mode: "spotify-store" | "presence" } | null {
    try {
        const storeTrack = SpotifyStore?.track;
        if (storeTrack?.id) {
            const isPlaying = Boolean(SpotifyStore.isPlaying);
            const posMs = typeof SpotifyStore.position === "number" ? SpotifyStore.position : 0;
            const durationMs = Number(storeTrack.duration) || 0;
            const artists = Array.isArray(storeTrack.artists)
                ? storeTrack.artists.map((a: any) => a.name).join("; ")
                : "Unknown Artist";
            const coverUrl = storeTrack.album?.image?.url || null;

            return {
                track: {
                    syncId: storeTrack.id,
                    title: storeTrack.name || "Unknown Track",
                    artist: artists,
                    album: storeTrack.album?.name || "",
                    coverUrl,
                    durationMs,
                },
                positionMs: posMs,
                isPlaying,
                mode: "spotify-store",
            };
        }
    } catch {}

    try {
        const userId = UserStore?.getCurrentUser?.()?.id;
        if (!userId || !PresenceStore?.getActivities) return null;

        const activities = PresenceStore.getActivities(userId) || [];
        const spotify = activities.find((a: any) => a.name === "Spotify" && a.type === 2);
        if (!spotify) return null;

        let coverUrl: string | null = null;
        const rawImg: string | undefined = spotify.assets?.large_image;
        if (rawImg?.startsWith("spotify:")) {
            coverUrl = `https://i.scdn.co/image/${rawImg.replace("spotify:", "")}`;
        } else if (rawImg?.startsWith("http")) {
            coverUrl = rawImg;
        }

        const start = spotify.timestamps?.start || Date.now();
        const end = spotify.timestamps?.end || start;
        const durationMs = Math.max(0, end - start);
        const positionMs = Math.max(0, Date.now() - start);

        return {
            track: {
                syncId: spotify.sync_id || "",
                title: spotify.details || "Unknown Track",
                artist: spotify.state || "Unknown Artist",
                album: spotify.assets?.large_text || "",
                coverUrl,
                durationMs,
            },
            positionMs,
            isPlaying: true,
            mode: "presence",
        };
    } catch {
        return null;
    }
}

function FloatingLyricsDock() {
    const {
        timeOffsetMs,
        buttonLeftPx,
        minimizedScatterOverlay,
        minimizedOverlayScale,
        rendezvousWaltzSpriteUrl,
        rendezvousClashSpriteUrl,
        rendezvousClashVfxUrl,
        heroSpriteUrl,
        heroDefeatedSpriteUrl,
        heroRiseSpriteUrl,
        rendezvousSpriteScale,
        autoEstimatePlainSync,
        spotifySpDcCookie,
    } = settings.use([
        "timeOffsetMs",
        "buttonLeftPx",
        "minimizedScatterOverlay",
        "minimizedOverlayScale",
        "rendezvousWaltzSpriteUrl",
        "rendezvousClashSpriteUrl",
        "rendezvousClashVfxUrl",
        "heroSpriteUrl",
        "heroDefeatedSpriteUrl",
        "heroRiseSpriteUrl",
        "rendezvousSpriteScale",
        "autoEstimatePlainSync",
        "spotifySpDcCookie",
    ]);
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const [showSearch, setShowSearch] = useState<boolean>(false);
    const [track, setTrack] = useState<TrackInfo | null>(null);
    const [palette, setPalette] = useState<CoverPalette>(DEFAULT_PALETTE);
    const [elapsedMs, setElapsedMs] = useState<number>(0);
    const [syncMode, setSyncMode] = useState<"spotify-store" | "presence">("presence");
    const [isPaused, setIsPaused] = useState<boolean>(false);
    const [localOffsetMs, setLocalOffsetMs] = useState<number>(0);
    const [syncedLines, setSyncedLines] = useState<LyricLine[]>([]);
    const [plainLyrics, setPlainLyrics] = useState<string | null>(null);
    const [isEstimatedSync, setIsEstimatedSync] = useState<boolean>(false);
    const [source, setSource] = useState<string>("");
    const [preferredSource, setPreferredSource] = useState<string>("auto");
    const [customQuery, setCustomQuery] = useState<string>("");
    const [reloadKey, setReloadKey] = useState<number>(0);
    const [loading, setLoading] = useState<boolean>(false);
    const [activeIndex, setActiveIndex] = useState<number>(-1);
    const [copiedToast, setCopiedToast] = useState<string | null>(null);
    const [fadingScatters, setFadingScatters] = useState<FadingScatterEntry[]>([]);

    const [pos, setPos] = useState({ x: 150, y: 46 });
    const [dragging, setDragging] = useState(false);
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
    const scrollBoxRef = useRef<HTMLDivElement | null>(null);
    const activeLineRef = useRef<HTMLDivElement | null>(null);
    const trackRef = useRef<TrackInfo | null>(null);
    const prevActiveRef = useRef<{ line: LyricLine; layout: ScatteredLineLayout; id: string } | null>(null);
    const occupiedYsRef = useRef<number[]>([]);
    const lingerTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

    const totalOffset = timeOffsetMs + localOffsetMs;
    const scaleFactor = Math.max(0.4, minimizedOverlayScale || 1);
    const spriteScaleFactor = Math.max(0.4, rendezvousSpriteScale || 1);
    const showRendezvousStage = !isOpen && isRendezvousTrack(track);

    const showHeroStage =
        !isOpen && !!track && cleanTrackTitle(track.title).toLowerCase() === "hero" && track.artist.toLowerCase().includes("mili");

    useEffect(() => {
        return () => {
            for (const timer of lingerTimersRef.current.values()) {
                clearTimeout(timer);
            }
            lingerTimersRef.current.clear();
        };
    }, []);

    useEffect(() => {
        let active = true;
        extractCoverPalette(track?.coverUrl || null).then(p => {
            if (active) setPalette(p);
        });
        return () => {
            active = false;
        };
    }, [track?.coverUrl]);

    useEffect(() => {
        let rafId: number;

        const tick = () => {
            const live = getLiveSpotifyPlayback();
            const prev = trackRef.current;

            if (!live && prev) {
                trackRef.current = null;
                setTrack(null);
                setFadingScatters([]);
                occupiedYsRef.current = [];
            } else if (live) {
                const trackChanged = !prev || prev.syncId !== live.track.syncId || prev.title !== live.track.title;
                if (trackChanged) {
                    trackRef.current = live.track;
                    prevActiveRef.current = null;
                    setFadingScatters([]);
                    occupiedYsRef.current = [];
                    setCustomQuery("");
                    setLocalOffsetMs(0);
                    setTrack(live.track);
                }

                setSyncMode(live.mode);
                setIsPaused(!live.isPlaying);

                const nowElapsed = Math.max(0, live.positionMs + totalOffset);
                setElapsedMs(nowElapsed);

                if (syncedLines.length > 0 && !customQuery) {
                    let idx = -1;
                    for (let i = 0; i < syncedLines.length; i++) {
                        if (nowElapsed >= syncedLines[i].time) {
                            idx = i;
                        } else {
                            break;
                        }
                    }
                    setActiveIndex(prevIdx => (prevIdx !== idx ? idx : prevIdx));
                }
            }

            rafId = requestAnimationFrame(tick);
        };

        rafId = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(rafId);
    }, [syncedLines, totalOffset, customQuery]);

    useEffect(() => {
        const box = scrollBoxRef.current;
        const lineEl = activeLineRef.current;
        if (!box || !lineEl || activeIndex < 0) return;

        const targetTop = lineEl.offsetTop - box.clientHeight * 0.42 + lineEl.clientHeight / 2;
        box.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    }, [activeIndex]);

    useEffect(() => {
        if (!track && !customQuery.trim()) {
            setSyncedLines([]);
            setPlainLyrics(null);
            setIsEstimatedSync(false);
            setActiveIndex(-1);
            return;
        }

        setLoading(true);
        setSyncedLines([]);
        setPlainLyrics(null);
        setIsEstimatedSync(false);
        setActiveIndex(-1);
        prevActiveRef.current = null;
        setFadingScatters([]);
        occupiedYsRef.current = [];

        const searchTitle = customQuery.trim() ? customQuery.trim() : cleanTrackTitle(track!.title);
        const searchArtist = customQuery.trim() ? "" : track!.artist.split(";")[0].trim();
        const durationMs = track?.durationMs || 0;
        const trackId = customQuery.trim() ? "" : track?.syncId || "";

        return streamAllLyrics(
            searchTitle,
            searchArtist,
            durationMs,
            preferredSource,
            trackId,
            spotifySpDcCookie,
            reloadKey > 0,
            (result, isFinal) => {
                if (result.synced.length > 0) {
                    setSyncedLines(result.synced);
                    setPlainLyrics(result.plain);
                    setIsEstimatedSync(false);
                    setLoading(false);
                } else if (result.plain && autoEstimatePlainSync && durationMs > 0 && !customQuery.trim()) {
                    setSyncedLines(estimateSyncedFromPlain(result.plain, durationMs));
                    setPlainLyrics(result.plain);
                    setIsEstimatedSync(true);
                    setLoading(false);
                } else if (result.plain) {
                    setSyncedLines([]);
                    setPlainLyrics(result.plain);
                    setIsEstimatedSync(false);
                    setLoading(false);
                } else if (isFinal) {
                    setLoading(false);
                }

                if (result.source && result.source !== "None") {
                    setSource(result.source);
                } else if (isFinal) {
                    setSource(result.source);
                }
            }
        );
    }, [track?.syncId, track?.title, preferredSource, reloadKey, autoEstimatePlainSync, spotifySpDcCookie]);

    useEffect(() => {
        if (!dragging) return;
        const onMove = (e: MouseEvent) => {
            setPos({
                x: Math.max(0, Math.min(window.innerWidth - 390, e.clientX - dragOffset.x)),
                y: Math.max(0, Math.min(window.innerHeight - 80, e.clientY - dragOffset.y)),
            });
        };
        const onUp = () => setDragging(false);

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
    }, [dragging, dragOffset]);

    const copyLine = (text: string) => {
        navigator.clipboard?.writeText(text);
        setCopiedToast("Copied!");
        setTimeout(() => setCopiedToast(null), 1300);
    };

    const durationMs = track?.durationMs || 1;
    const progressPct = track ? Math.min(100, Math.max(0, (elapsedMs / durationMs) * 100)) : 0;
    const currentLine = activeIndex >= 0 && syncedLines[activeIndex] ? syncedLines[activeIndex] : null;

    // Clash at the end of every 2nd vocal lyric line during "Rendezvous".
    // It can carry over into the next line so it lasts the full duration.
    const clashInfo = useMemo(() => {
        const result = { isClashing: false, burstKey: 0 };
        if (!showRendezvousStage || activeIndex < 0) return result;

        let vocalCount = 0;
        for (let i = 0; i <= activeIndex; i++) {
            const line = syncedLines[i];
            if (!line || line.isInstrumental) continue;
            vocalCount++;
            if (vocalCount % 2 !== 0) continue;

            const clashStart = Math.max(line.time, getLineSungEndMs(line) - 220);
            if (elapsedMs >= clashStart && elapsedMs <= clashStart + CLASH_DURATION_MS) {
                return { isClashing: true, burstKey: vocalCount };
            }
        }
        return result;
    }, [showRendezvousStage, activeIndex, syncedLines, elapsedMs]);

    const scatterLayout = useMemo(() => {
        if (!currentLine) return null;
        return buildScatteredLayout(currentLine, activeIndex, scaleFactor, occupiedYsRef.current);
    }, [currentLine, activeIndex, scaleFactor]);

    useEffect(() => {
        if (!track || !currentLine || !scatterLayout) return;
        const currentId = `${track.syncId}-${activeIndex}`;
        const prev = prevActiveRef.current;

        if (prev && prev.id !== currentId) {
            const entryId = `${prev.id}-${Date.now()}`;
            const newEntry: FadingScatterEntry = {
                id: entryId,
                line: prev.line,
                layout: prev.layout,
                fadedAtMs: Date.now(),
            };

            setFadingScatters(list => {
                const updated = [...list.slice(-(MAX_LINGERING_LINES - 1)), newEntry];
                occupiedYsRef.current = [scatterLayout.baseY, ...updated.map(e => e.layout.baseY)];
                return updated;
            });

            const timer = setTimeout(() => {
                setFadingScatters(curr => {
                    const filtered = curr.filter(e => e.id !== entryId);
                    occupiedYsRef.current = filtered.map(e => e.layout.baseY);
                    return filtered;
                });
                lingerTimersRef.current.delete(entryId);
            }, LINGER_DURATION_MS);

            lingerTimersRef.current.set(entryId, timer);
        } else {
            occupiedYsRef.current = [scatterLayout.baseY];
        }

        prevActiveRef.current = { line: currentLine, layout: scatterLayout, id: currentId };
    }, [track?.syncId, activeIndex, currentLine, scatterLayout]);

    const renderScatteredGroup = (
        line: LyricLine,
        layout: ScatteredLineLayout,
        groupKey: string,
        isFadingOut: boolean
    ) => (
        <div
            key={groupKey}
            style={{
                position: "absolute",
                left: `${layout.baseX}%`,
                top: `${layout.baseY}%`,
                transform: `rotate(${layout.tilt}deg)`,
                transformOrigin: "left center",
                animation: isFadingOut
                    ? `pmLineFadeOut ${LINGER_DURATION_MS}ms cubic-bezier(0.25, 0.1, 0.25, 1) forwards`
                    : "none",
            }}
        >
            {layout.chars.map((c, idx) => {
                if (c.isSpace) return null;
                const isVisible = isFadingOut || elapsedMs >= c.appearTime;
                if (!isVisible) return null;

                const baseFontPx = line.isInstrumental ? 30 : c.isAccent ? 26 : 22;
                const delaySec = c.waveDelaySec ?? 0;

                return (
                    <span
                        key={idx}
                        style={{
                            position: "absolute",
                            left: 0,
                            top: 0,
                            fontFamily: "'Cinzel', 'Playfair Display', 'Georgia', serif",
                            fontSize: `${Math.round(baseFontPx * scaleFactor)}px`,
                            fontWeight: c.isAccent ? 800 : 600,
                            letterSpacing: "0.03em",
                            color: line.isInstrumental
                                ? palette.accent
                                : c.isAccent
                                  ? palette.accent
                                  : palette.primary,
                            textShadow: line.isInstrumental
                                ? `0 0 18px ${palette.glow}, 0 2px 10px rgba(0, 0, 0, 0.95)`
                                : c.isAccent
                                  ? `0 0 14px ${palette.glow}, 0 2px 8px rgba(0, 0, 0, 0.95)`
                                  : `0 0 8px ${palette.glow}, 0 2px 6px rgba(0, 0, 0, 0.92)`,
                            userSelect: "none",
                            whiteSpace: "pre",
                            "--tx": `${c.xOffset}px`,
                            "--ty": `${c.yOffset}px`,
                            "--rot": `${c.rotate}deg`,
                            "--sc": c.scale,
                            transform: isFadingOut
                                ? `translate(${c.xOffset}px, ${c.yOffset}px) rotate(${c.rotate}deg) scale(${c.scale})`
                                : undefined,
                            animation: isFadingOut
                                ? line.isInstrumental
                                    ? `pmNoteFloatWave 2.6s ease-in-out ${delaySec}s infinite`
                                    : "none"
                                : line.isInstrumental
                                  ? `pmLetterSnap 0.34s cubic-bezier(0.22, 1, 0.36, 1) forwards, pmNoteFloatWave 2.6s ease-in-out ${delaySec}s infinite`
                                  : "pmLetterSnap 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards",
                        } as React.CSSProperties}
                    >
                        {c.char}
                    </span>
                );
            })}
        </div>
    );

    const waltzUrl = rendezvousWaltzSpriteUrl.trim();
    const clashUrl = rendezvousClashSpriteUrl.trim();
    const activeSpriteUrl = clashInfo.isClashing && clashUrl ? clashUrl : waltzUrl || clashUrl;

    return (
        <>
            <style>{`
                @keyframes vcDockNoteWave {
                    0%, 100% { transform: translateY(0px) rotate(-5deg); opacity: 0.78; }
                    50% { transform: translateY(-4px) rotate(6deg); opacity: 1; }
                }
                @keyframes pmNoteFloatWave {
                    0% {
                        transform: translate(var(--tx), var(--ty)) rotate(calc(var(--rot) - 6deg)) scale(var(--sc));
                    }
                    25% {
                        transform: translate(calc(var(--tx) + 12px), calc(var(--ty) - 12px)) rotate(calc(var(--rot) + 4deg)) scale(calc(var(--sc) * 1.04));
                    }
                    50% {
                        transform: translate(calc(var(--tx) + 24px), var(--ty)) rotate(calc(var(--rot) - 4deg)) scale(var(--sc));
                    }
                    75% {
                        transform: translate(calc(var(--tx) + 12px), calc(var(--ty) + 12px)) rotate(calc(var(--rot) + 6deg)) scale(calc(var(--sc) * 0.97));
                    }
                    100% {
                        transform: translate(var(--tx), var(--ty)) rotate(calc(var(--rot) - 6deg)) scale(var(--sc));
                    }
                }
                @keyframes pmLetterSnap {
                    0% {
                        opacity: 0;
                        filter: blur(4px);
                        transform: translate(var(--tx), calc(var(--ty) - 8px)) rotate(calc(var(--rot) * 1.4)) scale(1.22);
                    }
                    70% {
                        opacity: 1;
                        filter: blur(0px);
                        transform: translate(var(--tx), calc(var(--ty) + 1px)) rotate(calc(var(--rot) * 0.9)) scale(0.98);
                    }
                    100% {
                        opacity: 1;
                        filter: blur(0px);
                        transform: translate(var(--tx), var(--ty)) rotate(var(--rot)) scale(var(--sc));
                    }
                }
                @keyframes pmLineFadeOut {
                    0% {
                        opacity: 1;
                        filter: blur(0px);
                        margin-top: 0px;
                    }
                    55% {
                        opacity: 0.92;
                        filter: blur(0px);
                        margin-top: -2px;
                    }
                    100% {
                        opacity: 0;
                        filter: blur(4px);
                        margin-top: -14px;
                    }
                }
                @keyframes pmRendezvousWaltz {
                    0%, 100% { transform: translate(-50%, 0px) translateX(-70px) translateY(0px) rotate(-3deg); }
                    25% { transform: translate(-50%, 0px) translateX(0px) translateY(-16px) rotate(1.5deg); }
                    50% { transform: translate(-50%, 0px) translateX(70px) translateY(0px) rotate(3deg); }
                    75% { transform: translate(-50%, 0px) translateX(0px) translateY(12px) rotate(-1.5deg); }
                }
                @keyframes pmHeroLap {
                    0%, 100% { left: 8px; top: calc(100vh - 220px); }
                    35% { left: calc(100vw - 190px); top: calc(100vh - 220px); }
                    50% { left: calc(100vw - 190px); top: 40px; }
                    85% { left: 8px; top: 40px; }
                }
                @keyframes pmHeroFace {
                    0% { transform: scaleX(1); }
                    50% { transform: scaleX(-1); }
                    100% { transform: scaleX(1); }
                }
                @keyframes pmHeroGallop {
                    0%, 100% { transform: translateY(0px) rotate(-5deg); }
                    50% { transform: translateY(-16px) rotate(6deg); }
                }
                @keyframes pmHeroTrudge {
                    0%, 100% { left: 8px; }
                    50% { left: calc(100vw - 180px); }
                }
                @keyframes pmHeroPlod {
                    0%, 100% { transform: rotate(-1.5deg); }
                    50% { transform: rotate(2deg); }
                }
                @keyframes pmHeroRise {
                    0% { opacity: 0.5; transform: translateY(45px) rotate(-70deg); }
                    60% { opacity: 1; transform: translateY(14px) rotate(-18deg); }
                    100% { opacity: 1; transform: translateY(0px) rotate(0deg); }
                }
                @keyframes pmHeroCharge {
                    0%, 56% { transform: translateX(0); }
                    70%, 100% { transform: translateX(40vw); }
                }
                @keyframes pmLanceStrike {
                    0%, 46% { transform: translate(0, 0) rotate(0deg); }
                    56%, 82% { transform: translate(0, 0) rotate(90deg); }
                    90% { transform: translate(0, 80px) rotate(90deg); }
                    93% { transform: translate(0, 68px) rotate(95deg); }
                    97%, 100% { transform: translate(0, 80px) rotate(90deg); }
                }
                @keyframes pmLanceForm {
                    0% { clip-path: inset(100% -20px -20px -20px); opacity: 0.3; }
                    100% { clip-path: inset(-20px -20px -20px -20px); opacity: 1; }
                }
                @keyframes pmSpark {
                    0% { opacity: 1; transform: rotate(var(--a)) translateX(8px); }
                    100% { opacity: 0; transform: rotate(var(--a)) translateX(70px); }
                }
                @keyframes pmRendezvousFlip {
                    0% { transform: scaleX(1); }
                    50% { transform: scaleX(-1); }
                    100% { transform: scaleX(1); }
                }
            `}</style>

            {!isOpen && minimizedScatterOverlay && track && (
                <div
                    style={{
                        position: "fixed",
                        inset: 0,
                        pointerEvents: "none",
                        zIndex: 999990,
                        overflow: "hidden",
                    }}
                >
                    {fadingScatters.map(entry =>
                        renderScatteredGroup(
                            entry.line,
                            entry.layout,
                            `fading-${entry.id}`,
                            true
                        )
                    )}
                    {scatterLayout &&
                        currentLine &&
                        renderScatteredGroup(
                            currentLine,
                            scatterLayout,
                            `active-${track.syncId}-${activeIndex}`,
                            false
                        )}
                </div>
            )}

            {/* Exclusive Mili - "Rendezvous" Meursault & Jeanne Waltz / Clash Stage */}
            {showRendezvousStage && (
                <div
                    style={{
                        position: "fixed",
                        left: "50%",
                        bottom: "36px",
                        zIndex: 999991,
                        pointerEvents: "none",
                        userSelect: "none",
                        transform: "translateX(-50%)",
                        animation: `pmRendezvousWaltz ${WALTZ_SECONDS}s ease-in-out infinite`,
                        animationPlayState: isPaused || clashInfo.isClashing ? "paused" : "running",
                    }}
                >
                {/* faint spotlight from above; raise the opacity on this wrapper to make it stronger */}
                <div
                    style={{
                        position: "absolute",
                        left: "50%",
                        bottom: "-18px",
                        width: `${Math.round(220 * spriteScaleFactor)}px`,
                        height: `${Math.round(300 * spriteScaleFactor)}px`,
                        transform: "translateX(-50%)",
                        mixBlendMode: "screen",
                        opacity: 0.32,
                        zIndex: 2,
                    }}
                >
                    {/* wide soft beam, then a narrow brighter core */}
                    {[
                        { clip: "polygon(42% 0%, 58% 0%, 100% 92%, 0% 92%)", blur: 14, color: "#961832" },
                        { clip: "polygon(46% 0%, 54% 0%, 74% 92%, 26% 92%)", blur: 9, color: "#b87683" },
                    ].map(beam => (
                        <div key={beam.color} style={{ position: "absolute", inset: 0, filter: `blur(${beam.blur}px)` }}>
                            <div
                                style={{
                                    width: "100%",
                                    height: "100%",
                                    clipPath: beam.clip,
                                    background: `linear-gradient(180deg, ${beam.color} 0%, ${beam.color}aa 45%, transparent 92%)`,
                                }}
                            />
                        </div>
                    ))}
                    {/* pool of light on the floor */}
                    <div
                        style={{
                            position: "absolute",
                            left: 0,
                            right: 0,
                            bottom: 0,
                            height: "16%",
                            background: "radial-gradient(ellipse closest-side, #b87683, #961832 55%, transparent 100%)",
                        }}
                    />
                </div>

                {clashInfo.isClashing && (
                    <div
                        key={`vfx-${clashInfo.burstKey}`}
                        style={{ position: "absolute", left: "50%", top: "50%", zIndex: 1 }}
                    >
                        {rendezvousClashVfxUrl.trim() ? (
                            <img
                                src={rendezvousClashVfxUrl.trim()}
                                alt=""
                                style={{
                                    position: "absolute",
                                    height: `${Math.round(220 * spriteScaleFactor)}px`,
                                    maxWidth: "none",
                                    transform: "translate(-50%, -50%)",
                                }}
                            />
                        ) : (
                            [0, 40, 85, 140, 190, 235, 290, 325].map((angle, i) => (
                                <span
                                    key={angle}
                                    style={{
                                        position: "absolute",
                                        width: `${Math.round((i % 2 ? 26 : 44) * spriteScaleFactor)}px`,
                                        height: "3px",
                                        background: "linear-gradient(90deg, transparent, #ffd36b, #ffffff)",
                                        transformOrigin: "left center",
                                        opacity: 0,
                                        "--a": `${angle}deg`,
                                        animation: `pmSpark 0.45s ease-out ${(i % 3) * 0.08}s 5`,
                                        animationPlayState: isPaused ? "paused" : "running",
                                    } as React.CSSProperties}
                                />
                            ))
                        )}
                    </div>
                )}
                <div
                    style={{
                        animation: activeSpriteUrl ? `pmRendezvousFlip ${WALTZ_SECONDS}s step-end infinite`
                            : "none",
                        animationPlayState: isPaused || clashInfo.isClashing ? "paused" : "running",
                    }}
                >
                    {activeSpriteUrl ? (
                        <img
                            src={activeSpriteUrl}
                            alt={clashInfo.isClashing ? "Meursault & Jeanne Clash" : "Meursault & Jeanne Waltz"}
                            style={{
                                height: `${Math.round(180 * spriteScaleFactor)}px`,
                                width: "auto",
                                objectFit: "contain",
                                display: "block",
                            }}
                        />
                    ) : (
                        <div
                            style={{
                                padding: "8px 16px",
                                borderRadius: "999px",
                                background: "rgba(18, 14, 16, 0.82)",
                                border: `1px solid ${clashInfo.isClashing ? "#f7d488" : "rgba(212, 56, 44, 0.65)"}`,
                                boxShadow: clashInfo.isClashing
                                    ? "0 0 24px rgba(247, 212, 136, 0.8)"
                                    : "0 4px 16px rgba(0, 0, 0, 0.75)",
                                color: "#f7d488",
                                fontFamily: "'Cinzel', 'Georgia', serif",
                                fontSize: `${Math.round(13 * spriteScaleFactor)}px`,
                                fontWeight: 700,
                                letterSpacing: "0.06em",
                                whiteSpace: "nowrap",
                            }}
                        >
                            {clashInfo.isClashing ? "⚔ CLASH ⚔" : "♪ Waltz & Clash — Set Sprite URLs in Settings ♪"}
                        </div>
                    )}
                </div>
                </div>
            )}

            {/* Mili - "Hero": galloping around the screen on a cardboard horse */}
            {showHeroStage && (elapsedMs < HERO_SWITCH_MS || (elapsedMs >= HERO_WALK_END_MS && elapsedMs < HERO_RISE_MS)) && (
                <div
                    style={{
                        position: "fixed",
                        width: "180px",
                        height: "210px",
                        zIndex: 999991,
                        pointerEvents: "none",
                        animation: "pmHeroLap 14s linear infinite",
                        animationPlayState: isPaused ? "paused" : "running",
                    }}
                >
                    <div style={{ width: "100%", height: "100%", animation: "pmHeroFace 14s step-end infinite", animationPlayState: isPaused ? "paused" : "running" }}>
                        <div style={{ position: "relative", width: "100%", height: "100%", animation: "pmHeroGallop 0.5s ease-in-out infinite", animationPlayState: isPaused ? "paused" : "running" }}>
                            {heroSpriteUrl.trim() && (
                                <img
                                    src={heroSpriteUrl.trim()}
                                    alt=""
                                    style={{ position: "absolute", left: "50%", bottom: "60px", height: "140px", transform: "translateX(-60%)" }}
                                />
                            )}
                            <svg viewBox="0 0 180 120" width="180" height="120" style={{ position: "absolute", left: 0, bottom: 0 }}>
                                <g fill="#b98a52" stroke="#5e4023" strokeWidth="3" strokeLinejoin="round">
                                    <path d="M48 84 L38 116 L52 116 L62 86 Z M112 86 L124 116 L138 116 L126 84 Z" />
                                    <path d="M32 48 L12 72 L24 82 L42 62 Z" />
                                    <path d="M34 46 L122 46 L134 14 L146 4 L150 16 L174 36 L166 50 L144 42 L136 88 L40 90 Z" />
                                </g>
                                <path d="M122 46 L134 14 L124 20 L110 46 Z" fill="#7a5530" />
                                <circle cx="148" cy="26" r="4" fill="#2b1c0e" />
                                <path d="M62 52 L86 48 L88 60 L64 64 Z" fill="#e6d3a3" opacity="0.85" />
                                <path d="M46 76 H130" stroke="#8a6438" strokeWidth="2" strokeDasharray="6 5" />
                            </svg>
                        </div>
                    </div>
                </div>
            )}

            {/* after 1:00: she trudges slowly along the bottom */}
            {showHeroStage && elapsedMs >= HERO_SWITCH_MS && elapsedMs < HERO_WALK_END_MS && heroDefeatedSpriteUrl.trim() && (
                <div
                    style={{
                        position: "fixed",
                        bottom: "12px",
                        zIndex: 999991,
                        pointerEvents: "none",
                        animation: "pmHeroTrudge 36s linear infinite",
                        animationPlayState: isPaused ? "paused" : "running",
                    }}
                >
                    <div style={{ animation: "pmHeroFace 36s step-end infinite", animationPlayState: isPaused ? "paused" : "running" }}>
                        <div style={{ transform: "scaleX(-1)" }}>
                        <img
                            src={heroDefeatedSpriteUrl.trim()}
                            alt=""
                            style={{
                                display: "block",
                                height: "150px",
                                transformOrigin: "bottom center",
                                animation: "pmHeroPlod 1.8s ease-in-out infinite",
                                animationPlayState: isPaused ? "paused" : "running",
                            }}
                        />
                        </div>
                    </div>
                </div>
            )}

            {/* 2:22: she gets up and her lance forms */}
            {showHeroStage && elapsedMs >= HERO_RISE_MS && (
                <div
                    style={{
                        position: "fixed",
                        left: "calc(30% - 130px)",
                        bottom: "20px",
                        width: "260px",
                        height: "320px",
                        zIndex: 999991,
                        pointerEvents: "none",
                        animation: "pmHeroCharge 9s ease-in both",
                        animationPlayState: isPaused ? "paused" : "running",
                    }}
                >
                    {heroRiseSpriteUrl.trim() && (
                        <img
                            src={heroRiseSpriteUrl.trim()}
                            alt=""
                            style={{
                                position: "absolute",
                                left: "30px",
                                bottom: 0,
                                height: "200px",
                                transformOrigin: "bottom center",
                                animation: "pmHeroRise 2s ease-out both",
                                animationPlayState: isPaused ? "paused" : "running",
                            }}
                        />
                    )}
                    <div
                        style={{
                            position: "absolute",
                            right: "20px",
                            bottom: 0,
                            transformOrigin: "50% 72%",
                            animation: "pmLanceStrike 9s ease-in both",
                            animationPlayState: isPaused ? "paused" : "running",
                        }}
                    >
                    <svg
                        viewBox="0 0 60 320"
                        width="60"
                        height="320"
                        style={{
                            display: "block",
                            filter: "drop-shadow(0 0 7px #961832)",
                            animation: "pmLanceForm 1.8s ease-in-out 1.6s both",
                            animationPlayState: isPaused ? "paused" : "running",
                        }}
                    >
                        <path d="M30 0 L46 205 L14 205 Z" fill="#961832" />
                        <path d="M30 0 L34 205 L26 205 Z" fill="#b87683" />
                        <path d="M2 224 Q30 190 58 224 L36 220 L36 232 L24 232 L24 220 Z" fill="#720916" />
                        <rect x="26" y="230" width="8" height="70" fill="#45171e" />
                        <circle cx="30" cy="308" r="9" fill="#720916" />
                    </svg>
                    </div>
                </div>
            )}

            <button
                onClick={() => setIsOpen(o => !o)}
                title={
                    track
                        ? `${track.title} — ${track.artist.replace(/;/g, ", ")}${currentLine ? `\n♪ ${currentLine.text}` : ""}`
                        : "Live Lyrics"
                }
                style={{
                    position: "fixed",
                    top: "8px",
                    left: `${buttonLeftPx}px`,
                    zIndex: 999999,
                    height: "26px",
                    padding: "0 11px",
                    borderRadius: "999px",
                    border: `1px solid ${track ? palette.glow : "rgba(255, 255, 255, 0.14)"}`,
                    background: isOpen
                        ? `linear-gradient(135deg, ${palette.accent} 0%, ${palette.glow} 100%)`
                        : "rgba(24, 25, 28, 0.92)",
                    backdropFilter: "blur(8px)",
                    color: isOpen ? "#111214" : "#ffffff",
                    fontSize: "11.5px",
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 2px 8px rgba(0, 0, 0, 0.35)",
                    transition: "all 0.2s ease",
                    WebkitAppRegion: "no-drag",
                } as React.CSSProperties}
            >
                <span
                    style={{
                        width: "7px",
                        height: "7px",
                        borderRadius: "50%",
                        backgroundColor: track ? (isPaused ? "#f0b232" : isOpen ? "#111214" : palette.accent) : "#72767d",
                        boxShadow: track && !isPaused ? `0 0 6px ${palette.glow}` : "none",
                        flexShrink: 0,
                    }}
                />
                <span>Lyrics</span>
            </button>

            {isOpen && (
                <div
                    style={{
                        position: "fixed",
                        left: `${pos.x}px`,
                        top: `${pos.y}px`,
                        width: "390px",
                        borderRadius: "16px",
                        border: "1px solid rgba(255, 255, 255, 0.14)",
                        boxShadow: "0 20px 50px rgba(0, 0, 0, 0.72)",
                        zIndex: 999998,
                        color: "#ffffff",
                        fontFamily: "var(--font-primary)",
                        overflow: "hidden",
                        userSelect: "none",
                        backgroundColor: "#121316",
                    }}
                >
                    {track?.coverUrl && (
                        <div
                            style={{
                                position: "absolute",
                                inset: "-25px",
                                backgroundImage: `url(${track.coverUrl})`,
                                backgroundSize: "cover",
                                backgroundPosition: "center",
                                filter: "blur(32px) brightness(0.36) saturate(1.55)",
                                zIndex: 0,
                                pointerEvents: "none",
                                transition: "background-image 0.5s ease",
                            }}
                        />
                    )}

                    <div style={{ position: "relative", zIndex: 1 }}>
                        <div
                            onMouseDown={e => {
                                const tag = (e.target as HTMLElement).tagName;
                                if (tag === "SELECT" || tag === "BUTTON" || tag === "INPUT" || tag === "OPTION") return;
                                setDragging(true);
                                setDragOffset({ x: e.clientX - pos.x, y: e.clientY - pos.y });
                            }}
                            style={{
                                padding: "12px 14px 10px 14px",
                                display: "flex",
                                alignItems: "center",
                                gap: "10px",
                                cursor: "grab",
                                background: "rgba(0, 0, 0, 0.25)",
                                borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
                            }}
                        >
                            {track?.coverUrl ? (
                                <img
                                    src={track.coverUrl}
                                    alt="Album cover"
                                    style={{
                                        width: "42px",
                                        height: "42px",
                                        borderRadius: "8px",
                                        objectFit: "cover",
                                        boxShadow: "0 4px 14px rgba(0, 0, 0, 0.5)",
                                        flexShrink: 0,
                                    }}
                                />
                            ) : (
                                <div
                                    style={{
                                        width: "42px",
                                        height: "42px",
                                        borderRadius: "8px",
                                        background: "rgba(255, 255, 255, 0.08)",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        fontSize: "18px",
                                        flexShrink: 0,
                                    }}
                                >
                                    ♪
                                </div>
                            )}

                            <div style={{ overflow: "hidden", flex: 1 }}>
                                <div
                                    style={{
                                        fontWeight: 700,
                                        fontSize: "14px",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        color: "#ffffff",
                                        letterSpacing: "-0.01em",
                                    }}
                                >
                                    {customQuery.trim() ? customQuery : track ? track.title : "Live Lyrics"}
                                </div>
                                <div
                                    style={{
                                        fontSize: "11.5px",
                                        color: "rgba(255, 255, 255, 0.7)",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        marginTop: "1px",
                                    }}
                                >
                                    {customQuery.trim()
                                        ? "Manual search"
                                        : track
                                          ? `${track.artist.replace(/;/g, ", ")}${isPaused ? " • Paused" : ""}`
                                          : "Play a track on Spotify"}
                                </div>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                <button
                                    onClick={() => setShowSearch(s => !s)}
                                    title="Search or Switch Source"
                                    style={{
                                        background: showSearch ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.08)",
                                        border: "none",
                                        borderRadius: "6px",
                                        color: "#ffffff",
                                        cursor: "pointer",
                                        width: "25px",
                                        height: "25px",
                                        fontSize: "12px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                    }}
                                >
                                    ⌕
                                </button>
                                <button
                                    onClick={() => setReloadKey(k => k + 1)}
                                    title="Refresh Lyrics"
                                    style={{
                                        background: "rgba(255,255,255,0.08)",
                                        border: "none",
                                        borderRadius: "6px",
                                        color: "#ffffff",
                                        cursor: "pointer",
                                        width: "25px",
                                        height: "25px",
                                        fontSize: "13px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                    }}
                                >
                                    ↻
                                </button>
                                <button
                                    onClick={() => setIsOpen(false)}
                                    title="Close"
                                    style={{
                                        background: "rgba(255,255,255,0.08)",
                                        border: "none",
                                        borderRadius: "6px",
                                        color: "rgba(255,255,255,0.8)",
                                        cursor: "pointer",
                                        width: "25px",
                                        height: "25px",
                                        fontSize: "12px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                    }}
                                >
                                    ✕
                                </button>
                            </div>
                        </div>

                        {track && !customQuery.trim() && (
                            <div style={{ padding: "0 14px", background: "rgba(0, 0, 0, 0.25)" }}>
                                <div
                                    style={{
                                        height: "3px",
                                        width: "100%",
                                        backgroundColor: "rgba(255, 255, 255, 0.16)",
                                        borderRadius: "999px",
                                        overflow: "hidden",
                                    }}
                                >
                                    <div
                                        style={{
                                            height: "100%",
                                            width: `${progressPct}%`,
                                            backgroundColor: palette.accent,
                                        }}
                                    />
                                </div>
                                <div
                                    style={{
                                        display: "flex",
                                        justifyContent: "space-between",
                                        fontSize: "9.5px",
                                        color: "rgba(255, 255, 255, 0.5)",
                                        padding: "3px 0 6px 0",
                                        fontVariantNumeric: "tabular-nums",
                                    }}
                                >
                                    <span>{formatTime(elapsedMs)}</span>
                                    <span style={{ color: syncMode === "spotify-store" ? palette.accent : "rgba(255,255,255,0.45)" }}>
                                        {syncMode === "spotify-store" ? "● Spotify Live Socket" : "Discord Presence"}
                                    </span>
                                    <span>{formatTime(durationMs)}</span>
                                </div>
                            </div>
                        )}

                        {showSearch && (
                            <div
                                style={{
                                    padding: "8px 12px",
                                    backgroundColor: "rgba(0, 0, 0, 0.38)",
                                    borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "6px",
                                }}
                            >
                                <div style={{ display: "flex", gap: "6px" }}>
                                    <input
                                        type="text"
                                        value={customQuery}
                                        onChange={e => setCustomQuery(e.target.value)}
                                        onKeyDown={e => {
                                            if (e.key === "Enter") setReloadKey(k => k + 1);
                                        }}
                                        placeholder="Search song & artist..."
                                        style={{
                                            flex: 1,
                                            backgroundColor: "rgba(0, 0, 0, 0.5)",
                                            color: "#ffffff",
                                            border: "1px solid rgba(255, 255, 255, 0.14)",
                                            borderRadius: "6px",
                                            fontSize: "11.5px",
                                            padding: "5px 8px",
                                            outline: "none",
                                        }}
                                    />
                                    <button
                                        onClick={() => setReloadKey(k => k + 1)}
                                        style={{
                                            backgroundColor: palette.accent,
                                            color: "#000000",
                                            border: "none",
                                            borderRadius: "6px",
                                            fontSize: "11px",
                                            fontWeight: 700,
                                            padding: "0 10px",
                                            cursor: "pointer",
                                        }}
                                    >
                                        Go
                                    </button>
                                </div>
                                <select
                                    value={preferredSource}
                                    onChange={e => setPreferredSource(e.target.value)}
                                    style={{
                                        backgroundColor: "rgba(0, 0, 0, 0.5)",
                                        color: "#ffffff",
                                        border: "1px solid rgba(255, 255, 255, 0.14)",
                                        borderRadius: "6px",
                                        fontSize: "11px",
                                        padding: "4px 6px",
                                        cursor: "pointer",
                                        width: "100%",
                                    }}
                                >
                                    {SOURCES.map(s => (
                                        <option key={s.id} value={s.id}>
                                            Source: {s.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}

                        <div
                            ref={scrollBoxRef}
                            style={{
                                position: "relative",
                                maxHeight: "320px",
                                minHeight: "120px",
                                overflowY: "auto",
                                padding: "14px",
                                display: "flex",
                                flexDirection: "column",
                                gap: "10px",
                            }}
                        >
                            {!track && !customQuery.trim() && (
                                <div style={{ textAlign: "center", opacity: 0.6, fontSize: "12.5px" }}>
                                    Play a track on Spotify to start live word-by-word lyrics.
                                </div>
                            )}

                            {loading && (
                                <div style={{ textAlign: "center", color: palette.accent, fontSize: "12.5px" }}>
                                    Syncing lyrics...
                                </div>
                            )}

                            {!loading && syncedLines.length > 0 && (
                                <>
                                    {syncedLines.map((line, idx) => {
                                        const isCurrent = idx === activeIndex;
                                        const isNext = idx === activeIndex + 1;
                                        const isPast = idx < activeIndex;
                                        const isNote = Boolean(line.isInstrumental);

                                        return (
                                            <div
                                                key={`${line.time}-${idx}`}
                                                ref={isCurrent ? activeLineRef : null}
                                                onClick={() => !isNote && copyLine(line.text)}
                                                title={isNote ? "Instrumental break" : "Click to copy line"}
                                                style={{
                                                    fontSize: isNote
                                                        ? isCurrent ? "21px" : "16px"
                                                        : isCurrent ? "19px" : isNext ? "15.5px" : "14.5px",
                                                    fontWeight: isCurrent ? 800 : 600,
                                                    color: isNote
                                                        ? isCurrent
                                                            ? palette.accent
                                                            : isPast ? "rgba(255, 255, 255, 0.2)" : "rgba(255, 255, 255, 0.45)"
                                                        : isPast
                                                          ? "rgba(255, 255, 255, 0.28)"
                                                          : isNext ? "rgba(255, 255, 255, 0.65)" : "rgba(255, 255, 255, 0.42)",
                                                    transform: isCurrent ? "translateX(4px)" : "translateX(0)",
                                                    transition: "transform 0.2s ease, font-size 0.18s ease",
                                                    lineHeight: 1.4,
                                                    cursor: isNote ? "default" : "pointer",
                                                    borderLeft: isCurrent ? `3px solid ${palette.accent}` : "3px solid transparent",
                                                    paddingLeft: "10px",
                                                }}
                                            >
                                                {isNote ? (
                                                    <div style={{ display: "flex", gap: "8px" }}>
                                                        {["♪", "♫", "♪"].map((glyph, nIdx) => (
                                                            <span
                                                                key={nIdx}
                                                                style={{
                                                                    display: "inline-block",
                                                                    animation: isCurrent && !isPaused
                                                                        ? `vcDockNoteWave 1.4s ease-in-out ${nIdx * 0.2}s infinite`
                                                                        : "none",
                                                                }}
                                                            >
                                                                {glyph}
                                                            </span>
                                                        ))}
                                                    </div>
                                                ) : isCurrent && line.words.length > 0 ? (
                                                    <div>
                                                        {line.words.map((wt, wIdx) => {
                                                            const sung = elapsedMs >= wt.time;
                                                            const singingNow = sung && elapsedMs < wt.endTime;

                                                            return (
                                                                <span
                                                                    key={wIdx}
                                                                    style={{
                                                                        color: singingNow
                                                                            ? palette.accent
                                                                            : sung ? "#ffffff" : "rgba(255, 255, 255, 0.38)",
                                                                        textShadow: singingNow ? `0 0 12px ${palette.glow}` : "none",
                                                                        transition: "color 0.12s ease",
                                                                    }}
                                                                >
                                                                    {wt.word}{" "}
                                                                </span>
                                                            );
                                                        })}
                                                    </div>
                                                ) : (
                                                    line.text
                                                )}
                                            </div>
                                        );
                                    })}
                                </>
                            )}

                            {!loading && syncedLines.length === 0 && plainLyrics && (
                                <div style={{ whiteSpace: "pre-wrap", fontSize: "13px", lineHeight: 1.6, userSelect: "text" }}>
                                    {plainLyrics}
                                </div>
                            )}

                            {!loading && syncedLines.length === 0 && !plainLyrics && (track || customQuery.trim()) && (
                                <div style={{ textAlign: "center", opacity: 0.6, fontSize: "12.5px" }}>
                                    No lyrics found for this track.
                                </div>
                            )}
                        </div>

                        <div
                            style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: "8px",
                                padding: "7px 12px",
                                fontSize: "10px",
                                background: "rgba(0, 0, 0, 0.3)",
                                borderTop: "1px solid rgba(255, 255, 255, 0.08)",
                            }}
                        >
                            <div style={{ display: "flex", alignItems: "center", gap: "3px" }}>
                                {syncedLines.length > 0 && (
                                    <>
                                        {[
                                            { ms: -1000, label: "-1s", title: "Delay lyrics by 1s" },
                                            { ms: -250, label: "-0.25s", title: "Delay lyrics by 0.25s" },
                                            { ms: 250, label: "+0.25s", title: "Advance lyrics by 0.25s" },
                                            { ms: 1000, label: "+1s", title: "Advance lyrics by 1s" },
                                        ].map(b => (
                                            <button
                                                key={b.label}
                                                onClick={() => setLocalOffsetMs(o => o + b.ms)}
                                                title={b.title}
                                                style={{
                                                    background: "rgba(255,255,255,0.1)",
                                                    border: "none",
                                                    borderRadius: "4px",
                                                    color: "#fff",
                                                    fontSize: "9.5px",
                                                    padding: "2px 4px",
                                                    cursor: "pointer",
                                                }}
                                            >
                                                {b.label}
                                            </button>
                                        ))}
                                        {localOffsetMs !== 0 && (
                                            <button
                                                onClick={() => setLocalOffsetMs(0)}
                                                title="Reset track offset"
                                                style={{
                                                    background: "rgba(255,255,255,0.14)",
                                                    border: "none",
                                                    borderRadius: "4px",
                                                    color: palette.accent,
                                                    fontWeight: 600,
                                                    fontSize: "9.5px",
                                                    padding: "2px 5px",
                                                    cursor: "pointer",
                                                }}
                                            >
                                                {localOffsetMs > 0
                                                    ? `+${(localOffsetMs / 1000).toFixed(2)}s`
                                                    : `${(localOffsetMs / 1000).toFixed(2)}s`}
                                            </button>
                                        )}
                                    </>
                                )}
                            </div>

                            {copiedToast && <span style={{ color: palette.accent, fontWeight: 600 }}>✓ {copiedToast}</span>}

                            <div style={{ opacity: 0.55, textAlign: "right" }}>
                                {source && source !== "None"
                                    ? `${source}${isEstimatedSync ? " (Auto-Sync)" : ""}`
                                    : "Ready"}
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

let container: HTMLDivElement | null = null;
let root: any = null;

export default definePlugin({
    name: "SpotifyLiveLyrics",
    description: "Millisecond-accurate SpotifyLiveLyrics hooked directly into Vencord SpotifyStore & Presence.",
    authors: [{ name: "Pharphy", id: 1269662489658785895n }],
    settings,

    start() {
        document.getElementById("vc-floating-lyrics-dock")?.remove();
        container = document.createElement("div");
        container.id = "vc-floating-lyrics-dock";
        const target = document.getElementById("app-mount") || document.body;
        target.appendChild(container);

        const anyCommon = WebpackCommon as any;
        const createRootFn =
            anyCommon.createRoot ||
            anyCommon.ReactDOMClient?.createRoot ||
            anyCommon.ReactDOM?.createRoot ||
            ReactDOMClientLazy?.createRoot;

        if (typeof createRootFn === "function") {
            root = createRootFn(container);
            root.render(<FloatingLyricsDock />);
        } else if (typeof anyCommon.ReactDOM?.render === "function") {
            anyCommon.ReactDOM.render(<FloatingLyricsDock />, container);
        } else {
            throw new Error("Could not locate React createRoot or render in Discord");
        }
    },

    stop() {
        const anyCommon = WebpackCommon as any;
        if (root) {
            root.unmount();
            root = null;
        } else if (container && typeof anyCommon.ReactDOM?.unmountComponentAtNode === "function") {
            anyCommon.ReactDOM.unmountComponentAtNode(container);
        }
        container?.remove();
        container = null;
    },
});
