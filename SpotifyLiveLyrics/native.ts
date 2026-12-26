import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { IpcMainInvokeEvent, net } from "electron";

export interface NativeLyricsResult {
    syncedLrc: string | null;
    plain: string | null;
    source: string;
}

export interface SystemPlaybackState {
    available: boolean;
    playing: boolean;
    positionMs: number;
    durationMs: number;
    trackId: string;
    title: string;
    artist: string;
    sampledAt: number;
    mode: "spotify-api" | "windows-os" | "none";
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let cachedSpotifyToken: { token: string; expiresAt: number; cookie: string } | null = null;
let lastSmtcState: SystemPlaybackState = {
    available: false,
    playing: false,
    positionMs: 0,
    durationMs: 0,
    trackId: "",
    title: "",
    artist: "",
    sampledAt: 0,
    mode: "none",
};

let psWorker: ChildProcessWithoutNullStreams | null = null;
let psBuffer = "";

const PERSISTENT_SMTC_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(1000) | Out-Null
    return $netTask.Result
}

$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

while ($true) {
    try {
        $sessions = $mgr.GetSessions()
        $target = $null
        foreach ($s in $sessions) {
            if ($s.SourceAppUserModelId -match 'Spotify') { $target = $s; break }
        }
        if (-not $target) { $target = $mgr.GetCurrentSession() }

        if ($target) {
            $pb = $target.GetPlaybackInfo()
            $tl = $target.GetTimelineProperties()
            $playing = ($pb.PlaybackStatus.ToString() -eq 'Playing')
            $posMs = [math]::Round($tl.Position.TotalMilliseconds)
            $durMs = [math]::Round($tl.EndTime.TotalMilliseconds)
            Write-Output ("SMTC|" + $playing + "|" + $posMs + "|" + $durMs)
        } else {
            Write-Output "SMTC|False|0|0"
        }
    } catch {
        Write-Output "SMTC|False|0|0"
    }
    Start-Sleep -Milliseconds 100
}
`;

function ensureSmtcWorker() {
    if (process.platform !== "win32" || psWorker) return;

    try {
        psWorker = spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", PERSISTENT_SMTC_SCRIPT],
            { windowsHide: true }
        );

        psWorker.stdout.on("data", (chunk: Buffer) => {
            psBuffer += chunk.toString("utf8");
            const lines = psBuffer.split(/\r?\n/);
            psBuffer = lines.pop() || "";

            for (const line of lines) {
                if (!line.startsWith("SMTC|")) continue;
                const [, playingStr, posStr, durStr] = line.split("|");
                const playing = playingStr === "True";
                const posMs = Number(posStr) || 0;
                const durMs = Number(durStr) || 0;

                if (durMs > 0) {
                    lastSmtcState = {
                        available: true,
                        playing,
                        positionMs: posMs,
                        durationMs: durMs,
                        trackId: "",
                        title: "",
                        artist: "",
                        sampledAt: Date.now(),
                        mode: "windows-os",
                    };
                } else {
                    lastSmtcState = { ...lastSmtcState, available: false, mode: "none" };
                }
            }
        });

        psWorker.on("exit", () => {
            psWorker = null;
        });
    } catch {
        psWorker = null;
    }
}

function makeUrl(host: string, pathParts: string[], query?: Record<string, string>, protocol = "https"): string {
    const u = new URL(`${protocol}://${host}`);
    u.pathname = "/" + pathParts.map(p => p.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
    if (query) {
        for (const [k, v] of Object.entries(query)) {
            u.searchParams.set(k, v);
        }
    }
    return u.toString();
}

async function electronGet(url: string, headers: Record<string, string> = {}, timeoutMs = 2400): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await net.fetch(url, {
            headers: { "User-Agent": UA, ...headers },
            signal: controller.signal,
        });
        if (!res.ok) return null;
        return await res.text();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function getSpotifyAccessToken(spDc: string): Promise<string | null> {
    const cleanCookie = spDc.trim().replace(/^sp_dc=/i, "");
    if (!cleanCookie) return null;

    if (cachedSpotifyToken && cachedSpotifyToken.cookie === cleanCookie && Date.now() < cachedSpotifyToken.expiresAt - 30000) {
        return cachedSpotifyToken.token;
    }

    const tokenUrl = makeUrl("spotify.com", ["get_access_token"], {
        reason: "transport",
        productType: "web_player",
    });

    const raw = await electronGet(tokenUrl, {
        Cookie: `sp_dc=${cleanCookie}`,
        "App-Platform": "WebPlayer",
        Accept: "application/json",
    });
    if (!raw) return null;

    try {
        const data = JSON.parse(raw);
        if (data?.accessToken && !data?.isAnonymous) {
            cachedSpotifyToken = {
                token: data.accessToken,
                expiresAt: data.accessTokenExpirationTimestampMs || Date.now() + 1800000,
                cookie: cleanCookie,
            };
            return data.accessToken;
        }
    } catch {}
    return null;
}

// Queries Spotify's live player state directly if sp_dc cookie is set; otherwise uses Windows OS SMTC
export async function getSystemPlaybackState(_: IpcMainInvokeEvent, spDc = ""): Promise<SystemPlaybackState> {
    if (spDc && spDc.trim()) {
        const token = await getSpotifyAccessToken(spDc);
        if (token) {
            const reqStart = Date.now();
            const raw = await electronGet(
                makeUrl("spotify.com", ["v1", "me", "player"]),
                {
                    Authorization: `Bearer ${token}`,
                    Accept: "application/json",
                },
                1500
            );
            const reqEnd = Date.now();
            if (raw) {
                try {
                    const data = JSON.parse(raw);
                    if (data?.item && typeof data.progress_ms === "number") {
                        const rttHalf = Math.round((reqEnd - reqStart) / 2);
                        return {
                            available: true,
                            playing: Boolean(data.is_playing),
                            positionMs: data.progress_ms + (data.is_playing ? rttHalf : 0),
                            durationMs: Number(data.item.duration_ms) || 0,
                            trackId: data.item.id || "",
                            title: data.item.name || "",
                            artist: Array.isArray(data.item.artists) ? data.item.artists.map((a: any) => a.name).join(", ") : "",
                            sampledAt: reqEnd,
                            mode: "spotify-api",
                        };
                    }
                } catch {}
            }
        }
    }

    ensureSmtcWorker();
    return lastSmtcState;
}

function decodeHtml(str: string): string {
    return str
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function cleanGeniusText(raw: string): string {
    let text = raw
        .replace(/^\d+\s*Contributors?[\s\S]*?(?=\[|Lyrics\b)/i, "")
        .replace(/^.*?\bLyrics\s*\n+/i, "")
        .replace(/See .*? LiveGet tickets as low as \$\d+/gi, "")
        .replace(/You might also like/gi, "")
        .replace(/\d*Embed$/i, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const firstBracket = text.indexOf("[");
    if (firstBracket > 0 && firstBracket < 250) {
        const before = text.slice(0, firstBracket);
        if (/Contributors|Translations|Español|Português|Français|Deutsch|Русский|日本語/i.test(before)) {
            text = text.slice(firstBracket).trim();
        }
    }
    return text;
}

function extractBalancedDiv(html: string, startIndex: number): string {
    let depth = 0;
    const tagRegex = /<\/?div\b[^>]*>/gi;
    tagRegex.lastIndex = startIndex;

    let match: RegExpExecArray | null;
    let contentStart = -1;

    while ((match = tagRegex.exec(html)) !== null) {
        const isClosing = match[0].startsWith("</");
        if (!isClosing) {
            if (depth === 0) contentStart = tagRegex.lastIndex;
            depth++;
        } else {
            depth--;
            if (depth === 0 && contentStart !== -1) {
                return html.slice(contentStart, match.index);
            }
        }
    }
    return "";
}

function slugifyAZ(str: string): string {
    return str.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function slugifyDash(str: string): string {
    return str.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");
}

function firstValid(promises: Promise<NativeLyricsResult | null>[]): Promise<NativeLyricsResult | null> {
    return new Promise(resolve => {
        let pending = promises.length;
        if (pending === 0) return resolve(null);

        for (const p of promises) {
            p.then(res => {
                if (res && (res.syncedLrc || (res.plain && res.plain.length > 20))) {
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

function msToLrcTag(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const millis = Math.max(0, Math.floor(ms % 1000));
    return `[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}]`;
}

function msToWordTag(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const millis = Math.max(0, Math.floor(ms % 1000));
    return `<${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}>`;
}

function parseNeteaseYrc(yrc: string): string | null {
    const enhancedLines: string[] = [];
    for (const line of yrc.split(/\r?\n/)) {
        const lineMatch = line.match(/^\[(\d+),(\d+)\](.*)$/);
        if (!lineMatch) continue;
        const lineStart = parseInt(lineMatch[1], 10);
        const rest = lineMatch[3];
        const wordRegex = /\((\d+),(\d+),\d+\)([^(]+)/g;
        const parts: string[] = [];
        let wm: RegExpExecArray | null;
        while ((wm = wordRegex.exec(rest)) !== null) {
            const wTime = parseInt(wm[1], 10);
            const wText = wm[3];
            if (wText.trim()) {
                parts.push(`${msToWordTag(wTime)}${wText.trim()}`);
            }
        }
        if (parts.length > 0) {
            enhancedLines.push(`${msToLrcTag(lineStart)}${parts.join(" ")}`);
        }
    }
    return enhancedLines.length > 0 ? enhancedLines.join("\n") : null;
}

async function fromSpotify(trackId: string, spDc: string): Promise<NativeLyricsResult | null> {
    if (!trackId || !spDc || !/^[a-zA-Z0-9]{22}$/.test(trackId)) return null;

    const token = await getSpotifyAccessToken(spDc);
    if (!token) return null;

    const lyricsUrl = makeUrl("spotify.com", ["color-lyrics", "v2", "track", trackId], {
        format: "json",
        vocalRemoval: "false",
        market: "from_token",
    });

    const raw = await electronGet(lyricsUrl, {
        Authorization: `Bearer ${token}`,
        "App-Platform": "WebPlayer",
        Accept: "application/json",
    });
    if (!raw) return null;

    try {
        const json = JSON.parse(raw);
        const lines = json?.lyrics?.lines;
        if (!Array.isArray(lines) || lines.length === 0) return null;

        const isSynced = json?.lyrics?.syncType === "LINE_SYNCED";
        const plainLines: string[] = [];
        const lrcLines: string[] = [];

        for (const line of lines) {
            const words = (line.words || "").trim();
            if (!words || words === "♪") continue;
            plainLines.push(words);
            if (isSynced && line.startTimeMs !== undefined) {
                lrcLines.push(`${msToLrcTag(Number(line.startTimeMs))}${words}`);
            }
        }

        if (lrcLines.length > 0) {
            return { syncedLrc: lrcLines.join("\n"), plain: plainLines.join("\n"), source: "Spotify (Official)" };
        }
        if (plainLines.length > 0) {
            return { syncedLrc: null, plain: plainLines.join("\n"), source: "Spotify (Unsynced)" };
        }
    } catch {}
    return null;
}

async function fromNetease(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl("163.com", ["api", "search", "get", "web"], {
        csrf_token: "",
        s: `${title} ${artist}`.trim(),
        type: "1",
        offset: "0",
        total: "true",
        limit: "3",
    });
    const rawSearch = await electronGet(searchUrl, { Referer: "https://163.com" });
    if (!rawSearch) return null;

    const songId = JSON.parse(rawSearch)?.result?.songs?.[0]?.id;
    if (!songId) return null;

    const lyricUrl = makeUrl("163.com", ["api", "song", "lyric"], {
        id: String(songId),
        lv: "1",
        kv: "1",
        tv: "-1",
        yv: "1",
    });
    const rawLyric = await electronGet(lyricUrl, { Referer: "https://163.com" });
    if (!rawLyric) return null;

    const parsedJson = JSON.parse(rawLyric);
    const yrc = parsedJson?.yrc?.lyric;
    if (yrc) {
        const wordSynced = parseNeteaseYrc(yrc);
        if (wordSynced) {
            return {
                syncedLrc: wordSynced,
                plain: wordSynced.replace(/\[[^\]]+\]|<[^>]+>/g, "").trim(),
                source: artist ? "NetEase (Word-Synced)" : "NetEase (Word Title Match)",
            };
        }
    }

    const lrc = parsedJson?.lrc?.lyric;
    if (!lrc) return null;
    return {
        syncedLrc: lrc,
        plain: lrc.replace(/\[[^\]]+\]/g, "").trim(),
        source: artist ? "NetEase Music (Synced)" : "NetEase (Title Match)",
    };
}

async function fromQQMusic(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl("qq.com", ["soso", "fcgi-bin", "client_search_cp"], {
        p: "1",
        n: "3",
        w: `${title} ${artist}`.trim(),
        format: "json",
    });
    const rawSearch = await electronGet(searchUrl, { Referer: "https://qq.com" });
    if (!rawSearch) return null;

    const songmid = JSON.parse(rawSearch)?.data?.song?.list?.[0]?.songmid;
    if (!songmid) return null;

    const lyricUrl = makeUrl("qq.com", ["lyric", "fcgi-bin", "fcg_query_lyric_new.fcg"], {
        songmid: String(songmid),
        format: "json",
        nobase64: "1",
    });
    const rawLyric = await electronGet(lyricUrl, { Referer: "https://qq.com" });
    if (!rawLyric) return null;

    const lrc = JSON.parse(rawLyric)?.lyric;
    if (!lrc) return null;
    return {
        syncedLrc: lrc,
        plain: lrc.replace(/\[[^\]]+\]/g, "").trim(),
        source: artist ? "QQ Music (Synced)" : "QQ Music (Title Match)",
    };
}

async function fromKugou(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl(
        "kugou.com",
        ["search"],
        { ver: "1", man: "yes", client: "pc", keyword: artist ? `${artist} - ${title}` : title },
        "http"
    );
    const rawSearch = await electronGet(searchUrl);
    if (!rawSearch) return null;

    const candidate = JSON.parse(rawSearch)?.candidates?.[0];
    if (!candidate?.id || !candidate?.accesskey) return null;

    const dlUrl = makeUrl(
        "kugou.com",
        ["download"],
        { ver: "1", client: "pc", id: String(candidate.id), accesskey: String(candidate.accesskey), fmt: "lrc", charset: "utf8" },
        "http"
    );
    const rawDl = await electronGet(dlUrl);
    if (!rawDl) return null;

    const content = JSON.parse(rawDl)?.content;
    if (!content) return null;

    const decoded = Buffer.from(content, "base64").toString("utf-8");
    return {
        syncedLrc: decoded,
        plain: decoded.replace(/\[[^\]]+\]/g, "").trim(),
        source: artist ? "Kugou (Synced)" : "Kugou (Title Match)",
    };
}

async function fromGenius(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl("genius.com", ["api", "search", "multi"], { q: `${title} ${artist}`.trim() });
    const rawSearch = await electronGet(searchUrl);
    if (!rawSearch) return null;

    const sections = JSON.parse(rawSearch)?.response?.sections || [];
    let songUrl: string | null = null;
    for (const sec of sections) {
        if (sec.type === "song" && sec.hits?.[0]?.result?.url) {
            songUrl = sec.hits[0].result.url;
            break;
        }
    }
    if (!songUrl) return null;

    const html = await electronGet(songUrl);
    if (!html) return null;

    const cleanedHtml = html.replace(/<div[^>]*class="[^"]*LyricsHeader[^"]*"[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, "");

    const blocks: string[] = [];
    const containerRegex = /<div[^>]*data-lyrics-container="true"[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = containerRegex.exec(cleanedHtml)) !== null) {
        const inner = extractBalancedDiv(cleanedHtml, m.index);
        if (inner) {
            const decoded = decodeHtml(inner);
            if (decoded) blocks.push(decoded);
        }
    }

    const text = cleanGeniusText(blocks.join("\n\n"));
    return text ? { syncedLrc: null, plain: text, source: artist ? "Genius.com" : "Genius (Title Match)" } : null;
}

async function fromMusixmatch(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl("musixmatch.com", ["search", `${title} ${artist}`.trim()]);
    const searchHtml = await electronGet(searchUrl);
    if (!searchHtml) return null;

    const linkMatch = searchHtml.match(/href="(\/lyrics\/[^"]+)"/i);
    if (!linkMatch) return null;

    const pageHtml = await electronGet(makeUrl("musixmatch.com", [linkMatch[1]]));
    if (!pageHtml) return null;

    const nextDataMatch = pageHtml.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
    if (nextDataMatch) {
        try {
            const json = JSON.parse(nextDataMatch[1]);
            const body = json?.props?.pageProps?.data?.trackInfo?.data?.lyrics?.body;
            if (body) {
                return {
                    syncedLrc: null,
                    plain: body.trim(),
                    source: artist ? "Musixmatch" : "Musixmatch (Title Match)",
                };
            }
        } catch {}
    }

    const spanMatches = [...pageHtml.matchAll(/<span class="lyrics__content__ok">([\s\S]*?)<\/span>/gi)];
    if (spanMatches.length > 0) {
        return {
            syncedLrc: null,
            plain: spanMatches.map(m => decodeHtml(m[1])).join("\n"),
            source: artist ? "Musixmatch" : "Musixmatch (Title Match)",
        };
    }
    return null;
}

async function fromAZLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    if (!artist) return null;
    const artistSlug = slugifyAZ(artist.replace(/^the\s+/i, ""));
    const titleSlug = slugifyAZ(title);
    if (!artistSlug || !titleSlug) return null;

    const html = await electronGet(makeUrl("azlyrics.com", ["lyrics", artistSlug, `${titleSlug}.html`]));
    if (!html) return null;

    const marker = html.indexOf("Usage of azlyrics.com content");
    if (marker === -1) return null;
    const divStart = html.lastIndexOf("<div", marker);
    if (divStart === -1) return null;

    const inner = extractBalancedDiv(html, divStart);
    const text = decodeHtml(inner);
    return text.length > 40 ? { syncedLrc: null, plain: text, source: "AZLyrics" } : null;
}

async function fromChartLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    if (!artist) return null;
    const url = makeUrl(
        "chartlyrics.com",
        ["apiv1.asmx", "SearchLyricDirect"],
        { artist, song: title },
        "http"
    );
    const xml = await electronGet(url);
    if (!xml) return null;

    const match = xml.match(/<Lyric>([\s\S]*?)<\/Lyric>/i);
    const text = match ? decodeHtml(match[1]) : "";
    return text.length > 30 ? { syncedLrc: null, plain: text, source: "ChartLyrics" } : null;
}

async function fromLyricsFreak(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const searchUrl = makeUrl("lyricsfreak.com", ["search.php"], { q: `${title} ${artist}`.trim() });
    const searchHtml = await electronGet(searchUrl);
    if (!searchHtml) return null;

    const linkMatch = searchHtml.match(/href="(\/[^"]+_[^"]+\.html)"/i);
    if (!linkMatch) return null;

    const pageHtml = await electronGet(makeUrl("lyricsfreak.com", [linkMatch[1]]));
    if (!pageHtml) return null;

    const divMatch = /<div[^>]*id="content"[^>]*class="lyrictxt[^"]*"[^>]*>/i.exec(pageHtml);
    if (!divMatch) return null;

    const inner = extractBalancedDiv(pageHtml, divMatch.index);
    const text = decodeHtml(inner);
    return text.length > 40 ? { syncedLrc: null, plain: text, source: artist ? "LyricsFreak" : "LyricsFreak (Title Match)" } : null;
}

async function fromSongLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    if (!artist) return null;
    const artistSlug = slugifyDash(artist);
    const titleSlug = slugifyDash(title);
    if (!artistSlug || !titleSlug) return null;

    const html = await electronGet(makeUrl("songlyrics.com", [artistSlug, `${titleSlug}-lyrics`]) + "/");
    if (!html) return null;

    const match = html.match(/<p[^>]*id="songLyricsDiv"[^>]*>([\s\S]*?)<\/p>/i);
    if (!match) return null;

    const text = decodeHtml(match[1]);
    if (!text || text.includes("We do not have the lyrics for")) return null;
    return { syncedLrc: null, plain: text, source: "SongLyrics" };
}

export async function searchNativeLyrics(
    _: IpcMainInvokeEvent,
    title: string,
    artist: string,
    preferredSource: string,
    spotifyTrackId = "",
    spotifySpDc = ""
): Promise<NativeLyricsResult> {
    const providers: Record<string, () => Promise<NativeLyricsResult | null>> = {
        spotify: () => fromSpotify(spotifyTrackId, spotifySpDc),
        netease: () => fromNetease(title, artist),
        qqmusic: () => fromQQMusic(title, artist),
        kugou: () => fromKugou(title, artist),
        genius: () => fromGenius(title, artist),
        musixmatch: () => fromMusixmatch(title, artist),
        azlyrics: () => fromAZLyrics(title, artist),
        chartlyrics: () => fromChartLyrics(title, artist),
        lyricsfreak: () => fromLyricsFreak(title, artist),
        songlyrics: () => fromSongLyrics(title, artist),
    };

    if (preferredSource !== "auto" && providers[preferredSource]) {
        try {
            const res = await providers[preferredSource]();
            return res || { syncedLrc: null, plain: null, source: `None (${preferredSource})` };
        } catch {
            return { syncedLrc: null, plain: null, source: `Error (${preferredSource})` };
        }
    }

    const syncedPool: Promise<NativeLyricsResult | null>[] = [
        fromNetease(title, artist),
        fromQQMusic(title, artist),
        fromKugou(title, artist),
    ];
    if (spotifyTrackId && spotifySpDc) {
        syncedPool.push(fromSpotify(spotifyTrackId, spotifySpDc));
    }
    if (artist) {
        syncedPool.push(fromNetease(title, ""), fromQQMusic(title, ""), fromKugou(title, ""));
    }
    const syncedHit = await firstValid(syncedPool);
    if (syncedHit) return syncedHit;

    const plainPool: Promise<NativeLyricsResult | null>[] = [
        fromGenius(title, artist),
        fromMusixmatch(title, artist),
        fromAZLyrics(title, artist),
        fromChartLyrics(title, artist),
        fromLyricsFreak(title, artist),
        fromSongLyrics(title, artist),
    ];
    if (artist) {
        plainPool.push(fromGenius(title, ""), fromMusixmatch(title, ""), fromLyricsFreak(title, ""));
    }
    const plainHit = await firstValid(plainPool);
    if (plainHit) return plainHit;

    return { syncedLrc: null, plain: null, source: "None" };
}
