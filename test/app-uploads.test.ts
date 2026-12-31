import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { byteRange, ChatUploads, classify, cleanName, LIMITS, PART_IDLE_MS, serveHeaders, transcriptOf, UploadError, type UploadRow } from "../src/app-uploads.js";
import { fileToBlocks, sniffType } from "../src/agent/attachments.js";

// The app chat's upload checks (src/app-uploads.ts): the type comes from the bytes, only the kinds
// Mormo reads are stored, each within its limit, and what is served back can't run as a page.
// The HTTP side (origin, session, send, voice, retention) is in test/app-chat.test.ts.

const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from(`ftyp${brand}`), Buffer.alloc(64)]);
const refused = (fn: () => unknown, status: number) =>
  assert.throws(fn, (e: unknown) => e instanceof UploadError && e.status === status);

test("uploads: photos, voice notes, PDFs and text are told apart by their bytes", () => {
  assert.deepEqual(classify(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 1]), "application/octet-stream", "x"), { kind: "image", type: "image/jpeg" });
  assert.deepEqual(classify(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), "", "x.png"), { kind: "image", type: "image/png" });
  assert.deepEqual(classify(Buffer.from("GIF89a...."), "image/gif", "a.gif"), { kind: "image", type: "image/gif" });
  assert.deepEqual(classify(Buffer.from("RIFF\0\0\0\0WEBPVP8 "), "image/webp", "a.webp"), { kind: "image", type: "image/webp" });
  // iOS records audio/mp4, desktop browsers WebM: both only when declared as audio.
  assert.deepEqual(classify(ftyp("M4A "), "audio/mp4", "voice-note.m4a"), { kind: "audio", type: "audio/mp4" });
  assert.deepEqual(classify(ftyp("iso5"), "audio/mp4;codecs=mp4a.40.2", "voice-note.m4a"), { kind: "audio", type: "audio/mp4" });
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);
  assert.deepEqual(classify(webm, "audio/webm", "voice-note.webm"), { kind: "audio", type: "audio/webm" });
  // Otherwise the same containers are videos: iPhone MOV (HEVC inside), MP4, M4V, WebM.
  assert.deepEqual(classify(webm, "video/webm", "clip.webm"), { kind: "video", type: "video/webm" });
  assert.deepEqual(classify(ftyp("isom"), "video/mp4", "clip.mp4"), { kind: "video", type: "video/mp4" });
  assert.deepEqual(classify(ftyp("qt  "), "", "IMG_0001.MOV"), { kind: "video", type: "video/quicktime" });
  assert.deepEqual(classify(ftyp("M4V "), "video/x-m4v", "film.m4v"), { kind: "video", type: "video/x-m4v" });
  assert.deepEqual(classify(Buffer.from("%PDF-1.4\n..."), "application/octet-stream", "doc"), { kind: "file", type: "application/pdf" });
  assert.deepEqual(classify(Buffer.from("# Notes\nhello"), "", "notes.md"), { kind: "file", type: "text/markdown" });
  assert.deepEqual(classify(Buffer.from("a,b\n1,2"), "text/csv", "data"), { kind: "file", type: "text/csv" });
  assert.deepEqual(classify(Buffer.from('{"a":1}'), "", "x.json"), { kind: "file", type: "application/json" });
});

test("uploads: pages, scripts, SVG, HEIC, binaries posing as text and empty files are refused", () => {
  refused(() => classify(Buffer.from("<!DOCTYPE html><script>x</script>"), "text/html", "a.html"), 415);
  refused(() => classify(Buffer.from("<script>x</script>"), "image/jpeg", "a.jpg"), 415);
  refused(() => classify(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), "image/svg+xml", "a.svg"), 415);
  refused(() => classify(Buffer.from("#!/bin/sh\nrm -rf /"), "application/x-sh", "a.sh"), 415);
  refused(() => classify(Buffer.from("PK\u0003\u0004word/document.xml"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx"), 415);
  refused(() => classify(Buffer.from("MZ\0\0binary"), "text/plain", "a.txt"), 415);
  refused(() => classify(Buffer.from([0xc3, 0x28, 0x41]), "text/plain", "bad.txt"), 415);
  refused(() => classify(ftyp("heic"), "image/heic", "IMG_1.HEIC"), 415);
  refused(() => classify(Buffer.alloc(0), "image/jpeg", "a.jpg"), 400);
  assert.throws(() => classify(ftyp("heic"), "image/heic", "IMG_1.HEIC"), /export it as JPEG/);
  assert.throws(() => classify(Buffer.from("x"), "application/zip", "a.zip"), /save other documents as PDF/);
});

test("uploads: each kind has its size limit", () => {
  const jpeg = Buffer.alloc(LIMITS.image! + 1, 0);
  jpeg.set([0xff, 0xd8, 0xff]);
  refused(() => classify(jpeg, "image/jpeg", "a.jpg"), 413);
  assert.throws(() => classify(jpeg, "image/jpeg", "a.jpg"), /photos are at most 5 MB/);
  const text = Buffer.alloc(LIMITS.text! + 1, 0x61);
  refused(() => classify(text, "text/plain", "a.txt"), 413);
  const pdf = Buffer.alloc(LIMITS.pdf!, 0x20);
  pdf.write("%PDF-");
  assert.equal(classify(pdf, "application/pdf", "a.pdf").kind, "file", "a PDF right at the limit is fine");
});

test("uploads: names lose their path and anything odd; served files can't render as a page", () => {
  assert.equal(cleanName("../../etc/passwd", "file"), "passwd");
  assert.equal(cleanName("C:\\Users\\me\\Résumé 2026.pdf", "file"), "Résumé 2026.pdf");
  assert.equal(cleanName("a<b>\"c\".txt", "file"), "a_b_c_.txt");
  assert.equal(cleanName("", "image"), "photo");
  const row = (kind: UploadRow["kind"], type: string, name = "x"): UploadRow => ({ id: "a".repeat(24), at: 0, kind, type, name, size: 1, sent: 1, msg: 1, transcript: null, gone: 0 });
  const img = serveHeaders(row("image", "image/jpeg"));
  assert.equal(img["X-Content-Type-Options"], "nosniff");
  assert.match(img["Content-Security-Policy"]!, /default-src 'none'; sandbox/);
  assert.match(img["Content-Disposition"]!, /^inline;/);
  assert.match(serveHeaders(row("file", "application/pdf"))["Content-Disposition"]!, /^attachment;/);
  assert.equal(serveHeaders(row("file", "text/markdown"))["Content-Type"], "text/markdown; charset=utf-8");
  assert.match(serveHeaders(row("file", "application/pdf", 'a"b\r\n.pdf'))["Content-Disposition"]!, /filename="a_b__\.pdf"/);
});

test("uploads: byte ranges for the audio player", () => {
  assert.equal(byteRange(undefined, 100), undefined);
  assert.deepEqual(byteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(byteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=0-1000", 100), { start: 0, end: 99 });
  assert.equal(byteRange("bytes=100-", 100), "bad");
  assert.equal(byteRange("bytes=5-1", 100), "bad");
  assert.equal(byteRange("bytes=0-1,5-6", 100), "bad");
});

test("uploads: the thread's transcript comes from the voice note's block", () => {
  assert.equal(transcriptOf([{ type: "text", text: "[voice note, 0:04, transcribed on Mormo's server; transcription can mishear names and numbers; audio kept 24 h as 0123456789abcdef for voice_retranscribe]\nCall the bank at nine." }]), "Call the bank at nine.");
  assert.equal(transcriptOf([{ type: "text", text: "[voice note, 0:03, transcribed on Mormo's server: LOW CONFIDENCE (the same word repeated). Don't act on it.]\nOh oh oh." }]), "(unclear) Oh oh oh.");
  assert.equal(transcriptOf([{ type: "text", text: "[voice note, 0:02: no speech recognised (silence or noise); audio kept 24 h as 0123456789abcdef for voice_retranscribe]" }]), "voice note, 0:02: no speech recognised (silence or noise)");
  assert.equal(transcriptOf([]), undefined);
});

test("uploads: the agent's attachment reader knows a WebM voice note as audio, and a video as the kept file to edit", async () => {
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16)]);
  assert.equal(sniffType(webm, "audio/webm"), "audio/webm");
  assert.equal(sniffType(webm, "video/webm"), "video/webm");
  assert.equal(sniffType(ftyp("qt  "), "application/octet-stream"), "video/quicktime");
  const dir = mkdtempSync(join(tmpdir(), "mormo-uploads-"));
  writeFileSync(join(dir, "v"), Buffer.concat([ftyp("qt  "), Buffer.alloc(3 * 1024 * 1024)]));
  assert.deepEqual(await fileToBlocks(join(dir, "v"), "video/quicktime", "IMG_0001.MOV", { keptId: 7 }), [
    { type: "text", text: `[video "IMG_0001.MOV", video/quicktime, 3.0 MB: kept on Mormo's server as file 7; video_info and video_edit work on it]` },
  ]);
});

test("uploads: a video comes in pieces, in order, and is a file only once whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-uploads-"));
  let now = 1000;
  const up = new ChatUploads(openDb(dir), join(dir, "uploads"), () => now);
  const mov = Buffer.concat([ftyp("qt  "), Buffer.alloc(200, 1)]);
  const first = up.begin(mov.subarray(0, 100), "video/quicktime", "IMG_0001.MOV", mov.length) as { id: string; received: number };
  assert.equal(first.received, 100);
  assert.equal(up.get(first.id), undefined, "no row until it's whole");
  // A retry of a piece the server already has is refused with where to carry on.
  assert.throws(() => up.append(first.id, 0, mov.subarray(0, 100)), (e: unknown) => e instanceof UploadError && e.status === 409 && e.extra.received === 100);
  const row = up.append(first.id, 100, mov.subarray(100)) as UploadRow;
  assert.deepEqual([row.kind, row.type, row.name, row.size], ["video", "video/quicktime", "IMG_0001.MOV", mov.length]);
  assert.deepEqual(readFileSync(join(dir, "uploads", row.id)), mov);
  refused(() => up.append(first.id, mov.length, Buffer.from("x")), 404);
  // Only videos, within the limit; a piece past the total is refused.
  refused(() => up.begin(Buffer.from("%PDF-1.4"), "application/pdf", "a.pdf", 1000), 415);
  refused(() => up.begin(ftyp("isom"), "video/mp4", "big.mp4", LIMITS.video! + 1), 413);
  const head = ftyp("isom");
  const p = up.begin(head, "video/mp4", "b.mp4", 200) as { id: string };
  refused(() => up.append(p.id, head.length, Buffer.alloc(500)), 400);
  // One left idle is dropped, file and all.
  now += PART_IDLE_MS + 1;
  up.prune();
  refused(() => up.append(p.id, head.length, Buffer.alloc(10)), 404);
  assert.deepEqual(readdirSync(join(dir, "uploads")).filter((f) => f.endsWith(".part")), []);
});
