import * as T from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { Angle } from "./stage-camera";

// A pair can be a whole kit-depth apart. Keep both faces (and the hands
// in front of them) inside the sharp zone, measured in stage units.
export function focusBand(angle: Angle, distance: number) {
  if (angle === "wide") return [distance - 1.1, 4.1, 1.4];
  if (angle === "left" || angle === "right") return [distance, 2.7, 2.6];
  return [distance, 1.42, 3.5];
}

// Use the same depth buffer for contact shading, ink and defocus. No
// second draw of the rigged models and no history to reset on a cut.
export function stageLens() {
  const depth = new T.DepthTexture(1, 1);
  const target = new T.WebGLRenderTarget(1, 1, {
    depthTexture: depth,
    colorSpace: T.SRGBColorSpace,
    samples: 4,
  });
  const lens = new T.Vector3();
  const clip = new T.Vector2();
  const quad = new FullScreenQuad(new T.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      film: { value: target.texture }, distances: { value: depth },
      lens: { value: lens }, clip: { value: clip },
    },
    vertexShader: `
      varying vec2 coord;
      void main() {
        coord = uv;
        gl_Position = vec4(position.xy,0.,1.);
      }`,
    fragmentShader: `
      uniform sampler2D film, distances;
      uniform vec2 clip;
      uniform vec3 lens;
      varying vec2 coord;

      float distanceAt(vec2 uv) {
        float z = texture(distances, uv).r;
        return clip.x*clip.y / (clip.y-z*(clip.y-clip.x));
      }
      float paper(vec2 v) {
        vec3 q = fract(v.xyx * vec3(.1031,.103,.0973));
        q += dot(q,q.yzx+33.33);
        return fract((q.x+q.y)*q.z);
      }
      // Sample opposite sides together so a sloping flat face doesn't
      // cast a shadow on itself. Limit the reach across deep gaps.
      float crease(vec2 stepUV, float z) {
        vec2 dz = z - vec2(distanceAt(coord-stepUV),distanceAt(coord+stepUV));
        vec2 near = smoothstep(.006,.085,dz) * (1.-smoothstep(.16,.74,dz));
        return (near.x+near.y)*smoothstep(.008,.07,dz.x+dz.y);
      }
      void main() {
        vec2 size = vec2(textureSize(film,0));
        vec2 pixel = 1./size;
        float z = distanceAt(coord);
        vec3 c = texture(film,coord).rgb;
        float blur = smoothstep(lens.y, lens.y+4.8, abs(z-lens.x));
        if (blur > .02) {
          // A small spiral disc. Reject nearer silhouettes so a white
          // curl or a bright string won't bleed into the background.
          vec2 dir = vec2(1.,0.);
          float weight = 1.;
          for (int i=1; i<=12; i++) {
            dir = mat2(-.73737,.67549,-.67549,-.73737)*dir;
            vec2 uv = coord + dir*sqrt(float(i)/12.)*pixel*lens.z*size.y/540.*blur;
            float w = smoothstep(z-1.,z-.24,distanceAt(uv));
            c += texture(film,uv).rgb*w;
            weight += w;
          }
          c /= weight;
        }
        if (blur < .95) {
          vec2 s = pixel*max(1.,size.y/440.);
          float shade = crease(vec2(s.x,0.),z) + crease(vec2(0.,s.y),z)
                      + crease(s*1.45,z) + crease(vec2(-s.x,s.y)*1.45,z);
          c *= 1. - (1.-blur)*min(.54,.128*shade)*vec3(.9,1.,.83);
          // Grazing light along the upper-left silhouette, thin enough
          // to catch a curl or shoulder without painting a halo outside.
          float rim = smoothstep(.55,1.6,distanceAt(coord+s*vec2(-.85,.76))-z);
          c += vec3(.34,.119,.018)*rim*(1.-blur)*smoothstep(.022,.16,c.r+c.g);
        }
        vec2 axis = coord-.5;
        c *= 1.-.29*smoothstep(.1,.51,dot(axis,axis));
        gl_FragColor = vec4(c,1.);
        #include <colorspace_fragment>
        // Layer a few larger grains under the fine stipple so the texture
        // survives downscaling. Both stay still as the band moves.
        vec2 p = gl_FragCoord.xy;
        float fine = paper(p)+paper(p.yx+17.)-1.;
        float fleck = paper(floor(p*.55 + .32*fine)+31.)-.5;
        float luma = dot(gl_FragColor.rgb,vec3(.25,.65,.1));
        gl_FragColor.rgb += (fine+.56*fleck)*(.015+.13*luma*(1.-luma));
      }`,
  }));
  return {
    focus(angle: Angle, distance: number) {
      lens.fromArray(focusBand(angle, distance));
    },
    render(renderer: T.WebGLRenderer, scene: T.Scene, camera: T.PerspectiveCamera) {
      clip.set(camera.near, camera.far);
      target.setSize(renderer.domElement.width, renderer.domElement.height);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      quad.render(renderer);
    },
  };
}
