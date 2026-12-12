import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { BarPlan } from "../core/engine";
import { musicianHand } from "./musician-hand";
import { buildKit, contacts, paint } from "./june-kit";
import { ease } from "./june-expression";
import { JuneScore, type Hand, type Voice } from "./june-score";

const V = T.Vector3;
const down = new V(0, -1, 0);
const reach = 0.89;
const thumbTilt = 0.43;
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
  return (useBrush: boolean, spread: number) => {
    // Roll the brush in the grip so the fan lies flat at contact and
    // opens toward the audience on a lift, without rolling the wrist.
    brush.rotation.y = spread;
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

// Two-link inverse kinematics. Project the preferred bend direction
// onto the plane perpendicular to the shoulder-to-target line.
// Clamp the target to the reachable arc in place.
function solveElbow(start: T.Vector3, target: T.Vector3, pole: T.Vector3, a: number, b: number) {
  const ray = target.clone().sub(start);
  const distance = T.MathUtils.clamp(ray.length(), Math.abs(a - b) + 0.002, a + b - 0.002);
  ray.normalize();
  target.copy(start).addScaledVector(ray, distance);
  const bend = pole.clone().addScaledVector(ray, -ray.dot(pole)).normalize();
  const along = (a * a - b * b + distance * distance) / (2 * distance);
  return start
    .clone()
    .addScaledVector(ray, along)
    .addScaledVector(bend, Math.sqrt(Math.max(0, a * a - along * along)));
}

function arm(side: Hand, part: (key: string) => T.Object3D, body: T.Object3D, template: T.Group, material: T.Material) {
  const sign = side === "L" ? 1 : -1;
  const top = part("Upper" + side),
    lower = part("Lower" + side);
  const joint = part("Wrist" + side),
    hand = part("Hand" + side);
  const shoulder = top.position.clone().sub(body.position);
  const upper = limb(top, lower),
    forearm = limb(lower, joint),
    wrist = limb(joint, hand);
  const fingers = musicianHand(template, side, material);
  hand.add(fingers.model);
  const tools = implementsFor(hand);
  const ready = side === "L" ? new V(0.07, 2.2, 1.45) : new V(-0.13, 2.45, 1.63);

  // Keep the wrist behind the knuckles as the palm rolls. The leading
  // hand stays on the same side of the shaft between hats and ride.
  const neutral = { heel: new V(-sign * 0.135, -0.058, -0.058), roll: 0, align: 0 };
  const lead = { heel: new V(-0.116, -0.1, -0.047), roll: 0, align: 0.92 };
  const crossover = { heel: new V(-0.098, -0.1, -0.04), roll: 0.26, align: 0.92 };
  const thumbUp = { heel: new V(-0.08, -0.092, -0.091), roll: 1.3, align: 1 };
  const snare = {
    heel: side === "L" ? new V(-0.128, -0.086, -0.066) : lead.heel,
    roll: 0.58,
    align: side === "L" ? 0.75 : lead.align,
  };
  const floorTom = { ...neutral, align: 0.72 };
  function grip(voice?: Voice) {
    if (!voice) return neutral;
    if (voice === "ride" || voice === "bell") return thumbUp;
    if (voice === "hat" || voice === "openHat") return crossover;
    if (voice === "snare" || voice === "stick") return snare;
    if (voice === "tomLo") return floorTom;
    return side === "R" ? lead : neutral;
  }
  const ridePole = new V(-0.28, -0.62, -0.55);
  const cue = new V(1.6, 3.69, 1.38);

  // Horizontal heading and pitch are independent. A change of target turns
  // through the front of the kit rather than turning the grip inside out.
  function aim(voice?: Voice) {
    if (!voice) return { yaw: -sign * 1.04, pitch: -0.22 };
    const contact = contacts[voice];
    if (voice === "hat" || voice === "openHat") return { yaw: 1.09, pitch: -0.43 };
    if (voice === "ride") return { yaw: -0.59, pitch: -0.14 };
    if (voice === "tomLo") return { yaw: -1.32, pitch: -0.48 };
    if (voice === "bell") return { yaw: -0.82, pitch: -0.12 };
    if (voice === "snare" || voice === "stick") return { yaw: side === "R" ? 0.64 : -1.03, pitch: -0.31 };
    return { yaw: Math.atan2(contact.x - sign * 0.88, Math.max(0.32, contact.z - 1)), pitch: voice === "crash" ? -0.15 : -0.68 };
  }
  return (score: JuneScore, now: number, brushes: boolean) => {
    const { before, after, mix, lift, settle } = score.hand(side, now);
    const raisedCue = side === "L" && score.strokes.length === 0;
    const rest = raisedCue ? cue : ready;
    const tip = (before ? contacts[before.voice] : rest)
      .clone()
      .lerp(after ? contacts[after.voice] : rest, mix)
      .lerp(rest, settle);
    const from = aim(before?.voice),
      to = aim(after?.voice),
      idle = aim();
    const blend = (a: number, b: number, c: number) => T.MathUtils.lerp(T.MathUtils.lerp(a, b, mix), c, settle);
    const startGrip = grip(before?.voice);
    const endGrip = grip(after?.voice);
    const weight = (target: typeof neutral) => blend(Number(startGrip === target), Number(endGrip === target), 0);
    const ride = weight(thumbUp);
    const hats = weight(crossover);
    // Sweep around the front of the kit so the closer ride target doesn't
    // fold the arm against the shoulder on a change from the hi-hat.
    const travel = 4 * ride * (1 - ride);
    tip.z += 0.6 * travel;
    const tom = weight(floorTom);
    // Clear the inside rim on the shorter path from the floor tom.
    tip.x += 0.36 * travel * tom;
    const yaw = raisedCue ? 1.17 : blend(from.yaw, to.yaw, idle.yaw);
    // Keep the backbeat low so the right stick can pass above it.
    const stroke = lift * (1 - 0.6 * (weight(snare) + settle));
    const tilt = thumbTilt - blend(startGrip.roll, endGrip.roll, neutral.roll);
    tools(brushes, sign * (Math.min(1, stroke * 2.5 + settle) * 1.48 - tilt));
    // Pinch the fulcrum. The remaining fingers open progressively
    // during the rebound and close again for the next stroke.
    const release = Math.min(1, stroke * 1.7 + 0.25 * settle);
    const gap = brushes ? 2 : 0;
    fingers.pose("Thumb", 58, -32, -25, -6);
    fingers.pose("Index", 78 - gap, 69, 58, 1);
    fingers.pose("Middle", 79 - gap - 3 * release, 70 - 5 * release, 58 - 5 * release);
    fingers.pose("Ring", 77 - gap - 6 * release, 70 - 11 * release, 59 - 8 * release, -1);
    fingers.pose("Little", 67 - gap - 10 * release, 74 - 17 * release, 57 - 15 * release, -3);
    // Keep the ride hand quiet. Let the stick do most of the lifting.
    const pitch = raisedCue ? 0.95 : blend(from.pitch, to.pitch, idle.pitch) + (0.86 - 0.24 * ride) * stroke;
    const axis = new V(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    tip.y += (1.17 - 0.49 * ride) * stroke;
    // Even a quiet fill has to clear the rim on the way up from the floor tom.
    const clearance = contacts.ride.y + 0.14 * travel;
    tip.y += ease(ride / 0.44) * Math.max(0, clearance - tip.y);

    // Local +Y runs along the stick and +Z points out of the palm. Project
    // gravity into the grip plane, then roll the grip by the mirrored tilt.
    const x = axis
      .clone()
      .cross(down)
      .normalize()
      .applyAxisAngle(axis, sign * tilt);
    const z = x.clone().cross(axis);
    hand.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(x, axis, z));
    const palm = tip.addScaledVector(axis, -reach).addScaledVector(z, -0.042);
    hand.position.copy(palm);
    const heel = startGrip.heel.clone().lerp(endGrip.heel, mix).lerp(neutral.heel, settle);
    heel.applyQuaternion(hand.quaternion).add(palm);

    const outside = ease((sign * palm.x - 0.77) / 0.46);
    const start = body.localToWorld(shoulder.clone());
    // Lift the ride elbow out and back so the forearm runs into the
    // thumb-up grip. Blend into the crossover as the hand travels across the kit.
    const pole = new V(sign * (1 - 0.55 * outside), -0.43 - 0.15 * stroke - 0.34 * outside, 0.16 - 0.69 * outside - 0.2 * hats);
    pole.lerp(ridePole, ride);

    // Follow the forearm through the floor tom and straighten on the ride.
    // Solve to the heel first, then blend directions to preserve wrist length.
    const towardWrist = new V(-sign * 0.24, -0.72 + 0.55 * outside, 0.65).normalize().applyQuaternion(hand.quaternion);
    const align = blend(startGrip.align, endGrip.align, neutral.align);
    if (align > 0) {
      const aligned = solveElbow(start, heel.clone(), pole, upper.length, forearm.length + wrist.length);
      towardWrist.lerp(aligned.sub(heel).normalize(), align).normalize();
    }
    const hinge = heel.clone().addScaledVector(towardWrist, wrist.length);
    const elbow = solveElbow(start, hinge, pole, upper.length, forearm.length);
    upper.pose(start, elbow);
    forearm.pose(elbow, hinge);
    wrist.pose(hinge, heel);
  };
}

// Exact step of a critically damped spring. Keep velocity when the target
// changes mid-gesture, including notes recognized after their onset.
function follow(rate = 20) {
  let value = 0;
  let velocity = 0;
  return (target: number, dt: number) => {
    if (dt === 0) return value;
    // Reset on a new take, a seek or resuming after a suspended tab.
    if (dt < 0 || dt > 0.35 || (Math.abs(value - target) < 1e-5 && Math.abs(velocity) < 1e-4)) {
      velocity = 0;
      value = target;
      return value;
    }
    const offset = value - target;
    const impulse = (velocity + rate * offset) * dt;
    const decay = Math.exp(-rate * dt);
    velocity = (velocity - rate * impulse) * decay;
    value = target + (offset + impulse) * decay;
    return value;
  };
}

export function rig(model: T.Group, handTemplate: T.Group) {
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
    const left = side === "L";
    return (closed: number, lift: number, pinch: number, sway: number) => {
      lid.position.y = top - 0.062 * closed;
      eye.scale.y = Math.max(0.01, 1 - closed);
      eye.visible = closed < 0.96;
      // Brows share the head pivot. Turn them inward and offset the raised
      // one a little more so June keeps her crooked, questioning look.
      brow.position.y = lift * (left ? 0.058 : 0.024) - 0.014 * closed - (left ? 0.06 : 0.033) * pinch;
      brow.rotation.z = (left ? 0.15 : -0.13) * pinch;
      hoop.rotation.x = 0.16 * sway;
      hoop.rotation.z = 0.09 * sway;
    };
  });
  head.attach(hair);
  head.attach(smile);
  // Bend the corners of the drawn mouth through a straight line without
  // collapsing the thickness of the stroke when her expression reverses.
  const lip = (smile as T.Mesh).geometry.getAttribute("position");
  const corners = Array.from({ length: lip.count }, (_, i) => ({
    y: lip.getY(i),
    bend: 2.45 * (lip.getX(i) - 0.025) ** 2,
  }));
  let lastPinch = 0;
  const neck = new T.Group();
  neck.position.copy(head.position).y -= 0.4;
  model.add(neck);
  neck.attach(head);
  body.attach(neck);
  const left = arm("L", part, body, handTemplate, material),
    right = arm("R", part, body, handTemplate, material);
  const feet = [part("FootR"), part("FootL")];
  const base = body.position.clone();
  // Smooth the size and direction of a gesture, never the transport phase
  // or the drum targets. The gaze takes longer to settle than an accent.
  const gaze = follow(15),
    intensity = follow(),
    halfTime = follow(),
    doubleTime = follow();
  const groove = follow(),
    fill = follow(),
    tension = follow(),
    release = follow();
  const accent = follow(32),
    smileAtPlayer = follow();
  let previousScore: JuneScore | undefined;
  let previousTime = 0;
  return (score: JuneScore, now: number, beat: number, plan?: BarPlan, brushes = true) => {
    const dt = score === previousScore ? now - previousTime : Infinity;
    previousScore = score;
    previousTime = now;
    const playing = !!plan;
    const face = score.expression.sample(beat);
    const attention = gaze(Math.max(plan?.kind === "count_in" ? 1 : 0, face.cue, face.listen, face.reply), dt);
    face.groove = groove(face.groove, dt);
    face.fill = fill(face.fill, dt);
    face.tension = tension(face.tension, dt);
    face.release = release(face.release, dt);
    face.accent = accent(face.accent, dt);
    const phase = beat * Math.PI * 2;
    const breath = Math.sin(now * 1.65);
    const energy = intensity(playing ? (0.38 + 0.19 * plan.level + 0.14 * face.pocket) * (1 - 0.42 * face.quiet) : 0, dt);
    const sway = Math.sin(phase / 4) * energy;
    // Crossfade two beat-locked rhythms so switching feel cannot jump phase.
    const half = halfTime(plan?.feel === "half_time" ? 1 : 0, dt);
    const double = doubleTime(plan?.feel === "double_time" ? 1 : 0, dt);
    const oscillate = (wave: (phase: number) => number, lag: number) =>
      T.MathUtils.lerp(wave(phase - lag), wave(phase / 2 - lag), half);
    const pulse = oscillate(Math.sin, 0.86) * energy;
    const subdivision = double * 0.12 * Math.cos(2 * phase - 0.62);
    const down = (0.5 + 0.5 * oscillate(Math.cos, 0.62) + subdivision) * energy + 0.35 * face.accent;
    const pinch = Math.max(face.groove, 0.68 * face.fill, 0.5 * face.tension);
    const grin = smileAtPlayer(Math.max(face.reply, 0.85 * face.pocket, 0.72 * face.release), dt) * (1 - pinch);
    const lean = face.tension + 0.65 * face.fill;
    body.position.copy(base);
    body.position.y += 0.022 * breath - 0.041 * down + 0.035 * face.release;
    body.rotation.set(
      0.057 * down + 0.04 * lean - 0.044 * face.groove,
      -0.061 * sway,
      0.037 * sway + 0.023 * pulse + 0.022 * face.groove,
    );
    // Look up to the player before a change, then follow through on the
    // downbeat. Keep a smaller nod while making eye contact.
    const nod = 0.154 * down + 0.094 * lean - 0.135 * face.groove;
    neck.rotation.set(
      0.065 + nod * (1 - 0.73 * attention) - 0.245 * attention - 0.08 * face.release,
      -0.19 + 0.24 * sway * (1 - attention) - 0.16 * face.fill + 0.11 * face.groove,
      0.081 +
        (0.09 * sway + 0.054 * Math.sin(phase / 2) * energy) * (1 - attention) +
        0.13 * attention -
        0.15 * face.groove +
        0.07 * grin,
    );
    hair.rotation.x = -0.042 * pulse + 0.055 * face.accent;
    const blink = playing ? 1 - ease(Math.abs((now % 3.71) - 1.8) / 0.112) : 0;
    const squint = Math.max(pinch, 0.56 * face.release) * (1 - attention);
    const lift = Math.max(attention, grin) - 0.22 * pulse;
    const swing = energy * oscillate(Math.sin, 1.4) + face.accent * 0.38;
    eyes[0](Math.max(blink, squint), lift, pinch, swing);
    eyes[1](Math.max(blink, 0.86 * squint), lift, pinch, swing);
    smile.scale.set(1 + 0.19 * grin - 0.28 * pinch, 1 + 0.42 * grin, 1);
    if (pinch !== lastPinch) {
      for (let i = 0; i < lip.count; i++) lip.setY(i, corners[i].y - corners[i].bend * pinch);
      lip.needsUpdate = true;
      lastPinch = pinch;
    }
    smile.rotation.z = 0.105 * grin - 0.15 * pinch;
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
    const loader = new GLTFLoader();
    const [june, hand] = await Promise.all([
      loader.loadAsync(new URL("./art/june.glb", import.meta.url).href),
      loader.loadAsync(new URL("./art/musician-hand.glb", import.meta.url).href),
    ]);
    const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
    return new JuneStage(room, renderer, june.scene, hand.scene);
  }

  private scene = new T.Scene();
  private camera = new T.OrthographicCamera(-4.8, 4.8, 2.7, -2.7, 0.01, 30);
  private drummer: ReturnType<typeof rig>;
  private kit = buildKit(this.scene);
  private live = false;
  private brushes = true;

  private constructor(
    room: HTMLElement,
    private renderer: T.WebGLRenderer,
    model: T.Group,
    handTemplate: T.Group,
  ) {
    this.scene.add(model);
    this.drummer = rig(model, handTemplate);
    this.camera.position.set(0.52, 6.3, 13);
    this.camera.lookAt(0, 2.27, 1.28);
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
