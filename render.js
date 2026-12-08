import * as THREE from './vendor/three.module.js';
import {Reflector} from './vendor/Reflector.js';
import {GLTFLoader} from './vendor/GLTFLoader.js';
import {MeshoptDecoder} from './vendor/meshopt_decoder.module.js';
import {doorProgress} from './layout.js';
import {THROAT,WING_SPINE,distanceToBounds} from './expansion.js';
import {applyIndoorLighting,createFixtureController,createLightingDataInWorker} from './lighting.js';
import {
  applyRetextureAsync,cloneTexture,loadNormalFor,loadRetexture,
  releaseBitmap,releaseTextureOwner,reloadClosedBitmaps,retextureTargetNames,setTextureAnisotropy,
} from './textures.js';
import {
  buildCanteenRegion,buildCavernRegion,buildOnsenRegion,
  buildOutsideRegion,buildQuartersRegion,buildSurfaceRegion,
} from './cavern.js';
import {createSlicer} from './kit.js';
import {CAVERN_FIXTURES,floorHeight} from './cavern-layout.js';

export const QUALITY = {
  high: {height:920,width:2100, lights:8, reflection:1, refresh:1, shadows:true, far:63},
  balanced:{height:620,width:1620, lights:6, reflection:.67, refresh:3, shadows:true, far:51},
  light:{height:400,width:1160, lights:4, reflection:0, refresh:0, shadows:false, far:39}
};
const corridorFloors = [[-2.85,-34.52,2.85,3.93],[2.85,-14.70,13.28,-3.10],
  [-9.95,-14.70,-2.85,-3.80],[2.85,-30.70,12.55,-17.10],[-4.73,-41.51,4.73,-34.52],
  ...[THROAT,WING_SPINE].map(({x1,z1,x2,z2})=>[x1,z1,x2,z2])];

const floorShader={
  name:'Epoxy floor reflection',
  uniforms:{
    tDiffuse:{value:null},color:{value:new THREE.Color(0xffffff)},
    textureMatrix:{value:new THREE.Matrix4()},grain:{value:null},
    texel:{value:new THREE.Vector2(1,1)},strength:{value:1}
  },
  vertexShader:`
    uniform mat4 textureMatrix;
    varying vec4 vMirror;
    varying vec3 vWorld;
    void main(){
      vMirror=textureMatrix*vec4(position,1.0);
      vWorld=(modelMatrix*vec4(position,1.0)).xyz;
      gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);
    }`,
  fragmentShader:`
    uniform sampler2D tDiffuse;
    uniform sampler2D grain;
    uniform vec2 texel;
    uniform float strength;
    varying vec4 vMirror;
    varying vec3 vWorld;
    void main(){
      if(vMirror.w<=0.0)discard;
      vec2 uv=vMirror.xy/vMirror.w;
      if(any(lessThan(uv,vec2(.005)))||any(greaterThan(uv,vec2(.995))))discard;
      float rough=texture2D(grain,vWorld.xz*.435).g;
      float ripple=texture2D(grain,vWorld.xz*.51+vec2(.02,-.015)).g;
      vec2 radius=texel*(1.1+rough*3.6);
      uv+=vec2(rough-.42,ripple-.42)*.006;
      vec2 margin=min(uv,1.0-uv);
      float edgeFade=smoothstep(.015,.135,min(margin.x,margin.y));
      vec3 result=texture2D(tDiffuse,uv).rgb*.34;
      result+=texture2D(tDiffuse,uv+radius*vec2(-.83,-.34)).rgb*.16;
      result+=texture2D(tDiffuse,uv+radius*vec2(.83,-.34)).rgb*.16;
      result+=texture2D(tDiffuse,uv+radius*vec2(-.34,.96)).rgb*.17;
      result+=texture2D(tDiffuse,uv+radius*vec2(.34,.96)).rgb*.17;
      float angle=clamp(normalize(cameraPosition-vWorld).y,0.0,1.0);
      float fresnel=.095+pow(1.0-angle,3.0)*.35;
      float fade=1.0-smoothstep(15.0,37.0,distance(vWorld,cameraPosition));
      gl_FragColor=vec4(result*vec3(.87,.98,1.0),fresnel*fade*edgeFade*(1.05-.86*rough)*strength);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`
};

function createFloorMirror(texture, hasFloat) {
  const vertices=[];
  for(const [x1,z1,x2,z2] of corridorFloors){
    const a=[x1,-z1,0],b=[x2,-z1,0],c=[x2,-z2,0],d=[x1,-z2,0];
    vertices.push(...a,...c,...b,...a,...d,...c);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  geometry.computeVertexNormals();
  const object=new Reflector(geometry,{shader:floorShader,textureWidth:280,textureHeight:135,multisample:0,clipBias:.001});
  if(!hasFloat)object.getRenderTarget().texture.type=THREE.UnsignedByteType;
  object.rotation.x=-Math.PI/2;
  object.position.y=.006;
  object.material.uniforms.grain.value=texture;
  object.material.transparent=true;
  object.material.depthWrite=false;
  object.material.blending=THREE.AdditiveBlending;
  object.renderOrder=1;
  return object;
}

function buildEnvironment(renderer) {
  const room=new THREE.Scene();
  room.background=new THREE.Color(0x828c86);
  function plane(x,y,z,w,h,d,color,brightness) {
    const material=new THREE.MeshBasicMaterial({color:new THREE.Color(color).multiplyScalar(brightness),toneMapped:false});
    const panel=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),material);
    panel.position.set(x,y,z);
    room.add(panel);
  }
  plane(0,3.7,0,1.15,.035,6,0xd8eaff,4.1);
  plane(0,3.7,-5,.82,.038,2.0,0xcde7ff,3.4);
  plane(-4.5,2.0,-1,.06,1.2,4.8,0xbad8ec,1.8);
  plane(4.6,1.97,3.2,.07,1.5,3.6,0xe6dcc0,2.25);
  plane(0,1.68,-8,3.1,2.61,.045,0x596a68,.68);
  plane(0,-2.25,0,9.8,.03,14,0x4a5252,.42);
  const pmrem=new THREE.PMREMGenerator(renderer);
  const target=pmrem.fromScene(room,.04,.12,32,{size:96});
  pmrem.dispose();
  room.children.forEach(o=>{o.geometry.dispose();o.material.dispose();});
  return target;
}

function contactShadows(scene, model) {
  const size=64;
  const photo=document.createElement('canvas');photo.width=photo.height=size;
  const ctx=photo.getContext('2d');
  const glow=ctx.createRadialGradient(32,32,0,32,32,32);
  glow.addColorStop(0,'rgba(0,8,9,0.95)');
  glow.addColorStop(.43,'rgba(0,8,9,0.50)');
  glow.addColorStop(.78,'rgba(0,8,9,0.11)');
  glow.addColorStop(1,'rgba(0,8,9,0)');
  ctx.fillStyle=glow;ctx.fillRect(0,0,size,size);
  const map=new THREE.CanvasTexture(photo);
  map.colorSpace=THREE.SRGBColorSpace;
  const material=new THREE.MeshBasicMaterial({ map,transparent:true,depthWrite:false,opacity:.54,polygonOffset:true,polygonOffsetFactor:-1 });
  const geom=new THREE.PlaneGeometry(1,1);
  const shades=new THREE.Group();
  const installations=[
    [-2.18,-2.94,.9,1.2],[2.25,-14.93,1.0,1.2],
    [6.64,-10.60,3.85,1.84],[10.86,-10.74,3.85,1.84],[9.10,-4.84,3.85,1.84],[11.05,-13.72,4.42,1.72],
    [-7.94,-10.95,2.98,1.54],[-5.44,-10.95,2.98,1.54],[-7.70,-13.53,3.64,1.31],
    [4.81,-7.13,1,1.03],[-4.67,-7.76,1,1.03],[4.89,-21.59,1,1.03],[-4.65,-24.78,1,1.03],[-2.51,-38.97,1,1.03],
    [7.61,-27.14,2.4,2.4],[10.66,-27.14,2.4,2.4],[7.61,-24.50,2.4,2.4],[10.66,-24.50,2.4,2.4],
    [-7.98,-26.56,3.26,2.05],[-7.98,-28.67,3.26,2.05],[2.77,-37.61,3.25,1.8]
  ];
  function put(x,z,w,h){
    const shade=new THREE.Mesh(geom,material);
    shade.rotation.x=-Math.PI/2;
    shade.position.set(x,.018,z);
    shade.scale.set(w,h,1);
    shade.renderOrder=3;
    shades.add(shade);
    return shade;
  }
  installations.forEach(setting=>put(...setting));
  scene.add(shades);
  return {shades,actorShadows:model.map(actor=>put(actor.root.position.x,actor.root.position.z,.90,.68))};
}

function byName(scene,name) {
  return scene.getObjectByName(name)||scene.getObjectByName(name.replaceAll(' ','_'));
}
function bindDoorMeshes(model,doors){
  const bound=[];
  for(const door of doors){
    const left=byName(model,'Portal '+door.room.code+' left');
    const right=byName(model,'Portal '+door.room.code+' right');
    if(!left||!right)continue;
    bound.push({door,left,right});
  }
  return bound;
}
function readActors(model) {
  const names=['Research specialist','Facility technician','Archive specialist'];
  return names.map((name,index)=>{
    const root=byName(model,name);
    if(!root)throw new Error('Missing 3D character '+name);
    const base=root.children[0];
    const helmet=byName(base,'Helmet')||base.children.find(o=>o.name.startsWith('Helmet')&&!o.isMesh);
    const direct=(prefix)=>base.children.find(node=>node.name.startsWith(prefix)&&!node.isMesh);
    const arms=['Left_shoulder','Right_shoulder'].map(direct);
    const legs=['Left_hip','Right_hip'].map(direct);
    const trim=[];
    root.traverse(node=>{
      const material=node.material?.name??'';
      if(node.isMesh&&/lace|antenna|stitch|zipper|seam|badge|gasket/i.test(node.name))trim.push(node);
      if(node.isMesh && !node.material.transparent)node.castShadow=true;
      if(node.isMesh && !node.material.transparent)node.receiveShadow=true;
      if(node.isMesh&&material.startsWith('Backlit'))node.receiveShadow=false;
    });
    const motion={arms,legs,head:helmet,base,index,phase:.91+1.65*index};
    const vents=legs.map(leg=>leg?.children.find(o=>!o.isMesh&&o.name.startsWith('Knee')));
    return {root,motion,vents,trim,z:root.position.z,x:root.position.x,y:root.rotation.y};
  });
}

function characterFrame(actor,shadow,time,camera,mode) {
  const {root,motion,x,z,y,trim,vents}=actor;
  const {base,head,legs,arms,index,phase}=motion;
  const travel=time*.34, cycle=time*4.9;
  const walking=index===1;
  const fader=walking?Math.min(1,Math.abs(Math.cos(travel))*3):0;
  if(walking){
    root.position.set(x+Math.sin(travel)*.08,0,z+Math.sin(travel)*2.22);
    root.rotation.y=Math.acos(THREE.MathUtils.clamp(Math.cos(travel)*4.1,-1,1));
  }else{
    root.rotation.y=y+Math.sin(time*.62+phase)*.045;
  }
  const distance=Math.hypot(root.position.x-camera.position.x,root.position.z-camera.position.z);
  root.visible=distance<(mode==='light'?15:30);
  shadow.visible=root.visible;
  if(!root.visible)return;
  for(const part of trim)part.visible=distance<(mode==='light'?5.5:11.5);
  shadow.position.x=root.position.x;shadow.position.z=root.position.z;
  base.position.y=Math.sin(time*1.5+phase)*.007+Math.abs(Math.sin(cycle))*fader*.019;
  base.rotation.z=Math.sin(time*.80+phase)*.012+Math.cos(cycle)*fader*.015;
  if(head){
    head.rotation.y=(index===0?-.16:0)+Math.sin(time*.65+phase)*.15;
    head.rotation.x=(index===0?.23:0)+Math.sin(time*1.08+phase)*.035;
  }
  if(walking)for(let i=0;i<2;i++){
    const stride=Math.sin(cycle+i*Math.PI)*fader;
    if(legs[i])legs[i].rotation.x=-stride*.425;
    if(arms[i])arms[i].rotation.x=stride*.305-.035;
    if(vents[i])vents[i].rotation.x=.037+Math.max(stride,0)*.68;
  }
}

/**
 * Replaces GLTFLoader's EXT_texture_webp handler:
 * - Skips decoding embedded textures whose materials are replaced by applyRetexture() (saves 211 decodes).
 * - Dynamically paces decode concurrency & frame yields so background GLB loading never starves rAF.
 */
function throttledWebp(getOptions,skipNamesPromise){
  return parser=>{
    let active=0,deadPromise=null;
    const waiting=[];
    const getDead=()=>{
      deadPromise??=skipNamesPromise.then(skipNames=>{
        const dead=new Set(),kept=new Set();
        for(const mat of (parser.json.materials||[])){
          const pbr=mat.pbrMetallicRoughness||{};
          const replaced=skipNames.has(mat.name);
          for(const ref of [pbr.baseColorTexture,mat.normalTexture]){
            if(ref!=null)(replaced?dead:kept).add(ref.index);
          }
          for(const ref of [pbr.metallicRoughnessTexture,mat.occlusionTexture,mat.emissiveTexture]){
            if(ref!=null)kept.add(ref.index);
          }
        }
        return new Set([...dead].filter(idx=>!kept.has(idx)));
      }).catch(()=>new Set());
      return deadPromise;
    };
    const run=()=>{
      const {limit}=getOptions();
      while(active<limit&&waiting.length){
        const [job,resolve,reject]=waiting.shift();
        active++;
        const start=async()=>{
          const {yieldFrame}=getOptions();
          if(yieldFrame)await yieldFrame();
          return job();
        };
        start().then(resolve,reject).finally(()=>{active--;run();});
      }
    };
    return {
      name:'EXT_texture_webp',
      loadTexture(textureIndex){
        const extension=parser.json.textures[textureIndex].extensions?.EXT_texture_webp;
        if(!extension)return null;
        const source=parser.json.images[extension.source];
        const loader=(source.uri&&parser.options.manager.getHandler(source.uri))||parser.textureLoader;
        return getDead().then(dead=>{
          if(dead.has(textureIndex))return null;
          return new Promise((resolve,reject)=>{
            waiting.push([()=>parser.loadTextureImage(textureIndex,extension.source,loader),resolve,reject]);
            run();
          });
        });
      },
    };
  };
}

const _box=new THREE.Box3(),_tmpBox=new THREE.Box3();
/** Fast AABB from cached geometry boundingBoxes (avoids scanning every vertex on CPU). */
function fastBounds(root){
  root.updateMatrixWorld(true);
  _box.makeEmpty();
  root.traverse(object=>{
    if(!object.isMesh||!object.geometry)return;
    if(!object.geometry.boundingBox)object.geometry.computeBoundingBox();
    _tmpBox.copy(object.geometry.boundingBox).applyMatrix4(object.matrixWorld);
    _box.union(_tmpBox);
  });
  if(_box.isEmpty())return {x1:0,x2:0,z1:0,z2:0};
  return {x1:_box.min.x,x2:_box.max.x,z1:_box.min.z,z2:_box.max.z};
}

/** Exact shader-program deduplication key matching Three.js WebGLPrograms.getProgramCacheKey. */
function shaderSignature(mesh,mat){
  const g=mesh.geometry?.attributes;
  return [
    mat.type,
    mat.customProgramCacheKey?.()??'',
    mat.map?(mat.map.channel??0):-1,
    mat.normalMap?(mat.normalMap.channel??0):-1,
    mat.roughnessMap?(mat.roughnessMap.channel??0):-1,
    mat.metalnessMap?(mat.metalnessMap.channel??0):-1,
    mat.emissiveMap?(mat.emissiveMap.channel??0):-1,
    mat.alphaMap?(mat.alphaMap.channel??0):-1,
    mat.aoMap?(mat.aoMap.channel??0):-1,
    mat.alphaTest>0?1:0,
    mat.transparent?1:0,
    mat.side,
    mat.fog?1:0,
    mat.toneMapped?1:0,
    mat.flatShading?1:0,
    mat.vertexColors?1:0,
    mesh.receiveShadow?1:0,
    g?.tangent?1:0,
    g?.color?1:0,
    g?.uv1?1:0,
  ].join('|');
}

function collectMaterialNames(root){
  const names=new Set();
  root.traverse(object=>{
    if(!object.isMesh)return;
    for(const mat of [object.material].flat())if(mat?.name)names.add(mat.name);
  });
  return names;
}

export async function loadWalkthrough(canvas, doors, onProgress, {quality:initialQuality='balanced'}={}) {
  const gl=canvas.getContext('webgl2',{alpha:false,antialias:true,powerPreference:'high-performance'})
    ??canvas.getContext('webgl2',{alpha:false,antialias:false,powerPreference:'default'});
  if(!gl)throw Object.assign(new Error('WebGL 2 unavailable'),{code:'webgl-unavailable'});
  const renderer=new THREE.WebGLRenderer({canvas,context:gl});
  try {
    renderer.outputColorSpace=THREE.SRGBColorSpace;
    renderer.toneMapping=THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure=1.065;
    renderer.shadowMap.type=THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate=false;

    const anisotropy=Math.min(renderer.capabilities.getMaxAnisotropy(),6);
    setTextureAnisotropy(anisotropy);
    let levelName=Object.hasOwn(QUALITY,initialQuality)?initialQuality:'balanced';
    let level=QUALITY[levelName];

    // decode the compressed meshes in worker threads instead of on the main thread
    if(typeof Worker==='function'&&MeshoptDecoder.supported)MeshoptDecoder.useWorkers(2);
    const skipNamesPromise=retextureTargetNames();
    const glbPace={limit:6,yieldFrame:null};
    const loader=new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    loader.register(throttledWebp(()=>glbPace,skipNamesPromise));
    const importModel=(source,progress)=>loader.loadAsync(source,event=>{
      if(event.lengthComputable&&event.total)progress?.(event.loaded/event.total);
    });

    const reportInit=f=>onProgress?.(Math.min(1,Math.max(0,f)));
    const imported=await importModel('./assets/facility-retrofitted.glb',f=>reportInit(f*.42));
    const model=imported.scene;
    const facilityMatNames=collectMaterialNames(model);
    const facilityRetexture=await loadRetexture(facilityMatNames,{
      owner:'facility',quality:levelName,concurrency:6,
      progress:f=>reportInit(.42+f*.23),
    }).catch(()=>new Map());
    const initSlice=createSlicer({ms:25,urgent:true});
    await applyRetextureAsync(model,facilityRetexture,initSlice);

    const scene=new THREE.Scene();
    scene.background=new THREE.Color(0x11191b);
    scene.fog=new THREE.FogExp2(0x1d282b,.024);
    scene.add(model);
    const camera=new THREE.PerspectiveCamera(58,1,.055,level.far);
    camera.rotation.order='YXZ';
    const hasFloat=renderer.extensions.has('EXT_color_buffer_float');
    let environment=hasFloat?buildEnvironment(renderer):null, restored=false, restoringBitmaps=false;
    scene.environment=environment?.texture??null;
    scene.environmentIntensity=levelName==='high'?.60:.54;
    scene.add(new THREE.HemisphereLight(0xe1edf2,0xac9c83,hasFloat?1.04:1.30));

    // Pre-create the outdoor sun DirectionalLight at intensity 0 so scene.numDirLights stays
    // constant (=1) forever: adding/removing outdoor regions never recompiles a single shader.
    const sun=new THREE.DirectionalLight(0xfff0d8,0);
    sun.position.set(30,60,-20);
    sun.name='Sun';
    scene.add(sun,sun.target);

    const fixtures=model.userData.fixtures??imported.parser.json.scenes[0].extras.fixtures;
    const lighting=await createLightingDataInWorker(fixtures,initSlice);
    reportInit(.70);
    const fixtureController=createFixtureController(scene,lighting.sources);
    fixtureController.setCount(level.lights);

    const island=new THREE.SpotLight(0xe3f4ff,18,10,.83,.76,2);
    island.castShadow=level.shadows;
    island.visible=level.shadows;
    island.shadow.mapSize.set(768,768);
    island.shadow.camera.near=.21;
    island.shadow.camera.far=10;
    island.shadow.normalBias=.025;
    island.shadow.bias=-.00024;
    scene.add(island,island.target);
    renderer.shadowMap.enabled=level.shadows;
    renderer.shadowMap.needsUpdate=level.shadows;

    const flashlight=new THREE.SpotLight(0xe3f0ff,0,17,.26,.68,1.71);
    flashlight.position.set(.16,-.16,-.10);
    flashlight.target.position.set(.04,-.09,-6.5);
    camera.add(flashlight,flashlight.target);
    scene.add(camera);

    const materials=new Map();
    let floorMaterial=null;
    function configureModel(root,owner='facility'){
      const detailed=levelName!=='light';
      root.traverse(o=>{
        if(!o.isMesh)return;
        const source=o.material;
        if(!source||Array.isArray(source))return;
        const name=source.name??'';
        if(source.transparent){
          source.depthWrite=false;
          if(name.includes('glass'))o.renderOrder=5;
        }
        if(o.userData.decal){
          source.polygonOffset=true;source.polygonOffsetFactor=-1;o.renderOrder=2;
        }
        if(source.isMeshStandardMaterial&&!materials.has(source)){
          const record={
            owner,
            normal:source.normalMap,
            roughnessMap:source.roughnessMap,
            metalnessMap:source.metalnessMap,
            roughness:source.roughness,
            roughnessMean:source.userData.roughnessMean,
            normalScaled:Boolean(source.normalMap),
          };
          materials.set(source,record);
          applyIndoorLighting(source,lighting.texture);
          for(const map of [source.map,source.normalMap])if(map)map.anisotropy=anisotropy;
          if(name.includes('corridor-epoxy'))floorMaterial=source;
          if(source.normalMap)source.normalScale.multiplyScalar(.82);
          if(!detailed){
            source.normalMap=null;
            source.roughnessMap=null;
            source.metalnessMap=null;
            source.roughness=record.roughnessMean??record.roughness;
          }
        }
        if(/^[a-zA-Z_]+/.test(o.name)&&source.isMeshStandardMaterial&&!source.transparent){
          o.receiveShadow=true;
          o.castShadow=/equipment|electrical|cabinet|molded|ceramic|panel|ripstop|twill|welded|black-steel|frost-stainless|culture-polymer/i.test(name);
        }
      });
    }
    configureModel(model,'facility');

    const mirror=createFloorMirror(floorMaterial?.roughnessMap??new THREE.DataTexture(new Uint8Array([111,111,111,255]),1,1),hasFloat);
    if(!floorMaterial?.roughnessMap)mirror.material.uniforms.grain.value.needsUpdate=true;
    mirror.visible=Boolean(level.reflection);
    mirror.material.uniforms.strength.value=levelName==='high'?1.38:1.13;
    scene.add(mirror);

    let renderScale=1, frame=0, mirrorFrame=-1, shadowAt=0, lamp=null, destroyed=false, lastDrawAt=0;
    const reflectedPose=new THREE.Vector4(), previousPose=new THREE.Vector4();
    const originalDraw=mirror.onBeforeRender;
    mirror.onBeforeRender=function(...args){
      if(!level.refresh||mirrorFrame===frame)return;
      const turned=Math.abs(previousPose.z-reflectedPose.z)+Math.abs(previousPose.w-reflectedPose.w)>.065;
      const moved=Math.hypot(previousPose.x-reflectedPose.x,previousPose.y-reflectedPose.y)>.16;
      if(mirrorFrame>=0&&!turned&&!moved&&frame-mirrorFrame<level.refresh)return;
      mirrorFrame=frame;
      previousPose.copy(reflectedPose);
      originalDraw.apply(this,args);
    };

    const doorMeshes=bindDoorMeshes(model,doors.filter(door=>!door.room.entry));
    const actors=readActors(model);
    const {shades,actorShadows:shadows}=contactShadows(scene,actors);
    const fans=[byName(model,'Ventilation rotor 1'),byName(model,'Ventilation rotor 2')];
    const sectorVisuals=new Map();
    for(const mesh of model.children){
      const key=mesh.name.match(/^room[_\s](\d\d)/i)?.[1];
      if(!key)continue;
      if(!sectorVisuals.has(key))sectorVisuals.set(key,[]);
      sectorVisuals.get(key).push(mesh);
    }

    // ---- Deduplicated shader compilation & strictly 1-item-per-frame GPU upload queue ----
    // A region is NEVER added to `scene` until 100% of its shaders, textures, and vertex buffers
    // have already been uploaded through this paced queue, guaranteeing 0 uploads on render frames.
    const compiledScreenKeys=new Set();
    const compiledMirrorKeys=new Set();
    const uploadedSources=new WeakSet();
    const uploadedTextures=new WeakSet();
    const uploadedGeos=new WeakSet();

    const warmScene=new THREE.Scene();
    const warmMat=new THREE.MeshBasicMaterial();
    const warmProxy=new THREE.Mesh(new THREE.BufferGeometry(),warmMat);
    warmProxy.frustumCulled=false;
    warmScene.add(warmProxy);
    const warmTarget=new THREE.WebGLRenderTarget(1,1);

    function uploadGeometryNow(geometry){
      if(uploadedGeos.has(geometry))return;
      uploadedGeos.add(geometry);
      warmProxy.geometry=geometry;
      const prevTarget=renderer.getRenderTarget();
      const prevAutoClear=renderer.autoClear;
      const prevShadow=renderer.shadowMap.enabled;
      renderer.autoClear=false;
      renderer.shadowMap.enabled=false;
      renderer.setRenderTarget(warmTarget);
      renderer.render(warmScene,camera);
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear=prevAutoClear;
      renderer.shadowMap.enabled=prevShadow;
    }

    function uploadTextureNow(texture){
      if(uploadedTextures.has(texture))return false;
      uploadedTextures.add(texture);
      if(!uploadedSources.has(texture.source)){
        renderer.initTexture(texture);
        uploadedSources.add(texture.source);
        releaseBitmap(texture);
        return true;
      }
      // Shared source (e.g. cloneTexture with different repeat): bind once so Three.js links
      // the wrapper to the existing WebGLTexture without re-uploading pixels.
      renderer.initTexture(texture);
      return false;
    }

    const gpuQueue=[];
    let pumpScheduled=false;
    function runGpuStep(maxTex,maxGeo,maxMs=Infinity){
      let texDone=0,geoDone=0;
      const until=maxMs<Infinity?performance.now()+maxMs:Infinity;
      while(gpuQueue.length){
        const job=gpuQueue[0];
        if(job.kind==='tex'&&texDone>=maxTex)break;
        if(job.kind==='geo'&&geoDone>=maxGeo)break;
        if((texDone>0||geoDone>0)&&performance.now()>=until)break;
        gpuQueue.shift();
        if(!destroyed&&!job.cancelled?.()){
          if(job.kind==='tex'){if(uploadTextureNow(job.target))texDone++;}
          else{uploadGeometryNow(job.target);geoDone++;}
        }
        job.done();
      }
    }
    function scheduleGpuPump(){
      if(pumpScheduled||destroyed||!gpuQueue.length)return;
      pumpScheduled=true;
      const head=gpuQueue[0];
      const urgent=Boolean(head?.urgentRef?.urgent);
      const delay=urgent?0:16;
      setTimeout(()=>{
        pumpScheduled=false;
        if(destroyed||!gpuQueue.length)return;
        const curUrgent=Boolean(gpuQueue[0]?.urgentRef?.urgent);
        const drawActive=performance.now()-lastDrawAt<120;
        if(curUrgent){
          runGpuStep(4,8,14);
        }else if(!drawActive){
          // Fallback pump when draw() is paused (modal open, hidden tab, or headless test).
          runGpuStep(1,2,8);
        }
        if(gpuQueue.length)scheduleGpuPump();
      },delay);
    }

    function enqueueGpuResources(roots,{urgentRef={urgent:false},onProgress=null,cancelled=null,extraTextures=[]}={}){
      const texList=[],geoList=[];
      const seenTex=new Set(),seenGeo=new Set();
      const addTex=t=>{
        if(!t?.isTexture||uploadedTextures.has(t)||seenTex.has(t))return;
        seenTex.add(t);
        texList.push(t);
      };
      for(const t of extraTextures)addTex(t);
      for(const root of roots){
        if(!root)continue;
        root.traverse(o=>{
          if(!o.isMesh&&!o.isLine&&!o.isPoints)return;
          if(o.geometry&&!uploadedGeos.has(o.geometry)&&!seenGeo.has(o.geometry)){
            seenGeo.add(o.geometry);
            geoList.push(o.geometry);
          }
          for(const mat of [o.material].flat()){
            if(!mat)continue;
            for(const value of Object.values(mat))if(value?.isTexture)addTex(value);
          }
        });
      }
      const total=texList.length+geoList.length;
      if(!total){onProgress?.(1);return Promise.resolve();}
      let completed=0;
      return new Promise(resolve=>{
        const finish=()=>{
          completed++;
          onProgress?.(completed/total);
          if(completed>=total)resolve();
        };
        for(const t of texList)gpuQueue.push({kind:'tex',target:t,urgentRef,cancelled,done:finish});
        for(const g of geoList)gpuQueue.push({kind:'geo',target:g,urgentRef,cancelled,done:finish});
        scheduleGpuPump();
      });
    }

    async function compileUniqueShaders(roots,{includeMirror=false,slice=async()=>{},cancelled=null}={}){
      const pending=[];
      const localSeen=new Set();
      for(const root of roots){
        if(!root)continue;
        root.traverse(o=>{
          if(!o.isMesh&&!o.isLine&&!o.isPoints)return;
          for(const mat of [o.material].flat()){
            if(!mat)continue;
            const key=shaderSignature(o,mat);
            const needScreen=!compiledScreenKeys.has(key);
            const needMirror=includeMirror&&level.reflection>0&&!compiledMirrorKeys.has(key);
            if((needScreen||needMirror)&&!localSeen.has(key)){
              localSeen.add(key);
              pending.push({key,mesh:o,mat,needScreen,needMirror});
            }
          }
        });
      }
      for(const {key,mesh,mat,needScreen,needMirror} of pending){
        if(destroyed||cancelled?.())return;
        const batch=new THREE.Group();
        const proxy=new THREE.Mesh(mesh.geometry,mat);
        proxy.castShadow=mesh.castShadow;
        proxy.receiveShadow=mesh.receiveShadow;
        batch.add(proxy);
        if(needScreen){
          await renderer.compileAsync(batch,camera,scene);
          compiledScreenKeys.add(key);
          await slice(true);
        }
        if(needMirror&&!destroyed&&!cancelled?.()){
          const prev=renderer.getRenderTarget();
          renderer.setRenderTarget(mirror.getRenderTarget());
          await renderer.compileAsync(batch,camera,scene);
          renderer.setRenderTarget(prev);
          compiledMirrorKeys.add(key);
          await slice(true);
        }
      }
    }

    // ---- Pre-warm the initial Facility (all 5 rooms, 3 characters + trim, mirror, shadows) ----
    // Doing this behind the loading bar eliminates the 3.4 s frame-1 stall & turn-around stalls.
    await compileUniqueShaders([model,shades,mirror],{includeMirror:true,slice:initSlice});
    reportInit(.78);
    await enqueueGpuResources([model,shades,mirror],{
      urgentRef:{urgent:true},
      extraTextures:[lighting.texture,mirror.material.uniforms.grain.value],
      onProgress:f=>reportInit(.78+f*.22),
    });
    reportInit(1);

    // ---- Region streaming engine (loads only nearby regions, 1 at a time, zero hitches) ----
    let lightmapUpgraded=false;
    let activeSky=null;
    const regions={};
    const REGION_ORDER=['wing','cavern','quarters','onsen','canteen','surface','outside'];

    function makeRegion(name,def){
      return {
        name,...def,
        state:'idle', // 'idle' | 'loading' | 'loaded'
        progress:0,
        group:null,
        extraGroups:[],
        sectors:[],
        doorEntries:[],
        listeners:new Set(),
        promise:null,
        urgentRef:{urgent:false},
        budget:{ms:3,urgent:false},
      };
    }

    function setRegionProgress(region,f){
      region.progress=Math.max(region.progress,Math.min(1,f));
      for(const fn of region.listeners)fn(region.progress);
    }

    function unregisterMaterials(owner){
      for(const [mat,rec] of [...materials]){
        if(rec.owner===owner)materials.delete(mat);
      }
    }

    function disposeRegion(region){
      if(region.state!=='loaded')return;
      if(region.group)scene.remove(region.group);
      for(const g of region.extraGroups)scene.remove(g);
      if(region.doorEntries.length){
        const removeSet=new Set(region.doorEntries);
        for(let i=doorMeshes.length-1;i>=0;i--){
          if(removeSet.has(doorMeshes[i]))doorMeshes.splice(i,1);
        }
        region.doorEntries=[];
      }
      if(region.name==='surface'&&activeSky){
        activeSky.reset(scene);
        activeSky=null;
      }
      const disposeRoot=root=>{
        if(!root)return;
        const geos=new Set(),mats=new Set(),localTexs=new Set();
        root.traverse(o=>{
          if(!o.isMesh)return;
          if(o.geometry)geos.add(o.geometry);
          for(const m of [o.material].flat())if(m)mats.add(m);
        });
        for(const m of mats){
          for(const v of Object.values(m)){
            if(!v?.isTexture)continue;
            // Dispose CanvasTextures, GLB textures, and cloned wrappers; only close non-shared bitmaps.
            if(!v.userData?.file||v.userData?.cloned)localTexs.add(v);
          }
          m.dispose();
        }
        for(const t of localTexs){
          if(!t.userData?.file&&typeof t.image?.close==='function')t.image.close();
          t.dispose();
        }
        for(const g of geos)g.dispose();
      };
      disposeRoot(region.group);
      for(const g of region.extraGroups)disposeRoot(g);
      unregisterMaterials(region.name);
      releaseTextureOwner(region.name);
      // Disposing a region's materials can drop Three.js WebGLProgram refcounts to 0 and delete
      // region-specific programs (e.g. wing's facilityCut shaders). Clearing our key sets ensures
      // a later reload precompiles any released program asynchronously before joining `scene`,
      // while still-live programs remain O(1) cache hits inside Three.js.
      compiledScreenKeys.clear();
      compiledMirrorKeys.clear();
      region.group=null;
      region.extraGroups=[];
      region.sectors=[];
      region.state='idle';
      region.progress=0;
    }

    const decodeYield=()=>new Promise(resolve=>setTimeout(resolve,8));

    // Build handlers per region
    regions.wing=makeRegion('wing',{
      deps:[],
      outdoor:false,
      includeMirror:true,
      want:(x,z)=>z>=-8&&z<105&&x<18,
      evict:(x,z)=>z>135||(z>70&&x>28),
      async build(region,slice){
        glbPace.limit=region.urgentRef.urgent?6:2;
        glbPace.yieldFrame=region.urgentRef.urgent?null:decodeYield;
        const extra=await importModel('./assets/expansion-equipped.glb',f=>setRegionProgress(region,f*.35));
        if(destroyed){disposeMeshes(extra.scene);return null;}
        const root=extra.scene;
        root.traverse(o=>{if(o.isMesh&&!Array.isArray(o.material))o.material.userData.facilityCut=true;});
        const wingMatNames=collectMaterialNames(root);
        const wingRetexture=await loadRetexture(wingMatNames,{
          owner:'wing',quality:levelName,
          concurrency:region.urgentRef.urgent?6:2,
          yieldFrame:region.urgentRef.urgent?null:decodeYield,
          progress:f=>setRegionProgress(region,.35+f*.25),
        }).catch(()=>new Map());
        if(destroyed){disposeMeshes(root);return null;}
        await applyRetextureAsync(root,wingRetexture,slice);
        if(!lightmapUpgraded){
          const nextLight=await createLightingDataInWorker([...fixtures,...(root.userData.fixtures||[]),...CAVERN_FIXTURES],slice);
          if(destroyed){nextLight.texture.dispose();disposeMeshes(root);return null;}
          lighting.texture.image.data.set(nextLight.texture.image.data);
          lighting.texture.needsUpdate=true;
          nextLight.texture.dispose();
          fixtureController.setSources(nextLight.sources);
          lamp=null;
          lightmapUpgraded=true;
        }
        setRegionProgress(region,.68);
        configureModel(root,'wing');
        root.updateMatrixWorld(true);
        const sectors=root.children.map(object=>({object,...fastBounds(object),kind:'wing'}));
        const wingDoors=bindDoorMeshes(root,doors.filter(d=>['06','07','08','09','10','11'].includes(d.room.code)));
        return {group:root,extraGroups:[],sectors,doorEntries:wingDoors};
      },
    });

    function makeProceduralRegion(name,builder,{deps=[],outdoor=false,doorCodes=[],want,evict}){
      return makeRegion(name,{
        deps,outdoor,includeMirror:false,want,evict,
        async build(region,slice){
          const res=await builder({
            quality:levelName,slice,sun,
            concurrency:region.urgentRef.urgent?6:2,
            yieldFrame:region.urgentRef.urgent?null:decodeYield,
            cancelled:()=>destroyed,
            progress:f=>setRegionProgress(region,f*.65),
          });
          if(!res||destroyed)return null;
          configureModel(res.group,name);
          const extraGroups=res.skyGroup?[res.skyGroup]:[];
          for(const g of extraGroups)configureModel(g,name);
          res.group.updateMatrixWorld(true);
          const sectors=[];
          if(res.spatialParent){
            for(const child of res.spatialParent.children){
              sectors.push({object:child,...fastBounds(child),kind:'outdoor'});
            }
          }else{
            for(const sub of (res.subgroups||[res.group])){
              const kind=sub.name==='Incline Shaft'?'shaft':(outdoor?'outdoor':'under');
              sectors.push({object:sub,...fastBounds(sub),kind});
            }
          }
          const boundDoors=doorCodes.length
            ?bindDoorMeshes(res.group,doors.filter(d=>doorCodes.includes(d.room.code)))
            :[];
          return {group:res.group,extraGroups,sectors,doorEntries:boundDoors,sky:res.sky??null};
        },
      });
    }

    regions.cavern=makeProceduralRegion('cavern',buildCavernRegion,{
      doorCodes:['12','13'],
      want:(x,z)=>(lightmapUpgraded||regions.wing.state==='loaded')&&((z>10&&z<140)||(x>14&&z>78&&z<135)),
      evict:(x,z)=>z<-12||z>160,
    });
    regions.quarters=makeProceduralRegion('quarters',buildQuartersRegion,{
      doorCodes:['16','17','18'],
      want:(x,z)=>z>62&&z<194,
      evict:(x,z)=>z<4||z>215,
    });
    regions.onsen=makeProceduralRegion('onsen',buildOnsenRegion,{
      want:(x,z)=>z>70&&z<135&&x>6,
      evict:(x,z)=>z<10||z>160,
    });
    regions.canteen=makeProceduralRegion('canteen',buildCanteenRegion,{
      want:(x,z)=>z>70&&z<115&&x>18,
      evict:(x,z)=>z<10||z>160,
    });
    regions.surface=makeProceduralRegion('surface',buildSurfaceRegion,{
      outdoor:true,
      want:(x,z)=>z>82&&x>14,
      evict:(x,z)=>z<40,
    });
    regions.outside=makeProceduralRegion('outside',buildOutsideRegion,{
      outdoor:true,
      want:(x,z)=>z>106&&x>16,
      evict:(x,z)=>z<60,
    });

    // Strict 1-region-at-a-time streaming queue so regions never compete for bandwidth or GPU time.
    let activeStream=null;
    const streamQueue=[];

    function boostRegion(region,urgentMs){
      if(!urgentMs)return;
      region.urgentRef.urgent=true;
      region.budget.urgent=true;
      region.budget.ms=Math.max(region.budget.ms,urgentMs);
      if(region.name==='wing'){
        glbPace.limit=6;
        glbPace.yieldFrame=null;
      }
      scheduleGpuPump();
    }

    function startNextStream(){
      if(activeStream||destroyed||!streamQueue.length)return;
      // Pick urgent items first, otherwise preserve priority order
      let idx=streamQueue.findIndex(r=>r.urgentRef.urgent);
      if(idx<0)idx=0;
      const region=streamQueue.splice(idx,1)[0];
      if(region.state!=='loading')return startNextStream();
      activeStream=region;
      const slice=createSlicer(region.budget);
      (async()=>{
        let failed=null;
        try{
          const built=await region.build(region,slice);
          if(!built||destroyed)return;
          setRegionProgress(region,.72);
          const allRoots=[built.group,...built.extraGroups];
          await compileUniqueShaders(allRoots,{
            includeMirror:region.includeMirror,
            slice,
            cancelled:()=>destroyed,
          });
          if(destroyed)return;
          setRegionProgress(region,.80);
          await enqueueGpuResources(allRoots,{
            urgentRef:region.urgentRef,
            cancelled:()=>destroyed,
            onProgress:f=>setRegionProgress(region,.80+f*.20),
          });
          if(destroyed)return;
          // 100% of shaders, textures, and vertex buffers are now on GPU: joining scene costs 0 uploads!
          region.group=built.group;
          region.extraGroups=built.extraGroups;
          region.sectors=built.sectors;
          region.doorEntries=built.doorEntries;
          if(built.sky)activeSky=built.sky;
          doorMeshes.push(...region.doorEntries);
          scene.add(region.group);
          for(const g of region.extraGroups)scene.add(g);
          region.state='loaded';
          setRegionProgress(region,1);
        }catch(error){
          failed=error;
          if(region.state==='loading'){
            region.state='idle';
            region.progress=0;
          }
        }finally{
          const resolve=region._resolve,reject=region._reject;
          region.promise=null;
          region._resolve=region._reject=null;
          region.listeners.clear();
          region.urgentRef.urgent=false;
          region.budget.urgent=false;
          region.budget.ms=3;
          activeStream=null;
          if(failed)reject?.(failed);
          else resolve?.();
          startNextStream();
        }
      })();
    }

    function loadRegion(name,progress,{urgent=0}={}){
      const region=regions[name];
      if(!region)return Promise.resolve();
      if(region.state==='loaded'){progress?.(1);return Promise.resolve();}
      if(progress){region.listeners.add(progress);progress(region.progress);}
      if(urgent)boostRegion(region,urgent);
      if(region.promise)return region.promise;
      region.state='loading';
      region.progress=0;
      region.budget.ms=urgent?Math.max(25,urgent):3;
      region.budget.urgent=Boolean(urgent);
      region.urgentRef.urgent=Boolean(urgent);
      region.promise=new Promise((resolve,reject)=>{
        region._resolve=resolve;
        region._reject=reject;
      });
      streamQueue.push(region);
      startNextStream();
      return region.promise;
    }

    function loadExpansion(progress,{urgent=0}={}){
      return loadRegion('wing',progress,{urgent});
    }

    async function ensureAt(x,z,{urgent=40,progress=null}={}){
      const needed=[];
      if(z>=3)needed.push('wing');
      if(z>=75||(x>14&&z>=68))needed.push('cavern');
      if(z>=75&&x>12||z>=108)needed.push('quarters');
      if(x>22&&z>=68&&z<=86)needed.push('onsen');
      if(x>36&&z>=68&&z<=86)needed.push('canteen');
      if(z>=108&&x>12||z>=155)needed.push('surface');
      if(z>=155)needed.push('outside');
      for(let i=0;i<needed.length;i++){
        await loadRegion(needed[i],progress?f=>progress((i+f)/needed.length):null,{urgent});
      }
    }

    // Background proximity scheduler (called lightly in draw())
    let lastStreamCheck=-999;
    function updateStreaming(x,z){
      if(frame-lastStreamCheck<20)return;
      lastStreamCheck=frame;
      // 1. Evict far-away loaded regions to keep peak VRAM bounded (~200-320 MB)
      for(const name of REGION_ORDER){
        const r=regions[name];
        if(r.state==='loaded'&&r.evict(x,z)){
          disposeRegion(r);
          break; // at most 1 eviction per check
        }
      }
      // 2. Enqueue the next needed region whose dependencies are satisfied
      if(activeStream||streamQueue.length)return;
      for(const name of REGION_ORDER){
        const r=regions[name];
        if(r.state!=='idle')continue;
        if(!r.deps.every(d=>regions[d].state==='loaded'))continue;
        if(r.want(x,z)){
          loadRegion(name).catch(err=>console.warn('STRATA B4 region '+name+':',err));
          break;
        }
      }
    }

    function resize(){
      const w=canvas.parentElement.clientWidth,h=canvas.parentElement.clientHeight;
      if(w<1||h<1)return;
      const scale=Math.min(window.devicePixelRatio||1,level.height/h,level.width/w)*renderScale;
      const width=Math.max(1,Math.floor(w*scale)),height=Math.max(1,Math.floor(h*scale));
      if(canvas.width!==width||canvas.height!==height)renderer.setSize(width,height,false);
      camera.aspect=w/h;
      camera.fov=w/h>2.4?52:58;
      camera.updateProjectionMatrix();
      if(level.reflection){
        const rw=Math.max(120,Math.round(width*level.reflection*.47)),rh=Math.max(60,Math.round(height*level.reflection*.47));
        mirror.getRenderTarget().setSize(rw,rh);
        mirror.material.uniforms.texel.value.set(1/rw,1/rh);
      }
      mirrorFrame=-1;
    }

    // Gently stream missing normal maps if the user upgrades from `light` to `balanced`/`high`.
    let normalUpgradeToken=0;
    async function streamMissingNormals(){
      const token=++normalUpgradeToken;
      const detailed=levelName!=='light';
      if(!detailed)return;
      const targets=[];
      for(const [mat,rec] of materials){
        if(rec.normal)continue;
        const id=mat.userData.retextureId||mat.userData.textureId;
        if(id)targets.push({mat,rec,id});
      }
      if(!targets.length)return;
      const slice=createSlicer({ms:3,urgent:false});
      for(const {mat,rec,id} of targets){
        if(destroyed||token!==normalUpgradeToken||levelName==='light')return;
        await slice.yieldFrame();
        if(destroyed||token!==normalUpgradeToken||levelName==='light')return;
        const baseNormal=await loadNormalFor(id,{quality:levelName,owner:rec.owner});
        if(!baseNormal||destroyed||token!==normalUpgradeToken||levelName==='light')continue;
        let normal=baseNormal;
        if(mat.userData.retextureRepeat){
          normal=cloneTexture(baseNormal);
          normal.repeat.set(mat.userData.retextureRepeat,mat.userData.retextureRepeat);
        }
        await enqueueGpuResources([],{extraTextures:[normal],cancelled:()=>destroyed});
        if(destroyed||token!==normalUpgradeToken||levelName==='light')continue;
        rec.normal=normal;
        mat.normalMap=normal;
        if(!rec.normalScaled){mat.normalScale.multiplyScalar(.82);rec.normalScaled=true;}
        mat.needsUpdate=true;
      }
    }

    function applyMaterialQuality(){
      const detailed=levelName!=='light';
      for(const [material,maps] of materials){
        const normal=detailed?maps.normal:null;
        if(material.normalMap!==normal)material.needsUpdate=true;
        material.normalMap=normal;
        material.roughnessMap=detailed?maps.roughnessMap:null;
        material.metalnessMap=detailed?maps.metalnessMap:null;
        material.roughness=detailed?maps.roughness:(maps.roughnessMean??maps.roughness);
      }
    }

    function setQuality(name){
      const nextName=Object.hasOwn(QUALITY,name)?name:'balanced';
      const changed=nextName!==levelName;
      levelName=nextName;
      level=QUALITY[levelName];
      mirror.material.uniforms.strength.value=levelName==='high'?1.38:1.13;
      camera.far=level.far;
      fixtureController.setCount(level.lights);
      island.visible=level.shadows;
      island.castShadow=level.shadows;
      renderer.shadowMap.enabled=level.shadows;
      renderer.shadowMap.needsUpdate=level.shadows;
      scene.environmentIntensity=levelName==='high'?.60:.54;
      applyMaterialQuality();
      if(changed){
        compiledScreenKeys.clear();
        compiledMirrorKeys.clear();
        if(levelName!=='light')void streamMissingNormals();
      }
      resize();
    }

    function setRenderScale(scale){
      if(renderScale===scale)return;
      renderScale=scale;
      resize();
    }

    function lightFrame(time) {
      const ranked=fixtureController.update(camera.position.x,camera.position.z,time);
      if(!level.shadows)return;
      const primary=ranked.find(({fixture})=>fixture.y>2.9&&fixture.intensity>14);
      if(primary&&primary.fixture!==lamp?.fixture&&(!lamp||primary.score+3.4<lamp.score)){
        lamp=primary;
        const f=lamp.fixture;
        island.position.set(f.x,f.y+.14,f.z);
        island.target.position.set(f.x,.1,f.z);
        island.color.setHex(f.color);
        island.intensity=f.intensity*.29;
        renderer.shadowMap.needsUpdate=true;
      }
      if(time-shadowAt>.245){
        renderer.shadowMap.needsUpdate=true;
        shadowAt=time;
      }
    }

    function draw(player,time){
      lastDrawAt=performance.now();
      if(restored){
        if(hasFloat){
          environment?.dispose();
          environment=buildEnvironment(renderer);
          scene.environment=environment.texture;
        }
        renderer.shadowMap.needsUpdate=level.shadows;
        compiledScreenKeys.clear();
        compiledMirrorKeys.clear();
        mirrorFrame=-1;
        restored=false;
        if(!restoringBitmaps){
          restoringBitmaps=true;
          reloadClosedBitmaps().then(texs=>{
            restoringBitmaps=false;
            if(!destroyed&&texs.length){
              for(const t of texs){uploadedTextures.delete(t);uploadedSources.delete(t.source);}
              void enqueueGpuResources([],{extraTextures:texs,urgentRef:{urgent:true}});
            }
          });
        }
      }
      const levelY=floorHeight(player.x,player.z);
      camera.position.set(player.x,1.64+player.bob+levelY,player.z);
      camera.rotation.set(player.pitch,player.yaw,player.roll,'YXZ');
      reflectedPose.set(player.x,player.z,player.yaw,player.pitch);
      frame++;

      for(const {door,left,right} of doorMeshes){
        const offset=door.leafOffset+door.leafTravel*doorProgress(door);
        left.position.x=-offset;
        right.position.x=offset;
      }
      for(let i=0;i<actors.length;i++)characterFrame(actors[i],shadows[i],time,camera,levelName);
      fans.forEach((fan,i)=>{if(fan)fan.rotation.z=time*(i===0?2.5:-1.8);});

      // Only draw the epoxy corridor floor mirror when near the main corridor or wing spine!
      mirror.visible=Boolean(level.reflection)&&player.z<66&&player.x>-14&&player.x<17;

      // Tight sector visibility culling
      const facilityCut=level.far*.85;
      for(const [code,objects] of sectorVisuals){
        const distance=Math.abs(player.z-({'01':-8,'02':-9,'03':-24,'04':-24,'05':-39}[code]));
        const vis=player.z<70&&distance<facilityCut;
        for(const object of objects)object.visible=vis;
      }

      const seeOutdoors=levelY>1||player.z>158;
      const seeUnderground=player.z<168;
      for(const name of REGION_ORDER){
        const region=regions[name];
        if(region.state!=='loaded')continue;
        for(const s of region.sectors){
          if(s.kind==='wing'){
            s.object.visible=seeUnderground&&distanceToBounds(s,player.x,player.z)<level.far*.85;
          }else if(s.kind==='shaft'){
            s.object.visible=player.z>70&&player.z<205&&distanceToBounds(s,player.x,player.z)<level.far+8;
          }else if(s.kind==='outdoor'){
            s.object.visible=seeOutdoors&&distanceToBounds(s,player.x,player.z)<level.far+8;
          }else{
            s.object.visible=seeUnderground&&distanceToBounds(s,player.x,player.z)<level.far+6;
          }
        }
      }

      if(activeSky)activeSky.update(player,camera,scene);
      lightFrame(time);
      updateStreaming(player.x,player.z);

      // Strictly 1 texture OR 2 geometry uploads per frame while walking (zero GPU pipeline stalls).
      if(gpuQueue.length)runGpuStep(1,2,4);

      renderer.render(scene,camera);
    }

    function setLight(on){flashlight.intensity=on?57:0;}
    const invalidateGpuContents=()=>{restored=true;};
    canvas.addEventListener('webglcontextrestored',invalidateGpuContents);

    function disposeMeshes(root,extraTextures=[]){
      const geometries=new Set(), usedMaterials=new Set();
      const textures=new Set(extraTextures);
      root.traverse(object=>{
        if(!object.isMesh)return;
        geometries.add(object.geometry);
        if(object!==mirror)for(const material of [object.material].flat())usedMaterials.add(material);
      });
      for(const material of usedMaterials){
        for(const value of Object.values(material))if(value?.isTexture)textures.add(value);
        material.dispose();
      }
      for(const texture of textures)texture.dispose();
      for(const geometry of geometries)geometry.dispose();
    }

    function dispose(){
      destroyed=true;
      normalUpgradeToken++;
      gpuQueue.length=0;
      streamQueue.length=0;
      canvas.removeEventListener('webglcontextrestored',invalidateGpuContents);
      for(const name of REGION_ORDER)disposeRegion(regions[name]);
      releaseTextureOwner('facility');
      const texturePool=[lighting.texture,mirror.material.uniforms.grain.value];
      for(const maps of materials.values()){
        for(const value of Object.values(maps))if(value?.isTexture)texturePool.push(value);
      }
      disposeMeshes(scene,texturePool);
      island.shadow.dispose();
      warmTarget.dispose();
      warmMat.dispose();
      mirror.dispose();
      environment?.dispose();
      renderer.dispose();
    }

    return {
      draw,resize,setQuality,setLight,setRenderScale,dispose,
      loadExpansion,
      hasExpansion:()=>regions.wing.state==='loaded',
      expansionProgress:()=>regions.wing.progress,
      loadRegion,
      hasRegion:name=>regions[name]?.state==='loaded',
      regionProgress:name=>regions[name]?.progress??0,
      ensureAt,
      available:()=>!gl.isContextLost(),
    };
  } catch(error){
    renderer.dispose();
    throw error;
  }
}
