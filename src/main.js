// 진입점: 렌더러와 장면 구성, 조명 보정, 후처리, 사용자 화면, 주 반복
import * as THREE from 'three';
import { World, BASE_ELEV } from './world.js';
import { Effects } from './effects.js';
import { Weapons } from './weapons.js';
import { AudioSys } from './audio.js';
import { HUD } from './hud.js';
import { Input } from './input.js';
import { Game, MISSILE_DIFFS } from './game.js';
import { setupKeybind, renderCustomKeys } from './keybind.js';
import { buildF15, preloadF15 } from './aircraftModel.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import {
  SUN_E, SUN_ANG_RADIUS, SUN_DISK_L, SKY_IRR_RATIO, BLOOM_T_MULT,
  SPEC_CAP, GLINT_MAX, EMISSIVE, LIGHT,
  installShaderGuards, syncEnvMaterials
} from './lighting.js';

// 화면 품질 프리셋 (바깥에서 쓰는 이름과 단계를 그대로 둔다)
// 높음(기본값)은 노트북·일반 GPU 에서 60fps 이상을 지키도록 그림자 2048, MSAA 2 로 둔다.
// 4096 그림자는 매 프레임 GPU 비용이 4배이고 MSAA 4 는 대역폭을 크게 먹으므로 울트라 전용으로 남긴다.
const DPR = window.devicePixelRatio || 1;
const QUALITY = {
  low: { label: '낮음', pr: 1, bloom: 0, shadow: 1024, msaa: 0, grain: 0 },
  medium: { label: '중간', pr: 1, bloom: 0.25, shadow: 2048, msaa: 2, grain: 0 },
  high: { label: '높음', pr: Math.min(DPR, 1.5), bloom: 0.32, shadow: 2048, msaa: 2, grain: 1 },
  ultra: { label: '울트라', pr: Math.min(DPR, 2), bloom: 0.36, shadow: 4096, msaa: 4, grain: 1 },
};
const SETTINGS_KEY = 'f15sim.settings.v1';
const loadSettings = () => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch { return {}; } };
const saveSettings = (o) => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(o)); } catch { /* 저장 불가 환경 */ } };

// 렌더 파이프라인 상수 (화면 밝기 기준은 여기서만 바꾼다)
const ENV_SIGMA = 0.045;
const ENV_INTENSITY = 1.0;
const EXPOSURE_MIN = 0.5, EXPOSURE_MAX = 4.0;
const GRAIN_AMP = 0.02;
const SHADOW_DIST = 900;
const SHADOW_RANGE = 250;
const SHADOW_BIAS = -0.00012;
const NORMAL_BIAS_TEXELS = 1.25;
const UP_Y = new THREE.Vector3(0, 1, 0);

// 색보정 패스 (톤매핑 앞에서 선형으로만 다룬다, 이중 변환 금지)
// 선형 HDR 에서 아주 완만한 필름 톤 커브와 분할 색조를 걸고, 태양을 바라볼 때만
// 은은한 아나모픽 광륜을 더한다. 가산 광륜은 0.22 를 넘지 않게 엄격히 묶는다.
const GradeShader = {
  name: 'GradeShader',
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uVignette: { value: 0.15 },
    uGrain: { value: 0 },
    uSat: { value: 1.06 },
    // xy: 화면 공간 태양 위치(uv), z: 가시성·정면도(0..1)
    uSunScreen: { value: new THREE.Vector3(0.5, 0.5, 0) },
    // 0..1: 천음속/고G 기동 속도 효과 세기
    uSpeedFX: { value: 0 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }`,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uSat;
    uniform vec3 uSunScreen;
    uniform float uSpeedFX;
    varying vec2 vUv;
    const vec3 LUMA = vec3( 0.2126, 0.7152, 0.0722 );
    float hash21( vec2 p ) {
      p = fract( p * vec2( 123.34, 456.21 ) );
      p += dot( p, p + 45.32 );
      return fract( p.x * p.y );
    }
    void main() {
      vec2 q = vUv - 0.5;
      float speed = clamp( uSpeedFX, 0.0, 1.0 );
      // 화면 가장자리 15퍼센트 고리만 속도 효과를 받는다 (중앙 85퍼센트는 완전히 선명)
      // 가장자리 중앙(위/아래/좌/우)이 1.0, 모서리가 1.41 이 되도록 반지름을 정규화한다
      float edgeR = length( q ) / 0.5;
      float edgeMask = smoothstep( 0.85, 1.0, edgeR );
      vec3 col;
      // 색수차: 가장자리에서 최대 1.5 픽셀까지만 어긋나게 한다
      float chromaPx = 1.5 * speed * edgeMask;
      if ( chromaPx > 0.002 ) {
        vec2 dir = q / max( length( q ), 1e-5 );
        vec2 off = dir * chromaPx / max( uResolution, vec2( 1.0 ) );
        vec2 uvR = clamp( vUv + off, vec2( 0.0 ), vec2( 1.0 ) );
        vec2 uvB = clamp( vUv - off, vec2( 0.0 ), vec2( 1.0 ) );
        col = vec3( texture2D( tDiffuse, uvR ).r, texture2D( tDiffuse, vUv ).g, texture2D( tDiffuse, uvB ).b );
      } else {
        col = texture2D( tDiffuse, vUv ).rgb;
      }
      if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
      col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(65000.0));
      float l = dot( col, LUMA );
      // 필름 톤 좌표(0..1): 하이라이트를 1로 무르게 압축한 좌표에서 아주 완만한 S 커브를 건다
      float lt = l / ( l + 1.0 );
      float lc = lt + 0.06 * lt * ( 1.0 - lt ) * ( 2.0 * lt - 1.0 );
      col *= lc / max( lt, 1e-4 );
      // 분할 색조: 그림자는 맑은 청색, 하이라이트는 따뜻한 골드-화이트 (대비는 완만하게)
      float wShadow = 1.0 - smoothstep( 0.04, 0.46, lt );
      float wHigh = smoothstep( 0.54, 0.96, lt );
      col *= mix( vec3( 1.0 ), vec3( 0.965, 0.995, 1.055 ), wShadow * 0.9 );
      col *= mix( vec3( 1.0 ), vec3( 1.045, 1.012, 0.955 ), wHigh * 0.9 );
      // 하늘의 깊은 코발트-청록: 청색 우세 픽셀만 아주 살짝 청록으로 기울인다
      float blueDom = clamp( ( col.b - max( col.r, col.g ) ) / max( col.b, 1e-4 ), 0.0, 1.0 );
      col.r *= 1.0 - 0.03 * blueDom;
      col.g *= 1.0 + 0.035 * blueDom;
      col.b *= 1.0 + 0.01 * blueDom;
      // 채도 (기존 계약 유지)
      float lq = dot( col, LUMA );
      col = mix( vec3( lq ), col, uSat );
      float base = clamp( dot( q, q ) * 1.15, 0.0, 1.0 );
      float vig = clamp( 1.0 - pow( base, 1.25 ), 0.0, 1.0 );
      col *= mix( 1.0, vig, uVignette );
      // 미세 방사형 스피드 비네트와 줄무늬 (가장자리 15퍼센트에만)
      if ( speed > 0.002 && edgeMask > 0.001 ) {
        col *= 1.0 - 0.07 * speed * edgeMask;
        float ang = atan( q.y, q.x );
        float bin = floor( ang * 28.0 + 0.5 );
        float st = hash21( vec2( bin, 4.7 ) );
        col += vec3( 1.0, 0.97, 0.92 ) * ( speed * edgeMask * ( 0.010 + 0.020 * st ) );
      }
      // 아나모픽 태양 광륜: 태양을 정면으로 바라볼 때만 은은하게 피어난다
      float sunVis = clamp( uSunScreen.z, 0.0, 1.0 );
      if ( sunVis > 0.002 ) {
        float aspect = uResolution.x / max( uResolution.y, 1.0 );
        vec2 sd = vec2( ( vUv.x - uSunScreen.x ) * aspect, vUv.y - uSunScreen.y );
        float halo = exp( -length( sd ) * 6.5 ) * 0.085;
        float streak = exp( -abs( sd.y ) * 110.0 ) * exp( -abs( sd.x ) * 1.4 ) * 0.10;
        float flareLine = exp( -abs( sd.y ) * 190.0 ) * exp( -abs( sd.x ) * 2.1 ) * 0.030;
        vec3 warm = vec3( 1.0, 0.72, 0.44 );
        vec3 cool = vec3( 0.46, 0.74, 1.0 );
        vec3 glow = ( warm * ( halo + streak ) + cool * flareLine ) * sunVis;
        // 최대 가산값 0.22 엄격 상한 (눈부심·하얀 날아감 방지)
        glow = min( glow, vec3( 0.22 ) );
        float peak = max( glow.r, max( glow.g, glow.b ) );
        if ( peak > 0.22 ) glow *= 0.22 / max( peak, 1e-4 );
        col += glow;
      }
      if ( uGrain > 0.0 ) {
        float n = hash21( vUv * uResolution + vec2( uTime * 37.0, uTime * 11.0 ) ) - 0.5;
        col *= 1.0 + n * uGrain;
      }
      if (any(isnan(col)) || any(isinf(col))) col = vec3(0.0);
      col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(65000.0));
      gl_FragColor = vec4( col, 1.0 );
    }`,
};

// 월드의 태양 방향을 읽는다 (없으면 광원 위치에서 역산한다)
function readSunDir(world, out) {
  const sd = world && world.sunDir;
  if (sd && sd.isVector3 && sd.lengthSq() > 1e-8) { out.copy(sd).normalize(); return out; }
  const sun = world && world.sun;
  if (sun && sun.isDirectionalLight) {
    out.copy(sun.position).sub(sun.target.position);
    if (out.lengthSq() > 1e-8) return out.normalize();
  }
  out.set(0.35, 0.64, 0.68).normalize();
  return out;
}

// 하늘 메시를 찾는다 (공개 경로 우선, 없으면 유니폼으로 뒤진다)
function findSkyObject(world, scene) {
  const cand = (world && (world.skyMesh || world.sky || world.skyDome)) || null;
  if (cand && cand.isObject3D) return cand;
  let found = null;
  scene.traverse((o) => {
    if (found || !o.isMesh || !o.material) return;
    const un = o.material.uniforms;
    if (un && un.sunPosition) found = o;
  });
  return found;
}

// 하늘이 없을 때 쓰는 간단 그라데이션 하늘 (측정과 굽기용 받침)
function makeGradientSky(sunDir) {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false,
    uniforms: {
      uSun: { value: sunDir.clone() },
      uZenith: { value: new THREE.Vector3(0.10, 0.28, 0.70) },
      uHorizon: { value: new THREE.Vector3(0.55, 0.66, 0.80) },
      uGround: { value: new THREE.Vector3(0.055, 0.065, 0.045) },
      uSunColor: { value: new THREE.Vector3(1.0, 0.93, 0.80) },
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uSun; uniform vec3 uZenith; uniform vec3 uHorizon; uniform vec3 uGround; uniform vec3 uSunColor;
      varying vec3 vDir;
      void main() {
        vec3 d0 = vDir / max( length( vDir ), 1e-4 );
        float up = clamp( d0.y, -1.0, 1.0 );
        vec3 col = mix( uHorizon, uZenith, pow( clamp( up, 0.0, 1.0 ), 0.55 ) );
        col = mix( col, uGround, 1.0 - smoothstep( -0.12, 0.0, up ) );
        float s = max( dot( d0, uSun ), 0.0 );
        col += uSunColor * ( pow( s, 400.0 ) * 60.0 + pow( s, 8.0 ) * 0.35 );
        gl_FragColor = vec4( col, 1.0 );
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
  mesh.scale.setScalar(1e5);
  mesh.frustumCulled = false;
  return mesh;
}

// 하늘을 물리 선형과 실제 크기 태양 원반으로 바꾼다 (기존 해킹은 모두 버린다)
function installSkyPhysical(world) {
  const mesh = world && (world.skyMesh || world.sky);
  const mat = mesh && mesh.material;
  if (!mat || !mat.isShaderMaterial || !mat.uniforms || typeof mat.fragmentShader !== 'string') return null;
  if (mat.uniforms.turbidity) mat.uniforms.turbidity.value = 2.6;
  if (mat.uniforms.rayleigh) mat.uniforms.rayleigh.value = 1.8;
  if (mat.uniforms.mieCoefficient) mat.uniforms.mieCoefficient.value = 0.004;
  if (mat.uniforms.mieDirectionalG) mat.uniforms.mieDirectionalG.value = 0.80;
  const uSkyGain = { value: 1 };
  const uSunAngR = { value: SUN_ANG_RADIUS };
  const uSunDiskOn = { value: 1 };
  const uSunDiskL = { value: SUN_DISK_L };
  mat.uniforms.uSkyGain = uSkyGain;
  mat.uniforms.uSunAngR = uSunAngR;
  mat.uniforms.uSunDiskOn = uSunDiskOn;
  mat.uniforms.uSunDiskL = uSunDiskL;
  if (!mat.userData) mat.userData = {};
  mat.userData.skyPhysical = false;
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = function (sh, r) {
    if (prev) prev.call(this, sh, r);
    let src = sh.fragmentShader;
    if (src.indexOf('uSkyGain') === -1) {
      src = src.replace(
        'uniform float mieDirectionalG;',
        'uniform float mieDirectionalG;\nuniform float uSkyGain;\nuniform float uSunAngR;\nuniform float uSunDiskOn;\nuniform float uSunDiskL;'
      );
    }
    if (src.indexOf('vSunE * 19000.0') !== -1) {
      src = src.split('L0 += ( vSunE * 19000.0 * Fex ) * sundisk;').join('');
      src = src.replace(/L0\s*\+=\s*\(\s*vSunE\s*[^;]*sundisk\s*;/g, '');
    }
    const target = 'gl_FragColor = vec4( retColor, 1.0 );';
    const repl = [
      'vec3 skyLin = texColor * uSkyGain;',
      'vec3 sN = normalize(vSunDirection);',
      'float ang = (dot(direction, sN) > 0.0) ? length(cross(direction, sN)) : 1.0;',
      'float rS = ang / uSunAngR;',
      'float aa = fwidth(rS) + 1e-4;',
      'float disk = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, rS);',
      'float limb = 1.0 - 0.6 * (1.0 - sqrt(max(1.0 - rS * rS, 0.0)));',
      'vec3 tint = Fex / max(max(Fex.r, max(Fex.g, Fex.b)), 1e-4);',
      'skyLin += uSunDiskOn * uSunDiskL * tint * limb * disk;',
      'gl_FragColor = vec4(min(skyLin, vec3(256.0)), 1.0);'
    ].join('\n');
    const uniformOk = src.indexOf('uniform float uSunAngR;') !== -1;
    let patched = false;
    if (src.indexOf(target) !== -1) {
      src = src.split(target).join(repl);
      patched = true;
    }
    sh.fragmentShader = src;
    mat.userData.skyPhysical = sh.fragmentShader.indexOf('uSkyGain') !== -1
      && sh.fragmentShader.indexOf('uSunDiskOn') !== -1;
    if (!patched || !uniformOk) console.warn('[gfx] Sky 셰이더 패치 실패, 기본 폴백 사용');
    if (sh.uniforms) {
      sh.uniforms.uSkyGain = uSkyGain;
      sh.uniforms.uSunAngR = uSunAngR;
      sh.uniforms.uSunDiskOn = uSunDiskOn;
      sh.uniforms.uSunDiskL = uSunDiskL;
    }
  };
  mat.needsUpdate = true;
  return {
    uSkyGain, uSunAngR, uSunDiskOn, uSunDiskL,
    ok: () => mat.userData.skyPhysical === true,
  };
}

// 블룸을 차감형 부드러운 무릎 필터로 바꾼다
function installBloomSoftKnee(bloom) {
  const m = bloom && bloom.materialHighPassFilter;
  if (!m || !m.fragmentShader || m.userData.softKnee) return;
  m.fragmentShader = [
    'uniform sampler2D tDiffuse;',
    'uniform float luminosityThreshold;',
    'uniform float smoothWidth;',
    'varying vec2 vUv;',
    'void main() {',
    '  vec4 texel = texture2D( tDiffuse, vUv );',
    '  vec3 c = min( texel.rgb, vec3( 64.0 ) );',
    '  float l = max( c.r, max( c.g, c.b ) );',
    '  float knee = max( smoothWidth, 1e-4 );',
    '  float s = clamp( l - luminosityThreshold + knee, 0.0, 2.0 * knee );',
    '  s = s * s / ( 4.0 * knee + 1e-5 );',
    '  float w = max( s, l - luminosityThreshold ) / max( l, 1e-5 );',
    '  gl_FragColor = vec4( c * w, texel.a );',
    '}',
  ].join('\n');
  m.needsUpdate = true;
  m.userData.softKnee = true;
}

// 블룸 임계값과 무릎 너비를 함께 넣는다
function setBloomThreshold(bloom, t) {
  const m = bloom.materialHighPassFilter;
  bloom.threshold = t;
  const us = (m && m.uniforms) || (bloom.highPassUniforms) || null;
  if (us) {
    if (us.luminosityThreshold) us.luminosityThreshold.value = t;
    if (us.smoothWidth) us.smoothWidth.value = 0.5 * t;
  }
}

const $ = (id) => document.getElementById(id);
const _elCache = new Map();
const $c = (id) => {
  let el = _elCache.get(id);
  if (!el) { el = document.getElementById(id); if (el) _elCache.set(id, el); }
  return el;
};
const setLoad = (t, p) => { $c('load-text').textContent = t; $c('load-bar').style.width = p + '%'; };
// 프레임 양보로 로딩 중 화면 멈춤을 막는 작은 유틸 모음
const yieldFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
async function runBudget(gen, onProg, budgetMs = 8) {
  let start = performance.now();
  let cur = gen.next();
  while (!cur.done) {
    if (typeof cur.value === 'number' && onProg) {
      try { onProg(cur.value); } catch (err) { /* 진행 콜백 오류 무시 */ }
    }
    if (performance.now() - start >= budgetMs) {
      await yieldFrame();
      start = performance.now();
    }
    cur = gen.next();
  }
  return cur.value;
}
function runSync(gen) {
  let cur = gen.next();
  while (!cur.done) cur = gen.next();
  return cur.value;
}

async function boot() {
  installShaderGuards();
  const tmParam = (new URLSearchParams(location.search).get('tm') || 'agx').toLowerCase();
  const useAces = tmParam === 'aces';
  const useNeutral = tmParam === 'neutral';

  const renderer = new THREE.WebGLRenderer({ antialias: false, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  if (useAces) renderer.toneMapping = THREE.ACESFilmicToneMapping;
  else if (useNeutral && THREE.NeutralToneMapping !== undefined) renderer.toneMapping = THREE.NeutralToneMapping;
  else renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  $('view').appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.1, 600000);

  const rt = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
    type: THREE.HalfFloatType, samples: 4, depthBuffer: true, stencilBuffer: false,
  });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));

  const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.32, 0.4, LIGHT.bloomT);
  installBloomSoftKnee(bloom);
  composer.addPass(bloom);

  const grade = new ShaderPass(GradeShader);
  grade.uniforms.uSat.value = useAces ? 1.0 : 1.06;
  composer.addPass(grade);

  const output = new OutputPass();
  composer.addPass(output);

  const fxaa = new ShaderPass(FXAAShader);
  fxaa.enabled = false;
  composer.addPass(fxaa);

  // 환경맵과 하늘 측정 상태
  let envRT = null, envReady = false, skyLumTarget = 0.16;
  const envSun = new THREE.Vector3(0, 1, 0);
  const sunDirCur = new THREE.Vector3(0, 1, 0);
  let shadowTexel = (2 * 40) / 2048;
  let shadowHalfCur = 40;
  let skyCtl = null;
  let qualityKey = null;

  // 하늘 측정용 단일 아틀라스 (여러 방향을 한 번에 그려 한 번만 읽는다)
  const ATLAS_TILE = 64, ATLAS_COLS = 8, ATLAS_ROWS = 8;
  const ATLAS_SIZE = ATLAS_TILE * ATLAS_COLS;
  const atlasRT = new THREE.WebGLRenderTarget(ATLAS_SIZE, ATLAS_SIZE, { type: THREE.FloatType, depthBuffer: false, stencilBuffer: false });
  const atlasBuf = new Float32Array(ATLAS_SIZE * ATLAS_SIZE * 4);
  const measCam = new THREE.PerspectiveCamera(60, 1, 1, 2.0e6);
  const measScene = new THREE.Scene();
  let envBuilding = false;
  let lastEnvBake = 0;
  // 아틀라스 한 타일 평균색 (가장자리 번짐을 피해 안쪽만 읽는다)
  function tileMean(tile) {
    const col = tile % ATLAS_COLS, row = Math.floor(tile / ATLAS_COLS) % ATLAS_ROWS;
    const x0 = col * ATLAS_TILE + 4, y0 = row * ATLAS_TILE + 4;
    const x1 = (col + 1) * ATLAS_TILE - 4, y1 = (row + 1) * ATLAS_TILE - 4;
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const k = (y * ATLAS_SIZE + x) * 4;
        const cr = atlasBuf[k], cg = atlasBuf[k + 1], cb = atlasBuf[k + 2];
        if (!Number.isFinite(cr + cg + cb)) continue;
        r += Math.max(cr, 0); g += Math.max(cg, 0); b += Math.max(cb, 0); n++;
      }
    }
    if (!n) return new THREE.Color(0, 0, 0);
    return new THREE.Color(r / n, g / n, b / n);
  }
  // 방향 목록을 아틀라스 타일에 나눠 그리고 한 번만 읽는다
  async function renderAtlasTiles(dirs) {
    const prev = renderer.getRenderTarget();
    for (let k = 0; k < dirs.length; k++) {
      const d = dirs[k];
      const col = k % ATLAS_COLS, row = Math.floor(k / ATLAS_COLS) % ATLAS_ROWS;
      measCam.position.set(0, 0, 0);
      measCam.lookAt(d.x, d.y, d.z);
      measCam.updateMatrixWorld();
      // 렌더러 뷰포트는 화면 배율을 곱하므로 대상 자체의 영역을 쓴다
      atlasRT.viewport.set(col * ATLAS_TILE, row * ATLAS_TILE, ATLAS_TILE, ATLAS_TILE);
      atlasRT.scissor.set(col * ATLAS_TILE, row * ATLAS_TILE, ATLAS_TILE, ATLAS_TILE);
      atlasRT.scissorTest = true;
      renderer.setRenderTarget(atlasRT);
      renderer.render(measScene, measCam);
    }
    atlasRT.scissorTest = false;
    if (renderer.readRenderTargetPixelsAsync) {
      await renderer.readRenderTargetPixelsAsync(atlasRT, 0, 0, ATLAS_SIZE, ATLAS_SIZE, atlasBuf);
    } else {
      renderer.readRenderTargetPixels(atlasRT, 0, 0, ATLAS_SIZE, ATLAS_SIZE, atlasBuf);
    }
    renderer.setRenderTarget(prev);
  }

  // 윗반구 방향들을 골고루 뽑아 코사인 가중 평균을 잰다 (아틀라스 일괄 측정)
  async function measureHemisphereMean() {
    const dirs = [];
    const count = 48;
    for (let i = 0; i < count; i++) {
      const t = (i + 0.5) / count;
      const y = 1 - t * 0.98;
      const rr = Math.sqrt(Math.max(1 - y * y, 0));
      const ph = i * 2.399963;
      dirs.push(new THREE.Vector3(Math.cos(ph) * rr, y, Math.sin(ph) * rr));
    }
    await renderAtlasTiles(dirs);
    let sr = 0, sg = 0, sb = 0, wsum = 0;
    for (let i = 0; i < dirs.length; i++) {
      const c = tileMean(i);
      const w = Math.max(dirs[i].y, 0);
      sr += c.r * w; sg += c.g * w; sb += c.b * w; wsum += w;
    }
    if (!(wsum > 1e-6)) return new THREE.Color(0, 0, 0);
    return new THREE.Color(sr / wsum, sg / wsum, sb / wsum);
  }

  function lumOf(c) { return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; }

  // 환경맵을 굽는 별도 장면을 만든다
  function buildEnvScene(world, sunDir) {
    const envScene = new THREE.Scene();
    const src = findSkyObject(world, scene);
    let skyClone = null;
    if (src) {
      skyClone = src.clone(true);
      skyClone.visible = true;
      skyClone.frustumCulled = false;
      skyClone.position.set(0, 0, 0);
      envScene.add(skyClone);
    } else {
      envScene.add(makeGradientSky(sunDir));
    }
    // 첫 인자는 반드시 지오메트리여야 한다. Material 을 첫 인자로 넘기면 Mesh 생성자의
    // updateMorphTargets() 가 Object.keys(material.morphAttributes) 를 호출해
    // "Cannot convert undefined or null to object" 로 부팅이 죽는다(생성 후 .geometry 대입은 늦다).
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(20000, 24),
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -60;
    envScene.add(ground);
    return { envScene, hasSky: !!src, ground };
  }

  // 하늘과 노출과 블룸을 물리 기준으로 다시 맞춘다 (아틀라스 일괄 측정)
  const rebuildEnvironment = async (force = false) => {
    if (envBuilding) return null;
    readSunDir(world, sunDirCur);
    if (envReady && !force && sunDirCur.dot(envSun) > 0.99995) return null;
    const now = performance.now();
    if (lastEnvBake > 0 && now - lastEnvBake < 2000) return null;
    envBuilding = true;
    try {
      const { envScene, hasSky, ground } = buildEnvScene(world, sunDirCur);
      // 측정 장면에는 하늘만 담는다 (땅은 가린다)
      measScene.clear();
      const srcSky = findSkyObject(world, scene);
      if (srcSky) {
      const m = srcSky.clone(true);
      m.position.set(0, 0, 0);
      m.frustumCulled = false;
      measScene.add(m);
    } else {
      measScene.add(makeGradientSky(sunDirCur));
    }
    // 태양 원반을 끄고 이득을 1로 둔 채 윗반구 평균을 잰다
    if (skyCtl) { skyCtl.uSunDiskOn.value = 0; skyCtl.uSkyGain.value = 1; }
    const measured = await measureHemisphereMean();
    const measuredLum = Math.max(lumOf(measured), 1e-5);
    const se = Math.max(sunDirCur.y, 0.02);
    const target = (SKY_IRR_RATIO * SUN_E * se) / Math.PI;
    skyLumTarget = target;
    const gain = target / measuredLum;
    if (skyCtl) skyCtl.uSkyGain.value = Number.isFinite(gain) && gain > 0 ? gain : 1;
    // 지평선 높낮이의 태양 쪽과 반대쪽 밝기를 잰다 (같은 아틀라스에 이어 그려 한 번만 읽는다)
    const elH = (2.5 * Math.PI) / 180;
    const az = new THREE.Vector3(sunDirCur.x, 0, sunDirCur.z);
    if (az.lengthSq() < 1e-8) az.set(0, 0, 1);
    az.normalize();
    const dirSun = new THREE.Vector3(az.x * Math.cos(elH), Math.sin(elH), az.z * Math.cos(elH)).normalize();
    const dirAnti = new THREE.Vector3(-az.x * Math.cos(elH), Math.sin(elH), -az.z * Math.cos(elH)).normalize();
    await renderAtlasTiles([dirSun, dirAnti]);
    const cSun = tileMean(0);
    const cAnti = tileMean(1);
    LIGHT.skyHorizonSun.copy(cSun);
    LIGHT.skyHorizonAnti.copy(cAnti);
    LIGHT.skyMean = target;
    LIGHT.skyIrrH = SKY_IRR_RATIO * SUN_E * se;
    if (world.setAtmosphere) world.setAtmosphere(LIGHT);
    // 하반구 땅 색 (햇빛 받은 땅의 되반사, 올리브 빛)
    const gl = ((SUN_E * se + LIGHT.skyIrrH) * 0.13) / Math.PI;
    LIGHT.groundL.setRGB(gl, gl * 1.08, gl * 0.78);
    ground.material.color.copy(LIGHT.groundL);
    // 태양을 뺀 채로 환경맵을 굽고 바로 되돌린다 (이중 태양 방지)
    if (skyCtl) skyCtl.uSunDiskOn.value = 0;
    const pmrem = new THREE.PMREMGenerator(renderer);
    if (pmrem.compileCubemapShader) pmrem.compileCubemapShader();
    const baked = pmrem.fromScene(envScene, ENV_SIGMA, 1, 2.0e6);
    pmrem.dispose();
    if (skyCtl) skyCtl.uSunDiskOn.value = 1;
    ground.geometry.dispose();
    ground.material.dispose();
    if (envRT) envRT.dispose();
    envRT = baked;
    scene.environment = baked.texture;
    scene.environmentIntensity = ENV_INTENSITY;
    LIGHT.envTex = baked.texture;
    syncEnvMaterials(LIGHT.envTex);
    envSun.copy(sunDirCur);
    envReady = true;
    // 노출과 블룸을 하늘 기준으로 맞춘다
    const base = 0.36 / Math.max(target, 1e-4);
    // ACES 톤매핑은 내부에서 이미 / 0.6을 적용하므로 노출 계산에서는 * 0.6으로 되돌린다
    const adj = useAces ? base * 0.6 : base;
    const exposure = THREE.MathUtils.clamp(adj, EXPOSURE_MIN, EXPOSURE_MAX);
    renderer.toneMappingExposure = exposure;
    LIGHT.exposure = exposure;
    const T = BLOOM_T_MULT * target;
    LIGHT.bloomT = T;
    setBloomThreshold(bloom, T);
    window.__gfx = window.__gfx || {};
    Object.assign(window.__gfx, {
      skyMean: target, exposure, bloomT: T,
      skyHorizonSun: [cSun.r, cSun.g, cSun.b],
      skyHorizonAnti: [cAnti.r, cAnti.g, cAnti.b],
      env: envReady, envSource: hasSky ? 'skyMesh' : 'gradient',
      quality: qualityKey, toneMapping: useAces ? 'ACESFilmic' : (useNeutral ? 'Neutral' : 'AgX'),
    });
      lastEnvBake = performance.now();
      return baked;
    } finally {
      envBuilding = false;
    }
  };

  const bootT0 = performance.now();
  const bootMs = {};
  const markBoot = (key) => { bootMs[key] = Math.round(performance.now() - bootT0); };

  setLoad('지형 생성 중 (120 km × 120 km)…', 20);
  await yieldFrame();
  await preloadF15();
  markBoot('기체 미리읽기');
  const world = new World(scene, renderer, { deferred: true });
  await world.build((p, label) => setLoad(label, 20 + p * 50));
  markBoot('땅 만들기');
  skyCtl = installSkyPhysical(world);
  // 지형과 바다는 개별 세기를 등록하지 않고 장면 ENV_INTENSITY(1.0)를 그대로 쓴다
  await rebuildEnvironment(true);
  markBoot('하늘 맞추기');

  setLoad('기체와 시스템 초기화 중…', 75);
  await yieldFrame();

  const effects = new Effects(scene);
  await yieldFrame();
  const audio = new AudioSys();
  await yieldFrame();
  const weapons = new Weapons(scene, effects, audio);
  await yieldFrame();
  const hud = new HUD($('hud'));
  await yieldFrame();
  const input = new Input(renderer.domElement);
  await yieldFrame();
  const game = new Game({ scene, camera, renderer, world, hud, audio, input, effects, weapons });
  await yieldFrame();
  markBoot('체계 만들기');

  // 계류장의 정적 기체 (장식, 한 대씩 나눠 올린다)
  const parked = [];
  const dummy = { surf: { de: 0, da: 0, dr: 0 }, flapPos: 0, gearPos: 1, sbPos: 0, steer: 0, gearContact: [0.1, 0.13, 0.13], engines: [{ ab: 0, n: 0, nozzle: 0.5 }, { ab: 0, n: 0, nozzle: 0.5 }] };
  for (let i = 0; i < 4; i++) {
    const m = buildF15({ cockpit: false });
    m.position.set(330, BASE_ELEV + 2.2 - 0.13, -150 + i * 70);
    m.rotation.y = Math.PI / 2;
    m.userData.update(dummy, 0, { stores: { aim9: i % 2 ? 4 : 0, aim120: i % 2 ? 4 : 0 }, lights: false });
    m.userData.parts.pilotGroup.visible = false;
    scene.add(m);
    parked.push(m);
    await yieldFrame();
  }
  markBoot('주기 기체');
  if (world.bakeStaticShadows) world.bakeStaticShadows(parked);
  markBoot('그림자 굽기');

  // 그림자 품질을 맞춘다 (해상도 변경은 그림자맵을 새로 만든다)
  const applyShadowQuality = (q) => {
    const sun = world.sun;
    if (!sun || !sun.shadow) return;
    const sh = sun.shadow;
    if (sh.mapSize.x !== q.shadow) {
      sh.mapSize.set(q.shadow, q.shadow);
      if (sh.map) { sh.map.dispose(); sh.map = null; }
    }
    const sc = sh.camera;
    sc.left = -shadowHalfCur; sc.right = shadowHalfCur; sc.top = shadowHalfCur; sc.bottom = -shadowHalfCur;
    sc.near = Math.max(1, SHADOW_DIST - SHADOW_RANGE);
    sc.far = SHADOW_DIST + SHADOW_RANGE;
    sc.updateProjectionMatrix();
    shadowTexel = (2 * shadowHalfCur) / q.shadow;
    sh.bias = SHADOW_BIAS;
    sh.normalBias = THREE.MathUtils.clamp(shadowTexel * NORMAL_BIAS_TEXELS, 0.015, 0.08);
  };

  // 그림자 카메라를 격자에 맞춰 가장자리 떨림을 줄인다
  const _lm = new THREE.Matrix4(), _lr = new THREE.Vector3(), _lu = new THREE.Vector3();
  const _focus = new THREE.Vector3(), _sunPos = new THREE.Vector3();
  const fitSunShadow = (focus, sunDirV) => {
    const sun = world.sun;
    if (!sun || !sun.shadow || !focus || !focus.isVector3) return;
    _sunPos.copy(focus).addScaledVector(sunDirV, SHADOW_DIST);
    _lm.lookAt(_sunPos, focus, UP_Y);
    _lr.setFromMatrixColumn(_lm, 0);
    _lu.setFromMatrixColumn(_lm, 1);
    const a = focus.dot(_lr), b = focus.dot(_lu);
    const sa = Math.round(a / shadowTexel) * shadowTexel;
    const sb = Math.round(b / shadowTexel) * shadowTexel;
    _focus.copy(focus).addScaledVector(_lr, sa - a).addScaledVector(_lu, sb - b);
    sun.target.position.copy(_focus);
    sun.position.copy(_focus).addScaledVector(sunDirV, SHADOW_DIST);
    sun.target.updateMatrixWorld();
    sun.updateMatrixWorld();
  };

  // 상황에 따라 그림자 범위를 바꾼다
  function pickShadowHalf(focus) {
    const camD = (focus && focus.isVector3) ? camera.position.distanceTo(focus) : 1e9;
    if (camD < 30) return 25;
    let agl = 1e9;
    try {
      if (focus && focus.isVector3 && world.terrainHeight) {
        agl = focus.y - world.terrainHeight(focus.x, focus.z);
      }
    } catch { agl = 1e9; }
    let camAgl = 1e9;
    try {
      if (world.terrainHeight) camAgl = camera.position.y - world.terrainHeight(camera.position.x, camera.position.z);
    } catch { camAgl = 1e9; }
    if (Math.min(agl, camAgl) < 50) return 60;
    return 40;
  }

  let quality = null;
  const DPROF = { low: 1, medium: 1.25, high: 1.5, ultra: 2 };
  const applyQuality = (key) => {
    quality = QUALITY[key] || QUALITY.high;
    qualityKey = QUALITY[key] ? key : 'high';
    LIGHT.quality = qualityKey;
    renderer.setPixelRatio(quality.pr);
    composer.setPixelRatio(quality.pr);
    bloom.enabled = quality.bloom > 0;
    bloom.strength = quality.bloom;
    for (const t of [composer.renderTarget1, composer.renderTarget2]) {
      if (t.samples !== quality.msaa) { t.samples = quality.msaa; t.dispose(); }
    }
    fxaa.enabled = quality.msaa === 0;
    grade.uniforms.uGrain.value = quality.grain * GRAIN_AMP;
    applyShadowQuality(quality);
    if (world.setQuality) world.setQuality(qualityKey);
    if (typeof hud !== 'undefined' && hud) {
      hud.maxDpr = DPROF[qualityKey] || 1.5;
      if (typeof hud.resize === 'function') hud.resize(window.innerWidth, window.innerHeight);
    }
    resize();
    if (window.__gfx) Object.assign(window.__gfx, { quality: qualityKey, exposure: renderer.toneMappingExposure, msaa: quality.msaa, shadowMapSize: quality.shadow, bloomStrength: quality.bloom, fxaa: fxaa.enabled });
  };
  const resize = () => {
    const w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h);
    composer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const pr = renderer.getPixelRatio();
    const bw = Math.max(1, Math.round(w * pr)), bh = Math.max(1, Math.round(h * pr));
    grade.uniforms.uResolution.value.set(bw, bh);
    if (fxaa.uniforms && fxaa.uniforms.resolution) fxaa.uniforms.resolution.value.set(1 / bw, 1 / bh);
    hud.resize(w, h);
  };
  window.addEventListener('resize', resize);

  // 월드 갱신 뒤에 태양 그림자를 플레이어 곁에 둔다
  const baseWorldUpdate = world.update.bind(world);
  world.update = (dt, focus, camAlt) => {
    baseWorldUpdate(dt, focus, camAlt);
    readSunDir(world, sunDirCur);
    // 런타임 재굽기는 비동기 아틀라스 경로로 중복 없이, 2초 스로틀로 묶는다
    if (envReady && sunDirCur.dot(envSun) < 0.99995) {
      rebuildEnvironment(true).catch(() => { /* 런타임 재굽기 실패 무시 */ });
    }
    const want = pickShadowHalf(focus);
    if (want !== shadowHalfCur) { shadowHalfCur = want; applyShadowQuality(quality || QUALITY.high); }
    fitSunShadow(focus, sunDirCur);
    grade.uniforms.uTime.value = Math.floor(performance.now() / 41.667) % 2048;
  };
  resize();

  let menuOpen = true;
  // 시네마틱 후처리 입력(태양 화면 위치·정면도, 속도 효과)을 매 프레임 갱신한다
  const _sunNdc = new THREE.Vector3();
  const _camFwd = new THREE.Vector3();
  let speedFXCur = 0;
  const fxSmooth = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const updateCinematicFX = (dt) => {
    camera.updateMatrixWorld();
    // 태양을 정면으로 바라보는 정도와 화면 안 위치를 잰다
    _camFwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const front = _camFwd.dot(sunDirCur);
    _sunNdc.copy(camera.position).addScaledVector(sunDirCur, 20000).project(camera);
    const okSun = Number.isFinite(_sunNdc.x) && Number.isFinite(_sunNdc.y) && Number.isFinite(front);
    const nx = okSun ? _sunNdc.x : 0;
    const ny = okSun ? _sunNdc.y : 1;
    const edgeX = fxSmooth(-1.2, -0.8, nx) * (1 - fxSmooth(0.8, 1.2, nx));
    const edgeY = fxSmooth(-1.2, -0.8, ny) * (1 - fxSmooth(0.8, 1.2, ny));
    const face = Math.max(0, Math.min(1, front));
    const vis = okSun ? face * face * face * edgeX * edgeY : 0;
    const us = grade.uniforms.uSunScreen.value;
    us.set(nx * 0.5 + 0.5, ny * 0.5 + 0.5, Number.isFinite(vis) ? Math.max(0, vis) : 0);
    // 속도 효과: 천음속·초음속 또는 고G 기동일 때만 오른다 (일반 순항은 0)
    let target = 0;
    try {
      if (!menuOpen && game && game.player && !game.paused) {
        const fm = game.player.fm;
        const s = fm && fm.s;
        if (s && !fm.wow) {
          const machF = fxSmooth(0.86, 1.12, Number.isFinite(s.M) ? s.M : 0);
          const gF = fxSmooth(5.2, 8.6, Math.abs(Number.isFinite(s.nz) ? s.nz : 1));
          target = Math.max(machF, gF);
        }
      }
    } catch { target = 0; }
    const dtc = Number.isFinite(dt) ? Math.max(0, dt) : 0;
    speedFXCur += (target - speedFXCur) * Math.min(1, dtc * 2.5);
    speedFXCur = Math.max(0, Math.min(1, Number.isFinite(speedFXCur) ? speedFXCur : 0));
    grade.uniforms.uSpeedFX.value = speedFXCur;
  };

  // 화면이 0 크기면 렌더를 건너뛴다
  const renderFrame = (dt) => {
    if (window.innerWidth <= 0 || window.innerHeight <= 0) return;
    updateCinematicFX(dt);
    composer.render(dt);
  };

  // ---------------- 사용자 화면 ----------------
  let lastMode = 'bfm';
  const opts = () => ({
    difficulty: document.querySelector('input[name=diff]:checked').value,
    scheme: document.querySelector('input[name=scheme]:checked').value,
    cas: $('opt-cas').checked, gEffects: $('opt-g').checked, infiniteFuel: $('opt-fuel').checked, infiniteAmmo: $('opt-ammo').checked, sound: $('opt-sound').checked,
    cockpitOnly: $('opt-cockpit').checked, targetToggle: $('opt-target-toggle').checked,
    sens: parseFloat($('opt-sens').value), invertY: $('opt-invert').checked, quality: $('opt-quality').value,
  });
  const saved = loadSettings();
  if (saved.difficulty) { const el = document.querySelector(`input[name=diff][value=${saved.difficulty}]`); if (el) el.checked = true; }
  if (saved.scheme) { const el = document.querySelector(`input[name=scheme][value=${saved.scheme}]`); if (el) el.checked = true; }
  for (const [id, key] of [['opt-cas', 'cas'], ['opt-g', 'gEffects'], ['opt-fuel', 'infiniteFuel'], ['opt-ammo', 'infiniteAmmo'], ['opt-sound', 'sound'], ['opt-invert', 'invertY'], ['opt-cockpit', 'cockpitOnly'], ['opt-target-toggle', 'targetToggle']]) if (key in saved) $(id).checked = saved[key];
  if (saved.sens) $('opt-sens').value = saved.sens;
  if (saved.quality) $('opt-quality').value = saved.quality;
  const syncOptions = () => {
    const o = opts();
    input.scheme = o.scheme; input.sens = o.sens; input.invertY = o.invertY; input.targetToggle = o.targetToggle;
    $('sens-val').textContent = o.sens.toFixed(1) + '×';
    for (const k of ['bf', 'bfmouse', 'classic', 'custom']) $('keys-' + k).classList.toggle('hidden', o.scheme !== k);
    if (o.scheme === 'custom') renderCustomKeys(input, $('keys-custom'));
    document.querySelectorAll('.bf-only').forEach((el) => el.classList.toggle('dim', o.scheme === 'classic'));
    document.querySelectorAll('.mouse-only').forEach((el) => el.classList.toggle('dim', !input.mouseFlight));
    $('bfm-wpn').textContent = MISSILE_DIFFS.has(o.difficulty) ? '· 미사일 + 기관포' : '· 기관포';
    if (!input.mouseFlight) input.releaseLock();
    if (QUALITY[o.quality] !== quality) applyQuality(o.quality);
    saveSettings(o);
  };
  document.querySelectorAll('.menu-box input, .menu-box select').forEach((el) => el.addEventListener('input', syncOptions));
  const keybind = setupKeybind(input, { sens: $('opt-sens'), invert: $('opt-invert') }, syncOptions);
  $('btn-keybind').addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelector('input[name=scheme][value=custom]').checked = true;
    syncOptions();
    keybind.open();
  });
  const startMode = (mode) => {
    lastMode = mode;
    audio.init(); audio.resume();
    syncOptions();
    const o = opts();
    audio.setEnabled(o.sound);
    game.start(mode, o);
    ['menu', 'pause', 'end', 'help'].forEach((id) => $(id).classList.add('hidden'));
    menuOpen = false;
    input.wantLock = true;
    if (input.mouseFlight) input.requestLock();
    renderer.domElement.focus();
  };
  const showMenu = () => {
    input.wantLock = false; input.releaseLock();
    menuOpen = true;
    game.running = false;
    audio.silence();
    ['pause', 'end', 'help'].forEach((id) => $(id).classList.add('hidden'));
    $('menu').classList.remove('hidden');
    game.start('runway', opts());
    game.running = false;
  };
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => startMode(b.dataset.mode)));
  $('btn-restart').onclick = () => startMode(lastMode);
  $('btn-menu').onclick = showMenu;
  $('btn-end-restart').onclick = () => startMode(lastMode);
  $('btn-end-menu').onclick = showMenu;
  game.onPause = (p) => {
    $('pause').classList.toggle('hidden', !p);
    input.wantLock = !p;
    if (p) input.releaseLock(); else if (input.mouseFlight) input.requestLock();
  };
  $('btn-resume').onclick = () => { game.paused = false; game.onPause(false); };
  game.onHelp = () => {
    const h = $('help'); const show = h.classList.contains('hidden');
    h.classList.toggle('hidden', !show); game.paused = show;
    input.wantLock = !show;
    if (show) input.releaseLock(); else if (input.mouseFlight) input.requestLock();
  };
  $('btn-help-close').onclick = () => game.onHelp();
  input.onLockLost = () => {
    input.lockLostAt = performance.now();
    if (!menuOpen && game.running && !game.paused && input.mouseFlight && $('end').classList.contains('hidden') && $('help').classList.contains('hidden')) {
      game.paused = true; game.onPause(true);
    }
  };
  game.onEnd = (sum) => {
    input.wantLock = false; input.releaseLock();
    $('end-title').textContent = sum.title;
    $('end-reason').textContent = sum.reason;
    const mm = Math.floor(sum.time / 60), ss = Math.floor(sum.time % 60);
    $('end-stats').textContent = `비행 시간 ${mm}분 ${ss}초 · 최대 하중 ${sum.maxG.toFixed(1)} G` + (sum.mode === 'bfm' ? `\n1:1 ${game.bfmMissiles ? '공중전' : '기총전'} · 격추 ${sum.kills}대` : '');
    $('end').classList.remove('hidden');
  };
  window.addEventListener('keydown', (e) => {
    if (keybind.isOpen) return;
    if (e.code === 'Enter' && !$('end').classList.contains('hidden')) startMode(lastMode);
  });

  addEventListener('pagehide', () => game.rec?.flush('abort', true));

  syncOptions();
  game.start('runway', opts());
  game.running = false;
  markBoot('출격 준비');

  // 로딩 덮개 뒤에서 셰이더 미리 달구기 (85부터 100 사이, 출격 스터터 제거)
  setLoad('셰이더 달구는 중…', 85);
  await yieldFrame();
  // 숨은 물체 (조종석, 베이퍼, 리본, 미사일, 화염) 를 잠시 켜서 컴파일에 포함한다
  const hiddenOnes = [];
  scene.traverse((o) => {
    if (o && o.visible === false) { hiddenOnes.push(o); o.visible = true; }
  });
  scene.updateMatrixWorld(true);
  try {
    if (renderer.compileAsync) await renderer.compileAsync(scene, camera);
    else if (renderer.compile) renderer.compile(scene, camera);
  } catch (err) { /* 컴파일 실패 무시 */ }
  markBoot('셰이더 모으기');
  // 그림 텍스처 미리 올리기
  try {
    const seen = new Set();
    scene.traverse((o) => {
      const mats = o && o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : null;
      if (!mats) return;
      for (const m of mats) {
        if (!m) continue;
        for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']) {
          const tex = m[key];
          if (tex && !seen.has(tex) && renderer.initTexture) {
            seen.add(tex);
            try { renderer.initTexture(tex); } catch (err) { /* 올리기 실패 무시 */ }
          }
        }
      }
    });
  } catch (err) { /* 그림 미리올리기 실패 무시 */ }
  await yieldFrame();
  // 1인칭과 3인칭 시점으로 합성기 한 번씩 미리 돌리기 (후처리와 그림자 지도와 목표물 예열)
  try {
    const p = (game && game.player && game.player.fm && game.player.fm.pos) ? game.player.fm.pos.clone() : new THREE.Vector3(330, BASE_ELEV + 60, 0);
    const keepPos = camera.position.clone();
    const keepQuat = camera.quaternion.clone();
    const keepFov = camera.fov;
    camera.position.copy(p).add(new THREE.Vector3(0, 1.2, 0));
    camera.lookAt(p.x, p.y + 1, p.z - 50);
    camera.updateMatrixWorld(true);
    composer.render(0);
    await yieldFrame();
    camera.position.copy(p).add(new THREE.Vector3(-18, 6, 28));
    camera.lookAt(p);
    camera.updateMatrixWorld(true);
    composer.render(0);
    camera.position.copy(keepPos);
    camera.quaternion.copy(keepQuat);
    camera.fov = keepFov;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
  } catch (err) { /* 미리 그리기 실패 무시 */ }
  for (const o of hiddenOnes) o.visible = false;
  markBoot('셰이더 달구기');
  setLoad('완료', 100);
  console.log('[boot] 단계별 소요 시간 (밀리초):', bootMs);
  await yieldFrame();
  $('loading').classList.add('hidden');
  $('menu').classList.remove('hidden');

  // ---------------- 진단 갈고리 ----------------
  const hdrRT = new THREE.WebGLRenderTarget(256, 144, { type: THREE.FloatType, depthBuffer: true, stencilBuffer: false });
  const hdrBuf = new Float32Array(256 * 144 * 4);
  function hdrStats() {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(hdrRT);
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(hdrRT, 0, 0, 256, 144, hdrBuf);
    renderer.setRenderTarget(prev);
    const n = 256 * 144;
    const lums = new Float32Array(n);
    let mx = 0, above = 0, sky = 0, gnd = 0, nSky = 0, nGnd = 0;
    for (let i = 0; i < n; i++) {
      const r = Math.max(hdrBuf[i * 4], 0), g = Math.max(hdrBuf[i * 4 + 1], 0), b = Math.max(hdrBuf[i * 4 + 2], 0);
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lums[i] = l;
      if (l > mx) mx = l;
      if (l > LIGHT.bloomT) above++;
      const y = Math.floor(i / 256);
      if (y >= 72) { sky += l; nSky++; } else { gnd += l; nGnd++; }
    }
    const sorted = Array.from(lums).sort((a, b) => a - b);
    const q = (p) => sorted[Math.min(n - 1, Math.floor(p * n))];
    return { max: mx, p99: q(0.99), p999: q(0.999), fracAboveT: above / n, skyMean: sky / Math.max(nSky, 1), groundMean: gnd / Math.max(nGnd, 1) };
  }

  // 고정 카메라 구도 (?view=이름)
  function applyFixedView(name) {
    const p = (game && game.player && game.player.fm && game.player.fm.pos) ? game.player.fm.pos.clone() : new THREE.Vector3(330, BASE_ELEV + 60, 0);
    readSunDir(world, sunDirCur);
    const look = new THREE.Vector3();
    if (name === 'sun') {
      camera.position.copy(p).add(new THREE.Vector3(0, 2, 0));
      look.copy(p).addScaledVector(sunDirCur, 1000);
    } else if (name === 'seaSun') {
      camera.position.set(52000, 300, 8000);
      look.copy(camera.position).addScaledVector(sunDirCur, 5000);
    } else if (name === 'seaGrazing') {
      camera.position.set(52000, 12, 8000);
      look.set(0, 40, 0);
    } else if (name === 'airbase') {
      camera.position.set(330 + 220, BASE_ELEV + 60, 500);
      look.set(330, BASE_ELEV, 0);
    } else if (name === 'chase') {
      camera.position.copy(p).add(new THREE.Vector3(-18, 6, 28));
      look.copy(p);
    } else if (name === 'cockpit') {
      camera.position.copy(p).add(new THREE.Vector3(0, 1.2, 0));
      look.copy(p).add(new THREE.Vector3(0, 1, -50));
    } else if (name === 'clouds') {
      camera.position.copy(p).add(new THREE.Vector3(0, 1200, 0));
      look.copy(p).add(new THREE.Vector3(3000, 400, 0));
    } else if (name === 'valley') {
      camera.position.set(0, 900, -18000);
      look.set(2000, 500, -24000);
    } else {
      return false;
    }
    camera.lookAt(look);
    camera.updateMatrixWorld();
    return true;
  }
  const viewParam = (new URLSearchParams(location.search).get('view') || '').toLowerCase();
  if (viewParam) applyFixedView(viewParam);

  window.__gfx = window.__gfx || {};
  window.__gfx.hdrStats = hdrStats;
  window.__gfx.fps = 0;

  // ---------------- 주 반복 ----------------
  const clock = new THREE.Clock();
  let menuT = 0, fpsT = 0, frames = 0, fpsAvg = 60;
  const damageFlashEl = $('damage-flash');
  const fovFactor = Math.PI / 180;
  window.__game = game;
  function frame() {
    requestAnimationFrame(frame);
    const dt = Math.min(clock.getDelta(), 0.05);
    const viewH = renderer.domElement.height;
    if (menuOpen) {
      menuT += dt;
      const p = game.player;
      game.updateAircraftState(0);
      const r = 26, a = menuT * 0.12 + 2.2;
      camera.position.set(p.fm.pos.x + Math.sin(a) * r, p.fm.pos.y + 3 + Math.sin(menuT * 0.2) * 1.2, p.fm.pos.z + Math.cos(a) * r);
      camera.lookAt(p.fm.pos.x, p.fm.pos.y + 0.5, p.fm.pos.z);
      if (camera.fov !== 50) { camera.fov = 50; camera.updateProjectionMatrix(); }
      world.update(dt, p.fm.pos, camera.position.y);
      effects.update(dt, world, viewH, camera.fov * fovFactor);
      camera.updateMatrixWorld();
      world.updateCamera(camera);
      if (world.updatePAPI) world.updatePAPI(camera.position);
      renderFrame(dt);
      hud.ctx.setTransform(1, 0, 0, 1, 0, 0);
      hud.ctx.clearRect(0, 0, hud.cv.width, hud.cv.height);
      input.endFrame();
      frames++; fpsT += dt;
      if (fpsT > 1) {
        const f = frames / fpsT;
        fpsAvg = fpsAvg * 0.5 + f * 0.5;
        window.__gfx.fps = fpsAvg;
        window.__fps = fpsAvg;
        frames = 0; fpsT = 0;
      }
      if (viewParam) applyFixedView(viewParam);
      return;
    }
    input.update(dt, game.player ? game.player.fm.ctl.throttle : 0);
    game.update(dt);
    const focus = game.player.fm.pos;
    world.update(dt, focus, camera.position.y);
    effects.update(game.paused ? 0 : dt, world, viewH, camera.fov * fovFactor);
    world.updateCamera(camera);
    if (world.updatePAPI) world.updatePAPI(camera.position);
    if (viewParam) applyFixedView(viewParam);
    renderFrame(dt);
    hud.draw(game, camera, dt);
    if (damageFlashEl) damageFlashEl.style.opacity = Math.min(1, game.flashDamage * 2).toFixed(2);
    input.endFrame();
    frames++; fpsT += dt;
    if (fpsT > 1) {
      const f = frames / fpsT;
      fpsAvg = fpsAvg * 0.5 + f * 0.5;
      window.__gfx.fps = fpsAvg;
      window.__fps = fpsAvg;
      frames = 0; fpsT = 0;
    }
  }
  frame();

  // ?debug 전용 (고정 간격 진행과 화면 갈무리)
  if (new URLSearchParams(location.search).has('debug')) {
    window.__dbg = {
      advance(secs, fn) {
        for (let i = 0, n = Math.round(secs * 60); i < n; i++) {
          if (fn) fn(game, i / 60);
          input.update(1 / 60, game.player.fm.ctl.throttle);
          if (menuOpen) game.updateAircraftState(0); else game.update(1 / 60);
          world.update(1 / 60, game.player.fm.pos, camera.position.y);
          effects.update(1 / 60, world, renderer.domElement.height, camera.fov * Math.PI / 180);
          input.endFrame();
        }
      },
      async shot(name) {
        camera.updateMatrixWorld();
        world.updateCamera(camera);
        composer.render(1 / 60);
        if (!menuOpen) hud.draw(game, camera, 1 / 60);
        const src = renderer.domElement, c = document.createElement('canvas');
        c.width = src.width; c.height = src.height;
        const g = c.getContext('2d');
        g.drawImage(src, 0, 0); if (!menuOpen) g.drawImage(hud.cv, 0, 0, c.width, c.height);
        await fetch('/__shot?name=' + encodeURIComponent(name), { method: 'POST', body: c.toDataURL('image/jpeg', 0.92) });
      },
      start: (m) => startMode(m),
      input, composer, world, camera, gfx: window.__gfx,
    };
  }
}

boot().catch((e) => {
  const stack = (e && e.stack) ? String(e.stack) : String(e);
  console.error(stack);
  // 스택 첫 프레임을 로딩 화면에도 남겨 어느 파일·줄에서 죽었는지 바로 보이게 한다
  const frames = stack.split('\n').map((s) => s.trim()).filter(Boolean);
  const first = frames.find((s) => s.startsWith('at ')) || '';
  const msg = (e && e.message) ? e.message : String(e);
  const el = $('load-text');
  if (el) el.textContent = '오류: ' + msg + (first ? ' @ ' + first : '');
});
