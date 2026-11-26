// 월드: 절차적 지형(섬), 바다, 하늘(대기산란), 구름, 공군기지(활주로/격납고/관제탑), 수목/도시
// 물리 함수가 쓰는 높이 규칙(terrainRaw, heights 격자)은 그대로 두고 렌더링 품질만 올린다.
import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { SUN_E, SUN_ANG_RADIUS, GLINT_MAX, LIGHT } from './lighting.js';
import { CloudSystem } from './clouds.js';
import { makeNoise2D, smoothstep, lerp, clamp, mulberry32 } from './math.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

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

// 조명 단위계가 아직 없을 때 쓸 대체값(조명 모듈이 들어오면 그 값으로 바뀐다)
const _FALLBACK_SUN_E = (typeof SUN_E === 'number' && SUN_E > 0) ? SUN_E : 3.0;
const _FALLBACK_SUN_ANG = (typeof SUN_ANG_RADIUS === 'number' && SUN_ANG_RADIUS > 0) ? SUN_ANG_RADIUS : 0.00465;
const _FALLBACK_GLINT_MAX = (typeof GLINT_MAX === 'number' && GLINT_MAX > 0) ? GLINT_MAX : 5.0;

// ---------------------------------------------------------------------------
// 대기 원근(높이 지수 안개): 공기 밀도처럼 고도에 따라 지수적으로 옅어지는 안개.
// THREE.Fog를 재해석: fog.near = 해면 소광계수(1/m), fog.far = 척도고도(m).
// 시선 경로를 따라 밀도를 해석적으로 적분 → 계곡엔 연무, 고고도에선 맑은 시야.
// 연무색은 픽셀마다 시선과 태양 방위각 차이로 차가운색과 따뜻한색을 섞는다.
// ---------------------------------------------------------------------------
THREE.ShaderChunk.fog_pars_vertex = `#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogView;
#endif`;
THREE.ShaderChunk.fog_vertex = `#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vFogView = mvPosition.xyz;
#endif`;
THREE.ShaderChunk.fog_pars_fragment = `#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying vec3 vFogView;
  uniform vec3 uHazeCool;
  uniform vec3 uHazeWarm;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif`;
THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    vec3 fogUpV = ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz;
    float fogDist = length( vFogView );
    float fogK = dot( vFogView, fogUpV ) / fogFar;
    float fogBase = exp( - max( cameraPosition.y, 0.0 ) / fogFar );
    float fogInteg = abs( fogK ) > 1e-3 ? fogBase * ( 1.0 - exp( - fogK ) ) / fogK : fogBase;
    float fogFactor = 1.0 - exp( - fogNear * fogDist * fogInteg );
  #endif
  vec3 fogHaze = fogColor;
  #if defined( RE_Direct ) && NUM_DIR_LIGHTS > 0
    {
      vec3 fogSunV0 = directionalLights[0].direction;
      vec3 fogSunV = fogSunV0 / max( length( fogSunV0 ), 1e-4 );
      vec3 fogRay0 = vFogView;
      vec3 fogRay = fogRay0 / max( length( fogRay0 ), 1e-4 );
      float fogSunAmt = pow( max( dot( fogRay, fogSunV ), 0.0 ), 3.0 );
      fogHaze = mix( uHazeCool, uHazeWarm, clamp( fogSunAmt * 0.85 + 0.15 * max( fogSunV.y, 0.0 ), 0.0, 1.0 ) );
    }
  #endif
  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogHaze, clamp( fogFactor, 0.0, 1.0 ) );
#endif`;
// 안개 청크가 쓰는 연무색 기본값(월드 생성 전 만들어지는 재질도 컴파일되게 미리 둔다)
const _fogU = (THREE.UniformsLib && THREE.UniformsLib.fog) ? THREE.UniformsLib.fog : null;
if (_fogU) {
  if (!_fogU.uHazeCool) _fogU.uHazeCool = { value: new THREE.Color(0xbccde0) };
  if (!_fogU.uHazeWarm) _fogU.uHazeWarm = { value: new THREE.Color(0xdcd2c2) };
}
// ShaderLib은 모듈 로드 시 UniformsLib.fog를 복제해 두므로 내장 조명 재질에도 같은 공유 객체를 직접 주입한다
if (_fogU) {
  const sharedHazeCool = _fogU.uHazeCool;
  const sharedHazeWarm = _fogU.uHazeWarm;
  // Object.values 는 인자가 null/undefined 면 TypeError 를 던지므로 ShaderLib 존재를 먼저 확인한다
  const libs = THREE.ShaderLib ? Object.values(THREE.ShaderLib) : [];
  for (const lib of libs) { if (lib && lib.uniforms && lib.uniforms.fogColor) { lib.uniforms.uHazeCool = sharedHazeCool; lib.uniforms.uHazeWarm = sharedHazeWarm; } }
}

export const BASE_ELEV = 30;          // 기지 표고 m
export const RUNWAY = { length: 3200, width: 46, x: 0, z: 0 };   // 활주로 36/18 (남북 방향)

const SIZE = 120000;   // 지형 크기 120 km
const N = 800;         // 격자 셀 수 (150 m 간격)
const CELL = SIZE / N;
const HALF = SIZE / 2;

const _Y = new THREE.Vector3(0, 1, 0);
const nA = makeNoise2D(7), nB = makeNoise2D(13), nC = makeNoise2D(29), nD = makeNoise2D(71);
function fbm(nf, x, z, oct) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { s += a * nf(x * f, z * f); f *= 2.03; a *= 0.5; }
  return s;
}
function ridged(nf, x, z, oct) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { const v = 1 - Math.abs(nf(x * f, z * f)); s += a * v * v; f *= 2.1; a *= 0.5; }
  return s;
}

/** 지오메트리 병합 도우미: 인덱스 유무를 non-indexed로 통일하고 실패하면 바로 에러를 던진다 */
function mergeAll(list) {
  // mergeGeometries 는 geometries[0].attributes 를 Object.keys 로 읽는다.
  // Mesh/Material/undefined 가 섞여 들어오면 "Cannot convert undefined or null to object" 로
  // 원인을 알 수 없게 죽으므로, 여기서 먼저 걸러 어떤 항목이 잘못됐는지 밝힌다.
  const items = Array.isArray(list) ? list : [];
  if (!items.length) throw new Error('mergeAll: 병합할 지오메트리가 없음');
  for (const g of items) {
    if (!g || !g.isBufferGeometry || !g.attributes || !g.attributes.position) {
      const name = (g && (g.type || (g.constructor && g.constructor.name))) || String(g);
      throw new Error('mergeAll: BufferGeometry 가 아닌 항목이 섞임 (' + name + ')');
    }
  }
  const norm = items.map((g) => (g.index ? g.toNonIndexed() : g));
  const out = mergeGeometries(norm, false);
  if (!out) throw new Error('mergeGeometries 실패 (속성 불일치): ' + items.map((g) => g.type + (g.index ? '[indexed]' : '[non-indexed]')).join(', '));
  return out;
}

/** 리니어 → sRGB 바이트 (알베도 텍스처 굽기용) */
function encC(v) {
  v = clamp(v, 0, 1);
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp(s, 0, 1) * 255);
}

/**
 * 한 번만 쓰는 결정론적 0~1 해시. mulberry32(seed)() 와 비트 단위로 같은 값을 내면서
 * 클로저를 새로 만들지 않는다 (알베도 굽기에서 픽셀마다 세 번씩 생성하던 비용 제거).
 */
function hash01(seed) {
  let a = seed >>> 0;
  a = (a + 0x6d2b79f5) >>> 0;
  let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** 원시 지형 높이 함수 (m). 섬 중앙에 기지, 북쪽/동쪽에 산맥 */
function terrainRaw(x, z) {
  const kx = x / 1000, kz = z / 1000;
  const wx = kx + 7 * fbm(nB, kx * 0.03, kz * 0.03, 3);
  const wz = kz + 7 * fbm(nB, kx * 0.03 + 40, kz * 0.03 + 17, 3);
  const r = Math.hypot(wx, (wz + 6) * 1.12);
  const land = smoothstep(52, 36, r);
  let h = 70 + 130 * fbm(nA, kx * 0.07, kz * 0.07, 5) + 30 * nC(kx * 0.4, kz * 0.4);
  const mm = clamp(smoothstep(-9, -26, kz) + 0.7 * smoothstep(12, 30, kx) + 0.5 * smoothstep(-14, -32, kx), 0, 1);
  const rid = ridged(nC, kx * 0.055, kz * 0.055, 5);
  h += Math.pow(rid, 2.3) * 3000 * mm + 350 * mm * (fbm(nD, kx * 0.12, kz * 0.12, 3) + 0.5);
  h = lerp(-180, h, land);
  // 기지 주변 평탄화
  const bx = Math.max(0, Math.abs(x - 250) - 700), bz = Math.max(0, Math.abs(z) - 2300);
  const f = smoothstep(0, 2600, Math.hypot(bx, bz));
  return lerp(BASE_ELEV - 0.4, h, f);
}

export class World {
  constructor(scene, renderer, { deferred = false } = {}) {
    this.scene = scene;
    this.renderer = renderer;
    this.heights = new Float32Array((N + 1) * (N + 1));
    this.sunDir = new THREE.Vector3();
    this.envMap = null;   // 환경맵은 렌더링 파이프라인(main.js)이 skyMesh/sunDir로 PMREM 생성
    this.time = 0;
    this.windX = 9;       // 상층풍 (구름 이동, m/s)
    this.windZ = 2.5;
    this._vegFar = 12000;      // 침엽수 타일 보이기 한계
    this._broadFar = 10000;    // 활엽수 타일 보이기 한계
    this._quality = 'medium';
    this._staticSize = 2048;
    this.staticShadow = null;  // 정적 그림자 굽기 결과
    this._dynCenter = new THREE.Vector2(0, 0);   // 동적 그림자 추적 중심
    this._deferred = !!deferred;
    if (this._deferred) return;
    this._buildHeights();
    this._buildSky();
    this._buildLights();
    this._buildRoads();
    this._buildTerrain();
    this._buildWater();
    this._buildAirbase();
    this._buildVegetation();
    this._buildClouds();
  }

  // 미룸 모드용 순차 빌드 (무거운 단계마다 프레임 양보, 진행률 0부터 1 전달)
  async build(onProgress = null) {
    const emit = (base, span, label) => (f) => {
      if (onProgress) {
        const v = base + span * (typeof f === 'number' ? f : 0);
        try { onProgress(Math.min(1, Math.max(0, v)), label); } catch (err) { /* 진행 콜백 오류 무시 */ }
      }
    };
    await runBudget(this._buildHeightsGen(), emit(0, 0.08, '땅 모양 계산 중'), 8);
    this._buildSky();
    this._buildLights();
    this._buildRoads();
    if (onProgress) { try { onProgress(0.1, '하늘과 빛 준비 중'); } catch (err) { /* 무시 */ } }
    await yieldFrame();
    await runBudget(this._buildTerrainGen(), emit(0.1, 0.42, '땅 표면 만드는 중'), 8);
    await runBudget(this._buildWaterGen(), emit(0.52, 0.12, '바다 만드는 중'), 8);
    await runBudget(this._buildAirbaseGen(), emit(0.64, 0.13, '기지 만드는 중'), 8);
    await runBudget(this._buildVegetationGen(), emit(0.77, 0.14, '숲과 마을 심는 중'), 8);
    await this._buildCloudsAsync(emit(0.91, 0.09, '구름 띄우는 중'));
    if (onProgress) { try { onProgress(1, '땅 완성'); } catch (err) { /* 무시 */ } }
    await yieldFrame();
    return this;
  }

  // ---------------- 지형 높이 조회 (메시 삼각형과 동일한 보간) ----------------
  terrainHeight(x, z) {
    const fx = (x + HALF) / CELL, fz = (z + HALF) / CELL;
    if (fx < 0 || fz < 0 || fx >= N || fz >= N) return -200;
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const H = this.heights, W = N + 1;
    const ha = H[j * W + i], hb = H[(j + 1) * W + i], hc = H[(j + 1) * W + i + 1], hd = H[j * W + i + 1];
    if (u + v <= 1) return ha + (hd - ha) * u + (hb - ha) * v;
    return hc + (hb - hc) * (1 - u) + (hd - hc) * (1 - v);
  }
  /** 충돌용 높이: 해수면(0) 포함 */
  heightAt(x, z) {
    const h = this.terrainHeight(x, z);
    return h > 0 ? h : 0;
  }
  isWater(x, z) { return this.terrainHeight(x, z) <= 0.2; }

  _buildHeights() {
    runSync(this._buildHeightsGen());
  }

  *_buildHeightsGen() {
    const W = N + 1;
    for (let j = 0; j <= N; j++) {
      const z = -HALF + j * CELL;
      for (let i = 0; i <= N; i++) {
        this.heights[j * W + i] = terrainRaw(-HALF + i * CELL, z);
      }
      yield j / N;
    }
    yield 1;
  }

  // ---------------- 하늘 / 조명 ----------------
  _buildSky() {
    // 물리 기반 대기 산란 (레일리 + 미). 고고도에서 내려다봐도 어색하지 않게
    // 지평선 연무는 Sky 셰이더가 태양 고도에 맞춰 만든다.
    const sky = new Sky();
    sky.scale.setScalar(450000);
    sky.renderOrder = -10;
    sky.frustumCulled = false;
    const u = sky.material.uniforms;
    u.turbidity.value = 1.7;
    u.rayleigh.value = 3.2;
    u.mieCoefficient.value = 0.0025;
    u.mieDirectionalG.value = 0.88;
    const elev = 40 * Math.PI / 180, az = 28 * Math.PI / 180;   // 남남동 (북쪽을 향한 기본 시점이 순광)
    this.sunDir.setFromSphericalCoords(1, Math.PI / 2 - elev, az);
    this._sunH = new THREE.Vector3(this.sunDir.x, 0, this.sunDir.z).normalize();
    u.sunPosition.value.copy(this.sunDir);
    this.sky = sky;
    this.skyMesh = sky;   // 공개: main.js가 PMREM 환경맵 생성에 사용
    this.scene.add(sky);

    // 대기 원근용 안개: 수십 km 밖 지형·바다가 하늘 지평선색으로 녹아들게.
    // 고도 5 km에서 수평선 방향으로 봐도 연무가 남도록 소광을 키우고 척도고도를 높였다.
    // scene.environment는 여기서 만들지 않는다 (main.js 담당).
    this.hazeCool = new THREE.Color(0xbccde0);   // 태양 반대쪽 차가운 연무
    this.hazeWarm = new THREE.Color(0xdcd2c2);   // 태양 쪽 따뜻한 연무
    this.fogColor = this.hazeCool.clone();
    this.fogColor.copy(this.hazeCool);
    this.scene.fog = new THREE.Fog(this.fogColor, 3.5e-5, 4200);   // near=소광계수, far=척도고도
    // 새로 만든 안개가 색을 복사해서 들고 있으면 낮과 밤에 바뀌는 색이 지형에 안 번진다
    // 같은 색 덩어리를 함께 바라보게 묶어 둔다
    this.scene.fog.color = this.fogColor;
    // 안개 청크·지형·바다·구름이 함께 쓰는 연무색 묶음(객체 참조 공유라 복사 없이 갱신된다)
    this.hazeUniforms = { uHazeCool: { value: this.hazeCool }, uHazeWarm: { value: this.hazeWarm } };
    if (_fogU) {
      if (_fogU.uHazeCool) _fogU.uHazeCool.value = this.hazeCool;
      if (_fogU.uHazeWarm) _fogU.uHazeWarm.value = this.hazeWarm;
    }
    this._fogDir = new THREE.Vector3();
    // 지평선 아래는 대기 원근색(안개색)으로 직접 칠한다: 수면 끝과 하늘 사이에 경계가 생기지 않게.
    // uFogColor는 안개색과 같은 객체라 태양 방위 연동이 그대로 반영되고, PMREM 환경맵에도 같은 색이 들어간다.
    sky.material.uniforms.uFogColor = { value: this.fogColor };
    sky.material.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader
        .replace('uniform float mieDirectionalG;', 'uniform float mieDirectionalG;\nuniform vec3 uFogColor;')
        .replace('gl_FragColor = vec4( retColor, 1.0 );', `gl_FragColor = vec4( retColor, 1.0 );
          {
            // 지평선 일치: 고도 0°에서 정확히 안개색이 되고 위로 약 2°에 걸쳐 하늘색으로 섞인다.
            // 아래쪽(안개색)과 값이 이어져 경계선이 생기지 않는다. 둘 다 선형·톤매핑 전이라 수치도 같다.
            vec3 sdir0 = vWorldPosition - cameraPosition;
            vec3 sdir = sdir0 / max( length( sdir0 ), 1e-4 );
            float hz = 1.0 - smoothstep( 0.0, 0.035, sdir.y );
            gl_FragColor.rgb = mix( gl_FragColor.rgb, uFogColor, hz );
          }`);
    };
  }

  _buildLights() {
    // 지면색은 '하면이 받는 반사광'만 정한다: 하늘색 쪽이 평지 지형과 기체 상면을 담당하므로
    // 지면색을 올려도 그 둘은 그대로다(법선 +Y 의 지면 가중치는 0). 예전 값 0x4a5236(선형 휘도
    // 0.078)은 하면에 조도 0.039 밖에 못 줘서, 상면(조도 0.93)과 24배 차이가 났다.
    const hemi = new THREE.HemisphereLight(0xc4d9f2, 0x7a875d, 0.5);
    this.scene.add(hemi);
    this.hemi = hemi;
    const sun = new THREE.DirectionalLight(0xfff0da, 3.2);
    sun.position.copy(this.sunDir).multiplyScalar(1000);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = -45; sc.right = 45; sc.top = 45; sc.bottom = -45; sc.near = 1; sc.far = 3000;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sun = sun;
  }

  // ---------------- 조명 일관성 공개 메서드 ----------------
  // 조명 모듈 값을 받아 안개·연무·구름·지면·바다 유니폼을 한 번에 맞춘다
  setAtmosphere(light) {
    const L = light || LIGHT || {};
    if (L.skyHorizonAnti) {
      this.hazeCool.copy(L.skyHorizonAnti);
      this.fogColor.copy(L.skyHorizonAnti);
    }
    if (L.skyHorizonSun) this.hazeWarm.copy(L.skyHorizonSun);
    if (this.hemi) this.hemi.intensity = 0;
    if (this.terrainUniforms) {
      if (this.terrainUniforms.uSunDirT) this.terrainUniforms.uSunDirT.value.copy(this.sunDir);
      if (this.sunDir && this.terrainUniforms.uSunColor) this.terrainUniforms.uSunColor.value.copy(this.sun.color);
    }
    if (this.waterUniforms) {
      if (this.waterUniforms.uSunDirW) this.waterUniforms.uSunDirW.value.copy(this.sunDir);
      if (this.waterUniforms.uHazeCool) this.waterUniforms.uHazeCool.value = this.hazeCool;
      if (this.waterUniforms.uHazeWarm) this.waterUniforms.uHazeWarm.value = this.hazeWarm;
      if (this.waterUniforms.uSunColor) this.waterUniforms.uSunColor.value.copy(this.sun.color);
    }
    // 구름 체계에 안개색을 넘기고 조명을 맞춘다 (상면 휘도 0.6에서 0.8 정규화는 체계 담당)
    if (this.clouds) this.clouds.fogColor.copy(this.fogColor);
    if (this.clouds) this.clouds.sunDir.copy(this.sunDir);
    if (this.clouds) this.clouds.setAtmosphere(light);
  }

  // 식생 그리기 거리와 그림자 해상도를 바꾼다
  setQuality(key) {
    this._quality = key;
    if (this.clouds) this.clouds.setQuality(key);
    // 나무 인스턴스 가시 거리: 품질마다 타일 숲을 끄는 거리를 크게 벌려 그리기 부담을 줄인다
    if (key === 'ultra') {
      this._vegFar = 22000; this._broadFar = 19000; this._staticSize = 4096;
    } else if (key === 'high') {
      this._vegFar = 16000; this._broadFar = 14000; this._staticSize = 2048;
    } else if (key === 'low') {
      this._vegFar = 8000; this._broadFar = 7000; this._staticSize = 2048;
    } else {
      this._vegFar = 12000; this._broadFar = 10000; this._staticSize = 2048;
    }
  }

  // 공항 바닥 재질에 정적 그림자 피씨에프를 덧씌운다 (지형과 같은 지도 공유)
  _attachPaveShadow(mat) {
    const prev = mat.onBeforeCompile;
    mat.onBeforeCompile = (sh) => {
      if (prev) prev.call(mat, sh);
      // Object.assign 은 대상이 null/undefined 면 TypeError 를 던진다 (uniforms 없는 재질 방어)
      if (!sh || !sh.uniforms) return;
      Object.assign(sh.uniforms, this.apronUniforms, this.hazeUniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vPaveW;\nvarying vec4 vPaveS;\nuniform mat4 uStaticMatrix;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPaveW = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\nvPaveS = uStaticMatrix * vec4( vPaveW, 1.0 );');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vPaveW;\nvarying vec4 vPaveS;\nuniform sampler2D uStaticShadow;\nuniform float uUseStaticShadow;\nuniform float uStaticTexel;\nuniform vec2 uDynCenter;\nuniform float uDynHalf;')
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          if ( uUseStaticShadow > 0.5 ) {
            vec3 sP = vPaveS.xyz / vPaveS.w;
            float inDyn = step( abs( vPaveW.x - uDynCenter.x ), uDynHalf ) * step( abs( vPaveW.z - uDynCenter.y ), uDynHalf );
            if ( inDyn < 0.5 && sP.z > 0.0 && sP.z < 1.0 && abs( sP.x - 0.5 ) < 0.5 && abs( sP.y - 0.5 ) < 0.5 ) {
              float sSum = 0.0;
              for ( int sIx = -1; sIx <= 1; sIx++ ) {
                for ( int sIy = -1; sIy <= 1; sIy++ ) {
                  vec2 sUv = sP.xy + vec2( float( sIx ), float( sIy ) ) * uStaticTexel;
                  float sD = unpackRGBAToDepth( texture2D( uStaticShadow, sUv ) );
                  sSum += step( sP.z - 0.00025, sD );
                }
              }
              float statLit = mix( 1.0, sSum / 9.0, 0.85 );
              reflectedLight.directDiffuse *= statLit;
              reflectedLight.directSpecular *= statLit;
            }
          }`);
    };
    mat.customProgramCacheKey = () => mat.uuid;
  }

  // 기지 주변 도로망을 만든다(기지에서 두 도시와 해안으로, 64조각 이하)
  _buildRoads() {
    const segs = [];
    const pushLine = (x0, z0, x1, z1) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      const n = Math.max(1, Math.min(24, Math.ceil(len / 1000)));
      for (let i = 0; i < n && segs.length < 64; i++) {
        const t0 = i / n, t1 = (i + 1) / n;
        segs.push([lerp(x0, x1, t0), lerp(z0, z1, t0), lerp(x0, x1, t1), lerp(z0, z1, t1)]);
      }
    };
    pushLine(250, 900, -6500, 5200);    // 기지에서 남서쪽 도시로
    pushLine(250, 900, 9000, 9000);     // 기지에서 북동쪽 도시로
    // 해안 도로는 육지이면서 낮은 곳만 골라 잇는다
    let prev = null;
    for (let a = 0; a < Math.PI * 2 && segs.length < 64; a += Math.PI / 28) {
      const x = 250 + Math.cos(a) * 26000, z = Math.sin(a) * 26000;
      const h = this.terrainHeight(x, z);
      const cur = (h > 3 && h < 400) ? [x, z] : null;
      if (prev && cur) pushLine(prev[0], prev[1], cur[0], cur[1]);
      if (cur) prev = cur; else prev = null;
    }
    const arr = [];
    for (let i = 0; i < 64; i++) {
      const s = segs[Math.min(i, Math.max(segs.length - 1, 0))] || [0, 0, 0, 0];
      arr.push(new THREE.Vector4(s[0], s[1], s[2], s[3]));
    }
    this.roadSegs = segs;
    this.roadUniforms = { uRoad: { value: arr } };
  }

  // 태양 방향 정사영 카메라로 기지 반경 2.5킬로미터 그림자를 한 번 구워 둔다
  // 로그 깊이 버퍼와는 독립된 컬러 렌더 타깃이라 깊이 충돌이 없다
  bakeStaticShadows(extraObjects = []) {
    const S = (this._staticSize >= 4096) ? 4096 : 2048;
    const cx = 250, cz = 0, half = 2500;
    const sd = this.sunDir;
    const lightCam = new THREE.OrthographicCamera(-half, half, half, -half, 1000, 12000);
    lightCam.position.set(cx + sd.x * 6000, sd.y * 6000 + 30, cz + sd.z * 6000);
    lightCam.up.set(0, 1, 0);
    lightCam.lookAt(cx, 30, cz);
    lightCam.updateMatrixWorld(true);
    const rt = new THREE.WebGLRenderTarget(S, S, { depthBuffer: true, stencilBuffer: false });
    rt.texture.minFilter = THREE.NearestFilter;
    rt.texture.magFilter = THREE.NearestFilter;
    rt.texture.generateMipmaps = false;
    const depthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    const prevOverride = this.scene.overrideMaterial;
    const prevTarget = this.renderer.getRenderTarget();
    const hidden = [];
    const cloudMeshes = this.clouds ? [this.clouds.cloudMesh, this.clouds.cirrusMesh] : [];
    for (const o of [this.skyMesh, this.sky, this.water, ...cloudMeshes]) {
      if (o && o.visible) { o.visible = false; hidden.push(o); }
    }
    const added = [];
    for (const o of extraObjects) { if (o && o.isObject3D && o.parent !== this.scene) { this.scene.add(o); added.push(o); } }
    this.scene.updateMatrixWorld(true);
    this.scene.overrideMaterial = depthMat;
    this.renderer.setRenderTarget(rt);
    this.renderer.render(this.scene, lightCam);
    this.renderer.setRenderTarget(prevTarget);
    this.scene.overrideMaterial = prevOverride;
    for (const o of hidden) o.visible = true;
    for (const o of added) this.scene.remove(o);
    const bias = new THREE.Matrix4().set(0.5, 0.0, 0.0, 0.5, 0.0, 0.5, 0.0, 0.5, 0.0, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0, 1.0);
    const projRaw = new THREE.Matrix4().multiplyMatrices(lightCam.projectionMatrix, lightCam.matrixWorldInverse);
    const proj = new THREE.Matrix4().multiplyMatrices(bias, projRaw);
    this.staticShadow = { tex: rt.texture, rt, matrix: proj, center: new THREE.Vector2(cx, cz), half, size: S };
    if (this.terrainUniforms) {
      this.terrainUniforms.uStaticShadow.value = rt.texture;
      this.terrainUniforms.uStaticMatrix.value = proj;
      this.terrainUniforms.uUseStaticShadow.value = 1;
      this.terrainUniforms.uStaticTexel.value = 1.0 / S;
    }
    if (this.apronUniforms) {
      this.apronUniforms.uStaticShadow.value = rt.texture;
      this.apronUniforms.uStaticMatrix.value = proj;
      this.apronUniforms.uUseStaticShadow.value = 1;
      this.apronUniforms.uStaticTexel.value = 1.0 / S;
    }
    return this.staticShadow;
  }

  // ---------------- 지형 메시 ----------------
  _buildTerrain() {
    runSync(this._buildTerrainGen());
  }

  *_buildTerrainGen() {
    const W = N + 1, count = W * W;
    const pos = new Float32Array(count * 3), uv = new Float32Array(count * 2);
    for (let j = 0; j < W; j++) {
      for (let i = 0; i < W; i++) {
        const k = j * W + i;
        pos[k * 3] = -HALF + i * CELL;
        pos[k * 3 + 1] = this.heights[k];   // 물리 조회값과 동일한 격자 높이
        pos[k * 3 + 2] = -HALF + j * CELL;
        uv[k * 2] = pos[k * 3] / 350;
        uv[k * 2 + 1] = pos[k * 3 + 2] / 350;
      }
      if ((j & 63) === 63) yield 0.02 * (j / W);
    }
    yield 0.02;
    const idx = new Uint32Array(N * N * 6);
    let p = 0;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * W + i, b = (j + 1) * W + i, c = (j + 1) * W + i + 1, d = j * W + i + 1;
        idx[p++] = a; idx[p++] = b; idx[p++] = d;
        idx[p++] = b; idx[p++] = c; idx[p++] = d;
      }
      if ((j & 127) === 127) yield 0.02 + 0.04 * (j / N);
    }
    yield 0.06;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    yield 0.08;

    this._initGroundPalette();
    const shade = yield* this._bakeShadeGen();
    geo.setAttribute('shade', new THREE.BufferAttribute(shade, 2));

    // 위성사진급 알베도 텍스처 (정점 색 대신 사용 → 위에서 본 경계 계단 제거)
    const albTex = yield* this._bakeAlbedoGen();

    const detail = yield* this._detailMapsGen();
    const mat = new THREE.MeshStandardMaterial({ map: detail.map, roughness: 1.0, metalness: 0 });
    this.terrainUniforms = {
      uTimeC: { value: 0 }, uCloudAmt: { value: 0.7 },
      uNormalDetail: { value: detail.normal }, uAlbedo: { value: albTex },
      uMatMask: { value: this.matMaskTex },
      uSunDirT: { value: this.sunDir }, uSunColor: { value: this.sun.color },
      uHazeCool: { value: this.hazeCool }, uHazeWarm: { value: this.hazeWarm },
      uRoad: this.roadUniforms.uRoad,
      uStaticShadow: { value: null }, uStaticMatrix: { value: new THREE.Matrix4() },
      uUseStaticShadow: { value: 0 }, uStaticTexel: { value: 1 / 2048 },
      uDynCenter: { value: this._dynCenter }, uDynHalf: { value: 45 },
      uCloudShadow: { value: null }, uCloudShadowXform: { value: new THREE.Vector4(0, 0, 0, 1200) },
    };
    mat.onBeforeCompile = (sh) => {
      if (!sh || !sh.uniforms) return;
      Object.assign(sh.uniforms, this.terrainUniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 shade;\nvarying vec2 vShade;\nvarying vec3 vWXZ;\nvarying vec3 vWNormal;\nvarying vec4 vStaticCoord;\nuniform mat4 uStaticMatrix;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vShade = shade;
          vWXZ = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
          vStaticCoord = uStaticMatrix * vec4( vWXZ, 1.0 );
          {
            vec3 wob = mat3( modelMatrix ) * objectNormal + vec3( 0.0, 0.0, 1e-5 );
            vWNormal = wob / max( length( wob ), 1e-4 );
          }`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec2 vShade; varying vec3 vWXZ; varying vec3 vWNormal;
          uniform sampler2D uNormalDetail; uniform sampler2D uAlbedo;
          uniform float uTimeC; uniform float uCloudAmt;
          uniform vec3 uSunDirT;
          float twHash12( vec2 q ) {
            vec3 q3 = fract( vec3( q.xyx ) * 0.1031 );
            q3 += dot( q3, q3.yzx + 33.33 );
            return fract( ( q3.x + q3.y ) * q3.z );
          }
          float twNoise( vec2 q ) {
            vec2 iq = floor( q ), fq = fract( q );
            vec2 w = fq * fq * ( 3.0 - 2.0 * fq );
            float a = twHash12( mod( iq, 4096.0 ) );
            float b = twHash12( mod( iq + vec2( 1.0, 0.0 ), 4096.0 ) );
            float cc = twHash12( mod( iq + vec2( 0.0, 1.0 ), 4096.0 ) );
            float d = twHash12( mod( iq + vec2( 1.0, 1.0 ), 4096.0 ) );
            return mix( mix( a, b, w.x ), mix( cc, d, w.x ), w.y );
          }
          varying vec4 vStaticCoord;
          uniform sampler2D uMatMask;
          uniform vec3 uSunColor;
          uniform vec4 uRoad[ 64 ];
          uniform sampler2D uStaticShadow;
          uniform float uUseStaticShadow;
          uniform float uStaticTexel;
          uniform vec2 uDynCenter;
          uniform float uDynHalf;
          uniform sampler2D uCloudShadow;
          uniform vec4 uCloudShadowXform;
          float gRoughT = 0.95;
          vec2 roadNear( vec2 p, vec4 s ) {
            vec2 pa = p - s.xy;
            vec2 ba = s.zw - s.xy;
            float bl = max( dot( ba, ba ), 1e-4 );
            float h = clamp( dot( pa, ba ) / bl, 0.0, 1.0 );
            return vec2( length( pa - ba * h ), h * sqrt( bl ) );
          }
          float twHashCell( vec2 q ) {
            vec3 q3 = fract( vec3( q.xyx ) * 0.1031 );
            q3 += dot( q3, q3.yzx + 33.33 );
            return fract( ( q3.x + q3.y ) * q3.z );
          }
          float twFbm4( vec2 q ) {
            float s = 0.0;
            float a = 0.5;
            vec2 p = q;
            for ( int i = 0; i < 4; i++ ) {
              s += a * twNoise( p );
              p = p * 2.03 + 17.3;
              a *= 0.5;
            }
            return s;
          }`)
        // 다중 스케일 디테일과 경사면 층리 표현: 반복 무늬를 깨고 암벽 질감을 살린다
        .replace('#include <map_fragment>', `
          #ifdef USE_MAP
            // 굽기 마스크 안내 + 월드 좌표 절차 재질 (1024 굽기 텍셀 뭉개짐을 셰이더가 덮는다)
            vec2 auv = vWXZ.xz / 120000.0 + 0.5;
            vec2 wob = vec2( twNoise( auv * 640.0 ), twNoise( auv * 640.0 + 13.7 ) ) - 0.5;
            vec4 albT = texture2D( uAlbedo, auv + wob * 0.001 );
            vec3 alb = albT.rgb;
            float farmBaked = albT.a;
            vec4 mMask = texture2D( uMatMask, auv + wob * 0.001 );
            // 픽셀 풋프린트(fp)와 시선 거리(distV): 원거리 픽셀은 근거리 고주파 옥타브를 통째로 건너뛴다
            float fp = length( fwidth( vWXZ.xz ) );
            float distV = length( vViewPosition );
            float w12 = 1.0 - smoothstep( 0.5, 2.0, fp );
            float w48 = 1.0 - smoothstep( 0.08, 0.4, fp );
            float w3 = 1.0 - smoothstep( 2.0, 8.0, fp );
            float n07 = twFbm4( vWXZ.xz * 0.0007 );
            // 가중치가 0이 되는 풋프린트에서는 잡음 계산 자체를 하지 않는다 (원거리 픽셀 ALU 절감)
            float n3 = 0.0;
            if ( w3 > 0.001 ) n3 = ( twNoise( vWXZ.xz * 0.02 ) * 0.6 + twNoise( vWXZ.xz * 0.05 + 3.1 ) * 0.4 ) * w3;
            float n12 = 0.0;
            if ( w12 > 0.001 ) n12 = ( twNoise( vWXZ.xz * 0.09 ) * 0.6 + twNoise( vWXZ.xz * 0.21 + 7.7 ) * 0.4 ) * w12;
            float n48 = 0.0;
            if ( w48 > 0.001 ) n48 = ( twNoise( vWXZ.xz * 0.7 ) * 0.6 + twNoise( vWXZ.xz * 1.7 + 1.3 ) * 0.4 ) * w48;
            float terrN = n07 * 1.4 + n3 * 0.5 + n12 * 0.22 + n48 * 0.1;
            // 여섯 재질 바탕색 (리니어)
            vec3 grassA = vec3( 0.075, 0.105, 0.030 ) * ( 0.8 + 0.4 * terrN );
            vec3 grassB = vec3( 0.105, 0.115, 0.038 ) * ( 0.8 + 0.8 * max( n3, 0.0 ) );
            vec3 dryGrass = vec3( 0.185, 0.155, 0.075 ) * ( 0.85 + 0.3 * n07 );
            vec3 soilC = vec3( 0.115, 0.082, 0.050 ) * ( 0.85 + 0.6 * max( n12, 0.0 ) );
            vec3 rockC = vec3( 0.135, 0.125, 0.110 ) * ( 0.85 + 0.6 * max( n3, 0.0 ) );
            vec3 sandC = vec3( 0.280, 0.240, 0.165 ) * ( 0.9 + 0.2 * n07 );
            vec3 snowC = vec3( 0.820, 0.860, 0.900 );
            // 높이 혼합 가중치
            vec3 wnxH0 = vWNormal / max( length( vWNormal ), 1e-4 );
            float slopeH = clamp( 1.0 - wnxH0.y, 0.0, 1.0 );
            float hH = vWXZ.y;
            float wGrass = ( 1.0 - smoothstep( 0.18, 0.32, slopeH ) ) * ( 1.0 - smoothstep( 900.0, 1400.0, hH ) );
            float wDry = ( 1.0 - smoothstep( 0.15, 0.3, slopeH ) ) * smoothstep( 250.0, 600.0, hH ) * ( 1.0 - smoothstep( 900.0, 1300.0, hH ) );
            float wSoil = ( 1.0 - smoothstep( 0.2, 0.35, slopeH ) ) * ( 1.0 - smoothstep( 3.0, 8.0, hH ) ) * 0.7;
            float wRockM = max( mMask.g, max( smoothstep( 0.28, 0.5, slopeH ), smoothstep( 1300.0, 1900.0, hH ) ) );
            float wSand = ( 1.0 - smoothstep( 2.0, 5.0, hH ) ) * ( 1.0 - smoothstep( 0.1, 0.2, slopeH ) );
            float wSnow = mMask.b * 0.7 + smoothstep( 1950.0, 2250.0, hH ) * 0.6;
            float wForest = mMask.r;
            grassA *= 1.0 - wForest * 0.35;
            grassB *= 1.0 - wForest * 0.35;
            float wSum = max( wGrass + wDry + wSoil + wRockM + wSand + wSnow + wForest * 0.5 + 1e-4, 1e-4 );
            vec3 terrC = ( grassA * ( wGrass * 0.6 ) + grassB * ( wGrass * 0.4 ) + grassB * ( wForest * 0.5 ) + dryGrass * wDry + soilC * wSoil + rockC * wRockM + sandC * ( wSand + mMask.a * 0.4 ) + snowC * wSnow ) / wSum;
            // 굽기 알베도와 섞어 위성 질감 유지
            terrC = mix( terrC, alb * ( 0.7 + 0.6 * terrN ), 0.45 );
            // 재질별 거칠기 (풀 0.95, 토양 0.9, 암석 0.75, 모래 0.9, 눈 0.55, 젖은 모래 0.4)
            gRoughT = clamp( ( 0.95 * ( wGrass + wDry + wForest * 0.5 ) + 0.9 * wSoil + 0.75 * wRockM + 0.9 * wSand + 0.55 * wSnow ) / wSum, 0.35, 1.0 );
            gRoughT = mix( gRoughT, 0.4, clamp( mMask.a, 0.0, 1.0 ) * 0.7 );
            // 밭 구획 절차 생성 (산울타리·흙길·쟁기 고랑·작물 변주)
            // 원거리(fp 12 m 초과, 대략 15 km 밖)는 굽기 알베도만 쓰고 이 블록 전체를 건너뛴다.
            {
              float farmM = clamp( farmBaked, 0.0, 1.0 );
              if ( farmM > 0.01 && hH > 2.0 && hH < 320.0 && fp < 12.0 ) {
                vec2 fuv = vWXZ.xz / vec2( 220.0, 170.0 );
                vec2 fcell = floor( fuv );
                vec2 ff = fract( fuv );
                float fh = twHashCell( fcell * 1.7 + 3.0 );
                float fh2 = twHashCell( fcell * 3.1 + 11.0 );
                vec3 cropA = vec3( 0.180, 0.150, 0.060 );
                vec3 cropB = vec3( 0.090, 0.120, 0.045 );
                vec3 cropC = mix( cropA, cropB, fh );
                // 쟁기 고랑(0.8~1.5 m)은 아주 가까운 픽셀에서만 그린다
                float fur = 0.0;
                if ( fp < 2.0 ) {
                  vec2 fdir = vec2( cos( fh * 6.2831 ), sin( fh * 6.2831 ) );
                  float furrowW = mix( 0.8, 1.5, fh2 );
                  fur = sin( dot( vWXZ.xz, fdir ) * 6.2831 / furrowW );
                }
                cropC *= 0.85 + 0.6 * max( n12, 0.0 ) + fur * 0.04;
                terrC = mix( terrC, cropC, farmM * 0.85 );
                terrC *= 1.0 + fur * 0.05 * farmM;
                // 산울타리·흙길(2~6 m 폭)도 풋프린트가 작을 때만 계산한다
                if ( fp < 3.0 ) {
                  vec2 e = min( ff, 1.0 - ff ) * vec2( 220.0, 170.0 );
                  float hedge = 1.0 - smoothstep( 2.0, 6.0, min( e.x, e.y ) );
                  terrC *= 1.0 - hedge * 0.35 * farmM;
                  float dirt = ( 1.0 - smoothstep( 1.0, 3.5, min( e.x, e.y ) ) ) * ( 1.0 - hedge );
                  terrC = mix( terrC, soilC * 1.1, clamp( dirt, 0.0, 1.0 ) * farmM * 0.8 );
                }
              }
            }
            // 도로 네트워크 (7미터 아스팔트 + 중앙선 + 갓길, 8킬로미터 밖 조기 탈출)
            if ( distV < 8000.0 && hH > 1.0 ) {
              float rd = 100000.0;
              float rdAlong = 0.0;
              for ( int i = 0; i < 64; i++ ) {
                vec4 s = uRoad[ i ];
                vec2 bb = s.zw - s.xy;
                if ( dot( bb, bb ) < 1.0 ) continue;
                vec2 rn = roadNear( vWXZ.xz, s );
                if ( rn.x < rd ) { rd = rn.x; rdAlong = rn.y; }
              }
              float asphalt = 1.0 - smoothstep( 3.0, 3.5, rd );
              if ( asphalt > 0.001 ) {
                vec3 aspC = vec3( 0.055, 0.056, 0.058 ) * ( 0.9 + 0.4 * max( n48, 0.0 ) );
                terrC = mix( terrC, aspC, asphalt * 0.92 );
                float dash = step( fract( rdAlong / 12.0 ), 0.55 );
                float centerLn = ( 1.0 - smoothstep( 0.12, 0.25, rd ) ) * dash;
                terrC = mix( terrC, vec3( 0.55, 0.48, 0.20 ), clamp( centerLn, 0.0, 1.0 ) * asphalt );
                gRoughT = mix( gRoughT, 0.9, asphalt );
              }
              float shoulder = ( 1.0 - smoothstep( 3.5, 5.0, rd ) ) * ( 1.0 - asphalt );
              if ( shoulder > 0.001 ) {
                terrC = mix( terrC, vec3( 0.16, 0.15, 0.13 ), shoulder * 0.7 );
              }
            }
            diffuseColor.rgb = terrC;
            // 경사면 층리: 가파른 비탈에서 녹색이 늘어지지 않게 회갈색 암벽 띠로 덮는다
            {
              vec3 wnx = vWNormal / max( length( vWNormal ), 1e-4 );
              float slopeW = clamp( 1.0 - wnx.y, 0.0, 1.0 );
              float rockM = smoothstep( 0.28, 0.5, slopeW );
              // 층리 잡음도 풋프린트가 큰 원거리에서는 생략한다 (줄무늬 결만 남긴다)
              float strataN = 0.5;
              float strataAux = 1.5;
              if ( fp < 24.0 ) {
                strataN = twNoise( vec2( vWXZ.y * 0.05, dot( vWXZ.xz, vec2( 0.0011, 0.0009 ) ) * 40.0 ) );
                strataAux = twNoise( vWXZ.xz * 0.004 ) * 3.0;
              }
              float strata = sin( vWXZ.y * 0.16 + strataN * 5.0 + strataAux );
              vec3 rockHi = vec3( 0.42, 0.39, 0.35 );
              vec3 rockLo = vec3( 0.22, 0.21, 0.20 );
              vec3 strataC = mix( rockLo, rockHi, 0.5 + 0.5 * strata );
              float lumA = dot( diffuseColor.rgb, vec3( 0.333 ) );
              float grayA = clamp( 1.0 - abs( diffuseColor.rgb.r - diffuseColor.rgb.g ) * 5.0, 0.0, 1.0 );
              float cliffM = rockM * clamp( smoothstep( 0.1, 0.3, lumA ) * 0.5 + grayA * 0.3 + 0.45, 0.0, 1.0 );
              diffuseColor.rgb = mix( diffuseColor.rgb, strataC * ( 0.85 + 0.3 * strataN ), clamp( cliffM, 0.0, 1.0 ) );
            }
            // 디테일 텍스처: 근거리 두 장(0.5·7.3배 타일)은 4.5 km 안에서만 읽는다
            float tA = 0.0;
            float tB = 0.0;
            if ( distV < 4500.0 ) {
              tA = texture2D( map, vMapUv ).r;
              tB = texture2D( map, vMapUv * 7.31 + 0.17 ).r;
            }
            float tC = texture2D( map, vMapUv * 0.071 ).r;
            float tD = texture2D( map, vMapUv * 0.0093 + 0.43 ).r;
            float nearW = 1.0 - smoothstep( 500.0, 4500.0, distV );
            float midW = 1.0 - smoothstep( 4000.0, 30000.0, distV );
            float det = mix( tC, tA * 0.5 + tB * 0.5, nearW );
            diffuseColor.rgb *= ( 0.62 + 0.76 * det * ( 0.5 + 0.5 * midW ) + 0.28 * ( 1.0 - midW ) );
            diffuseColor.rgb *= ( 0.8 + 0.4 * tC * midW + 0.2 * ( 1.0 - midW ) );
            diffuseColor.rgb *= ( 0.85 + 0.3 * tD );
          #endif`)
        // 바다 아래로 삐져나온 지형 면을 미리 잘라내 깊이 싸움을 막는다
        .replace('void main() {', 'void main() {\n if ( vWXZ.y < -6.0 ) discard;')
        // 재질별 거칠기 (풀·암석·모래·눈·젖은 모래)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = clamp( gRoughT, 0.05, 1.0 );`)
        // 근거리 노멀 디테일과 절벽 층리 범프 (거리 따라 페이드, 0길이 방어 포함)
        .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
          {
            float distN = length( vViewPosition );
            float nW = 1.0 - smoothstep( 60.0, 3000.0, distN );
            if ( nW > 0.001 ) {
              vec3 dnA = texture2D( uNormalDetail, vMapUv * 3.7 ).xyz * 2.0 - 1.0;
              vec3 dnB = texture2D( uNormalDetail, vMapUv * 0.83 + 0.37 ).xyz * 2.0 - 1.0;
              vec3 dnC = texture2D( uNormalDetail, vMapUv * 11.0 + 0.61 ).xyz * 2.0 - 1.0;
              float midW = 1.0 - smoothstep( 200.0, 3000.0, distN );
              vec3 wnx2 = vWNormal / max( length( vWNormal ), 1e-4 );
              float slopeN = clamp( 1.0 - wnx2.y, 0.0, 1.0 );
              float cliffN = smoothstep( 0.3, 0.55, slopeN );
              // 해안선 자갈 띠와 고산 능선의 미세 요철 마스크 (근거리에서만 계산)
              float coastN = ( 1.0 - smoothstep( 0.0, 55.0, abs( vWXZ.y - 2.0 ) ) ) * ( 1.0 - smoothstep( 1500.0, 3000.0, distN ) );
              float ridgeN = smoothstep( 1200.0, 2400.0, vWXZ.y ) * smoothstep( 0.18, 0.42, slopeN );
              // 층리 줄무늬 범프: 높이 방향 사인파로 암벽 결을 살린다
              float strataB = sin( vWXZ.y * 0.35 + twNoise( vWXZ.xz * 0.01 ) * 6.0 );
              vec3 bumpSum = vec3( dnA.x * 1.0 + dnB.x * 0.7 + dnC.x * 0.45 * midW, dnA.y * 1.0 + dnB.y * 0.7 + dnC.y * 0.45 * midW, 0.0 );
              bumpSum.xy += vec2( strataB * 0.55, twNoise( vec2( vWXZ.y * 0.08, dot( vWXZ.xz, vec2( 0.002, 0.001 ) ) ) ) - 0.5 ) * cliffN * 1.6;
              // 암벽·해안 자갈·고산 능선의 고주파 결을 조금 더한다 (저공 비행 질감 강화)
              vec3 dnD = texture2D( uNormalDetail, vMapUv * 27.0 + 0.33 ).xyz * 2.0 - 1.0;
              bumpSum.xy += dnD.xy * ( cliffN * 0.5 + ridgeN * 0.35 ) * midW;
              bumpSum.xy += vec2( twNoise( vWXZ.xz * 0.42 ) - 0.5, twNoise( vWXZ.xz * 0.42 + 5.7 ) - 0.5 ) * coastN * 1.1;
              vec3 nn = normal + bumpSum * ( nW * ( 1.0 + cliffN * 1.5 + coastN * 0.8 + ridgeN * 0.25 ) ) + vec3( 0.0, 0.0, 1e-5 );
              normal = nn / max( length( nn ), 1e-4 );
            }
          }`)
        // 베이크된 산 그림자와 지형 차폐, 구름 그림자 지도, 물리 기반 대기 원근
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          {
            // 구름 그림자 지도 투영: 밑면 고도에서 햇빛 방향으로 지면에 투영한다
            vec3 sunT = uSunDirT / max( length( uSunDirT ), 1e-4 );
            vec2 sunH = sunT.xz / max( length( sunT.xz ), 1e-4 );
            float tanEl = max( sunT.y, 0.0 ) / max( length( sunT.xz ), 1e-4 );
            vec2 projXZ = vWXZ.xz + sunH * ( uCloudShadowXform.w - vWXZ.y ) / max( tanEl, 0.15 );
            vec2 shadowUv = ( projXZ - uCloudShadowXform.xy ) * uCloudShadowXform.z;
            vec2 shadowUvC = clamp( shadowUv, 0.0, 1.0 );
            float inMap = step( 0.0, shadowUv.x ) * step( shadowUv.x, 1.0 ) * step( 0.0, shadowUv.y ) * step( shadowUv.y, 1.0 );
            vec4 shadowT = texture2D( uCloudShadow, shadowUvC );
            float cloudShadow = 1.0 - clamp( shadowT.r * 6.0, 0.0, 0.45 ) * clamp( shadowT.a * 2.5, 0.0, 1.0 ) * inMap;
            reflectedLight.directDiffuse *= vShade.x * cloudShadow;
            reflectedLight.indirectDiffuse *= vShade.y * mix( 1.0, cloudShadow, 0.5 );
          }
          {
            // 거리와 고도, 태양 방위에 따른 대기 원근 (먼 산맥의 겹겹 깊이감)
            vec3 toFrag = vWXZ - cameraPosition;
            float fragD = length( toFrag );
            vec3 viewDirT = toFrag / max( fragD, 1e-4 );
            vec3 sunT = uSunDirT / max( length( uSunDirT ), 1e-4 );
            float hF = exp( -max( cameraPosition.y, 0.0 ) * 0.00012 ) * exp( -max( vWXZ.y, 0.0 ) * 0.00008 );
            float od = max( fragD, 0.0 ) * 2.2e-5 * ( 0.4 + 0.6 * hF );
            float rayl = 1.0 - exp( -max( od, 0.0 ) );
            float sunCos = clamp( dot( viewDirT, sunT ), -1.0, 1.0 );
            float mieG = pow( max( sunCos * 0.5 + 0.5, 0.0 ), 6.0 );
            vec3 hazeT = mix( uHazeCool, uHazeWarm, clamp( mieG * 0.85 + pow( max( sunCos, 0.0 ), 3.0 ) * 0.35, 0.0, 1.0 ) );
            float apT = clamp( rayl, 0.0, 0.92 );
            reflectedLight.directDiffuse = mix( reflectedLight.directDiffuse, hazeT * 0.55, apT * 0.55 );
            reflectedLight.indirectDiffuse = mix( reflectedLight.indirectDiffuse, hazeT * 0.55, apT * 0.75 );
            // 태양 방향 지평선의 따뜻한 금빛 미 산란: 산맥과 해안선에 웅장한 공기 원근을 준다
            float horizonArm = 1.0 - smoothstep( 0.015, 0.32, abs( viewDirT.y ) );
            float sunFwd = pow( max( sunCos, 0.0 ), 7.0 );
            vec3 golden = min( uHazeWarm * ( apT * horizonArm * ( 0.07 + 0.18 * sunFwd ) ), uHazeWarm * 0.32 );
            // 에너지를 직접 섞지 않고 발광으로 대기빛을 더해 음영이 뜨지 않게 한다
            totalEmissiveRadiance += hazeT * ( apT * 0.28 + mieG * apT * 0.35 ) + golden;
          }
          // 정적 그림자 3x3 피씨에프 (동적 그림자 안쪽은 동적값 우선)
          if ( uUseStaticShadow > 0.5 ) {
            vec3 sP = vStaticCoord.xyz / vStaticCoord.w;
            float inDyn = step( abs( vWXZ.x - uDynCenter.x ), uDynHalf ) * step( abs( vWXZ.z - uDynCenter.y ), uDynHalf );
            if ( inDyn < 0.5 && sP.z > 0.0 && sP.z < 1.0 && abs( sP.x - 0.5 ) < 0.5 && abs( sP.y - 0.5 ) < 0.5 ) {
              float sSum = 0.0;
              for ( int sIx = -1; sIx <= 1; sIx++ ) {
                for ( int sIy = -1; sIy <= 1; sIy++ ) {
                  vec2 sUv = sP.xy + vec2( float( sIx ), float( sIy ) ) * uStaticTexel;
                  float sD = unpackRGBAToDepth( texture2D( uStaticShadow, sUv ) );
                  sSum += step( sP.z - 0.00025, sD );
                }
              }
              float statLit = mix( 1.0, sSum / 9.0, 0.85 );
              reflectedLight.directDiffuse *= statLit;
              reflectedLight.directSpecular *= statLit;
            }
          }`);
    };
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.terrain = mesh;
    this.terrainDetail = detail;
    this.scene.add(mesh);
    yield 1;
  }

  /** 지면 팔레트 (채도 낮춘 위성사진 톤: 올리브·갈색·회녹) */
  _initGroundPalette() {
    const srgb = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
    this._pal = {
      sand: srgb(0.6, 0.56, 0.42),
      grassA: srgb(0.3, 0.34, 0.16), grassB: srgb(0.36, 0.37, 0.2),
      meadow: srgb(0.38, 0.4, 0.22), dry: srgb(0.46, 0.44, 0.27),
      forest: srgb(0.2, 0.26, 0.14), riparian: srgb(0.17, 0.24, 0.12),
      rock: srgb(0.4, 0.37, 0.33), rock2: srgb(0.3, 0.29, 0.27),
      snow: srgb(0.93, 0.95, 0.98), seabed: srgb(0.22, 0.3, 0.28), scree: srgb(0.46, 0.42, 0.35),
      village: srgb(0.55, 0.54, 0.48),
      fields: [srgb(0.55, 0.47, 0.25), srgb(0.4, 0.44, 0.24), srgb(0.36, 0.3, 0.22), srgb(0.28, 0.33, 0.16), srgb(0.47, 0.43, 0.3), srgb(0.5, 0.42, 0.24)],
    };
  }

  /** 높이 격자 쌍선형 보간 (알베도 굽기용, 물리 조회와 별개) */
  _heightBilinear(x, z) {
    const fx = (x + HALF) / CELL, fz = (z + HALF) / CELL;
    const i = clamp(Math.floor(fx), 0, N - 1), j = clamp(Math.floor(fz), 0, N - 1);
    const u = clamp(fx - i, 0, 1), v = clamp(fz - j, 0, 1);
    const H = this.heights, W = N + 1;
    const a = H[j * W + i] * (1 - u) + H[j * W + i + 1] * u;
    const b = H[(j + 1) * W + i] * (1 - u) + H[(j + 1) * W + i + 1] * u;
    return a * (1 - v) + b * v;
  }

  /** 한 지점의 지면 색 (리니어). 밭·숲·마을·암설 경계는 smoothstep으로 섞는다 */
  _groundColor(x, z, c, tmp) {
    const P = this._pal;
    const M = this._mMask || (this._mMask = { forest: 0, rock: 0, snow: 0, wet: 0, farm: 0 });
    M.forest = 0; M.rock = 0; M.snow = 0; M.wet = 0; M.farm = 0;
    const h = this._heightBilinear(x, z);
    const e = 75;
    const hx = (this._heightBilinear(x + e, z) - this._heightBilinear(x - e, z)) / (2 * e);
    const hz = (this._heightBilinear(x, z + e) - this._heightBilinear(x, z - e)) / (2 * e);
    const slope = 1 - 1 / Math.sqrt(hx * hx + 1 + hz * hz);
    const n1 = nA(x * 0.0007, z * 0.0007), n2 = nD(x * 0.003, z * 0.003);
    const nMacro = nB(x * 0.00018 + 11, z * 0.00018 - 5);
    if (h < -1) c.copy(P.seabed).lerp(P.sand, clamp(1 + h / 40, 0, 1));
    else if (h < 2.5) { c.copy(P.sand); M.wet = 1; }   // 모래 띠는 얇게 (호숫가·해안선 바로 곁만)
    else {
      // 초지 바탕 + km 규모 습도 얼룩 (모래에서 풀밭으로 빠르게 전환)
      c.copy(P.sand).lerp(P.grassA, smoothstep(1.5, 4, h));
      c.lerp(P.grassB, (0.5 + 0.5 * n1) * smoothstep(2, 8, h));
      c.lerp(P.meadow, smoothstep(0.1, 0.55, nMacro) * 0.55 * smoothstep(700, 250, h));
      c.lerp(tmp.copy(P.grassB).multiplyScalar(0.8), smoothstep(-0.1, -0.5, nMacro) * 0.5);
      // 계곡·경사면을 따라 길게 이어지는 숲 (도메인 워핑 노이즈 + 경사·계곡 마스크)
      const H = this.heights, W = N + 1;
      const gx = Math.round((x + HALF) / CELL), gz = Math.round((z + HALF) / CELL);
      const gAt = (ii, jj) => H[clamp(jj, 0, N) * W + clamp(ii, 0, N)];
      const avgN = (gAt(gx + 3, gz) + gAt(gx - 3, gz) + gAt(gx, gz + 3) + gAt(gx, gz - 3)) * 0.25;
      const valley = clamp(avgN - h, 0, 400) / 160;
      const valleyM = clamp(valley, 0, 1) * smoothstep(900, 350, h) * smoothstep(15, 40, h);
      const ridge = clamp((h - avgN) / 120, 0, 1) * smoothstep(300, 600, h);   // 능선 밝은 건초지
      c.lerp(P.dry, ridge * 0.55 * smoothstep(1400, 900, h));
      const wx = x + 2200 * nB(x * 0.00035 + 3.1, z * 0.00035 - 1.7);
      const wz = z + 2200 * nB(x * 0.00035 - 8.4, z * 0.00035 + 5.2);
      const fBase = fbm(nB, wx * 0.0009, wz * 0.0009, 3);
      const slopeBelt = smoothstep(0.02, 0.1, slope) * (1 - smoothstep(0.5, 0.7, slope) * smoothstep(1200, 700, h));
      let forestAmt = Math.max(smoothstep(0.05, 0.4, fBase + 0.25 * smoothstep(0.03, 0.2, slope)) * Math.max(slopeBelt, 0.25 * smoothstep(500, 200, h)), valleyM * 0.9);
      c.lerp(P.forest, forestAmt * smoothstep(1400, 900, h));
      M.forest = clamp(forestAmt * smoothstep(1400, 900, h), 0, 1);
      if (valleyM > 0.2) {
        c.lerp(P.riparian, Math.min(1, valleyM) * 0.7 * smoothstep(1400, 900, h));
        M.forest = Math.max(M.forest, clamp(valleyM * 0.7 * smoothstep(1400, 900, h), 0, 1));
      }
      // 밭 모자이크 (지역마다 셀 크기·색이 다른 직사각형, 얇은 경계선)
      const reg = hash01((Math.floor(x / 4600) * 911) ^ (Math.floor(z / 4600) * 1327 + 7));
      const gw = reg < 0.5 ? 1200 : 2600, gh = reg < 0.5 ? 900 : 2000;
      const fu0 = x / gw + 0.3 * n2, fv0 = z / gh;
      const fx = Math.floor(fu0), fz = Math.floor(fv0);
      const fu = fu0 - fx, fv = fv0 - fz;
      const hash = hash01((fx * 73856093) ^ (fz * 19349663));
      const farm = smoothstep(280, 130, h) * smoothstep(0.09, 0.03, slope) * (1 - forestAmt) * smoothstep(0.15, -0.15, nMacro + 0.3 * n1);
      M.farm = clamp(farm, 0, 1);
      if (farm > 0.01) {
        tmp.copy(P.fields[Math.floor(hash * P.fields.length)]);
        const stripe = 0.93 + 0.07 * Math.sin((hash > 0.5 ? x : z) * 0.35);
        tmp.multiplyScalar(stripe);
        c.lerp(tmp, farm * 0.85);
        const edge = Math.min(Math.min(fu, 1 - fu) * gw, Math.min(fv, 1 - fv) * gh);
        const hedge = 1 - smoothstep(8, 25, edge);
        c.multiplyScalar(1 - hedge * 0.35 * farm);
      }
      // 마을 느낌 (2.3 km 셀 중 일부, 저지대)
      const vx = Math.floor(x / 2300), vz = Math.floor(z / 2300);
      const vhash = hash01((vx * 911) ^ (vz * 1327 + 7));
      if (vhash > 0.7 && h > 10 && h < 300 && slope < 0.06) {
        const speck = 0.5 + 0.5 * nD(x * 0.02, z * 0.02);
        c.lerp(P.village, 0.5 * speck * smoothstep(0.7, 0.82, vhash) * (1 - farm * 0.5));
      }
      // 암벽과 고산 너덜 지대 (경사면 층리가 살아있는 화강암과 현무암 자동 블렌딩)
      const rockBase = Math.max(smoothstep(0.28, 0.5, slope), smoothstep(1300, 1900, h + n2 * 260 + n1 * 120));
      M.rock = clamp(rockBase, 0, 1);
      M.wet = Math.max(M.wet, clamp(1 - smoothstep(2.5, 5, h), 0, 1) * 0.6);
      const strataBand = 0.5 + 0.5 * Math.sin(h * 0.045 + n1 * 6.0 + n2 * 3.0);
      tmp.copy(P.rock).lerp(P.rock2, clamp(strataBand * 0.7 + n2 * 0.3, 0, 1));
      // 층리마다 밝기를 달리해 켜켜이 쌓인 결을 살린다
      tmp.multiplyScalar(0.88 + 0.24 * strataBand);
      c.lerp(tmp, rockBase);
      c.lerp(P.scree, smoothstep(1500, 1900, h) * smoothstep(0.45, 0.25, slope) * 0.6);
      // 설선
      const snowAmt = smoothstep(1950, 2250, h + n1 * 260 + nMacro * 150) * smoothstep(0.7, 0.4, slope);
      M.snow = clamp(snowAmt, 0, 1);
      c.lerp(P.snow, snowAmt);
    }
    c.multiplyScalar(0.92 + 0.12 * n2);
    return c;
  }

  /** 매크로 알베도·마스크 텍스처 굽기 (1024 = 약 117 m/텍셀, 선형 밉맵으로 경계가 매끈) */
  _bakeAlbedo() {
    return runSync(this._bakeAlbedoGen());
  }

  *_bakeAlbedoGen() {
    // 1024×1024 = 104만 픽셀. 2048(419만 픽셀)보다 CPU 굽기가 4배 빠르고 VRAM 은 75% 줄어든다.
    // 0.7~48 m 고주파 디테일과 밭·도로는 지형 프래그먼트 셰이더가 월드 좌표로 직접 그리므로
    // 매크로 알베도는 이 해상도로 충분하고, LinearMipmapLinearFilter 가 원거리를 부드럽게 잇는다.
    const S = 1024;
    const data = new Uint8Array(S * S * 4);
    const mask = new Uint8Array(S * S * 4);
    const c = new THREE.Color(), tmp = new THREE.Color();
    for (let y = 0; y < S; y++) {
      const z = (y / (S - 1) - 0.5) * SIZE;
      for (let x = 0; x < S; x++) {
        this._groundColor((x / (S - 1) - 0.5) * SIZE, z, c, tmp);
        const i = (y * S + x) * 4;
        const M = this._mMask;
        data[i] = encC(c.r); data[i + 1] = encC(c.g); data[i + 2] = encC(c.b); data[i + 3] = encC(M.farm);
        mask[i] = Math.round(clamp(M.forest, 0, 1) * 255);
        mask[i + 1] = Math.round(clamp(M.rock, 0, 1) * 255);
        mask[i + 2] = Math.round(clamp(M.snow, 0, 1) * 255);
        mask[i + 3] = Math.round(clamp(M.wet, 0, 1) * 255);
      }
      if ((y & 15) === 15) yield 0.58 + 0.3 * (y / S);
    }
    yield 0.88;
    const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    // 재질 마스크(숲·암석·눈·젖음) 이차원 분포도: 셰이더 높이 혼합 안내용
    const mtex = new THREE.DataTexture(mask, S, S, THREE.RGBAFormat);
    mtex.colorSpace = THREE.NoColorSpace;
    mtex.magFilter = THREE.LinearFilter;
    mtex.minFilter = THREE.LinearMipmapLinearFilter;
    mtex.generateMipmaps = true;
    mtex.anisotropy = 4;
    mtex.needsUpdate = true;
    this.matMaskTex = mtex;
    yield 0.9;
    return tex;
  }

  /** 태양 방향 레이마칭으로 산 그림자를 굽고, 주변 높이와 비교해 계곡 차폐(AO)를 계산 */
  _bakeShade() {
    return runSync(this._bakeShadeGen());
  }

  *_bakeShadeGen() {
    const W = N + 1, H = this.heights, out = new Float32Array(W * W * 2);
    const sd = this.sunDir;
    // 수평 성분이 0에 수렴해도 나누기가 터지지 않게 바닥값으로 받친다
    const horiz = Math.max(Math.hypot(sd.x, sd.z), 1e-4);
    const tanE = sd.y / horiz, stepX = sd.x / horiz, stepZ = sd.z / horiz;
    const at = (i, j) => H[clamp(Math.round(j), 0, N) * W + clamp(Math.round(i), 0, N)];
    // 가변 걸음 거리 표: 근거리는 격자 한 칸씩 촘촘히(1~18칸), 그 뒤로는 1.15배씩 성겨지게 띄운다.
    // 걸음 수를 60에서 32로 줄여도 마지막 걸음이 127칸(약 19 km)까지 닿아 예전 도달 거리(120칸)를 덮는다.
    // 표를 미리 만들어 두면 픽셀마다 거듭제곱을 다시 계산하지 않는다.
    const STEPS = 32;
    const rayDist = new Float32Array(STEPS + 1);
    for (let k = 1; k <= STEPS; k++) rayDist[k] = k <= 18 ? k : 18 * Math.pow(1.15, k - 18);
    let done = 0;
    const total = (N + 1) * (N + 1);
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        const h0 = H[j * W + i];
        // 그림자: 태양 쪽으로 진행하며 지형이 광선 위로 솟는지 검사 (부드러운 반그림자)
        let vis = 1;
        if (h0 > -5) {
          for (let k = 1; k <= STEPS; k++) {
            const d = rayDist[k];
            const ray = h0 + d * CELL * tanE;
            if (ray > 3400) break;
            const th = at(i + stepX * d, j + stepZ * d);
            const occ = (th - ray) / (25 + d * 6);
            if (occ > -1) vis = Math.min(vis, clamp(-occ, 0, 1));
            if (vis <= 0) break;
          }
        }
        // 차폐: 반경 3셀 평균보다 낮으면 어둡게 (계곡), 높으면 밝게 (능선)
        let sum = 0;
        for (const [di, dj] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, 2], [2, -2], [-2, -2]]) sum += at(i + di, j + dj);
        const cav = (sum / 8 - h0) / 120;
        const ao = clamp(1 - cav * 0.9 - Math.max(cav, 0) * 0.35, 0.35, 1.2);
        const k2 = (j * W + i) * 2;
        out[k2] = 0.25 + 0.75 * vis;
        out[k2 + 1] = ao;
        done++;
        if ((done % 4000) === 0) yield 0.08 + 0.5 * (done / total);
      }
    }
    yield 0.58;
    return out;
  }

  /** 절차적 디테일 텍스처: albedo용 그레이 + 법선 디테일용 노멀맵 (둘 다 타일 경계 봉합) */
  _detailMaps() {
    return runSync(this._detailMapsGen());
  }

  *_detailMapsGen() {
    const s = 512, cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const g = cv.getContext('2d');
    const img = g.createImageData(s, s);
    const nf = makeNoise2D(5), nf2 = makeNoise2D(17);
    // 주기 경계를 맞춘 타일링 노이즈 (풀/덤불/흙 얼룩 느낌의 다옥타브)
    const f = (px, py) => 0.42 * nf(px * 0.025, py * 0.025) + 0.28 * nf(px * 0.07, py * 0.07) + 0.18 * nf2(px * 0.19, py * 0.19) + 0.12 * nf2(px * 0.5, py * 0.5);
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const a = f(x, y), b = f(x - s, y), cc = f(x, y - s), d = f(x - s, y - s);
        const u = x / s, v = y / s;
        const n = lerp(lerp(a, b, u), lerp(cc, d, u), v);
        const val = 128 + n * 150;
        const i = (y * s + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = clamp(val, 0, 255);
        img.data[i + 3] = 255;
      }
      if ((y & 63) === 63) yield 0.9 + 0.03 * (y / s);
    }
    g.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.NoColorSpace;
    t.anisotropy = 16;

    // 법선 디테일: 같은 방식의 높이장 → sobel식 법선 (타일 봉합)
    const cv2 = document.createElement('canvas');
    cv2.width = cv2.height = s;
    const g2 = cv2.getContext('2d');
    const img2 = g2.createImageData(s, s);
    const nf3 = makeNoise2D(23), nf4 = makeNoise2D(37);
    const h = (px, py) => 0.5 * nf3(px * 0.05, py * 0.05) + 0.3 * nf4(px * 0.13 + 7, py * 0.13) + 0.2 * nf3(px * 0.31, py * 0.31 + 3);
    const hs = new Float32Array(s * s);
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const a = h(x, y), b = h(x - s, y), cc = h(x, y - s), d = h(x - s, y - s);
        const u = x / s, v = y / s;
        hs[y * s + x] = lerp(lerp(a, b, u), lerp(cc, d, u), v);
      }
      if ((y & 63) === 63) yield 0.93 + 0.03 * (y / s);
    }
    const H = (x, y) => hs[(((y % s) + s) % s) * s + (((x % s) + s) % s)];
    const nv = new THREE.Vector3();
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const dx = H(x + 1, y) - H(x - 1, y), dy = H(x, y + 1) - H(x, y - 1);
        nv.set(-dx * 3.2, -dy * 3.2, 1).normalize();
        const i = (y * s + x) * 4;
        img2.data[i] = (nv.x * 0.5 + 0.5) * 255; img2.data[i + 1] = (nv.y * 0.5 + 0.5) * 255; img2.data[i + 2] = (nv.z * 0.5 + 0.5) * 255; img2.data[i + 3] = 255;
      }
      if ((y & 63) === 63) yield 0.96 + 0.03 * (y / s);
    }
    g2.putImageData(img2, 0, 0);
    const tn = new THREE.CanvasTexture(cv2);
    tn.wrapS = tn.wrapT = THREE.RepeatWrapping;
    tn.colorSpace = THREE.NoColorSpace;
    tn.anisotropy = 8;
    yield 0.99;
    return { map: t, normal: tn };
  }

  // ---------------- 바다 ----------------
  _buildWater() {
    runSync(this._buildWaterGen());
  }

  *_buildWaterGen() {
    // 파도 법선맵 (타일링 다옥타브 노이즈 → 법선)
    const s = 512, cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const g = cv.getContext('2d');
    const img = g.createImageData(s, s);
    const nf = makeNoise2D(99), nf2 = makeNoise2D(123);
    const hs = new Float32Array(s * s);
    const tw = (px, py) => 0.5 * nf(px * 0.03, py * 0.03) + 0.3 * nf2(px * 0.08 + 9, py * 0.08) + 0.2 * nf(px * 0.21, py * 0.21 + 5);
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const a = tw(x, y), b = tw(x - s, y), c = tw(x, y - s), d = tw(x - s, y - s);
        hs[y * s + x] = lerp(lerp(a, b, x / s), lerp(c, d, x / s), y / s);
      }
      if ((y & 63) === 63) yield 0.15 * (y / s);
    }
    yield 0.15;
    const H = (x, y) => hs[(((y % s) + s) % s) * s + (((x % s) + s) % s)];
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const dx = H(x + 1, y) - H(x - 1, y), dy = H(x, y + 1) - H(x, y - 1);
        const n = new THREE.Vector3(-dx * 6, -dy * 6, 1).normalize();
        const i = (y * s + x) * 4;
        img.data[i] = (n.x * 0.5 + 0.5) * 255; img.data[i + 1] = (n.y * 0.5 + 0.5) * 255; img.data[i + 2] = (n.z * 0.5 + 0.5) * 255; img.data[i + 3] = 255;
      }
      if ((y & 63) === 63) yield 0.15 + 0.15 * (y / s);
    }
    yield 0.3;
    g.putImageData(img, 0, 0);
    const nt = new THREE.CanvasTexture(cv);
    nt.wrapS = nt.wrapT = THREE.RepeatWrapping;
    nt.repeat.set(4000, 4000);
    nt.anisotropy = 16;
    // 수심 + 바다 여부 텍스처 (R=수심, G=바다). 바다는 가장자리에서 물로 이어지는 곳만이라 호수와 구분된다.
    const W = N + 1, dep = new Uint8Array(W * W * 2);
    const sea = new Uint8Array(W * W);
    const stack = [];
    for (let i = 0; i <= N; i++) {
      for (const [ii, jj] of [[i, 0], [i, N], [0, i], [N, i]]) {
        const k = jj * W + ii;
        if (!sea[k] && this.heights[k] <= 0.2) { sea[k] = 1; stack.push(k); }
      }
    }
    while (stack.length) {
      const k = stack.pop(), i = k % W, j = (k / W) | 0;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii > N || jj > N) continue;
        const k2 = jj * W + ii;
        if (!sea[k2] && this.heights[k2] <= 0.2) { sea[k2] = 1; stack.push(k2); }
      }
      if ((stack.length & 8191) === 0) yield 0.45;
    }
    yield 0.5;
    for (let k = 0; k < W * W; k++) {
      dep[k * 2] = clamp(-this.heights[k], 0, 255); dep[k * 2 + 1] = sea[k] * 255;
      if ((k & 131071) === 131071) yield 0.5 + 0.3 * (k / (W * W));
    }
    yield 0.8;
    const depTex = new THREE.DataTexture(dep, W, W, THREE.RGFormat, THREE.UnsignedByteType);
    depTex.unpackAlignment = 1;
    depTex.magFilter = depTex.minFilter = THREE.LinearFilter;
    depTex.needsUpdate = true;

    const mat = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.12, metalness: 0.0, ior: 1.333, normalMap: nt, normalScale: new THREE.Vector2(0.55, 0.55), transparent: true });
    this.waterUniforms = {
      uTime: { value: 0 }, uDepth: { value: depTex }, uSize: { value: SIZE },
      uSunDirW: { value: this.sunDir.clone() }, uSunColor: { value: this.sun.color },
      uHazeCool: { value: this.hazeCool }, uHazeWarm: { value: this.hazeWarm },
      uCloudAmtW: { value: 0.7 },
      uCloudShadow: { value: null }, uCloudShadowXform: { value: new THREE.Vector4(0, 0, 0, 1200) },
      SUN_E: { value: _FALLBACK_SUN_E }, SUN_ANG_RADIUS: { value: _FALLBACK_SUN_ANG }, GLINT_MAX: { value: _FALLBACK_GLINT_MAX },
    };
    mat.onBeforeCompile = (sh) => {
      if (!sh || !sh.uniforms) return;
      Object.assign(sh.uniforms, this.waterUniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vWPos;
          uniform float uTime;
          uniform sampler2D uDepth;
          uniform float uSize;
          uniform vec3 uSunDirW;
          uniform vec3 uSunColor;
          uniform float uCloudAmtW;
          uniform sampler2D uCloudShadow;
          uniform vec4 uCloudShadowXform;
          uniform float SUN_E;
          uniform float SUN_ANG_RADIUS;
          uniform float GLINT_MAX;
          float gSigma2W = 0.0286;
          float wtHash12( vec2 q ) {
            vec3 q3 = fract( vec3( q.xyx ) * 0.1031 );
            q3 += dot( q3, q3.yzx + 33.33 );
            return fract( ( q3.x + q3.y ) * q3.z );
          }
          float wtNoise( vec2 q ) {
            vec2 iq = floor( q ), fq = fract( q );
            vec2 w = fq * fq * ( 3.0 - 2.0 * fq );
            float a = wtHash12( mod( iq, 4096.0 ) );
            float b = wtHash12( mod( iq + vec2( 1.0, 0.0 ), 4096.0 ) );
            float cc = wtHash12( mod( iq + vec2( 0.0, 1.0 ), 4096.0 ) );
            float d = wtHash12( mod( iq + vec2( 1.0, 1.0 ), 4096.0 ) );
            return mix( mix( a, b, w.x ), mix( cc, d, w.x ), w.y );
          }
          // 다중 스케일 방향성 너울: 파고(x)와 해석적 기울기(yz)를 함께 돌려준다
          vec3 wtSwell( vec2 p, float t ) {
            vec3 acc = vec3( 0.0 );
            // 긴 너울 3겹 (파장 약 182 m / 105 m / 58 m), 방향을 조금씩 틀어 간섭 무늬를 만든다
            {
              vec2 d = vec2( 0.928, 0.372 );
              float k = 0.0345;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k );
              acc.x += 0.92 * sin( ph );
              acc.yz += d * ( 0.92 * k * cos( ph ) );
            }
            {
              vec2 d = vec2( -0.613, 0.790 );
              float k = 0.0598;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k ) + 1.7;
              acc.x += 0.48 * sin( ph );
              acc.yz += d * ( 0.48 * k * cos( ph ) );
            }
            {
              vec2 d = vec2( 0.309, -0.951 );
              float k = 0.1083;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k ) + 4.1;
              acc.x += 0.26 * sin( ph );
              acc.yz += d * ( 0.26 * k * cos( ph ) );
            }
            return acc;
          }
          // 미세 잔물결(모세파): 파장 15~40 cm, 원거리에서는 호출부에서 풋프린트로 감쇠한다
          vec2 wtRipple( vec2 p, float t ) {
            vec2 s = vec2( 0.0 );
            {
              vec2 d = vec2( 0.825, 0.565 );
              float k = 16.5;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k ) + 2.3;
              s += d * ( 0.00115 * k * cos( ph ) );
            }
            {
              vec2 d = vec2( -0.477, 0.879 );
              float k = 31.0;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k ) + 5.1;
              s += d * ( 0.00062 * k * cos( ph ) );
            }
            {
              vec2 d = vec2( 0.966, -0.259 );
              float k = 58.0;
              float ph = dot( p, d ) * k - t * sqrt( 9.81 * k ) + 0.7;
              s += d * ( 0.00034 * k * cos( ph ) );
            }
            return s;
          }
          vec2 gWaveSlope = vec2( 0.0 );`)
        .replace('#include <color_fragment>', `#include <color_fragment>
          vec2 dUv = vWPos.xz / uSize + 0.5;
          vec2 ds = ( dUv.x > 0.0 && dUv.x < 1.0 && dUv.y > 0.0 && dUv.y < 1.0 ) ? texture2D( uDepth, dUv ).rg : vec2( 1.0, 1.0 );
          float wDepth = ds.r * 255.0;
          float seaM = ds.g;
          vec3 toCamW = cameraPosition - vWPos;
          float camDistW = max( length( toCamW ), 1e-4 );
          vec3 viewW = toCamW / camDistW;
          // 시선이 낮을수록 물속 광경로가 길어져 더 깊고 짙게 보인다
          float grazeW = 1.0 - clamp( abs( viewW.y ), 0.0, 1.0 );
          float pathW = 1.0 + 2.4 * grazeW * grazeW;
          // Beer-Lambert 수색: 붉은빛이 먼저 사라져 얕은 곳은 에메랄드 청록, 깊은 곳은 짙은 네이비
          vec3 absorbW = vec3( 0.34, 0.075, 0.055 );
          vec3 transW = exp( -absorbW * max( wDepth, 0.0 ) * pathW );
          vec3 cLagoon = vec3( 0.032, 0.155, 0.140 );
          vec3 cShelf = vec3( 0.010, 0.070, 0.090 );
          vec3 cAbyss = vec3( 0.0030, 0.016, 0.038 );
          vec3 waterBody = mix( cAbyss, cShelf, clamp( transW.b, 0.0, 1.0 ) );
          waterBody = mix( waterBody, cLagoon, clamp( sqrt( max( transW.r, 0.0 ) ) * 0.85, 0.0, 1.0 ) );
          float wVar = wtNoise( vWPos.xz * 0.0016 ) * 0.6 + wtNoise( vWPos.xz * 0.00021 + 7.0 ) * 0.4;
          waterBody *= 0.86 + 0.28 * wVar;
          diffuseColor.rgb = waterBody;
          // 파도 마루 포말과 다중 스케일 너울 기울기 (12 km 밖은 기존 법선 지도에 맡긴다)
          float fpC = length( fwidth( vWPos.xz ) );
          if ( camDistW < 12000.0 ) {
            vec3 swellC = wtSwell( vWPos.xz, uTime );
            float nearFoam = ( 1.0 - smoothstep( 1500.0, 9000.0, camDistW ) ) * ( 1.0 - smoothstep( 0.2, 1.2, fpC ) );
            if ( nearFoam > 0.002 ) {
              vec2 fDir = vec2( 0.928, 0.372 );
              vec2 fPerp = vec2( -0.372, 0.928 );
              vec2 fUv = vec2( dot( vWPos.xz, fDir ) * 0.0065, dot( vWPos.xz, fPerp ) * 0.052 );
              float fN = wtNoise( fUv + vec2( uTime * 0.02, 0.0 ) ) * 0.65 + wtNoise( fUv * 2.7 + 9.3 ) * 0.35;
              float crestH = clamp( swellC.x / 1.9, -1.0, 1.0 );
              float crest = smoothstep( 0.30, 0.92, crestH * 0.8 + ( fN - 0.5 ) * 0.95 ) * seaM * nearFoam;
              diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.62, 0.72, 0.74 ), crest * 0.32 );
            }
            // 너울·잔물결 기울기 (뒤의 법선 단계에서 법선 지도와 합친다)
            vec2 rippleS = wtRipple( vWPos.xz, uTime ) * ( 1.0 - smoothstep( 0.02, 0.35, fpC ) );
            gWaveSlope = swellC.yz * 2.6 + rippleS * 1.8;
          }
          // 시간 흐름에 따라 밀려오는 해안선 거품대 (바다만, 호수 제외)
          float wDepthW = wDepth + ( wtNoise( vWPos.xz * 0.05 ) - 0.5 ) * 6.0 + sin( uTime * 0.7 + vWPos.x * 0.02 + vWPos.z * 0.017 ) * 0.8;
          float foamBand = ( 1.0 - smoothstep( 0.0, 3.5, wDepthW ) ) * seaM;
          // 거품대가 없는 깊은 바다에서는 잡음·사인 계산을 통째로 건너뛴다
          if ( foamBand > 0.001 ) {
            float foamWave = 0.5 + 0.5 * sin( uTime * 1.3 - wDepth * 2.2 + sin( vWPos.x * 0.004 + vWPos.z * 0.003 ) * 3.0 );
            float foamTex = 0.5 + 0.5 * sin( vWPos.x * 0.35 + vWPos.z * 0.31 + uTime * 0.8 ) * sin( vWPos.x * 0.13 - vWPos.z * 0.29 - uTime * 0.6 );
            float foamN = wtNoise( vWPos.xz * 0.11 + vec2( uTime * 0.12, -uTime * 0.09 ) ) * 0.6 + wtNoise( vWPos.xz * 0.031 - vec2( uTime * 0.05, uTime * 0.04 ) ) * 0.4;
            float foamEdge = smoothstep( 0.35, 0.8, foamN + foamWave * 0.35 );
            diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.82, 0.88, 0.89 ), foamBand * foamEdge * ( 0.25 + 0.45 * foamTex ) );
          }
          // 물가 가장자리 소프트 페이드: 수심 0에서 2 m에 걸쳐 나타나 다각형 모서리를 숨긴다
          diffuseColor.a = smoothstep( 0.0, 2.0, wDepthW );`)
        // 네 겹 파도 법선을 서로 다른 방향과 속도로 흘려 살아 움직이는 해수면 표현
        // 전개 전 템플릿에는 내부 문자열이 없으므로 토큰 바로 뒤에 삽입한다
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          {
            vec2 wflow1 = vNormalMapUv + vec2( uTime * 0.0045, uTime * 0.0027 );
            vec2 wflow2 = vNormalMapUv * 0.29 + vec2( -uTime * 0.0019, uTime * 0.0031 );
            vec2 wflow3 = vNormalMapUv * 0.041 + vec2( uTime * 0.0004, -uTime * 0.0005 );
            vec2 wflow4 = vNormalMapUv * 1.7 + vec2( uTime * 0.008, -uTime * 0.006 );
            vec3 wn1 = texture2D( normalMap, wflow1 ).xyz * 2.0 - 1.0;
            vec3 wn2 = texture2D( normalMap, wflow2 ).xyz * 2.0 - 1.0;
            vec3 wn3 = texture2D( normalMap, wflow3 ).xyz * 2.0 - 1.0;
            vec3 wn4 = texture2D( normalMap, wflow4 ).xyz * 2.0 - 1.0;
            float ripN = wtNoise( vWPos.xz * 0.35 + vec2( uTime * 0.25, -uTime * 0.2 ) ) - 0.5;
            float ripN2 = wtNoise( vWPos.xz * 0.09 - vec2( uTime * 0.11, uTime * 0.13 ) ) - 0.5;
            vec2 wSlope = wn1.xy + wn2.xy * 0.8 + wn3.xy * 1.2 + wn4.xy * 0.35 + vec2( ripN, ripN2 ) * 0.35 + gWaveSlope;
            // 픽셀 풋프린트 기반 원거리 진폭 감쇠 (에일리어싱 제거)
            float fpW = length( fwidth( vWPos.xz ) );
            float wAmp = 1.0 - smoothstep( 0.3, 3.0, fpW );
            float wDist = length( vWPos - cameraPosition );
            wAmp *= 1.0 - smoothstep( 2000.0, 12000.0, wDist );
            wSlope *= ( 0.12 + 0.88 * wAmp );
            wSlope *= normalScale;
            // 월드 파도 노멀을 뷰 공간으로 옮겨 규약에 맞게 반영한다
            vec3 wW0 = vec3( -wSlope.x, 1.0, -wSlope.y );
            vec3 wWN = wW0 / max( length( wW0 ), 1e-4 );
            vec3 wV0 = ( viewMatrix * vec4( wWN, 0.0 ) ).xyz;
            vec3 wVN = wV0 / max( length( wV0 ), 1e-4 );
            vec3 wMix = wVN * 0.75 + normal * 0.25 + vec3( 0.0, 0.0, 1e-5 );
            normal = wMix / max( length( wMix ), 1e-4 );
          }`)
        // 파도 분산에 맞춘 거칠기 (원거리 은빛 띠·근거리 잔물결)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          {
            float distR = length( vWPos - cameraPosition );
            float sigma2_u = mix( 0.004, 0.0286, smoothstep( 40.0, 4000.0, distR ) ) + SUN_ANG_RADIUS * SUN_ANG_RADIUS;
            gSigma2W = sigma2_u;
            roughnessFactor = clamp( 0.06 + 1.6 * sqrt( sigma2_u ), 0.06, 0.32 );
          }`)
        // 콕스몽크 벡크만 + 토크스밴 분산 태양 반사 한 항만 물리 계산한다
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          {
            reflectedLight.directSpecular = vec3( 0.0 );
            vec3 nW0 = normal / max( length( normal ), 1e-4 );
            vec3 vV0 = vViewPosition / max( length( vViewPosition ), 1e-4 );
            vec3 sW0 = uSunDirW / max( length( uSunDirW ), 1e-4 );
            vec3 sV0 = ( viewMatrix * vec4( sW0, 0.0 ) ).xyz;
            vec3 sV = sV0 / max( length( sV0 ), 1e-4 );
            vec3 V = vV0;
            vec3 S = sV;
            vec3 n = nW0;
            vec3 sunColor = uSunColor;
            vec3 H = normalize( V + S + vec3( 0.0, 0.0, 1e-5 ) );
            float sigma2_total = 0.0286;
            float dist = length( vWPos - cameraPosition );
            float sigma2_u = mix( 0.004, sigma2_total, smoothstep( 40.0, 4000.0, dist ) ) + SUN_ANG_RADIUS * SUN_ANG_RADIUS;
            float c = max( dot( n, H ), 1e-3 );
            float tan2b = max( 1.0 - c * c, 0.0 ) / ( c * c );
            float D = exp( -tan2b / sigma2_u ) / ( 3.14159265 * sigma2_u * c * c * c * c );
            float F = 0.02 + 0.98 * pow( max( 1.0 - max( dot( V, H ), 0.0 ), 0.0 ), 5.0 );
            float G = min( 1.0, 2.0 * c * max( dot( n, V ), 0.0 ) / max( max( dot( V, H ), 0.0 ), 1e-3 ) );
            // 구름 그림자 지도 투영: 밑면 고도에서 햇빛 방향으로 수면에 투영한다
            vec3 sunW = uSunDirW / max( length( uSunDirW ), 1e-4 );
            vec2 sunHW = sunW.xz / max( length( sunW.xz ), 1e-4 );
            float tanElW = max( sunW.y, 0.0 ) / max( length( sunW.xz ), 1e-4 );
            vec2 projXZW = vWPos.xz + sunHW * ( uCloudShadowXform.w - vWPos.y ) / max( tanElW, 0.15 );
            vec2 shadowUvW = ( projXZW - uCloudShadowXform.xy ) * uCloudShadowXform.z;
            vec2 shadowUvWC = clamp( shadowUvW, 0.0, 1.0 );
            float inMapW = step( 0.0, shadowUvW.x ) * step( shadowUvW.x, 1.0 ) * step( 0.0, shadowUvW.y ) * step( shadowUvW.y, 1.0 );
            vec4 shadowTW = texture2D( uCloudShadow, shadowUvWC );
            float cloudShadow = 1.0 - clamp( shadowTW.r * 6.0, 0.0, 0.45 ) * clamp( shadowTW.a * 2.5, 0.0, 1.0 ) * inMapW;
            vec3 L_glint = min( SUN_E * sunColor * F * D * G / ( 4.0 * max( dot( n, V ), 0.08 ) ) * cloudShadow, GLINT_MAX );
            reflectedLight.directSpecular += L_glint;
          }`);
    };
    const water = new THREE.Mesh(new THREE.PlaneGeometry(900000, 900000), mat);
    water.rotation.x = -Math.PI / 2;
    water.position.y = 0;
    water.receiveShadow = false;
    water.renderOrder = 2;   // 불투명 지형 위, 투명 구름(3, 4)보다 먼저 그려 순서 고정
    this.water = water;
    this.waterNormal = nt;
    this.scene.add(water);
    yield 1;
  }

  // ---------------- 공군 기지 ----------------
  _buildAirbase() {
    runSync(this._buildAirbaseGen());
  }

  *_buildAirbaseGen() {
    const g = new THREE.Group();
    const y = BASE_ELEV + 0.02;
    // 공항 바닥이 함께 쓰는 정적 그림자 묶음 (굽기 전에는 끈 상태)
    this.apronUniforms = {
      uStaticShadow: { value: null }, uStaticMatrix: { value: new THREE.Matrix4() },
      uUseStaticShadow: { value: 0 }, uStaticTexel: { value: 1 / 2048 },
      uDynCenter: { value: this._dynCenter }, uDynHalf: { value: 45 },
    };
    const L = RUNWAY.length, Wd = RUNWAY.width;

    // 활주로 텍스처 (위쪽 = 북쪽 끝)
    const cw = 256, ch = 8192, cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    const c = cv.getContext('2d');
    c.fillStyle = '#3a3b3d'; c.fillRect(0, 0, cw, ch);
    const rnd = mulberry32(3);
    for (let i = 0; i < 30000; i++) {
      c.fillStyle = `rgba(${rnd() < 0.5 ? 20 : 90},${rnd() < 0.5 ? 20 : 90},${rnd() < 0.5 ? 22 : 92},0.15)`;
      c.fillRect(rnd() * cw, rnd() * ch, 2, 3 + rnd() * 8);
      if ((i % 6000) === 5999) yield 0.05 * (i / 30000);
    }
    yield 0.05;
    // 콘크리트 슬래브 이음선 (30 m 간격 가로줄 + 중앙 세로줄)
    c.fillStyle = 'rgba(0,0,0,0.28)';
    const mpy0 = ch / L;
    for (let m = 0; m < L; m += 30) c.fillRect(0, m * mpy0, cw, 2);
    c.fillRect(cw / 2 - 1, 0, 2, ch);
    const mpx = cw / Wd, mpy = ch / L; // px per meter
    c.fillStyle = '#e8e8e8';
    // 측면선
    c.fillRect(1 * mpx, 0, 0.9 * mpx, ch); c.fillRect(cw - 1.9 * mpx, 0, 0.9 * mpx, ch);
    // 중심선 (36m 선, 24m 간격)
    for (let m = 120; m < L - 120; m += 60) c.fillRect(cw / 2 - 0.45 * mpx, m * mpy, 0.9 * mpx, 36 * mpy);
    // 피아노 건반 (양끝)
    const keys = (yy) => { for (let k = 0; k < 6; k++) { const off = 3 + k * 3.1; c.fillRect(off * mpx, yy, 1.8 * mpx, 45 * mpy); c.fillRect(cw - (off + 1.8) * mpx, yy, 1.8 * mpx, 45 * mpy); } };
    keys(6 * mpy); keys(ch - 51 * mpy);
    // 조준점 표지 / 접지구역
    const aim = (yy) => { c.fillRect(7 * mpx, yy, 9 * mpx, 50 * mpy); c.fillRect(cw - 16 * mpx, yy, 9 * mpx, 50 * mpy); };
    aim(ch - 400 * mpy); aim(350 * mpy);
    for (const d of [150, 450, 600]) {
      c.fillRect(9 * mpx, ch - (d + 22) * mpy, 1.8 * mpx, 22 * mpy); c.fillRect(12 * mpx, ch - (d + 22) * mpy, 1.8 * mpx, 22 * mpy);
      c.fillRect(cw - 11 * mpx, ch - (d + 22) * mpy, 1.8 * mpx, 22 * mpy); c.fillRect(cw - 14 * mpx, ch - (d + 22) * mpy, 1.8 * mpx, 22 * mpy);
      c.fillRect(9 * mpx, (d) * mpy, 1.8 * mpx, 22 * mpy); c.fillRect(12 * mpx, d * mpy, 1.8 * mpx, 22 * mpy);
      c.fillRect(cw - 11 * mpx, d * mpy, 1.8 * mpx, 22 * mpy); c.fillRect(cw - 14 * mpx, d * mpy, 1.8 * mpx, 22 * mpy);
    }
    // 활주로 번호
    const num = (txt, yy, rot) => {
      // 숫자 1자 약 6 m 폭, 18 m 길이 (ICAO 규격)
      c.save(); c.translate(cw / 2, yy); c.rotate(rot); c.scale(1, (18 * mpy) / (6.5 * mpx * 1.35));
      c.font = `bold ${Math.round(6.5 * mpx * 1.35)}px Arial`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(txt, 0, 0); c.restore();
    };
    num('36', ch - 80 * mpy, 0); num('18', 80 * mpy, Math.PI);
    // 타이어 자국 (접지대 2곳에 진하게 + 중앙선 따라 옅게)
    c.fillStyle = 'rgba(15,15,15,0.35)';
    for (let i = 0; i < 260; i++) { const yy = (rnd() < 0.5 ? ch - (100 + rnd() * 600) * mpy : (100 + rnd() * 600) * mpy); c.fillRect(cw / 2 + (rnd() - 0.5) * 9 * mpx, yy, 0.6 * mpx, (5 + rnd() * 30) * mpy); }
    c.fillStyle = 'rgba(12,12,12,0.22)';
    for (let i = 0; i < 500; i++) { const yy = rnd() * ch; c.fillRect(cw / 2 + (rnd() - 0.5) * 4 * mpx, yy, 0.5 * mpx, (8 + rnd() * 20) * mpy); }
    // 미세 입자 질감과 보수 패치, 오일 얼룩, 표지 낡음 표현
    for (let i = 0; i < 9000; i++) {
      const g2 = 40 + rnd() * 60;
      c.fillStyle = `rgba(${g2},${g2},${g2 + 4},0.12)`;
      c.fillRect(rnd() * cw, rnd() * ch, 1, 1 + rnd() * 3);
      if ((i % 3000) === 2999) yield 0.05 + 0.05 * (i / 9000);
    }
    yield 0.1;
    for (let i = 0; i < 14; i++) { const px = rnd() * (cw - 40), py = rnd() * (ch - 200); c.fillStyle = 'rgba(22,22,24,0.35)'; c.fillRect(px, py, 25 + rnd() * 40, 60 + rnd() * 200); c.fillStyle = 'rgba(0,0,0,0.25)'; c.strokeRect(px, py, 25 + rnd() * 40, 60 + rnd() * 200); }
    for (let i = 0; i < 26; i++) { const ox = cw / 2 + (rnd() - 0.5) * 30, oy = rnd() * ch, or2 = 4 + rnd() * 14; const og = c.createRadialGradient(ox, oy, 0, ox, oy, or2); og.addColorStop(0, 'rgba(10,10,12,0.4)'); og.addColorStop(1, 'rgba(10,10,12,0)'); c.fillStyle = og; c.fillRect(ox - or2, oy - or2, or2 * 2, or2 * 2); }
    // 흰색 표지 낡음: 가장자리와 중심선 위에 검은 점을 찍어 페인트가 벗겨진 느낌
    c.fillStyle = 'rgba(58,59,61,0.5)';
    for (let i = 0; i < 1500; i++) { const zx = rnd() * cw, zy = rnd() * ch; if (rnd() < 0.6) c.fillRect(zx, zy, 1, 2 + rnd() * 4); }
    yield 0.12;
    // 오버런 셰브론 (양끝 외곽, 노랑): 갓길 평면이 덮으므로 생략, 타이어 자국으로 대체
    const rtex = new THREE.CanvasTexture(cv);
    rtex.anisotropy = 16;
    rtex.colorSpace = THREE.SRGBColorSpace;
    const runwayMat = new THREE.MeshStandardMaterial({ map: rtex, roughness: 0.85, metalness: 0 });
    // 활주로 골재 노멀 (고무 퇴적은 색 텍스처에 이미 있음)
    {
      const ns = 256, nc = document.createElement('canvas');
      nc.width = nc.height = ns;
      const ng = nc.getContext('2d');
      const nimg = ng.createImageData(ns, ns);
      const nh = new Float32Array(ns * ns);
      const nr = mulberry32(77);
      for (let i = 0; i < ns * ns; i++) nh[i] = nr();
      yield 0.18;
      const nH = (x, y) => nh[(((y % ns) + ns) % ns) * ns + (((x % ns) + ns) % ns)];
      for (let yy = 0; yy < ns; yy++) {
        for (let xx = 0; xx < ns; xx++) {
          const dx = nH(xx + 1, yy) - nH(xx - 1, yy), dy = nH(xx, yy + 1) - nH(xx, yy - 1);
          const il = 1 / Math.max(Math.hypot(dx, dy, 1 / 2.2), 1e-4);
          const ii = (yy * ns + xx) * 4;
          nimg.data[ii] = (-dx * 2.2 * il * 0.5 + 0.5) * 255;
          nimg.data[ii + 1] = (-dy * 2.2 * il * 0.5 + 0.5) * 255;
          nimg.data[ii + 2] = (il * 0.5 + 0.5) * 255;
          nimg.data[ii + 3] = 255;
        }
        if ((yy & 63) === 63) yield 0.18 + 0.1 * (yy / ns);
      }
      yield 0.28;
      ng.putImageData(nimg, 0, 0);
      const rNorm = new THREE.CanvasTexture(nc);
      rNorm.wrapS = rNorm.wrapT = THREE.RepeatWrapping;
      rNorm.repeat.set(6, 400);
      runwayMat.normalMap = rNorm;
      runwayMat.normalScale.set(0.35, 0.35);
    }
    const runway = new THREE.Mesh(new THREE.PlaneGeometry(Wd, L), runwayMat);
    runway.rotation.x = -Math.PI / 2;
    runway.position.set(RUNWAY.x, y + 0.03, RUNWAY.z);
    runway.receiveShadow = true;
    g.add(runway);

    // 갓길/오버런
    const asphalt = new THREE.MeshStandardMaterial({ color: 0x4a4b4c, roughness: 0.95 });
    const conc = new THREE.MeshStandardMaterial({ color: 0x8b8a84, roughness: 0.9 });
    const plane = (w, l, x, z, m, dy = 0) => { const p = new THREE.Mesh(new THREE.PlaneGeometry(w, l), m); p.rotation.x = -Math.PI / 2; p.position.set(x, y + dy, z); p.receiveShadow = true; g.add(p); return p; };
    plane(Wd + 16, L + 300, 0, 0, asphalt, 0.0);
    // 평행 유도로와 연결로, 계류장
    plane(23, L - 200, 190, 0, asphalt, 0.02);
    for (const zz of [-L / 2 + 120, -400, 400, L / 2 - 120]) plane(190, 23, 95, zz, asphalt, 0.025);
    // 계류장: 주기 위치 박스선 + 유도로 중앙선 (노랑) 텍스처
    const apC = document.createElement('canvas');
    apC.width = 256; apC.height = 512;
    const ap = apC.getContext('2d');
    ap.fillStyle = '#8b8a84'; ap.fillRect(0, 0, 256, 512);
    const rndA = mulberry32(21);
    for (let i = 0; i < 2500; i++) {
      ap.fillStyle = `rgba(60,60,58,${0.08 + rndA() * 0.1})`;
      ap.fillRect(rndA() * 256, rndA() * 512, 2, 2);
      if ((i % 1250) === 1249) yield 0.3 + 0.05 * (i / 2500);
    }
    yield 0.35;
    ap.strokeStyle = '#c8a028'; ap.lineWidth = 3;
    ap.setLineDash([18, 14]);
    ap.beginPath(); ap.moveTo(128, 10); ap.lineTo(128, 502); ap.stroke();   // 유도로 중앙선
    ap.setLineDash([]);
    ap.strokeStyle = '#e8e8e8'; ap.lineWidth = 3;
    for (let i = 0; i < 6; i++) { const yy = 40 + i * 78; ap.strokeRect(48, yy, 160, 58); }  // 주기 박스
    const apTex = new THREE.CanvasTexture(apC);
    apTex.colorSpace = THREE.SRGBColorSpace;
    apTex.anisotropy = 8;
    const apronMat = new THREE.MeshStandardMaterial({ map: apTex, roughness: 0.9 });
    // 계류장 7.5미터 콘크리트 슬래브 이음선 + 오일 얼룩
    apronMat.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nfloat apHash( vec2 q ) { vec3 q3 = fract( vec3( q.xyx ) * 0.1031 ); q3 += dot( q3, q3.yzx + 33.33 ); return fract( ( q3.x + q3.y ) * q3.z ); }')
        .replace('#include <map_fragment>', `#include <map_fragment>
          {
            vec2 suv = vPaveW.xz / 7.5;
            vec2 sf = abs( fract( suv ) - 0.5 );
            float joint = smoothstep( 0.44, 0.5, max( sf.x, sf.y ) );
            diffuseColor.rgb *= 1.0 - joint * 0.35;
            vec2 oqc = floor( vPaveW.xz / 24.0 );
            float oilN = apHash( oqc ) * 0.6 + apHash( oqc * 1.7 + 5.0 ) * 0.4;
            float oil = smoothstep( 0.62, 0.92, oilN );
            diffuseColor.rgb *= 1.0 - oil * 0.35;
          }`);
    };
    const apron = new THREE.Mesh(new THREE.PlaneGeometry(260, 620), apronMat);
    apron.rotation.x = -Math.PI / 2; apron.position.set(360, y + 0.03, 0); apron.receiveShadow = true; g.add(apron);

    // 격납고 (아치 지붕 + 보강 리브 + 문틀 + 환기창)
    const hangarMat = new THREE.MeshStandardMaterial({ color: 0x7b8070, roughness: 0.8, metalness: 0.1 });
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x2e3133, roughness: 0.7 });
    const ribMat = new THREE.MeshStandardMaterial({ color: 0x5d6154, roughness: 0.85 });
    for (let i = 0; i < 5; i++) {
      const hz = -240 + i * 120;
      const hg = new THREE.Group();
      const roof = new THREE.Mesh(new THREE.CylinderGeometry(22, 22, 40, 24, 1, false, 0, Math.PI), hangarMat);
      roof.rotation.set(0, 0, Math.PI / 2);   // 원통 축을 X축으로, 반원이 위쪽
      roof.scale.set(1, 1, 0.75);
      hg.add(roof);
      for (let r = -2; r <= 2; r++) {   // 지붕 보강 리브
        const rib = new THREE.Mesh(new THREE.TorusGeometry(22.3, 0.5, 6, 20, Math.PI), ribMat);
        rib.rotation.y = Math.PI / 2;
        rib.position.x = r * 8;
        rib.scale.z = 0.75;
        hg.add(rib);
      }
      const door = new THREE.Mesh(new THREE.PlaneGeometry(26, 14), doorMat);
      door.rotation.y = -Math.PI / 2; door.position.set(-20.1, 7.5, 0);
      hg.add(door);
      const frame = new THREE.Mesh(new THREE.BoxGeometry(0.8, 15, 28), ribMat);  // 문틀
      frame.position.set(-20.3, 7.5, 0);
      hg.add(frame);
      const winStrip = new THREE.Mesh(new THREE.BoxGeometry(40.5, 1.6, 0.3), new THREE.MeshStandardMaterial({ color: 0x1d2c3a, roughness: 0.2, metalness: 0.5 }));
      winStrip.position.set(0, 12, -16.6);   // 측면 환기창 띠
      hg.add(winStrip);
      hg.position.set(530, y, hz);
      hg.rotation.y = 0;
      roof.castShadow = true;
      hg.traverse(o => { o.castShadow = true; o.receiveShadow = true; });
      g.add(hg);
    }
    // 관제탑 (샤프트 홈 + 캐브 유리 멀리언 + 지붕 안테나 + 적색 비컨)
    const towerMat = new THREE.MeshStandardMaterial({ color: 0xc9c5ba, roughness: 0.8 });
    const tower = new THREE.Mesh(new THREE.CylinderGeometry(4, 5, 32, 12), towerMat);
    tower.position.set(470, y + 16, 420); tower.castShadow = true; g.add(tower);
    for (let f = 0; f < 3; f++) {   // 샤프트 수평 홈대
      const band = new THREE.Mesh(new THREE.CylinderGeometry(4.35 - f * 0.06, 4.45 - f * 0.06, 0.7, 12), ribMat);
      band.position.set(470, y + 8 + f * 8, 420);
      g.add(band);
    }
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(7.5, 6, 6, 8), new THREE.MeshStandardMaterial({ color: 0x24394a, roughness: 0.1, metalness: 0.6 }));
    cab.position.set(470, y + 35, 420); cab.castShadow = true; g.add(cab);
    for (let mI = 0; mI < 8; mI++) {   // 캐브 유리 멀리언
      const a = (mI / 8) * Math.PI * 2 + Math.PI / 8;
      const mull = new THREE.Mesh(new THREE.BoxGeometry(0.35, 5.6, 0.35), towerMat);
      mull.position.set(470 + Math.cos(a) * 6.85, y + 35, 420 + Math.sin(a) * 6.85);
      g.add(mull);
    }
    const capm = new THREE.Mesh(new THREE.CylinderGeometry(8.2, 8.2, 1.2, 8), towerMat);
    capm.position.set(470, y + 38.6, 420); capm.castShadow = true; g.add(capm);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.2, 7, 6), ribMat);
    mast.position.set(470, y + 42.5, 420); g.add(mast);
    this.beaconMat = new THREE.MeshBasicMaterial({ color: 0xff2020 });
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.55, 8, 6), this.beaconMat);
    beacon.position.set(470, y + 46.2, 420); g.add(beacon);
    // 기타 건물
    const bmat = new THREE.MeshStandardMaterial({ color: 0xa8a294, roughness: 0.9 });
    const rnd2 = mulberry32(11);
    for (let i = 0; i < 26; i++) {
      const w = 15 + rnd2() * 35, d = 12 + rnd2() * 30, h = 5 + rnd2() * 12;
      const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bmat);
      b.position.set(620 + rnd2() * 380, y + h / 2, -700 + rnd2() * 1400);
      b.castShadow = b.receiveShadow = true;
      g.add(b);
      if (rnd2() < 0.5) {   // 옥상 물탱크/박스
        const box = new THREE.Mesh(new THREE.BoxGeometry(3, 2.5, 3), ribMat);
        box.position.set(b.position.x + (rnd2() - 0.5) * w * 0.5, y + h + 1.25, b.position.z + (rnd2() - 0.5) * d * 0.5);
        box.castShadow = true;
        g.add(box);
      }
    }
    // 연료 탱크 2기 + 방호벽
    const tankMat = new THREE.MeshStandardMaterial({ color: 0xd8d4c8, roughness: 0.6, metalness: 0.2 });
    for (const [tx, tz] of [[700, 620], [748, 620]]) {
      const tank = new THREE.Mesh(new THREE.CylinderGeometry(14, 14, 12, 20), tankMat);
      tank.position.set(tx, y + 6, tz); tank.castShadow = tank.receiveShadow = true; g.add(tank);
      const lid = new THREE.Mesh(new THREE.SphereGeometry(14, 20, 6, 0, Math.PI * 2, 0, 0.45), tankMat);
      lid.position.set(tx, y + 12, tz); g.add(lid);
    }
    const wall = new THREE.Mesh(new THREE.BoxGeometry(120, 3, 1.5), conc);
    wall.position.set(724, y + 1.5, 590); wall.castShadow = true; g.add(wall);
    // 윈드삭 (폴 + 콘)
    const sockPole = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.2, 8, 6), ribMat);
    sockPole.position.set(-60, y + 4, 900); sockPole.castShadow = true; g.add(sockPole);
    const sock = new THREE.Mesh(new THREE.ConeGeometry(1.1, 4.5, 8), new THREE.MeshStandardMaterial({ color: 0xd8622a, roughness: 0.8 }));
    sock.rotation.z = Math.PI / 2 - 0.15;
    sock.position.set(-57.5, y + 7.6, 900);
    g.add(sock);
    // 활주로 등화 (등간격)
    const lightGeo = new THREE.BoxGeometry(0.5, 0.35, 0.5);
    const edgeCount = Math.floor(L / 60) + 1;
    const lights = new THREE.InstancedMesh(lightGeo, new THREE.MeshBasicMaterial({ color: 0xfff6d0 }), edgeCount * 2 + 40);
    const m4 = new THREE.Matrix4();
    let li = 0;
    for (let i = 0; i < edgeCount; i++) {
      const zz = -L / 2 + i * 60;
      m4.makeTranslation(-Wd / 2 - 1.5, y + 0.2, zz); lights.setMatrixAt(li++, m4);
      m4.makeTranslation(Wd / 2 + 1.5, y + 0.2, zz); lights.setMatrixAt(li++, m4);
    }
    // 진입등 (남쪽)
    for (let i = 0; i < 20; i++) { m4.makeTranslation((i % 5 - 2) * 3, y + 0.4, L / 2 + 60 + Math.floor(i / 5) * 60); lights.setMatrixAt(li++, m4); }
    for (let i = 0; i < 20; i++) { m4.makeTranslation((i % 5 - 2) * 3, y + 0.4, -L / 2 - 60 - Math.floor(i / 5) * 60); lights.setMatrixAt(li++, m4); }
    lights.count = li;
    g.add(lights);
    // PAPI (활주로 좌측, 접지점 옆) — 진입각 3°
    this.papi = [];
    const papiGeo = new THREE.SphereGeometry(0.9, 8, 6);
    for (let i = 0; i < 4; i++) {
      const m = new THREE.Mesh(papiGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
      m.position.set(-Wd / 2 - 15 - i * 9, y + 0.9, L / 2 - 350);
      g.add(m);
      this.papi.push({ mesh: m, angle: [3.5, 3.17, 2.83, 2.5][i] });
    }
    this.papiPos = new THREE.Vector3(-Wd / 2 - 28, y, L / 2 - 350);
    // 강화 엄체호: 아치 단면 압출 + 전면 도어 + 폭풍 디플렉터
    const hasMat = new THREE.MeshStandardMaterial({ color: 0x9a9a94, roughness: 0.9 });
    const hasShape = new THREE.Shape();
    hasShape.absarc(0, 0, 14, 0, Math.PI, false);
    hasShape.absarc(0, 0, 12.2, Math.PI, 0, true);
    for (let hi = 0; hi < 3; hi++) {
      const hg2 = new THREE.Group();
      const archGeo = new THREE.ExtrudeGeometry(hasShape, { depth: 26, bevelEnabled: false, curveSegments: 12 });
      archGeo.translate(0, 0, -13);
      const arch = new THREE.Mesh(archGeo, hasMat);
      arch.castShadow = true; arch.receiveShadow = true;
      hg2.add(arch);
      const hdoor = new THREE.Mesh(new THREE.PlaneGeometry(24, 11), doorMat);
      hdoor.rotation.y = Math.PI; hdoor.position.set(0, 5.5, -13.2);
      hg2.add(hdoor);
      const blast = new THREE.Mesh(new THREE.BoxGeometry(22, 4.5, 1.2), conc);
      blast.rotation.x = -0.35; blast.position.set(0, 2.2, 17);
      blast.castShadow = true;
      hg2.add(blast);
      hg2.position.set(760, y, -520 + hi * 70);
      g.add(hg2);
    }
    // 관제탑 기울어진 물리 유리 캡 + 회전 에이에스알 레이더
    const glassMat = new THREE.MeshPhysicalMaterial({ color: 0x9fc4d8, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.45 });
    const glassCap = new THREE.Mesh(new THREE.CylinderGeometry(7.8, 7.0, 2.4, 8, 1, true), glassMat);
    glassCap.position.set(470, y + 40.2, 420);
    glassCap.rotation.z = 0.1;
    g.add(glassCap);
    const radarPed = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.6, 1.6, 8), ribMat);
    radarPed.position.set(470, y + 39.8, 420);
    g.add(radarPed);
    const radarMat = new THREE.MeshStandardMaterial({ color: 0xb8b4aa, roughness: 0.7 });
    this.radarBar = new THREE.Mesh(new THREE.BoxGeometry(6, 0.5, 0.8), radarMat);
    this.radarBar.position.set(470, y + 41.0, 420);
    g.add(this.radarBar);
    // 계기착륙장치 안테나 (로컬라이저 + 글라이드슬로프)
    for (const ez of [L / 2 + 250, -L / 2 - 250]) {
      for (let li2 = 0; li2 < 8; li2++) {
        const el = new THREE.Mesh(new THREE.BoxGeometry(1.2, 3.2, 1.2), ribMat);
        el.position.set(-14 + li2 * 4, y + 1.6, ez);
        el.castShadow = true;
        g.add(el);
      }
    }
    for (const gz of [L / 2 - 350, -L / 2 + 350]) {
      const gm = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 9, 6), ribMat);
      gm.position.set(-120, y + 4.5, gz);
      gm.castShadow = true;
      g.add(gm);
      for (let gi = 0; gi < 3; gi++) {
        const gb = new THREE.Mesh(new THREE.BoxGeometry(4 - gi, 0.3, 0.3), ribMat);
        gb.position.set(-120, y + 6 + gi * 1.2, gz);
        g.add(gb);
      }
    }
    // 경계 펜스 (레일 + 기둥)
    {
      const fx0 = -700, fx1 = 1150, fz0 = -2800, fz1 = 2800;
      const fcx = (fx0 + fx1) / 2, fcz = (fz0 + fz1) / 2;
      const railX = new THREE.BoxGeometry(fx1 - fx0, 0.08, 0.08);
      const railZ = new THREE.BoxGeometry(0.08, 0.08, fz1 - fz0);
      for (const [geo, px, pz] of [[railX, fcx, fz0], [railX, fcx, fz1], [railZ, fx0, fcz], [railZ, fx1, fcz]]) {
        const r = new THREE.Mesh(geo, ribMat);
        r.position.set(px, y + 2.2, pz);
        g.add(r);
      }
      const postPos = [];
      for (let px = fx0; px <= fx1; px += 15) { postPos.push([px, fz0]); postPos.push([px, fz1]); }
      for (let pz = fz0 + 15; pz < fz1; pz += 15) { postPos.push([fx0, pz]); postPos.push([fx1, pz]); }
      const posts = new THREE.InstancedMesh(new THREE.BoxGeometry(0.15, 2.5, 0.15), ribMat, postPos.length);
      const pm = new THREE.Matrix4();
      for (let i = 0; i < postPos.length; i++) {
        pm.makeTranslation(postPos[i][0], this.terrainHeight(postPos[i][0], postPos[i][1]) + 1.25, postPos[i][1]);
        posts.setMatrixAt(i, pm);
      }
      posts.instanceMatrix.needsUpdate = true;
      g.add(posts);
    }
    // 지상 장비 (급유차 + 견인차)
    {
      const truckAt = (tx, tz, rot) => {
        const t = new THREE.Group();
        const chassis = new THREE.Mesh(new THREE.BoxGeometry(6.5, 1.0, 2.4), ribMat); chassis.position.y = 1.0; t.add(chassis);
        const cab = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.8, 2.3), doorMat); cab.position.set(-4.2, 2.2, 0); t.add(cab);
        const tank = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.1, 4.5, 10), tankMat); tank.rotation.z = Math.PI / 2; tank.position.set(0.6, 2.0, 0); t.add(tank);
        for (const [wx, wz] of [[-2.4, 1.2], [-2.4, -1.2], [1.8, 1.2], [1.8, -1.2]]) {
          const wh = new THREE.Mesh(new THREE.BoxGeometry(1.0, 1.0, 0.4), doorMat); wh.position.set(wx, 0.5, wz); t.add(wh);
        }
        t.position.set(tx, y, tz); t.rotation.y = rot;
        t.traverse((o) => { if (o.isMesh) o.castShadow = true; });
        g.add(t);
      };
      const tugAt = (tx, tz, rot) => {
        const t = new THREE.Group();
        const body = new THREE.Mesh(new THREE.BoxGeometry(3, 1.2, 1.8), ribMat); body.position.y = 0.9; t.add(body);
        const cab2 = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.0, 1.6), doorMat); cab2.position.set(-0.3, 2.0, 0); t.add(cab2);
        t.position.set(tx, y, tz); t.rotation.y = rot;
        t.traverse((o) => { if (o.isMesh) o.castShadow = true; });
        g.add(t);
      };
      truckAt(300, 120, 0.3); truckAt(320, -140, -0.2);
      tugAt(340, 60, 1.2); tugAt(330, -80, 2.6);
    }
    // 유도로 노란 중앙선 + 대기 지점 표지
    {
      const yellowMat = new THREE.MeshStandardMaterial({ color: 0xc8a028, roughness: 0.9 });
      for (const zz of [-L / 2 + 120, -400, 400, L / 2 - 120]) {
        const strip = new THREE.Mesh(new THREE.PlaneGeometry(190, 0.4), yellowMat);
        strip.rotation.x = -Math.PI / 2;
        strip.position.set(95, y + 0.04, zz);
        strip.receiveShadow = true;
        g.add(strip);
      }
      const spine = new THREE.Mesh(new THREE.PlaneGeometry(0.4, L - 200), yellowMat);
      spine.rotation.x = -Math.PI / 2;
      spine.position.set(190, y + 0.035, 0);
      spine.receiveShadow = true;
      g.add(spine);
      const hsC = document.createElement('canvas');
      hsC.width = 128; hsC.height = 64;
      const hh = hsC.getContext('2d');
      hh.fillStyle = '#3a3b3d'; hh.fillRect(0, 0, 128, 64);
      hh.fillStyle = '#c8a028';
      hh.fillRect(0, 8, 128, 6); hh.fillRect(0, 22, 128, 6);
      for (let d = 0; d < 128; d += 16) { hh.fillRect(d, 40, 9, 6); hh.fillRect(d, 52, 9, 6); }
      const hsTex = new THREE.CanvasTexture(hsC);
      hsTex.colorSpace = THREE.SRGBColorSpace;
      hsTex.anisotropy = 4;
      const hsMat = new THREE.MeshStandardMaterial({ map: hsTex, roughness: 0.9 });
      for (const zz of [-L / 2 + 120, -400, 400, L / 2 - 120]) {
        for (const hx of [-38, 38]) {
          const hs = new THREE.Mesh(new THREE.PlaneGeometry(10, 6), hsMat);
          hs.rotation.x = -Math.PI / 2;
          hs.rotation.z = Math.PI / 2;
          hs.position.set(hx, y + 0.045, zz);
          hs.receiveShadow = true;
          g.add(hs);
        }
      }
    }
    // 같은 겉면을 쓰는 굳은 구조물을 겉면별로 하나로 합쳐 그리기 명령을 줄인다
    // 깜빡이는 등과 각도등은 따로 놀아야 해서 합치기에서 뺀다
    {
      const keep = new Set(this.papi.map((o) => o.mesh));
      const beaconMesh = g.children.find((o) => o.isMesh && o.material === this.beaconMat);
      if (beaconMesh) keep.add(beaconMesh);
      if (this.radarBar) keep.add(this.radarBar);
      const byMat = new Map();
      for (const o of [...g.children]) {
        if (keep.has(o) || !o.isMesh || o.isInstancedMesh) continue;
        if (!o.geometry || !o.material) continue;
        // 겉 그림이 있는 바닥은 따로 둔다
        if (o.material.map) continue;
        o.updateMatrix();
        const gg = o.geometry.clone().applyMatrix4(o.matrix);
        if (!byMat.has(o.material)) byMat.set(o.material, []);
        byMat.get(o.material).push({ src: o, geo: gg });
      }
      for (const [mat, list] of byMat) {
        if (list.length < 2) continue;
        const merged = mergeAll(list.map((e) => e.geo));
        const one = new THREE.Mesh(merged, mat);
        one.castShadow = list.some((e) => e.src.castShadow);
        one.receiveShadow = list.some((e) => e.src.receiveShadow);
        for (const e of list) { g.remove(e.src); e.src.geometry.dispose(); e.geo.dispose(); }
        g.add(one);
      }
    }
    // 포장 재질에 정적 그림자 덧씌우기 (굽기 전에는 꺼진 상태로 컴파일)
    this._attachPaveShadow(apronMat);
    this._attachPaveShadow(runwayMat);
    this._attachPaveShadow(asphalt);
    this._attachPaveShadow(conc);
    this.airbase = g;
    this.scene.add(g);
    yield 1;
  }

  // ---------------- 수목 / 도시 ----------------
  _buildVegetation() {
    runSync(this._buildVegetationGen());
  }

  *_buildVegetationGen() {
    const rnd = mulberry32(42);
    const paint = (g, r, gg, b) => { const c = new Float32Array(g.attributes.position.count * 3); for (let i = 0; i < c.length; i += 3) { c[i] = r; c[i + 1] = gg; c[i + 2] = b; } g.setAttribute('color', new THREE.BufferAttribute(c, 3)); return g; };
    // 침엽수: 4단 톱니 원뿔(12분할 + 정점 지터 + 정점 오색) + 줄기 (하나로 병합)
    const jitterCrown = (geo, seed, dark) => {
      const rj = mulberry32(seed);
      const p = geo.attributes.position;
      geo.computeBoundingBox();
      const bb = geo.boundingBox;
      const span = Math.max(bb.max.y - bb.min.y, 1e-4);
      const col = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) {
        const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
        if (Math.hypot(px, pz) > 0.5) {
          p.setX(i, px + (rj() - 0.5) * 1.1);
          p.setZ(i, pz + (rj() - 0.5) * 1.1);
          p.setY(i, py + (rj() - 0.5) * 0.7);
        }
        const t = (py - bb.min.y) / span;
        const ao = (0.55 + 0.45 * t) * (0.9 + 0.2 * rj());
        col[i * 3] = ao * dark[0]; col[i * 3 + 1] = ao * dark[1]; col[i * 3 + 2] = ao * dark[2];
      }
      p.needsUpdate = true;
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.computeVertexNormals();
      return geo;
    };
    const tier1 = jitterCrown(new THREE.ConeGeometry(4.6, 7, 12), 101, [0.75, 0.85, 0.78]); tier1.translate(0, 5.5, 0);
    const tier2 = jitterCrown(new THREE.ConeGeometry(3.8, 6, 12), 102, [0.85, 0.92, 0.84]); tier2.translate(0, 9, 0);
    const tier3 = jitterCrown(new THREE.ConeGeometry(2.9, 5, 12), 103, [0.95, 1.0, 0.9]); tier3.translate(0, 12, 0);
    const tier4 = jitterCrown(new THREE.ConeGeometry(1.9, 4, 12), 104, [1.05, 1.05, 0.95]); tier4.translate(0, 14.5, 0);
    const trunk = new THREE.CylinderGeometry(0.35, 0.5, 4, 5); trunk.translate(0, 2, 0);
    const treeGeo = mergeAll([tier1, tier2, tier3, tier4, paint(trunk, 0.9, 0.6, 0.45)]);
    this.windUniforms = { uTime: { value: 0 } };
    const sway = (mat) => {
      mat.onBeforeCompile = (sh) => {
        if (!sh || !sh.uniforms) return;
        Object.assign(sh.uniforms, this.windUniforms, this.hazeUniforms);
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nuniform float uTime;')
          .replace('#include <begin_vertex>', `#include <begin_vertex>
            {
              float phW = 0.0;
              #ifdef USE_INSTANCING
                phW = instanceMatrix[3][0] * 0.05 + instanceMatrix[3][2] * 0.07;
              #endif
              float bendW = clamp( transformed.y / 12.0, 0.0, 1.0 );
              transformed.x += sin( uTime * 1.3 + phW ) * bendW * 0.35;
              transformed.z += cos( uTime * 0.9 + phW * 1.3 ) * bendW * 0.25;
            }`);
      };
    };
    const treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });
    treeMat.onBeforeCompile = (sh) => {
      if (!sh || !sh.uniforms) return;
      Object.assign(sh.uniforms, this.windUniforms, this.hazeUniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          {
            float phW = 0.0;
            #ifdef USE_INSTANCING
              phW = instanceMatrix[3][0] * 0.05 + instanceMatrix[3][2] * 0.07;
            #endif
            float bendW = clamp( transformed.y / 12.0, 0.0, 1.0 );
            transformed.x += sin( uTime * 1.3 + phW ) * bendW * 0.35;
            transformed.z += cos( uTime * 0.9 + phW * 1.3 ) * bendW * 0.25;
          }`);
    };
    // 타일 별로 나눠 담으면 멀리 있는 숲을 통째로 끌 수 있어 그리기가 가볍다
    const TILE = 4000;
    const tileKey = (x, z) => Math.floor((x + 22000) / TILE) + ':' + Math.floor((z + 22000) / TILE);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const tc = new THREE.Color();
    const _gc = new THREE.Color(), _gt = new THREE.Color();
    const buckets = new Map();
    let n = 0;
    const MAX = 45000;
    for (let tries = 0; tries < 400000 && n < MAX; tries++) {
      const x = (rnd() - 0.5) * 44000, z = (rnd() - 0.5) * 44000;
      if (Math.abs(x - 250) < 1100 && Math.abs(z) < 2700) {
        if ((tries % 2000) === 1999) yield 0.35 * (tries / 400000);
        continue;
      }
      const h = this.terrainHeight(x, z);
      if (h < 8 || h > 1500) {
        if ((tries % 2000) === 1999) yield 0.35 * (tries / 400000);
        continue;
      }
      const forest = nB(x * 0.0011, z * 0.0011);
      if (forest < 0.08 && rnd() > 0.04) {
        if ((tries % 2000) === 1999) yield 0.35 * (tries / 400000);
        continue;
      }
      const sc = 0.7 + rnd() * 0.9;
      s.set(sc, sc * (0.8 + rnd() * 0.5), sc);
      p.set(x, h - 0.6, z);
      q.setFromAxisAngle(_Y, rnd() * Math.PI * 2);
      m4.compose(p, q, s);
      // 수종 팔레트: 가문비 청록·소나무 올리브·활엽 황록 + 지면색 30퍼센트 혼합
      {
        const sp = rnd();
        if (sp < 0.4) tc.setHSL(0.44 + rnd() * 0.04, 0.35 + rnd() * 0.15, 0.12 + rnd() * 0.05);
        else if (sp < 0.75) tc.setHSL(0.19 + rnd() * 0.04, 0.4 + rnd() * 0.15, 0.14 + rnd() * 0.05);
        else tc.setHSL(0.23 + rnd() * 0.07, 0.45 + rnd() * 0.15, 0.15 + rnd() * 0.06);
        this._groundColor(x, z, _gc, _gt);
        tc.lerp(_gc, 0.3);
      }
      const k = tileKey(x, z);
      let arr = buckets.get(k);
      if (!arr) { arr = []; buckets.set(k, arr); }
      // 매번 새로 복제하지 않고 긁어모은 값을 새 그릇에 옮겨 담는다
      const mm = new THREE.Matrix4();
      mm.copy(m4);
      const cc2 = new THREE.Color();
      cc2.copy(tc);
      arr.push({ m: mm, c: cc2 });
      n++;
      if ((tries % 2000) === 1999) yield 0.35 * (tries / 400000);
    }
    yield 0.35;
    // 타일마다 그리기 덩어리를 만들고 둥근 경계를 미리 재 둔다
    this.treeTiles = [];
    for (const arr of buckets.values()) {
      const im = new THREE.InstancedMesh(treeGeo, treeMat, arr.length);
      const box = new THREE.Box3();
      const v = new THREE.Vector3();
      for (let i = 0; i < arr.length; i++) {
        im.setMatrixAt(i, arr[i].m);
        im.setColorAt(i, arr[i].c);
        v.setFromMatrixPosition(arr[i].m);
        box.expandByPoint(v);
      }
      im.count = arr.length;
      im.castShadow = false;
      im.receiveShadow = true;
      const center = box.getCenter(new THREE.Vector3());
      let radius = 0;
      for (let i = 0; i < arr.length; i++) {
        v.setFromMatrixPosition(arr[i].m);
        radius = Math.max(radius, v.distanceTo(center));
      }
      radius += 25;
      // 잎 덩어리의 둥근 경계를 meshes 자체에 걸어 카메라 뒤는 그리지 않는다
      // 널이면 그때 다시 재서 덮을 수 있어 미리 채워 둔다
      const sphere = new THREE.Sphere(center.clone(), radius);
      im.boundingSphere = sphere;
      im.frustumCulled = true;
      im.userData.tile = { center, radius, sphere };
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      this.scene.add(im);
      this.treeTiles.push(im);
    }
    this.trees = this.treeTiles[0] || null;
    q.identity();

    // 활엽수: 소음 변형 구체 4개 군집 + 정점 오색 + 구면 수관 법선 (저지대·산록에 심음)
    const blobGeo = (r, seed, cx, cy, cz, dark) => {
      const bg = new THREE.IcosahedronGeometry(r, 1);
      const pp = bg.attributes.position;
      for (let i = 0; i < pp.count; i++) {
        const vx = pp.getX(i), vy = pp.getY(i), vz = pp.getZ(i);
        const w = 1 + 0.22 * Math.sin(vx * 1.3 + seed) * Math.cos(vz * 1.1 + vy * 0.7 + seed * 0.3);
        pp.setXYZ(i, vx * w + cx, vy * w * 0.85 + cy, vz * w + cz);
      }
      bg.computeBoundingBox();
      const cc = bg.boundingBox.getCenter(new THREE.Vector3());
      const nn = bg.attributes.normal;
      const col = new Float32Array(pp.count * 3);
      const span = Math.max(bg.boundingBox.max.y - bg.boundingBox.min.y, 1e-4);
      for (let i = 0; i < pp.count; i++) {
        const dx = pp.getX(i) - cc.x, dy = pp.getY(i) - cc.y, dz = pp.getZ(i) - cc.z;
        const l = Math.max(Math.hypot(dx, dy, dz), 1e-4);
        nn.setXYZ(i, dx / l, dy / l, dz / l);
        const ao = 0.6 + 0.4 * ((pp.getY(i) - bg.boundingBox.min.y) / span);
        col[i * 3] = ao * dark[0]; col[i * 3 + 1] = ao * dark[1]; col[i * 3 + 2] = ao * dark[2];
      }
      bg.setAttribute('color', new THREE.BufferAttribute(col, 3));
      return bg;
    };
    const trunk2 = new THREE.CylinderGeometry(0.3, 0.45, 3.4, 5); trunk2.translate(0, 1.7, 0);
    const broadGeo = mergeAll([
      blobGeo(3.4, 3, 0, 6.8, 0, [1.1, 1.1, 0.95]),
      blobGeo(2.6, 7, 2.4, 5.6, 1.2, [1.0, 1.0, 0.9]),
      blobGeo(2.6, 11, -2.2, 5.8, -1.0, [1.0, 1.0, 0.9]),
      blobGeo(2.0, 15, 0.4, 8.6, -0.4, [1.15, 1.15, 1.0]),
      paint(trunk2, 0.85, 0.58, 0.42),
    ]);
    const broadMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });
    sway(broadMat);
    const MAXB = 14000;
    const bbuckets = new Map();
    let nb = 0;
    for (let tries = 0; tries < 200000 && nb < MAXB; tries++) {
      const x = (rnd() - 0.5) * 40000, z = (rnd() - 0.5) * 40000;
      if (Math.abs(x - 250) < 1100 && Math.abs(z) < 2700) {
        if ((tries % 2000) === 1999) yield 0.35 + 0.35 * (tries / 200000);
        continue;
      }
      const h = this.terrainHeight(x, z);
      if (h < 8 || h > 900) {
        if ((tries % 2000) === 1999) yield 0.35 + 0.35 * (tries / 200000);
        continue;
      }
      const forest = nB(x * 0.0011 + 31, z * 0.0011 - 17);
      if (forest < 0.02 && rnd() > 0.03) {
        if ((tries % 2000) === 1999) yield 0.35 + 0.35 * (tries / 200000);
        continue;
      }
      const sc = 0.8 + rnd() * 1.1;
      s.set(sc * (0.9 + rnd() * 0.3), sc, sc * (0.9 + rnd() * 0.3));
      p.set(x, h - 0.5, z);
      q.setFromAxisAngle(_Y, rnd() * Math.PI * 2);
      m4.compose(p, q, s);
      // 활엽 황록 계열 + 지면색 30퍼센트 혼합
      tc.setHSL(0.22 + rnd() * 0.08, 0.4 + rnd() * 0.18, 0.15 + rnd() * 0.07);
      this._groundColor(x, z, _gc, _gt);
      tc.lerp(_gc, 0.3);
      const k = tileKey(x, z);
      let arr = bbuckets.get(k);
      if (!arr) { arr = []; bbuckets.set(k, arr); }
      // 매번 새로 복제하지 않고 긁어모은 값을 새 그릇에 옮겨 담는다
      const mmb = new THREE.Matrix4();
      mmb.copy(m4);
      const ccb = new THREE.Color();
      ccb.copy(tc);
      arr.push({ m: mmb, c: ccb });
      nb++;
      if ((tries % 2000) === 1999) yield 0.35 + 0.35 * (tries / 200000);
    }
    yield 0.7;
    this.broadTiles = [];
    for (const arr of bbuckets.values()) {
      const im = new THREE.InstancedMesh(broadGeo, broadMat, arr.length);
      const box = new THREE.Box3();
      const v = new THREE.Vector3();
      for (let i = 0; i < arr.length; i++) {
        im.setMatrixAt(i, arr[i].m);
        im.setColorAt(i, arr[i].c);
        v.setFromMatrixPosition(arr[i].m);
        box.expandByPoint(v);
      }
      im.count = arr.length;
      im.receiveShadow = true;
      const center = box.getCenter(new THREE.Vector3());
      let radius = 0;
      for (let i = 0; i < arr.length; i++) {
        v.setFromMatrixPosition(arr[i].m);
        radius = Math.max(radius, v.distanceTo(center));
      }
      radius += 25;
      // 잎 덩어리의 둥근 경계를 meshes 자체에 걸어 카메라 뒤는 그리지 않는다
      // 널이면 그때 다시 재서 덮을 수 있어 미리 채워 둔다
      const sphere2 = new THREE.Sphere(center.clone(), radius);
      im.boundingSphere = sphere2;
      im.frustumCulled = true;
      im.userData.tile = { center, radius, sphere: sphere2 };
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      this.scene.add(im);
      this.broadTiles.push(im);
    }
    this.broadleaf = this.broadTiles[0] || null;
    q.identity();

    // 소도시 (기지 남서쪽)
    const bGeo = new THREE.BoxGeometry(1, 1, 1);
    bGeo.translate(0, 0.5, 0);
    const bMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88, metalness: 0 });
    // 건물 파사드 격자: 측면 창문 띠
    bMat.onBeforeCompile = (sh) => {
      if (!sh || !sh.uniforms) return;
      Object.assign(sh.uniforms, this.hazeUniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFacadeP;\nvarying vec3 vFacadeN;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFacadeP = position;\nvFacadeN = objectNormal;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFacadeP;\nvarying vec3 vFacadeN;')
        .replace('#include <map_fragment>', `#include <map_fragment>
          {
            vec3 fN = vFacadeN / max( length( vFacadeN ), 1e-4 );
            float side = 1.0 - step( 0.9, abs( fN.y ) );
            vec2 cell = vec2( ( abs( fN.x ) > 0.5 ? vFacadeP.z : vFacadeP.x ) * 10.0, vFacadeP.y * 14.0 );
            vec2 fw = fract( cell );
            float win = step( 0.25, fw.x ) * ( 1.0 - step( 0.75, fw.x ) ) * step( 0.3, fw.y ) * ( 1.0 - step( 0.8, fw.y ) );
            diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.10, 0.14, 0.18 ), win * side * 0.7 );
          }`);
    };
    const city = new THREE.InstancedMesh(bGeo, bMat, 1400);
    const col = new THREE.Color();
    let k = 0;
    for (const [cx, cz, r, cnt] of [[-6500, 5200, 1700, 900], [9000, 9000, 1100, 500]]) {
      for (let i = 0; i < cnt; i++) {
        const a = rnd() * Math.PI * 2, rr = Math.sqrt(rnd()) * r;
        const x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr;
        const h = this.terrainHeight(x, z);
        if (h < 5) continue;
        const tall = rr < r * 0.3 ? 20 + rnd() * 55 : 6 + rnd() * 14;
        s.set(15 + rnd() * 25, tall, 15 + rnd() * 25);
        p.set(Math.round(x / 40) * 40, h - 1, Math.round(z / 40) * 40);
        m4.compose(p, q, s);
        city.setMatrixAt(k, m4);
        col.setHSL(0.08 + rnd() * 0.05, 0.08 + rnd() * 0.06, 0.5 + rnd() * 0.28);
        city.setColorAt(k, col);
        k++;
      }
    }
    city.count = k;
    this.scene.add(city);
    this.city = city;
    yield 1;
  }

  // ---------------- 구름 ----------------
  // 볼류메트릭 구름 체계로 통합한다 (적운 + 권운 + 그림자 지도)
  _buildClouds() {
    this.clouds = new CloudSystem(this.scene, {
      sunDir: this.sunDir,
      fogColor: this.fogColor,
      terrainHeight: (x, z) => this.terrainHeight(x, z),
      windX: this.windX,
      windZ: this.windZ,
    });
    this._linkCloudShadow();
  }

  // 비동기 구름 생성 (무거운 노이즈를 프레임 양보로 굽는다)
  async _buildCloudsAsync(onProg = null) {
    this.clouds = await CloudSystem.create(this.scene, {
      sunDir: this.sunDir,
      fogColor: this.fogColor,
      terrainHeight: (x, z) => this.terrainHeight(x, z),
      windX: this.windX,
      windZ: this.windZ,
    }, onProg);
    this._linkCloudShadow();
  }

  // 지형과 바다 셰이더에 구름 그림자 지도를 연결한다
  _linkCloudShadow() {
    this._frame = 0;
    // 지형·바다 셰이더가 같은 그림자 지도를 함께 본다 (객체 공유라 갱신 자동 반영)
    if (this.terrainUniforms) {
      this.terrainUniforms.uCloudShadow = this.clouds.shadowUniforms.uCloudShadow;
      this.terrainUniforms.uCloudShadowXform = this.clouds.shadowUniforms.uCloudShadowXform;
    }
    if (this.waterUniforms) {
      this.waterUniforms.uCloudShadow = this.clouds.shadowUniforms.uCloudShadow;
      this.waterUniforms.uCloudShadowXform = this.clouds.shadowUniforms.uCloudShadowXform;
    }
  }

  /** 렌더 직전 카메라 기반 갱신 (식생 선별 + 구름 체계 위임) */
  updateCamera(camera) {
    const camY = camera.position.y;
    // 타일 숲 보이기 숨기기 여섯 걸음마다 한 번만 따져본다
    const doVeg = (this._frame % 6) === 0;
    this._frame++;
    if (doVeg && (this.treeTiles || this.broadTiles)) {
      const hideHigh = camY > 7000;
      const lists = [this.treeTiles, this.broadTiles];
      for (const tiles of lists) {
        if (!tiles) continue;
        const far = tiles === this.treeTiles ? this._vegFar : this._broadFar;
        for (const m of tiles) {
          const t = m.userData.tile;
          if (!t) { m.visible = !hideHigh; continue; }
          if (hideHigh) { m.visible = false; continue; }
          const dx = camera.position.x - t.center.x;
          const dy = camera.position.y - t.center.y;
          const dz = camera.position.z - t.center.z;
          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) - t.radius;
          m.visible = dist < far;
        }
      }
    }
    // 구름 체계에 안개색을 넘기고 카메라 갱신을 맡긴다
    if (this.clouds) this.clouds.fogColor.copy(this.fogColor);
    if (this.clouds) this.clouds.updateCamera(camera);
    // 연무색은 안개 셰이더가 픽셀마다 시선과 태양각으로 직접 섞는다 (장면 전체 색 변경 없음)
  }

  /** 카메라/대상 위치에 따른 갱신 (그림자 카메라 추적, 안개 농도, 수면 애니메이션) */
  update(dt, focus, camAlt) {
    this.time += dt;
    this.sun.target.position.copy(focus);
    this.sun.position.copy(focus).addScaledVector(this.sunDir, 1200);
    // 동적 그림자 우선 범위 중심을 따라다닌다
    this._dynCenter.set(focus.x, focus.z);
    // 관제탑 회전 레이더
    if (this.radarBar) this.radarBar.rotation.y = this.time * 0.8;
    this.waterUniforms.uTime.value = this.time;
    this.windUniforms.uTime.value = this.time;
    this.terrainUniforms.uTimeC.value = this.time;
    // 구름 체계에 바람과 태양 방향을 넘기고 시간 갱신을 맡긴다
    if (this.clouds) {
      this.clouds.windX = this.windX;
      this.clouds.windZ = this.windZ;
      this.clouds.sunDir.copy(this.sunDir);
      this.clouds.update(dt, this.time);
    }
    // 관제탑 비컨 점멸
    if (this.beaconMat) this.beaconMat.color.setHex((this.time % 1.6) < 0.12 ? 0xff3030 : 0x551010);
  }

  /** PAPI 색상 갱신: 관측자 위치에서 본 진입각에 따라 백/적 */
  updatePAPI(eye) {
    const dx = eye.x - this.papiPos.x, dz = eye.z - this.papiPos.z;
    const dist = Math.hypot(dx, dz);
    const ang = Math.atan2(eye.y - this.papiPos.y, dist) * 180 / Math.PI;
    for (const p of this.papi) p.mesh.material.color.set(ang > p.angle ? 0xffffff : 0xff2010);
  }
}
