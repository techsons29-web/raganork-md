const { Module, UserError = Error } = require("../main");
const axios = require("axios");
const ui = require("../core/ui");

const SPOTIFY_API = "https://api-partner.spotify.com/pathfinder/v1/query";
const DOWNLOADER_API = "https://spotidown.org/wp-json/test-spotify-downloader/v1/download";
const SPOTIFY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SEARCH_HASH = "fcad5a3e0d5af727fb76966f06971c19cfa2275e6ff7671196753e008611873c";
let cachedSession = null;
let sessionExpiry = 0;

const jsonSafe = (raw) => {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
};

const decodeEntities = (text) =>
  String(text || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

const mergeCookies = (oldCookies, incoming) => {
  const jar = new Map();

  for (const source of [oldCookies, incoming]) {
    const list = Array.isArray(source) ? source : source ? [source] : [];

    for (const entry of list) {
      const pair = String(entry).split(";")[0];
      const i = pair.indexOf("=");

      if (i > 0) {
        jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    }
  }

  return [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
};

const tokenFromHtml = (html) => {
  const next = html.match(
    /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i
  );

  if (next) {
    const data = jsonSafe(decodeEntities(next[1]));
    const token = data?.props?.pageProps?.state?.settings?.session?.accessToken;
    if (token) return token;
  }

  const inline = html.match(/"accessToken"\s*:\s*"([A-Za-z0-9._-]{20,})"/);
  return (inline && inline[1]) || null;
};

const clientIdFromHtml = (html) => {
  const next = html.match(
    /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i
  );

  if (next) {
    const data = jsonSafe(decodeEntities(next[1]));
    const id =
      data?.props?.pageProps?.state?.settings?.clientId ||
      data?.props?.pageProps?.state?.config?.clientId;

    if (id) return id;
  }

  const match =
    html.match(/"clientId"\s*:\s*"([a-f0-9]{32})"/i) ||
    html.match(/client_id=([a-f0-9]{32})/i);

  return (match && match[1]) || null;
};

const getSession = async (force = false) => {
  if (!force && cachedSession && sessionExpiry > Date.now()) {
    return cachedSession;
  }

  let cookie = "";
  let accessToken = null;
  let clientId = null;

  const pageUrls = [
    "https://open.spotify.com/embed/track/7qiZfU4dY1lWllzX7mPBI3",
    "https://open.spotify.com/",
  ];

  for (const pageUrl of pageUrls) {
    try {
      const res = await axios.get(pageUrl, {
        headers: {
          "User-Agent": SPOTIFY_UA,
          Accept: "text/html,application/xhtml+xml,*/*",
          "Accept-Language": "en-US,en;q=0.9",
        },
        timeout: 12000,
        validateStatus: () => true,
      });

      cookie = mergeCookies(cookie, res.headers["set-cookie"]);
      const html = typeof res.data === "string" ? res.data : "";

      accessToken ||= tokenFromHtml(html);
      clientId ||= clientIdFromHtml(html);

      if (accessToken) break;
    } catch (_) {}
  }

  if (!accessToken) {
    const tokenEndpoints = [
      "https://open.spotify.com/api/token?reason=init&productType=web-player",
      "https://open.spotify.com/get_access_token?reason=transport&productType=web-player",
      "https://open.spotifycdn.com/api/token",
    ];

    for (const endpoint of tokenEndpoints) {
      try {
        const res = await axios.get(endpoint, {
          headers: {
            "User-Agent": SPOTIFY_UA,
            Accept: "application/json, text/plain, */*",
            Referer: "https://open.spotify.com/",
            Origin: "https://open.spotify.com",
            ...(cookie ? { Cookie: cookie } : {}),
          },
          timeout: 10000,
          validateStatus: () => true,
        });

        cookie = mergeCookies(cookie, res.headers["set-cookie"]);
        const body = jsonSafe(res.data);

        accessToken ||= body?.accessToken || null;
        clientId ||= body?.clientId || null;

        if (accessToken) break;
      } catch (_) {}
    }
  }

  if (!accessToken) {
    throw new Error("Spotify web session did not provide an access token");
  }

  let clientToken = null;

  if (clientId) {
    try {
      const res = await axios.post(
        "https://clienttoken.spotify.com/v1/clienttoken",
        {
          client_data: {
            client_version: "1.2.50.0",
            client_id: clientId,
            js_sdk_data: {
              device_brand: "unknown",
              device_model: "unknown",
              os: "windows",
              os_version: "NT 10.0",
              device_id: "00000000-0000-4000-8000-000000000000",
              device_type: "computer",
            },
          },
        },
        {
          headers: {
            "User-Agent": SPOTIFY_UA,
            Accept: "application/json",
            "Content-Type": "application/json",
            Origin: "https://open.spotify.com",
            Referer: "https://open.spotify.com/",
          },
          timeout: 10000,
          validateStatus: () => true,
        }
      );

      clientToken = jsonSafe(res.data)?.granted_token?.token || null;
    } catch (_) {}
  }

  cachedSession = { accessToken, clientToken, cookie };
  sessionExpiry = Date.now() + 45 * 60 * 1000;

  return cachedSession;
};

const coverFrom = (sources) => {
  if (!Array.isArray(sources) || !sources.length) return null;

  return (
    [...sources].sort(
      (a, b) =>
        (Number(b.width || b.height) || 0) -
        (Number(a.width || a.height) || 0)
    )[0]?.url || null
  );
};

const normalize = (node) => {
  if (!node || typeof node !== "object") return null;

  const data = node.data && typeof node.data === "object" ? node.data : node;
  const uri =
    typeof data.uri === "string"
      ? data.uri
      : typeof node.uri === "string"
        ? node.uri
        : "";
  const name =
    typeof data.name === "string"
      ? data.name
      : typeof node.name === "string"
        ? node.name
        : "";

  if (!uri.startsWith("spotify:") || !name) return null;

  const type =
    data.__typename ||
    node.__typename ||
    uri.split(":")[1] ||
    "item";

  let artists = [];

  if (Array.isArray(data.artists?.items)) {
    artists = data.artists.items
      .map((artist) => artist?.profile?.name || artist?.name)
      .filter(Boolean);
  } else if (Array.isArray(data.artists)) {
    artists = data.artists.map((artist) => artist?.name).filter(Boolean);
  }

  const cover = coverFrom(
    data.albumOfTrack?.coverArt?.sources ||
      data.coverArt?.sources ||
      data.visuals?.avatarImage?.sources
  );

  const parts = uri.split(":");
  const id = parts[2] || "";
  const segment = parts[1] || "track";

  return {
    type: String(type).toLowerCase(),
    id,
    name,
    artists,
    uri,
    url: id ? `https://open.spotify.com/${segment}/${id}` : "",
    cover,
  };
};

const searchSpotify = async (query) => {
  if (!query.trim()) throw new Error("Enter a search phrase");

  const session = await getSession();
  const variables = {
    searchTerm: query.trim(),
    offset: 0,
    limit: 10,
    numberOfTopResults: 10,
    includeAudiobooks: false,
    includeArtistHasConcertsField: false,
    includePreReleases: false,
    includeLocalConcertsField: false,
  };
  const extensions = {
    persistedQuery: {
      version: 1,
      sha256Hash: SEARCH_HASH,
    },
  };

  const headers = {
    "User-Agent": SPOTIFY_UA,
    Accept: "application/json",
    "Content-Type": "application/json;charset=UTF-8",
    Authorization: `Bearer ${session.accessToken}`,
    "app-platform": "WebPlayer",
    "spotify-app-version": "1.2.50.0",
    Origin: "https://open.spotify.com",
    Referer: "https://open.spotify.com/",
    ...(session.clientToken ? { "client-token": session.clientToken } : {}),
    ...(session.cookie ? { Cookie: session.cookie } : {}),
  };

  let response = await axios.post(
    SPOTIFY_API,
    { operationName: "searchDesktop", variables, extensions },
    { headers, timeout: 15000, validateStatus: () => true }
  );

  if (
    response.status < 200 ||
    response.status >= 300 ||
    !jsonSafe(response.data)?.data
  ) {
    const url =
      `${SPOTIFY_API}?operationName=searchDesktop` +
      `&variables=${encodeURIComponent(JSON.stringify(variables))}` +
      `&extensions=${encodeURIComponent(JSON.stringify(extensions))}`;

    response = await axios.get(url, {
      headers,
      timeout: 15000,
      validateStatus: () => true,
    });
  }

  let payload = jsonSafe(response.data);

  if (response.status === 401 || response.status === 403) {
    cachedSession = null;
    const fresh = await getSession(true);
    headers.Authorization = `Bearer ${fresh.accessToken}`;

    if (fresh.clientToken) {
      headers["client-token"] = fresh.clientToken;
    }

    response = await axios.post(
      SPOTIFY_API,
      { operationName: "searchDesktop", variables, extensions },
      { headers, timeout: 15000, validateStatus: () => true }
    );

    payload = jsonSafe(response.data);
  }

  if (response.status < 200 || response.status >= 300 || !payload?.data) {
    throw new Error(`Spotify search failed (HTTP ${response.status})`);
  }

  const search = payload.data.searchV2 || {};
  const items = [];
  const seen = new Set();

  const push = (node) => {
    if (items.length >= 10) return;

    const item = normalize(node?.item || node);
    if (item && !seen.has(item.uri)) {
      seen.add(item.uri);
      items.push(item);
    }
  };

  for (const entry of search.topResultsV2?.itemsV2 || []) {
    push(entry);
  }

  for (const bucket of [
    "tracksV2",
    "artists",
    "albumsV2",
    "playlists",
    "episodes",
    "podcasts",
  ]) {
    for (const entry of search[bucket]?.items || []) {
      push(entry);
    }
  }

  if (!items.length) {
    throw new Error("Spotify returned no results for that search");
  }

  return items;
};

const isSpotifyTrackUrl = (value) => {
  try {
    const url = new URL(value);
    return (
      (url.hostname === "open.spotify.com" ||
        url.hostname.endsWith(".spotify.com")) &&
      /\/track\/[A-Za-z0-9]+/.test(url.pathname)
    );
  } catch (_) {
    return false;
  }
};

const trackUrlFrom = (value) => {
  const match = value.match(/track\/([A-Za-z0-9]+)/);
  if (!match) return null;
  return `https://open.spotify.com/track/${match[1]}`;
};

const getAudio = async (trackUrl) => {
  const response = await axios.post(
    DOWNLOADER_API,
    { spotify_url: trackUrl },
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, application/octet-stream, */*",
        Origin: "https://spotidown.org",
        Referer: "https://spotidown.org/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
      responseType: "arraybuffer",
      timeout: 45000,
      validateStatus: () => true,
    }
  );

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Downloader failed (HTTP ${response.status})`);
  }

  const raw = Buffer.from(response.data || []);
  const mime = String(
    response.headers["content-type"] || "application/octet-stream"
  )
    .split(";")[0]
    .trim();

  if (/json|text\//i.test(mime)) {
    const data = jsonSafe(raw.toString("utf8"));
    const candidate =
      data?.url ||
      data?.download_url ||
      data?.downloadUrl ||
      data?.stream_url ||
      data?.link;

    if (!candidate) {
      throw new Error(
        data?.message || data?.error || "Downloader did not return an audio link"
      );
    }

    const mediaUrl = new URL(candidate);
    if (mediaUrl.protocol !== "https:") {
      throw new Error("Downloader returned an invalid audio link");
    }

    const media = await axios.get(mediaUrl.href, {
      responseType: "arraybuffer",
      timeout: 60000,
      maxContentLength: 20 * 1024 * 1024,
    });

    return {
      buffer: Buffer.from(media.data),
      mime: String(media.headers["content-type"] || mime)
        .split(";")[0]
        .trim(),
    };
  }

  if (!mime.startsWith("audio/") && mime !== "application/octet-stream") {
    throw new Error(`Downloader returned unexpected content type: ${mime}`);
  }

  if (raw.length > 20 * 1024 * 1024) {
    throw new Error("Audio is too large to send (20 MB limit)");
  }
  if (!raw.length) throw new Error("Downloader returned empty audio");

  return { buffer: raw, mime };
};

const itemText = (item, index) =>
  `${index + 1}. *${item.name}*` +
  `${item.artists.length ? ` — ${item.artists.join(", ")}` : ""}` +
  `\n${item.type} · ${item.url}`;

const HELP =
  "*Spotify tools*\n" +
  ".spotdl search <query> — find Spotify tracks and other items\n" +
  ".spotdl play <query> — download/send the first matching track\n" +
  ".spotdl download <track URL> — download/send a Spotify track\n" +
  ".spotdl <link> — same as download, no verb needed";

// a tap comes back as command text, so every id below is typeable by hand too
const isTrackItem = (item) => /\/track\//.test(item.url || "");

async function sendMenuButtons(message) {
  return await message.sendButtons({
    header: "Spotify",
    body: "Search a track by name, or paste a Spotify track link.",
    footer: "One command, both jobs",
    text:
      `Search by name: ${ui.cmd("spotdl", "search")}\n` +
      `Download a link: ${ui.cmd("spotdl", "link")}`,
    buttons: [
      { text: "Search by name", id: ui.cmd("spotdl", "search") },
      { text: "Download a link", id: ui.cmd("spotdl", "link") },
    ],
  });
}

// a quick reply cannot collect text, so the prompt hands the shape back
async function sendPrompt(message, kind) {
  await message.sendReply(
    kind === "link"
      ? `Send a track link like this:\n${ui.cmd("spotdl", "download")} https://open.spotify.com/track/xxxxxxxxxxxxxxxxxxxxxx\n\nOr ${ui.cmd("spotdl", "search")} to search by name.`
      : `Send the track name like this:\n${ui.cmd("spotdl", "search")} Lean On\n\nOr ${ui.cmd("spotdl", "link")} to paste a link.`
  );
}

async function sendResultList(message, query, items) {
  const rows = items.filter(isTrackItem).map((item) => ({
    title: item.name,
    description: item.artists.join(", ") || "track",
    id: ui.cmd("spotdl", "audio", item.url, "|", item.name),
  }));

  const sections = [];
  if (rows.length) sections.push({ title: "Tracks", rows });
  sections.push({
    title: "More",
    rows: [
      {
        title: "Download from a link",
        description: "paste a Spotify track URL",
        id: ui.cmd("spotdl", "link"),
      },
    ],
  });

  return await message.sendList({
    header: "Spotify",
    body: `Pick a track for *${query}*`,
    footer: rows.length ? "Tap a track to get the audio" : "Only artists/albums in these results",
    button: "Choose a track",
    text: `*Spotify results for: ${query}*\n\n${items.map(itemText).join("\n\n")}`,
    sections,
  });
}

// every route to a track ends here: a pasted link, a picked result, or "download"
async function sendDownloadButton(message, trackUrl, name) {
  return await message.sendButtons({
    header: "Spotify",
    body: `${name ? `*${name}*\n` : ""}${trackUrl}\n\nTap Download to get the audio.`,
    footer: "Download, or send it as a file",
    text: `Download: ${ui.cmd("spotdl", "audio", trackUrl)}\nSend as file: ${ui.cmd("spotdl", "file", trackUrl)}`,
    buttons: [
      { text: "Download", id: ui.cmd("spotdl", "audio", trackUrl) },
      { text: "Send as file", id: ui.cmd("spotdl", "file", trackUrl) },
      { text: "Search instead", id: ui.cmd("spotdl", "search") },
    ],
  });
}

const extensionFor = (mime) => {
  if (/mpeg|mp3/i.test(mime)) return "mp3";
  if (/mp4|m4a|aac/i.test(mime)) return "m4a";
  if (/ogg|opus/i.test(mime)) return "ogg";
  if (/wav/i.test(mime)) return "wav";
  return "bin";
};

Module(
  {
    pattern: "spotdl ?(.*)",
    desc: "Search Spotify and send audio for a selected track",
    usage:
      ".spotdl search Lean On | .spotdl play Lean On | .spotdl download <Spotify track URL>",
    use: "download",
  },
  async (message, match) => {
    const input = (match[1] || "").trim();
    const buttonsOn = ui.enabled();

    if (!input) {
      if (buttonsOn) return await sendMenuButtons(message);
      return await message.sendReply(HELP);
    }

    const [actionRaw, ...words] = input.split(/\s+/);

    // ".spotdl <link>" on its own is the download route, so no verb is needed.
    // Accepts https://open.spotify.com/track/ID, the same link with no scheme or
    // with ?si= tracking, and the spotify:track:ID uri form.
    const bareInput = input.trim();
    const uriId = bareInput.match(/^spotify:track:([A-Za-z0-9]+)$/i)?.[1];
    const looksLikeLink =
      !/\s/.test(bareInput) && (/spotify\.com\//i.test(bareInput) || Boolean(uriId));
    const bareTrackUrl = uriId
      ? `https://open.spotify.com/track/${uriId}`
      : looksLikeLink
        ? trackUrlFrom(bareInput) || (isSpotifyTrackUrl(bareInput) ? bareInput : null)
        : null;

    const action = bareTrackUrl ? "download" : actionRaw.toLowerCase();
    const value = bareTrackUrl || words.join(" ").trim();

    if (action === "link") return await sendPrompt(message, "link");
    if (action === "menu") return buttonsOn ? await sendMenuButtons(message) : await message.sendReply(HELP);
    if (action === "search" && !value && buttonsOn) return await sendPrompt(message, "query");

    if (action === "search") {
      if (!value) {
        throw new UserError("Add a search phrase: .spotdl search Lean On");
      }

      let items;
      try {
        items = await searchSpotify(value);
      } catch (e) {
        throw new UserError(
          `Spotify search failed: ${String(e.message || "Try again").slice(0, 150)}`
        );
      }

      if (buttonsOn) return await sendResultList(message, value, items);

      return await message.sendReply(
        `*Spotify results for: ${value}*\n\n${items.map(itemText).join("\n\n")}`
      );
    }

    let trackUrl;
    let track = null;

    if (action === "download" || action === "audio" || action === "file") {
      // a search row sends "<url> | <title>" so the link note can name the song
      const [rawTarget, ...nameParts] = value.split("|");
      const target = rawTarget.trim();
      const givenName = nameParts.join("|").trim();

      trackUrl = trackUrlFrom(target) || (isSpotifyTrackUrl(target) ? target : null);

      if (!trackUrl || !isSpotifyTrackUrl(trackUrl)) {
        throw new UserError(
          "Use a Spotify track link: .spotdl download https://open.spotify.com/track/..."
        );
      }

      // the bare link asks how to send it; the audio/file ids are the answer
      if (action === "download" && buttonsOn) {
        return await sendDownloadButton(message, trackUrl, null);
      }

      track = { name: givenName || "Spotify track", artists: [], url: trackUrl };
    } else if (action === "play") {
      if (!value) {
        throw new UserError("Add a search phrase: .spotdl play Lean On");
      }

      try {
        const items = await searchSpotify(value);
        track = items.find(
          (item) => item.type.includes("track") || /\/track\//.test(item.url)
        );

        if (!track) throw new Error("No track found in those results");
        trackUrl = track.url;
      } catch (e) {
        throw new UserError(
          `Could not find a track: ${String(e.message || "Try another search").slice(0, 150)}`
        );
      }
    } else {
      return buttonsOn ? await sendMenuButtons(message) : await message.sendReply(HELP);
    }

    const pending = await message.sendReply(`_Getting audio: ${track.name}_`);

    try {
      const audio = await getAudio(trackUrl);

      try {
        await message.client.sendMessage(message.jid, { delete: pending.key });
      } catch (_) {}

      const extension = extensionFor(audio.mime);
      const credit = track.artists.length ? `${track.name} — ${track.artists.join(", ")}` : track.name;
      const named = track.name && track.name !== "Spotify track";
      // audio messages carry no caption, so the link rides along in the message after it
      const linkNote = named ? `_${credit}_\n${trackUrl}` : trackUrl;

      if (action === "file") {
        await message.sendReply(audio.buffer, "document", {
          fileName: `${track.name}.${extension}`,
          mimetype: audio.mime,
          caption: linkNote,
        });
      } else {
        await message.sendReply(audio.buffer, "audio", {
          ptt: false,
          mimetype: audio.mime,
          fileName: `${track.name}.${extension}`,
        });
        await message.send(linkNote);
      }
    } catch (e) {
      try {
        await message.client.sendMessage(message.jid, { delete: pending.key });
      } catch (_) {}

      throw new UserError(
        `Spotify audio could not be retrieved: ${String(e.message || "Try again later").slice(0, 160)}`
      );
    }
  }
);
