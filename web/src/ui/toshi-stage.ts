import * as T from "three";
import { GUITAR_STRINGS } from "../core/fretboard";
import type { BarPlan } from "../core/engine";
import type { Reaction } from "./band-chemistry";
import { ease } from "./june-expression";
import { paint } from "./musician-material";
import { follow, solveElbow } from "./motion";
import { stringZ, type Stroke, type ToshiScore } from "./toshi-score";

const V = T.Vector3;
const Q = T.Quaternion;
const { clamp, lerp } = T.MathUtils;
type Part = (name: string) => T.Bone;
type Frame = ReturnType<ToshiScore["sample"]>;

// Solve in the shoulder or hip's parent frame. The hands are children of
// the guitar and each ankle rides a toe pivot planted on the rug.
function limb(upper: T.Bone, lower: T.Bone, pole: T.Bone, goal: T.Bone) {
  const base = upper.parent!;
  const target = () => base.worldToLocal(goal.getWorldPosition(new V()));
  const origin = upper.position.clone();
  const rest = upper.quaternion.clone();
  const distal = rest.clone().multiply(lower.quaternion);
  const first = lower.position.clone().applyQuaternion(rest);
  const second = target().sub(origin).sub(first);
  const a = first.length(), b = second.length();
  first.normalize();
  second.normalize();
  const bend = pole.position.clone().sub(origin);
  return () => {
    const end = target();
    const start = upper.position.copy(origin);
    const length = start.distanceTo(end);
    // Follow long reaches with the shoulder instead of stretching the wrist.
    if (length > a + b - 0.003) start.lerp(end, 1 - (a + b - 0.003) / length);
    const joint = solveElbow(start, end, bend, a, b);
    const forearm = end.sub(joint).normalize();
    upper.quaternion.setFromUnitVectors(first, joint.sub(start).normalize()).multiply(rest);
    lower.quaternion.copy(upper.quaternion).invert()
      .multiply(new Q().setFromUnitVectors(second, forearm)).multiply(distal);
  };
}

function control(bone: T.Bone) {
  const origin = bone.position.clone(), rest = bone.quaternion.clone();
  const turn = new T.Euler(0, 0, 0, "ZYX");
  return (x: number, y = 0, z = 0, dx = 0, dy = 0, dz = 0) => {
    bone.quaternion.setFromEuler(turn.set(x, y, z)).premultiply(rest);
    bone.position.set(dx, dy, dz).applyQuaternion(rest).add(origin);
  };
}

const digits = ["Index", "Middle", "Ring", "Little"];
function fretHand(part: Part) {
  const wrist = part("HandIKL");
  const restZ = wrist.position.z;
  const fingers = digits.map((name, i) => {
    const joints = [1, 2, 3].map(n => part(name + n + "L"));
    const [base, middle, tip] = joints.map(control);
    const a = joints[1].position.y, b = joints[2].position.y;
    const c = [0.09027, 0.09945, 0.0918, 0.08262][i] * 0.9;
    const open = [
      [-0.086, 1.12, 0.86, 0.089], [-0.154, 1.30, 1.24, 0.015],
      [-0.255, 1.32, 1.27, -0.099], [-0.44, 0.77, 1.21, -0.149],
    ][i];
    const toBase = joints[0].matrixWorld.clone().invert().multiply(wrist.matrixWorld);
    const poses = new WeakMap<Stroke, number[]>();
    function pose(hit?: Stroke) {
      if (!hit) return open;
      const cached = poses.get(hit);
      if (cached) return cached;
      const note = hit.notes.find(n => n.finger === i);
      if (!note) return open;
      const pad = new V(note.x - hit.wrist, -0.182 - wrist.position.y,
        stringZ(note.string, note.x) - restZ - hit.height).applyMatrix4(toBase);
      // Fan toward the string, then solve in the plane of the finger.
      // Combine the last two links, relaxing the tip on longer reaches.
      const distance = pad.length();
      const curl = clamp(1.06 + 4 * (0.27 - distance), 0.32, 1.42);
      const reach = Math.hypot(b + c * Math.cos(curl), c * Math.sin(curl));
      const angle = Math.acos(clamp((distance ** 2 - a ** 2 - reach ** 2) / (2 * a * reach), -1, 1));
      const knuckle = Math.atan2(pad.z, Math.hypot(pad.x, pad.y))
        - Math.atan2(reach * Math.sin(angle), a + reach * Math.cos(angle));
      const bend = angle - Math.atan2(c * Math.sin(curl), b + c * Math.cos(curl));
      const angles = [knuckle, Math.max(0, bend), curl, clamp(Math.atan2(-pad.x, pad.y), -0.72, 0.72)];
      poses.set(hit, angles);
      return angles;
    }
    return (f: Frame) => {
      const from = pose(f.before), to = pose(f.after);
      const angle = (j: number) => lerp(lerp(from[j], to[j], f.shift), open[j], f.lift);
      const lift = 0.09 * Math.sin(Math.PI * f.shift) * (from !== to ? 1 : 0);
      base(angle(0) - lift, 0, angle(3));
      middle(angle(1));
      tip(angle(2));
    };
  });
  part("Thumb1L").rotateZ(-1.514).rotateX(1.252);
  return (frame: Frame) => {
    wrist.position.x = frame.wrist;
    wrist.position.z = restZ + frame.height;
    for (const finger of fingers) finger(frame);
  };
}

function pickHand(part: Part) {
  const wrist = part("HandIKR"), start = wrist.position.clone();
  const pivot = new V(0.2706, 0.186, -0.5145);
  const turn = new T.Euler(0, 0, 0, "ZYX");
  const fingers = [...digits, "Thumb"].map((name, i) => {
    const [base, middle, tip] = [1, 2, 3].map(n => control(part(name + n + "R")));
    const [x, y, z, spread] = [
      [0.257, 0.951, 0.622, -0.115], [0.018, 1.117, 0.908, -0.018],
      [0.035, 1.204, 0.977, 0.018], [0, 1.117, 0.942, 0.07], [0.708, -0.089, -0.078, 1.228],
    ][i];
    return (lift: number, sweep: number) => {
      const flex = i === 0 ? 0.08 * lift : 0.16 * sweep + 0.03 * lift;
      base(x - 0.45 * flex, 0, spread);
      middle(y + flex);
      tip(z - 0.42 * flex);
    };
  });
  const strings = GUITAR_STRINGS.map(n => control(part("String" + n)));
  return (f: Frame, now: number) => {
    const lift = 1 - f.touch;
    // Rotate about the pad, keeping the index on the sounding string
    // while the other fingers follow the wrist through the stroke.
    wrist.quaternion.setFromEuler(turn.set(0.57 * f.sweep, 0.22 * f.sweep, 0));
    wrist.position.copy(pivot).applyQuaternion(wrist.quaternion).negate().add(pivot).add(start);
    wrist.position.x += 0.038 * lift;
    wrist.position.y -= 0.065 * lift;
    wrist.position.z += f.sweep;
    for (const finger of fingers) finger(lift, f.sweep);
    strings.forEach((vibrate, row) => {
      const note = f.before?.notes.find(n => n.string === row);
      const age = note ? now - note.time : 0;
      vibrate(0, note && age > 0 && now < note.end ? 0.004 * note.force * Math.sin(65 * age) * Math.exp(-14 * age) : 0);
    });
  };
}

export function rigToshi(model: T.Group) {
  const part: Part = name => model.getObjectByName(name) as T.Bone;
  const mesh = model.getObjectByName("Toshi") as T.SkinnedMesh;
  mesh.material = paint();
  mesh.frustumCulled = false;
  model.updateMatrixWorld(true);
  const limbs = ["L", "R"].flatMap(s => [
    limb(part("Upper" + s), part("Forearm" + s), part("Elbow" + s), part("HandIK" + s)),
    limb(part("Thigh" + s), part("Shin" + s), part("Knee" + s), part("FootIK" + s)),
  ]);
  const fret = fretHand(part), pick = pickHand(part);
  const hips = control(part("Hips")), chest = control(part("Chest")), toe = control(part("ToeL"));
  const guitar = control(part("Guitar")), pouch = control(part("Pouch"));
  const head = control(part("Head")), hair = control(part("Hair")), grin = part("Grin");
  const grinY = grin.position.y;
  const eyes = ["L", "R"].map((s, i) => {
    const eye = part("Eye" + s), pupil = control(eye), brow = control(part("Brow" + s)), lid = control(part("Lid" + s));
    return (look: number, smile: number, blink: number, dip: number) => {
      const x = -0.021 + 0.05 * look;
      pupil(0, 0, 0, x, (i ? -0.32 : 0.32) * x, -0.02 * blink);
      eye.scale.z = 1 - 0.978 * blink;
      lid(0.018 * blink, 0, 0, 0, 0, -0.018 * blink);
      const raise = 0.014 * dip + 0.054 * smile * (i ? 1 : -0.33) - 0.024 * blink;
      brow(0, (i ? -1 : 1) * 0.12 * look - 0.073 * blink, 0, 0, -0.006 + 0.35 * raise, raise);
    };
  });
  const level = follow(13), punch = follow(26), turn = follow(14), across = follow(14);
  const smile = follow(13), nod = follow(21), player = follow(9);
  let previous: ToshiScore | undefined, last = 0;
  return (score: ToshiScore, now: number, beat: number, plan?: BarPlan, cue?: Reaction, reply = 0) => {
    const dt = previous === score ? now - last : Infinity;
    previous = score;
    last = now;
    const f = score.sample(now);
    const energy = level(plan ? 0.49 + 0.17 * plan.level : 0, dt);
    const accent = punch(f.accent, dt);
    const look = turn(cue?.look ?? 0, dt);
    const angle = across((cue?.look ?? 0) * (cue?.target === "drums" ? 0.71 : 0.48), dt);
    const listen = player(reply, dt) * (1 - look);
    const answer = nod(cue?.nod ?? 0, dt);
    const joy = smile(Math.max(cue?.grin ?? 0, listen), dt);
    const phase = beat * 2 * Math.PI;
    const pulse = energy * Math.cos(phase - 0.42), dip = energy * Math.cos(phase - 0.9);
    const sway = energy * Math.sin(phase / 4 - 0.73), breath = energy * Math.sin(phase / 8);
    const lean = (1 - f.lift) * (1 - look - listen);
    hips(0.009 * dip, 0.027 * sway, 0.031 * sway, 0.115 * sway, 0.03 * breath, -0.039 - 0.052 * pulse - 0.073 * accent);
    chest(0.035 * dip + 0.063 * lean - 0.029 * look, 0.04 * breath + 0.08 * look, -0.058 * sway - 0.051 * lean);
    guitar(-0.012 * dip, 0.05 * sway + 0.027 * dip - 0.046 * accent, 0.028 * breath, 0.021 * sway, -0.011, 0.021 * dip);
    toe(-0.214 - 0.174 * pulse + 0.017 * breath);
    pouch(0.046 * energy * Math.sin(phase - 1.35), 0.079 * sway, 0.036 * sway);
    head(0.04 + 0.121 * energy * Math.cos(phase - 1.24) + 0.14 * lean + 0.08 * accent - 0.14 * (look + listen) + 0.19 * answer,
      0.092 * energy * Math.sin(phase / 2 - 0.51) + 0.081 * look, -0.265 + angle - 0.29 * listen + 0.068 * sway + 0.071 * lean);
    hair(0.042 * energy * Math.sin(phase - 1.89), 0.033 * sway, 0, 0, 0, 0.015 * energy * Math.sin(phase - 1.62));
    const blink = plan ? 1 - ease(Math.abs(now % 3.97 - 1.24) / 0.105) : 0;
    for (const eye of eyes) eye(look - listen, joy, blink, dip);
    grin.scale.set(1 + 0.06 * joy, 1, 1 + 0.36 * joy);
    grin.position.y = grinY - 0.018 * joy;
    fret(f);
    pick(f, now);
    for (const move of limbs) move();
  };
}
