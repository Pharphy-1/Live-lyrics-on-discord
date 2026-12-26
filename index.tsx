import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import * as WebpackCommon from "@webpack/common";
import { React, useEffect, useState } from "@webpack/common";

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

async function fetchLyrics(track: TrackInfo): Promise<{ synced: LyricLine[]; plain: string | null; source: string }> {
    const durationSec = Math.round((track.end - track.start) / 1000);
    const primaryArtist = track.artist.split(";")[0].trim();

    // 1. Primary Source: LRCLIB (Exact match -> Search fallback)
    try {
        const params = new URLSearchParams({
            track_name: track.title,
            artist_name: primaryArtist,
            album_name: track.album,
            duration: String(durationSec),
        });

        let res = await fetch(`https://lrclib.net{params.toString()}`);
        if (!res.ok) {
            const searchParams = new URLSearchParams({
                track_name: track.title,
                artist_name: primaryArtist,
            });
            const searchRes = await fetch(`https://lrclib.net{searchParams.toString()}`);
            if (searchRes.ok) {
                const results = await searchRes.json();
                if (Array.isArray(results) && results.length > 0) {
                    const best = results.find((r: any) => r.syncedLyrics) || results[0];
                    res = new Response(JSON.stringify(best), { status: 200 });
                }
            }
        }

        if (res.ok) {
            const data = await res.json();
            if (data.syncedLyrics) {
                return { synced: parseLRC(data.syncedLyrics), plain: data.plainLyrics || null, source: "LRCLIB (Synced)" };
            }
            if (data.plainLyrics) {
                return { synced: [], plain: data.plainLyrics, source: "LRCLIB (Unsynced)" };
            }
        }
    } catch {
        // Fall through to secondary source
    }

    // 2. Fallback Source: lyrics.ovh (Plain lyrics)
    try {
        const ovhRes = await fetch(
            `https://lyrics.ovh{encodeURIComponent(primaryArtist)}/${encodeURIComponent(track.title)}`
        );
        if (ovhRes.ok) {
            const data = await ovhRes.json();
            if (data.lyrics) {
                return { synced: [], plain: data.lyrics.trim(), source: "lyrics.ovh (Fallback)" };
            }
        }
    } catch {
        // Ignore network errors
    }

    return { synced: [], plain: null, source: "None" };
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
                    return current;
                }
                return prev;
            });

            if (current && syncedLines.length > 0) {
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
    }, [syncedLines, timeOffsetMs]);

    useEffect(() => {
        if (!track) {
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

        fetchLyrics(track).then(result => {
            if (cancelled) return;
            setSyncedLines(result.synced);
            setPlainLyrics(result.plain);
            setSource(result.source);
            setLoading(false);
        });

        return () => {
            cancelled = true;
        };
    }, [track?.syncId]);

    useEffect(() => {
        if (!dragging) return;
        const onMove = (e: MouseEvent) => {
            setPos({
                x: Math.max(0, Math.min(window.innerWidth - 320, e.clientX - dragOffset.x)),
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
                title={track ? `Lyrics: ${track.title} - ${track.artist.replace(/;/g, ",")}` : "Live Lyrics (Not playing Spotify)"}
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
                        width: "320px",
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
                        }}
                    >
                        <div style={{ overflow: "hidden", paddingRight: "8px" }}>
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
                                {track ? track.title : "Live Lyrics"}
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
                                {track ? track.artist.replace(/;/g, ",") : "Waiting for Spotify..."}
                            </div>
                        </div>
                        <button
                            onClick={() => setIsOpen(false)}
                            style={{
                                background: "transparent",
                                border: "none",
                                color: "var(--interactive-normal)",
                                cursor: "pointer",
                                fontSize: "16px",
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
                            padding: "14px 12px",
                            maxHeight: "230px",
                            overflowY: "auto",
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                            textAlign: "center",
                        }}
                    >
                        {!track && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px", padding: "12px 0" }}>
                                Play a song on Spotify (with Discord status enabled) to load live lyrics.
                            </div>
                        )}

                        {track && loading && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>Searching lyrics...</div>
                        )}

                        {track && !loading && syncedLines.length > 0 && (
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

                        {track && !loading && syncedLines.length === 0 && plainLyrics && (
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

                        {track && !loading && syncedLines.length === 0 && !plainLyrics && (
                            <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>
                                No lyrics found on LRCLIB or lyrics.ovh.
                            </div>
                        )}

                        {track && !loading && source !== "None" && (
                            <div style={{ fontSize: "10px", color: "var(--text-muted)", marginTop: "6px", opacity: 0.7 }}>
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
    description: "Adds a floating, draggable live lyrics window toggled from the top-left bar.",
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
