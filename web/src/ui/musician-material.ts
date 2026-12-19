import * as T from "three";

// Keep the Blender vertex palette and pose the normals with the skin.
// Light stays in the room as the camera cuts around the instruments.
export function paint() {
  return new T.ShaderMaterial({
    vertexColors: true,
    side: T.DoubleSide,
    uniforms: { hit: { value: 0 }, day: { value: 0 } },
    vertexShader: `
      #include <skinning_pars_vertex>
      #include <morphtarget_pars_vertex>
      centroid varying vec3 tint, n, p;
      void main(){
        vec3 objectNormal = normal;
        vec3 transformed = position;
        #include <morphtarget_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <skinning_vertex>
        tint = color.rgb;
        n = (normalMatrix * objectNormal) * mat3(viewMatrix);
        p = (modelMatrix * vec4(transformed, 1.)).xyz;
        gl_Position = projectionMatrix * viewMatrix * vec4(p,1.);
      }`,
    fragmentShader: `
      uniform float hit, day;
      centroid varying vec3 tint, n, p;
      void main(){
        vec3 N = normalize(n) * (gl_FrontFacing ? 1. : -1.);
        vec3 V = normalize(cameraPosition-p);
        vec3 L = normalize(vec3(-.72,.75,.69));
        float d = dot(N,L);
        // Rounded transitions between the cel tones, with plum in the
        // shadows and a sliver of reflected light from the rug.
        vec3 shadow = mix(vec3(.38,.165,.295),vec3(.5,.36,.54),day);
        vec3 light = mix(shadow, vec3(.875,.675,.64),smoothstep(-.05,.26,d));
        light += vec3(.36,.32,.26)*smoothstep(.55,.98,d);
        // The window picks up hair and upper shoulders in daylight.
        light += day * (vec3(.14,.21,.25) + vec3(.38,.27,.14)
                 * smoothstep(.1,.94,N.y)*smoothstep(2.2,5.3,p.y));
        light += vec3(.24,.076,.034)*max(0.,-N.y);
        light *= .76+.24*smoothstep(0.,.92,p.y);

        // Pendant to the left, amber shelf light to the right, skylight behind.
        float facing = clamp(dot(N,V),0.,1.);
        float edge = 1.-facing;
        vec3 lamp = normalize(vec3(-6.8,8.1,-1.3)-p);
        vec3 rim = vec3(1.,.44,.1)*max(0.,dot(N,lamp));
        rim += vec3(.76,.22,.063)*max(0.,dot(N,normalize(vec3(9.,5.,-3.)-p)));
        rim += mix(vec3(.22,.35,.74),vec3(.95,.84,.6),day)*max(0.,-N.z);
        vec3 c = tint * light;
        float pigment = max(tint.r,max(tint.g,tint.b));
        float wrap = smoothstep(.21,.94,edge);
        c += rim * (wrap*.56 + .64*smoothstep(.59,.96,edge))
                 * (.12+.64*smoothstep(.009,.12,pigment));
        // Give the palest shapes a shoulder before the display clips them.
        vec3 excess = max(c-.67,0.);
        c += excess/(1.+excess*2.7)-excess;
        float gloss = max(0.,dot(N,normalize(V+L)));
        c += vec3(.058,.037,.018)*pow(gloss,32.)*smoothstep(.015,.16,pigment);
        c += vec3(1.,.54,.17)*hit*(.23+.54*tint);
        gl_FragColor=vec4(c,1.);
        #include <colorspace_fragment>
      }`,
  });
}
