import * as T from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
import {createJune} from './model.js';

const canvas=document.querySelector('canvas');
const scene=new T.Scene();
scene.background=new T.Color(0xe5ccad);
const camera=new T.PerspectiveCamera(28,1,.01,100);
const renderer=new T.WebGLRenderer({canvas,antialias:true,preserveDrawingBuffer:true});
renderer.setPixelRatio(Math.min(devicePixelRatio,2));
renderer.shadowMap.enabled=true;
renderer.shadowMap.type=T.PCFSoftShadowMap;
const controls=new OrbitControls(camera,canvas);
controls.minDistance=.8;controls.maxDistance=10;
controls.maxPolarAngle=Math.PI*.515;
const june=new URLSearchParams(location.search).has('exported')
  ? (await new GLTFLoader().loadAsync('./june.glb')).scene
  : createJune();
scene.add(june);
scene.add(new T.HemisphereLight(0xfff4e6,0xeabca9,1.75));
function light(color,intensity,x,y,z){
  const lamp=new T.DirectionalLight(color,intensity);lamp.position.set(x,y,z);scene.add(lamp);return lamp;
}
const key=light(0xffe7c6,2.1,-3,6,5);
key.castShadow=true;key.shadow.mapSize.set(2048,2048);
Object.assign(key.shadow.camera,{left:-2.3,right:2.3,top:3.7,bottom:-2.3});key.shadow.normalBias=.008;
light(0xaed6de,.65,3,2,1);light(0xffcb92,1.5,1,4,-3);
const floor=new T.Mesh(new T.PlaneGeometry(200,200),new T.ShadowMaterial({opacity:.16}));
floor.rotation.x=-Math.PI/2;floor.position.y=.04;floor.receiveShadow=true;scene.add(floor);
const shots={
  full:{y:1.52,d:6.9,angle:.19},face:{y:2.48,d:2.51,angle:-.20},back:{y:1.52,d:6.9,angle:2.55}
};
function render(){renderer.render(scene,camera);}
function view(name){
  const {y,d,angle}=shots[name];
  controls.target.set(0,y,0);camera.position.set(d*Math.sin(angle),y+.12,d*Math.cos(angle));controls.update();
  document.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.view===name)));
  render();
}
controls.addEventListener('change',render);
function resize(){const w=canvas.clientWidth,h=canvas.clientHeight;renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();render();}
window.addEventListener('resize',resize);resize();view('full');
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>view(b.dataset.view));
document.querySelector('#save').onclick=async()=>{
  const data=await new GLTFExporter().parseAsync(june,{binary:true});
  const url=URL.createObjectURL(new Blob([data],{type:'model/gltf-binary'}));
  const a=document.createElement('a');a.href=url;a.download='june.glb';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
