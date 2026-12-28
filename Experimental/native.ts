import { IpcMainInvokeEvent } from "electron";
import { CspPolicies, ImageSrc } from "@main/csp";

CspPolicies["limbuscompany.wiki.gg"] = ImageSrc;
CspPolicies["limbus-archive.com"] = ImageSrc;

interface NativeLyricsResponse {
    syncedLrc: string | null;
    plain: string | null;
    source: string;
}

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function makeUrl(origin: string, path: string, params?: Record<string, string>): string {
    const u = new URL(origin);
    u.pathname = path;
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            u.searchParams.set(k, v);
        }
    }
    return u.toString();
}

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 4500): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            ...init,
            signal: controller.signal,
            headers: {
                "User-Agent": USER_AGENT,
                ...(init?.headers || {}),
            },
        });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchText(url: string, init?: RequestInit, timeoutMs = 4500): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            ...init,
            signal: controller.signal,
            headers: {
                "User-Agent": USER_AGENT,
                ...(init?.headers || {}),
            },
        });
        if (!res.ok) return null;
        return await res.text();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchSpotifyOfficial(trackId: string, spDc: string): Promise<NativeLyricsResponse | null> {
    if (!trackId || !spDc.trim()) return null;

    const tokenUrl = makeUrl("https://spotify.com", "/get_access_token", {
        reason: "transport",
        productType: "web_player",
    });

    const tokenData = await fetchJson(
        tokenUrl,
        {
            headers: {
                Cookie: `sp_dc=${spDc.trim()}`,
                "App-Platform": "WebPlayer",
            },
        },
        4500
    );

    const accessToken = tokenData?.accessToken;
    if (!accessToken) return null;

    const lyricsUrl = makeUrl(
        "https://spotify.com",
        `/color-lyrics/v2/track/${encodeURIComponent(trackId)}`,
        {
            format: "json",
            vocalRemoval: "false",
            market: "from_token",
        }
    );

    const lyricsData = await fetchJson(
        lyricsUrl,
        {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "App-Platform": "WebPlayer",
            },
        },
        4500
    );

    const lines = lyricsData?.lyrics?.lines;
    if (!Array.isArray(lines) || lines.length === 0) return null;

    const lrcLines: string[] = [];
    const plainLines: string[] = [];

    for (const line of lines) {
        const ms = Number(line.startTimeMs);
        const words = (line.words || "").trim();
        if (!words) continue;

        plainLines.push(words);
        if (!Number.isNaN(ms) && ms >= 0) {
            const mins = Math.floor(ms / 60000);
            const secs = Math.floor((ms % 60000) / 1000);
            const millis = Math.floor(ms % 1000);
            lrcLines.push(`[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}]${words}`);
        }
    }

    if (lrcLines.length === 0 && plainLines.length === 0) return null;
    return {
        syncedLrc: lrcLines.length > 0 ? lrcLines.join("\n") : null,
        plain: plainLines.join("\n"),
        source: "Spotify (Official)",
    };
}

async function fetchLrclib(title: string, artist: string): Promise<NativeLyricsResponse | null> {
    const q = `${title} ${artist}`.trim();
    const url = makeUrl("https://lrclib.net", "/api/search", { q });
    const list = await fetchJson(url, undefined, 4500);
    if (!Array.isArray(list) || list.length === 0) return null;

    const syncedMatch = list.find(
        (item: any) => !item.instrumental && typeof item.syncedLyrics === "string" && item.syncedLyrics.trim().length > 0
    );
    if (syncedMatch) {
        return {
            syncedLrc: syncedMatch.syncedLyrics,
            plain: syncedMatch.plainLyrics || null,
            source: artist ? "LRCLIB (Synced)" : "LRCLIB (Title Match)",
        };
    }

    const plainMatch = list.find(
        (item: any) => !item.instrumental && typeof item.plainLyrics === "string" && item.plainLyrics.trim().length > 0
    );
    if (plainMatch) {
        return {
            syncedLrc: null,
            plain: plainMatch.plainLyrics,
            source: artist ? "LRCLIB" : "LRCLIB (Title Match)",
        };
    }

    return null;
}

async function fetchNetease(title: string, artist: string): Promise<NativeLyricsResponse | null> {
    const query = `${title} ${artist}`.trim();
    const searchUrl = makeUrl("https://163.com", "/api/search/get", {
        s: query,
        type: "1",
        offset: "0",
        total: "true",
        limit: "5",
    });

    const search = await fetchJson(
        searchUrl,
        {
            headers: {
                Referer: "https://163.com",
            },
        },
        4500
    );

    const songs = search?.result?.songs;
    if (!Array.isArray(songs) || songs.length === 0) return null;

    for (const song of songs.slice(0, 3)) {
        const lyricUrl = makeUrl("https://163.com", "/api/song/lyric", {
            id: String(song.id),
            lv: "1",
            kv: "1",
            tv: "-1",
        });

        const lrcData = await fetchJson(
            lyricUrl,
            {
                headers: {
                    Referer: "https://163.com",
                },
            },
            4000
        );

        const rawLrc: string | undefined = lrcData?.lrc?.lyric;
        if (rawLrc && /\[\d{1,3}:\d{2}/.test(rawLrc)) {
            const plain = rawLrc.replace(/\[[^\]]+\]/g, "").trim();
            return {
                syncedLrc: rawLrc,
                plain: plain || null,
                source: artist ? "NetEase (Synced)" : "NetEase (Title Match)",
            };
        }
    }

    return null;
}

async function fetchKugou(title: string, artist: string): Promise<NativeLyricsResponse | null> {
    const keyword = `${title} ${artist}`.trim();
    const searchUrl = makeUrl("http://kugou.com", "/search", {
        ver: "1",
        man: "yes",
        client: "pc",
        keyword,
        duration: "",
        hash: "",
    });

    const search = await fetchJson(searchUrl, undefined, 4000);
    const candidates = search?.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return null;

    const top = candidates[0];
    const dlUrl = makeUrl("http://kugou.com", "/download", {
        ver: "1",
        client: "pc",
        id: String(top.id),
        accesskey: String(top.accesskey),
        fmt: "lrc",
        charset: "utf8",
    });

    const dl = await fetchJson(dlUrl, undefined, 4000);
    if (!dl?.content) return null;

    try {
        const decoded = Buffer.from(dl.content, "base64").toString("utf8");
        if (/\[\d{1,3}:\d{2}/.test(decoded)) {
            return {
                syncedLrc: decoded,
                plain: decoded.replace(/\[[^\]]+\]/g, "").trim() || null,
                source: artist ? "Kugou (Synced)" : "Kugou (Title Match)",
            };
        }
    } catch {}

    return null;
}

async function fetchGenius(title: string, artist: string): Promise<NativeLyricsResponse | null> {
    const q = `${title} ${artist}`.trim();
    const searchUrl = makeUrl("https://genius.com", "/api/search/multi", { q });
    const search = await fetchJson(searchUrl, undefined, 4500);
    const sections = search?.response?.sections;
    if (!Array.isArray(sections)) return null;

    let songUrl: string | null = null;
    for (const sec of sections) {
        if (sec.type === "song" && Array.isArray(sec.hits) && sec.hits.length > 0) {
            songUrl = sec.hits[0]?.result?.url || null;
            break;
        }
    }
    if (!songUrl) return null;

    const html = await fetchText(songUrl, undefined, 4500);
    if (!html) return null;

    const containerRegex = /data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi;
    const chunks: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = containerRegex.exec(html)) !== null) {
        const text = match[1]
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<[^>]+>/g, "")
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .replace(/&#x27;/g, "'")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .trim();
        if (text) chunks.push(text);
    }

    if (chunks.length === 0) return null;
    return {
        syncedLrc: null,
        plain: chunks.join("\n\n"),
        source: artist ? "Genius" : "Genius (Title Match)",
    };
}

export async function searchNativeLyrics(
    _: IpcMainInvokeEvent,
    title: string,
    artist: string,
    source: string,
    spotifyTrackId: string,
    spotifySpDc: string
): Promise<NativeLyricsResponse | null> {
    if (source === "spotify") {
        return await fetchSpotifyOfficial(spotifyTrackId, spotifySpDc);
    }
    if (source === "lrclib") {
        return (await fetchLrclib(title, artist)) || (artist ? await fetchLrclib(title, "") : null);
    }
    if (source === "netease") {
        return (await fetchNetease(title, artist)) || (artist ? await fetchNetease(title, "") : null);
    }
    if (source === "kugou") {
        return (await fetchKugou(title, artist)) || (artist ? await fetchKugou(title, "") : null);
    }
    if (source === "genius") {
        return (await fetchGenius(title, artist)) || (artist ? await fetchGenius(title, "") : null);
    }

    const syncedTasks: Promise<NativeLyricsResponse | null>[] = [
        fetchLrclib(title, artist),
        fetchNetease(title, artist),
        fetchKugou(title, artist),
    ];

    if (artist) {
        syncedTasks.push(fetchLrclib(title, ""));
        syncedTasks.push(fetchNetease(title, ""));
    }

    if (spotifyTrackId && spotifySpDc.trim()) {
        syncedTasks.unshift(fetchSpotifyOfficial(spotifyTrackId, spotifySpDc));
    }

    const syncedResults = await Promise.all(syncedTasks);

    for (const res of syncedResults) {
        if (res?.syncedLrc) return res;
    }

    for (const res of syncedResults) {
        if (res?.plain) return res;
    }

    const geniusRes = (await fetchGenius(title, artist)) || (artist ? await fetchGenius(title, "") : null);
    if (geniusRes) return geniusRes;

    return null;
}
