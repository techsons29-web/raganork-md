// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under version 3 of the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

// .tourl - uploads a local file from the bot's server (or the file you replied
// to) and answers with a public link. Tmpfiles is the primary host; Fare and
// Catbox stay as fallbacks so one dead host cannot break the command.

const path = require("node:path");
const { readFile, stat } = require("node:fs/promises");
const { Module, UserError } = require("../main");
const { helpPrefix } = require("../core/plugins/registry");

const MAX_BYTES = 50 * 1024 * 1024;
const FARE_TIMEOUT_MS = 2 * 60 * 1000;
const FALLBACK_TIMEOUT_MS = 60 * 1000;
// tmpfiles.org accepts expire=60..172800 seconds; its default is only 3600
const TMPFILES_EXPIRE_SECONDS = 24 * 60 * 60;

const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

// node's fetch only says "fetch failed"; the useful part is error.cause
function describe(error) {
  const code = error?.cause?.code || error?.code || "";
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT")
    return "timed out";
  const message = String(error?.cause?.message || error?.message || error || "unknown error");
  return code && !message.includes(code) ? `${code} (${message})` : message;
}

function cleanInput(input) {
  return String(input ?? "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

function safeName(name) {
  const base = path
    .basename(String(name || ""))
    .replace(/[^\w.\- ]+/g, "_")
    .slice(0, 120);
  return base && base !== "." && base !== ".." ? base : `file-${Date.now()}`;
}

async function post(url, buildBody, timeoutMs) {
  const body = buildBody();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      body,
      headers: {
        accept: "*/*",
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
  } catch (error) {
    throw new Error(describe(error));
  }
  const text = await response.text().catch(() => "");
  return { response, text };
}

// 2. Fare - JSON, { success, file: { publicUrl } }
async function uploadToFare(buffer, fileName) {
  const form = new FormData();
  form.append("file", new Blob([buffer]), fileName);

  const { response, text } = await post("https://u.fare.ink/api/upload", () => form, FARE_TIMEOUT_MS);

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`answered HTTP ${response.status} with HTML, not JSON`);
  }

  const url = data?.file?.publicUrl;
  if (!response.ok || data?.success !== true || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    const detail = (typeof data?.message === "string" && data.message.trim()) || `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return { url, host: "Fare", temporary: false };
}

// 3. Catbox - plain-text URL body
async function uploadToCatbox(buffer, fileName) {
  const form = new FormData();
  form.append("reqtype", "fileupload");
  form.append("fileToUpload", new Blob([buffer]), fileName);

  const { response, text } = await post("https://catbox.moe/user/api.php", () => form, FALLBACK_TIMEOUT_MS);

  const url = text.trim();
  if (!response.ok || !/^https?:\/\/\S+$/i.test(url)) {
    throw new Error(url.slice(0, 120) || `HTTP ${response.status}`);
  }
  return { url, host: "Catbox", temporary: false };
}

// 1. Tmpfiles - JSON, link is made downloadable with /dl/
async function uploadToTmpfiles(buffer, fileName) {
  const form = new FormData();
  form.append("file", new Blob([buffer]), fileName);
  form.append("expire", String(TMPFILES_EXPIRE_SECONDS));

  const { response, text } = await post("https://tmpfiles.org/api/v1/upload", () => form, FALLBACK_TIMEOUT_MS);

  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`answered HTTP ${response.status} with a non-JSON body`);
  }

  const pageUrl = data?.data?.url;
  if (!response.ok || data?.status !== "success" || typeof pageUrl !== "string" || !/^https?:\/\//i.test(pageUrl)) {
    const detail = (typeof data?.message === "string" && data.message.trim()) || `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return {
    url: pageUrl.replace(/^https?:\/\/tmpfiles\.org\//i, "https://tmpfiles.org/dl/"),
    host: "Tmpfiles",
    temporary: true,
    expiresInSeconds: TMPFILES_EXPIRE_SECONDS,
  };
}

const BACKENDS = [
  { name: "Tmpfiles", run: uploadToTmpfiles },
  { name: "Fare", run: uploadToFare },
  { name: "Catbox", run: uploadToCatbox },
];

async function uploadAnywhere(buffer, fileName) {
  const failures = [];
  for (const backend of BACKENDS) {
    try {
      const result = await backend.run(buffer, fileName);
      return { ...result, failures };
    } catch (error) {
      failures.push(`${backend.name}: ${error.message}`);
      console.error(`[tourl] ${backend.name} failed: ${error.message}`);
    }
  }
  throw new UserError(`Every upload host refused the file.\n${failures.map((f) => `› ${f}`).join("\n")}`);
}

async function fromServerPath(input) {
  const resolved = path.resolve(process.cwd(), input);
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR")
      throw new UserError(`No file at ${input} (relative paths start from ${process.cwd()}).`);
    if (error.code === "EACCES") throw new UserError(`No permission to read ${input}.`);
    throw error;
  }
  if (!info.isFile()) throw new UserError(`${input} is not a regular file.`);
  if (info.size === 0) throw new UserError(`${input} is empty.`);
  if (info.size > MAX_BYTES)
    throw new UserError(`${input} is ${mb(info.size)} MB; the limit is ${mb(MAX_BYTES)} MB.`);

  return { buffer: await readFile(resolved), fileName: safeName(path.basename(resolved)) };
}

async function fromQuoted(message) {
  const quoted = message.reply_message;
  if (!quoted) return null;
  if (!(quoted.image || quoted.video || quoted.audio || quoted.document || quoted.sticker)) return null;

  const buffer = await quoted.download("buffer");
  if (!buffer?.length) throw new UserError("Could not download the file you replied to.");
  if (buffer.length > MAX_BYTES)
    throw new UserError(`The file you replied to is ${mb(buffer.length)} MB; the limit is ${mb(MAX_BYTES)} MB.`);

  const ext = String(quoted.mimetype || "").split("/")[1]?.split(";")[0]?.trim();
  const name =
    quoted.fileName ||
    (quoted.sticker ? "sticker.webp" : `file-${Date.now()}${ext ? `.${ext}` : ""}`);
  return { buffer, fileName: safeName(name) };
}

Module(
  {
    pattern: "tourl ?(.*)",
    desc: "Upload a file from the server, or the file you replied to, and get a public link (Fare, Catbox, Tmpfiles)",
    usage: "tourl <path> | reply to a file with .tourl",
    fromMe: true,
  },
  async (message, match) => {
    const input = cleanInput(match?.[1]);
    const quoted = input ? null : await fromQuoted(message);

    if (!input && !quoted) {
      const prefix = helpPrefix();
      throw new UserError(
        `Usage: ${prefix}tourl <path>\n` +
          `Paths are relative to ${process.cwd()}, for example ${prefix}tourl ./uploads/photo.png\n` +
          `Or reply to a photo, video, audio or document with ${prefix}tourl to upload that instead.`
      );
    }

    const file = input ? await fromServerPath(input) : quoted;
    const { url, host, temporary, expiresInSeconds, failures } = await uploadAnywhere(
      file.buffer,
      file.fileName
    );

    const notes = [];
    if (failures.length) notes.push(`  ✿  *Fell back from ›* ${failures.map((f) => f.split(":")[0]).join(", ")}`);
    if (temporary)
      notes.push(
        `  ✿  *Note ›* link expires in ${Math.round((expiresInSeconds || 3600) / 3600)}h`
      );

    await message.sendReply(
      `𖹭 *Uploaded*\n\n` +
        `  ✿  *File ›* ${file.fileName}\n` +
        `  ✿  *Host ›* ${host}\n` +
        `  ✿  *URL ›* ${url}` +
        (notes.length ? `\n${notes.join("\n")}` : "")
    );
  }
);
