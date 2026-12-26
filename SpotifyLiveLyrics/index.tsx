import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import * as WebpackCommon from "@webpack/common";
import { React, useEffect, useState } from "@webpack/common";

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
    start: number;
    end: number;
}

interface LyricsResult {
    synced: LyricLine[];
    plain: string | null;
    source: string;
}

const SOURCES = [
    { id: "auto", label: "Auto (All 12)" },
    { id: "lrclib", label: "1. LRCLIB (Synced)" },
    { id: "lyrist", label: "2. Lyrist" },
    { id: "lyricsovh", label: "3. lyrics.ovh" },
    { id: "netease", label: "4. NetEase (Synced)" },
    { id: "qqmusic", label: "5. QQ Music (Synced)" },
    { id: "kugou", label: "6. Kugou (Synced)" },
    { id: "genius", label: "7. Genius.com" },
    { id: "musixmatch", label: "8. Musixmatch" },
    { id: "azlyrics", label: "9. AZLyrics" },
    { id: "chartlyrics", label: "10. ChartLyrics" },
    { id: "lyricsfreak", label: "11. LyricsFreak" },
    { id: "songlyrics", label: "12. SongLyrics" },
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

function parseLRC(lrc: string): LyricLine[] {
    const lines: LyricLine[] = [];
    const regex = /\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)/;

    for (const rawLine of lrc.split("\n")) {
        const match = rawLine.match(regex);
        if (!match) continue;

        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        const msStr = match[3].padEnd(3, "0");
        const ms = parseInt(msStr, 10);
        const text = match[4].trim();

        if (text) {
            lines.push({
                time: minutes * 60 * 1000 + seconds * 1000 + ms,
                text,
            });
        }
    }
    return lines.sort((a, b) => a.time - b.time);
}

// Direct CORS-safe Browser Sources (No Electron IPC needed)
async function fetchDirectLrclib(title: string, artist: string, album: string, durationSec: number): Promise<LyricsResult | null> {
    try {
        if (artist && durationSec > 0) {
            const exactUrl = buildFrontendUrl("lrclib.net", ["api", "get"], {
                track_name: title,
                artist_name: artist,
                album_name: album,
                duration: String(durationSec),
            });
            const exactRes = await fetch(exactUrl);
            if (exactRes.ok) {
                const data = await exactRes.json();
                if (data?.syncedLyrics) return { synced: parseLRC(data.syncedLyrics), plain: data.plainLyrics || null, source: "LRCLIB (Synced)" };
                if (data?.plainLyrics) return { synced: [], plain: data.plainLyrics, source: "LRCLIB" };
            }
        }

        const searchUrl = buildFrontendUrl("lrclib.net", ["api", "search"], {
            q: `${title} ${artist}`.trim(),
        });
        const searchRes = await fetch(searchUrl);
        if (searchRes.ok) {
            const list = await searchRes.json();
            if (Array.isArray(list) && list.length > 0) {
                const best = list.find((r: any) => r.syncedLyrics) || list[0];
                if (best?.syncedLyrics) return { synced: parseLRC(best.syncedLyrics), plain: best.plainLyrics || null, source: "LRCLIB (Synced)" };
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
    preferredSource: string
): Promise<LyricsResult> {
    if (preferredSource === "lrclib") {
        return (await fetchDirectLrclib(title, artist, album, durationSec)) || { synced: [], plain: null, source: "None (LRCLIB)" };
    }
    if (preferredSource === "lyrist") {
        return (await fetchDirectLyrist(title, artist)) || { synced: [], plain: null, source: "None (Lyrist)" };
    }
    if (preferredSource === "lyricsovh") {
        return (await fetchDirectLyricsOvh(title, artist)) || { synced: [], plain: null, source: "None (lyrics.ovh)" };
    }

    if (preferredSource === "auto") {
        // 1. Try direct browser APIs first (instant, zero IPC dependency)
        const lrclib = await fetchDirectLrclib(title, artist, album, durationSec);
        if (lrclib) return lrclib;

        // 2. Try native Electron scrapers (NetEase, QQ, Kugou, Genius, Musixmatch, AZLyrics, etc.)
        if (Native?.searchNativeLyrics) {
            try {
                const nativeRes = await Native.searchNativeLyrics(title, artist, "auto");
                if (nativeRes?.syncedLrc || nativeRes?.plain) {
                    return {
                        synced: nativeRes.syncedLrc ? parseLRC(nativeRes.syncedLrc) : [],
                        plain: nativeRes.plain,
                        source: nativeRes.source,
                    };
                }
            } catch {}
        }

        // 3. Remaining direct browser APIs
        const lyrist = await fetchDirectLyrist(title, artist);
        if (lyrist) return lyrist;

        const ovh = await fetchDirectLyricsOvh(title, artist);
        if (ovh) return ovh;

        return { synced: [], plain: null, source: "None (Checked 12 sources)" };
    }

    // Specific native source selected
    if (Native?.searchNativeLyrics) {
        try {
            const nativeRes = await Native.searchNativeLyrics(title, artist, preferredSource);
            return {
                synced: nativeRes.syncedLrc ? parseLRC(nativeRes.syncedLrc) : [],
                plain: nativeRes.plain,
                source: nativeRes.source,
            };
        } catch {}
    }

    return { synced: [], plain: null, source: `Restart Discord to use ${preferredSource}` };
}

function getCurrentSpotifyTrack(): TrackInfo | null {
    const userId = UserStore?.getCurrentUser?.()?.id;
    if (!userId || !PresenceStore?.getActivities) return null;

    const activities = PresenceStore.getActivities(userId) || [];
    const spotify = activities.find((a: any) => a.name === "Spotify" && a.type === 2);
    if (!spotify || !spotify.timestamps) return null;

    return {
        syncId: spotify.sync_id || `${spotify.details}-${spotify.state}`,
        title: spotify.details || "Unknown Track",
        artist: spotify.state || "Unknown Artist",
        album: spotify.assets?.large_text || "",
        start: spotify.timestamps.start,
        end: spotify.timestamps.end,
    };
}

function FloatingLyricsDock() {
    const { timeOffsetMs, buttonLeftPx } = settings.use(["timeOffsetMs", "buttonLeftPx"]);
    const [isOpen, setIsOpen] = useState<boolean>(false);
    const [track, setTrack] = useState<TrackInfo | null>(null);
    const [syncedLines, setSyncedLines] = useState<LyricLine[]>([]);
    const [plainLyrics, setPlainLyrics] = useState<string | null>(null);
    const [source, setSource] = useState<string>("");
    const [preferredSource, setPreferredSource] = useState<string>("auto");
    const [customQuery, setCustomQuery] = useState<string>("");
    const [reloadKey, setReloadKey] = useState<number>(0);
    const [loading, setLoading] = useState<boolean>(false);
    const [activeIndex, setActiveIndex] = useState<number>(-1);

    const [pos, setPos] = useState({ x: 150, y: 46 });
    const [dragging, setDragging] = useState(false);
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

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

            if (current && syncedLines.length > 0 && !customQuery) {
                const elapsed = Date.now() - current.start + timeOffsetMs;
                let idx = -1;
                for (let i = 0; i < syncedLines.length; i++) {
                    if (elapsed >= syncedLines[i].time) {
                        idx = i;
                    } else {
                        break;
                    }
                }
                setActiveIndex(idx);
            }
        }, 250);

        return () => clearInterval(interval);
    }, [syncedLines, timeOffsetMs, customQuery]);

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

        resolveAllLyrics(searchTitle, searchArtist, searchAlbum, durationSec, preferredSource)
            .then(result => {
                if (cancelled) return;
                setSyncedLines(result.synced);
                setPlainLyrics(result.plain);
                setSource(result.source);
                setLoading(false);
            })
            .catch(() => {
                if (cancelled) return;
                setSource("Error querying sources");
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
                x: Math.max(0, Math.min(window.innerWidth - 360, e.clientX - dragOffset.x)),
                y: Math.max(0, Math.min(window.innerHeight - 60, e.clientY - dragOffset.y)),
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

    return (
        <>
            <button
                onClick={() => setIsOpen(o => !o)}
                title={track ? `Lyrics: ${track.title} - ${track.artist.replace(/;/g, ",")}` : "Live Lyrics"}
                style={{
                    position: "fixed",
                    top: "8px",
                    left: `${buttonLeftPx}px`,
                    zIndex: 999999,
                    height: "26px",
                    padding: "0 10px",
                    borderRadius: "6px",
                    border: "none",
                    backgroundColor: isOpen ? "#1DB954" : "#5865F2",
                    color: "#ffffff",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 2px 6px rgba(0, 0, 0, 0.35)",
                    WebkitAppRegion: "no-drag",
                } as React.CSSProperties}
            >
                <span
                    style={{
                        width: "7px",
                        height: "7px",
                        borderRadius: "50%",
                        backgroundColor: track ? "#23a55a" : "#80848e",
                        border: "1px solid rgba(255,255,255,0.6)",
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
                        width: "360px",
                        backgroundColor: "var(--background-floating, #18191c)",
                        border: "1px solid var(--background-modifier-accent, #2f3136)",
                        borderRadius: "10px",
                        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.45)",
                        zIndex: 999998,
                        color: "var(--text-normal, #dcddde)",
                        fontFamily: "var(--font-primary)",
                        overflow: "hidden",
                        userSelect: "none",
                    }}
                >
                    <div
                        onMouseDown={e => {
                            const tag = (e.target as HTMLElement).tagName;
                            if (tag === "SELECT" || tag === "BUTTON" || tag === "INPUT") return;
                            setDragging(true);
                            setDragOffset({ x: e.clientX - pos.x, y: e.clientY - pos.y });
                        }}
                        style={{
                            padding: "10px 12px",
                            backgroundColor: "var(--background-secondary, #202225)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            cursor: "grab",
                            borderBottom: "1px solid var(--background-modifier-accent)",
                            gap: "6px",
                        }}
                    >
                        <div style={{ overflow: "hidden", flex: 1 }}>
                            <div
                                style={{
                                    fontWeight: 700,
                                    fontSize: "13px",
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    color: track ? "#1DB954" : "var(--text-normal)",
                                }}
                            >
                                {customQuery.trim() ? customQuery : track ? track.title : "Live Lyrics"}
                            </div>
                            <div
                                style={{
                                    fontSize: "11px",
                                    color: "var(--text-muted)",
                                    whiteSpace: "nowrap",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                }}
                            >
                                {customQuery.trim()
                                    ? "Manual search"
                                    : track
                                      ? track.artist.replace(/;/g, ",")
                                      : "Waiting for Spotify..."}
                            </div>
                        </div>

                        <select
                            value={preferredSource}
                            onChange={e => setPreferredSource(e.target.value)}
                            title="Select Lyrics Source (12 available)"
                            style={{
                                backgroundColor: "var(--background-tertiary, #2f3136)",
                                color: "var(--text-normal)",
                                border: "1px solid var(--background-modifier-accent)",
                                borderRadius: "4px",
                                fontSize: "11px",
                                padding: "2px 4px",
                                cursor: "pointer",
                                maxWidth: "115px",
                            }}
                        >
                            {SOURCES.map(s => (
                                <option key={s.id} value={s.id}>
                                    {s.label}
                                </option>
                            ))}
                        </select>

                        <button
                            onClick={() => setReloadKey(k => k + 1)}
                            style={{
                                background: "transparent",
                                border: "none",
                                color: "var(--interactive-normal)",
                                cursor: "pointer",
                                fontSize: "14px",
                                lineHeight: 1,
                                padding: "2px 4px",
                                flexShrink: 0,
                            }}
                            title="Retry Lyrics Search"
                        >
                            ↻
                        </button>

                        <button
                            onClick={() => setIsOpen(false)}
                            style={{
                                background: "transparent",
                                border: "none",
                                color: "var(--interactive-normal)",
                                cursor: "pointer",
                                fontSize: "15px",
                                lineHeight: 1,
                                padding: "2px 4px",
                                flexShrink: 0,
                            }}
                            title="Close"
                        >
                            ✕
                        </button>
                    </div>

                    <div
                        style={{
                            padding: "6px 10px",
                            backgroundColor: "var(--background-secondary-alt, #1c1e22)",
                            borderBottom: "1px solid var(--background-modifier-accent)",
                            display: "flex",
                            gap: "6px",
                        }}
                    >
                        <input
                            type="text"
                            value={customQuery}
                            onChange={e => setCustomQuery(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === "Enter") setReloadKey(k => k + 1);
                            }}
                            placeholder="Search any song & artist manually..."
                            style={{
                                flex: 1,
                                backgroundColor: "var(--input-background, #111214)",
                                color: "var(--text-normal)",
                                border: "1px solid var(--background-modifier-accent)",
                                borderRadius: "4px",
                                fontSize: "11.5px",
                                padding: "4px 8px",
                                outline: "none",
                            }}
                        />
                        <button
                            onClick={() => setReloadKey(k => k + 1)}
                            style={{
                                backgroundColor: "#5865F2",
                                color: "#fff",
                                border: "none",
                                borderRadius: "4px",
                                fontSize: "11px",
                                fontWeight: 600,
                                padding: "0 8px",
                                cursor: "pointer",
                            }}
                        >
                            Search
                        </button>
                    </div>

                    <div
                        style={{
                            padding: "14px 12px",
                            maxHeight: "260px",
                            overflowY: "auto",
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                            textAlign: "center",
                            userSelect: "text",
                        }}
                    >
                        {!track && !customQuery.trim() && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px", padding: "12px 0" }}>
                                Play a song on Spotify or type a song name above to search 12 lyrics sites.
                            </div>
                        )}

                        {loading && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>
                                Searching across 12 lyrics databases...
                            </div>
                        )}

                        {!loading && syncedLines.length > 0 && (
                            <>
                                {syncedLines.slice(Math.max(0, activeIndex - 1), Math.max(4, activeIndex + 3)).map((line, i) => {
                                    const realIdx = Math.max(0, activeIndex - 1) + i;
                                    const isCurrent = realIdx === activeIndex;
                                    return (
                                        <div
                                            key={`${line.time}-${realIdx}`}
                                            style={{
                                                fontSize: isCurrent ? "15px" : "12.5px",
                                                fontWeight: isCurrent ? 700 : 400,
                                                color: isCurrent ? "#ffffff" : "var(--text-muted)",
                                                transform: isCurrent ? "scale(1.03)" : "scale(1)",
                                                transition: "all 0.2s ease",
                                                lineHeight: 1.35,
                                            }}
                                        >
                                            {line.text}
                                        </div>
                                    );
                                })}
                            </>
                        )}

                        {!loading && syncedLines.length === 0 && plainLyrics && (
                            <div
                                style={{
                                    fontSize: "12.5px",
                                    whiteSpace: "pre-wrap",
                                    textAlign: "left",
                                    lineHeight: 1.45,
                                    color: "var(--text-normal)",
                                }}
                            >
                                {plainLyrics}
                            </div>
                        )}

                        {!loading && syncedLines.length === 0 && !plainLyrics && (track || customQuery.trim()) && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>
                                No lyrics found across any of the 12 sources.
                            </div>
                        )}

                        {!loading && (track || customQuery.trim()) && (
                            <div style={{ fontSize: "10px", color: "var(--text-muted)", marginTop: "6px", opacity: 0.75 }}>
                                Source: {source}
                            </div>
                        )}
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
    description: "Floating live lyrics window that searches 12+ sites (LRCLIB, Genius, Musixmatch, AZLyrics, NetEase, QQ, Kugou, etc.).",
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
