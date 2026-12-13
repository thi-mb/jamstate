import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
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
  brushes: boolean;
  face: ReturnType<JuneScore["expression"]["sample"]>;
  exchange?: ReturnType<BandChemistry["sample"]>;
  plan?: BarPlan;
  beat: number;
  now: number;
}

const silentDrums = new JuneScore();
const silentBass = new DomScore();
const halfWidth = 6.55;
const halfHeight = halfWidth * 9 / 16;

export class BandStage {
  static async create(room: HTMLElement) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", "June on drums and Dom on bass");
    const context = canvas.getContext("webgl2", { antialias: true, alpha: true });
    if (!context) throw new Error("WebGL 2 unavailable");
    const loader = new GLTFLoader();
    const [june, hand, dom] = await Promise.all([
      loader.loadAsync(new URL("./art/june.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/musician-hand.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/dom.glb", import.meta.url).href),
    ]);
    const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
    return new BandStage(room, renderer, june.scene, hand.scene, dom.scene);
  }

  private scene = new T.Scene();
  private camera = new T.OrthographicCamera(-halfWidth, halfWidth, halfHeight, -halfHeight, 0.01, 35);
  private drummer: ReturnType<typeof rig>;
  private bassist: ReturnType<typeof rigDom>;
  private kit: ReturnType<typeof buildKit>;
  private live = false;
  private brushes = true;

  private constructor(
    room: HTMLElement,
    private renderer: T.WebGLRenderer,
    june: T.Group,
    hands: T.Group,
    dom: T.Group,
  ) {
    const drums = new T.Group();
    this.kit = buildKit(drums);
    this.drummer = rig(june, hands);
    this.bassist = rigDom(dom, hands);
    drums.add(june);
    drums.position.set(-2.61, 0, -0.39);
    drums.scale.setScalar(1.1);
    dom.position.set(3.05, 0, 1.98);
    this.scene.add(drums, dom);
    this.camera.position.set(0, 6.2, 16);
    this.camera.lookAt(0, 3.16, 1.62);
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
    this.render();
  }

  play({ drums, bass, brushes, face, exchange, plan, beat, now }: BandFrame) {
    this.brushes = brushes;
    // An arranged break can outlast the note history. Keep the musicians
    // in the room moving through it, ready to cue one another back in.
    const playDrums = drums && (drums.strokes.length || plan?.lineup.includes("drums"));
    const playBass = bass && (bass.notes.length || plan?.lineup.includes("bass"));
    if (!playDrums && !playBass) {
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
    this.render();
  }
}
