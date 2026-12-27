import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { fixed, placeCamera, type CameraFrame } from "./stage-camera";
import { stageLens } from "./stage-lens";
import { rigToshi } from "./toshi-stage";
import { ToshiScore } from "./toshi-score";
import { MikoScore } from "./miko-score";
import { arrangeSideB, rigStudio } from "./side-b";
import { rigMiko } from "./miko-stage";
import type { BarPlan } from "../core/engine";
import { rig } from "./june-stage";
import { JuneScore } from "./june-score";
import { buildKit } from "./june-kit";
import { rigDom } from "./dom-stage";
import { DomScore } from "./dom-score";
import type { BandChemistry } from "./band-chemistry";

interface BandFrame {
  camera: CameraFrame;
  drums: JuneScore | null;
  guitar: ToshiScore | null;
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
const silentGuitar = new ToshiScore();
const silentKeys = new MikoScore();

export class BandStage {
  static async create(room: HTMLElement) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", "Toshi on guitar, June on drums, Dom on bass and Miko on keys");
    const context = canvas.getContext("webgl2", { antialias: false, alpha: true });
    if (!context) throw new Error("WebGL 2 unavailable");
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    const [june, hand, dom, miko, toshi, studio] = await Promise.all([
      loader.loadAsync(new URL("./art/june.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/musician-hand.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/dom.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/miko.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/toshi.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/side-b.glb", import.meta.url).href),
    ]);
    const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: false });
    return new BandStage(room, renderer, june.scene, hand.scene, dom.scene, miko.scene, toshi.scene, studio.scene);
  }

  private lens = stageLens();
  private scene = new T.Scene();
  private camera = new T.PerspectiveCamera(20, 16 / 9, 0.2, 70);
  private studio: ReturnType<typeof rigStudio>;
  private drummer: ReturnType<typeof rig>;
  private bassist: ReturnType<typeof rigDom>;
  private guitarist: ReturnType<typeof rigToshi>;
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
    toshi: T.Group,
    studio: T.Group,
  ) {
    const drums = new T.Group();
    this.kit = buildKit(drums);
    this.drummer = rig(june, hands);
    this.bassist = rigDom(dom, hands);
    this.pianist = rigMiko(miko);
    this.guitarist = rigToshi(toshi);
    drums.add(june);
    arrangeSideB(drums, dom, miko, toshi);
    this.studio = rigStudio(studio);
    this.scene.add(drums, dom, miko, toshi);
    this.scene.traverse(node => {
      if (node instanceof T.Mesh && node.material instanceof T.ShaderMaterial && node.material.uniforms.day) {
        node.material.uniforms.day = this.studio.day;
      }
    });
    this.scene.add(studio);
    const canvas = renderer.domElement;
    const resize = () => {
      const width = Math.min(1536, Math.round(room.clientWidth * devicePixelRatio));
      if (width < 1 || room.clientHeight < 1) return;
      // Keep the stage in proportion as the console trades height for
      // width. Use the extra space at the sides to show more of Side B.
      const aspect = room.clientWidth / room.clientHeight;
      this.camera.aspect = aspect;
      this.camera.zoom = Math.min(1.08, aspect / (16 / 9));
      this.camera.updateProjectionMatrix();
      renderer.setSize(width, Math.round(width / aspect), false);
      this.render();
    };
    canvas.addEventListener("webglcontextlost", () => (canvas.hidden = true));
    canvas.addEventListener("webglcontextrestored", () => {
      this.studio.bake(renderer, this.scene);
      canvas.hidden = false;
      resize();
    });
    this.rest();
    this.studio.bake(renderer, this.scene);
    room.append(canvas);
    resize();
    new ResizeObserver(resize).observe(room);
  }

  private frame(view: CameraFrame) {
    this.lens.focus(view.angle, placeCamera(this.camera, view));
    const { dataset } = this.renderer.domElement;
    if (dataset.angle !== view.angle) dataset.angle = view.angle;
  }

  private render() {
    this.lens.render(this.renderer, this.scene, this.camera);
  }

  rest() {
    this.live = false;
    this.frame(fixed);
    this.studio.update(0, false, [], [], []);
    this.drummer(silentDrums, 0, 0, undefined, this.brushes);
    this.kit({}, 0);
    this.bassist(silentBass, 0, 0);
    this.pianist(silentKeys, 0, 0);
    this.guitarist(silentGuitar, 0, 0);
    this.render();
  }

  play({ camera, drums, bass, keys, guitar, brushes, face, exchange, plan, beat, now }: BandFrame) {
    this.brushes = brushes;
    // An arranged break can outlast the note history. Keep the musicians
    // in the room moving through it, ready to cue one another back in.
    const playDrums = drums && (drums.strokes.length || plan?.lineup.includes("drums"));
    const playBass = bass && (bass.notes.length || plan?.lineup.includes("bass"));
    const playKeys = keys && (keys.chords.length || plan?.lineup.includes("chords"));
    const playGuitar = guitar && (plan?.lineup.includes("guitar") ?? guitar.strokes.length);
    if (!playDrums && !playBass && !playKeys && !playGuitar) {
      if (this.live) this.rest();
      return;
    }
    this.live = true;
    this.frame(camera);
    this.studio.update(now, true, drums?.strokes ?? [], bass?.notes ?? [], keys?.chords ?? [], playGuitar ? guitar.strokes : []);
    if (playDrums) {
      this.drummer(drums, now, beat, plan, brushes, exchange?.june, face);
      this.kit(drums.last(now), now);
    } else {
      this.drummer(silentDrums, 0, 0, undefined, brushes);
      this.kit({}, 0);
    }
    if (playBass) this.bassist(bass, now, beat, plan, exchange?.dom, face.reply);
    else this.bassist(silentBass, 0, 0);
    if (playGuitar) this.guitarist(guitar, now, beat, plan, exchange?.toshi, face.reply);
    else this.guitarist(silentGuitar, 0, 0);
    if (playKeys) this.pianist(keys, now, beat, plan, face.pocketReply, exchange?.miko);
    else this.pianist(silentKeys, 0, 0);
    this.render();
  }
}
