import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { BarPlan } from "../core/engine";
import { buildKit, contacts, paint } from "./june-kit";
import { ease, JuneScore, type Hand, type Voice } from "./june-score";

const V = T.Vector3;
const front = new V(0, 0, 1);
const reach = 0.89;
const empty = new JuneScore();

function implementsFor(hand: T.Object3D) {
  const stick = new T.Group(),
    brush = new T.Group();
  const rod = (group: T.Group, y0: number, y1: number, color: number, r: number, tip = r) => {
    const mesh = new T.Mesh(new T.CylinderGeometry(tip, r, y1 - y0, 10), new T.MeshBasicMaterial({ color }));
    mesh.position.y = (y1 + y0) / 2;
    group.add(mesh);
  };
  rod(stick, -0.26, 0.79, 0xffc379, 0.032, 0.022);
  rod(stick, 0.79, 0.85, 0xffdf9a, 0.022, 0.012);
  rod(stick, 0.85, reach, 0xffefc6, 0.023);
  rod(brush, -0.23, 0.315, 0x332031, 0.035);
  rod(brush, 0.28, 0.34, 0xffd58a, 0.038);
  const wires = [];
  for (let i = -10; i <= 10; i++) {
    const s = i / 10;
    wires.push(0, 0.33, 0, 0.17 * s, reach - 0.046 * s * s, 0);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute(wires, 3));
  brush.add(new T.LineSegments(geometry, new T.LineBasicMaterial({ color: 0x625063 })));
  stick.position.z = brush.position.z = 0.042;
  hand.add(stick, brush);
  return (useBrush: boolean) => {
    brush.visible = useBrush;
    stick.visible = !useBrush;
  };
}

function limb(mesh: T.Object3D, end: T.Object3D) {
  const axis = end.position.clone().sub(mesh.position);
  const length = axis.length();
  axis.normalize();
  return {
    length,
    pose(from: T.Vector3, to: T.Vector3) {
      mesh.position.copy(from);
      mesh.quaternion.setFromUnitVectors(axis, to.clone().sub(from).normalize());
    },
  };
}

function arm(side: Hand, part: (key: string) => T.Object3D, body: T.Object3D) {
  const sign = side === "L" ? 1 : -1;
  const top = part("Upper" + side),
    lower = part("Lower" + side);
  const joint = part("Wrist" + side),
    hand = part("Hand" + side);
  const shoulder = top.position.clone().sub(body.position);
  const upper = limb(top, lower),
    forearm = limb(lower, joint),
    wrist = limb(joint, hand);
  const tools = implementsFor(hand);
  const rest = side === "L" ? new V(1.56, 3.74, 1.32) : new V(-0.06, 2.26, 1.82);
  const idle = side === "L" ? new V(0.31, 0.95, 0.12).normalize() : new V(0.76, -0.36, 0.41).normalize();

  function aim(voice?: Voice) {
    if (!voice) return idle;
    const contact = contacts[voice];
    const palm = new V(sign * 0.88, Math.max(2.46, contact.y + 0.33), 1.15);
    return contact.clone().sub(palm).normalize();
  }
  return (score: JuneScore, now: number, brushes: boolean) => {
    tools(brushes);
    const { before, after, mix, lift, settle } = score.hand(side, now);
    const tip = (before ? contacts[before.voice] : rest)
      .clone()
      .lerp(after ? contacts[after.voice] : rest, mix)
      .lerp(rest, settle);
    const axis = aim(before?.voice).clone().lerp(aim(after?.voice), mix).lerp(idle, settle);
    axis.y += lift * 1.18;
    axis.normalize();
    tip.y += lift * 1.17;
    const x = axis.clone().cross(front).normalize();
    const z = x.clone().cross(axis);
    hand.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(x, axis, z));
    const palm = tip.addScaledVector(axis, -reach).addScaledVector(z, -0.042);

    // Two-link inverse kinematics. Elbow follows the outside of the knee.
    const start = body.localToWorld(shoulder.clone());
    const ray = palm.clone().sub(start);
    const a = upper.length,
      b = forearm.length + wrist.length;
    const distance = T.MathUtils.clamp(ray.length(), Math.abs(a - b) + 0.002, a + b - 0.002);
    ray.normalize();
    hand.position.copy(start).addScaledVector(ray, distance);
    const pole = new V(sign, -0.42 - 0.42 * lift - 0.43 * settle, -0.15);
    pole.addScaledVector(ray, -ray.dot(pole)).normalize();
    const along = (a * a - b * b + distance * distance) / (2 * distance);
    const elbow = start
      .clone()
      .addScaledVector(ray, along)
      .addScaledVector(pole, Math.sqrt(Math.max(0, a * a - along * along)));
    const hinge = elbow.clone().lerp(hand.position, forearm.length / b);
    upper.pose(start, elbow);
    forearm.pose(elbow, hinge);
    wrist.pose(hinge, hand.position);
  };
}

export function rig(model: T.Group) {
  const part = (name: string) => model.getObjectByName("Live" + name)!;
  const material = paint();
  model.traverse((o) => {
    if (o instanceof T.Mesh) o.material = material;
  });
  const body = part("Body"),
    head = part("Head"),
    hair = part("Wave"),
    smile = part("Smile");
  const eyes = (["L", "R"] as const).map((side) => {
    const lid = part("Lid" + side),
      eye = part("Eye" + side),
      brow = part("Brow" + side),
      hoop = part("Hoop" + side);
    head.attach(lid);
    lid.attach(eye);
    head.attach(brow);
    head.attach(hoop);
    const top = lid.position.y;
    return (closed: number, upbeat: number, sway: number) => {
      lid.position.y = top - 0.062 * closed;
      eye.scale.y = Math.max(0.01, 1 - closed);
      eye.visible = closed < 0.96;
      brow.position.y = upbeat * (side === "L" ? 0.027 : 0.015) - 0.014 * closed;
      hoop.rotation.x = 0.16 * sway;
      hoop.rotation.z = 0.09 * sway;
    };
  });
  head.attach(hair);
  head.attach(smile);
  const neck = new T.Group();
  neck.position.copy(head.position).y -= 0.4;
  model.add(neck);
  neck.attach(head);
  body.attach(neck);
  const left = arm("L", part, body),
    right = arm("R", part, body);
  const feet = [part("FootR"), part("FootL")];
  const base = body.position.clone();
  return (score: JuneScore, now: number, beat: number, plan?: BarPlan, brushes = true) => {
    const playing = !!plan;
    const count = plan?.kind === "count_in";
    const energy = playing ? 0.55 + 0.15 * plan.level : 0;
    const phase = beat * Math.PI * 2;
    const sway = Math.sin(phase / 4) * energy;
    const down = (0.5 + 0.5 * Math.cos(phase - 0.62)) * energy;
    const accent = plan?.kind === "ending" || plan?.stingers.includes("fill") || plan?.solo?.part === "drums";
    const pulse = playing ? Math.sin(phase - 0.86) * energy : 0;
    body.position.copy(base);
    body.position.y += 0.022 * Math.sin(beat * 1.3) - 0.041 * down;
    body.rotation.set(0.057 * down, -0.061 * sway, 0.037 * sway);
    neck.rotation.set(
      0.065 + 0.154 * down + (accent ? 0.09 : 0),
      -0.19 + (count ? 0 : 0.24 * sway),
      0.081 + 0.09 * sway + 0.054 * Math.sin(phase / 2) * energy,
    );
    hair.rotation.x = -0.042 * pulse;
    const blink = playing ? 1 - ease(Math.abs((now % 3.71) - 1.8) / 0.112) : 0;
    const groove = playing && !count ? ease((Math.cos(phase / 8) - 0.84) / 0.12) : 0;
    for (const eye of eyes) eye(Math.max(blink, groove), count ? 1 : -pulse, pulse);
    smile.scale.x = 1 + 0.12 * groove + 0.065 * sway;
    for (const [i, voice] of (["kick", "pedalHat"] as const).entries()) {
      const next = score.strokes.find((h) => h.voice === voice && h.time > now);
      const lead = (next?.time ?? Infinity) - now;
      feet[i].rotation.x = -0.19 * (1 - ease(Math.abs(lead - 0.103) / 0.103));
    }
    left(score, now, brushes);
    right(score, now, brushes);
  };
}

export class JuneStage {
  static async create(room: HTMLElement) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", "June playing drums");
    const context = canvas.getContext("webgl2", { antialias: true, alpha: true });
    if (!context) throw new Error("WebGL 2 unavailable");
    const { scene } = await new GLTFLoader().loadAsync(new URL("./art/june.glb", import.meta.url).href);
    const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
    return new JuneStage(room, renderer, scene);
  }

  private scene = new T.Scene();
  private camera = new T.OrthographicCamera(-4.6, 4.6, 2.5875, -2.5875, 0.01, 30);
  private drummer: ReturnType<typeof rig>;
  private kit = buildKit(this.scene);
  private live = false;
  private brushes = true;

  private constructor(
    room: HTMLElement,
    private renderer: T.WebGLRenderer,
    model: T.Group,
  ) {
    this.scene.add(model);
    this.drummer = rig(model);
    this.camera.position.set(0.52, 5.5, 13);
    this.camera.lookAt(0, 2.38, 1.24);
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
    this.drummer(empty, 0, 0, undefined, this.brushes);
    this.kit({}, 0);
    this.render();
  }

  play(score: JuneScore, plan: BarPlan | undefined, beat: number, now: number, audible: boolean, brushes: boolean) {
    this.brushes = brushes;
    if (!audible || !score.strokes.length) {
      if (this.live) this.rest();
      return;
    }
    this.live = true;
    this.drummer(score, now, beat, plan, brushes);
    this.kit(score.last(now), now);
    this.render();
  }
}
