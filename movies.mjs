#!/usr/bin/env node
// Rora movies page: lists the videos/songs in a folder and plays them in any browser on the home Wi-Fi
// (smart TV browser, laptop, phone). VLC can also open a file's link directly (Open network stream).
//   node movies.mjs [folder] [port]      default folder ~/media, port 8090
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(process.argv[2] || path.join(os.homedir(), "media"));
const PORT = Number(process.argv[3] || 8090);
const TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};
const AUDIO_EXTS = new Set([".mp3", ".m4a", ".wav", ".ogg"]);
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const encodeRel = (rel) => rel.split("/").map(encodeURIComponent).join("/");

function list(dir, rel = "") {
  let out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const r = path.posix.join(rel, e.name);
    if (e.isDirectory()) out = out.concat(list(path.join(dir, e.name), r));
    else if (TYPES[path.extname(e.name).toLowerCase()]) out.push(r);
  }
  return out.sort();
}

http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url || "/", "http://x").pathname);
  } catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    return res.end("bad request");
  }

  if (pathname === "/") {
    const files = fs.existsSync(ROOT) ? list(ROOT) : [];
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>Rora movies</title>
<body style="font:20px system-ui;margin:24px;background:#10131a;color:#eef"><h1>🎬 Rora</h1>
${files.length ? files.map((f) => `<p><a style="color:#7fb2ff" href="/play/${encodeRel(f)}">▶ ${esc(f)}</a></p>`).join("") : `<p>No videos yet. Copy them into ${esc(ROOT)}</p>`}</body>`);
  }

  if (pathname.startsWith("/play/")) {
    const f = pathname.slice(6);
    const ext = path.extname(f).toLowerCase();
    const isAudio = AUDIO_EXTS.has(ext);
    const src = `/file/${encodeRel(f)}`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const player = isAudio
      ? `<div style="display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center;color:#eef;font:20px system-ui"><div><p>🎵 ${esc(f)}</p><audio src="${src}" controls autoplay style="width:min(90vw,560px)"></audio></div></div>`
      : `<video src="${src}" controls autoplay style="width:100vw;height:100vh"></video>`;
    return res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>${esc(f)}</title><body style="margin:0;background:#000">${player}</body>`);
  }

  if (pathname.startsWith("/file/")) {
    const p = path.resolve(ROOT, "." + pathname.slice(5));
    if (!p.startsWith(ROOT + path.sep)) { res.writeHead(404); return res.end("not found"); }
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      res.writeHead(404); return res.end("not found");
    }
    if (!stat.isFile()) { res.writeHead(404); return res.end("not found"); }

    const size = stat.size;
    const type = TYPES[path.extname(p).toLowerCase()] || "application/octet-stream";
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        return res.end();
      }
      let start, end;
      if (!m[1]) {
        const suffix = Number(m[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          res.writeHead(416, { "content-range": `bytes */${size}` });
          return res.end();
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || start > end) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        "content-type": type,
        "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": end - start + 1,
      });
      const stream = fs.createReadStream(p, { start, end });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      return stream.pipe(res);
    }
    res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
    const stream = fs.createReadStream(p);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    return stream.pipe(res);
  }

  res.writeHead(404); res.end("not found");
}).listen(PORT, "0.0.0.0", () => console.log(`movies page: http://<phone-ip>:${PORT}  (folder ${ROOT})`));
