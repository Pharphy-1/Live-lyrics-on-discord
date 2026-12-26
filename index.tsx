import { definePluginSettings } from "@api/Settings";
import { ErrorBoundary } from "@components/index";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import { React, useEffect, useState } from "@webpack/common";

const PresenceStore = findByPropsLazy("getActivities", "getState");
const UserStore = findByPropsLazy("getCurrentUser", "getUser");

interface LyricLine {
    time: number; // in milliseconds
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
    showWidget: {
        type: OptionType.BOOLEAN,
        description: "Show the floating live lyrics window when listening to Spotify",
        default: true,
    },
    timeOffsetMs: {
        type: OptionType.NUMBER,
        description: "Lyrics sync offset in milliseconds (positive = earlier, negative = later)",
        default: 0,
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

function LyricsOverlay() {
    const { showWidget, timeOffsetMs } = settings.use(["showWidget", "timeOffsetMs"]);
    const [track, setTrack] = useState<TrackInfo | null>(null);
    const [syncedLines, setSyncedLines] = useState<LyricLine[]>([]);
    const [plainLyrics, setPlainLyrics] = useState<string | null>(null);
    const [source, setSource] = useState<string>("");
    const [loading, setLoading] = useState<boolean>(false);
    const [activeIndex, setActiveIndex] = useState<number>(-1);
    const [minimized, setMinimized] = useState<boolean>(false);

    // Dragging state
    const [pos, setPos] = useState({ x: 24, y: 80 });
    const [dragging, setDragging] = useState(false);
    const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

    // Poll Spotify presence & update active lyric line
    useEffect(() => {
        if (!showWidget) return;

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
    }, [showWidget, syncedLines, timeOffsetMs]);

    // Fetch lyrics whenever the song changes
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

    // Window drag handlers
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

    if (!showWidget || !track) return null;

    return (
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
                zIndex: 9999,
                color: "var(--text-normal, #dcddde)",
                fontFamily: "var(--font-primary)",
                overflow: "hidden",
                userSelect: "none",
            }}
        >
            {/* Header (Draggable) */}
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
                    borderBottom: minimized ? "none" : "1px solid var(--background-modifier-accent)",
                }}
            >
                <div style={{ overflow: "hidden", paddingRight: "8px" }}>
                    <div style={{ fontWeight: 700, fontSize: "13px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "#1DB954" }}>
                        {track.title}
                    </div>
                    <div style={{ fontSize: "11px", color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {track.artist.replace(/;/g, ",")}
                    </div>
                </div>
                <button
                    onClick={() => setMinimized(m => !m)}
                    style={{
                        background: "transparent",
                        border: "none",
                        color: "var(--interactive-normal)",
                        cursor: "pointer",
                        fontSize: "14px",
                        fontWeight: "bold",
                        padding: "2px 6px",
                    }}
                    title={minimized ? "Expand" : "Minimize"}
                >
                    {minimized ? "+" : "—"}
                </button>
            </div>

            {/* Lyrics Body */}
            {!minimized && (
                <div
                    style={{
                        padding: "14px 12px",
                        maxHeight: "220px",
                        overflowY: "auto",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                        textAlign: "center",
                    }}
                >
                    {loading && <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>Searching lyrics...</div>}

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
                        <div style={{ fontSize: "12.5px", whiteSpace: "pre-wrap", textAlign: "left", lineHeight: 1.45, color: "var(--text-normal)" }}>
                            {plainLyrics}
                        </div>
                    )}

                    {!loading && syncedLines.length === 0 && !plainLyrics && (
                        <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>
                            No lyrics found on LRCLIB or lyrics.ovh.
                        </div>
                    )}

                    {!loading && source !== "None" && (
                        <div style={{ fontSize: "10px", color: "var(--text-muted)", marginTop: "6px", opacity: 0.7 }}>
                            Source: {source}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

export default definePlugin({
    name: "SpotifyLiveLyrics",
    description: "Displays live synced lyrics for your Spotify track using LRCLIB with automatic fallback sources.",
    authors: [{ name: "Pharphy", id: 1269662489658785895n }],
    settings,

    renderOverlay() {
        return (
            <ErrorBoundary noop>
                <LyricsOverlay />
            </ErrorBoundary>
        );
    },

    patches: [
        {
            find: "AppSkeleton",
            replacement: {
                match: /return.{0,60}AppSkeleton.{0,100}\)/,
                replace: "$self.renderOverlay(),$&",
            },
        },
    ],
});
