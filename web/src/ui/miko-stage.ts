import * as T from "three";
import type { BarPlan } from "../core/engine";
import type { Reaction } from "./band-chemistry";
import { ease } from "./june-expression";
import { paint } from "./june-kit";
import { follow, solveElbow } from "./motion";
import type { MikoScore, Side } from "./miko-score";
import poses from "./art/miko-poses.json";

const V = T.Vector3;
const rad = T.MathUtils.degToRad;
const lerp = T.MathUtils.lerp;
type Frame = ReturnType<MikoScore["sample"]>;
type Part = (name: string) => T.Bone;

// The rig's Master bone carries Blender's Z-up to Y-up conversion. Work
// inside that frame, independent of the piano's angle on the stage.
function arm(part: Part, side: Side) {
  const spine = part("Spine"), upper = part("Upper" + side), lower = part("Lower" + side);
  const wrist = part("HandIK" + side);
  const pivot = spine.position.clone().add(part("Seat").position);
  const restUpper = upper.quaternion.clone();
  const restLower = restUpper.clone().multiply(lower.quaternion);
  const elbow = lower.position.clone().applyQuaternion(restUpper).add(upper.position).add(pivot);
  const shoulder = upper.position.clone();
  const first = lower.position.clone().applyQuaternion(restUpper);
  const second = wrist.position.clone().sub(elbow);
  const a = first.length(), b = second.length();
  first.normalize();
  second.normalize();
  const pole = part("Elbow" + side).position.clone().add(part("Seat").position);
  pole.add(new V(side === "L" ? 0.1 : -0.1, 0, 0.354));
  const origin = wrist.position.clone();
  return () => {
    const start = shoulder.clone().applyQuaternion(spine.quaternion).add(pivot);
    const target = wrist.position.clone();
    // Let the shoulder come forward for the far ends of the keyboard.
    // Keep the forearm attached even in an unusually wide voicing.
    const distance = start.distanceTo(target);
    if (distance > a + b - 0.003) start.lerp(target, 1 - (a + b - 0.003) / distance);
    const bend = pole.clone().sub(start);
    bend.x += 0.6 * (target.x - origin.x);
    upper.position.copy(start).sub(pivot).applyQuaternion(spine.quaternion.clone().invert());
    const joint = solveElbow(start, target, bend, a, b);
    const forearm = wrist.position.clone().sub(joint);
    const rotation = new T.Quaternion().setFromUnitVectors(first, joint.sub(start).normalize()).multiply(restUpper);
    upper.quaternion.copy(spine.quaternion).invert().multiply(rotation);
    lower.quaternion.copy(rotation).invert()
      .multiply(new T.Quaternion().setFromUnitVectors(second, forearm.normalize())).multiply(restLower);
  };
}

function hand(part: Part, side: Side) {
  const sign = side === "L" ? 1 : -1;
  const moveArm = arm(part, side);
  const wrist = part("HandIK" + side);
  // Fitted to the skinned pads at full key travel. Each row holds the
  // three flexion angles and spread, in degrees. Naturals first, then
  // accidentals, with inward / centre / outward variants for each.
  const fingers = ["Thumb", "Index", "Middle", "Ring", "Little"].map((name, i) => {
    const shapes = poses[side][i];
    const rest = shapes[i ? 1 : 0];
    const bones = [1, 2, 3].map(j => part(name + j + side));
    const base = bones.map(b => b.quaternion.clone());
    const turn = new T.Euler();
    return (frame: Frame, phase: number) => {
      const before = frame.before?.[side].touches.find(t => t.finger === i);
      const after = frame.after?.[side].touches.find(t => t.finger === i);
      const from = before ? frame.depth(before.note) : 0;
      const to = after ? frame.depth(after.note) : 0;
      const lift = 1 - from - to;
      const amount = (i === 0 ? 18 : 10) + 1.2 * Math.sin(phase + i * 1.15);
      const contact = (t: typeof before) => {
        if (!t || !i) return rest;
        return shapes[(t.note.black ? 4 : 1) + 2 * t.offset];
      };
      const start = contact(before), end = contact(after);
      const angle = (j: number) => lift * rest[j] + from * start[j] + to * end[j];
      // Carry the relaxed arch through the release. Lift from the base
      // without bending it backwards or curling the fingertip underneath.
      const set = (j: number, x: number, fan = 0) => {
        turn.set(rad(x), 0, rad(sign * fan), "ZYX");
        bones[j].quaternion.setFromEuler(turn).premultiply(base[j]);
      };
      set(0, angle(0) - amount * lift, angle(3) + (i === 4 ? 9 : 0) * lift);
      set(1, angle(1) - (i === 2 ? 6 : 2) * lift);
      set(2, angle(2) - 3 * lift);
      return from + to;
    };
  });
  return (frame: Frame, phase: number) => {
    let pressed = 0;
    for (const finger of fingers) pressed = Math.max(pressed, finger(frame, phase));
    const lift = (1 - pressed) * (0.049 + 0.065 * frame.pickup + 0.007 * Math.sin(phase));
    wrist.position.set((side === "L" ? 0.271 : -0.29) - 0.106 * frame[side], -1.453 + 0.33 * lift, 2.882 + lift);
    wrist.rotation.set(rad(-11) + 0.32 * lift, sign * (rad(1.5) + 0.22 * lift), sign * rad(3.4), "ZYX");
    moveArm();
    return pressed;
  };
}

export function rigMiko(model: T.Group) {
  const part: Part = name => model.getObjectByName(name) as T.Bone;
  const face = model.getObjectByName("Expression") as T.SkinnedMesh;
  const material = paint();
  const keys = new Map<number, T.Bone>();
  model.traverse(node => {
    if (node instanceof T.Mesh) {
      node.material = material;
      node.frustumCulled = false;
    }
    if (node instanceof T.Bone && node.name.startsWith("Key")) keys.set(Number(node.name.slice(3, 6)), node);
  });
  const morph = (name: string, value: number) => {
    face.morphTargetInfluences![face.morphTargetDictionary![name]] = value;
  };
  const left = hand(part, "L"), right = hand(part, "R");
  const spine = part("Spine"), head = part("Head"), curl = part("Sprout"), frog = part("Charm");
  const foot = part("HeelR"), pedal = part("Damper"), heel = part("HeelL");
  const heelRest = heel.quaternion.clone(), footRest = foot.quaternion.clone();
  // Remove the sculpted three-quarter head turn before aiming her gaze.
  const neutral = new T.Quaternion().setFromEuler(new T.Euler(rad(-17.26), rad(-21.53), rad(60.96), "ZYX")).invert();
  const shadow = new T.Mesh(new T.CircleGeometry(1, 48), new T.MeshBasicMaterial({ color: 0x100f1e }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.scale.set(0.84, 0.64, 1);
  shadow.position.set(0, -0.006, 0.36);
  model.add(shadow);
  const level = follow(12), listen = follow(9), punch = follow(24);
  const partner = follow(15), toJune = follow(15), nod = follow(22);
  const smile = follow(13), thanks = follow(10);
  let previous: MikoScore | undefined, last = 0;
  return (score: MikoScore, now: number, beat: number, plan?: BarPlan, reply = 0, cue?: Reaction) => {
    const dt = score === previous ? now - last : Infinity;
    previous = score;
    last = now;
    const frame = score.sample(now);
    for (const key of keys.values()) key.rotation.x = 0;
    for (const chord of [frame.before, frame.after]) {
      if (!chord) continue;
      for (const note of chord.notes) {
        const key = keys.get(note.pitch)!;
        key.rotation.x = Math.min(key.rotation.x, -(note.black ? 0.104 : 0.047) * frame.depth(note));
      }
    }
    const energy = level(plan ? 0.42 + 0.16 * plan.level : 0, dt);
    const accent = punch(frame.accent, dt);
    // Miko can lead a conversation while comping. Look up across the kit
    // for June, or closer to the audience for Dom. Only turn to the
    // player once they release a phrase that locked in with the band.
    const glance = partner(cue?.look ?? 0, dt);
    const across = toJune(cue?.target === "drums" ? cue.look : 0, dt);
    const answer = nod(cue?.nod ?? 0, dt);
    const player = thanks(reply, dt);
    const attention = listen(plan ? (plan.kind === "count_in" ? 1 : 0.65 * frame.pause) : 0.75, dt);
    const audience = lerp(attention, 1, player) * (1 - glance);
    const grin = smile(Math.max(cue?.grin ?? 0, reply), dt);
    const phase = beat * Math.PI;
    const sway = energy * Math.sin(phase / 2 - 0.6);
    const dip = energy * Math.cos(phase * 2 - 0.9);
    const reach = T.MathUtils.clamp((frame.L + frame.R) / 14, -1, 1);
    spine.rotation.set(0.035 + 0.04 * dip + 0.048 * accent, 0.04 * sway - 0.19 * reach, 0.05 * sway - 0.11 * reach, "ZYX");
    const reading = 1 - audience - glance;
    head.rotation.set(
      (0.08 + 0.08 * dip + 0.07 * accent) * reading - 0.13 * audience - 0.18 * glance + 0.16 * answer,
      -0.1 + 0.1 * sway + 0.19 * glance - 0.08 * player * audience,
      (0.41 - 0.19 * reach) * reading + 1.08 * audience + 0.24 * player * audience + 0.27 * glance - 0.25 * across + 0.07 * sway,
      "ZYX",
    );
    head.quaternion.multiply(neutral);
    curl.rotation.set(0.09 * sway, 0.14 * energy * Math.sin(phase - 0.7), 0);
    frog.rotation.set(0.13 * accent, 0.04 * sway, 0);
    const blink = plan ? 1 - ease(Math.abs(now % 4.63 - 1.23) / 0.124) : 0;
    morph("Blink.L", blink);
    morph("Blink.R", blink);
    morph("Brow.L", 0.16 + 0.42 * (audience + glance) - 0.38 * blink);
    morph("Brow.R", 0.35 + 0.36 * accent + 0.16 * sway);
    morph("Focus", Math.max(0, 0.88 - 0.8 * (audience + glance) - 0.34 * grin));
    morph("Glance", -0.4 * reach * reading + 0.5 * audience - 0.39 * glance);
    const hold = Math.max(left(frame, phase * 0.5), right(frame, phase * 0.5 + 1.2));
    foot.quaternion.copy(footRest);
    foot.rotateX(-0.07 * energy * (1 - Math.cos(phase)));
    pedal.rotation.x = -0.038 * (1 - hold);
    heel.quaternion.copy(heelRest);
    heel.rotateX(pedal.rotation.x);
  };
}
