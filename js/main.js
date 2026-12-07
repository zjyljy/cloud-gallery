import * as THREE from 'three';
import { GLTFLoader } from '../lib/GLTFLoader.js';

/* ============================================================
 * 云端美术馆 · 交互式 3D 虚拟展厅（纯前端版）
 * 技术要点：
 *  1. 手写 GLSL 着色器（展品菲涅尔边缘光 / 地板程序化棋盘）
 *  2. 双展区空间 + 第一人称漫游 + AABB 碰撞
 *  3. 射线拾取展品，弹出详情卡片
 *  4. WebAudio 合成背景音乐与脚步声（无需外部音频文件）
 *  5. 昼夜光照切换、亮度联动、雾效氛围
 *  本版本为纯静态前端，无需任何后端服务，上传静态托管即可运行。
 * ============================================================ */

// ============================================================
// 一、手写 GLSL 着色器
// ============================================================

const EXHIBIT_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  varying vec3 vNormalW;
  varying vec3 vPosW;

  void main() {
    // 呼吸式轻微缩放：顶点着色器阶段的几何形变
    float breath = 1.0 + sin(uTime * 2.0) * 0.012 * uPulse;
    vec3 scaled = position * breath;

    vec4 worldPos = modelMatrix * vec4(scaled, 1.0);
    vPosW = worldPos.xyz;
    vNormalW = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const EXHIBIT_FRAG = /* glsl */ `
  uniform vec3  uColor;
  uniform vec3  uLightDir;
  uniform vec3  uLightColor;
  uniform vec3  uAmbient;
  uniform float uTime;
  uniform float uHover;
  uniform float uPulse;
  varying vec3 vNormalW;
  varying vec3 vPosW;

  void main() {
    vec3 N = normalize(vNormalW);
    vec3 L = normalize(uLightDir);
    vec3 V = normalize(cameraPosition - vPosW);

    // Lambert 漫反射
    float diff = max(dot(N, L), 0.0);

    // Blinn-Phong 高光（半程向量）
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 48.0) * 0.45;

    // 菲涅尔边缘光
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);

    // 呼吸脉动
    float pulse = 1.0 + sin(uTime * 1.6) * 0.08 * uPulse;

    vec3 color = (uAmbient * uColor + uLightColor * uColor * diff) * pulse;
    color += uLightColor * spec;

    // 边缘光：默认为冷暖青，悬停切暖金并增强
    vec3 rimColor = mix(vec3(0.32, 0.72, 0.95), vec3(1.0, 0.82, 0.25), uHover);
    color += rimColor * fresnel * mix(0.32, 1.05, uHover);
    color += vec3(0.10, 0.09, 0.04) * uHover;

    gl_FragColor = vec4(color, 1.0);
  }
`;

const FLOOR_VERT = /* glsl */ `
  varying vec3 vPosW;
  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vPosW = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const FLOOR_FRAG = /* glsl */ `
  uniform vec3  uDark;
  uniform vec3  uLight;
  uniform float uScale;
  uniform float uBrightness;
  varying vec3 vPosW;

  void main() {
    // 程序化棋盘：世界坐标取整得到方格索引
    vec2 grid = floor(vPosW.xz * uScale);
    float checker = mod(grid.x + grid.y, 2.0);
    vec3 baseColor = mix(uDark, uLight, checker);

    // 网格细分描边
    vec2 f = fract(vPosW.xz * uScale);
    float line = smoothstep(0.0, 0.04, min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)));
    baseColor *= mix(0.74, 1.0, line);

    // 远处渐隐，增强纵深
    float dist = length(vPosW.xz - cameraPosition.xz);
    float fade = 1.0 - smoothstep(14.0, 38.0, dist) * 0.42;

    gl_FragColor = vec4(baseColor * uBrightness * fade, 1.0);
  }
`;

// ============================================================
// 二、基础渲染环境
// ============================================================
const container = document.getElementById('canvas-container');
const scene = new THREE.Scene();
const DAY_BG = 0x9fc4e8;
const NIGHT_BG = 0x0a0f18;
scene.background = new THREE.Color(DAY_BG);
scene.fog = new THREE.Fog(DAY_BG, 22, 52);

const camera = new THREE.PerspectiveCamera(
  68, window.innerWidth / window.innerHeight, 0.1, 120
);
const START_POS = new THREE.Vector3(0, 1.62, 6.4);
camera.position.copy(START_POS);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

// 空间常量
const ROOM_H = 4.2;
const MAIN = { x1: -10, x2: 10, z1: -8, z2: 8 };
const SIDE = { x1: 10, x2: 18, z1: -4, z2: 4 };
const DOOR = { z1: -1.6, z2: 1.6 };
const WALL_T = 0.3;

// ============================================================
// 三、程序化纹理与缩略图
// ============================================================
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function makeWallTexture() {
  const c = makeCanvas(256, 256);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#e2dccd';
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = '#cdc6b4';
  ctx.lineWidth = 2;
  for (let y = 0; y <= 256; y += 34) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(256, y); ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(5, 2.4);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 为展品生成详情卡片里的小缩略图 */
function makeShapeThumb(shape, color) {
  const c = makeCanvas(220, 108);
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 220, 108);
  g.addColorStop(0, '#20303f');
  g.addColorStop(1, '#101820');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 220, 108);

  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 22;
  ctx.beginPath();
  if (shape === 'sphere') {
    ctx.arc(110, 54, 30, 0, Math.PI * 2);
  } else if (shape === 'torus') {
    ctx.arc(110, 54, 30, 0, Math.PI * 2);
    ctx.arc(110, 54, 13, 0, Math.PI * 2, true);
  } else if (shape === 'box') {
    ctx.rect(82, 26, 56, 56);
  } else if (shape === 'ico' || shape === 'octa') {
    ctx.moveTo(110, 20); ctx.lineTo(142, 54);
    ctx.lineTo(110, 88); ctx.lineTo(78, 54);
  } else {
    ctx.moveTo(110, 20); ctx.lineTo(140, 40); ctx.lineTo(140, 74);
    ctx.lineTo(110, 90); ctx.lineTo(80, 74); ctx.lineTo(80, 40);
  }
  ctx.closePath();
  ctx.fill();
  ctx.shadowBlur = 0;
  return c;
}

// ============================================================
// 四、场景搭建
// ============================================================
const colliders = [];       // 展台 AABB
const wallColliders = [];   // 墙体 AABB
const pickables = [];       // 可拾取对象
const shaderMats = [];      // 需要推进 uTime 的着色器材质

const wallMat = new THREE.MeshStandardMaterial({ map: makeWallTexture(), roughness: 1, side: THREE.DoubleSide });
const pedestalMat = new THREE.MeshStandardMaterial({ color: 0xe6e0d2, roughness: 0.85 });

const floorMat = new THREE.ShaderMaterial({
  vertexShader: FLOOR_VERT,
  fragmentShader: FLOOR_FRAG,
  uniforms: {
    uDark: { value: new THREE.Color('#6d6456') },
    uLight: { value: new THREE.Color('#c6bba6') },
    uScale: { value: 0.42 },
    uBrightness: { value: 1.0 }
  }
});

function addFloor(cx, cz, w, d) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), floorMat);
  m.rotation.x = -Math.PI / 2;
  m.position.set(cx, 0, cz);
  scene.add(m);
}
addFloor((MAIN.x1 + MAIN.x2) / 2, (MAIN.z1 + MAIN.z2) / 2, MAIN.x2 - MAIN.x1, MAIN.z2 - MAIN.z1);
addFloor((SIDE.x1 + SIDE.x2) / 2, (SIDE.z1 + SIDE.z2) / 2, SIDE.x2 - SIDE.x1, SIDE.z2 - SIDE.z1);

// 天花板使用不受光照影响的材质，避免背向光源发灰
const CEIL_DAY = new THREE.Color(0xe4ded0);
const CEIL_NIGHT = new THREE.Color(0x121820);
const ceilMat = new THREE.MeshBasicMaterial({ color: CEIL_DAY.clone() });
function addCeiling(cx, cz, w, d) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), ceilMat);
  m.rotation.x = Math.PI / 2;
  m.position.set(cx, ROOM_H, cz);
  scene.add(m);
}
addCeiling((MAIN.x1 + MAIN.x2) / 2, (MAIN.z1 + MAIN.z2) / 2, MAIN.x2 - MAIN.x1, MAIN.z2 - MAIN.z1);
addCeiling((SIDE.x1 + SIDE.x2) / 2, (SIDE.z1 + SIDE.z2) / 2, SIDE.x2 - SIDE.x1, SIDE.z2 - SIDE.z1);

function addWall(x1, x2, z1, z2) {
  const cx = (x1 + x2) / 2, cz = (z1 + z2) / 2;
  const w = Math.abs(x2 - x1), d = Math.abs(z2 - z1);
  const horizontal = w >= d;
  const geo = new THREE.PlaneGeometry(horizontal ? w : d, ROOM_H);
  const wall = new THREE.Mesh(geo, wallMat);
  wall.position.set(cx, ROOM_H / 2, cz);
  wall.rotation.y = horizontal ? 0 : Math.PI / 2;
  scene.add(wall);

  wallColliders.push({
    minX: Math.min(x1, x2) - WALL_T / 2, maxX: Math.max(x1, x2) + WALL_T / 2,
    minZ: Math.min(z1, z2) - WALL_T / 2, maxZ: Math.max(z1, z2) + WALL_T / 2
  });
}

addWall(MAIN.x1, MAIN.x2, MAIN.z1, MAIN.z1);
addWall(MAIN.x1, MAIN.x2, MAIN.z2, MAIN.z2);
addWall(MAIN.x1, MAIN.x1, MAIN.z1, MAIN.z2);
// 右侧墙在门洞处断开
addWall(MAIN.x2, MAIN.x2, MAIN.z1, DOOR.z1);
addWall(MAIN.x2, MAIN.x2, DOOR.z2, MAIN.z2);
addWall(SIDE.x2, SIDE.x2, SIDE.z1, SIDE.z2);
addWall(SIDE.x1, SIDE.x2, SIDE.z1, SIDE.z1);
addWall(SIDE.x1, SIDE.x2, SIDE.z2, SIDE.z2);

// 门楣
const lintel = new THREE.Mesh(
  new THREE.BoxGeometry(WALL_T, ROOM_H - 2.5, DOOR.z2 - DOOR.z1),
  wallMat
);
lintel.position.set(MAIN.x2, 2.5 + (ROOM_H - 2.5) / 2, 0);
scene.add(lintel);

// ============================================================
// 五、展品
// ============================================================
function createExhibitMaterial(color) {
  const mat = new THREE.ShaderMaterial({
    vertexShader: EXHIBIT_VERT,
    fragmentShader: EXHIBIT_FRAG,
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uLightDir: { value: new THREE.Vector3(0.5, 1.0, 0.42).normalize() },
      uLightColor: { value: new THREE.Color(0xffffff) },
      uAmbient: { value: new THREE.Color(0.50, 0.52, 0.56) },
      uTime: { value: 0 },
      uHover: { value: 0 },
      uPulse: { value: 1 }
    }
  });
  shaderMats.push(mat);
  return mat;
}

function addExhibit(opt) {
  const { x, z, color, shape, geo, title, desc, tag } = opt;

  const pedestal = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.0, 1.6), pedestalMat);
  pedestal.position.set(x, 0.5, z);
  pedestal.castShadow = true;
  pedestal.receiveShadow = true;
  scene.add(pedestal);
  colliders.push({ x, z, half: 0.85 });

  const mesh = new THREE.Mesh(geo(), createExhibitMaterial(color));
  mesh.position.set(x, 1.55, z);
  mesh.castShadow = true;
  mesh.userData = {
    title,
    desc,
    tag: tag || '几何展品',
    thumb: makeShapeThumb(shape, '#' + new THREE.Color(color).getHexString())
  };
  scene.add(mesh);
  pickables.push(mesh);
  return mesh;
}

addExhibit({
  x: -5.8, z: -4.6, color: 0xb0703a, shape: 'sphere', tag: '主展厅 · 几何展品',
  title: '青铜球形器',
  desc: '以球体呼应古代青铜礼器的圆融造型。表面由手写片元着色器逐像素计算漫反射与菲涅尔边缘光，靠近观察时可见球体轮廓上的一圈冷青微光。',
  geo: () => new THREE.SphereGeometry(0.52, 48, 32)
});
addExhibit({
  x: 0, z: -5.6, color: 0x3fb6b0, shape: 'torus', tag: '主展厅 · 几何展品',
  title: '环形金属雕塑',
  desc: '圆环象征循环与联结。材质使用手写 Blinn-Phong 高光，转动视角时高光沿环面滑动，配合呼吸脉动呈现轻微的"活着"的质感。',
  geo: () => new THREE.TorusGeometry(0.46, 0.16, 24, 56)
});
addExhibit({
  x: 5.8, z: -4.6, color: 0xa8443c, shape: 'box', tag: '主展厅 · 几何展品',
  title: '石刻方印',
  desc: '立方体在六个面上形成明暗分明的块面关系，是观察 Lambert 漫反射最直观的形体：法线朝向光源的面亮，背光面只保留环境光。',
  geo: () => new THREE.BoxGeometry(0.72, 0.72, 0.72)
});
addExhibit({
  x: 5.8, z: 3.8, color: 0x7a5bb0, shape: 'ico', tag: '主展厅 · 几何展品',
  title: '多面体晶簇',
  desc: '二十面体的多切面结构让菲涅尔边缘光沿棱边叠加，形成类似宝石的折线光晕，是几何体与着色器结合的代表展品。',
  geo: () => new THREE.IcosahedronGeometry(0.52, 0)
});
addExhibit({
  x: 13.2, z: -1.8, color: 0xd9a93c, shape: 'octa', tag: '侧展区 · 几何展品',
  title: '金色八面体',
  desc: '侧展区的金黄色八面体，上下尖顶、四个可见切面各自朝向不同，光照在切面之间形成阶梯状明暗过渡，集中体现法线与光照方向的点积关系。',
  geo: () => new THREE.OctahedronGeometry(0.52, 0)
});
addExhibit({
  x: 16.2, z: 1.8, color: 0x5aa06a, shape: 'prism', tag: '侧展区 · 几何展品',
  title: '六棱绿柱',
  desc: '六棱柱的竖直侧面营养着方向一致的法线，六个面呈现规律的明暗循环，与圆润的球体形成几何语言上的对照。',
  geo: () => new THREE.CylinderGeometry(0.42, 0.42, 0.84, 6)
});

// ============================================================
// 六、挂画
// ============================================================
const paintings = [];

function makePaintingCanvas(palette) {
  const c = makeCanvas(320, 224);
  const ctx = c.getContext('2d');
  const [c1, c2, c3] = palette;

  const grad = ctx.createLinearGradient(0, 0, 320, 224);
  grad.addColorStop(0, c1);
  grad.addColorStop(1, c3);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 320, 224);

  ctx.fillStyle = c2;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.arc(112, 140, 62, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.75;
  ctx.beginPath();
  ctx.moveTo(176, 224);
  ctx.lineTo(320, 52);
  ctx.lineTo(320, 224);
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.strokeStyle = 'rgba(255,255,255,.32)';
  ctx.lineWidth = 7;
  ctx.strokeRect(9, 9, 302, 206);
  return c;
}

const frameMat = new THREE.MeshStandardMaterial({ color: 0x5a4630, roughness: 0.65 });
const texLoader = new THREE.TextureLoader();

function addPainting(opt) {
  const { x, y, z, ry = 0, palette, title, desc, image } = opt;

  const group = new THREE.Group();
  group.add(new THREE.Mesh(new THREE.BoxGeometry(1.62, 1.18, 0.07), frameMat));

  const canvas = makePaintingCanvas(palette);
  const artMat = new THREE.MeshStandardMaterial({
    map: new THREE.CanvasTexture(canvas), roughness: 0.9
  });
  const art = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 0.96), artMat);
  art.position.z = 0.04;
  art.userData = { title, desc, tag: '墙面挂画', thumb: canvas };

  // 若 paintings/ 目录下有同名图片，则替换成真实作品图
  if (image) {
    texLoader.load(
      image,
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        artMat.map = tex;
        artMat.needsUpdate = true;
        art.userData.thumb = tex.image;
      },
      undefined,
      () => console.info('挂画图片未找到，使用默认纹理：', image)
    );
  }

  group.add(art);
  group.position.set(x, y, z);
  group.rotation.y = ry;
  scene.add(group);
  pickables.push(art);
  paintings.push(art);
}

addPainting({
  x: -7.2, y: 2.35, z: MAIN.z1 + 0.1, title: '远山印象',
  desc: '以青灰与暖黄叠出远山近水，笔触简练。这类程序化生成的画作由 Canvas 2D 绘制后作为纹理映射到平面几何体上，再被光照影响。',
  palette: ['#31505f', '#6f9790', '#e8d8aa']
});
addPainting({
  x: -2.4, y: 2.35, z: MAIN.z1 + 0.1, title: '几何构成',
  desc: '圆与方、暖色与冷色的交错构成，强调秩序与平衡。画面以 Canvas 程序化绘制，替换 paintings/ 目录里的图片即可换成真实作品。',
  palette: ['#8a4b3f', '#e0b35a', '#3f5a78']
});
addPainting({
  x: 2.4, y: 2.35, z: MAIN.z1 + 0.1, title: '花卉抽象',
  desc: '跳跃的暖色块模拟花瓣层次，偏现代装饰风格。挂画的贴图通过 UV 坐标采样，是纹理映射这一知识点的直接体现。',
  palette: ['#c96f8a', '#f0d9a0', '#5e7a5a']
});
addPainting({
  x: 7.2, y: 2.35, z: MAIN.z1 + 0.1, title: '暮色田野',
  desc: '低饱和蓝紫铺陈黄昏天空，暖色地平线收尾。画框与画面分属两个几何体，用层级关系（Group）组织在一起。',
  palette: ['#4a4a72', '#8a7aa0', '#e8a86a']
});
addPainting({
  x: SIDE.x2 - 0.1, y: 2.35, z: -1.8, ry: -Math.PI / 2, title: '海天一色',
  desc: '侧展区挂画，蓝绿渐变铺陈海平线，营造开阔宁静的氛围，与对面的金色八面体形成冷暖呼应。',
  palette: ['#2e5f7a', '#7fb8c4', '#e9f0e8']
});
addPainting({
  x: SIDE.x2 - 0.1, y: 2.35, z: 1.8, ry: -Math.PI / 2, title: '暖日剪影',
  desc: '侧展区挂画，暖橙圆形落于深紫底色，简洁有力的色块对比，是侧展区的主要视觉焦点之一。',
  palette: ['#5a3a5e', '#e08a4a', '#f2d9a0']
});

// ============================================================
// 七、GLTF 外部模型（含加载进度）
// ============================================================
const loaderEl = document.getElementById('loader');
const loaderBar = document.getElementById('loader-progress');
const loaderTip = document.getElementById('loader-tip');

let progress = 8;
function setProgress(v, tip) {
  progress = Math.max(progress, Math.min(v, 100));
  loaderBar.style.width = progress + '%';
  if (tip) loaderTip.textContent = tip;
}

const DUCK = { x: -5.8, z: 3.8 };
const duckPedestal = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.0, 1.6), pedestalMat);
duckPedestal.position.set(DUCK.x, 0.5, DUCK.z);
duckPedestal.castShadow = true;
duckPedestal.receiveShadow = true;
scene.add(duckPedestal);
colliders.push({ x: DUCK.x, z: DUCK.z, half: 0.85 });

let duck = null;
let duckBaseY = 0;
let duckBaseYaw = 0;

setProgress(35, '正在加载展厅结构…');

const gltfLoader = new GLTFLoader();
gltfLoader.load(
  './models/duck.glb',
  (gltf) => {
    setProgress(80, '正在导入三维展品…');
    const model = gltf.scene;
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    model.scale.setScalar(0.74 / size.y);

    const box2 = new THREE.Box3().setFromObject(model);
    const center2 = box2.getCenter(new THREE.Vector3());
    model.position.set(DUCK.x - center2.x, 1.0 - box2.min.y, DUCK.z - center2.z);

    model.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.userData = {
          title: '小黄鸭（外部 GLTF 模型）',
          tag: '主展厅 · 外部模型',
          desc: '通过 GLTFLoader 加载的外部 .glb 三维模型。加载后按包围盒自动归一化尺寸并对齐展台，纳入阴影与射线拾取，同时用正弦函数驱动上下浮动与轻微摇摆的待机动画。',
          thumb: (() => {
            const c = makeCanvas(220, 108);
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#141d27';
            ctx.fillRect(0, 0, 220, 108);
            ctx.fillStyle = '#f5c542';
            ctx.beginPath(); ctx.ellipse(105, 72, 42, 24, 0, 0, Math.PI * 2); ctx.fill();
            ctx.beginPath(); ctx.arc(140, 44, 19, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = '#e8862a';
            ctx.beginPath(); ctx.moveTo(157, 44); ctx.lineTo(178, 50); ctx.lineTo(157, 56); ctx.fill();
            ctx.fillStyle = '#222';
            ctx.beginPath(); ctx.arc(144, 40, 3, 0, Math.PI * 2); ctx.fill();
            return c;
          })()
        };
        pickables.push(o);
      }
    });

    scene.add(model);
    duck = model;
    duckBaseY = model.position.y;
    duckBaseYaw = model.rotation.y;
    setProgress(100, '展厅准备就绪');
    finishLoading();
  },
  undefined,
  (err) => {
    console.warn('GLTF 模型加载失败，跳过该展品：', err);
    setProgress(100, '展厅准备就绪');
    finishLoading();
  }
);

// ============================================================
// 八、光照
// ============================================================
const ambient = new THREE.AmbientLight(0xffffff, 0.62);
scene.add(ambient);

// 半球光：模拟天花板与地面之间的漫反射，让顶面不再发灰
const hemi = new THREE.HemisphereLight(0xfdf8ee, 0x8f8878, 0.55);
scene.add(hemi);

const pointLights = [];
function addPointLight(x, z, intensity, castShadow) {
  const l = new THREE.PointLight(0xfff3e2, intensity, 0, 0);
  l.position.set(x, ROOM_H - 0.5, z);
  l.castShadow = !!castShadow;
  if (castShadow) {
    l.shadow.mapSize.set(1024, 1024);
    l.shadow.bias = -0.0022;
  }
  l.userData.base = intensity;
  scene.add(l);
  pointLights.push(l);
  return l;
}
addPointLight(0, -1.5, 1.15, true);
addPointLight(-6, -3, 0.7, false);
addPointLight(6, 3, 0.7, false);
addPointLight(14.5, 0, 0.85, false);

// ============================================================
// 九、WebAudio：背景音乐与音效
// ============================================================
let audioCtx = null;
let bgmOn = false;
let bgmGain = null;
let bgmOscs = [];
let bgmTimer = null;

function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

/** 和弦铺底 + 琶音循环的合成背景音乐，不需要任何音频文件 */
function startBGM() {
  const ctx = ensureAudio();
  if (!ctx || bgmOn) return;

  bgmGain = ctx.createGain();
  bgmGain.gain.value = 0;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 1000;
  filter.connect(bgmGain).connect(ctx.destination);

  [130.81, 196.00, 261.63, 392.00].forEach((f, i) => {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = f;
    const g = ctx.createGain();
    g.gain.value = 0.18 - i * 0.02;
    o.connect(g).connect(filter);
    o.start();
    bgmOscs.push(o);
  });

  bgmGain.gain.linearRampToValueAtTime(0.085, ctx.currentTime + 2.5);

  const notes = [523.25, 659.25, 783.99, 659.25, 587.33, 783.99, 880.00, 659.25];
  let step = 0;
  bgmTimer = setInterval(() => {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    const o = audioCtx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = notes[step % notes.length];
    const g = audioCtx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.05, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.0008, t + 1.5);
    o.connect(g).connect(audioCtx.destination);
    o.start(t);
    o.stop(t + 1.6);
    step++;
  }, 1600);

  bgmOn = true;
  bgmBtn.textContent = '关闭背景音乐';
}

function stopBGM() {
  const oscs = bgmOscs;
  if (bgmGain && audioCtx) bgmGain.gain.linearRampToValueAtTime(0.0001, audioCtx.currentTime + 0.6);
  setTimeout(() => oscs.forEach((o) => { try { o.stop(); } catch (e) { /* 已停止 */ } }), 700);
  if (bgmTimer) clearInterval(bgmTimer);
  bgmOscs = [];
  bgmTimer = null;
  bgmGain = null;
  bgmOn = false;
  bgmBtn.textContent = '开启背景音乐';
}

function playStep() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(118, t);
  o.frequency.exponentialRampToValueAtTime(68, t + 0.12);
  g.gain.setValueAtTime(0.09, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
  o.connect(g).connect(audioCtx.destination);
  o.start(t);
  o.stop(t + 0.14);
}

function playClick() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  [680, 900].forEach((f, i) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(f, t + i * 0.075);
    g.gain.setValueAtTime(0.0001, t + i * 0.075);
    g.gain.exponentialRampToValueAtTime(0.1, t + i * 0.075 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0008, t + i * 0.075 + 0.16);
    o.connect(g).connect(audioCtx.destination);
    o.start(t + i * 0.075);
    o.stop(t + i * 0.075 + 0.17);
  });
}

// ============================================================
// 十、第一人称漫游与碰撞
// ============================================================
const keys = Object.create(null);
let yaw = 0;
let pitch = 0;
let locked = false;
let lastStep = 0;

const EYE = 1.62;
const SPEED = 3.4;
const RUN_MULT = 1.9;
const RADIUS = 0.36;

const clock = new THREE.Clock();
const lockHint = document.getElementById('lock-hint');
const crosshair = document.getElementById('crosshair');

document.addEventListener('keydown', (e) => {
  keys[e.code] = true;
  // 方向键与空格不触发页面滚动
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space'].includes(e.code)) e.preventDefault();
});
document.addEventListener('keyup', (e) => { keys[e.code] = false; });

container.addEventListener('click', () => {
  ensureAudio();
  if (audioCtx && !bgmOn) startBGM();   // 首次点击自动开启背景音乐
  if (!locked && renderer.domElement.requestPointerLock) {
    renderer.domElement.requestPointerLock();
  }
});

document.addEventListener('pointerlockchange', () => {
  locked = document.pointerLockElement === renderer.domElement;
  lockHint.classList.toggle('hidden', locked);
  if (!locked) crosshair.classList.remove('active');
});

document.addEventListener('mousemove', (e) => {
  if (!locked) return;
  yaw -= e.movementX * 0.0022;
  pitch -= e.movementY * 0.0022;
  pitch = Math.max(-Math.PI / 2.3, Math.min(Math.PI / 2.3, pitch));
});

function hitWall(x, z) {
  for (const w of wallColliders) {
    if (x > w.minX - RADIUS && x < w.maxX + RADIUS &&
        z > w.minZ - RADIUS && z < w.maxZ + RADIUS) return true;
  }
  return false;
}

function hitPedestal(x, z) {
  for (const c of colliders) {
    if (Math.abs(x - c.x) < c.half + RADIUS && Math.abs(z - c.z) < c.half + RADIUS) return true;
  }
  return false;
}

function blocked(x, z) {
  // 兜底：不允许走出两个展区的外轮廓
  const inMain = x > MAIN.x1 + RADIUS && x < MAIN.x2 && z > MAIN.z1 + RADIUS && z < MAIN.z2 - RADIUS;
  const inSide = x >= MAIN.x2 && x < SIDE.x2 - RADIUS && z > SIDE.z1 + RADIUS && z < SIDE.z2 - RADIUS;
  if (!inMain && !inSide) return true;
  return hitWall(x, z) || hitPedestal(x, z);
}

function updateMovement(dt, elapsed) {
  const forward = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
  const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const dir = new THREE.Vector3();

  if (keys['KeyW'] || keys['ArrowUp']) dir.add(forward);
  if (keys['KeyS'] || keys['ArrowDown']) dir.sub(forward);
  if (keys['KeyD'] || keys['ArrowRight']) dir.add(right);
  if (keys['KeyA'] || keys['ArrowLeft']) dir.sub(right);

  if (dir.lengthSq() > 0) {
    const running = keys['ShiftLeft'] || keys['ShiftRight'];
    const step = SPEED * (running ? RUN_MULT : 1) * dt;
    dir.normalize().multiplyScalar(step);

    const nx = camera.position.x + dir.x;
    if (!blocked(nx, camera.position.z)) camera.position.x = nx;
    const nz = camera.position.z + dir.z;
    if (!blocked(camera.position.x, nz)) camera.position.z = nz;

    const gap = running ? 0.26 : 0.37;
    if (elapsed - lastStep > gap) {
      lastStep = elapsed;
      playStep();
    }
  }

  camera.position.y = EYE;
  camera.rotation.order = 'YXZ';
  camera.rotation.y = yaw;
  camera.rotation.x = pitch;
}

// ============================================================
// 十一、射线拾取与展品详情
// ============================================================
const raycaster = new THREE.Raycaster();
const screenCenter = new THREE.Vector2(0, 0);
let hovered = null;

function pick() {
  raycaster.setFromCamera(screenCenter, camera);
  const hits = raycaster.intersectObjects(pickables, false);
  return hits.length ? hits[0].object : null;
}

function applyHover(obj, value) {
  if (!obj) return;
  const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
  mats.forEach((m) => {
    if (!m) return;
    if (m.isShaderMaterial && m.uniforms.uHover) m.uniforms.uHover.value = value;
    else if ('emissive' in m) m.emissive.setHex(value > 0.5 ? 0x554400 : 0x000000);
  });
}

function updateHover() {
  const target = pick();
  if (target !== hovered) {
    applyHover(hovered, 0);
    hovered = target;
    crosshair.classList.toggle('active', !!hovered);
    container.style.cursor = hovered ? 'pointer' : '';
  }
  if (hovered) {
    const mats = Array.isArray(hovered.material) ? hovered.material : [hovered.material];
    mats.forEach((m) => {
      if (m.isShaderMaterial && m.uniforms.uHover) {
        // 平滑过渡到完全高亮
        m.uniforms.uHover.value += (1 - m.uniforms.uHover.value) * 0.16;
      }
    });
  }
}

const infoPanel = document.getElementById('info-panel');
const infoTitle = document.getElementById('info-title');
const infoDesc = document.getElementById('info-desc');
const infoTag = document.getElementById('info-tag');
const infoVisual = document.getElementById('info-visual');

function openInfo(data) {
  infoTitle.textContent = data.title || '未命名展品';
  infoDesc.textContent = data.desc || '';
  infoTag.textContent = data.tag || '展品';

  infoVisual.innerHTML = '';
  if (data.thumb) {
    if (data.thumb instanceof HTMLCanvasElement) {
      // canvas 不能直接 clone 内容，需要重绘一份
      const copy = document.createElement('canvas');
      copy.width = data.thumb.width;
      copy.height = data.thumb.height;
      copy.getContext('2d').drawImage(data.thumb, 0, 0);
      infoVisual.appendChild(copy);
    } else if (data.thumb instanceof HTMLImageElement) {
      const img = new Image();
      img.src = data.thumb.src;
      infoVisual.appendChild(img);
    }
  }
  infoPanel.classList.remove('hidden');
  playClick();
}

document.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (!locked) return;
  const obj = pick();
  if (obj) {
    openInfo(obj.userData || {});
    // 释放鼠标，方便阅读详情并点击关闭按钮
    if (document.exitPointerLock) document.exitPointerLock();
  }
});

document.getElementById('close-info').addEventListener('click', () => {
  infoPanel.classList.add('hidden');
});

// ============================================================
// 十二、控制面板
// ============================================================
let night = false;
let brightness = 1;

const lightSlider = document.getElementById('light-slider');
const dayNightBtn = document.getElementById('day-night-btn');
const bgmBtn = document.getElementById('bgm-btn');
const resetBtn = document.getElementById('reset-btn');

lightSlider.addEventListener('input', () => {
  brightness = parseFloat(lightSlider.value);
  applyLighting();
});

dayNightBtn.addEventListener('click', () => {
  night = !night;
  dayNightBtn.textContent = night ? '切换白天模式' : '切换夜晚模式';
  applyLighting();
});

bgmBtn.addEventListener('click', () => {
  ensureAudio();
  if (bgmOn) stopBGM();
  else startBGM();
});

resetBtn.addEventListener('click', () => {
  camera.position.copy(START_POS);
  yaw = 0;
  pitch = 0;
  camera.rotation.set(0, 0, 0);
});

function applyLighting() {
  if (night) {
    scene.background.setHex(NIGHT_BG);
    scene.fog.color.setHex(NIGHT_BG);
    ambient.intensity = 0.09 * brightness;
    hemi.intensity = 0.1 * brightness;
    ceilMat.color.copy(CEIL_NIGHT);
    floorMat.uniforms.uBrightness.value = 0.22 * brightness;
    pointLights.forEach((l) => { l.intensity = l.userData.base * 0.34 * brightness; });
    shaderMats.forEach((m) => {
      m.uniforms.uAmbient.value.setRGB(0.15, 0.17, 0.23);
      m.uniforms.uLightColor.value.setHex(0xa8bcdc);
    });
  } else {
    scene.background.setHex(DAY_BG);
    scene.fog.color.setHex(DAY_BG);
    ambient.intensity = 0.62 * brightness;
    hemi.intensity = 0.55 * brightness;
    ceilMat.color.copy(CEIL_DAY).multiplyScalar(Math.min(1.15, 0.75 + brightness * 0.35));
    floorMat.uniforms.uBrightness.value = 1.0 * brightness;
    pointLights.forEach((l) => { l.intensity = l.userData.base * brightness; });
    shaderMats.forEach((m) => {
      m.uniforms.uAmbient.value.setRGB(0.50, 0.52, 0.56);
      m.uniforms.uLightColor.value.setHex(0xffffff);
    });
  }
}
applyLighting();

// ============================================================
// 十三、窗口自适应
// ============================================================
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// 防止右键菜单打断漫游
container.addEventListener('contextmenu', (e) => e.preventDefault());

// ============================================================
// 十四、渲染主循环
// ============================================================
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const elapsed = clock.getElapsedTime();

  updateMovement(dt, elapsed);
  updateHover();

  // 推进着色器时间（呼吸 / 边缘光动画）
  for (let i = 0; i < shaderMats.length; i++) {
    shaderMats[i].uniforms.uTime.value = elapsed;
  }

  // 鸭子待机动画
  if (duck) {
    duck.position.y = duckBaseY + Math.sin(elapsed * 2.0) * 0.06;
    duck.rotation.y = duckBaseYaw + Math.sin(elapsed * 0.8) * 0.22;
  }

  renderer.render(scene, camera);
}
animate();

// ============================================================
// 十五、加载完成
// ============================================================
let finished = false;
function finishLoading() {
  if (finished) return;
  finished = true;
  setProgress(100, '展厅准备就绪');
  setTimeout(() => {
    loaderEl.classList.add('done');
    setTimeout(() => { loaderEl.style.display = 'none'; }, 700);
  }, 450);
}

// 兜底：若模型请求迟迟无响应，6 秒后也放行
setTimeout(finishLoading, 6000);
