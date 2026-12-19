import * as T from "three";
import type { Stroke } from "./june-score";
import { gesture } from "./june-expression";

// The positions belong to the venue. Its cable terminates at the output
// on the near cheek of Miko's piano, just below the frog.
export function arrangeSideB(drums: T.Group, dom: T.Group, miko: T.Group, toshi: T.Group) {
  toshi.position.set(-5.64, 0, 3.38);
  toshi.rotation.y = 0.22;
  toshi.scale.setScalar(3.68);
  drums.position.set(-2.30, 0, -1.15);
  drums.scale.setScalar(1.1);
  dom.position.set(1.45, 0, 2.82);
  miko.position.set(7.35, 0, 0.99);
  miko.scale.setScalar(4.02);
  miko.rotation.y = -1.5;
}

// Fade at dawn and dusk using the device clock, without a location lookup.
export function daylight(date: Date) {
  const hour = date.getHours() + date.getMinutes() / 60;
  return T.MathUtils.smoothstep(hour, 5.5, 8) * (1 - T.MathUtils.smoothstep(hour, 16.5, 20));
}

const vertexShader = `
  varying vec3 p, n, tint;
  uniform float twitch;
  void main() {
    vec3 local = position;
    // Only Sleep has a nonzero twitch. The compressed mesh is centered
    // on the head, with one ear in each upper corner.
    if (twitch > 0.) {
      float tip = smoothstep(.11,.76,position.y)*smoothstep(.15,.46,abs(position.x));
      local.x += sign(position.x)*tip*twitch*.28;
      local.y -= tip*twitch*.26;
    }
    vec4 world = modelMatrix * vec4(local, 1.);
    p = world.xyz;
    n = mat3(modelMatrix) * normal;
    tint = color.rgb;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const finishes = [
  "Paint",
  "Wood",
  "Rug",
  "Grille",
  "Metal",
  "Glow",
  "Tally",
  "Lantern",
  "Sky",
  "City",
  "Windows",
  "Rain",
  "Glass",
];

// Lighting in stage coordinates. The material groups share a palette and
// render in one pass. The lens adds depth of field after the room is lit.
const fragmentShader = `
  varying vec3 p, n, tint;
  uniform float day, clock, live;
  uniform int finish;
  ${finishes.map((name, i) => `const int ${name} = ${i};`).join("\n  ")}
  uniform sampler2D footprint;
  float hash(vec2 v) {
    vec3 q = fract(v.xyx * vec3(.1031,.103,.0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
  float pool(vec3 delta) { return 1. / (1. + dot(delta, delta)); }
  float shadows(){
    vec2 uv = (p.xz-vec2(0.,2.))/24.+.5;
    float close = textureLod(footprint,uv,1.15).r;
    float soft = textureLod(footprint,uv,3.25).r;
    float ambient = textureLod(footprint,uv,5.3).r;
    return min(.96, .39*close + .41*soft + .43*ambient);
  }
  vec3 carpet(){
    float edge = length(p.xz - vec2(0.,1.85));
    float stripe = p.z + .22 * p.x;
    vec3 rug = mix(tint, vec3(.95,.254,.067),smoothstep(5.,7.8,stripe));
    if(length(p.xz - vec2(-3.,6.31)) < 1.8 && stripe < 5.84) rug = vec3(1.,.48,.067);
    if(abs(stripe-6.12)<.164 || abs(stripe-6.84)<.126) rug=vec3(1.,.47,.183);
    if(edge>9.04) rug *= .57;
    return rug * vec3(.73,.62,.74) * (.855+.29*hash(floor(p.xz*74.)));
  }
  float sunshine(){
    vec2 pane = vec2(p.x + 1.28*p.y + .43*p.z, p.z-.72*p.y);
    vec2 gap = abs(fract(pane * vec2(.275,.39))-.5);
    float frame = smoothstep(.018,.078,min(gap.x,gap.y));
    return frame * smoothstep(-7.,-4.7,pane.x)*(1.-smoothstep(4.,6.8,pane.x));
  }
  void main(){
    float alpha = 1.;
    vec3 normal=normalize(n) * (gl_FrontFacing ? 1. : -1.);
    vec3 c=tint;
    if(finish == Wood) {
      vec2 uv = abs(normal.x)>.7 ? p.zy : p.xy;
      if(abs(normal.y)>.7) uv = p.xz;
      float grain = 45.*uv.y + 1.6*sin(uv.x*2.+uv.y*5.)+.62*sin(uv.x*6.+uv.y*12.);
      c *= .94+.054*sin(grain)+.07*hash(floor(uv*vec2(8.,115.)));
    }
    if(finish == Rug) c=carpet();
    // Fine upholstery nap across the curved banquette.
    if(finish == Paint && p.y < 3. && p.y > .72 && p.z < .8) {
      float nap = hash(floor((p.xy + p.zy*.61)*136.));
      c *= .86+.28*nap;
    }
    if(finish == Grille) c*=.72+.23*sin(p.x*95.+p.y*25.)+.15*sin(p.y*113.);
    vec3 key = vec3(-.43,.77,.47);
    float d = max(0.,dot(normal,key));
    vec3 amber = vec3(1.,.53,.22);
    float overhead = pool((p-vec3(-5.7,6.7,.4))*vec3(.33,.3,.35));
    float right = pool((p-vec3(8.,4.1,-2.4))*.55);
    float sofa = abs(p.y-.57)+.65*abs(length(p.xz-vec2(0.,11.56))-15.34);
    float led = 1./(1.+sofa*sofa*6.);
    float center = pool((p-vec3(0.,1.,2.))*vec3(.138,.35,.155));
    vec3 fill = mix(vec3(.118,.065,.145),vec3(.62,.55,.61),day);
    vec3 lit = fill*(.51+1.09*d) + amber*(1.62*overhead+1.84*right+2.9*led);
    lit += vec3(1.,.66,.53)*center*.57;
    lit += vec3(.073,.16,.37)*pool((p-vec3(0.,5.8,-6.))*vec3(.16,.45,.65));
    lit += vec3(1.62,1.18,.62)*day*d*sunshine();
    float shelves = smoothstep(6.42,9.,abs(p.x)) * smoothstep(1.8,3.7,p.y);
    float strip = exp(-3.3*abs(mod(p.y-2.69+.953,1.902)-.953));
    lit += amber * (2.46*shelves*strip);
    lit += vec3(1.,.4,.1)*pool((p-vec3(9.59,6.96,-2.94))*1.1)*1.7;
    lit += vec3(1.,.58,.29)*pool((p-vec3(-7.,3.,-4.33))*.96)*1.69;
    if(p.z < -2. && p.y<2.6) lit *= .59+.55*smoothstep(1.14,2.68,p.y);
    if (p.z < -7.6) lit += vec3(.33,.4,.59);
    if(p.y<.018) {
      lit *= 1.-shadows()*vec3(.91,.975,.86);
      lit *= 1.-.55*smoothstep(6.72,10.,length(p.xz-vec2(0.,2.)));
      lit *= 1.-.64*smoothstep(4.38,6.25,-p.z);
    }
    // Local amber pools on the couch and carpet fall into indigo at night.
    lit += vec3(1.,.44,.13)*pool((p-vec3(-8.9,2.,-1.1))*vec3(1.25,2.,1.2)) * 2.1;
    if (p.z < -1. && p.y < 3.) lit *= mix(vec3(.59,.69,.82),vec3(1.),day);
    if (finish == Rug) {
      float sun = pool((p-vec3(-5.,0.,4.3))*vec3(.37,1.,.51));
      lit *= vec3(.92,.79,1.12)+sun*vec3(1.26,.87,.4);
    }
    c*=lit;
    if(finish == Metal) {
      vec3 halfDir = normalize(key+normalize(cameraPosition-p));
      c+=amber*(.095+.95*pow(max(0.,dot(normal,halfDir)),18.));
    }
    if(finish == Glow) c=tint*vec3(1.7,1.35,1.);
    if(finish == Tally) c=tint*(.125+1.8*live);
    if(finish == Lantern) c=tint*mix(vec3(1.18,.77,.44),vec3(1.73,1.63,1.52),1.-smoothstep(7.54,8.94,p.y));
    if(finish == Sky) c=mix(vec3(.003,.025,.12),vec3(.49,.815,1.),day);
    if(finish == City) c=mix(tint*.29,vec3(.39,.207,.185)+tint*.93,day);
    if(finish == Sky || finish == City) c += mix(vec3(.001,.019,.06), vec3(.44,.38,.19), day) * smoothstep(5.,8.6,p.y);
    if(finish == Windows) c=mix(tint*1.64,vec3(.13,.17,.24),day);
    if(finish == Rain) {
      vec2 uv = p.xy * vec2(12.,.37);
      float seed=hash(vec2(floor(uv.x),3.));
      uv.y += seed*97.+clock*(.41+.68*seed);
      vec2 drops=fract(uv);
      float streak=(1.-smoothstep(.01,.15,abs(drops.x-.5))) * (1.-smoothstep(0.,.29,drops.y));
      alpha = (1.-day)*(.007+.48*streak);
      c=vec3(.32,.66,1.);
    }
    if(finish == Glass) {
      float s = p.x - .47*p.y;
      float sheen = smoothstep(.65,1.,fract(.19*s));
      alpha = .039 + .07*sheen + .074*smoothstep(6.54,8.,p.y);
      c = mix(vec3(.085,.21,.41), vec3(1.,.72,.47), day);
      // A bead catches a highlight as it gathers speed. Give each
      // channel a different phase and leave a fading trail up the pane.
      vec2 uv = p.xy*vec2(3.9,.53);
      float seed = hash(vec2(floor(uv.x),41.));
      float t = clock*(.061+.154*seed)+seed*57.;
      vec2 cell = fract(uv+vec2(0.,t+.12*sin(5.*t)))-.5;
      cell.x += .25*sin(seed*39.+p.y*.96);
      float bead = length(cell*vec2(1.,6.5));
      float glint = 1.-smoothstep(.02,.118+.062*seed,bead);
      float tail = (1.-smoothstep(.0,.06,abs(cell.x)))*(1.-smoothstep(0.,.46,cell.y))*step(0.,cell.y);
      float wet = (glint*.66+tail*.31)*(1.-day)*(.56+.44*seed);
      alpha += wet;
      c += vec3(.36,.61,1.)*wet;
    }
    // Hold the eye on the band even when the window is bright.
    float edge = smoothstep(.4,1.35,length((p.xy-vec2(0.,3.7))*vec2(.085,.124)));
    c *= 1. - .67*edge;
    if (finish == Paint || finish == Wood || finish == Grille) {
      float back = smoothstep(.1,3.4,-p.z);
      c *= mix(vec3(1.), vec3(.64,.69,.86),back*(1.-day));
    }
    gl_FragColor=vec4(c,alpha);
    #include <colorspace_fragment>
  }
`;

interface Attack {
  time: number;
  force: number;
}

// A short attack and longer return keeps the needles readable on quick notes.
function level(notes: Attack[], now: number) {
  let peak = 0;
  for (const note of notes) {
    const t = now - note.time;
    if (t >= 0 && t < 0.8) peak = Math.max(peak, note.force * (1 - Math.exp(-t * 60)) * Math.exp(-t * 5));
  }
  return peak;
}

// Pool light around the practical fixtures with depth-tested additive quads.
// A single soft falloff texture avoids a full-screen bloom pass.
function practicals(room: T.Group) {
  const data = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < 4096; i++) {
    const r = Math.hypot((i % 64) - 31.5, Math.floor(i / 64) - 31.5) / 32;
    data.set([255, 255, 255, 255 * Math.pow(Math.max(0, 1 - r * r), 3)], i * 4);
  }
  const map = new T.DataTexture(data, 64, 64);
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  function halo(x: number, y: number, z: number, w: number, h: number, opacity: number, color = 0xff7929) {
    const light = new T.Sprite(
      new T.SpriteMaterial({
        map,
        color,
        opacity,
        blending: T.AdditiveBlending,
        depthWrite: false,
      }),
    );
    light.position.set(x, y, z);
    light.scale.set(w, h, 1);
    room.add(light);
    return light;
  }
  const pendant = halo(-5.42, 7.67, 3.43, 8, 5.4, 0.37);
  // Fade the pendant bloom as the lens passes underneath it by June.
  pendant.onBeforeRender = (_renderer, _scene, camera) => {
    pendant.material.opacity = 0.37 * T.MathUtils.smoothstep(camera.position.distanceTo(pendant.position), 4, 7);
  };
  halo(0, 5.4, -7.5, 5.8, 1.85, 0.194);
  halo(0, 6.55, -8, 14, 4.8, 0.056, 0x276cff);
  halo(6.72, 3.05, -3, 3.5, 3.3, 0.34);
  halo(9.52, 7.15, -2.26, 4.6, 3.8, 0.33);
  halo(9.52, 7.22, -2.48, 2.4, 1.6, 0.39);
  halo(-6.78, 3.1, -3.96, 4.1, 3.64, 0.17);
  halo(7.81, 1.93, 7.06, 0.74, 0.74, 0.63, 0xff5120);
  for (const x of [-9.6, 9.6]) {
    for (const y of [4.5, 6.4, 8.4]) halo(x, y, -2.4, 5.3, 1.63, 0.13);
  }
  for (let i = -3; i <= 3; i++) {
    const angle = i * 0.223;
    halo(15 * Math.sin(angle), 0.57, 11.56 - 15 * Math.cos(angle), 6.5, 1.3, 0.36);
  }
  return halo(0, 8.197, -6.23, 2.35, 1.61, 0, 0xff2920);
}

// The players' feet, the furniture and the kit stay planted. Look up from
// the rug just once to cache contact shadows, including thin stands and leads.
// Use an oblique projection to let each shadow fall away from the pendant.
function floorPrint() {
  const target = new T.WebGLRenderTarget(1024, 1024, {
    generateMipmaps: true,
    minFilter: T.LinearMipmapLinearFilter,
  });
  const depth = new T.MeshDepthMaterial({ side: T.DoubleSide });
  const camera = new T.OrthographicCamera(-12, 12, 12, -12, 1.003, 7);
  camera.position.set(0, -1, 2);
  camera.up.set(0, 0, 1);
  camera.lookAt(0, 0, 2);
  camera.layers.set(1);
  // Shear in camera space about the floor (z = -1).
  camera.projectionMatrix.multiply(
    new T.Matrix4().set(1, 0, -0.32, -0.32, 0, 1, 0.21, 0.21, 0, 0, 1, 0, 0, 0, 0, 1),
  );
  return {
    texture: target.texture,
    bake(renderer: T.WebGLRenderer, scene: T.Scene) {
      scene.traverse((o) => {
        if (o instanceof T.Mesh) o.layers.enable(1);
      });
      const previous = renderer.getRenderTarget();
      const material = scene.overrideMaterial;
      try {
        scene.overrideMaterial = depth;
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(previous);
        scene.overrideMaterial = material;
      }
    },
  };
}

// Slow specks in the slanted window light. Anchor them in the room so
// they pass behind faces and instruments and drift consistently on cuts.
function sunDust(day: T.IUniform<number>, clock: T.IUniform<number>) {
  const points = new Float32Array(120 * 3);
  // Distribute the points without a random seed or per-frame uploads.
  for (let i = 0; i < points.length; i += 3) {
    points[i] = ((i * .618034) % 1 - .5) * 17;
    points[i + 1] = (i * .414214 % 1) * 6.4 + 1;
    points[i + 2] = (i * .732051 % 1) * 9 - 3;
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.BufferAttribute(points, 3));
  const material = new T.ShaderMaterial({
    uniforms: { day, clock },
    transparent: true,
    blending: T.AdditiveBlending,
    depthWrite: false,
    vertexShader: `
      uniform float day, clock;
      varying float light;
      void main() {
        float seed = position.x * 15.;
        vec3 p = position + vec3(.29*sin(seed+clock*.41),.44*sin(seed+clock*.28),.24*cos(seed+clock*.37));
        vec4 v = modelViewMatrix * vec4(p,1.);
        float beam = 1.-smoothstep(2.,6.,abs(p.x+1.28*p.y+.43*p.z));
        light = day*beam*(.25+.14*sin(seed+clock*.78))*smoothstep(2.,6.,-v.z);
        gl_PointSize = clamp(34.*projectionMatrix[1][1]/-v.z,2.,8.);
        gl_Position = projectionMatrix*v;
      }`,
    fragmentShader: `
      varying float light;
      void main() {
        vec2 q = gl_PointCoord-.5;
        gl_FragColor = vec4(1.,.79,.43,light*exp(-25.*dot(q,q)));
        #include <colorspace_fragment>
      }`,
  });
  return new T.Points(geometry, material);
}

export function rigStudio(room: T.Group) {
  const footprint = floorPrint();
  const day = { value: 0 },
    clock = { value: 0 },
    live = { value: 0 };
  const twitch = { value: 0 };
  const materials = finishes.map(
    (name, i) =>
      new T.ShaderMaterial({
        vertexColors: true,
        transparent: name === "Rain" || name === "Glass",
        depthWrite: name !== "Rain" && name !== "Glass",
        uniforms: { day, clock, live, twitch: { value: 0 }, footprint: { value: footprint.texture }, finish: { value: i } },
        vertexShader,
        fragmentShader,
      }),
  );
  const sleep = new T.ShaderMaterial({
    vertexColors: true, vertexShader, fragmentShader,
    uniforms: { ...materials[0].uniforms, twitch },
  });
  room.traverse((o) => {
    if (o instanceof T.Mesh) o.material = o.name === "Sleep" ? sleep : materials[Math.max(0, finishes.indexOf(o.name))];
  });

  const redLight = practicals(room);
  const dust = sunDust(day, clock);
  room.add(dust);
  const part = (name: string) => room.getObjectByName(name)!;
  const reels = [part("Reel0"), part("Reel1")];
  // Meshopt recenters each needle. Restore the hinge at the bottom of
  // its shaft. The near pair sits on the angled headphone preamp.
  const needles = Array.from({ length: 6 }, (_, i) => {
    const needle = part("Needle" + i);
    const pivot = new T.Group();
    pivot.position.copy(needle.position);
    pivot.position.y -= i < 4 ? 0.106 : 0.1955;
    pivot.rotation.y = i < 4 ? 0 : 0.448;
    room.add(pivot);
    pivot.attach(needle);
    return pivot;
  });
  const head = part("Sleep"),
    cat = part("Cat");
  const y = head.position.y,
    size = cat.scale.y;
  function update(now: number, running: boolean, drums: Stroke[], bass: Attack[], keys: Attack[], guitar: Attack[] = []) {
    day.value = daylight(new Date());
    clock.value = now;
    dust.visible = day.value > 0;
    live.value = running ? 1 : 0;
    redLight.material.opacity = running ? 0.62 : 0;
    const breath = Math.sin(now * 1.75);
    cat.scale.y = size * (1 + 0.042 * breath);
    // A loud crash makes an ear flick before the cat peeks up, then
    // settles back down. Derive it from the score so seeking is stable.
    let flick = 0, stir = 0;
    for (const hit of drums) {
      if (!running || hit.voice !== "crash" || hit.force < 0.67) continue;
      const age = now - hit.time - 0.1;
      flick = Math.max(flick, gesture(age, 0.07, 0.035, 0.15), 0.53 * gesture(age - 0.24, 0.07, 0.03, 0.16));
      stir = Math.max(stir, gesture(age - 0.12, 0.48, 0.29, 0.92));
    }
    twitch.value = flick;
    head.position.y = y + 0.016 * breath + 0.115 * stir;
    head.rotation.z = 0.13 * stir;
    head.rotation.y = 0.22 * stir;
    for (const reel of reels) reel.rotation.z = -now * 2.1;
    const drum = level(drums, now),
      low = level(bass, now),
      piano = level(keys, now),
      strings = level(guitar, now);
    const values = [
      drum,
      low,
      piano,
      Math.max(drum, low, piano, strings),
      Math.max(drum, low * 0.64),
      Math.max(piano, low, strings),
    ];
    needles.forEach((pivot, i) => {
      pivot.rotation.z = 0.94 - 2.4 * values[i];
    });
  }
  return { update, day, bake: footprint.bake };
}
