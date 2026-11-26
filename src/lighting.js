// 물리 방사 측정 단위계와 하늘, 태양, 반사 세기를 한곳에 모은다
import * as THREE from 'three';

// 직사 조도 (럭스 대신 쓰는 장면 단위 직사 세기)
export const SUN_E = 3.2;
// 실제 태양 반지름 각도 (라디안, 겉보기 지름 약 0.53도)
export const SUN_ANG_RADIUS = 0.004654;
// 화면에 보이는 태양 원반 휘도 상한 (선형 값)
export const SUN_DISK_L = 24;
// 하늘 수평 조도와 직사 수평 조도의 비율
export const SKY_IRR_RATIO = 0.25;
// 블룸 임계값과 하늘 평균 휘도의 비율 (T = 7 * 하늘 휘도)
export const BLOOM_T_MULT = 7.0;
// 직접 반사 하이라이트 상한
export const SPEC_CAP = 24;
// 바다 반짝임 상한
export const GLINT_MAX = 5;
// 발광 재질별 선형 휘도 모음 (블룸과 노출의 기준이 된다)
export const EMISSIVE = {
  abCore: 6, abDiamond: 4, abMid: 1.5, abOuter: 0.4, abLightCd: 6,
  missileMotor: 4, tracer: 4, flash: 10, fireball: 3,
  navLight: 2.5, strobe: 15, mfd: 0.10, hudGlass: 0.02
};
// 장면 전체 조명 상태 (하늘 측정값으로 매 부팅 갱신된다)
export const LIGHT = {
  skyMean: 0.16,
  skyZenith: new THREE.Color(0.07, 0.13, 0.26),
  skyHorizonSun: new THREE.Color(0.24, 0.26, 0.28),
  skyHorizonAnti: new THREE.Color(0.16, 0.20, 0.26),
  skyIrrH: 0.52,
  groundL: new THREE.Color(0.10, 0.11, 0.08),
  sunColor: new THREE.Color(0xfff0da),
  exposure: 1.0,
  bloomT: 1.15,
  envTex: null,
  quality: 'high'
};

// 셰이더 가드가 이미 걸렸는지 표시한다
let guardsDone = false;

// 직접 반사값이 비정상적으로 치솟는 것을 막는 가드를 건다
export function installShaderGuards() {
  if (guardsDone) return;
  guardsDone = true;
  const key = 'lights_fragment_end';
  const src = THREE.ShaderChunk[key];
  if (!src || src.indexOf('uSpecCapGuard') !== -1) return;
  const cap = String(SPEC_CAP) + '.0';
  let tail = '\n  // 직접 반사 상한 가드\n';
  tail += '  reflectedLight.directSpecular = min( reflectedLight.directSpecular, vec3( ' + cap + ' ) );\n';
  // 바깥 광택 반사 변수가 있는 재질에만 해당 줄을 추가한다
  if (src.indexOf('clearcoatSpecularDirect') !== -1) {
    tail += '  #ifdef CLEARCOAT\n';
    tail += '    reflectedLight.clearcoatSpecularDirect = min( reflectedLight.clearcoatSpecularDirect, vec3( ' + cap + ' ) );\n';
    tail += '  #endif\n';
  }
  tail += '  // uSpecCapGuard\n';
  THREE.ShaderChunk[key] = src + tail;
}

// 따로 세기가 필요한 재질 목록 (장면 환경맵 경로가 개별 세기를 덮기 때문이다)
const envList = [];

// 개별 세기가 필요한 재질을 등록한다
export function registerEnvMaterial(mat, intensity) {
  if (!mat) return;
  // 세기를 넘기지 않아도 GLSL IBL이 0이 되지 않도록 안전한 기본값을 보장한다
  const val = intensity ?? mat.envMapIntensity ?? 1.0;
  const found = envList.find((e) => e.mat === mat);
  if (found) {
    found.intensity = val;
  } else {
    envList.push({ mat, intensity: val });
  }
  if (LIGHT.envTex) {
    mat.envMap = LIGHT.envTex;
    mat.envMapIntensity = val;
  }
}

// 구운 환경맵을 등록된 재질에 나눠준다
export function syncEnvMaterials(envTex) {
  LIGHT.envTex = envTex || null;
  for (const e of envList) {
    if (!e.mat) continue;
    e.mat.envMap = LIGHT.envTex;
    e.mat.envMapIntensity = e.intensity;
    e.mat.needsUpdate = false;
  }
}
