// npm run neural-jam -- <session.json | chart.json> <out.json> [--june neural|rules] [--dom neural|rules] [--bars N]
//                       [--drums-url http://127.0.0.1:8092] [--bass-url http://127.0.0.1:8091] [--seed N]
//
// Plays a jam offline through the real engine with the neural musicians on
// their servers: a recorded session again (the same player, buttons and
// bandleader moves) or a chart on its own. Writes every bar as it sounds, for
// research/june_drums/render.py, and prints how June did.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadChart } from "../src/core/chart";
import { Engine, type BarPlan, type CommittedBar } from "../src/core/engine";
import { getGenre } from "../src/core/genres";
import { MUSICIANS_VERSION, type Realizers } from "../src/core/musicians";
import { NeuralBassRealizer } from "../src/core/neural-bass";
import { NeuralDrumsRealizer } from "../src/core/neural-drums";
import { checkSession, SessionPlayer } from "../src/core/session";

const args = process.argv.slice(2);
const opt = (name: string, or: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : or;
};
const juneOn = opt("june", "neural") === "neural";
const domOn = opt("dom", "neural") === "neural";
const drumsUrl = opt("drums-url", "http://127.0.0.1:8092");
const bassUrl = opt("bass-url", "http://127.0.0.1:8091");
const limit = Number(opt("bars", "400"));
const seed = Number(opt("seed", "7"));
const [path, out] = args;
if (!path || !out || args.length !== 2) {
  console.error("usage: npm run neural-jam -- <session.json | chart.json> <out.json> [--june neural|rules] [--dom neural|rules] [--bars N]");
  process.exit(2);
}

// A recorded session can't be made again: only an earlier jam of this script is ever written over.
if (existsSync(out) && !readFileSync(out, "utf8").startsWith('{"jam":')) {
  console.error(`${out} exists and isn't a jam made here: pick another name`);
  process.exit(2);
}

// Offline there is no clock to wait for: each bar waits for the answers it would have had by its deadline.
const waiting: Promise<unknown>[] = [];
const slow: number[] = [];
const plain = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const t = performance.now();
  const p = plain(url, init);
  waiting.push(p.then((r) => r.clone().text()).then(() => String(url).startsWith(drumsUrl) && slow.push(performance.now() - t)).catch(() => {}));
  return p;
};
const settle = async () => {
  await Promise.all(waiting.splice(0));
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

const june = new NeuralDrumsRealizer(() => ({ enabled: juneOn, style: "AUTO", endpoint: `${drumsUrl}/generate` }));
const dom = new NeuralBassRealizer(() => ({ enabled: domOn, style: "AUTO", movement: "AUTO", endpoint: `${bassUrl}/generate` }));
const realizers: Realizers = { drums: june.realizer, bass: dom.realizer };
const onBarCommitted = (c: CommittedBar) => (june.onBarCommitted(c), dom.onBarCommitted(c));

const raw = JSON.parse(readFileSync(path, "utf8"));
const session = raw.player && raw.controls ? checkSession(raw) : null;
let next: () => BarPlan | null;
let bpb: number;
if (session) {
  const player = new SessionPlayer(session, session.controls, { records: false, realizers, onBarCommitted });
  bpb = player.engine.chart.beatsPerBar;
  next = () => player.nextBar();
} else {
  const chart = loadChart(raw);
  const engine = new Engine(chart, { seed, genre: getGenre(chart.genre), countIn: chart.countIn, musicians: { version: MUSICIANS_VERSION }, realizers, onBarCommitted });
  bpb = chart.beatsPerBar;
  next = () => engine.nextBar();
}

const bars = [];
const total = Math.min(limit, session ? session.bars.length : 400);
for (let i = 0; i < total; i++) {
  const p = next();
  if (!p) break;
  const heard = p.commit?.plan.heard ?? p.layers;
  bars.push({
    bar: p.bar, kind: p.kind, section: p.section, level: p.level, feel: p.feel, stingers: p.stingers, bpm: p.bpm, band: p.band, genre: p.genre, heard, chords: p.chords,
    neural: Object.keys(p.commit?.notes ?? {}), played: p.commit?.played, events: p.events.filter((e) => e.part === "player" || p.kind === "count_in" || heard.includes(e.part as never)), grid: p.commit?.notes?.drums ?? null,
  });
  await settle();
}
writeFileSync(out, JSON.stringify({ jam: 1, title: raw.title, bpb, bars, player: session?.player ?? [] }));
slow.sort((a, b) => a - b);
const pct = (q: number) => (slow.length ? Math.round(slow[Math.min(slow.length - 1, Math.floor(q * slow.length))]) : 0);
console.log(`${raw.title}: ${bars.length} bars | June ${june.stats.hits} neural, ${june.stats.fallbacks} by the rules (${june.stats.lastError ?? "no errors"}), round trip ${pct(0.5)} ms, slowest ${pct(1)} ms | Dom ${dom.stats.hits} neural, ${dom.stats.fallbacks} by the rules`);
