import * as T from "three";
import type { BarPlan } from "../core/engine";
import type { Reaction } from "./band-chemistry";
import { DomScore, fretOffsets, type BassNote } from "./dom-score";
import { ease } from "./june-expression";
import { paint } from "./june-kit";
import { follow, solveElbow } from "./motion";
import { musicianHand } from "./musician-hand";

const V = T.Vector3;
const lerp = T.MathUtils.lerp;
const digits = ["Index", "Middle", "Ring", "Little"] as const;
type Digit = (typeof digits)[number];
type Shape = [number, number, number, number];
type Gesture = ReturnType<DomScore["sample"]>;

// Distances measured on the four-string instrument. Local X points toward
// the tuners, Y across the neck toward E, Z out toward the finger pads.
function stringY(string: number, x: number) {
  const saddle = -0.592 + 0.012 * (3 - string);
  return (string - 1.5) * lerp(0.106, 0.062, (x - saddle) / (3.368 - saddle));
}

// Solve in the first knuckle's rest frame. Spread sets the bending plane.
// Keep a rounded tip and treat the final two bones as one bent link.
function contact(model: T.Object3D, name: Digit, target: T.Vector3, tip: number): Shape {
  const base = model.getObjectByName(name + 1)!;
  const local = base.worldToLocal(target);
  const a = model.getObjectByName(name + 2)!.position.length();
  const b = model.getObjectByName(name + 3)!.position.length();
  const c = { Index: 0.059, Middle: 0.065, Ring: 0.060, Little: 0.054 }[name];
  const angle = T.MathUtils.degToRad(tip);
  const along = b + c * Math.cos(angle), across = c * Math.sin(angle);
  const second = Math.hypot(along, across);
  const hinge = Math.acos(T.MathUtils.clamp((local.lengthSq() - a * a - second * second) / (2 * a * second), -1, 1));
  const bend = Math.atan2(local.z, Math.hypot(local.x, local.y)) -
    Math.atan2(second * Math.sin(hinge), a + second * Math.cos(hinge));
  const deg = T.MathUtils.radToDeg;
  return [deg(bend), deg(hinge - Math.atan2(across, along)), tip, deg(Math.atan2(-local.x, local.y))];
}

type Part = (name: string) => T.Mesh;

// Dom's arms are continuous meshes. Blend the two rotations around the
// elbow so sliding down the neck doesn't open a seam at the joint.
function arm(part: Part, side: string, grip: T.Object3D, bass: T.Object3D) {
  const sleeve = part("Sleeve" + side);
  const original = part("Arm" + side);
  const shoulder = sleeve.position, elbow = part("Elbow" + side).position;
  const socket = new V(-0.138, side === "L" ? -0.053 : 0.053, -0.05).multiplyScalar(2.04);
  const wrist = () => {
    grip.updateMatrix();
    return socket.clone().applyMatrix4(grip.matrix).applyMatrix4(bass.matrix);
  };
  const end = wrist();
  const upper = elbow.clone().sub(shoulder);
  const lower = end.clone().sub(elbow);
  const a = upper.length(), b = lower.length();
  upper.normalize();
  lower.normalize();
  const pole = elbow.clone().sub(shoulder.clone().lerp(end, 0.5));
  const geometry = original.geometry;
  const joints = [], weights = [];
  const p = new V();
  for (let i = 0; i < geometry.attributes.position.count; i++) {
    p.fromBufferAttribute(geometry.attributes.position, i).sub(elbow);
    const forearm = ease(0.5 + p.dot(upper) + p.dot(lower));
    joints.push(0, 1, 0, 0);
    weights.push(1 - forearm, forearm, 0, 0);
  }
  geometry.setAttribute("skinIndex", new T.Uint16BufferAttribute(joints, 4));
  geometry.setAttribute("skinWeight", new T.Float32BufferAttribute(weights, 4));
  const skin = new T.SkinnedMesh(geometry, original.material);
  const top = new T.Bone(), bottom = new T.Bone();
  top.position.copy(shoulder);
  bottom.position.copy(elbow);
  skin.add(top, bottom);
  skin.bind(new T.Skeleton([top, bottom]));
  skin.frustumCulled = false;
  skin.name = original.name;
  original.parent!.add(skin);
  original.removeFromParent();
  return () => {
    const to = wrist();
    const joint = solveElbow(shoulder, to, pole, a, b);
    top.quaternion.setFromUnitVectors(upper, joint.clone().sub(shoulder).normalize());
    sleeve.quaternion.copy(top.quaternion);
    bottom.position.copy(joint);
    bottom.quaternion.setFromUnitVectors(lower, to.sub(joint).normalize());
  };
}

function hand(part: Part, side: "L" | "R", template: T.Group, material: T.Material) {
  const left = side === "L";
  const grip = part("Grip" + side), bass = part("Bass");
  bass.attach(grip);
  const { model, pose } = musicianHand(template, side, material);
  // Blender mirrors Dom's right hand over the thumb axis.
  model.scale.multiplyScalar(2.04);
  if (!left) model.rotation.z = Math.PI;
  const mesh = model.getObjectByName("Hand") as T.SkinnedMesh;
  mesh.geometry = mesh.geometry.clone();
  const tint = mesh.geometry.attributes.color;
  const skin = new T.Color(0x8f462f), nail = new T.Color(0xa45740);
  for (let i = 0; i < tint.count; i++) {
    const color = tint.getX(i) > 0.12 ? skin : nail;
    tint.setXYZ(i, color.r, color.g, color.b);
  }
  grip.add(model);
  const moveArm = arm(part, side, grip, bass);
  const origin = grip.position.clone();
  const rest: Shape[] = left
    ? [[8, 60, 45, 6], [8, 59, 55, 0], [6, 51, 47, -6], [7, 37, 42, -9]]
    : [[-4, 27, 23, 7], [-18, 65, 42, 1], [-14, 65, 68, -1], [-14, 52, 72, -4]];
  const offset = left ? fretOffsets : [0.04, -0.103];
  // Precompute one contact per finger/string. A fret shift translates
  // the whole grip, so these joint solutions can be shared across notes.
  const shapes = offset.map((dx, i) => {
    const x = left ? origin.x + dx : dx;
    return [0, 1, 2, 3].map((string) => {
      const y = stringY(string, x);
      const lift = left ? (y - 0.055) * 0.48 : (y - 0.05) * 0.73;
      const target = new V(x, y - lift, left ? 0.233 : 0.237);
      return { lift, y, angles: contact(model, digits[i], bass.localToWorld(target), rest[i][2]) };
    });
  });
  if (!left) {
    pose("Ring", ...rest[2]);
    model.getObjectByName("Ring1")!.attach(part("Signet"));
  }

  function shape(note?: BassNote) {
    if (!note || (left && note.finger < 0)) return;
    const i = left ? note.finger : note.pluck;
    const base = shapes[i][note.string];
    // The string spacing widens as the palm slides towards the bridge.
    const taper = left ? stringY(note.string, note.shift + offset[i]) - base.y : 0;
    return { lift: base.lift + taper, angles: base.angles };
  }
  return ({ before, after, mix, settle, reach, touch, pull, press }: Gesture) => {
    const from = shape(before), to = shape(after);
    const slide = (start: number, end: number, idle = 0) => lerp(lerp(start, idle, settle), end, mix);
    const lift = slide(from?.lift ?? 0, to?.lift ?? 0);
    grip.position.y = origin.y + lift;
    if (left) {
      grip.position.x = slide(before?.shift ?? origin.x, after?.shift ?? origin.x, origin.x);
      pose("Thumb", 73 - 70 * lift, -14, -10, -90);
    } else {
      pose("Thumb", 19, 13, 8, -72);
    }
    for (let i = 0; i < shapes.length; i++) {
      const down = (left ? before?.finger : before?.pluck) === i;
      const next = (left ? after?.finger : after?.pluck) === i;
      const angle = (j: number) => {
        const neutral = rest[i][j];
        const start = down && from ? lerp(neutral, from.angles[j], left ? press : touch) : neutral;
        return next && to ? lerp(start, to.angles[j], reach) : start;
      };
      const curl = !left && down ? pull : 0;
      pose(digits[i], angle(0) - 4 * curl, angle(1) + 24 * curl, angle(2) + 15 * curl, angle(3));
    }
    moveArm();
  };
}

export function rigDom(model: T.Group, template: T.Group) {
  const part = (name: string) => model.getObjectByName("Dom" + name) as T.Mesh;
  const material = paint();
  model.traverse((node) => {
    if (node instanceof T.Mesh) node.material = material;
  });
  const body = part("Body"), head = part("Head");
  const mouth = part("Grin");
  head.attach(mouth);
  const strings = ["G", "D", "A", "E"].map((name) => {
    const string = part("String" + name);
    const finish = paint();
    string.material = finish;
    return finish.uniforms.hit;
  });
  const left = hand(part, "L", template, material);
  const right = hand(part, "R", template, material);
  const eyes = ["L", "R"].map((side) => {
    const eye = part("Eye" + side), lid = part("Lid" + side), brow = part("Brow" + side);
    head.attach(eye);
    head.attach(lid);
    head.attach(brow);
    const top = lid.position.y;
    return (blink: number, lift: number) => {
      eye.scale.y = Math.max(0.01, 1 - blink);
      lid.position.y = top - 0.08 * blink;
      brow.position.y = top + 0.037 * lift;
    };
  });
  // Bass, strap, both arms and neck move together above planted feet.
  const torso = new T.Group();
  torso.position.copy(body.position);
  const legs = part("Legs");
  const upperBody = new T.Group();
  upperBody.position.copy(body.position).negate();
  for (const child of [...model.children]) if (child !== legs) upperBody.add(child);
  torso.add(upperBody);
  model.add(torso);
  const base = torso.position.clone();
  const fretHand = part("GripL");
  const pivot = new T.Group();
  const neck = head.position.clone();
  neck.y -= 0.42;
  pivot.position.copy(neck);
  const chinClearance = new V(0.06, 0.105, 0.34);
  upperBody.add(pivot);
  pivot.attach(head);
  const shadow = new T.Mesh(new T.CircleGeometry(1, 40), new T.MeshBasicMaterial({ color: 0x100f1e }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.scale.set(2.04, 0.98, 1);
  shadow.position.set(0, -0.018, 0.12);
  model.add(shadow);
  const level = follow(14), focus = follow(10), bounce = follow(23);
  const turn = follow(17), toKeys = follow(17), approval = follow(26), smile = follow(16), listen = follow(8);
  let previous: DomScore | undefined;
  let last = 0;
  return (score: DomScore, now: number, beat: number, plan?: BarPlan, reaction?: Reaction, reply = 0) => {
    const dt = previous === score ? now - last : Infinity;
    previous = score;
    last = now;
    const frame = score.sample(now);
    const { before, accent, settle } = frame;
    left(frame);
    right(frame);
    strings.forEach((hit, i) => {
      hit.value = before?.string === i ? before.force * Math.exp(-13 * (now - before.time)) : 0;
    });

    // A slower weight transfer than June's, with a small delayed nod on the
    // backbeat. Look down the neck on a shift and back up during a break.
    const energy = level(plan ? 0.46 + 0.16 * plan.level : 0, dt);
    const punch = bounce(accent, dt);
    const phase = beat * Math.PI;
    const sway = Math.sin(phase / 2 - 0.44) * energy;
    const dip = (0.5 + 0.5 * Math.cos(2 * phase - 0.74)) * energy;
    const glance = focus((1 - settle * (1 - frame.mix)) * Math.min(1, Math.abs(fretHand.position.x - 2.65) * 1.6), dt);
    // The kit and keys are on opposite sides of Dom. Smooth the direction
    // too, so changing partners mid-gesture never flips his head.
    const partner = turn(reaction?.look ?? 0, dt);
    const towardKeys = toKeys(reaction?.target === "chords" ? reaction.look : 0, dt);
    const direction = 2 * towardKeys - partner;
    const replyNod = approval(reaction?.nod ?? 0, dt);
    const player = listen(reply, dt) * (1 - partner);
    const grin = smile(Math.max(reaction?.grin ?? 0, player), dt);
    const fretboard = 1 - partner - player;
    torso.position.copy(base);
    torso.position.x += 0.10 * sway + 0.06 * direction;
    torso.position.y -= 0.072 * dip + 0.041 * punch + 0.035 * replyNod;
    torso.rotation.set(0.025 * dip, -0.07 * sway + 0.11 * direction, -0.044 * sway + 0.013 * energy * Math.sin(phase));
    // Lead with the chin as he turns. A fixed neck pivot swings the beard
    // behind the raised lapel at the bottom of the answering nod.
    pivot.position.copy(neck).addScaledVector(chinClearance, partner);
    pivot.rotation.set(
      (0.142 * dip + 0.07 * punch + 0.16 * glance) * fretboard + 0.245 * partner - 0.09 * towardKeys + 0.15 * replyNod - 0.13 * player,
      (0.28 * glance - 0.1 * sway) * fretboard + 0.65 * direction + 0.13 * player,
      0.07 * Math.sin(phase - 0.5) * energy - 0.058 * sway - 0.31 * direction + 0.11 * player,
    );
    mouth.scale.set(1 + 0.16 * grin, 1 + 0.32 * grin, 1);
    const blink = plan ? 1 - ease(Math.abs((now % 4.17) - 2.13) / 0.12) : 0;
    const squint = Math.max(blink, 0.44 * grin + 0.34 * replyNod);
    eyes[0](squint, 0.4 * dip + punch + 1.1 * player + 0.4 * partner);
    eyes[1](squint, punch - 0.32 * dip + 1.2 * partner);
  };
}
