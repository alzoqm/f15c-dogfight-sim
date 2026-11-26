// 볼류메트릭 적운 구름과 권운과 구름 그림자 지도를 담당한다
import * as THREE from 'three';
import { SUN_E, LIGHT } from './lighting.js';

// 품질별 행진 걸음수 모음 (본행진 걸음수 더하기 빛행진 걸음수)
// 로그 깊이 버퍼 환경에서는 early-Z 가 꺼져 구름 픽셀 비용이 프레임 시간을 크게 먹는다.
// 실전 60fps 이상을 기준으로 걸음 수를 낮추고, 빈 구간 건너뛰기와 조기 탈출로 품질 손실 없이 비용을 줄인다.
const QUALITY_STEPS = {
  low: { steps: 6, light: 2 },
  medium: { steps: 10, light: 2 },
  high: { steps: 16, light: 3 },
  ultra: { steps: 24, light: 4 },
};

// 행진 상한 (셰이더 고정 반복 횟수, 품질 표의 최댓값과 맞춘다)
const MAX_STEPS = 24;
const MAX_LIGHT_STEPS = 4;
// 이 거리보다 멀면 걸음 수를 절반으로 줄인다 (화면에서 차지하는 크기가 작다)
const HALF_STEP_DIST = 25000;
// 투과율이 이보다 낮으면 더 볼 것이 없어 반복을 끝낸다
const TRANSMIT_EPS = 0.04;

// 그림자 지도 한 변 크기 (미터 단위 정사각형 영역)
const SHADOW_SIZE = 140000;
// 구름 밑면 기준 고도 (응결 고도 근처 값)
const CLOUD_BASE_ALT = 1200;
// 볼륨 노이즈 한 변 복셀 수 (타일 가능 구조, 부팅 속도 확보)
// 32 세제곱 = 32,768 복셀. 48 세제곱(110,592)보다 부팅이 약 3.4배 빠르고 VRAM 도 작다.
// LinearFilter 보간이 있어 이산 복셀 이음매가 보이지 않는다.
const NOISE_SIZE = 32;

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

// 결정적 난수 발생기 (동일 배치를 재현한다)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 0부터 1 사이로 고정한다
function clamp01(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x;
}

// 부드러운 0부터 1 곡선 (가장자리 순서가 뒤바뀌지 않게 둔다)
function smooth01(x) {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
}

// 타일 가능 값 노이즈 기반 볼륨 질감을 만든다 (지 슬라이스 단위 제너레이터)
function* buildVolumeTextureGen(size, seed) {
  const rand = mulberry32(seed);
  const perm = new Uint8Array(512);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = (rand() * (i + 1)) | 0;
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const fade = (t) => t * t * (3 - 2 * t);
  // 격자 해시값을 읽는다
  function hash3(ix, iy, iz) {
    return perm[(ix + perm[(iy + perm[iz & 255]) & 255]) & 255] / 255;
  }
  // 삼선형 보간 값 노이즈 (입력 좌표는 복셀 단위이며 영역 끝에서 이어진다)
  function vnoise(x, y, z) {
    let xi = Math.floor(x);
    let yi = Math.floor(y);
    let zi = Math.floor(z);
    const xf = x - xi;
    const yf = y - yi;
    const zf = z - zi;
    const u = fade(xf);
    const v = fade(yf);
    const w = fade(zf);
    const x0 = ((xi % size) + size) % size;
    const y0 = ((yi % size) + size) % size;
    const z0 = ((zi % size) + size) % size;
    const x1 = (x0 + 1) % size;
    const y1 = (y0 + 1) % size;
    const z1 = (z0 + 1) % size;
    const c000 = hash3(x0, y0, z0);
    const c100 = hash3(x1, y0, z0);
    const c010 = hash3(x0, y1, z0);
    const c110 = hash3(x1, y1, z0);
    const c001 = hash3(x0, y0, z1);
    const c101 = hash3(x1, y0, z1);
    const c011 = hash3(x0, y1, z1);
    const c111 = hash3(x1, y1, z1);
    const x00 = c000 + u * (c100 - c000);
    const x10 = c010 + u * (c110 - c010);
    const x01 = c001 + u * (c101 - c001);
    const x11 = c011 + u * (c111 - c011);
    const y00 = x00 + v * (x10 - x00);
    const y01 = x01 + v * (x11 - x01);
    return y00 + w * (y01 - y00);
  }
  // 여러 옥타브 합성 (진동수가 정수 배수라 영역 끝에서 이어진다)
  function fbm(x, y, z, oct) {
    let s = 0;
    let a = 0.5;
    let n = 0;
    let f = 1;
    for (let i = 0; i < oct; i++) {
      s += a * vnoise(x * f, y * f, z * f);
      n += a;
      a *= 0.5;
      f *= 2;
    }
    return n > 0 ? s / n : 0;
  }
  const data = new Uint8Array(size * size * size * 4);
  const baseF = 4;
  const ox = 13.7;
  const oy = 7.1;
  const oz = 5.3;
  let k = 0;
  for (let z = 0; z < size; z++) {
    const nz = (z / size) * baseF;
    for (let y = 0; y < size; y++) {
      const ny = (y / size) * baseF;
      for (let x = 0; x < size; x++) {
        const nx = (x / size) * baseF;
        const r = fbm(nx, ny, nz, 3);
        const b = 1 - Math.abs(2 * fbm(nx + ox, ny + oy, nz + oz, 2) - 1);
        const d = vnoise(nx * 4, ny * 4, nz * 4);
        data[k] = Math.round(clamp01(r) * 255);
        data[k + 1] = Math.round(clamp01(b) * 255);
        data[k + 2] = Math.round(clamp01(d) * 255);
        data[k + 3] = 255;
        k += 4;
      }
    }
    // 네 장 슬라이스마다 프레임을 양보해 로딩 화면이 멈추지 않게 한다
    if ((z & 3) === 3) yield (z + 1) / size;
  }
  yield 1;
  const tex = new THREE.Data3DTexture(data, size, size, size);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.wrapR = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

// 동기 호출 호환용 얇은 포장 (제너레이터를 한 번에 돌린다)
function buildVolumeTexture(size, seed) {
  return runSync(buildVolumeTextureGen(size, seed));
}

// 적운 본체 정점 셰이더 (상자 프록시 출입점을 세계 좌표로 넘긴다)
const CLOUD_VERT = /* glsl */`
attribute float aSeed;
attribute float aFade;
uniform vec2 uWindOffset;
varying vec3 vWorld;
varying vec3 vCenter;
varying vec3 vRadius;
varying float vSeed;
varying float vFade;
varying float vDist;
#include <logdepthbuf_pars_vertex>
bool isPerspectiveMatrix( mat4 m ) { return m[ 2 ][ 3 ] == - 1.0; }
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  wp.xz += uWindOffset;
  vWorld = wp.xyz;
  vec4 cp = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vCenter = cp.xyz;
  vCenter.xz += uWindOffset;
  vec3 sc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vRadius = max(sc * 0.5, vec3(1.0, 1.0, 1.0));
  vSeed = aSeed;
  vFade = aFade;
  vDist = distance(cameraPosition, wp.xyz);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
}
`;

// 적운 본체 조각 셰이더 (상자 구간 행진과 빛 행진과 산란을 계산한다)
const CLOUD_FRAG = /* glsl */`
uniform sampler3D uNoise;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uGroundL;
uniform vec3 uFogColor;
uniform vec2 uWindOffset;
uniform float uTime;
uniform int uSteps;
uniform int uLightSteps;
uniform float uCoverage;
uniform float uErode;
uniform float uSunK;
uniform float uDensity;
varying vec3 vWorld;
varying vec3 vCenter;
varying vec3 vRadius;
varying float vSeed;
varying float vFade;
varying float vDist;
#include <logdepthbuf_pars_fragment>
out vec4 outColor;
// 길이가 없는 벡터를 안전하게 단위화한다
vec3 safeDir(vec3 v) {
  float l = length(v);
  return v / max(l, 0.0001);
}
// 단일 로브 산란 위상 함수
float hgLobe(float c, float g) {
  float g2 = g * g;
  float d = max(1.0 + g2 - 2.0 * g * c, 0.001);
  return (1.0 - g2) / pow(d, 1.5);
}
// 화면 격자 지터 난수
float ignoise(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}
// 국소 좌표 밀도 (원형 수평 마스크와 돔형 수직 마스크와 침식을 합성한다)
float densityAt(vec3 lp, float seed) {
  vec3 uvw = lp * 0.5 + 0.5;
  float h01 = clamp(lp.y * 0.5 + 0.5, 0.0, 1.0);
  float rXZ = length(lp.xz);
  vec3 buv = fract(uvw * vec3(0.6, 0.8, 0.6) + vec3(seed * 0.37, seed * 0.11, seed * 0.23));
  float baseN = texture(uNoise, buv).r;
  float rWarp = rXZ + (baseN - 0.5) * 0.35;
  float radialMask = 1.0 - smoothstep(0.32, 0.88, rWarp);
  float vMask = smoothstep(0.02, 0.16, h01) * (1.0 - smoothstep(0.55 - 0.25 * rXZ * rXZ, 0.96, h01));
  vec3 duv = fract(uvw * vec3(2.4, 3.2, 2.4) + vec3(seed * 0.73, uTime * 0.004, seed * 0.29));
  float det = texture(uNoise, duv).g;
  float shaped = baseN * radialMask * vMask;
  float d = shaped * uCoverage - (1.0 - det) * uErode * (0.35 + 0.65 * h01);
  return clamp(d, 0.0, 1.0);
}
// 태양 방향 광학 깊이 (세 옥타브를 같은 비중으로 합성한다)
float lightDepth(vec3 pw, float seed) {
  int m = clamp(uLightSteps, 1, 4);
  vec3 cc2 = vCenter;
  vec3 hd2 = max(vRadius, vec3(1.0, 1.0, 1.0));
  vec3 sd = safeDir(uSunDir);
  float acc = 0.0;
  float wsum = 0.0;
  for (int j = 0; j < 4; j++) {
    if (j >= m) break;
    float fj = float(j) + 0.5;
    vec3 q = pw + sd * (fj * 260.0);
    vec3 lq = (q - cc2) / hd2;
    float inside = step(abs(lq.x), 1.0) * step(abs(lq.y), 1.0) * step(abs(lq.z), 1.0);
    float oct = mod(float(j), 3.0);
    float sc = (oct < 0.5) ? 1.0 : ((oct < 1.5) ? 0.5 : 0.25);
    vec3 suv = fract((lq * 0.5 + 0.5) * sc + vec3(seed * 0.37, seed * 0.11, seed * 0.53));
    float dn = texture(uNoise, suv).r;
    acc += 0.5 * dn * inside;
    wsum += 0.5;
  }
  return acc / max(wsum, 0.001) * float(m);
}
void main() {
  #include <logdepthbuf_fragment>
  vec3 ro = cameraPosition;
  vec3 toExit = vWorld - ro;
  float camDist = max(length(toExit), 0.0001);
  vec3 rd = toExit / camDist;
  vec3 cc = vCenter;
  vec3 hd = max(vRadius, vec3(1.0, 1.0, 1.0));
  vec3 srd = rd;
  if (abs(srd.x) < 0.000001) srd.x = 0.000001;
  if (abs(srd.y) < 0.000001) srd.y = 0.000001;
  if (abs(srd.z) < 0.000001) srd.z = 0.000001;
  vec3 invD = vec3(1.0) / srd;
  vec3 tA = (cc - hd - ro) * invD;
  vec3 tB = (cc + hd - ro) * invD;
  vec3 tMin = min(tA, tB);
  vec3 tMax = max(tA, tB);
  float tNear = max(max(tMin.x, tMin.y), tMin.z);
  float tFar = min(min(tMax.x, tMax.y), tMax.z);
  tNear = max(tNear, 0.0);
  if (tFar <= tNear) discard;
  float segLen = min(tFar - tNear, 4.0 * (hd.x + hd.y + hd.z));
  if (segLen <= 1.0) discard;
  int n = uSteps;
  if (camDist > ${HALF_STEP_DIST.toFixed(1)}) n = n / 2;
  n = clamp(n, 2, 24);
  float gr = 1.12;
  float gn = pow(gr, float(n));
  float dt0 = segLen * (gr - 1.0) / max(gn - 1.0, 0.001);
  float jit = ignoise(gl_FragCoord.xy);
  float t = tNear + dt0 * jit;
  float stepL = dt0;
  vec3 sunS = safeDir(uSunDir);
  float cosS = clamp(dot(rd, sunS), -1.0, 1.0);
  float phase = 0.7 * hgLobe(cosS, 0.6) + 0.3 * hgLobe(cosS, -0.25);
  phase = max(phase, 0.0) * 0.6;
  // 은빛 테두리용 강한 전방 미 산란 로브 (태양을 등지면 자연히 0에 가깝다)
  float phaseFwd = max(hgLobe(cosS, 0.86), 0.0);
  float T = 1.0;
  vec3 lum = vec3(0.0);
  // 빈 구간 건너뛰기: 상자 밖이거나 상자 안이라도 밀도가 0인 구간은 두 배 걸음으로 지나간다
  for (int i = 0; i < 24; i++) {
    if (i >= n) break;
    float tm = t + stepL * 0.5;
    if (tm > tNear + segLen) break;
    vec3 pw = ro + rd * tm;
    vec3 lp = (pw - cc) / hd;
    float inBox = step(abs(lp.x), 1.0) * step(abs(lp.y), 1.0) * step(abs(lp.z), 1.0);
    float adv = 2.0;
    if (inBox > 0.5) {
      float d = densityAt(lp, vSeed);
      if (d > 0.004) {
        adv = 1.0;
        float hfrac = clamp(lp.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 amb = mix(uGroundL, uSkyZenith, hfrac);
        float ld = lightDepth(pw, vSeed);
        float tauSun = ld * 260.0 * uDensity + d * stepL * uDensity * 1.5;
        float beer = exp(-max(tauSun, 0.0));
        float powder = 1.0 - exp(-max(d * stepL * uDensity * 2.0, 0.0));
        float ms = (0.5 * beer + 0.5 * beer * beer + 0.5 * beer * beer * beer) / 1.5;
        // 바닥으로 스며드는 푸른 하늘 바운스와 지면 반사 (파우더 다중 산란 보강)
        float skyW = (1.0 - hfrac) * (0.4 + 0.6 * (1.0 - beer));
        vec3 skyBounce = uSkyZenith * (0.10 + 0.26 * skyW + 0.18 * ms) + uGroundL * (0.10 * (1.0 - hfrac));
        // 실버 라이닝: 태양 쪽 얇은 가장자리에서 앞으로 강하게 퍼지는 미 산란
        float edgeW = 1.0 - smoothstep(0.05, 0.62, d);
        float silver = min(phaseFwd * edgeW * beer * (0.35 + 0.65 * (1.0 - hfrac)), 1.3);
        vec3 S = amb * (0.90 + 0.10 * powder) + skyBounce
               + uSunColor * (uSunK * phase * (beer * 0.75 + 0.45 * ms) * (0.45 + 0.55 * powder))
               + uSunColor * (uSunK * 0.16 * silver * (0.5 + 0.5 * powder));
        float od = d * stepL * uDensity;
        float a = 1.0 - exp(-max(od, 0.0));
        lum += T * S * a;
        T *= 1.0 - a;
        if (T < ${TRANSMIT_EPS.toFixed(3)}) break;
      } else {
        adv = 1.75;
      }
    }
    t += stepL * adv;
    stepL *= gr;
  }
  float alpha = clamp(1.0 - T, 0.0, 1.0);
  float farFade = 1.0 - smoothstep(40000.0, 90000.0, camDist);
  float fade = clamp(vFade, 0.0, 1.0) * farFade;
  vec3 col = lum;
  col *= fade;
  alpha *= fade;
  if (alpha < 0.004) discard;
  float fogF = 1.0 - exp(-max(camDist, 0.0) * 0.000012);
  col = mix(col, uFogColor * alpha, clamp(fogF, 0.0, 1.0));
  // Beer/파우더 감쇠가 자연 상한 역할을 한다 (하드 클램프 없음, 상면 휘도 0.6~0.8 목표)
  outColor = vec4(col, alpha);
}
`;

// 권운 평면 정점 셰이더
const CIRRUS_VERT = /* glsl */`
varying vec3 vWorldC;
varying float vDistC;
#include <logdepthbuf_pars_vertex>
bool isPerspectiveMatrix( mat4 m ) { return m[ 2 ][ 3 ] == - 1.0; }
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldC = wp.xyz;
  vDistC = distance(cameraPosition, wp.xyz);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
}
`;

// 권운 평면 조각 셰이더 (얇은 줄무늬를 낮은 대비로 그린다)
const CIRRUS_FRAG = /* glsl */`
uniform vec3 uFogColor;
uniform float uTime;
uniform vec2 uWindVel;
uniform float uCirrusK;
uniform float uCirrusA;
varying vec3 vWorldC;
varying float vDistC;
#include <logdepthbuf_pars_fragment>
out vec4 outColor;
// 2차원 해시값
float chash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
// 2차원 값 노이즈
float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = chash(i);
  float b = chash(i + vec2(1.0, 0.0));
  float c = chash(i + vec2(0.0, 1.0));
  float d = chash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// 2차원 난류 합성
float fbm2(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  float n = 0.0;
  for (int k = 0; k < 4; k++) {
    s += a * vnoise2(p);
    n += a;
    p = p * 2.03 + 17.3;
    a *= 0.5;
  }
  return s / max(n, 0.001);
}
void main() {
  #include <logdepthbuf_fragment>
  vec2 uv = vWorldC.xz * 0.000008 + uWindVel * uTime * 0.00004;
  float f = fbm2(uv * vec2(1.0, 2.6));
  float f2 = fbm2(uv * 2.7 + 13.7);
  float m = f * 0.65 + f2 * 0.35;
  float a = smoothstep(0.52, 0.85, m) * uCirrusA;
  float farFade = 1.0 - smoothstep(60000.0, 110000.0, vDistC);
  a *= farFade;
  if (a < 0.004) discard;
  vec3 col = mix(uFogColor, vec3(1.0, 1.0, 1.0), 0.55) * uCirrusK;
  col = min(col, vec3(1.05));
  float fogF = 1.0 - exp(-max(vDistC, 0.0) * 0.000008);
  col = mix(col, uFogColor, clamp(fogF, 0.0, 1.0));
  outColor = vec4(col * a, a);
}
`;

export class CloudSystem {
  constructor(scene, { sunDir, fogColor, terrainHeight, windX, windZ, noiseTex } = {}) {
    // 장면과 외부 입력값을 보관한다
    this.scene = scene;
    const sd = sunDir && isFinite(sunDir.x) ? sunDir : new THREE.Vector3(0.4, 0.6, 0.2);
    const sl = sd.length();
    this.sunDir = sl > 0.0001 ? sd.clone().divideScalar(sl) : new THREE.Vector3(0.4, 0.6, 0.2).normalize();
    this.fogColor = fogColor ? fogColor.clone() : new THREE.Color(0.16, 0.2, 0.26);
    this.terrainHeight = typeof terrainHeight === 'function' ? terrainHeight : () => 0;
    this.windX = typeof windX === 'number' && isFinite(windX) ? windX : 3;
    this.windZ = typeof windZ === 'number' && isFinite(windZ) ? windZ : 1;
    // 시간과 바람 이동량을 보관한다
    this._time = 0;
    this._windOX = 0;
    this._windOZ = 0;
    this._frame = 0;
    this._quality = 'high';
    // 조명 기준값을 보관한다 (이득 하드코딩 방지용)
    this._light = LIGHT;
    // 볼륨 노이즈 질감을 만든다 (미리 구운 것을 받으면 재사용한다)
    this.noiseTex = (noiseTex && noiseTex.isData3DTexture) ? noiseTex : buildVolumeTexture(NOISE_SIZE, 77);
    // 구름 셀을 만든다
    this.cells = this._buildCells();
    this.order = this.cells.map((c, i) => i);
    // 적운 프록시 그물망을 만든다
    this._buildCloudMesh();
    // 권운 평면을 만든다
    this._buildCirrus();
    // 그림자 지도를 만든다
    this._shadowSize = SHADOW_SIZE;
    this._shadowBaseX = -SHADOW_SIZE / 2;
    this._shadowBaseZ = -SHADOW_SIZE / 2;
    this._cloudBaseAlt = CLOUD_BASE_ALT;
    this._shadowCanvas = document.createElement('canvas');
    this._shadowCanvas.width = 512;
    this._shadowCanvas.height = 512;
    this._shadowTex = new THREE.CanvasTexture(this._shadowCanvas);
    this._shadowTex.flipY = false;
    this._shadowTex.colorSpace = THREE.NoColorSpace;
    this._shadowTex.wrapS = THREE.ClampToEdgeWrapping;
    this._shadowTex.wrapT = THREE.ClampToEdgeWrapping;
    this._shadowTex.magFilter = THREE.LinearFilter;
    this._shadowTex.minFilter = THREE.LinearFilter;
    this._shadowTex.generateMipmaps = false;
    this.shadowUniforms = {
      uCloudShadow: { value: this._shadowTex },
      uCloudShadowXform: {
        value: new THREE.Vector4(
          this._shadowBaseX,
          this._shadowBaseZ,
          1 / this._shadowSize,
          this._cloudBaseAlt
        ),
      },
    };
    this.setQuality('high');
    this.setAtmosphere(LIGHT);
    this._paintShadow();
  }

  // 비동기 생성 (무거운 3차원 노이즈를 프레임 양보로 굽는다)
  static async create(scene, opts = {}, onProg = null) {
    const tex = await runBudget(buildVolumeTextureGen(NOISE_SIZE, 77), onProg, 8);
    const sys = new CloudSystem(scene, { ...opts, noiseTex: tex });
    return sys;
  }

  // 적운 셀 목록을 만든다 (적운과 층적운 데크 혼합)
  _buildCells() {
    const rnd = mulberry32(1237);
    const cells = [];
    // 셀 하나를 추가하고 지형 돌출 페이드를 계산한다
    const pushCell = (x, y, z, rx, ry, rz) => {
      let fade = 1;
      try {
        const g = this.terrainHeight(x, z);
        const gg = typeof g === 'number' && isFinite(g) ? Math.max(g, 0) : 0;
        fade = smooth01((y - ry - gg - 60) / 540);
      } catch (err) {
        fade = 1;
      }
      cells.push({ x, y, z, rx, ry, rz, seed: rnd(), fade });
    };
    // 뿔 모양 적운 150개 (너비 600부터 3000미터, 고도 1200부터 3400미터)
    for (let i = 0; i < 150; i++) {
      const a = rnd() * Math.PI * 2;
      const r = 3000 + Math.pow(rnd(), 0.7) * 57000;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = 1200 + rnd() * 2200;
      const rx = 300 + rnd() * rnd() * 1200;
      const ry = 150 + rnd() * 350;
      const rz = rx * (0.6 + rnd() * 0.5);
      pushCell(x, y, z, rx, ry, rz);
    }
    // 납작한 층적운 데크 48개 (무리 6개로 묶는다)
    for (let gi = 0; gi < 6; gi++) {
      const a = rnd() * Math.PI * 2;
      const r = 8000 + rnd() * 45000;
      const cx = Math.cos(a) * r;
      const cz = Math.sin(a) * r;
      const cy = 1350 + rnd() * 350;
      for (let j = 0; j < 8 && cells.length < 250; j++) {
        const dx = (rnd() + rnd() + rnd() - 1.5) * 2 * 6000;
        const dz = (rnd() + rnd() + rnd() - 1.5) * 2 * 4200;
        const rx = 1200 + rnd() * 300;
        const ry = 120 + rnd() * 100;
        const rz = 800 + rnd() * 400;
        pushCell(cx + dx, cy + rnd() * 120, cz + dz, rx, ry, rz);
      }
    }
    return cells.slice(0, 250);
  }

  // 상자 프록시 인스턴스 그물망을 만든다
  _buildCloudMesh() {
    const count = this.cells.length;
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const seeds = new Float32Array(count);
    const fades = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      seeds[i] = this.cells[i].seed;
      fades[i] = this.cells[i].fade;
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));
    geo.setAttribute('aFade', new THREE.InstancedBufferAttribute(fades, 1));
    const L = this._light || LIGHT || {};
    const skyZ = L.skyZenith ? L.skyZenith.clone() : new THREE.Color(0.07, 0.13, 0.26);
    const gnd = L.groundL ? L.groundL.clone() : new THREE.Color(0.1, 0.11, 0.08);
    const sunC = L.sunColor ? L.sunColor.clone() : new THREE.Color(0xfff0da);
    this._uniforms = {
      uNoise: { value: this.noiseTex },
      uSunDir: { value: this.sunDir.clone() },
      uSunColor: { value: sunC },
      uSkyZenith: { value: skyZ },
      uGroundL: { value: gnd },
      uFogColor: { value: this.fogColor.clone() },
      uWindOffset: { value: new THREE.Vector2(0, 0) },
      uTime: { value: 0 },
      uSteps: { value: QUALITY_STEPS.high.steps },
      uLightSteps: { value: QUALITY_STEPS.high.light },
      uCoverage: { value: 2.2 },
      uErode: { value: 0.9 },
      uSunK: { value: 1.6 },
      uDensity: { value: 0.0035 },
    };
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: this._uniforms,
      vertexShader: CLOUD_VERT,
      fragmentShader: CLOUD_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.BackSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, count);
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;
    this.cloudMesh = mesh;
    this._writeInstances();
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
  }

  // 인스턴스 행렬과 속성을 순서대로 기록한다
  _writeInstances() {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scl = new THREE.Vector3();
    const geo = this.cloudMesh.geometry;
    const seedAttr = geo.getAttribute('aSeed');
    const fadeAttr = geo.getAttribute('aFade');
    for (let k = 0; k < this.order.length; k++) {
      const cell = this.cells[this.order[k]];
      pos.set(cell.x, cell.y, cell.z);
      scl.set(cell.rx * 2, cell.ry * 2, cell.rz * 2);
      m.compose(pos, q, scl);
      this.cloudMesh.setMatrixAt(k, m);
      seedAttr.setX(k, cell.seed);
      fadeAttr.setX(k, cell.fade);
    }
    this.cloudMesh.instanceMatrix.needsUpdate = true;
    seedAttr.needsUpdate = true;
    fadeAttr.needsUpdate = true;
  }

  // 고도 9킬로미터 권운 평면을 만든다
  _buildCirrus() {
    const geo = new THREE.PlaneGeometry(130000, 130000, 1, 1);
    this._cirrusUniforms = {
      uFogColor: { value: this.fogColor.clone() },
      uTime: { value: 0 },
      uWindVel: { value: new THREE.Vector2(this.windX, this.windZ) },
      uCirrusK: { value: 0.9 },
      uCirrusA: { value: 0.5 },
    };
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: this._cirrusUniforms,
      vertexShader: CIRRUS_VERT,
      fragmentShader: CIRRUS_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
      fog: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(0, 9000, 0);
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    this.cirrusMesh = mesh;
    this.scene.add(mesh);
  }

  // 그림자 캔버스에 셀 그림자를 부드럽게 굽는다
  _paintShadow() {
    const c = this._shadowCanvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const S = c.width;
    const size = this._shadowSize;
    const ox = this._shadowBaseX;
    const oz = this._shadowBaseZ;
    ctx.clearRect(0, 0, S, S);
    const sy = Math.max(this.sunDir.y, 0.15);
    const shx = this.sunDir.x / sy;
    const shz = this.sunDir.z / sy;
    for (const cell of this.cells) {
      const lift = Math.max(cell.y - this._cloudBaseAlt, 0);
      const sx = cell.x - shx * lift * 0.9;
      const sz = cell.z - shz * lift * 0.9;
      const u = (sx - ox) / size;
      const v = (sz - oz) / size;
      if (u < -0.1 || u > 1.1 || v < -0.1 || v > 1.1) continue;
      const px = u * S;
      const py = v * S;
      const pr = Math.max((cell.rx / size) * S * 1.6, 2);
      const dark = 0.08 + 0.34 * clamp01(cell.fade);
      const g = ctx.createRadialGradient(px, py, 0, px, py, pr);
      g.addColorStop(0, 'rgba(16,20,28,' + dark.toFixed(3) + ')');
      g.addColorStop(0.6, 'rgba(16,20,28,' + (dark * 0.45).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(16,20,28,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    this._shadowTex.needsUpdate = true;
  }

  // 시간과 바람 이동과 그림자 원점을 갱신한다
  update(dt, time) {
    const step = typeof dt === 'number' && isFinite(dt) && dt > 0 ? Math.min(dt, 0.5) : 0;
    if (typeof time === 'number' && isFinite(time)) this._time = time;
    else this._time += step;
    this._windOX += this.windX * step;
    this._windOZ += this.windZ * step;
    const half = this._shadowSize / 2;
    if (this._windOX > half || this._windOX < -half) this._windOX %= half;
    if (this._windOZ > half || this._windOZ < -half) this._windOZ %= half;
    if (this._uniforms) {
      this._uniforms.uTime.value = this._time;
      this._uniforms.uWindOffset.value.set(this._windOX, this._windOZ);
      this._uniforms.uSunDir.value.copy(this.sunDir);
    }
    if (this._cirrusUniforms) {
      this._cirrusUniforms.uTime.value = this._time;
      this._cirrusUniforms.uWindVel.value.set(this.windX, this.windZ);
    }
    if (this.shadowUniforms) {
      this.shadowUniforms.uCloudShadowXform.value.set(
        this._shadowBaseX + this._windOX,
        this._shadowBaseZ + this._windOZ,
        1 / this._shadowSize,
        this._cloudBaseAlt
      );
    }
  }

  // 카메라 기준으로 먼 것부터 다시 정렬하고 앞뒤 순서를 맞춘다
  updateCamera(camera) {
    if (!camera || !camera.position) return;
    this._frame++;
    const cy = camera.position.y;
    if (this.cloudMesh && this.cirrusMesh) {
      if (cy > 5500) {
        this.cloudMesh.renderOrder = 5;
        this.cirrusMesh.renderOrder = 6;
      } else {
        this.cloudMesh.renderOrder = 6;
        this.cirrusMesh.renderOrder = 5;
      }
    }
    if (this._uniforms) this._uniforms.uFogColor.value.copy(this.fogColor);
    if (this._cirrusUniforms) this._cirrusUniforms.uFogColor.value.copy(this.fogColor);
    if (this._frame % 6 !== 0) return;
    const cx = camera.position.x - this._windOX;
    const cyy = camera.position.y;
    const cz = camera.position.z - this._windOZ;
    for (const cell of this.cells) {
      const dx = cell.x - cx;
      const dy = cell.y - cyy;
      const dz = cell.z - cz;
      cell._d = dx * dx + dy * dy + dz * dz;
    }
    this.order.sort((a, b) => this.cells[b]._d - this.cells[a]._d);
    this._writeInstances();
  }

  // 품질을 바꾸고 행진 걸음수를 맞춘다
  setQuality(key) {
    const q = QUALITY_STEPS[key] || QUALITY_STEPS.high;
    this._quality = QUALITY_STEPS[key] ? key : 'high';
    if (this._uniforms) {
      this._uniforms.uSteps.value = Math.max(2, Math.min(MAX_STEPS, q.steps));
      this._uniforms.uLightSteps.value = Math.max(1, Math.min(MAX_LIGHT_STEPS, q.light));
    }
  }

  // 조명값을 받아 구름 색과 이득을 맞춘다
  setAtmosphere(light) {
    const L = light || this._light || LIGHT || {};
    this._light = L;
    const sunE = typeof SUN_E === 'number' && SUN_E > 0 ? SUN_E : 3.2;
    let top = 0.7;
    if (L.cloudTop && L.cloudTop > 0) top = Math.min(0.8, Math.max(0.6, L.cloudTop));
    const gain = top / 0.7;
    if (this._uniforms) {
      if (L.sunColor) this._uniforms.uSunColor.value.copy(L.sunColor);
      if (L.skyZenith) this._uniforms.uSkyZenith.value.copy(L.skyZenith);
      if (L.groundL) this._uniforms.uGroundL.value.copy(L.groundL);
      if (this.fogColor) this._uniforms.uFogColor.value.copy(this.fogColor);
      else if (L.skyHorizonAnti) this._uniforms.uFogColor.value.copy(L.skyHorizonAnti);
      this._uniforms.uSunK.value = 1.6 * gain * (sunE / 3.2);
    }
    if (this._cirrusUniforms) {
      if (this.fogColor) this._cirrusUniforms.uFogColor.value.copy(this.fogColor);
      else if (L.skyHorizonAnti) this._cirrusUniforms.uFogColor.value.copy(L.skyHorizonAnti);
      this._cirrusUniforms.uCirrusK.value = 0.9 * gain;
    }
    this._paintShadow();
  }
}
