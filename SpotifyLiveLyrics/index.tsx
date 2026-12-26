import { definePluginSettings } from "@api/Settings";
import { SpotifyStore } from "@plugins/spotifyControls/SpotifyStore";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import * as WebpackCommon from "@webpack/common";
import { React, useEffect, useRef, useState } from "@webpack/common";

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

const lyricsCache = new Map<string, LyricsResult>();

const SOURCES = [
    { id: "auto", label: "Auto (Instant Synced Race)" },
    { id: "spotify", label: "Spotify (Official)" },
    { id: "lrclib", label: "LRCLIB (Synced)" },
    { id: "netease", label: "NetEase (Word/Line Sync)" },
    { id: "qqmusic", label: "QQ Music (Synced)" },
    { id: "kugou", label: "Kugou (Synced)" },
    { id: "genius", label: "Genius.com" },
    { id: "musixmatch", label: "Musixmatch" },
    { id: "azlyrics", label: "AZLyrics" },
    { id: "lyrist", label: "Lyrist" },
    { id: "lyricsovh", label: "lyrics.ovh" },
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
    autoEstimatePlainSync: {
        type: OptionType.BOOLEAN,
        description: "Animate word-by-word on unsynced lyrics only when no synced source exists",
        default: true,
    },
});

function buildUrl(origin: string, pathParts: string[], query?: Record<string, string>): string {
    const u = new URL(origin);
    u.pathname = "/" + pathParts.map(p => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
    if (query) {
        for (const [k, v] of Object.entries(query)) {
            u.searchParams.set(k, v);
        }
    }
    return u.toString();
}

async function fetchWithTimeout(url: string, timeoutMs = 2500): Promise<Response | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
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
            text: "♪",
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
                text: "♪",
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
                text: "♪",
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

    const startPad = 500;
    const usableDuration = Math.max(1000, durationMs - 2500);
    const step = usableDuration / rawLines.length;

    return rawLines.map((text, i) => {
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
}

async function fetchDirectLrclib(
    title: string,
    artist: string,
    album: string,
    durationSec: number,
    durationMs: number
): Promise<LyricsResult | null> {
    const tasks: Promise<LyricsResult | null>[] = [];

    if (artist && durationSec > 0) {
        const exactUrl = buildUrl("https://lrclib.net", ["api", "get"], {
            track_name: title,
            artist_name: artist,
            album_name: album,
            duration: String(durationSec),
        });
        tasks.push(
            fetchWithTimeout(exactUrl, 2200)
                .then(r => (r && r.ok ? r.json() : null))
                .then(data => {
                    if (data?.syncedLyrics) {
                        const parsed = parseLRC(data.syncedLyrics, durationMs);
                        if (parsed.length > 0) {
                            return {
                                synced: parsed,
                                plain: data.plainLyrics || null,
                                source: "LRCLIB (Synced)",
                                quality: parsed.some(l => l.hasNativeWordSync) ? 4 : 3,
                            };
                        }
                    }
                    if (data?.plainLyrics) return { synced: [], plain: data.plainLyrics, source: "LRCLIB", quality: 1 };
                    return null;
                })
                .catch(() => null)
        );
    }

    const searchUrl = buildUrl("https://lrclib.net", ["api", "search"], {
        q: `${title} ${artist}`.trim(),
    });
    tasks.push(
        fetchWithTimeout(searchUrl, 2500)
            .then(r => (r && r.ok ? r.json() : null))
            .then(list => {
                if (!Array.isArray(list) || list.length === 0) return null;
                const valid = list.filter((r: any) => !r.instrumental && (r.syncedLyrics || r.plainLyrics));
                const pool = valid.length > 0 ? valid : list;

                pool.sort((a: any, b: any) => {
                    const aSync = a.syncedLyrics ? 0 : 1;
                    const bSync = b.syncedLyrics ? 0 : 1;
                    if (aSync !== bSync) return aSync - bSync;
                    if (durationSec > 0 && a.duration && b.duration) {
                        return Math.abs(a.duration - durationSec) - Math.abs(b.duration - durationSec);
                    }
                    return 0;
                });

                const best = pool[0];
                if (best?.syncedLyrics) {
                    const parsed = parseLRC(best.syncedLyrics, durationMs);
                    if (parsed.length > 0) {
                        return {
                            synced: parsed,
                            plain: best.plainLyrics || null,
                            source: artist ? "LRCLIB (Synced)" : "LRCLIB (Title Match)",
                            quality: parsed.some(l => l.hasNativeWordSync) ? 4 : artist ? 3 : 2,
                        };
                    }
                }
                if (best?.plainLyrics) {
                    return {
                        synced: [],
                        plain: best.plainLyrics,
                        source: artist ? "LRCLIB" : "LRCLIB (Title Match)",
                        quality: 1,
                    };
                }
                return null;
            })
            .catch(() => null)
    );

    return new Promise(resolve => {
        let pending = tasks.length;
        let fallback: LyricsResult | null = null;
        for (const t of tasks) {
            t.then(res => {
                if (res && res.quality >= 2) {
                    resolve(res);
                } else {
                    if (res && !fallback) fallback = res;
                    if (--pending === 0) resolve(fallback);
                }
            }).catch(() => {
                if (--pending === 0) resolve(fallback);
            });
        }
    });
}

async function fetchDirectLyrist(title: string, artist: string): Promise<LyricsResult | null> {
    const parts = artist ? ["api", title, artist] : ["api", title];
    const res = await fetchWithTimeout(buildUrl("https://vercel.app", parts), 2000);
    if (!res || !res.ok) return null;
    try {
        const data = await res.json();
        if (data?.lyrics) {
            return {
                synced: [],
                plain: data.lyrics.trim(),
                source: artist ? "Lyrist" : "Lyrist (Title Match)",
                quality: 1,
            };
        }
    } catch {}
    return null;
}

async function fetchDirectLyricsOvh(title: string, artist: string): Promise<LyricsResult | null> {
    if (!artist) return null;
    const res = await fetchWithTimeout(buildUrl("https://lyrics.ovh", ["v1", artist, title]), 2000);
    if (!res || !res.ok) return null;
    try {
        const data = await res.json();
        if (data?.lyrics) return { synced: [], plain: data.lyrics.trim(), source: "lyrics.ovh", quality: 1 };
    } catch {}
    return null;
}

function streamAllLyrics(
    title: string,
    artist: string,
    album: string,
    durationMs: number,
    preferredSource: string,
    spotifyTrackId: string,
    spotifySpDc: string,
    bypassCache: boolean,
    onUpdate: (res: LyricsResult, isFinal: boolean) => void
): () => void {
    let cancelled = false;
    const durationSec = Math.round(durationMs / 1000);
    const cacheKey = `${preferredSource}:${spotifyTrackId}:${title.toLowerCase()}:${artist.toLowerCase()}`;

    if (!bypassCache && lyricsCache.has(cacheKey)) {
        onUpdate(lyricsCache.get(cacheKey)!, true);
        return () => {
            cancelled = true;
        };
    }

    const racers: Promise<LyricsResult | null>[] = [];

    if (preferredSource === "lrclib") {
        racers.push(fetchDirectLrclib(title, artist, album, durationSec, durationMs));
        if (artist) racers.push(fetchDirectLrclib(title, "", "", durationSec, durationMs));
    } else if (preferredSource === "lyrist") {
        racers.push(fetchDirectLyrist(title, artist));
        if (artist) racers.push(fetchDirectLyrist(title, ""));
    } else if (preferredSource === "lyricsovh") {
        racers.push(fetchDirectLyricsOvh(title, artist));
    } else if (preferredSource === "auto") {
        if (spotifyTrackId && spotifySpDc.trim() && Native?.searchNativeLyrics) {
            racers.push(
                Native.searchNativeLyrics(title, artist, "spotify", spotifyTrackId, spotifySpDc)
                    .then(r => {
                        if (!r?.syncedLrc && !r?.plain) return null;
                        const parsed = r.syncedLrc ? parseLRC(r.syncedLrc, durationMs) : [];
                        return { synced: parsed, plain: r.plain, source: r.source, quality: parsed.length > 0 ? 5 : 1 };
                    })
                    .catch(() => null)
            );
        }

        racers.push(fetchDirectLrclib(title, artist, album, durationSec, durationMs));
        if (artist) racers.push(fetchDirectLrclib(title, "", "", durationSec, durationMs));
        racers.push(fetchDirectLyrist(title, artist));
        racers.push(fetchDirectLyricsOvh(title, artist));

        if (Native?.searchNativeLyrics) {
            racers.push(
                Native.searchNativeLyrics(title, artist, "auto", spotifyTrackId, spotifySpDc)
                    .then(r => {
                        if (!r?.syncedLrc && !r?.plain) return null;
                        const parsed = r.syncedLrc ? parseLRC(r.syncedLrc, durationMs) : [];
                        const q = parsed.some(l => l.hasNativeWordSync) ? 4 : parsed.length > 0 ? 3 : 1;
                        return { synced: parsed, plain: r.plain, source: r.source, quality: q };
                    })
                    .catch(() => null)
            );
        }
    } else if (Native?.searchNativeLyrics) {
        racers.push(
            Native.searchNativeLyrics(title, artist, preferredSource, spotifyTrackId, spotifySpDc)
                .then(r => {
                    if (!r?.syncedLrc && !r?.plain) return null;
                    const parsed = r.syncedLrc ? parseLRC(r.syncedLrc, durationMs) : [];
                    const q = parsed.some(l => l.hasNativeWordSync) ? 4 : parsed.length > 0 ? 3 : 1;
                    return { synced: parsed, plain: r.plain, source: r.source, quality: q };
                })
                .catch(() => null)
        );
    }

    let bestSoFar: LyricsResult | null = null;
    let pending = racers.length;

    if (pending === 0) {
        onUpdate({ synced: [], plain: null, source: "None", quality: 0 }, true);
        return () => {
            cancelled = true;
        };
    }

    for (const p of racers) {
        p.then(res => {
            if (cancelled) return;
            pending--;

            if (res && (res.synced.length > 0 || (res.plain && res.plain.length > 15))) {
                if (!bestSoFar || res.quality > bestSoFar.quality) {
                    bestSoFar = res;
                    // Immediately emit real synced results (quality >= 2), but wait for all racers before falling back to unsynced/auto-sync (quality 1)
                    if (bestSoFar.quality >= 2 || pending === 0) {
                        lyricsCache.set(cacheKey, bestSoFar);
                        onUpdate(bestSoFar, pending === 0 || bestSoFar.quality >= 4);
                    }
                }
            }

            if (pending === 0) {
                if (bestSoFar) {
                    lyricsCache.set(cacheKey, bestSoFar);
                    onUpdate(bestSoFar, true);
                } else {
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
                }
            }
        }).catch(() => {
            if (cancelled) return;
            if (--pending === 0) {
                if (bestSoFar) {
                    lyricsCache.set(cacheKey, bestSoFar);
                    onUpdate(bestSoFar, true);
                } else {
                    onUpdate({ synced: [], plain: null, source: "None", quality: 0 }, true);
                }
            }
        });
    }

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
            coverUrl = `https://scdn.co{rawImg.replace("spotify:", "")}`;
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
    const { timeOffsetMs, buttonLeftPx, autoEstimatePlainSync, spotifySpDcCookie } = settings.use([
        "timeOffsetMs",
        "buttonLeftPx",
        "autoEstimatePlainSync",
        "spotifySpDcCookie",
    ]);
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const [showSearch, setShowSearch] = useState<boolean>(false);
    const [track, setTrack] = useState<TrackInfo | null>(null);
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

    const [pos, setPos] = useState({ x: 150, y: 46 });
    const [dragging, setDragging] = useState(false);
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
    const scrollBoxRef = useRef<HTMLDivElement | null>(null);
    const activeLineRef = useRef<HTMLDivElement | null>(null);
    const trackRef = useRef<TrackInfo | null>(null);

    const totalOffset = timeOffsetMs + localOffsetMs;

    useEffect(() => {
        let rafId: number;

        const tick = () => {
            const live = getLiveSpotifyPlayback();
            const prev = trackRef.current;

            if (!live && prev) {
                trackRef.current = null;
                setTrack(null);
            } else if (live) {
                const trackChanged = !prev || prev.syncId !== live.track.syncId || prev.title !== live.track.title;
                if (trackChanged) {
                    trackRef.current = live.track;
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

        const searchTitle = customQuery.trim() ? customQuery.trim() : cleanTrackTitle(track!.title);
        const searchArtist = customQuery.trim() ? "" : track!.artist.split(";")[0].trim();
        const searchAlbum = track?.album || "";
        const durationMs = track?.durationMs || 0;
        const trackId = customQuery.trim() ? "" : track?.syncId || "";

        return streamAllLyrics(
            searchTitle,
            searchArtist,
            searchAlbum,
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
    const pillText =
        track && !isOpen
            ? currentLine
                ? currentLine.isInstrumental
                    ? "♪"
                    : currentLine.text
                : !isPaused
                  ? "♪"
                  : "Lyrics"
            : "Lyrics";

    return (
        <>
            <style>{`
                @keyframes vcLyricsNotePulse {
                    0%, 100% { opacity: 0.72; transform: scale(0.96); }
                    50% { opacity: 1; transform: scale(1.08); }
                }
            `}</style>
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
                    maxWidth: "240px",
                    padding: "0 10px",
                    borderRadius: "999px",
                    border: "1px solid rgba(255, 255, 255, 0.14)",
                    background: isOpen
                        ? "linear-gradient(135deg, #1DB954 0%, #159643 100%)"
                        : "rgba(24, 25, 28, 0.92)",
                    backdropFilter: "blur(8px)",
                    color: "#ffffff",
                    fontSize: pillText === "♪" ? "14px" : "11.5px",
                    fontWeight: 600,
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
                        backgroundColor: track ? (isPaused ? "#f0b232" : isOpen ? "#ffffff" : "#1DB954") : "#72767d",
                        boxShadow: track && !isPaused ? "0 0 6px #1DB954" : "none",
                        flexShrink: 0,
                    }}
                />
                <span
                    style={{
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                    }}
                >
                    {pillText}
                </span>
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
                                            backgroundColor: "#1DB954",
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
                                    <span style={{ color: syncMode === "spotify-store" ? "#1DB954" : "rgba(255,255,255,0.45)" }}>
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
                                            backgroundColor: "#1DB954",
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
                                        <option key={s.id} value={s.id} style={{ backgroundColor: "#18191c", color: "#fff" }}>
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
                                padding: "16px 20px",
                                height: "280px",
                                overflowY: "auto",
                                display: "flex",
                                flexDirection: "column",
                                gap: "14px",
                                textAlign: "left",
                                scrollbarWidth: "none",
                            }}
                        >
                            {!track && !customQuery.trim() && (
                                <div style={{ color: "rgba(255,255,255,0.6)", fontSize: "13px", margin: "auto", textAlign: "center" }}>
                                    Play a track on Spotify to start live word-by-word lyrics.
                                </div>
                            )}

                            {loading && (
                                <div style={{ color: "rgba(255,255,255,0.7)", fontSize: "13px", margin: "auto", textAlign: "center" }}>
                                    Syncing lyrics...
                                </div>
                            )}

                            {!loading && syncedLines.length > 0 && (
                                <>
                                    <div style={{ height: "65px", flexShrink: 0 }} />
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
                                                        ? isCurrent
                                                            ? "22px"
                                                            : "16px"
                                                        : isCurrent
                                                          ? "19px"
                                                          : isNext
                                                            ? "15.5px"
                                                            : "14.5px",
                                                    fontWeight: isCurrent ? 800 : 600,
                                                    color: isNote
                                                        ? isCurrent
                                                            ? "#1DB954"
                                                            : isPast
                                                              ? "rgba(255, 255, 255, 0.2)"
                                                              : "rgba(255, 255, 255, 0.45)"
                                                        : isPast
                                                          ? "rgba(255, 255, 255, 0.28)"
                                                          : isNext
                                                            ? "rgba(255, 255, 255, 0.65)"
                                                            : "rgba(255, 255, 255, 0.42)",
                                                    transform: isCurrent ? "translateX(4px)" : "translateX(0)",
                                                    transition: "transform 0.2s ease, font-size 0.18s ease",
                                                    lineHeight: 1.4,
                                                    cursor: isNote ? "default" : "pointer",
                                                    borderLeft: isCurrent ? "3px solid #1DB954" : "3px solid transparent",
                                                    paddingLeft: "10px",
                                                }}
                                            >
                                                {isNote ? (
                                                    <span
                                                        style={{
                                                            display: "inline-block",
                                                            textShadow: isCurrent ? "0 0 14px rgba(29, 185, 84, 0.85)" : "none",
                                                            animation:
                                                                isCurrent && !isPaused
                                                                    ? "vcLyricsNotePulse 1.4s ease-in-out infinite"
                                                                    : "none",
                                                        }}
                                                    >
                                                        ♪
                                                    </span>
                                                ) : isCurrent && line.words.length > 0 ? (
                                                    <span>
                                                        {line.words.map((wt, wIdx) => {
                                                            const sung = elapsedMs >= wt.time;
                                                            const singingNow = elapsedMs >= wt.time && elapsedMs < wt.endTime;
                                                            return (
                                                                <span
                                                                    key={wIdx}
                                                                    style={{
                                                                        color: sung ? "#ffffff" : "rgba(255, 255, 255, 0.36)",
                                                                        textShadow: singingNow
                                                                            ? "0 0 14px rgba(29, 185, 84, 0.85)"
                                                                            : sung
                                                                              ? "0 1px 8px rgba(255, 255, 255, 0.25)"
                                                                              : "none",
                                                                        transition: "color 0.08s linear, text-shadow 0.08s linear",
                                                                    }}
                                                                >
                                                                    {wt.word}{" "}
                                                                </span>
                                                            );
                                                        })}
                                                    </span>
                                                ) : (
                                                    line.text
                                                )}
                                            </div>
                                        );
                                    })}
                                    <div style={{ height: "80px", flexShrink: 0 }} />
                                </>
                            )}

                            {!loading && syncedLines.length === 0 && plainLyrics && (
                                <div
                                    style={{
                                        fontSize: "13.5px",
                                        whiteSpace: "pre-wrap",
                                        textAlign: "left",
                                        lineHeight: 1.55,
                                        color: "rgba(255, 255, 255, 0.92)",
                                        userSelect: "text",
                                        padding: "4px 0",
                                    }}
                                >
                                    {plainLyrics}
                                </div>
                            )}

                            {!loading && syncedLines.length === 0 && !plainLyrics && (track || customQuery.trim()) && (
                                <div style={{ color: "rgba(255,255,255,0.6)", fontSize: "13px", margin: "auto", textAlign: "center" }}>
                                    No lyrics found for this track.
                                </div>
                            )}
                        </div>

                        <div
                            style={{
                                padding: "7px 14px",
                                background: "rgba(0, 0, 0, 0.35)",
                                borderTop: "1px solid rgba(255, 255, 255, 0.08)",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                fontSize: "10px",
                                color: "rgba(255, 255, 255, 0.55)",
                            }}
                        >
                            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                {syncedLines.length > 0 && (
                                    <>
                                        <button
                                            onClick={() => setLocalOffsetMs(o => o - 1000)}
                                            title="Delay lyrics by 1s"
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
                                            -1s
                                        </button>
                                        <button
                                            onClick={() => setLocalOffsetMs(o => o - 250)}
                                            title="Delay lyrics by 0.25s"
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
                                            -0.25s
                                        </button>
                                        <button
                                            onClick={() => setLocalOffsetMs(o => o + 250)}
                                            title="Advance lyrics by 0.25s"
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
                                            +0.25s
                                        </button>
                                        <button
                                            onClick={() => setLocalOffsetMs(o => o + 1000)}
                                            title="Advance lyrics by 1s"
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
                                            +1s
                                        </button>
                                        {localOffsetMs !== 0 && (
                                            <button
                                                onClick={() => setLocalOffsetMs(0)}
                                                title="Reset track offset"
                                                style={{
                                                    background: "rgba(29,185,84,0.2)",
                                                    border: "none",
                                                    borderRadius: "4px",
                                                    color: "#1DB954",
                                                    fontWeight: 600,
                                                    fontSize: "9.5px",
                                                    padding: "2px 5px",
                                                    cursor: "pointer",
                                                }}
                                            >
                                                {localOffsetMs > 0 ? `+${(localOffsetMs / 1000).toFixed(2)}s` : `${(localOffsetMs / 1000).toFixed(2)}s`}
                                            </button>
                                        )}
                                    </>
                                )}
                                {copiedToast && <span style={{ color: "#1DB954", fontWeight: 600 }}>✓ {copiedToast}</span>}
                            </div>

                            <span>
                                {source && source !== "None"
                                    ? `${source}${isEstimatedSync ? " (Auto-Sync)" : ""}`
                                    : "Ready"}
                            </span>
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
