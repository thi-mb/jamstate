import type { CameraMode } from "./stage-camera";
import type { BarPlan } from "../core/engine";
import type { Chart } from "../core/chart";

const $ = (id: string) => document.getElementById(id)!;

export function setupRoom(mode: CameraMode, changeCamera: (value: CameraMode) => void) {
  const room = document.querySelector<HTMLElement>(".rehearsal")!;
  const camera = $("camera-mode") as HTMLSelectElement;
  camera.value = mode;
  camera.onchange = () => changeCamera(camera.value as CameraMode);

  const mixer = $("mixer") as HTMLDialogElement;
  $("mix").onclick = () => mixer.showModal();
  $("mix-close").onclick = () => mixer.close();
  mixer.onclick = event => {
    if (event.target !== mixer) return;
    const { left, right, top, bottom } = mixer.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) mixer.close();
  };

  const expand = $("fullscreen");
  expand.hidden = !document.fullscreenEnabled;
  expand.onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      // Fullscreen may be disallowed by the embedding host.
      expand.hidden = !document.fullscreenElement;
    }
  };
  document.addEventListener("fullscreenchange", () => {
    expand.setAttribute("aria-pressed", String(!!document.fullscreenElement));
    if (document.fullscreenElement) room.scrollIntoView();
  });

  // Keyboard navigation keeps the controls available. Hide only the chrome
  // after a few seconds of playing, never the chord display or transport.
  let timer: number;
  function reveal() {
    room.classList.remove("quiet");
    clearTimeout(timer);
    if (room.classList.contains("playing") || room.classList.contains("focused")) {
      timer = window.setTimeout(() => room.classList.add("quiet"), 3500);
    }
  }
  const focus = $("focus-mode");
  function setFocus(active: boolean) {
    room.classList.toggle("focused", active);
    if (active) room.scrollIntoView();
    focus.setAttribute("aria-pressed", String(active));
    reveal();
  }
  focus.onclick = () => setFocus(!room.classList.contains("focused"));
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !mixer.open && !document.body.classList.contains("drawer-open")) setFocus(false);
  });
  room.addEventListener("pointermove", reveal);
  room.addEventListener("pointerdown", reveal);
  room.addEventListener("focusin", reveal);
  return {
    transport(running: boolean, paused: boolean, listening: boolean) {
      room.classList.toggle("playing", running && !paused && !listening);
      const start = $("start") as HTMLButtonElement;
      start.hidden = running && !paused;
      start.disabled = start.hidden;
      start.title = paused ? "Resume" : "Start";
      start.setAttribute("aria-label", start.title);
      $("pause").hidden = !start.hidden;
      ($("pause") as HTMLButtonElement).disabled = listening;
      if (!running) setFocus(false);
      else reveal();
    },
  };
}

export function showRecord(title: string, bpm: number, key?: string) {
  $("pill-song").textContent = title;
  $("room-tempo").textContent = Math.round(bpm) + " BPM";
  $("room-key").textContent = key?.replace(/^([A-G])b/, "$1♭") ?? "";
  const cover = $("cover");
  const art = title === "Night Shift" ? "night" : title === "Late Set" ? "late" : title === "Blues in A" ? "blues" : "custom";
  cover.dataset.art = art;
  // Give saved songs a stable label color derived from their title.
  let hue = 0;
  for (const ch of title) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  cover.style.setProperty("--hue", hue + "deg");
}

function nextBar(chart: Chart, formPos: number, bar: number) {
  const section = chart.sections.get(chart.form[formPos])!;
  if (bar + 1 < section.bars) return section.barChords(bar + 1)[0].chord.symbol;
  const next = chart.form[(formPos + 1) % chart.form.length];
  return chart.sections.get(next)!.barChords(0)[0].chord.symbol;
}

export function openingChords(chart: Chart) {
  const first = chart.sections.get(chart.form[0])!.barChords(0);
  return [first[0].chord.symbol, first[1]?.chord.symbol ?? nextBar(chart, 0, 0)];
}

/** Chart and Follow Me both divide a bar evenly between its committed chords. */
export function roomChords(chart: Chart, plan: BarPlan, beat: number, nextPlan?: BarPlan, followNext?: string | null) {
  const { chords } = plan;
  const duration = chart.beatsPerBar / Math.max(1, chords.length);
  const slot = Math.floor(beat / duration);
  const currentChord = chords[slot] ?? null;
  const anticipate = (slot + 1) * duration - beat <= 1;
  let nextChord: string | null = chords[slot + 1] ?? null;
  if (!nextChord && plan.kind !== "ending") {
    // A committed jump or repeat takes precedence over the printed form.
    nextChord = nextPlan?.chords[0] ?? (plan.kind === "count_in" ? openingChords(chart)[0]
      : plan.liveHarmony ? followNext ?? chords[0] ?? null
      : nextBar(chart, plan.formPos, plan.barInSection));
  }
  return { currentChord, nextChord, anticipate };
}

export function displayChord(id: "chord" | "next-chord", symbol?: string | null) {
  const el = $(id);
  const text = symbol?.replace(/([A-G])b/g, "$1♭").replace(/#/g, "♯") || "–";
  if (el.textContent === text) return;
  el.textContent = text;
  // Leave space for extensions and slash chords.
  el.style.setProperty("--letters", String(Math.max(2.2, text.length * .86)));
  if (id === "chord" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.animate([{ transform: "perspective(200px) rotateX(-32deg)", opacity: .62 }, { transform: "none", opacity: 1 }], 145);
  }
}
