import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { KeptFiles } from "../src/kept.js";
import { Video, VideoError, atempoChain, buildArgs, parseProbe, sniffVideo, type VideoInfo } from "../src/video.js";
import { toolByName } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";

/** Edits run under util-linux's prlimit and /usr/bin/ffmpeg, so on a Mac (a deploy by hand) those tests are skipped. */
const LINUX = process.platform === "linux";
const INFO: VideoInfo = { container: "mp4", duration: 60, width: 1920, height: 1080, fps: 30, video: "hevc", audio: "aac", bytes: 100e6 };
const O = { threads: 2, capBytes: 1e9 };
const build = (e: Parameters<typeof buildArgs>[0], info = INFO) => buildArgs(e, info, "/in/input", "/out/out.mp4", O);
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("video args: speed sets the picture's timestamps and chains atempo within 0.5 to 2", () => {
  assert.deepEqual(atempoChain(2), [2]);
  assert.deepEqual(atempoChain(3), [2, 1.5]);
  assert.deepEqual(atempoChain(4), [2, 2]);
  assert.deepEqual(atempoChain(0.25), [0.5, 0.5]);
  assert.deepEqual(atempoChain(0.75), [0.75]);
  const two = build({ speed: 2 });
  assert.equal(after(two.args, "-vf"), "setpts=PTS/2");
  assert.equal(after(two.args, "-af"), "atempo=2");
  assert.equal(two.duration, 30);
  assert.equal(two.audio, "kept");
  assert.equal(after(build({ speed: 3 }).args, "-af"), "atempo=2,atempo=1.5");
  const slow = build({ speed: 0.25 });
  assert.equal(after(slow.args, "-vf"), "setpts=PTS/0.25");
  assert.equal(after(slow.args, "-af"), "atempo=0.5,atempo=0.5");
  assert.equal(slow.duration, 240);
  // Fixed shape every time: only the file protocol, only the video demuxers, H.264/AAC MP4 with the index first.
  for (const a of [two.args, slow.args]) {
    assert.equal(after(a, "-protocol_whitelist"), "file");
    assert.equal(after(a, "-format_whitelist"), "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm");
    assert.equal(after(a, "-c:v"), "libx264");
    assert.equal(after(a, "-c:a"), "aac");
    assert.equal(after(a, "-movflags"), "+faststart");
    assert.equal(after(a, "-pix_fmt"), "yuv420p");
    assert.deepEqual(a.slice(-2), ["-y", "/out/out.mp4"]);
  }
});

test("video args: 16x drops the sound and caps the frame rate; drop_audio drops it at any speed", () => {
  const fast = build({ speed: 16 });
  assert.equal(after(fast.args, "-vf"), "setpts=PTS/16,fps=60");
  assert.ok(fast.args.includes("-an"));
  assert.ok(!fast.args.includes("-af") && !fast.args.includes("0:a:0"));
  assert.equal(fast.audio, "dropped");
  assert.match(fast.notes.join(), /sound dropped/);
  const asked = build({ speed: 2, drop_audio: true });
  assert.ok(asked.args.includes("-an") && !asked.args.includes("-af"));
  assert.equal(asked.audio, "dropped");
  assert.throws(() => build({ speed: 17 }), VideoError);
  assert.throws(() => build({ speed: 0.2 }), VideoError);
});

test("video args: trim, mute, scale, compress, convert and a frame", () => {
  const trim = build({ start: 10, end: 25 });
  assert.equal(after(trim.args, "-ss"), "10");
  assert.equal(after(trim.args, "-t"), "15");
  assert.ok(trim.args.indexOf("-ss") < trim.args.indexOf("-i"), "seeks the input");
  assert.equal(trim.duration, 15);
  const both = build({ start: 10, end: 30, speed: 2 });
  assert.equal(both.duration, 10);
  assert.throws(() => build({ start: 30, end: 20 }), /end must be after start/);
  assert.throws(() => build({ start: 61 }), VideoError);

  const mute = build({ mute: true });
  assert.ok(mute.args.includes("-an") && !mute.args.includes("0:a:0"));
  assert.equal(mute.audio, "muted");

  assert.equal(after(build({ max_size: 720 }).args, "-vf"), "scale=1280:720");
  // Portrait (an iPhone's rotation already applied): the short side is the width.
  assert.equal(after(build({ max_size: 720 }, { ...INFO, width: 1080, height: 1920 }).args, "-vf"), "scale=720:1280");
  // Never scaled up.
  assert.ok(!build({ max_size: 2160 }).args.includes("-vf"));

  const small = build({ target_mb: 20 });
  // 20 MB over 60 s, 5% for the container, less 128k of sound: 2528k, so it's also scaled to 1080 (already is).
  assert.equal(after(small.args, "-b:v"), "2528k");
  assert.ok(!small.args.includes("-crf"));
  assert.equal(after(build({ target_mb: 5 }).args, "-vf"), "scale=854:480", "a low bitrate is scaled down too");
  assert.throws(() => build({ target_mb: 1 }, { ...INFO, duration: 600 }), /too small .* at least \d+ MB/);

  const convert = build({});
  assert.ok(!convert.args.includes("-vf") && !convert.args.includes("-af") && convert.args.includes("-crf"));
  assert.equal(convert.kind, "mp4");

  const frame = buildArgs({ frame_at: 12.5, max_size: 480 }, INFO, "/in/input", "/out/out.jpg", O);
  assert.equal(frame.kind, "jpg");
  assert.equal(after(frame.args, "-ss"), "12.5");
  assert.equal(after(frame.args, "-frames:v"), "1");
  assert.equal(after(frame.args, "-f"), "image2");
  assert.throws(() => build({ frame_at: 5, speed: 2 }), /a frame takes only/);
  assert.throws(() => build({ frame_at: 60 }), VideoError);
});

test("video: only MP4/MOV/M4V/WebM by their bytes, and only real videos by ffprobe", () => {
  const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from(`ftyp${brand}`)]);
  assert.equal(sniffVideo(ftyp("qt  ")), "video/quicktime");
  assert.equal(sniffVideo(ftyp("isom")), "video/mp4");
  assert.equal(sniffVideo(ftyp("M4V ")), "video/x-m4v");
  assert.equal(sniffVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), "video/webm");
  assert.equal(sniffVideo(ftyp("heic")), undefined, "an iPhone photo");
  assert.equal(sniffVideo(ftyp("M4A ")), undefined, "audio");
  assert.equal(sniffVideo(ftyp("isom"), "audio/mp4"), undefined, "a voice note");
  assert.equal(sniffVideo(Buffer.from("%PDF-1.7")), undefined);

  const probe = (format_name: string, streams: unknown[]) => JSON.stringify({ format: { format_name, duration: "4.0" }, streams });
  const v = { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30000/1001", side_data_list: [{ rotation: -90 }] };
  const ok = parseProbe(probe("mov,mp4,m4a,3gp,3g2,mj2", [v, { codec_type: "audio", codec_name: "aac" }]), 5);
  assert.deepEqual([ok.width, ok.height, ok.fps, ok.audio], [1080, 1920, 29.97, "aac"], "rotation applied");
  assert.throws(() => parseProbe(probe("mp3", [{ codec_type: "audio", codec_name: "mp3" }]), 5), /isn't an MP4, MOV or WebM/);
  assert.throws(() => parseProbe(probe("mov,mp4,m4a,3gp,3g2,mj2", [{ codec_type: "audio", codec_name: "aac" }]), 5), /no video/);
  assert.throws(() => parseProbe(probe("mov,mp4,m4a,3gp,3g2,mj2", [{ ...v, codec_name: "mjpeg", disposition: { attached_pic: 1 } }]), 5), /no video/);
  assert.throws(() => parseProbe(probe("matroska,webm", [{ ...v, codec_name: "theora" }]), 5), /doesn't edit/);
  assert.throws(() => parseProbe("not json", 5), VideoError);
});

test("video: a job that runs too long is killed, reported, and leaves no temp files", { skip: !LINUX && "needs prlimit" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-video-"));
  const fake = join(dir, "ffmpeg");
  writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(fake, 0o755);
  writeFileSync(join(dir, "in.mp4"), "x");
  const work = join(dir, "work");
  const v = new Video({ workDir: work, ffmpeg: fake, ffprobe: fake, timeoutMs: 300, sandbox: "rlimit" });
  const started = Date.now();
  const job = v.enqueue("test", join(dir, "in.mp4"), INFO, { speed: 2 }, () => "saved");
  await assert.rejects(job.done, /took longer than 1 minutes and was stopped/);
  assert.ok(Date.now() - started < 5000, "killed, not waited out");
  assert.deepEqual(readdirSync(work), []);
  assert.equal(v.jobs()[0]!.state, "failed");
});

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

/** A real kept-files home with Video, and a ctx the tools can run in. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "mormo-video-"));
  const db = openDb(home);
  const kept = new KeptFiles(db, join(home, "files"));
  const video = new Video({ workDir: join(home, "video-work"), ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe", waitMs: 60_000 });
  const sent: { text: string; files: { filename: string; data: Buffer }[] }[] = [];
  const published: string[] = [];
  const ctx = {
    cfg: { timezone: "UTC" },
    db,
    kept,
    video,
    pages: { publishPath: (name: string) => (published.push(name), `https://m.example/f/x/${name}`) },
    sendToOwner: async (text: string, files: { filename: string; data: Buffer }[]) => void sent.push({ text, files }),
    now: () => Date.UTC(2026, 11, 31),
  } as unknown as ToolCtx;
  mkdirSync(join(home, "in"));
  const run = (name: string, input: unknown) => toolByName.get(name)!.run(input, ctx) as Promise<Record<string, unknown>>;
  return { home, kept, video, ctx, sent, published, run };
}

test("video_edit: a 4 s clip sped up 2x comes out at 2 s, as an MP4 that plays on an iPhone", { skip: !(ffmpeg && LINUX) && "needs ffmpeg and prlimit" }, async (t) => {
  const { home, kept, video, run, published, ctx, sent } = setup();
  t.diagnostic(`sandbox: ${video.useBwrap() ? "bubblewrap and rlimits" : "rlimits only"}`);
  const clip = join(home, "in", "clip.mov");
  const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:v", "libx264", "-c:a", "aac", "-shortest", "-f", "mov", clip]);
  assert.equal(made.status, 0, String(made.stderr));
  const id = kept.keep(clip, { type: "video/quicktime", name: "clip.mov", at: 1 })!;

  const info = await run("video_info", { id });
  assert.equal(info.seconds, 4);
  assert.deepEqual([info.width, info.height, info.video, info.audio], [320, 240, "h264", "aac"]);

  const r = await run("video_edit", { id, speed: 2 });
  assert.equal(r.name, "clip-2x.mp4");
  assert.ok(Math.abs((r.seconds as number) - 2) < 0.15, `about 2 s, got ${r.seconds}`);
  assert.equal(r.audio, "kept");
  const out = kept.get(r.file as number)!;
  assert.equal(out.type, "video/mp4");
  const bytes = readFileSync(kept.path(out.id)!);
  assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"), "faststart: the index comes first");
  const probed = await video.probe(kept.path(out.id)!);
  assert.deepEqual([probed.video, probed.audio, probed.container], ["h264", "aac", "mp4"]);
  assert.deepEqual(readdirSync(join(home, "video-work")), [], "temp files cleaned up");

  // The result links privately.
  const link = await run("file_publish", { kept_ids: [out.id] });
  assert.equal(link.private, true);
  assert.deepEqual(published, ["clip-2x.mp4"]);
  await assert.rejects(run("video_edit", { id, speed: 2, end: 9, start: 5 }), /start must be within/);

  // A job that outlasts the wait answers at once; code sends the result and a private link when it's done.
  const bg = new Video({ workDir: join(home, "video-work"), waitMs: 1 });
  Object.assign(ctx, { video: bg });
  const later = await run("video_edit", { id, mute: true });
  assert.equal(later.job, 1);
  assert.match(String(later.note), /background/);
  await bg.jobs()[0]!.done;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /^Video edit 1 done: clip-muted\.mp4 \(0:04, \d+ KB\), saved as file \d+\.\nPrivate link: https:\/\/m\.example\/f\/x\/clip-muted\.mp4$/);
  assert.equal(sent[0]!.files[0]!.filename, "clip-muted.mp4");
});

test("video_info and video_edit refuse what isn't a video, whatever it's called", { skip: !(ffmpeg && LINUX) && "needs ffmpeg and prlimit" }, async () => {
  const { home, kept, video, run } = setup();
  const fakeMov = join(home, "in", "fake.mov");
  writeFileSync(fakeMov, Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.alloc(200, 7)]));
  const id = kept.keep(fakeMov, { type: "video/quicktime", name: "fake.mov", at: 1 })!;
  await assert.rejects(run("video_info", { id }), /isn't a video Mormo can read/);
  await assert.rejects(run("video_edit", { id, speed: 2 }), /isn't a video Mormo can read/);
  const wav = join(home, "in", "tone.mkv");
  assert.equal(spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-f", "matroska", wav]).status, 0);
  await assert.rejects(video.probe(wav), /no video/);
  const pdf = join(home, "in", "doc.pdf");
  writeFileSync(pdf, "%PDF-1.7\n");
  const pdfId = kept.keep(pdf, { type: "application/pdf", at: 1 })!;
  await assert.rejects(run("video_edit", { id: pdfId, speed: 2 }), /not a video/);
});

test("file_list and send_file: a video is listed with its type and size, sent up to 90 MB, linked beyond", async () => {
  const { home, kept, run, sent } = setup();
  const mov = join(home, "in", "IMG_0001.MOV");
  writeFileSync(mov, Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.alloc(3000)]));
  const id = kept.keep(mov, { type: "video/quicktime", name: "IMG_0001.MOV", note: "the cat", at: Date.UTC(2026, 11, 30) })!;
  const big = join(home, "in", "long.mp4");
  writeFileSync(big, Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypisom")]));
  truncateSync(big, 95 * 1024 * 1024);
  const bigId = kept.keep(big, { type: "video/mp4", name: "long.mp4", at: Date.UTC(2026, 11, 31) })!;

  const list = (await run("file_list", { limit: 10 })) as unknown as { id: number; name: string; type: string; size: string }[];
  assert.deepEqual(list.map((f) => [f.id, f.name, f.type, f.size]), [
    [bigId, "long.mp4", "video/mp4", "95.0 MB"],
    [id, "IMG_0001.MOV", "video/quicktime", "3 KB"],
  ]);

  const r = await run("send_file", { kept_ids: [id], count: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.files[0]!.filename, "IMG_0001.MOV");
  assert.equal(sent[0]!.files[0]!.data.length, 3012);
  assert.deepEqual(r.sent, [{ name: "IMG_0001.MOV", size: "3 KB" }]);
  await assert.rejects(run("send_file", { kept_ids: [bigId], count: 1 }), /95\.0 MB is too big to send in the chat.*file_publish/);
  await assert.rejects(run("send_file", { kept_ids: [999], count: 1 }), /no file 999/);
  assert.equal(sent.length, 1);
  // A video kept only has a private link; public links stay with code execution files and their approval.
  await assert.rejects(toolByName.get("file_publish")!.needsApproval!({ kept_ids: [id], public: true, count: 1 } as never, {} as ToolCtx), /private links only/);

  const del = await toolByName.get("file_delete")!.run({ id: bigId }, { kept } as unknown as ToolCtx);
  assert.equal((del as { deleted: number }).deleted, bigId);
  assert.equal(existsSync(big), false);
});
