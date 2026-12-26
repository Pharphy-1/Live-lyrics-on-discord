import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import * as WebpackCommon from "@webpack/common";
import { React, useEffect, useRef, useState } from "@webpack/common";

const Native = VencordNative.pluginHelpers.SpotifyLiveLyrics as PluginNative<typeof import("./native")>;

const PresenceStore = findByPropsLazy("getActivities", "getState");
const UserStore = findByPropsLazy("getCurrentUser", "getUser");
const ReactDOMClientLazy = findByPropsLazy("createRoot", "hydrateRoot");

interface LyricLine {
    time: number;
    text: string;
}

interface TrackInfo {
    syncId: string;
    title: string;
    artist: string;
    album: string;
    coverUrl: string | null;
    start: number;
    end: number;
}

interface LyricsResult {
    synced: LyricLine[];
    plain: string | null;
    source: string;
}

const lyricsCache = new Map<string, LyricsResult>();

const SOURCES = [
    { id: "auto", label: "Auto (12 Sites)" },
    { id: "lrclib", label: "LRCLIB (Synced)" },
    { id: "lyrist", label: "Lyrist" },
    { id: "lyricsovh", label: "lyrics.ovh" },
    { id: "netease", label: "NetEase (Synced)" },
    { id: "qqmusic", label: "QQ Music (Synced)" },
    { id: "kugou", label: "Kugou (Synced)" },
    { id: "genius", label: "Genius.com" },
    { id: "musixmatch", label: "Musixmatch" },
    { id: "azlyrics", label: "AZLyrics" },
    { id: "chartlyrics", label: "ChartLyrics" },
    { id: "lyricsfreak", label: "LyricsFreak" },
    { id: "songlyrics", label: "SongLyrics" },
];

const settings = definePluginSettings({
    timeOffsetMs: {
        type: OptionType.NUMBER,
        description: "Lyrics sync offset in milliseconds (positive = earlier, negative = later)",
        default: 0,
    },
    buttonLeftPx: {
        type: OptionType.NUMBER,
        description: "Horizontal position (left in px) of the top-left toggle button",
        default: 150,
    },
});

function buildFrontendUrl(host: string, pathParts: string[], query?: Record<string, string>): string {
    const u = new URL(`https://${host}`);
    u.pathname = "/" + pathParts.map(p => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
    if (query) {
        for (const [k, v] of Object.entries(query)) {
            u.searchParams.set(k, v);
        }
    }
    return u.toString();
}

function cleanTrackTitle(title: string): string {
    return title
        .replace(/\s*\([^)]*(?:feat|ft|remaster|version|edit|mix|live|deluxe|bonus)[^)]*\)/gi, "")
        .replace(/\s*-\s*(?:remaster|single|live|acoustic|radio edit|deluxe).*$/i, "")
        .trim();
}

function formatTime(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function parseLRC(lrc: string): LyricLine[] {
    const lines: LyricLine[] = [];
    const tagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    for (const rawLine of lrc.split(/\r?\n/)) {
        const matches = [...rawLine.matchAll(tagRegex)];
        if (matches.length === 0) continue;

        const text = rawLine.replace(tagRegex, "").trim();
        if (!text) continue;

        for (const match of matches) {
            const minutes = parseInt(match[1], 10);
            const seconds = parseInt(match[2], 10);
            const msStr = (match[3] || "0").padEnd(3, "0").slice(0, 3);
            const ms = parseInt(msStr, 10);

            lines.push({
                time: minutes * 60 * 1000 + seconds * 1000 + ms,
                text,
            });
        }
    }

    return lines.sort((a, b) => a.time - b.time);
}

function firstHit(promises: Promise<LyricsResult | null>[]): Promise<LyricsResult | null> {
    return new Promise(resolve => {
        let pending = promises.length;
        if (pending === 0) return resolve(null);

        for (const p of promises) {
            p.then(res => {
                if (res && (res.synced.length > 0 || (res.plain && res.plain.length > 20))) {
                    resolve(res);
                } else if (--pending === 0) {
                    resolve(null);
                }
            }).catch(() => {
                if (--pending === 0) resolve(null);
            });
        }
    });
}

async function fetchDirectLrclib(title: string, artist: string, album: string, durationSec: number): Promise<LyricsResult | null> {
    if (artist && durationSec > 0) {
        try {
            const exactUrl = buildFrontendUrl("lrclib.net", ["api", "get"], {
                track_name: title,
                artist_name: artist,
                album_name: album,
                duration: String(durationSec),
            });
            const exactRes = await fetch(exactUrl);
            if (exactRes.ok) {
                const data = await exactRes.json();
                if (data?.syncedLyrics) {
                    const parsed = parseLRC(data.syncedLyrics);
                    if (parsed.length > 0) return { synced: parsed, plain: data.plainLyrics || null, source: "LRCLIB (Synced)" };
                }
                if (data?.plainLyrics) return { synced: [], plain: data.plainLyrics, source: "LRCLIB" };
            }
        } catch {}
    }

    try {
        const searchUrl = buildFrontendUrl("lrclib.net", ["api", "search"], {
            q: `${title} ${artist}`.trim(),
        });
        const searchRes = await fetch(searchUrl);
        if (searchRes.ok) {
            const list = await searchRes.json();
            if (Array.isArray(list) && list.length > 0) {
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
                    const parsed = parseLRC(best.syncedLyrics);
                    if (parsed.length > 0) return { synced: parsed, plain: best.plainLyrics || null, source: "LRCLIB (Synced)" };
                }
                if (best?.plainLyrics) return { synced: [], plain: best.plainLyrics, source: "LRCLIB" };
            }
        }
    } catch {}

    return null;
}

async function fetchDirectLyrist(title: string, artist: string): Promise<LyricsResult | null> {
    try {
        const parts = artist ? ["api", title, artist] : ["api", title];
        const res = await fetch(buildFrontendUrl("lyrist.vercel.app", parts));
        if (res.ok) {
            const data = await res.json();
            if (data?.lyrics) return { synced: [], plain: data.lyrics.trim(), source: "Lyrist" };
        }
    } catch {}
    return null;
}

async function fetchDirectLyricsOvh(title: string, artist: string): Promise<LyricsResult | null> {
    if (!artist) return null;
    try {
        const res = await fetch(buildFrontendUrl("api.lyrics.ovh", ["v1", artist, title]));
        if (res.ok) {
            const data = await res.json();
            if (data?.lyrics) return { synced: [], plain: data.lyrics.trim(), source: "lyrics.ovh" };
        }
    } catch {}
    return null;
}

async function resolveAllLyrics(
    title: string,
    artist: string,
    album: string,
    durationSec: number,
    preferredSource: string,
    bypassCache = false
): Promise<LyricsResult> {
    const cacheKey = `${preferredSource}:${title.toLowerCase()}:${artist.toLowerCase()}`;
    if (!bypassCache && lyricsCache.has(cacheKey)) {
        return lyricsCache.get(cacheKey)!;
    }

    let result: LyricsResult | null = null;

    if (preferredSource === "lrclib") {
        result = await fetchDirectLrclib(title, artist, album, durationSec);
    } else if (preferredSource === "lyrist") {
        result = await fetchDirectLyrist(title, artist);
    } else if (preferredSource === "lyricsovh") {
        result = await fetchDirectLyricsOvh(title, artist);
    } else if (preferredSource === "auto") {
        result = await fetchDirectLrclib(title, artist, album, durationSec);

        if (!result) {
            const fallbackRacers: Promise<LyricsResult | null>[] = [
                fetchDirectLyrist(title, artist),
                fetchDirectLyricsOvh(title, artist),
            ];

            if (Native?.searchNativeLyrics) {
                fallbackRacers.push(
                    Native.searchNativeLyrics(title, artist, "auto")
                        .then(nativeRes =>
                            nativeRes?.syncedLrc || nativeRes?.plain
                                ? {
                                      synced: nativeRes.syncedLrc ? parseLRC(nativeRes.syncedLrc) : [],
                                      plain: nativeRes.plain,
                                      source: nativeRes.source,
                                  }
                                : null
                        )
                        .catch(() => null)
                );
            }

            result = await firstHit(fallbackRacers);
        }
    } else if (Native?.searchNativeLyrics) {
        try {
            const nativeRes = await Native.searchNativeLyrics(title, artist, preferredSource);
            if (nativeRes?.syncedLrc || nativeRes?.plain) {
                result = {
                    synced: nativeRes.syncedLrc ? parseLRC(nativeRes.syncedLrc) : [],
                    plain: nativeRes.plain,
                    source: nativeRes.source,
                };
            }
        } catch {}
    }

    const finalResult = result || { synced: [], plain: null, source: "None (Checked 12 sites)" };
    if (finalResult.synced.length > 0 || finalResult.plain) {
        lyricsCache.set(cacheKey, finalResult);
    }
    return finalResult;
}

function getCurrentSpotifyTrack(): TrackInfo | null {
    const userId = UserStore?.getCurrentUser?.()?.id;
    if (!userId || !PresenceStore?.getActivities) return null;

    const activities = PresenceStore.getActivities(userId) || [];
    const spotify = activities.find((a: any) => a.name === "Spotify" && a.type === 2);
    if (!spotify || !spotify.timestamps) return null;

    let coverUrl: string | null = null;
    const rawImg: string | undefined = spotify.assets?.large_image;
    if (rawImg?.startsWith("spotify:")) {
        coverUrl = `https://scdn.co{rawImg.replace("spotify:", "")}`;
    } else if (rawImg?.startsWith("http")) {
        coverUrl = rawImg;
    }

    return {
        syncId: spotify.sync_id || `${spotify.details}-${spotify.state}`,
        title: spotify.details || "Unknown Track",
        artist: spotify.state || "Unknown Artist",
        album: spotify.assets?.large_text || "",
        coverUrl,
        start: spotify.timestamps.start,
        end: spotify.timestamps.end,
    };
}

function FloatingLyricsDock() {
    const { timeOffsetMs, buttonLeftPx } = settings.use(["timeOffsetMs", "buttonLeftPx"]);
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const [showSearch, setShowSearch] = useState<boolean>(false);
    const [track, setTrack] = useState<TrackInfo | null>(null);
    const [elapsedMs, setElapsedMs] = useState<number>(0);
    const [syncedLines, setSyncedLines] = useState<LyricLine[]>([]);
    const [plainLyrics, setPlainLyrics] = useState<string | null>(null);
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

    useEffect(() => {
        const interval = setInterval(() => {
            const current = getCurrentSpotifyTrack();
            setTrack(prev => {
                if (!current) return null;
                if (!prev || prev.syncId !== current.syncId || prev.start !== current.start) {
                    setCustomQuery("");
                    return current;
                }
                return prev;
            });

            if (current) {
                const nowElapsed = Math.max(0, Date.now() - current.start + timeOffsetMs);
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
                    setActiveIndex(idx);
                }
            }
        }, 200);

        return () => clearInterval(interval);
    }, [syncedLines, timeOffsetMs, customQuery]);

    useEffect(() => {
        const box = scrollBoxRef.current;
        const lineEl = activeLineRef.current;
        if (!box || !lineEl || activeIndex < 0) return;

        const targetTop = lineEl.offsetTop - box.clientHeight / 2 + lineEl.clientHeight / 2;
        box.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    }, [activeIndex]);

    useEffect(() => {
        if (!track && !customQuery.trim()) {
            setSyncedLines([]);
            setPlainLyrics(null);
            setActiveIndex(-1);
            return;
        }

        let cancelled = false;
        setLoading(true);
        setSyncedLines([]);
        setPlainLyrics(null);
        setActiveIndex(-1);

        const searchTitle = customQuery.trim() ? customQuery.trim() : cleanTrackTitle(track!.title);
        const searchArtist = customQuery.trim() ? "" : track!.artist.split(";")[0].trim();
        const searchAlbum = track?.album || "";
        const durationSec = track ? Math.round((track.end - track.start) / 1000) : 0;

        resolveAllLyrics(searchTitle, searchArtist, searchAlbum, durationSec, preferredSource, reloadKey > 0)
            .then(result => {
                if (cancelled) return;
                setSyncedLines(result.synced);
                setPlainLyrics(result.plain);
                setSource(result.source);
                setLoading(false);
            })
            .catch(() => {
                if (cancelled) return;
                setSource("Error");
                setLoading(false);
            });

        return () => {
            cancelled = true;
        };
    }, [track?.syncId, preferredSource, reloadKey]);

    useEffect(() => {
        if (!dragging) return;
        const onMove = (e: MouseEvent) => {
            setPos({
                x: Math.max(0, Math.min(window.innerWidth - 380, e.clientX - dragOffset.x)),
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
        setCopiedToast("Copied line!");
        setTimeout(() => setCopiedToast(null), 1400);
    };

    const durationMs = track ? Math.max(1, track.end - track.start) : 1;
    const progressPct = track ? Math.min(100, Math.max(0, (elapsedMs / durationMs) * 100)) : 0;

    return (
        <>
            <button
                onClick={() => setIsOpen(o => !o)}
                title={track ? `${track.title} — ${track.artist.replace(/;/g, ", ")}` : "Live Lyrics"}
                style={{
                    position: "fixed",
                    top: "8px",
                    left: `${buttonLeftPx}px`,
                    zIndex: 999999,
                    height: "26px",
                    padding: "0 10px",
                    borderRadius: "999px",
                    border: "1px solid rgba(255, 255, 255, 0.12)",
                    background: isOpen
                        ? "linear-gradient(135deg, #1DB954 0%, #169c46 100%)"
                        : "rgba(30, 31, 34, 0.9)",
                    backdropFilter: "blur(8px)",
                    color: "#ffffff",
                    fontSize: "11.5px",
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
                        backgroundColor: track ? (isOpen ? "#ffffff" : "#1DB954") : "#72767d",
                        boxShadow: track ? "0 0 6px #1DB954" : "none",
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
                        width: "380px",
                        borderRadius: "14px",
                        border: "1px solid rgba(255, 255, 255, 0.12)",
                        boxShadow: "0 16px 40px rgba(0, 0, 0, 0.65)",
                        zIndex: 999998,
                        color: "#ffffff",
                        fontFamily: "var(--font-primary)",
                        overflow: "hidden",
                        userSelect: "none",
                        backgroundColor: "#141518",
                    }}
                >
                    {track?.coverUrl && (
                        <div
                            style={{
                                position: "absolute",
                                inset: "-20px",
                                backgroundImage: `url(${track.coverUrl})`,
                                backgroundSize: "cover",
                                backgroundPosition: "center",
                                filter: "blur(28px) brightness(0.32) saturate(1.4)",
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
                                        width: "40px",
                                        height: "40px",
                                        borderRadius: "8px",
                                        objectFit: "cover",
                                        boxShadow: "0 4px 12px rgba(0, 0, 0, 0.45)",
                                        flexShrink: 0,
                                    }}
                                />
                            ) : (
                                <div
                                    style={{
                                        width: "40px",
                                        height: "40px",
                                        borderRadius: "8px",
                                        background: "rgba(255, 255, 255, 0.08)",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        fontSize: "16px",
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
                                        fontSize: "13.5px",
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
                                        color: "rgba(255, 255, 255, 0.68)",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        marginTop: "1px",
                                    }}
                                >
                                    {customQuery.trim()
                                        ? "Manual search"
                                        : track
                                          ? track.artist.replace(/;/g, ", ")
                                          : "Waiting for Spotify..."}
                                </div>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                <button
                                    onClick={() => setShowSearch(s => !s)}
                                    title="Toggle Manual Search"
                                    style={{
                                        background: showSearch ? "rgba(255,255,255,0.18)" : "rgba(255,255,255,0.08)",
                                        border: "none",
                                        borderRadius: "6px",
                                        color: "#ffffff",
                                        cursor: "pointer",
                                        width: "24px",
                                        height: "24px",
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
                                        width: "24px",
                                        height: "24px",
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
                                        width: "24px",
                                        height: "24px",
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
                                        backgroundColor: "rgba(255, 255, 255, 0.14)",
                                        borderRadius: "999px",
                                        overflow: "hidden",
                                    }}
                                >
                                    <div
                                        style={{
                                            height: "100%",
                                            width: `${progressPct}%`,
                                            backgroundColor: "#1DB954",
                                            transition: "width 0.2s linear",
                                        }}
                                    />
                                </div>
                                <div
                                    style={{
                                        display: "flex",
                                        justifyContent: "space-between",
                                        fontSize: "9.5px",
                                        color: "rgba(255, 255, 255, 0.45)",
                                        padding: "3px 0 6px 0",
                                        fontVariantNumeric: "tabular-nums",
                                    }}
                                >
                                    <span>{formatTime(elapsedMs)}</span>
                                    <span>{formatTime(durationMs)}</span>
                                </div>
                            </div>
                        )}

                        {showSearch && (
                            <div
                                style={{
                                    padding: "8px 12px",
                                    backgroundColor: "rgba(0, 0, 0, 0.35)",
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
                                        placeholder="Type song & artist..."
                                        style={{
                                            flex: 1,
                                            backgroundColor: "rgba(0, 0, 0, 0.45)",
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
                                        backgroundColor: "rgba(0, 0, 0, 0.45)",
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
                                padding: "18px 18px",
                                height: "260px",
                                overflowY: "auto",
                                display: "flex",
                                flexDirection: "column",
                                gap: "12px",
                                textAlign: "center",
                                scrollbarWidth: "none",
                            }}
                        >
                            {!track && !customQuery.trim() && (
                                <div style={{ color: "rgba(255,255,255,0.55)", fontSize: "13px", margin: "auto 0" }}>
                                    Play a track on Spotify or click <b>⌕</b> to search 12 lyrics sites.
                                </div>
                            )}

                            {loading && (
                                <div style={{ color: "rgba(255,255,255,0.65)", fontSize: "13px", margin: "auto 0" }}>
                                    Fetching lyrics...
                                </div>
                            )}

                            {!loading && syncedLines.length > 0 && (
                                <>
                                    <div style={{ height: "60px", flexShrink: 0 }} />
                                    {syncedLines.map((line, idx) => {
                                        const isCurrent = idx === activeIndex;
                                        const isPast = idx < activeIndex;
                                        return (
                                            <div
                                                key={`${line.time}-${idx}`}
                                                ref={isCurrent ? activeLineRef : null}
                                                onClick={() => copyLine(line.text)}
                                                title="Click to copy line"
                                                style={{
                                                    fontSize: isCurrent ? "16px" : "13.5px",
                                                    fontWeight: isCurrent ? 800 : 500,
                                                    color: isCurrent
                                                        ? "#ffffff"
                                                        : isPast
                                                          ? "rgba(255, 255, 255, 0.38)"
                                                          : "rgba(255, 255, 255, 0.62)",
                                                    transform: isCurrent ? "scale(1.03)" : "scale(1)",
                                                    textShadow: isCurrent ? "0 2px 14px rgba(255, 255, 255, 0.35)" : "none",
                                                    transition: "all 0.22s ease",
                                                    lineHeight: 1.45,
                                                    cursor: "pointer",
                                                    padding: "2px 4px",
                                                }}
                                            >
                                                {line.text}
                                            </div>
                                        );
                                    })}
                                    <div style={{ height: "60px", flexShrink: 0 }} />
                                </>
                            )}

                            {!loading && syncedLines.length === 0 && plainLyrics && (
                                <div
                                    style={{
                                        fontSize: "13px",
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
                                <div style={{ color: "rgba(255,255,255,0.55)", fontSize: "13px", margin: "auto 0" }}>
                                    No lyrics found for this track.
                                </div>
                            )}
                        </div>

                        <div
                            style={{
                                padding: "6px 14px",
                                background: "rgba(0, 0, 0, 0.3)",
                                borderTop: "1px solid rgba(255, 255, 255, 0.06)",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                fontSize: "10px",
                                color: "rgba(255, 255, 255, 0.45)",
                            }}
                        >
                            <span>{copiedToast ? `✓ ${copiedToast}` : "Click any line to copy"}</span>
                            <span>{source && source !== "None" ? source : "12 Sources Ready"}</span>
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
    description: "Glassmorphic floating live lyrics window with album art backdrop, progress bar, and 12 fast parallel lyrics sources.",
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
