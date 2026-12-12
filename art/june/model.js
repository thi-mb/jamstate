// June is built in Y-up coordinates, facing +Z. All dimensions are in metres.
import * as T from 'three';

const colors = {
  skin: 0xad6146, lip: 0x91463b, blush: 0xb76350, ink: 0x262133, hair: 0x302836,
  hairLight: 0x493849, jade: 0x45cbb7, cream: 0xffdfaa, gold: 0xeab262,
  white: 0xffedce, iris: 0x684029, red: 0xd44a3a, darkRed: 0x933932,
  orange: 0xff7953, navy: 0x263c49, denim: 0x344c54, sole: 0xe5bb93
};
const materials = Object.fromEntries(Object.entries(colors).map(([key, color]) => [
  key, new T.MeshStandardMaterial({name:key,color,roughness:key==='gold'?0.32:0.82,metalness:key==='gold'?0.55:0})
]));
const V = p => new T.Vector3(...p);
const group = (parent,name,pos=[0,0,0]) => {
  const g=new T.Group(); g.name=name; g.position.set(...pos); parent.add(g); return g;
};
function mesh(parent,name,geo,color){
  const m=new T.Mesh(geo, materials[color]); m.name=name; m.castShadow=true; m.receiveShadow=true; parent.add(m); return m;
}
const sphere=new T.SphereGeometry(1,28,20);
function oval(parent,name,p,size,color,tilt=0){
  const m=mesh(parent,name,sphere,color); m.position.set(...p); m.scale.set(...size); m.rotation.z=tilt; return m;
}
// Stacked elliptical sections give the face, garments and shoes their distinct profiles.
function loft(parent,name,rows,color){
  const pos=[],idx=[],n=40;
  for(const [y,rx,rz,x=0,z=0] of rows){
    for(let i=0;i<n;i++){const a=i*2*Math.PI/n;pos.push(x+rx*Math.cos(a),y,z+rz*Math.sin(a));}
  }
  for(let j=1;j<rows.length;j++) for(let i=0;i<n;i++){
    const a=(j-1)*n+i,b=(j-1)*n+(i+1)%n;idx.push(a,a+n,b,b,a+n,b+n);
  }
  for(let i=1;i<n-1;i++){idx.push(0,i,i+1); const a=(rows.length-1)*n;idx.push(a,a+i+1,a+i);}
  const geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(pos,3));geo.setIndex(idx);geo.computeVertexNormals();
  return mesh(parent,name,geo,color);
}
function stroke(parent,name,points,r,color){
  const curve=new T.CatmullRomCurve3(points.map(V));
  return mesh(parent,name,new T.TubeGeometry(curve,Math.max(8,points.length*4),r,10,false),color);
}
function segment(parent,name,a,b,r1,r2,color){
  const v=V(b).sub(V(a)),m=mesh(parent,name,new T.CylinderGeometry(r2,r1,v.length(),18),color);
  m.position.copy(V(a).lerp(V(b),.5));m.quaternion.setFromUnitVectors(new T.Vector3(0,1,0),v.normalize());return m;
}
function patch(parent,name,points,color){
  const shape=new T.Shape(points.map(p=>new T.Vector2(p[0],p[1])));
  const m=mesh(parent,name,new T.ShapeGeometry(shape),color);m.position.z=points[0][2];return m;
}

export function createJune(){
  const june=new T.Group();june.name='June';
  for (const s of [-1,1]){
    const leg=group(june,s<0?'Right leg':'Left leg',[s*.171,0,s*.064]);
    leg.rotation.z=s*.052;
    loft(leg,'Tapered canvas trousers',[[.22,.107,.116],[.34,.137,.14],[.43,.16,.155],[.48,.148,.158],[.64,.166,.16],[.83,.147,.15,0,.01],[.97,.161,.183],[1.18,.19,.19],[1.41,.177,.192],[1.52,.135,.155]],'navy');
    oval(leg,'Cargo pocket',[s*.134,.94,.082],[.073,.164,.102],'denim',s*-.12);
    stroke(leg,'Pocket welt',[[s*.164,1.06,.15],[s*.135,1.05,.177],[s*.106,1.043,.18]],.012,'jade');
    loft(leg,'High top upper',[[.09,.131,.225,0,.057],[.14,.143,.228,0,.058],[.19,.135,.205,0,.04],[.236,.118,.146],[.31,.116,.117]],'cream');
    loft(leg,'Rubber sole',[[.045,.131,.232,0,.06],[.062,.148,.244,0,.059],[.105,.148,.245,0,.06]],'sole');
    stroke(leg,'Heel piping',[[-.118,.19,.014],[0,.23,-.116],[.118,.19,.014]],.019,'red');
    stroke(leg,'Sneaker flash',[[s*.125,.135,.178],[s*.14,.165,.065],[s*.126,.154,-.058]],.012,'jade');
    for(let k=0;k<3;k++) stroke(leg,'Lace',[[-.062,.204+k*.025,.155-k*.021],[0,.219+k*.024,.165-k*.022],[.065,.211+k*.024,.15-k*.021]],.01,'white');
  }
  loft(june,'Waist and seat',[[1.30,.253,.155],[1.37,.323,.185],[1.45,.356,.212],[1.56,.34,.199],[1.63,.3,.182]],'navy');
  const torso=group(june,'Torso',[0,1.53,0]);torso.rotation.z=-.036;
  loft(torso,'Boxy cropped jacket',[[0,.295,.19],[.065,.34,.212],[.14,.373,.224],[.36,.407,.248],[.53,.438,.245],[.60,.423,.215],[.66,.33,.186],[.70,.185,.145]],'red');
  loft(torso,'Ribbed hem',[[0,.303,.194],[.015,.325,.202],[.08,.343,.211]],'darkRed');
  // Fit applique to the chest so it follows the jacket in profile.
  function panel(name,points,color,back=false){
    const vertices=points.map(([x,y,z])=>new T.Vector3(x,y,back?-z:z));
    const faces=T.ShapeUtils.triangulateShape(points.map(([x,y])=>new T.Vector2(x,y)),[]);
    const geo=new T.BufferGeometry().setFromPoints(vertices);
    geo.setIndex(faces.flatMap(f=>back?f.reverse():f));geo.computeVertexNormals();mesh(torso,name,geo,color);
  }
  panel('Collar inset',[[-.15,.658,.15],[0,.666,.176],[.15,.658,.15],[.112,.588,.214],[.003,.457,.253],[-.114,.586,.215]],'ink');
  stroke(torso,'Cream collar',[[-.151,.658,.15],[-.113,.587,.215],[.003,.454,.254],[.112,.588,.214],[.151,.658,.15]],.010,'cream');
  stroke(torso,'Concealed zip',[[0,.447,.253],[0,.31,.251],[0,.15,.229],[0,.061,.218]],.006,'darkRed');
  segment(torso,'Metal zipper pull',[0,.442,.261],[.013,.39,.264],.009,.009,'gold');
  // Stitched sun and lightning on the back link June to the rehearsal-room mural.
  const badge=mesh(torso,'Back patch border',new T.TorusGeometry(.125,.009,8,40),'cream');
  badge.position.set(0,.365,-.255);
  panel('Back bolt',[[-.009,.488,.258],[.063,.49,.258],[.008,.39,.258],[.072,.402,.258],[-.057,.232,.258],[-.020,.348,.258],[-.071,.339,.258]],'cream',true);
  stroke(torso,'Rear yoke',[[-.36,.49,-.127],[-.23,.51,-.21],[0,.53,-.25],[.23,.51,-.21],[.36,.49,-.127]],.012,'orange');
  for(const side of [-1,1]){
    stroke(torso,'Zip pocket',[[side*.302,.204,.133],[side*.243,.166,.174],[side*.185,.128,.199]],.008,'darkRed');
  }
  for(const s of [-1,1]){
    stroke(torso,'Racing panel',[[s*.17,.653,.141],[s*.28,.6,.165],[s*.335,.54,.169],[s*.372,.48,.139]],.027,'cream');
    stroke(torso,'Panel pinstripe',[[s*.19,.635,.164],[s*.285,.58,.184],[s*.35,.47,.166]],.008,'orange');
  }
  patch(torso,'Lightning patch',[[.172,.418,.236],[.258,.435],[.212,.364],[.249,.371],[.157,.262],[.184,.345],[.148,.337]],'cream');
  loft(torso,'Neck',[[.593,.116,.125],[.675,.111,.12],[.84,.122,.118]],'skin');
  const head=group(torso,'Head',[0,.974,.01]);head.rotation.set(.018,-.10,-.085);
  loft(head,'Face',[
    [-.265,.038,.06,.022,.069],[-.246,.091,.094,.018,.07],[-.212,.142,.137,.012,.052],[-.16,.194,.175,.005,.031],
    [-.079,.239,.212,0,.014],[.015,.257,.222],[.12,.253,.218],[.212,.235,.195],[.29,.183,.149],[.331,.091,.084]
  ],'skin');
  for(const s of [-1,1]){
    oval(head,'Ear',[s*.249,-.013,.005],[.056,.084,.042],'skin',s*-.20);
    oval(head,'Concha',[s*.267,-.012,.041],[.025,.047,.011],'lip',s*-.20);
    const hoop=mesh(head,'Hoop earring',new T.TorusGeometry(.047,.009,10,28), 'gold');
    hoop.position.set(s*.27,-.102,.025);hoop.rotation.y=s*.45;
    const eye=group(head,'Eye',[s*.107,.031,.206]);eye.rotation.y=s*.33;eye.rotation.z=s*.10;
    oval(eye,'Almond eye',[0,0,0],[.074,.032,.019],'white');
    oval(eye,'Iris',[-.007,.001,.017],[.026,.028,.009],'iris');
    oval(eye,'Pupil',[-.008,.001,.024],[.014,.019,.004],'ink');
    oval(eye,'Catchlight',[-.015,.01,.028],[.006,.006,.003],'white');
    stroke(eye,'Upper lash',[[s*-.07,-.002,.005],[s*-.032,.027,.012],[s*.021,.032,.015],[s*.072,.009,.005],[s*.083,.019,0]],.007,'ink');
    stroke(eye,'Brow',[[s*-.067,.068,.002],[s*-.013,.085+(s<0?.014:0),.007],[s*.034,.084,-.004],[s*.069,.071,-.015]],.012,'hair');
    for(let j=0;j<4;j++)oval(head,'Freckle',[s*(.118+j*.017),-.032+.008*Math.sin(j*2),.201-j*.014],[.004,.003,.003],'lip');
  }
  oval(head,'Nose bridge',[0,-.008,.213],[.030,.072,.035],'skin',-.08);
  oval(head,'Nose tip',[.002,-.051,.238],[.043,.028,.036],'skin');
  oval(head,'Nose stud',[-.03,-.049,.26],[.009,.008,.006],'gold');
  stroke(head,'Lower lip',[[-.061,-.136,.212],[-.022,-.146,.211],[.023,-.146,.211],[.06,-.135,.209]],.012,'lip');
  stroke(head,'Crooked smile',[[-.081,-.12,.196],[-.055,-.133,.205],[-.016,-.14,.211],[.028,-.137,.211],[.066,-.123,.199],[.084,-.108,.192]],.005,'ink');
  // Sculpted hairline and swept rope twists around the crown.
  loft(head,'Undercut',[[.084,.23,.211,0,-.02],[.14,.263,.229,0,-.012],[.235,.25,.219,0,-.024],[.32,.195,.17,0,-.04],[.367,.085,.085,0,-.057]],'hair');
  for(let i=0;i<24;i++){
    const a=i*Math.PI/12, pts=[];
    for(let j=0;j<5;j++){
      const t=j/4,b=a+t*.52,r=.255*(1-.57*t);
      pts.push([Math.cos(b)*r,.115+.237*t+.021*Math.sin(a),-.025+Math.sin(b)*r*.89-.04*t]);
    }
    stroke(head,'Swept crown twist',pts,.022,i%4===0?'hairLight':'hair');
  }
  oval(head,'Nape fade',[0,.041,-.066],[.25,.189,.169],'hair');
  const knot=group(head,'High knot',[-.055,.394,-.07]);
  oval(knot,'Knot volume',[0,.04,0],[.177,.13,.15],'hair');
  for(let i=0;i<12;i++){
    const a=i*Math.PI/6;
    stroke(knot,'Bound twist',[[.092*Math.cos(a),-.052,.09*Math.sin(a)],[.169*Math.cos(a+.3),.018,.145*Math.sin(a+.3)],[.15*Math.cos(a+.6),.105,.125*Math.sin(a+.6)],[.067*Math.cos(a+1),.156,.062*Math.sin(a+1)]],.025,i%4===0?'hairLight':'hair');
  }
  for(let i=0;i<4;i++){
    const x=i*.045, tip=[-.231+i*.033,.006+i*.033,.12+i*.019];
    const path=[[.081+x,.302-i*.017,.084],[.032+x*.18,.267-i*.018,.191],[-.122+i*.035,.198+i*.01,.22],[-.199+i*.039,.09+i*.032,.189+i*.009],tip];
    stroke(head,'Side swept loc',path,.030-i*.001,'hair');
    const start=V(tip), end=start.clone().add(V([-.012,-.057,.004]));
    segment(head,'Dip dyed end',start.toArray(),end.toArray(),.029-i*.001,.021,'jade');
    oval(head,'Rounded tip',end.toArray(),[.021,.018,.021],'jade');
    if(i===2)segment(head,'Loc cuff',path[2],V(path[2]).lerp(V(path[3]),.17).toArray(),.031,.031,'gold');
  }
  for(const s of [-1,1]){
    const shoulder=group(torso,s<0?'Right shoulder':'Left shoulder',[s*.378,.532,0]);
    const elbow=[s*.164,-.357,.034], wrist=s<0?[s*.225,-.54,.227]:[s*.205,-.159,.304];
    segment(shoulder,'Upper arm',[0,0,0],elbow,.093,.078,'skin');
    oval(shoulder,'Dropped sleeve cap',[0,-.015,0],[.148,.135,.17],'red');
    segment(shoulder,'Rolled sleeve',[0,.006,0],[s*.089,-.169,.015],.144,.12,'red');
    segment(shoulder,'Sleeve stripe',[s*.068,-.128,.012],[s*.08,-.151,.013],.127,.126,'cream');
    oval(shoulder,'Elbow',elbow,[.079,.083,.082],'skin');
    segment(shoulder,'Forearm',elbow,wrist,.079,.049,'skin');
    const wristA=V(elbow).lerp(V(wrist),.84).toArray();
    segment(shoulder,'Wrist tape',wristA,wrist,.059,.053,s<0?'jade':'navy');
    const hand=group(shoulder,'Stick hand',wrist);
    oval(hand,'Palm',[0,0,.027],[.058,.065,.05],'skin',s*.18);
    for(let j=0;j<4;j++)oval(hand,'Curled finger',[-.029+j*.018,-.013+j*.004,.056],[.015,.032,.021],'skin',-.4);
    oval(hand,'Thumb',[-s*.039,.019,.049],[.025,.037,.025],'skin',s*.4);
    const axis=V(s<0?[-.80,-.37,.27]:[.39,.90,-.08]).normalize();
    const grip=V([0,.009,.049]);
    segment(hand,'Maple stick',grip.clone().addScaledVector(axis,-.14).toArray(),grip.clone().addScaledVector(axis,.49).toArray(),.012,.007,'sole');
    oval(hand,'Stick bead',grip.clone().addScaledVector(axis,.495).toArray(),[.012,.015,.012],'cream');
  }
  return june;
}
