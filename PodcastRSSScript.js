// Podcast RSS plugin for Grayjay
// Each podcast feed is exposed as a channel. Subscribe to a feed in Grayjay and its
// episodes show up in your subscription feed. Feeds listed in feeds.txt (in the plugin
// repo) populate this source's Home tab.

const PLATFORM = "PodcastRSS";
const PAGE_SIZE = 25;
const CACHE_TTL_MS = 5 * 60 * 1000;
const EP_MARK = "#ep=";

// Feeds for the Home tab are listed one per line in feeds.txt in the plugin repo
// (lines starting with # are ignored). Edit that file on GitHub to change your Home feed.
const FEEDS_FILE_URL = "https://raw.githubusercontent.com/highrelevance/grayjayPodcastPlugin/main/feeds.txt";

let PLUGIN_ID = "";
let feedListCache = null;
const feedCache = {};

function feedUrlList() {
    if (feedListCache) return feedListCache;
    let urls = [];
    try {
        const resp = http.GET(FEEDS_FILE_URL, { "User-Agent": "Mozilla/5.0 (Grayjay Podcast RSS plugin)" }, false);
        if (resp.isOk) {
            urls = parseUrlList(resp.body.split(/\r?\n/).filter(function (l) {
                return l.trim().charAt(0) !== "#";
            }).join("\n"));
        } else {
            log("feeds.txt request failed: " + resp.code);
        }
    } catch (e) {
        log("Could not load feeds.txt: " + e);
    }
    feedListCache = urls;
    return urls;
}

// ---------------------------------------------------------------- lifecycle

source.enable = function (conf, settings, savedState) {
    PLUGIN_ID = (conf && conf.id) || (typeof config !== "undefined" && config.id) || "";
};

source.saveState = function () {
    return JSON.stringify({});
};

// ---------------------------------------------------------------- home / search

source.getHome = function (continuationToken) {
    const offset = continuationToken ? parseInt(continuationToken, 10) || 0 : 0;
    return episodesPager(loadAllEpisodes(feedUrlList()), offset, { kind: "home" });
};

source.searchSuggestions = function (query) {
    return [];
};

source.getSearchCapabilities = function () {
    return {
        types: [Type.Feed.Mixed],
        sorts: [Type.Order.Chronological],
        filters: []
    };
};

source.search = function (query, type, order, filters, continuationToken) {
    const offset = continuationToken ? parseInt(continuationToken, 10) || 0 : 0;
    const q = (query || "").trim();

    // Pasting a feed URL into search lists that podcast's episodes.
    if (looksLikeUrl(q)) {
        return episodesPager(feedEpisodes(q), offset, { kind: "search", query: q });
    }

    const needle = q.toLowerCase();
    const matches = loadAllEpisodes(feedUrlList()).filter(function (ep) {
        return ep.title.toLowerCase().indexOf(needle) !== -1 ||
            ep.feed.title.toLowerCase().indexOf(needle) !== -1;
    });
    return episodesPager(matches, offset, { kind: "search", query: q });
};

source.getSearchChannelContentsCapabilities = function () {
    return {
        types: [Type.Feed.Mixed],
        sorts: [Type.Order.Chronological],
        filters: []
    };
};

source.searchChannels = function (query, continuationToken) {
    const q = (query || "").trim();
    const urls = looksLikeUrl(q) ? [q] : feedUrlList();
    const channels = [];
    urls.forEach(function (url) {
        try {
            const feed = getFeed(url);
            if (looksLikeUrl(q) || feed.title.toLowerCase().indexOf(q.toLowerCase()) !== -1) {
                channels.push(toAuthorLink(feed));
            }
        } catch (e) {
            log("searchChannels: " + url + ": " + e);
        }
    });
    return new ChannelPager(channels, false, {});
};

// ---------------------------------------------------------------- channels

source.isChannelUrl = function (url) {
    if (!url || url.indexOf(EP_MARK) !== -1) return false;
    if (feedListCache && feedListCache.indexOf(url) !== -1) return true;
    return /^https?:\/\//i.test(url) &&
        /(\.rss(\?|$)|\.xml(\?|$)|\/rss(\/|\?|$)|\/feed(\/|\.xml|\?|$)|feeds?\.|\/podcasts?\/|rss\.)/i.test(url);
};

source.getChannel = function (url) {
    const feed = getFeed(url);
    return new PlatformChannel({
        id: new PlatformID(PLATFORM, feed.url, PLUGIN_ID),
        name: feed.title,
        thumbnail: feed.image,
        banner: null,
        subscribers: -1,
        description: feed.description,
        url: feed.url,
        urlAlternatives: [feed.url],
        links: feed.link ? { Website: feed.link } : {}
    });
};

source.getChannelCapabilities = function () {
    return {
        types: [Type.Feed.Mixed],
        sorts: [Type.Order.Chronological],
        filters: []
    };
};

source.getChannelContents = function (url, type, order, filters, continuationToken) {
    const offset = continuationToken ? parseInt(continuationToken, 10) || 0 : 0;
    return episodesPager(feedEpisodes(url), offset, { kind: "channel", url: url });
};

// ---------------------------------------------------------------- episodes

source.isContentDetailsUrl = function (url) {
    return !!url && url.indexOf(EP_MARK) !== -1;
};

source.getContentDetails = function (url) {
    const split = splitEpisodeUrl(url);
    const feed = getFeed(split.feedUrl);
    const ep = feed.episodes.find(function (e) { return e.id === split.episodeId; });
    if (!ep) throw new ScriptException("Episode not found in feed: " + split.feedUrl);

    const audio = new AudioUrlSource({
        name: ep.mime || "audio",
        url: ep.enclosureUrl,
        duration: ep.duration,
        container: ep.mime || "audio/mpeg",
        codec: codecFor(ep.mime),
        bitrate: ep.bitrate
    });

    return new PlatformVideoDetails({
        id: new PlatformID(PLATFORM, ep.id, PLUGIN_ID),
        name: ep.title,
        thumbnails: thumbs(ep.image || feed.image),
        author: toAuthorLink(feed),
        datetime: ep.published,
        duration: ep.duration,
        viewCount: -1,
        url: ep.url,
        shareUrl: ep.link || ep.url,
        isLive: false,
        description: ep.description,
        video: new UnMuxVideoSourceDescriptor([], [audio]),
        rating: new RatingLikes(0),
        subtitles: []
    });
};

// ---------------------------------------------------------------- pagers

class PodcastVideoPager extends VideoPager {
    constructor(results, hasMore, context) {
        super(results, hasMore, context);
    }

    nextPage() {
        const ctx = this.context;
        const token = String(ctx.nextOffset);
        if (ctx.kind === "home") return source.getHome(token);
        if (ctx.kind === "channel") return source.getChannelContents(ctx.url, null, null, null, token);
        return source.search(ctx.query, null, null, null, token);
    }
}

function episodesPager(episodes, offset, ctx) {
    const slice = episodes.slice(offset, offset + PAGE_SIZE);
    const hasMore = offset + PAGE_SIZE < episodes.length;
    ctx.nextOffset = offset + PAGE_SIZE;
    return new PodcastVideoPager(slice.map(toPlatformVideo), hasMore, ctx);
}

// ---------------------------------------------------------------- mapping

function toAuthorLink(feed) {
    return new PlatformAuthorLink(
        new PlatformID(PLATFORM, feed.url, PLUGIN_ID),
        feed.title,
        feed.url,
        feed.image
    );
}

function toPlatformVideo(ep) {
    return new PlatformVideo({
        id: new PlatformID(PLATFORM, ep.id, PLUGIN_ID),
        name: ep.title,
        thumbnails: thumbs(ep.image || ep.feed.image),
        author: toAuthorLink(ep.feed),
        datetime: ep.published,
        duration: ep.duration,
        viewCount: -1,
        url: ep.url,
        isLive: false
    });
}

function thumbs(url) {
    return new Thumbnails(url ? [new Thumbnail(url, 0)] : []);
}

function codecFor(mime) {
    if (!mime) return "mp3";
    if (mime.indexOf("mp4") !== -1 || mime.indexOf("aac") !== -1 || mime.indexOf("m4a") !== -1) return "aac";
    if (mime.indexOf("ogg") !== -1 || mime.indexOf("opus") !== -1) return "opus";
    return "mp3";
}

// ---------------------------------------------------------------- feeds

function loadAllEpisodes(urls) {
    let all = [];
    urls.forEach(function (url) {
        try {
            all = all.concat(feedEpisodes(url));
        } catch (e) {
            log("Failed to load feed " + url + ": " + e);
        }
    });
    all.sort(function (a, b) { return b.published - a.published; });
    return all;
}

function feedEpisodes(url) {
    const feed = getFeed(url);
    return feed.episodes.slice().sort(function (a, b) { return b.published - a.published; });
}

function getFeed(url) {
    const now = Date.now();
    const cached = feedCache[url];
    if (cached && now - cached.time < CACHE_TTL_MS) return cached.feed;

    const resp = http.GET(url, {
        "User-Agent": "Mozilla/5.0 (Grayjay Podcast RSS plugin)",
        "Accept": "application/rss+xml, application/xml, text/xml, */*"
    }, false);
    if (!resp.isOk) throw new ScriptException("Feed request failed (" + resp.code + "): " + url);

    const feed = parseFeed(resp.body, url);
    feedCache[url] = { time: now, feed: feed };
    return feed;
}

function parseFeed(xml, feedUrl) {
    const itemRe = /<item[\s>][\s\S]*?<\/item>/gi;
    const itemBlocks = xml.match(itemRe) || [];
    const header = xml
        .replace(itemRe, "")
        .replace(/<image[\s>][\s\S]*?<\/image>/gi, "");

    const feed = {
        url: feedUrl,
        title: tagText(header, "title") || feedUrl,
        description: htmlToText(tagText(header, "description") || tagText(header, "itunes:summary")),
        link: tagText(header, "link"),
        image: tagAttr(header, "itunes:image", "href") ||
            tagText(xml.match(/<image[\s>][\s\S]*?<\/image>/i) ? xml.match(/<image[\s>][\s\S]*?<\/image>/i)[0] : "", "url") ||
            "",
        episodes: []
    };

    itemBlocks.forEach(function (block) {
        const enclosureUrl = tagAttr(block, "enclosure", "url");
        if (!enclosureUrl) return; // not an audio/video episode

        const mime = tagAttr(block, "enclosure", "type");
        const length = parseInt(tagAttr(block, "enclosure", "length"), 10) || 0;
        const id = tagText(block, "guid") || enclosureUrl;
        const duration = parseDuration(tagText(block, "itunes:duration"));
        const published = parseDate(tagText(block, "pubDate"));

        feed.episodes.push({
            id: id,
            title: tagText(block, "title") || "Untitled episode",
            description: htmlToText(
                tagText(block, "content:encoded") || tagText(block, "description") || tagText(block, "itunes:summary")
            ),
            link: tagText(block, "link"),
            image: tagAttr(block, "itunes:image", "href"),
            enclosureUrl: enclosureUrl,
            mime: mime,
            bitrate: duration > 0 && length > 0 ? Math.round((length * 8) / duration) : 0,
            duration: duration,
            published: published,
            url: feedUrl.split("#")[0] + EP_MARK + encodeURIComponent(id),
            feed: feed
        });
    });

    return feed;
}

// ---------------------------------------------------------------- xml helpers

function tagText(block, name) {
    const re = new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i");
    const m = re.exec(block);
    return m ? decodeEntities(unwrapCdata(m[1])).trim() : "";
}

function tagAttr(block, name, attr) {
    const tagRe = new RegExp("<" + name + "(\\s[^>]*?)?/?>", "i");
    const tm = tagRe.exec(block);
    if (!tm || !tm[1]) return "";
    const attrRe = new RegExp("(?:^|\\s)" + attr + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
    const am = attrRe.exec(tm[1]);
    if (!am) return "";
    return decodeEntities(am[1] !== undefined ? am[1] : am[2]).trim();
}

function unwrapCdata(s) {
    const m = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(s);
    return m ? m[1] : s;
}

function decodeEntities(s) {
    return s
        .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
        .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(parseInt(d, 10)); })
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
}

function htmlToText(s) {
    if (!s) return "";
    return decodeEntities(
        s.replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/p>/gi, "\n\n")
            .replace(/<li[^>]*>/gi, "- ")
            .replace(/<\/li>/gi, "\n")
            .replace(/<[^>]+>/g, "")
    ).replace(/\n{3,}/g, "\n\n").trim();
}

function parseDuration(s) {
    if (!s) return 0;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const parts = s.split(":").map(function (p) { return parseFloat(p) || 0; });
    let total = 0;
    parts.forEach(function (p) { total = total * 60 + p; });
    return Math.round(total);
}

function parseDate(s) {
    const t = Date.parse(s);
    return isNaN(t) ? 0 : Math.floor(t / 1000);
}

// ---------------------------------------------------------------- url helpers

function parseUrlList(value) {
    if (!value) return [];
    return String(value)
        .split(/[\s,]+/)
        .map(function (u) { return u.trim(); })
        .filter(function (u) { return /^https?:\/\//i.test(u); });
}

function looksLikeUrl(s) {
    return /^https?:\/\/\S+$/i.test(s);
}

function splitEpisodeUrl(url) {
    const i = url.indexOf(EP_MARK);
    return {
        feedUrl: url.slice(0, i),
        episodeId: decodeURIComponent(url.slice(i + EP_MARK.length))
    };
}
