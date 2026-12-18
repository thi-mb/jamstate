import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { Stroke, Voice } from "./june-score";

const V = T.Vector3;
// June faces +Z. The snare sits between her knees, the floor tom beside
// her right leg, and the rack toms above the far end of the kick.
const pads = {
  kick: new V(0, 0.78, 2.64),
  snare: new V(0.06, 2.1, 1.34),
  tomHi: new V(-0.54, 2.06, 2.28),
  tomMid: new V(0.49, 2.04, 2.38),
  tomLo: new V(-1.82, 1.82, 1.48),
  clap: new V(1.26, 1.72, 2.02),
  hat: new V(1.53, 2.39, 1.12),
  crash: new V(2.21, 3.16, 2.05),
  ride: new V(-2.56, 2.61, 1.81),
};
const hatRadius = 0.502;
const hatTilt = new T.Euler();
const openGap = 0.03;
const rideRadius = 0.698;
const crashRadius = 0.624;
const rideTilt = new T.Euler(-0.09, 0, -0.15);
const crashTilt = new T.Euler(-0.095, 0, 0.11);

// Use one radial cross-section for both the rendered metal and stick targets.
function cymbalProfile(radius: number) {
  return [
    [0, 0.115],
    [0.088, 0.113],
    [0.16, 0.049],
    [radius - 0.03, 0.008],
    [radius, 0],
    [radius, -0.015],
    [0, 0.04],
  ];
}

function cymbalPoint(center: T.Vector3, tilt: T.Euler, radius: number, x: number, z: number) {
  const r = Math.hypot(x, z);
  const profile = cymbalProfile(radius);
  const i = profile.findIndex(([distance], index) => index > 0 && distance >= r);
  if (i < 0) throw new RangeError("Strike outside cymbal");
  const [inner, high] = profile[i - 1];
  const [outer, low] = profile[i];
  const y = T.MathUtils.mapLinear(r, inner, outer, high, low);
  return new V(x, y, z).applyEuler(tilt).add(center);
}

const hatPoint = cymbalPoint(pads.hat, hatTilt, hatRadius, -0.35, 0.24);
const at = (p: T.Vector3, x: number, y: number, z: number) => p.clone().add(new V(x, y, z));
export const contacts: Record<Voice, T.Vector3> = {
  ...pads,
  stick: at(pads.snare, -0.37, 0.02, 0.16),
  hat: hatPoint,
  pedalHat: pads.hat,
  openHat: at(hatPoint, 0, openGap, 0),
  crash: cymbalPoint(pads.crash, crashTilt, crashRadius, -0.32, -0.31),
  ride: cymbalPoint(pads.ride, rideTilt, rideRadius, 0.275, -0.355),
  bell: cymbalPoint(pads.ride, rideTilt, rideRadius, 0.05, -0.066),
};

// Two bands of warm illustrated shading from June's Blender palette.
export function paint() {
  return new T.ShaderMaterial({
    vertexColors: true,
    side: T.DoubleSide,
    uniforms: { hit: { value: 0 } },
    vertexShader: `
      #include <skinning_pars_vertex>
      #include <morphtarget_pars_vertex>
      varying vec3 tint, n;
      void main(){
        vec3 objectNormal = normal;
        vec3 transformed = position;
        #include <morphtarget_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <skinning_vertex>
        tint = color.rgb;
        n = normalMatrix * objectNormal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed,1.);
      }`,
    fragmentShader: `
      uniform float hit;
      varying vec3 tint, n;
      void main(){
        vec3 normal = normalize(n) * (gl_FrontFacing ? 1. : -1.);
        float d = dot(normal, normalize(vec3(-.52,.69,.67)));
        vec3 shade = mix(vec3(.53,.35,.54), vec3(1.), smoothstep(.06,.21,d));
        vec3 c = tint * (shade + vec3(.33,.24,.18)*smoothstep(.74,.84,d));
        c *= .78 + .22*smoothstep(.03,.32,normal.z);
        // Amber edge from the studio pendant, with a cooler window rim.
        float rim = smoothstep(.55,.95,1.-abs(normal.z));
        c += rim * (vec3(.52,.18,.042)*max(0.,normal.y-.44*normal.x)
             + vec3(.024,.061,.131)*max(0.,normal.x));
        c += vec3(1.,.54,.17)*hit*(.23+.54*tint);
        gl_FragColor=vec4(c,1.);
        #include <colorspace_fragment>
      }`,
  });
}

const chrome = 0xd3b99c,
  gold = 0xe8a044,
  dark = 0x382636,
  cream = 0xffe8bb;

// One draw call per moving assembly, including all its trim and hardware.
class Assembly {
  private pieces: T.BufferGeometry[] = [];

  add(g: T.BufferGeometry, color: number, x = 0, y = 0, z = 0) {
    const c = new T.Color(color);
    const colors = new Float32Array(g.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) c.toArray(colors, i);
    g.setAttribute("color", new T.BufferAttribute(colors, 3));
    g.deleteAttribute("uv");
    this.pieces.push(g.translate(x, y, z));
  }

  disk(radius: number, thickness: number, y: number, color: number) {
    this.add(new T.CylinderGeometry(radius, radius, thickness, 48), color, 0, y);
  }

  mesh() {
    return new T.Mesh(mergeGeometries(this.pieces), paint());
  }
}

function drum(r: number, depth: number, shell: number) {
  const a = new Assembly();
  a.disk(r, depth, -depth / 2, shell);
  for (const y of [-depth, -0.024]) {
    a.disk(r + 0.025, 0.061, y, dark);
    a.disk(r + 0.031, 0.043, y + 0.002, chrome);
  }
  a.disk(r - 0.018, 0.015, 0.002, cream);
  a.disk(r + 0.003, 0.02, -depth * 0.71, 0xff9651);
  for (let i = 0; i < 10; i++) {
    const theta = (Math.PI * i) / 5;
    const x = Math.sin(theta) * (r + 0.02),
      z = Math.cos(theta) * (r + 0.02);
    a.add(new T.CylinderGeometry(0.012, 0.012, depth, 6), chrome, x, -depth / 2, z);
    a.add(new T.CylinderGeometry(0.028, 0.028, depth * 0.47, 8), chrome, x, -depth * 0.52, z);
  }
  return a;
}

function cymbal(radius: number) {
  const a = new Assembly();
  const profile = cymbalProfile(radius);
  a.add(
    new T.LatheGeometry(
      profile.map(([x, y]) => new T.Vector2(x, y)),
      64,
    ),
    gold,
  );
  for (const r of [0.21, radius - 0.055, radius - 0.08]) {
    a.add(new T.TorusGeometry(r, 0.006, 4, 48).rotateX(Math.PI / 2), 0xffda82, 0, (0.05 * (radius - r)) / (radius - 0.14));
  }
  a.disk(0.056, 0.082, 0.128, dark);
  a.disk(0.016, 0.23, 0.13, chrome);
  return a.mesh();
}

function bassDrum() {
  const a = drum(0.723, 0.83, 0xb64234);
  a.disk(0.681, 0.012, 0.011, 0x202032);
  // A sleepy cat, matching the embroidery on June's shirt.
  a.add(new T.TorusGeometry(0.555, 0.011, 6, 56).rotateX(Math.PI / 2), gold, 0, 0.017);
  a.add(new T.SphereGeometry(0.31, 32, 16).scale(1.17, 0.05, 0.86), cream, 0, 0.023, 0.02);
  for (const sign of [-1, 1]) {
    a.add(new T.ConeGeometry(0.15, 0.3, 3).rotateX(-Math.PI / 2).rotateY(-sign * 0.33), cream, sign * 0.219, 0.016, -0.192);
    a.add(new T.BoxGeometry(0.137, 0.01, 0.032).rotateY(-sign * 0.19), dark, sign * 0.155, 0.046, 0.026);
  }
  a.add(new T.SphereGeometry(0.037, 12, 6), 0xd9613b, 0, 0.043, 0.098);
  return a.mesh();
}

function clapPad() {
  const a = new Assembly();
  a.add(new T.BoxGeometry(0.61, 0.125, 0.455), dark, 0, -0.07);
  a.add(new T.BoxGeometry(0.56, 0.026, 0.41), 0x39b6a7);
  for (const x of [-0.11, 0, 0.11]) a.add(new T.BoxGeometry(0.038, 0.01, 0.17), cream, x, 0.014);
  return a.mesh();
}

export function buildKit(scene: T.Object3D) {
  const parts = {
    kick: bassDrum(),
    snare: drum(0.426, 0.29, 0x27928e).mesh(),
    tomHi: drum(0.414, 0.34, 0xd94c34).mesh(),
    tomMid: drum(0.477, 0.38, 0xcf4537).mesh(),
    tomLo: drum(0.523, 0.72, 0xb83d34).mesh(),
    clap: clapPad(),
    ride: cymbal(rideRadius),
    hat: cymbal(hatRadius),
    crash: cymbal(crashRadius),
  };
  // Dip the struck side around the stand, then settle back to its own tilt.
  function mountCymbal(key: "ride" | "hat" | "crash", tilt: T.Euler, amplitude: number) {
    const mesh = parts[key];
    const rest = mesh.quaternion.setFromEuler(tilt).clone();
    const axis = contacts[key]
      .clone()
      .sub(pads[key])
      .cross(new V(0, -1, 0))
      .normalize();
    return (swing: number) => mesh.quaternion.setFromAxisAngle(axis, amplitude * swing).multiply(rest);
  }
  const rock = {
    ride: mountCymbal("ride", rideTilt, 0.122),
    crash: mountCymbal("crash", crashTilt, 0.22),
    hat: mountCymbal("hat", hatTilt, 0.045),
  };
  parts.tomHi.rotation.set(-0.12, 0, -0.05);
  parts.tomMid.rotation.set(-0.11, 0, 0.05);
  const stands = new Assembly();
  function tube(from: T.Vector3, to: T.Vector3, radius: number) {
    const axis = to.clone().sub(from);
    const center = from.clone().lerp(to, 0.5);
    const rod = new T.CylinderGeometry(radius, radius, axis.length(), 10);
    rod.applyQuaternion(new T.Quaternion().setFromUnitVectors(new V(0, 1, 0), axis.normalize()));
    stands.add(rod, chrome, center.x, center.y, center.z);
  }

  function foot(from: T.Vector3, x: number, z: number) {
    tube(from, new V(x, 0.03, z), 0.021);
    stands.add(new T.CylinderGeometry(0.04, 0.04, 0.06, 8), dark, x, 0.03, z);
  }

  for (const key of Object.keys(parts) as (keyof typeof parts)[]) {
    const p = pads[key];
    const mesh = parts[key];
    mesh.position.copy(p);
    mesh.name = key;
    scene.add(mesh);
    if (key === "kick" || key === "tomHi" || key === "tomMid" || key === "tomLo") continue;
    const base = new V(p.x, 0.38, p.z);
    tube(base, p, 0.02);
    stands.add(new T.CylinderGeometry(0.04, 0.04, 0.14, 10), dark, p.x, 0.89, p.z);
    for (let i = 0; i < 3; i++) {
      const angle = (i * 2 * Math.PI) / 3;
      foot(base, p.x + 0.36 * Math.sin(angle), p.z + 0.36 * Math.cos(angle));
    }
  }
  for (let i = 0; i < 3; i++) {
    const angle = (i * 2 * Math.PI) / 3;
    const leg = at(pads.tomLo, 0.51 * Math.sin(angle), -0.47, 0.51 * Math.cos(angle));
    foot(leg, leg.x + 0.11 * Math.sin(angle), leg.z + 0.11 * Math.cos(angle));
  }
  // Both rack toms mount to the top of the bass drum.
  const mount = at(pads.kick, 0, 0.89, -0.36);
  tube(at(mount, 0, -0.22, 0), mount, 0.035);
  for (const tom of [pads.tomHi, pads.tomMid]) tube(mount, at(tom, 0, -0.26, 0), 0.028);
  for (const sign of [-1, 1]) {
    foot(at(pads.kick, sign * 0.63, -0.18, -0.23), sign * 0.85, pads.kick.z - 0.12);
  }
  scene.add(stands.mesh());
  parts.kick.rotation.x = Math.PI / 2;
  const bottom = cymbal(0.5);
  bottom.position.copy(pads.hat).y -= 0.053;
  scene.add(bottom);

  const keys = Object.keys(parts) as (keyof typeof parts)[];
  const aliases: Partial<Record<keyof typeof parts, Voice[]>> = {
    hat: ["openHat", "pedalHat"],
    snare: ["stick"],
    ride: ["bell"],
  };
  return (last: Partial<Record<Voice, Stroke>>, now: number) => {
    for (const key of keys) {
      const mesh = parts[key];
      let hit = last[key];
      for (const v of aliases[key] ?? []) if ((last[v]?.time ?? -Infinity) > (hit?.time ?? -Infinity)) hit = last[v];
      const t = hit ? now - hit.time : 0;
      const force = hit?.force ?? 0;
      const pulse = force * Math.exp(-t * 13);
      mesh.material.uniforms.hit.value = pulse;
      if (key === "hat" || key === "ride" || key === "crash") {
        const strength = hit?.voice === "bell" ? 0.25 * force : force;
        rock[key](strength * Math.sin(32 * t) * Math.exp(-t * 5));
        if (key === "hat")
          mesh.position.y = pads.hat.y + (hit?.voice === "openHat" ? openGap : -0.018 * pulse * Math.sin(45 * t));
      } else if (key === "kick") {
        mesh.scale.setScalar(1 + 0.046 * pulse);
      } else mesh.position.y = pads[key].y - 0.029 * pulse * Math.sin(45 * t);
    }
  };
}
