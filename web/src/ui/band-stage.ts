import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { MikoScore } from "./miko-score";
import { rigMiko } from "./miko-stage";
import type { BarPlan } from "../core/engine";
import { rig } from "./june-stage";
import { JuneScore } from "./june-score";
import { buildKit } from "./june-kit";
import { rigDom } from "./dom-stage";
import { DomScore } from "./dom-score";
import type { BandChemistry } from "./band-chemistry";

interface BandFrame {
  drums: JuneScore | null;
  bass: DomScore | null;
  keys: MikoScore | null;
  brushes: boolean;
  face: ReturnType<JuneScore["expression"]["sample"]>;
  exchange?: ReturnType<BandChemistry["sample"]>;
  plan?: BarPlan;
  beat: number;
  now: number;
}

const silentDrums = new JuneScore();
const silentBass = new DomScore();
const silentKeys = new MikoScore();
const halfWidth = 8.76;
const halfHeight = halfWidth * 9 / 16;

export class BandStage {
  static async create(room: HTMLElement) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", "June on drums, Dom on bass and Miko on keys");
    const context = canvas.getContext("webgl2", { antialias: true, alpha: true });
    if (!context) throw new Error("WebGL 2 unavailable");
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    const [june, hand, dom, miko] = await Promise.all([
      loader.loadAsync(new URL("./art/june.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/musician-hand.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/dom.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/miko.glb", import.meta.url).href),
    ]);
    const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
    return new BandStage(room, renderer, june.scene, hand.scene, dom.scene, miko.scene);
  }

  private scene = new T.Scene();
  private camera = new T.OrthographicCamera(-halfWidth, halfWidth, halfHeight, -halfHeight, 0.01, 35);
  private drummer: ReturnType<typeof rig>;
  private bassist: ReturnType<typeof rigDom>;
  private pianist: ReturnType<typeof rigMiko>;
  private kit: ReturnType<typeof buildKit>;
  private live = false;
  private brushes = true;

  private constructor(
    room: HTMLElement,
    private renderer: T.WebGLRenderer,
    june: T.Group,
    hands: T.Group,
    dom: T.Group,
    miko: T.Group,
  ) {
    const drums = new T.Group();
    this.kit = buildKit(drums);
    this.drummer = rig(june, hands);
    this.bassist = rigDom(dom, hands);
    this.pianist = rigMiko(miko);
    drums.add(june);
    drums.position.set(-4.82, 0, -1.15);
    drums.scale.setScalar(1.1);
    dom.position.set(-0.16, 0, 2.82);
    miko.position.set(7.09, 0, 0.46);
    miko.scale.setScalar(4.02);
    miko.rotation.y = -1.31;
    this.scene.add(drums, dom, miko);
    this.camera.position.set(0, 8.33, 16);
    this.camera.lookAt(0, 3.05, 1.62);
    const canvas = renderer.domElement;
    const resize = () => {
      const width = Math.min(1536, Math.round(room.clientWidth * devicePixelRatio));
      if (width < 1) return;
      renderer.setSize(width, Math.round((width * 9) / 16), false);
      this.render();
    };
    canvas.addEventListener("webglcontextlost", () => (canvas.hidden = true));
    canvas.addEventListener("webglcontextrestored", () => {
      canvas.hidden = false;
      resize();
    });
    this.rest();
    room.append(canvas);
    resize();
    new ResizeObserver(resize).observe(room);
  }

  private render() {
    this.renderer.render(this.scene, this.camera);
  }

  rest() {
    this.live = false;
    this.drummer(silentDrums, 0, 0, undefined, this.brushes);
    this.kit({}, 0);
    this.bassist(silentBass, 0, 0);
    this.pianist(silentKeys, 0, 0);
    this.render();
  }

  play({ drums, bass, keys, brushes, face, exchange, plan, beat, now }: BandFrame) {
    this.brushes = brushes;
    // An arranged break can outlast the note history. Keep the musicians
    // in the room moving through it, ready to cue one another back in.
    const playDrums = drums && (drums.strokes.length || plan?.lineup.includes("drums"));
    const playBass = bass && (bass.notes.length || plan?.lineup.includes("bass"));
    const playKeys = keys && (keys.chords.length || plan?.lineup.includes("chords"));
    if (!playDrums && !playBass && !playKeys) {
      if (this.live) this.rest();
      return;
    }
    this.live = true;
    if (playDrums) {
      this.drummer(drums, now, beat, plan, brushes, exchange?.june, face);
      this.kit(drums.last(now), now);
    } else {
      this.drummer(silentDrums, 0, 0, undefined, brushes);
      this.kit({}, 0);
    }
    if (playBass) this.bassist(bass, now, beat, plan, exchange?.dom, face.reply);
    else this.bassist(silentBass, 0, 0);
    if (playKeys) this.pianist(keys, now, beat, plan, face.pocketReply, exchange?.miko);
    else this.pianist(silentKeys, 0, 0);
    this.render();
  }
}
