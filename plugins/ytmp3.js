// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under version 3 of the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

// .ytmp3 - search YouTube (or take a link) and send the audio as MP3.
// Two scraping backends (savetube, ytmp3.ing) so one dead host cannot break it.
// Ported from an ESM module that used crypto-js + tough-cookie; both are gone
// here in favour of node:crypto and plain axios.

const crypto = require("node:crypto");
const axios = require("axios");
const { Module, UserError } = require("../main");
const { helpPrefix } = require("../core/plugins/registry");
const ui = require("../core/ui");

const SAVETUBE_KEY = "C5D58EF67A7584E4A29F6C35BBC4EB12";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const API_TIMEOUT_MS = 45000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
// WhatsApp plays audio up to 16 MB inline; bigger files go out as a document
const INLINE_AUDIO_BYTES = 15 * 1024 * 1024;

const http = axios.create({
  timeout: API_TIMEOUT_MS,
  maxRedirects: 5,
  headers: { accept: "*/*", "user-agent": USER_AGENT },
});

const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

function safeFileName(title) {
  const base = String(title || "audio")
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return base || `audio-${Date.now()}`;
}

const watchUrlOf = (video) =>
  video?.url || (video?.id ? `https://www.youtube.com/watch?v=${video.id}` : "");

// youtube-sr hands back "3:20", the Innertube engine hands back milliseconds
function durationOf(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return String(value || "");
  const seconds = Math.round(value > 86400 ? value / 1000 : value);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const sec = seconds % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

// savetube sends base64(iv + AES-128-CBC(json)); crypto-js -> node:crypto
function decryptSavetube(payload) {
  const raw = Buffer.from(String(payload || ""), "base64");
  if (raw.length <= 32) throw new Error("savetube sent a truncated payload");
  const decipher = crypto.createDecipheriv(
    "aes-128-cbc",
    Buffer.from(SAVETUBE_KEY, "hex"),
    raw.subarray(0, 16)
  );
  const plain = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}

// ytmp3.ing usually base64s the link but has returned it raw before
function decodeMaybeBase64(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
  return /^https?:\/\//i.test(decoded) ? decoded : null;
}

async function savetube(url, quality = "128") {
  const cdn = (await http.get("https://media.savetube.vip/api/random-cdn")).data?.cdn;
  if (!cdn) throw new Error("no CDN was returned");

  const info = (await http.post(`https://${cdn}/v2/info`, { url })).data;
  if (!info?.status || !info?.data) throw new Error(info?.message || "info request refused");

  const meta = decryptSavetube(info.data);
  const dl = (
    await http.post(`https://${cdn}/download`, { downloadType: "audio", quality, key: meta.key })
  ).data;

  const downloadUrl = dl?.data?.downloadUrl;
  if (!downloadUrl) throw new Error(dl?.message || "no download link returned");

  return { downloadUrl, title: meta.title, thumbnail: meta.thumbnail, backend: "savetube" };
}

async function ytmp3ing(url) {
  const home = await http.get("https://ytmp3.ing/", { validateStatus: () => true });
  const cookie = (home.headers?.["set-cookie"] || []).map((c) => c.split(";")[0]).join("; ");
  const html = String(home.data || "");
  const csrf =
    html.match(/name="csrfmiddlewaretoken"[^>]*value="([^"]+)"/)?.[1] ||
    html.match(/value="([^"]+)"/)?.[1];
  if (!csrf) throw new Error("no CSRF token on the page");

  // every marker needs its leading "--"; the closing one is "--boundary--"
  const boundary = `----WebKitFormBoundary${crypto.randomBytes(8).toString("hex")}`;
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="csrfmiddlewaretoken"\r\n\r\n${csrf}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="url"\r\n\r\n${url}\r\n` +
      `--${boundary}--\r\n`
  );

  const res = await http.post("https://ytmp3.ing/audio", body, {
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "x-csrftoken": csrf,
      origin: "https://ytmp3.ing",
      referer: "https://ytmp3.ing/",
      ...(cookie ? { cookie } : {}),
    },
  });

  const data = res.data || {};
  const downloadUrl = decodeMaybeBase64(data.url);
  if (!downloadUrl) throw new Error(data.message || "no download link returned");

  return { downloadUrl, title: data.filename, thumbnail: null, backend: "ytmp3.ing" };
}

const BACKENDS = [
  { name: "savetube", run: savetube },
  { name: "ytmp3.ing", run: ytmp3ing },
];

async function resolveAudio(videoUrl, quality) {
  const failures = [];
  for (const backend of BACKENDS) {
    try {
      return await backend.run(videoUrl, quality);
    } catch (error) {
      const detail = String(error?.message || error).slice(0, 160);
      failures.push(`${backend.name}: ${detail}`);
      console.error(`[ytmp3] ${backend.name} failed: ${detail}`);
    }
  }
  throw new UserError(`Every backend failed.\n${failures.map((f) => `› ${f}`).join("\n")}`);
}

async function fetchAudio(downloadUrl) {
  let response;
  try {
    response = await http.get(downloadUrl, {
      responseType: "arraybuffer",
      timeout: DOWNLOAD_TIMEOUT_MS,
      maxContentLength: MAX_AUDIO_BYTES,
    });
  } catch (error) {
    throw new UserError(`Could not download the audio: ${error.message}`);
  }
  const buffer = Buffer.from(response.data);
  if (!buffer.length) throw new UserError("The backend returned an empty file.");
  if (buffer.length > MAX_AUDIO_BYTES) throw new UserError(`The audio is ${mb(buffer.length)} MB, too large to send.`);
  return buffer;
}

// bare .ytmp3 offers both routes the plugin supports as buttons
async function sendMenuButtons(message) {
  return await message.sendButtons({
    header: "YouTube MP3",
    body: "Search a song by name, or paste a YouTube link.",
    footer: "One command, both jobs",
    text: `Search by name: ${ui.cmd("ytmp3", "search")}\nDownload a link: ${ui.cmd("ytmp3", "link")}`,
    buttons: [
      { text: "Search by name", id: ui.cmd("ytmp3", "search") },
      { text: "Download a link", id: ui.cmd("ytmp3", "link") },
    ],
  });
}

// the two prompt messages; a quick reply cannot collect text, so they hand back the shape
async function sendPrompt(message, kind) {
  await message.sendReply(
    kind === "link"
      ? `Send a link like this:\n${ui.cmd("ytmp3")} https://youtu.be/xxxxxxxxxxx\n\nOr ${ui.cmd("ytmp3", "search")} to search by name.`
      : `Send the song name like this:\n${ui.cmd("ytmp3")} semenjana soegi bornean\n\nOr ${ui.cmd("ytmp3", "link")} to download a link.`
  );
}

// tap targets are real commands, so a row press just re-enters this plugin
async function sendResultList(message, query, searchYoutube) {
  const results = (await searchYoutube(query, 8)) || [];
  if (!results.length) throw new UserError(`Nothing found for "${query}".`);

  return await message.sendList({
    header: "YouTube",
    body: `Pick a track for *${query}*`,
    footer: "Tap a result to get the MP3",
    button: "Choose a track",
    text:
      `_Results for *${query}*_\n\n` +
      results
        .map((video, index) => {
          const time = durationOf(video.duration);
          return `${index + 1}. ${video.title || "Untitled"}${time ? ` [${time}]` : ""}`;
        })
        .join("\n") +
      `\n\n_Send ${ui.cmd("ytmp3", "audio", "<link>")} to download._`,
    sections: [
      {
        title: "Results",
        rows: results.map((video) => ({
          title: video.title || "Untitled",
          description:
            [durationOf(video.duration), video.channel?.name].filter(Boolean).join(" · ") || "audio",
          id: ui.cmd("ytmp3", "audio", watchUrlOf(video)),
        })),
      },
      {
        title: "More",
        rows: [
          {
            title: "Download from a link",
            description: "paste a YouTube URL instead",
            id: ui.cmd("ytmp3", "link"),
          },
        ],
      },
    ],
  });
}

async function sendLinkButtons(message, url) {
  return await message.sendButtons({
    header: "YouTube",
    body: `How should I send this track?\n${url}`,
    footer: "Tap an option",
    text: `Send as MP3: ${ui.cmd("ytmp3", "audio", url)}\nSend as a file: ${ui.cmd("ytmp3", "file", url)}`,
    buttons: [
      { text: "Send MP3", id: ui.cmd("ytmp3", "audio", url) },
      { text: "Send as file", id: ui.cmd("ytmp3", "file", url) },
      { text: "Search instead", id: ui.cmd("ytmp3", "search") },
    ],
  });
}

Module(
  {
    pattern: "ytmp3 ?(.*)",
    desc: "Search YouTube (or take a link) and send the audio as MP3",
    usage: "ytmp3 <song name or YouTube link>",
  },
  async (message, match) => {
    const input = String(match?.[1] || "").trim();
    const prefix = helpPrefix();
    const buttonsOn = ui.enabled();

    // bare command: buttons for both routes, or the usage text when they are off
    if (!input) {
      if (buttonsOn) return await sendMenuButtons(message);
      throw new UserError(
        `Usage: ${prefix}ytmp3 <song name or YouTube link>\n` +
          `Example: ${prefix}ytmp3 semenjana soegi bornean`
      );
    }

    const verb = input.toLowerCase();
    if (verb === "search" || verb === "menu") return await sendPrompt(message, "query");
    if (verb === "link") return await sendPrompt(message, "link");

    const { searchYoutube, youtubeUrlFrom } = require("./utils/yt");

    // ".ytmp3 audio <url>" / ".ytmp3 file <url>" are what the buttons send
    const tapped = input.match(/^(audio|file)\s+(\S.*)$/i);
    const mode = tapped ? tapped[1].toLowerCase() : "audio";
    const target = tapped ? tapped[2].trim() : input;
    const directUrl = youtubeUrlFrom(target);

    // a search with buttons on offers the results instead of guessing
    if (!directUrl && buttonsOn) return await sendResultList(message, target, searchYoutube);

    // a link with buttons on asks how to send it; a tap comes back with a mode
    if (directUrl && buttonsOn && !tapped) return await sendLinkButtons(message, directUrl);

    let video;
    if (directUrl) {
      video = { url: directUrl, title: target };
    } else {
      const results = await searchYoutube(target, 1);
      video = results?.[0];
      if (!video) throw new UserError(`Nothing found for "${target}".`);
    }

    const audio = await resolveAudio(watchUrlOf(video));
    const buffer = await fetchAudio(audio.downloadUrl);
    const title = safeFileName(audio.title && audio.title !== "audio" ? audio.title : video.title);
    const tooBig = buffer.length > INLINE_AUDIO_BYTES;
    const asFile = mode === "file" || tooBig;

    if (asFile) {
      await message.sendReply(buffer, "document", {
        fileName: `${title}.mp3`,
        mimetype: "audio/mpeg",
        caption: `_*${title}*_\n${mb(buffer.length)} MB${tooBig && mode !== "file" ? " - too big to play inline" : ""}`,
      });
      return;
    }

    await message.sendReply(buffer, "audio", {
      mimetype: "audio/mpeg",
      fileName: `${title}.mp3`,
    });
  }
);
