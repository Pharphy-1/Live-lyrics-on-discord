import { IpcMainInvokeEvent } from "electron";

export interface NativeLyricsResult {
    syncedLrc: string | null;
    plain: string | null;
    source: string;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function safeFetch(url: string, headers: Record<string, string> = {}, timeoutMs = 6000): Promise<Response | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            headers: { "User-Agent": UA, ...headers },
            signal: controller.signal,
        });
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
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

function slugifyAZ(str: string): string {
    return str.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function slugifyDash(str: string): string {
    return str
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .trim()
        .replace(/\s+/g, "-");
}

// 1. LRCLIB (Synced + Plain)
async function fromLrclib(title: string, artist: string, album: string, durationSec: number): Promise<NativeLyricsResult | null> {
    const exactParams = new URLSearchParams({
        track_name: title,
        artist_name: artist,
        album_name: album,
        duration: String(durationSec),
    });

    let res = await safeFetch("https://lrclib.net?" + exactParams.toString());
    if (!res || !res.ok) {
        const searchParams = new URLSearchParams({ q: `${title} ${artist}`.trim() });
        const searchRes = await safeFetch("https://lrclib.net?" + searchParams.toString());
        if (searchRes?.ok) {
            const list = await searchRes.json();
            if (Array.isArray(list) && list.length > 0) {
                const best = list.find((r: any) => r.syncedLyrics) || list[0];
                if (best?.syncedLyrics) return { syncedLrc: best.syncedLyrics, plain: best.plainLyrics || null, source: "LRCLIB (Synced)" };
                if (best?.plainLyrics) return { syncedLrc: null, plain: best.plainLyrics, source: "LRCLIB" };
            }
        }
        return null;
    }

    const data = await res.json();
    if (data?.syncedLyrics) return { syncedLrc: data.syncedLyrics, plain: data.plainLyrics || null, source: "LRCLIB (Synced)" };
    if (data?.plainLyrics) return { syncedLrc: null, plain: data.plainLyrics, source: "LRCLIB" };
    return null;
}

// 2. NetEase Cloud Music (Synced)
async function fromNetease(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const q = encodeURIComponent(`${title} ${artist}`.trim());
    const searchRes = await safeFetch(
        "https://163.com" + q + "&type=1&offset=0&total=true&limit=3",
        { Referer: "https://163.com" }
    );
    if (!searchRes?.ok) return null;

    const searchJson = await searchRes.json();
    const songId = searchJson?.result?.songs?.[0]?.id;
    if (!songId) return null;

    const lyricRes = await safeFetch(
        "https://163.com" + songId + "&lv=1&kv=1&tv=-1",
        { Referer: "https://163.com" }
    );
    if (!lyricRes?.ok) return null;

    const lyricJson = await lyricRes.json();
    const lrc = lyricJson?.lrc?.lyric;
    if (!lrc) return null;

    return { syncedLrc: lrc, plain: lrc.replace(/\[[^\]]+\]/g, "").trim(), source: "NetEase Music (Synced)" };
}

// 3. QQ Music (Synced)
async function fromQQMusic(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const w = encodeURIComponent(`${title} ${artist}`.trim());
    const searchRes = await safeFetch(
        "https://qq.com" + w + "&format=json&n=3",
        { Referer: "https://qq.com" }
    );
    if (!searchRes?.ok) return null;

    const searchJson = await searchRes.json();
    const songmid = searchJson?.data?.song?.list?.[0]?.songmid;
    if (!songmid) return null;

    const lyricRes = await safeFetch(
        "https://qq.com" + songmid + "&format=json&nobase64=1",
        { Referer: "https://qq.com" }
    );
    if (!lyricRes?.ok) return null;

    const lyricJson = await lyricRes.json();
    if (!lyricJson?.lyric) return null;

    return { syncedLrc: lyricJson.lyric, plain: lyricJson.lyric.replace(/\[[^\]]+\]/g, "").trim(), source: "QQ Music (Synced)" };
}

// 4. Kugou Music (Synced)
async function fromKugou(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const keyword = encodeURIComponent(artist ? `${artist} - ${title}` : title);
    const searchRes = await safeFetch("http://kugou.com" + keyword);
    if (!searchRes?.ok) return null;

    const searchJson = await searchRes.json();
    const candidate = searchJson?.candidates?.[0];
    if (!candidate?.id || !candidate?.accesskey) return null;

    const dlRes = await safeFetch(
        "http://kugou.com" + candidate.id + "&accesskey=" + candidate.accesskey + "&fmt=lrc&charset=utf8"
    );
    if (!dlRes?.ok) return null;

    const dlJson = await dlRes.json();
    if (!dlJson?.content) return null;

    const decoded = Buffer.from(dlJson.content, "base64").toString("utf-8");
    return { syncedLrc: decoded, plain: decoded.replace(/\[[^\]]+\]/g, "").trim(), source: "Kugou (Synced)" };
}

// 5. Genius.com
async function fromGenius(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const q = encodeURIComponent(`${title} ${artist}`.trim());
    const searchRes = await safeFetch("https://genius.com" + q);
    if (!searchRes?.ok) return null;

    const searchJson = await searchRes.json();
    const sections = searchJson?.response?.sections || [];
    let songUrl: string | null = null;

    for (const sec of sections) {
        if (sec.type === "song" && sec.hits?.[0]?.result?.url) {
            songUrl = sec.hits[0].result.url;
            break;
        }
    }
    if (!songUrl) return null;

    const pageRes = await safeFetch(songUrl);
    if (!pageRes?.ok) return null;

    const html = await pageRes.text();
    const matches = [...html.matchAll(/<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi)];
    if (matches.length === 0) return null;

    const text = matches.map(m => decodeHtml(m[1])).join("\n\n").trim();
    return text ? { syncedLrc: null, plain: text, source: "Genius.com" } : null;
}

// 6. Musixmatch
async function fromMusixmatch(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const q = encodeURIComponent(`${title} ${artist}`.trim());
    const searchRes = await safeFetch("https://musixmatch.com" + q);
    if (!searchRes?.ok) return null;

    const searchHtml = await searchRes.text();
    const linkMatch = searchHtml.match(/href="(\/lyrics\/[^"]+)"/i);
    if (!linkMatch) return null;

    const pageRes = await safeFetch("https://musixmatch.com" + linkMatch[1]);
    if (!pageRes?.ok) return null;

    const pageHtml = await pageRes.text();
    const nextDataMatch = pageHtml.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i);
    if (nextDataMatch) {
        try {
            const json = JSON.parse(nextDataMatch[1]);
            const body = json?.props?.pageProps?.data?.trackInfo?.data?.lyrics?.body;
            if (body) return { syncedLrc: null, plain: body.trim(), source: "Musixmatch" };
        } catch {
            // Fall through to HTML match
        }
    }

    const spanMatches = [...pageHtml.matchAll(/<span class="lyrics__content__ok">([\s\S]*?)<\/span>/gi)];
    if (spanMatches.length > 0) {
        return { syncedLrc: null, plain: spanMatches.map(m => decodeHtml(m[1])).join("\n"), source: "Musixmatch" };
    }
    return null;
}

// 7. AZLyrics
async function fromAZLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const artistSlug = slugifyAZ(artist.replace(/^the\s+/i, ""));
    const titleSlug = slugifyAZ(title);
    if (!artistSlug || !titleSlug) return null;

    const res = await safeFetch("https://azlyrics.com" + artistSlug + "/" + titleSlug + ".html");
    if (!res?.ok) return null;

    const html = await res.text();
    const match = html.match(/<!-- Usage of azlyrics\.com content[\s\S]*?-->([\s\S]*?)<\/div>/i);
    if (!match) return null;

    const text = decodeHtml(match[1]);
    return text.length > 40 ? { syncedLrc: null, plain: text, source: "AZLyrics" } : null;
}

// 8. Lyrics.ovh
async function fromLyricsOvh(title: string, artist: string): Promise<NativeLyricsResult | null> {
    if (!artist) return null;
    const res = await safeFetch("https://lyrics.ovh" + encodeURIComponent(artist) + "/" + encodeURIComponent(title));
    if (!res?.ok) return null;
    const data = await res.json();
    return data?.lyrics ? { syncedLrc: null, plain: data.lyrics.trim(), source: "lyrics.ovh" } : null;
}

// 9. ChartLyrics
async function fromChartLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    if (!artist) return null;
    const res = await safeFetch(
        "http://chartlyrics.com" + encodeURIComponent(artist) + "&song=" + encodeURIComponent(title)
    );
    if (!res?.ok) return null;
    const xml = await res.text();
    const match = xml.match(/<Lyric>([\s\S]*?)<\/Lyric>/i);
    const text = match ? decodeHtml(match[1]) : "";
    return text.length > 30 ? { syncedLrc: null, plain: text, source: "ChartLyrics" } : null;
}

// 10. Lyrist API
async function fromLyrist(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const url = artist
        ? "https://vercel.app" + encodeURIComponent(title) + "/" + encodeURIComponent(artist)
        : "https://vercel.app" + encodeURIComponent(title);
    const res = await safeFetch(url);
    if (!res?.ok) return null;
    const data = await res.json();
    return data?.lyrics ? { syncedLrc: null, plain: data.lyrics.trim(), source: "Lyrist" } : null;
}

// 11. LyricsFreak
async function fromLyricsFreak(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const q = encodeURIComponent(`${title} ${artist}`.trim());
    const searchRes = await safeFetch("https://lyricsfreak.com" + q);
    if (!searchRes?.ok) return null;

    const searchHtml = await searchRes.text();
    const linkMatch = searchHtml.match(/href="(\/[^"]+_[^"]+\.html)"/i);
    if (!linkMatch) return null;

    const pageRes = await safeFetch("https://lyricsfreak.com" + linkMatch[1]);
    if (!pageRes?.ok) return null;

    const pageHtml = await pageRes.text();
    const lyricMatch = pageHtml.match(/<div[^>]*id="content"[^>]*class="lyrictxt[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!lyricMatch) return null;

    const text = decodeHtml(lyricMatch[1]);
    return text.length > 40 ? { syncedLrc: null, plain: text, source: "LyricsFreak" } : null;
}

// 12. SongLyrics
async function fromSongLyrics(title: string, artist: string): Promise<NativeLyricsResult | null> {
    const artistSlug = slugifyDash(artist);
    const titleSlug = slugifyDash(title);
    if (!artistSlug || !titleSlug) return null;

    const res = await safeFetch("https://songlyrics.com" + artistSlug + "/" + titleSlug + "-lyrics/");
    if (!res?.ok) return null;

    const html = await res.text();
    const match = html.match(/<p[^>]*id="songLyricsDiv"[^>]*>([\s\S]*?)<\/p>/i);
    if (!match) return null;

    const text = decodeHtml(match[1]);
    if (!text || text.includes("We do not have the lyrics for")) return null;
    return { syncedLrc: null, plain: text, source: "SongLyrics" };
}

export async function searchAllLyrics(
    _: IpcMainInvokeEvent,
    title: string,
    artist: string,
    album: string,
    durationSec: number,
    preferredSource: string
): Promise<NativeLyricsResult> {
    const providers: Record<string, () => Promise<NativeLyricsResult | null>> = {
        lrclib: () => fromLrclib(title, artist, album, durationSec),
        netease: () => fromNetease(title, artist),
        qqmusic: () => fromQQMusic(title, artist),
        kugou: () => fromKugou(title, artist),
        genius: () => fromGenius(title, artist),
        musixmatch: () => fromMusixmatch(title, artist),
        azlyrics: () => fromAZLyrics(title, artist),
        lyricsovh: () => fromLyricsOvh(title, artist),
        chartlyrics: () => fromChartLyrics(title, artist),
        lyrist: () => fromLyrist(title, artist),
        lyricsfreak: () => fromLyricsFreak(title, artist),
        songlyrics: () => fromSongLyrics(title, artist),
    };

    if (preferredSource !== "auto" && providers[preferredSource]) {
        const res = await providers[preferredSource]();
        return res || { syncedLrc: null, plain: null, source: `None (${preferredSource})` };
    }

    const order = [
        "lrclib",
        "netease",
        "qqmusic",
        "kugou",
        "genius",
        "musixmatch",
        "azlyrics",
        "lyricsovh",
        "lyrist",
        "chartlyrics",
        "lyricsfreak",
        "songlyrics",
    ];

    for (const key of order) {
        const result = await providers[key]();
        if (result && (result.syncedLrc || result.plain)) {
            return result;
        }
    }

    return { syncedLrc: null, plain: null, source: "None (Checked 12 sources)" };
}
