// npm run blind -- [session.json | dir ...] [--out dir] [--clips N] [--no-open]
//
// The v0.7.1 hands-on gate's blind listening test, made from jams you already
// recorded (docs/testing/v0.7.1.md, T1–T3). For each session it plays the jam
// three ways (core/gate.ts): B as you heard it, O on the v0.7 band, and A, B
// with the comping of O. It renders them through the page's own instruments
// in headless Chrome, cuts short clips around the bars where A and B differ
// (the catch bars first), matches their loudness, names every file at random
// and writes a listening page that shuffles the order and keeps the key until
// you have answered every pair.
//
// With no session given it reads the companion server's folder
// (~/.local/share/jamstate/sessions, or $JAMSTATE_SESSIONS): in the page,
// Sync to server after a jam. Older jams: pick each under Replay & Recap,
// Export, and pass the folder they downloaded to (other files are skipped). A jam's kept audio (<name>.wav beside
// it) is mixed in as your part; an audio jam without it plays the notes the
// detector heard; a MIDI jam plays your notes.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createServer } from "vite";

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    return createRequire(join(root, "noop.js"))("playwright");
  }
}

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : dflt;
};
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args.splice(i, 1), true) : false;
};
const outDir = resolve(opt("out", "blind-test"));
const perTake = Number(opt("clips", "3"));
const noOpen = flag("no-open");
const inputs = args.length ? args : [process.env.JAMSTATE_SESSIONS ?? join(homedir(), ".local/share/jamstate/sessions")];

const paths = inputs.flatMap((p) => {
  if (!existsSync(p)) return (console.error(`no such file or folder: ${p}`), []);
  return statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith(".json")).sort().map((f) => join(p, f)) : [p];
});
if (!paths.length) {
  console.error("No sessions to use. In the page: Studio → Sessions, pick a jam under Replay & Recap, Export, then pass the file or its folder.");
  process.exit(2);
}

// ─────────────────────────────────────────────────────────────── render ──

const { chromium } = await loadPlaywright();
const server = await createServer({ server: { port: 5198, strictPort: true }, logLevel: "error" });
await server.listen();
const browser = await chromium.launch();
const page = await browser.newPage();
page.on("pageerror", (e) => console.error(`  page error: ${e}`));
await page.route("**/api/**", (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
await page.goto("http://localhost:5198/");

const RATE = 44100;
const takes = [];
try {
  for (const path of paths) {
    let file;
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      file = null;
    }
    if (file?.format !== "jamstate-session/0.1") continue; // a folder like Downloads holds other JSON too
    const wavPath = [path.replace(/\.json$/, ".wav"), file.input?.audio?.file && join(resolve(path, ".."), file.input.audio.file)].find((p) => p && existsSync(p));
    const raw = wavPath ? readFileSync(wavPath).toString("base64") : null;
    process.stdout.write(`${basename(path)}: `);
    const r = await page.evaluate(
      async ({ file, raw, rate }) => {
        const { checkSession } = await import("/src/core/session.ts");
        const { gateTakes } = await import("/src/core/gate.ts");
        const { renderSession } = await import("/src/render.ts");
        const f = checkSession(file);
        const g = gateTakes(f);
        const bpb = Number(f.chart.time_sig.split("/")[0]);
        const meta = {
          title: f.title, genre: f.genre, bars: g.b.length, input: f.input?.kind ?? "midi", problem: g.problem ?? null, compers: g.compers, harmonyKept: g.harmonyKept, diffs: g.bars,
          lineup: g.b.map((p) => p.layers),
          barNos: g.b.map((p) => p.bar),
          times: [], musicians: !!f.musicians,
        };
        let t = 0.05;
        for (const p of g.b) meta.times.push(t), (t += (bpb * 60) / p.bpm);
        meta.times.push(t);
        if (g.problem) return { meta };
        const bytes = raw ? Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)) : null;
        const enc = (u8) => {
          let bin = "";
          for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
          return btoa(bin);
        };
        const out = {};
        // The synth's noise and the room's reverb come from Math.random: the same seed for each render, so the three differ only in their notes.
        const seeded = (seed) => () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
          return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
        };
        for (const [k, plans] of [["a", g.a], ["b", g.b], ["o", g.o]]) {
          Math.random = seeded(20261130);
          out[k] = enc(await renderSession(f, { plans, rawWav: bytes, detectedNotes: true, rate }));
        }
        return { meta, wavs: out };
      },
      { file, raw, rate: RATE },
    );
    const m = r.meta;
    if (m.problem) {
      console.log(`skipped: ${m.problem}`);
      continue;
    }
    const strong = m.diffs.filter((d) => d.onlyA > 0);
    console.log(`${m.bars} bars, ${m.genre}, ${m.input}${raw ? " + kept audio" : ""}; A and B differ in ${m.diffs.length} bars (${strong.filter((d) => d.reason).length} with a reason on Stage)${m.harmonyKept.length ? `; ${m.harmonyKept.length} bars with a changed chord kept as B` : ""}`);
    takes.push({ path, meta: m, wavs: Object.fromEntries(Object.entries(r.wavs).map(([k, b64]) => [k, decode(Buffer.from(b64, "base64"))])) });
  }
} finally {
  await browser.close();
  await server.close();
}

// ──────────────────────────────────────────────────────────────── audio ──

function decode(buf) {
  const n = (buf.length - 44) / 4;
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    l[i] = buf.readInt16LE(44 + i * 4) / 32768;
    r[i] = buf.readInt16LE(46 + i * 4) / 32768;
  }
  return { l, r };
}

function encode({ l, r }) {
  const n = l.length;
  const b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 4, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(RATE, 24);
  b.writeUInt32LE(RATE * 4, 28);
  b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 4, 40);
  const s = (x) => Math.round(Math.max(-1, Math.min(1, x)) * 32767);
  for (let i = 0; i < n; i++) {
    b.writeInt16LE(s(l[i]), 44 + i * 4);
    b.writeInt16LE(s(r[i]), 46 + i * 4);
  }
  return b;
}

/** Seconds [from, to) of a render, with short fades so a clip doesn't click in or out. */
function cut(w, from, to) {
  const a = Math.max(0, Math.floor(from * RATE));
  const z = Math.min(w.l.length, Math.ceil(to * RATE));
  const l = w.l.slice(a, z);
  const r = w.r.slice(a, z);
  const fade = Math.min(Math.floor(0.03 * RATE), Math.floor(l.length / 4));
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    l[i] *= g, r[i] *= g, l[l.length - 1 - i] *= g, r[r.length - 1 - i] *= g;
  }
  return { l, r };
}

const rms = (w) => {
  let s = 0;
  for (let i = 0; i < w.l.length; i++) s += (w.l[i] ** 2 + w.r[i] ** 2) / 2;
  return Math.sqrt(s / Math.max(1, w.l.length));
};
const peak = (w) => w.l.reduce((m, x, i) => Math.max(m, Math.abs(x), Math.abs(w.r[i])), 0);

/** The same loudness for both clips of a pair (RMS at -20 dBFS, both lowered alike if a peak would pass -1 dBFS). */
function matched(x, y) {
  const target = 10 ** (-20 / 20);
  const gx = target / Math.max(rms(x), 1e-6);
  const gy = target / Math.max(rms(y), 1e-6);
  const over = Math.max(peak(x) * gx, peak(y) * gy) / 10 ** (-1 / 20);
  const k = over > 1 ? 1 / over : 1;
  const scale = (w, g) => ({ l: w.l.map((v) => v * g * k), r: w.r.map((v) => v * g * k) });
  return [scale(x, gx), scale(y, gy), 20 * Math.log10(Math.max(gx, gy) / Math.min(gx, gy))];
}

// ─────────────────────────────────────────────────────────────── trials ──

/** Up to `n` bars to centre clips on: catch bars (a reason on Stage) first, spread out, then any bar where A plays notes B leaves. */
function pickBars(diffs, n) {
  const ranked = [...diffs.filter((d) => d.onlyA > 0 && d.reason), ...diffs.filter((d) => d.onlyA > 0 && !d.reason)];
  const out = [];
  for (const d of ranked) {
    if (out.length >= n) break;
    if (out.every((o) => Math.abs(o.bar - d.bar) >= 4)) out.push(d);
  }
  return out.sort((x, y) => x.bar - y.bar);
}

const id = () => randomBytes(4).toString("hex");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "clips"), { recursive: true });
const trials = [];
const skipped = [];
for (const [ti, take] of takes.entries()) {
  const { meta, wavs } = take;
  const first = meta.times[0];
  const label = `${meta.title} (${basename(take.path)})`;
  const bars = pickBars(meta.diffs, perTake);
  if (!bars.length) skipped.push(`${label}: A and B never differ audibly (the ordinary comping didn't play where the band left room), so there is nothing to hear. Record another jam.`);
  for (const d of bars) {
    const idx = meta.barNos.indexOf(d.bar);
    const from = meta.times[Math.max(0, idx - 2)];
    const to = meta.times[Math.min(meta.bars, idx + 2)] + 0.4;
    const [a, b, db] = matched(cut(wavs.a, from, to), cut(wavs.b, from, to));
    const guitar = meta.lineup[idx].includes("guitar");
    trials.push({ test: guitar ? "T2" : "T1", take: label, takeNo: ti + 1, bar: d.bar, reason: d.reason, beats: d.beats, parts: d.parts, onlyA: d.onlyA, gainDiffDb: db, clips: { A: a, B: b } });
  }
  const [b, o, db] = matched(cut(wavs.b, first, meta.times.at(-1) + 1.2), cut(wavs.o, first, meta.times.at(-1) + 1.2));
  trials.push({ test: "T3", take: label, takeNo: ti + 1, bar: null, reason: null, beats: [], parts: [], onlyA: 0, gainDiffDb: db, clips: { B: b, O: o } });
}

// Shuffle the trials, and in each the order the two clips play in; every file gets a name that says nothing.
for (let i = trials.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [trials[i], trials[j]] = [trials[j], trials[i]];
}
const key = [];
const pageTrials = trials.map((t, n) => {
  const names = Object.keys(t.clips);
  if (randomInt(2)) names.reverse();
  const files = names.map((which) => {
    const f = `clips/${id()}.wav`;
    writeFileSync(join(outDir, f), encode(t.clips[which]));
    return f;
  });
  key.push({ trial: n + 1, test: t.test, take: t.take, bar: t.bar, reason: t.reason, beatsOnlyInA: t.beats, parts: t.parts, first: names[0], second: names[1], gainDiffDb: Math.round(t.gainDiffDb * 10) / 10 });
  return { n: n + 1, test: t.test, files, whole: t.test === "T3" };
});

writeFileSync(join(outDir, "key.json"), JSON.stringify(key, null, 1));
const tpl = readFileSync(new URL("./blind-page.html", import.meta.url), "utf8");
const sealed = Buffer.from(JSON.stringify(key.map((k) => [k.first, k.second, k.take, k.bar, k.reason]))).toString("base64").split("").reverse().join("");
const run = new Date().toISOString().slice(0, 16).replace("T", " ");
writeFileSync(join(outDir, "index.html"), tpl.replace("/*TRIALS*/[]", () => JSON.stringify(pageTrials)).replace("__SEALED__", () => sealed).replaceAll("__RUN__", () => run));

const count = (t) => trials.filter((x) => x.test === t).length;
console.log(`\n${trials.length} pairs from ${takes.length} jam${takes.length === 1 ? "" : "s"}: ${count("T1")} for T1 (trio), ${count("T2")} for T2 (with guitar), ${count("T3")} for T3 (whole take against v0.7).`);
for (const s of skipped) console.log(`  ${s}`);
console.log(`Listening page: ${join(outDir, "index.html")}\nThe key is in key.json beside it: don't open it before you're done.`);
if (trials.length && !noOpen && process.platform === "darwin") spawn("open", [join(outDir, "index.html")], { detached: true, stdio: "ignore" }).unref();
