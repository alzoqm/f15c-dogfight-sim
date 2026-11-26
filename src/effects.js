// 파티클 효과: 다단계 폭발(섬광→불덩이→연기 기둥), 파편 꼬리, 충격파 링,
// 피격 스파크, 흙먼지·물보라, 베이퍼 콘. 모든 텍스처는 절차적으로 생성한다.
import * as THREE from 'three';
import { clamp, lerp } from './math.js';
import { SUN_E, EMISSIVE, LIGHT } from './lighting.js';

// ------------------------------------------------------------------ 목표 크기·지속 시간 상수
// size=1 기준 미터/초. 실제 값은 explosion(size) 배. 입자 개수가 아니라 이 목표값으로 맞춘다.
// 투영 검산: gl_PointSize = size * viewH/(2*tan(fov/2)) / dist → size는 세계공간 지름(m).
//   300 m, fov 40°에서 25 m 지름 = 25/(600*tan20°) = 화면 높이의 11.5% ≈ 화면 폭의 8%.
const FX = {
  FLASH_D: 5,          // 순간 섬광 지름
  FLASH_LIFE: 0.12,    // 섬광 및 점광원 지속
  STAR_D: 26,          // 별 모양(스타버스트) 백열 섬광 지름
  STAR_LIFE: 0.26,
  PLASMA_D: 9,         // 백열→호박색 플라스마 코어 지름
  PLASMA_LIFE: 1.1,
  SHOCK_D_END: 30,     // 충격파 링 최종 지름
  SHOCK_LIFE: 0.3,
  SHOCK_LAG_LIFE: 0.62,// 뒤늦게 따라오는 응결 고리 수명
  FIREBALL_D: 17,      // 불덩이 목표 지름 (size=1.5 → 25.5 m)
  FIREBALL_LIFE: 2.6,  // 불덩이(외곽) 지속
  SMOKE_D_START: 12,   // 연기 퍼프 초기 지름
  SMOKE_D_END: 45,     // 연기 구름 최종 지름 (size=1.5 → 67.5 m)
  SMOKE_LIFE: 25,      // 공중 격추 연기 지속
  SMOKE_FADE: 0.75,    // 연기 알파 감쇠 지수 (낮을수록 오래 진하게 남음)
  SMOKE_WIND: 0.25,    // 상층풍 적용 비율 (16초에 약 35 m 이동)
  TRAIL_INTERVAL: 0.045,// 파편 연기 방출 간격
  TRAIL_LIFE: 2.5,     // 꼬리 퍼프 지속 (1~3초에 옅어짐)
  TRAIL_D_END: 10,     // 꼬리 퍼프 최종 지름
  DUST_LIFE: 12,       // 흙먼지 지속
  SPRAY_LIFE: 3,       // 물보라 지속
  SPLASH_LIFE: 1.7,    // 수면 명중 물기둥 지속
  EMBER_LIFE: 2.2,     // 백열 금속 불티 수명
  EMBER_D: 2.4,        // 불티 목표 지름
  MUZZLE_D: 4.2,       // 총구 화염 지름
  MUZZLE_LIFE: 0.075,
  GUNSMOKE_LIFE: 1.5,  // 포구 연기 지속
  MISSILE_SMOKE_LIFE: 3.4,
  FLARE_LIFE: 3.2,     // 플레어 잔불 지속
  EMIT_CAP: 18.0,      // HalfFloat 안전 발광 상한 (이 값을 넘기지 않는다)
};

// ------------------------------------------------------------------ 절차적 텍스처 (연기 결을 살리려고 256으로 올림)
const TEX = 256;

function textureFrom(draw) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = TEX;
  const c = cv.getContext('2d');
  draw(c, TEX);
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  return t;
}

// 값 노이즈 (텍스처의 덩어리감과 가장자리 흐트러짐에 사용)
function hash2(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}
function noise2(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy), b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
  return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
}

/** 부드러운 연기: 여러 노이즈 덩어리를 겹치고 가장자리를 페이드 */
function makeSmokeTexture() {
  return textureFrom((c, s) => {
    for (let i = 0; i < 22; i++) {
      const ang = Math.random() * Math.PI * 2;
      const rad = Math.random() * s * 0.24;
      const x = s * 0.5 + Math.cos(ang) * rad;
      const y = s * 0.5 + Math.sin(ang) * rad;
      const r = s * (0.1 + Math.random() * 0.17);
      const a = 0.18 + Math.random() * 0.2;
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(0.55, `rgba(255,255,255,${a * 0.45})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = g; c.fillRect(0, 0, s, s);
    }
    const img = c.getImageData(0, 0, s, s), d = img.data;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const i = (y * s + x) * 4;
      const dx = (x + 0.5) / s * 2 - 1, dy = (y + 0.5) / s * 2 - 1;
      const r = Math.sqrt(dx * dx + dy * dy);
      const edge = clamp((1 - r) / 0.32, 0, 1);
      const raw = 0.28 + 0.85 * noise2(x * 0.055, y * 0.055) + 0.38 * noise2(x * 0.21, y * 0.21) + 0.22 * noise2(x * 0.55, y * 0.55);
      const n = clamp((raw - 0.62) * 1.9, 0.1, 1.3);
      d[i + 3] = clamp(d[i + 3] * edge * n, 0, 255);
    }
    c.putImageData(img, 0, 0);
  });
}

/** 불꽃: 밝은 중심 + 노이즈로 흐트러진 가장자리 */
function makeFlameTexture() {
  return textureFrom((c, s) => {
    const g = c.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.24, 'rgba(255,255,255,0.9)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.42)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g; c.fillRect(0, 0, s, s);
    const img = c.getImageData(0, 0, s, s), d = img.data;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const i = (y * s + x) * 4;
      const n = 0.76 + 0.36 * noise2(x * 0.13, y * 0.13) + 0.16 * noise2(x * 0.42, y * 0.42);
      d[i + 3] = d[i + 3] * n;
    }
    c.putImageData(img, 0, 0);
  });
}

/** 스파크 줄무늬: 수평으로 길고 양끝이 페이드되는 밝은 선 */
function makeStreakTexture() {
  return textureFrom((c, s) => {
    c.save();
    c.translate(s / 2, s / 2);
    c.scale(4.6, 1);
    const g = c.createRadialGradient(0, 0, 0, 0, 0, s * 0.24);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.72)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g;
    c.beginPath(); c.arc(0, 0, s * 0.24, 0, Math.PI * 2); c.fill();
    c.restore();
    const img = c.getImageData(0, 0, s, s), d = img.data;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const i = (y * s + x) * 4;
      const edge = clamp((1 - Math.abs((y + 0.5) / s * 2 - 1)) / 0.35, 0, 1);
      d[i + 3] = d[i + 3] * (0.8 + 0.2 * noise2(x * 0.2, y * 0.2)) * edge;
    }
    c.putImageData(img, 0, 0);
  });
}

/** 충격파 링: 안쪽이 비고 바깥쪽 테두리가 흐릿하게 번지는 고리 */
function makeRingTexture() {
  return textureFrom((c, s) => {
    const g = c.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,0)');
    g.addColorStop(0.58, 'rgba(255,255,255,0)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.55)');
    g.addColorStop(0.79, 'rgba(255,255,255,1)');
    g.addColorStop(0.88, 'rgba(255,255,255,0.3)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    c.fillStyle = g; c.fillRect(0, 0, s, s);
    const img = c.getImageData(0, 0, s, s), d = img.data;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const i = (y * s + x) * 4;
      const a = Math.atan2(y - s / 2, x - s / 2);
      const n = 0.72 + 0.4 * noise2(a * 9 + 30, 5) + 0.16 * noise2(a * 23, 11);
      d[i + 3] = d[i + 3] * n;
    }
    c.putImageData(img, 0, 0);
  });
}

/** 별 모양 섬광: 백열 코어 + 6갈래 광선 + 수평 잔광 (총구 화염·폭발 플래시·플레어 점화) */
function makeStarTexture() {
  return textureFrom((c, s) => {
    const g = c.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s * 0.30);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.28, 'rgba(255,255,255,0.86)');
    g.addColorStop(0.62, 'rgba(255,255,255,0.26)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g; c.fillRect(0, 0, s, s);
    c.save();
    c.translate(s * 0.5, s * 0.5);
    // 긴 광선과 짧은 광선을 번갈아 두어 회전해도 형태가 단조롭지 않게 한다
    for (let i = 0; i < 6; i++) {
      const major = i % 2 === 0;
      const len = (major ? 0.50 : 0.33) * s;
      const wid = (major ? 0.058 : 0.036) * s;
      const lg = c.createLinearGradient(0, 0, len, 0);
      lg.addColorStop(0, 'rgba(255,255,255,0.92)');
      lg.addColorStop(0.35, 'rgba(255,255,255,0.40)');
      lg.addColorStop(0.78, 'rgba(255,255,255,0.08)');
      lg.addColorStop(1, 'rgba(255,255,255,0)');
      c.save();
      c.rotate((i / 6) * Math.PI * 2 + 0.14);
      c.fillStyle = lg;
      c.beginPath();
      c.moveTo(0, -wid);
      c.lineTo(len, 0);
      c.lineTo(0, wid);
      c.closePath();
      c.fill();
      c.restore();
    }
    // 렌즈처럼 번지는 수평 잔광
    const hg = c.createLinearGradient(-s * 0.5, 0, s * 0.5, 0);
    hg.addColorStop(0, 'rgba(255,255,255,0)');
    hg.addColorStop(0.5, 'rgba(255,255,255,0.30)');
    hg.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = hg;
    c.fillRect(-s * 0.5, -s * 0.012, s, s * 0.024);
    c.restore();
    // 가장자리에서 잘려 사각 테두리가 보이지 않게 마지막 알파를 정리한다
    const img = c.getImageData(0, 0, s, s), d = img.data;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const i = (y * s + x) * 4;
      const dx = (x + 0.5) / s * 2 - 1, dy = (y + 0.5) / s * 2 - 1;
      const r = Math.sqrt(dx * dx + dy * dy);
      d[i + 3] = d[i + 3] * clamp((1 - r) / 0.06, 0, 1);
    }
    c.putImageData(img, 0, 0);
  });
}

// ------------------------------------------------------------------ 파티클 시스템
// 화면에 찍히는 점 크기가 기기마다 달라서 실제로 찍을 수 있는 가장 큰 점을 물어본다
let _maxPointSize = 0;
function queryMaxPointSize() {
  if (_maxPointSize > 0) return _maxPointSize;
  _maxPointSize = 2048;
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    if (gl) {
      const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
      if (range && range.length > 1 && range[1] > 0) {
        _maxPointSize = Math.max(1, Math.floor(range[1]));
      }
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
  } catch { /* 물어볼 곳이 없으면 처음 값 유지 */ }
  return _maxPointSize;
}
/** GPU 포인트 스프라이트 기반 파티클 시스템 (버퍼·풀 방식, 시스템당 단일 드로우콜) */
export class ParticleSystem {
  constructor(scene, max, { additive = false, texture, alignVel = false, sunLit = !additive, hot = 1 } = {}) {
    this.max = max;
    this.count = 0;
    this.time = 0;
    this.alignVel = alignVel;
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(max * 3);
    this.col = new Float32Array(max * 4);
    this.size = new Float32Array(max);
    this.arot = new Float32Array(max);
    this.avel = new Float32Array(max * 3);
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('pcolor', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('size', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('arot', new THREE.BufferAttribute(this.arot, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('avel', new THREE.BufferAttribute(this.avel, 3).setUsage(THREE.DynamicDrawUsage));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          map: { value: texture }, scale: { value: 500 },
          uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
          uSunLit: { value: sunLit ? 1 : 0 },
          uAlign: { value: alignVel ? 1 : 0 },
          uMaxPS: { value: queryMaxPointSize() },
          uSunE: { value: SUN_E },
          uSunColor: { value: LIGHT.sunColor.clone() },
          uSkyMean: { value: LIGHT.skyMean },
          uFlash: { value: EMISSIVE.flash },
          uTime: { value: 0 },
          uHot: { value: hot },
          uEmitCap: { value: FX.EMIT_CAP },
        },
      ]),
      defines: additive ? { ADDITIVE_FOG: 1 } : {},
      vertexShader: /* glsl */`
        #include <common>
        #include <fog_pars_vertex>
        #include <logdepthbuf_pars_vertex>
        attribute float size; attribute vec4 pcolor; attribute float arot; attribute vec3 avel;
        varying vec4 vColor; varying float vRot; varying vec3 vSun; varying vec3 vView;
        uniform float scale; uniform vec3 uSunDir; uniform float uAlign; uniform float uMaxPS;
        void main(){
          vColor = pcolor;
          vec3 sd = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
          float sdl = length(sd);
          vSun = sdl > 1e-6 ? sd / sdl : vec3(0.0, 1.0, 0.0);
          float rot = arot;
          if (uAlign > 0.5 && dot(avel, avel) > 1.0e-6) {
            vec3 vv = (viewMatrix * vec4(avel, 0.0)).xyz;
            rot = atan(vv.y, vv.x);
          }
          vRot = rot;
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          vec3 toCam = -mvPosition.xyz;
          float tl = length(toCam);
          vView = tl > 1.0e-3 ? toCam / tl : vec3(0.0, 0.0, 1.0);
          gl_Position = projectionMatrix * mvPosition;
          gl_PointSize = min(size * scale / max(-mvPosition.z, 0.1), uMaxPS);
          #include <logdepthbuf_vertex>
          #include <fog_vertex>
        }`,
      fragmentShader: /* glsl */`
        #include <common>
        #include <fog_pars_fragment>
        #include <logdepthbuf_pars_fragment>
        uniform sampler2D map; uniform float uSunLit;
        uniform float uSunE; uniform vec3 uSunColor; uniform float uSkyMean; uniform float uFlash;
        uniform float uTime; uniform float uHot; uniform float uEmitCap;
        varying vec4 vColor; varying float vRot; varying vec3 vSun; varying vec3 vView;
        float fh(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        void main(){
          vec2 q = gl_PointCoord - 0.5;
          float cs = cos(vRot), sn = sin(vRot);
          vec2 uv = vec2(cs * q.x - sn * q.y, sn * q.x + cs * q.y) + 0.5;
          vec4 t = texture2D(map, uv);
          float a = vColor.a * t.a;
          if (!(a > 0.004)) discard;
          vec3 rgb = vColor.rgb * t.rgb;
          // HalfFloat 렌더 타깃 안전 상한. 어떤 경로로도 이 값을 넘지 않는다.
          float cap = clamp(min(uEmitCap, max(uFlash, 6.0) * 1.8), 1.0, 18.0);
          // 점 안쪽이 가장 뜨겁고 가장자리로 갈수록 식는 온도 구배 (백열 코어)
          float rad2 = clamp(dot(q, q) * 4.0, 0.0, 1.0);
          float coreHot = pow(max(1.0 - rad2, 0.0), 2.4);
          if (uSunLit > 0.5) {
            // 넘어오는 색을 알베도로 보고 직사광과 하늘빛으로 밝기를 계산한다
            vec2 d = gl_PointCoord * 2.0 - 1.0;
            float r2 = clamp(dot(d, d), 0.0, 4.0);
            vec3 nn = vec3(d.x, -d.y, sqrt(max(0.0, 1.0 - r2)) + 0.001);
            float nl = length(nn);
            vec3 n = nl > 1e-6 ? nn / nl : vec3(0.0, 0.0, 1.0);
            float sl = length(vSun);
            vec3 sv = sl > 1e-6 ? vSun / sl : vec3(0.0, 1.0, 0.0);
            float vl = length(vView);
            vec3 vv = vl > 1e-6 ? vView / vl : vec3(0.0, 0.0, 1.0);
            vec3 albedo = vColor.rgb;
            // 속이 비치는 느낌을 살리려고 명암 경계를 부드럽게 감싼다
            float ndl = clamp((dot(n, sv) + 0.4) / 1.4, 0.0, 1.0);
            // 앞쪽으로 쏠리는 산란을 위상 함수로 살린다
            float cosT = clamp(dot(vv, sv), -1.0, 1.0);
            float gg = 0.45;
            float denom = max(1.0 + gg * gg - 2.0 * gg * cosT, 1.0e-3);
            float hg = (1.0 - gg * gg) / (pow(max(denom, 0.0), 1.5) * 12.566);
            float phase = mix(1.0, hg * 12.566, 0.6);
            // 실루엣에서 빛이 연기 알갱이를 뚫고 나오는 미(Mie) 산란 테두리.
            // 태양을 등지고 볼수록 짙은 흑연 연기의 은빛 테두리가 살아난다.
            float ndv = clamp(abs(dot(n, vv)), 0.0, 1.0);
            float rim = pow(max(1.0 - ndv, 0.0), 3.0);
            vec3 sunRad = albedo * uSunColor * (uSunE / 3.14159) * ndl * phase * (0.92 + 0.85 * rim);
            sunRad += albedo * uSunColor * (uSunE / 3.14159) * (3.4 * rim * rim * phase);
            vec3 amb = albedo * uSkyMean * vec3(0.9, 0.95, 1.05) * (1.2 + 0.35 * rim);
            rgb = (sunRad + amb) * t.rgb;
          }
          rgb = min(rgb, vec3(18.0));
          #ifdef ADDITIVE_FOG
            // 난류로 가장자리를 흩어 둥근 점 느낌을 없앤다
            float tb = fh(floor(uv * 23.0) + floor(vRot * 3.0));
            float tb2 = fh(floor(uv * 47.0) + 7.0);
            float breakup = (tb * 0.65 + tb2 * 0.35 - 0.5) * 0.55;
            float keep = smoothstep(0.02, 0.42, t.a + breakup * t.a);
            a *= keep;
            if (!(a > 0.004)) discard;
            // 점 중심을 백열로 끌어올린다: 불덩이 알갱이마다 뜨거운 심지가 생긴다
            rgb *= 1.0 + uHot * coreHot * 1.9;
            // 중심 백열에서 바깥 그을음으로 이어지는 흑체 느낌을 살린다
            float heat = clamp(dot(rgb, vec3(0.3333)) / max(a + 0.12, 1e-3), 0.0, 3.0);
            float soot = (1.0 - smoothstep(0.12, 0.55, heat)) * (1.0 - smoothstep(0.15, 0.75, t.a));
            rgb = mix(rgb, vec3(0.16, 0.03, 0.01) * (0.4 + 0.6 * soot), soot * 0.55);
            // 타들어가는 불티의 미세한 명멸 (모두 sin 기반이라 NaN 이 나오지 않는다)
            float flick = 0.90 + 0.10 * sin(uTime * 17.0 + vRot * 11.0 + vColor.a * 6.2832);
            rgb *= flick;
            // 더해지는 빛의 총량이 HalfFloat 안전 상한을 넘지 않게 묶는다
            vec3 emitA = min(rgb * a, vec3(cap));
            rgb = min(emitA / max(a, 1.0e-3), vec3(cap));
            // 더하는 빛은 안개색을 섞으면 먼 불이 안개색으로 번쩍이니 멀수록 빛만 줄인다
            float fogF2 = 0.0;
            #ifdef USE_FOG
              #ifdef FOG_EXP2
                fogF2 = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
              #else
                vec3 fogUpF = ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz;
                float fogDistF = length( vFogView );
                float fogKF = dot( vFogView, fogUpF ) / fogFar;
                float fogBaseF = exp( - max( cameraPosition.y, 0.0 ) / fogFar );
                float fogIntegF = abs( fogKF ) > 1.0e-3 ? fogBaseF * ( 1.0 - exp( - fogKF ) ) / fogKF : fogBaseF;
                fogF2 = 1.0 - exp( - fogNear * fogDistF * fogIntegF );
              #endif
            #endif
            rgb *= ( 1.0 - clamp( fogF2, 0.0, 1.0 ) );
            gl_FragColor = vec4( rgb, a );
            #include <logdepthbuf_fragment>
          #else
            // 격자 양자화 대신 매끄러운 2옥타브 값 잡음으로 가장자리를 흩뜨린다
            vec2 sp1 = uv * 19.0 + vec2(vRot * 0.7, vRot * 0.5);
            vec2 i1 = floor(sp1); vec2 f1 = fract(sp1);
            f1 = f1 * f1 * (3.0 - 2.0 * f1);
            float sb = mix(mix(fh(i1), fh(i1 + vec2(1.0, 0.0)), f1.x), mix(fh(i1 + vec2(0.0, 1.0)), fh(i1 + vec2(1.0, 1.0)), f1.x), f1.y);
            vec2 sp2 = uv * 41.0 + vec2(3.0, 1.7);
            vec2 i2 = floor(sp2); vec2 f2 = fract(sp2);
            f2 = f2 * f2 * (3.0 - 2.0 * f2);
            float sb2 = mix(mix(fh(i2), fh(i2 + vec2(1.0, 0.0)), f2.x), mix(fh(i2 + vec2(0.0, 1.0)), fh(i2 + vec2(1.0, 1.0)), f2.x), f2.y);
            float sbr = (sb * 0.6 + sb2 * 0.4 - 0.5) * 0.5;
            float skeep = smoothstep(0.01, 0.35, t.a + sbr * t.a);
            a *= (0.35 + 0.65 * skeep);
            if (!(a > 0.004)) discard;
            rgb = min(rgb, vec3(18.0));
            gl_FragColor = vec4(rgb, a);
            #include <logdepthbuf_fragment>
            #include <fog_fragment>
          #endif
        }`,
      transparent: true, depthWrite: false, fog: true,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = additive ? 5 : 4;
    this.wind = new THREE.Vector3();   // 연기를 바람으로 흘려보내는 속도 (Effects가 설정)
    scene.add(this.points);
    // 파티클 상태 (구조체 배열)
    this.p = new Float32Array(max * 3); this.v = new Float32Array(max * 3);
    this.life = new Float32Array(max); this.maxLife = new Float32Array(max);
    this.s0 = new Float32Array(max); this.s1 = new Float32Array(max);
    this.c0 = new Float32Array(max * 3); this.c1 = new Float32Array(max * 3);
    this.a0 = new Float32Array(max); this.drag = new Float32Array(max); this.grav = new Float32Array(max);
    this.rot = new Float32Array(max); this.rotv = new Float32Array(max); this.fade = new Float32Array(max);
    this.wfac = new Float32Array(max);   // 퍼프별 바람 계수 (구름 늘어짐)
  }

  spawn(px, py, pz, vx, vy, vz, life, s0, s1, r, g, b, a, drag = 0.5, grav = 0,
        r1 = r, g1 = g, b1 = b, rot0 = Math.random() * 6.2832,
        rotv0 = (Math.random() - 0.5) * 0.9, fadeExp = 2, wfac = 1) {
    if (!(life > 1e-4)) return;
    if (this.count >= this.max) return;
    if (!Number.isFinite(px + py + pz + vx + vy + vz + life + s0 + s1)) return;
    if (!Number.isFinite(r + g + b + a + drag + grav)) return;
    if (!Number.isFinite(r1 + g1 + b1 + rot0 + rotv0 + fadeExp + wfac)) return;
    const i = this.count++;
    this.p[i * 3] = px; this.p[i * 3 + 1] = py; this.p[i * 3 + 2] = pz;
    this.v[i * 3] = vx; this.v[i * 3 + 1] = vy; this.v[i * 3 + 2] = vz;
    this.life[i] = 0; this.maxLife[i] = life;
    this.s0[i] = s0; this.s1[i] = s1;
    this.c0[i * 3] = r; this.c0[i * 3 + 1] = g; this.c0[i * 3 + 2] = b;
    this.c1[i * 3] = r1; this.c1[i * 3 + 1] = g1; this.c1[i * 3 + 2] = b1;
    this.a0[i] = a; this.drag[i] = drag; this.grav[i] = grav;
    this.rot[i] = rot0; this.rotv[i] = rotv0; this.fade[i] = fadeExp;
    this.wfac[i] = wfac;
  }

  _copy(dst, src) {
    const c3 = (arr) => {
      arr[dst * 3] = arr[src * 3];
      arr[dst * 3 + 1] = arr[src * 3 + 1];
      arr[dst * 3 + 2] = arr[src * 3 + 2];
    };
    c3(this.p); c3(this.v); c3(this.c0); c3(this.c1);
    this.life[dst] = this.life[src]; this.maxLife[dst] = this.maxLife[src];
    this.s0[dst] = this.s0[src]; this.s1[dst] = this.s1[src];
    this.a0[dst] = this.a0[src]; this.drag[dst] = this.drag[src]; this.grav[dst] = this.grav[src];
    this.rot[dst] = this.rot[src]; this.rotv[dst] = this.rotv[src]; this.fade[dst] = this.fade[src];
    this.wfac[dst] = this.wfac[src];
  }

  update(dt, viewHeight, fovRad) {
    // 비정상 프레임 시간이 들어와도 입자 상태가 오염되지 않게 먼저 정리한다
    if (!Number.isFinite(dt)) dt = 0;
    if (Number.isFinite(viewHeight) && Number.isFinite(fovRad) && fovRad > 1.0e-3) {
      this.mat.uniforms.scale.value = viewHeight / (2 * Math.tan(fovRad / 2));
    }
    // 셰이더의 불티 명멸은 시간 기반이므로 시스템마다 누적 시간을 넘긴다
    if (dt > 0) {
      this.time += dt;
      this.mat.uniforms.uTime.value = this.time;
    }
    let i = 0;
    while (i < this.count) {
      this.life[i] += dt;
      if (this.life[i] >= this.maxLife[i]) {
        this.count--;
        if (i !== this.count) this._copy(i, this.count);
        continue;
      }
      const k = Math.exp(-this.drag[i] * dt);
      this.v[i * 3] *= k;
      this.v[i * 3 + 1] = this.v[i * 3 + 1] * k + this.grav[i] * dt;
      this.v[i * 3 + 2] *= k;
      const wf = this.wfac[i];
      this.p[i * 3] += (this.v[i * 3] + this.wind.x * wf) * dt;
      this.p[i * 3 + 1] += (this.v[i * 3 + 1] + this.wind.y * wf) * dt;
      this.p[i * 3 + 2] += (this.v[i * 3 + 2] + this.wind.z * wf) * dt;
      this.rot[i] += this.rotv[i] * dt;
      const t = this.life[i] / this.maxLife[i];
      this.pos[i * 3] = this.p[i * 3];
      this.pos[i * 3 + 1] = this.p[i * 3 + 1];
      this.pos[i * 3 + 2] = this.p[i * 3 + 2];
      this.size[i] = lerp(this.s0[i], this.s1[i], Math.sqrt(t));
      this.col[i * 4] = lerp(this.c0[i * 3], this.c1[i * 3], t);
      this.col[i * 4 + 1] = lerp(this.c0[i * 3 + 1], this.c1[i * 3 + 1], t);
      this.col[i * 4 + 2] = lerp(this.c0[i * 3 + 2], this.c1[i * 3 + 2], t);
      const fadeIn = clamp(t * 30, 0, 1);
      // 수명이 남은 동안만 살아 있으므로 rest 는 양수지만, NaN/음수 전파를 막고 지수를 건다
      const rest = clamp(1 - t, 0, 1);
      this.col[i * 4 + 3] = this.a0[i] * fadeIn *
        (this.fade[i] === 2 ? rest * rest : Math.pow(rest, this.fade[i]));
      this.arot[i] = this.rot[i];
      if (this.alignVel) {
        this.avel[i * 3] = this.v[i * 3];
        this.avel[i * 3 + 1] = this.v[i * 3 + 1];
        this.avel[i * 3 + 2] = this.v[i * 3 + 2];
      }
      i++;
    }
    this.geo.setDrawRange(0, this.count);
    // 보이는 점이 하나도 없으면 올릴 것도 없으니 그대로 둔다
    this.points.visible = this.count > 0;
    if (this.count === 0) return;
    const a = this.geo.attributes;
    // 살아 있는 만큼만 잘라 올려 한 걸음당 옮기는 양을 줄인다
    a.position.clearUpdateRanges();
    a.position.addUpdateRange(0, this.count * 3);
    a.pcolor.clearUpdateRanges();
    a.pcolor.addUpdateRange(0, this.count * 4);
    a.size.clearUpdateRanges();
    a.size.addUpdateRange(0, this.count);
    a.arot.clearUpdateRanges();
    a.arot.addUpdateRange(0, this.count);
    a.position.needsUpdate = a.pcolor.needsUpdate = a.size.needsUpdate = a.arot.needsUpdate = true;
    if (this.alignVel) {
      a.avel.clearUpdateRanges();
      a.avel.addUpdateRange(0, this.count * 3);
      a.avel.needsUpdate = true;
    }
  }
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
// 나선 꼬리(플레어)용 직교 기저 계산에 쓰는 스크래치. 매 프레임 새로 만들지 않는다.
const _a1 = new THREE.Vector3();
const _a2 = new THREE.Vector3();
// 예약 실행 목록 정렬용 비교 함수 (매 프레임 새 클로저를 만들지 않는다)
function _byTime(a, b) { return a.t - b.t; }

// ------------------------------------------------------------------ 종합 이펙트
export class Effects {
  constructor(scene) {
    this.scene = scene;
    this.world = null;
    this.time = 0;
    this.frameSmooth = 1 / 60;
    this.detail = 1;
    this.pending = [];
    // 불꽃 무늬는 한 장만 구워 불꽃 파티클이 나눠 쓴다
    this._flameTex = makeFlameTexture();
    this._smokeTex = makeSmokeTexture();
    this.smoke = new ParticleSystem(scene, 9000, { texture: this._smokeTex });
    // 미사일 연기 전용: 흰색 알베도에 물리 조명을 먹는 연기 셰이더를 쓴다
    this.wsmoke = new ParticleSystem(scene, 12000, { texture: makeSmokeTexture(), sunLit: true });
    this.fire = new ParticleSystem(scene, 5000, { additive: true, texture: this._flameTex, hot: 1 });
    this.streaks = new ParticleSystem(scene, 1600, { additive: true, texture: makeStreakTexture(), alignVel: true, hot: 1.15 });
    // 별 모양 백열 섬광: 폭발 플래시, 총구 화염, 플레어 점화가 함께 쓴다 (드로우콜 1회 추가)
    this.glow = new ParticleSystem(scene, 700, { additive: true, texture: makeStarTexture(), hot: 0.45 });
    // 예약 실행을 매 프레임 새 배열로 만들지 않고 재사용한다
    this._due = [];
    // 프레임마다 갱신 목록을 새로 만들지 않도록 미리 묶어 둔다
    this._sunPS = [this.smoke, this.wsmoke];
    this._emitPS = [this.fire, this.streaks, this.glow];

    // 충격파 링 풀 (스프라이트라 카메라가 없어도 자동으로 정면을 본다)
    this.shockTex = makeRingTexture();
    this.shockPool = [];
    this.shocks = [];
    // 폭발 1회가 3겹 고리를 쓰므로 동시 폭발 10건을 감당하도록 넉넉히 잡는다
    for (let i = 0; i < 36; i++) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.shockTex, transparent: true, blending: THREE.AdditiveBlending,
        depthWrite: false, opacity: 0,
      }));
      s.visible = false; s.renderOrder = 7;
      scene.add(s); this.shockPool.push(s);
    }

    this.flashLight = new THREE.PointLight(0xffbb77, 0, 350, 1.6);
    scene.add(this.flashLight);
    this.flashT = 0;
    this.shake = 0;

    // 파편 풀 (런타임 메시 생성을 줄인다)
    this.debrisGeo = new THREE.BoxGeometry(1, 0.15, 0.8);
    this.debrisMat = new THREE.MeshStandardMaterial({ color: 0x3a3a3a, roughness: 0.8, metalness: 0.4 });
    this.metalMat = new THREE.MeshStandardMaterial({ color: 0x9fa6ad, roughness: 0.35, metalness: 0.85 });
    this.debrisPool = [];
    this.debris = [];
  }

  /** 지연 실행 예약 (다단계 폭발용) */
  _schedule(delay, fn) {
    // 시간 순서대로 끼워 넣어 한꺼번에 터져도 늦게 오는 것이 밀리지 않게 한다
    const item = { t: this.time + delay, fn };
    if (this.pending.length >= 128) {
      // 가득 찼으면 가장 늦은 것을 빼고 새 것을 둔다
      let latest = 0;
      for (let k = 1; k < this.pending.length; k++) {
        if (this.pending[k].t > this.pending[latest].t) latest = k;
      }
      if (item.t >= this.pending[latest].t) return;
      this.pending[latest] = item;
    } else {
      this.pending.push(item);
    }
    // 뒤에서 앞으로 밀어 제자리를 찾는다
    for (let k = this.pending.length - 1; k > 0; k--) {
      if (this.pending[k - 1].t <= this.pending[k].t) break;
      const tmp = this.pending[k - 1];
      this.pending[k - 1] = this.pending[k];
      this.pending[k] = tmp;
    }
  }

  /**
   * 충격파 고리 한 장을 띄운다. delay 를 주면 그만큼 늦게 터져 다단계 파동이 된다.
   * expand 는 반경이 커지는 곡선의 지수(작을수록 초반에 확 빠진다).
   */
  _ring(pos, endD, color, life, delay, opacity, expand) {
    const s = this.shockPool.pop();
    if (!s) return;
    const S = Number.isFinite(endD) && endD > 0.01 ? endD : 1;
    const L = Number.isFinite(life) && life > 0.01 ? life : FX.SHOCK_LIFE;
    const D = Number.isFinite(delay) ? Math.max(0, delay) : 0;
    s.material.color.set(color);
    s.material.opacity = 0;
    s.material.rotation = Math.random() * Math.PI * 2;
    s.position.copy(pos);
    s.visible = D <= 0;
    const s0 = S * 0.07;
    s.scale.setScalar(s0);
    this.shocks.push({
      s, t: -D, life: L, s0, s1: S,
      op: Number.isFinite(opacity) ? clamp(opacity, 0, 1) : 0.55,
      ex: Number.isFinite(expand) ? clamp(expand, 0.4, 3) : 1,
      spin: (Math.random() - 0.5) * 1.2,
    });
  }

  /** 마하 충격파: 백열 리딩 에지 + 주 충격파 + 늦게 따라오는 응결 고리의 3겹 */
  _shockwave(pos, endD, color = 0xffe6b0, life = FX.SHOCK_LIFE) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = Number.isFinite(endD) ? clamp(endD, 0.5, 400) : FX.SHOCK_D_END;
    const L = Number.isFinite(life) ? clamp(life, 0.05, 3) : FX.SHOCK_LIFE;
    // 1) 리딩 에지: 아주 짧고 하얗게 번쩍이는 1차 링
    this._ring(pos, S * 0.70, 0xffffff, Math.max(0.07, L * 0.42), 0, 0.80, 1.55);
    // 2) 본체: 마하 콘을 닮은 호박색 주 충격파
    this._ring(pos, S, color, L, 0, 0.62, 1.0);
    // 3) 후류: 공기 중 수증기가 응결하며 뒤따라 퍼지는 푸른빛 고리
    this._ring(pos, S * 1.30, 0xd6e6ff, FX.SHOCK_LAG_LIFE, L * 0.16, 0.30, 0.72);
  }

  /**
   * 별 모양 백열 섬광(스타버스트). 폭발·총구·플레어가 공용으로 쓴다.
   * 세 장을 서로 다른 크기·회전으로 겹쳐 광선이 교차하며 타오르게 한다.
   */
  _flashStar(pos, size, life = FX.STAR_LIFE) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = Number.isFinite(size) ? clamp(size, 0.4, 260) : FX.STAR_D;
    const L = Number.isFinite(life) ? clamp(life, 0.02, 2) : FX.STAR_LIFE;
    for (let i = 0; i < 3; i++) {
      const k = i === 0 ? 1 : (i === 1 ? 0.66 : 0.44);
      const rot0 = Math.random() * 6.2832;
      // 별은 회전이 느려야 잔상이 살아 있으므로 각속도를 작게 준다
      this.glow.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
        L * (i === 0 ? 1 : 0.74), S * k, S * k * 1.34,
        10.5, 9.8, 8.6, 0.86, 3.4, 0,
        6.2, 2.6, 0.8,
        rot0, (Math.random() - 0.5) * 0.5, 1.15, 0.0);
    }
  }

  /** 파편 생성 (금속 조각 + 연기 꼬리) */
  _spawnDebris(pos, vel, size, count, small = false) {
    if (!this._vecPool) this._vecPool = [];
    for (let i = 0; i < count && this.debris.length < 160; i++) {
      let m = this.debrisPool.pop();
      if (!m) {
        m = new THREE.Mesh(this.debrisGeo, this.debrisMat);
        this.scene.add(m);
      }
      m.material = small ? this.metalMat : this.debrisMat;
      m.visible = true;
      m.position.copy(pos);
      if (small) {
        m.scale.set(0.06 + Math.random() * 0.12, 0.05 + Math.random() * 0.05, 0.06 + Math.random() * 0.14);
      } else {
        m.scale.set(0.5 + Math.random() * 1.6, 1, 0.4 + Math.random());
      }
      // 속도를 크게 흩어 일부는 짧게 끊기게 한다 (제곱 난수)
      const speed = small ? 14 + Math.random() * 34
        : (8 + Math.random() * Math.random() * 65) * clamp(size, 0.3, 2);
      // 미리 쟁여 둔 벡터를 꺼내 써서 매번 새로 만들지 않는다
      _v.randomDirection().multiplyScalar(speed);
      if (vel) _v.addScaledVector(vel, small ? 0.8 : 0.6);
      _v2.randomDirection().multiplyScalar(small ? 16 : 6);
      const v = this._vecPool.pop() || new THREE.Vector3();
      v.copy(_v);
      const w = this._vecPool.pop() || new THREE.Vector3();
      w.copy(_v2);
      m.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
      const life = small ? 0.5 + Math.random() * 0.7 : 8 + Math.random() * 6;
      this.debris.push({
        m, v, w,
        life, maxLife: life, trail: !small, emit: 0, trailT: 0,
        trailMax: 0.6 + Math.random() * 2, splash: false,
      });
    }
  }

  /** 폭발: size 1 = 전투기. 섬광 → 불덩이 → 검은 연기 구름 */
  explosion(pos, vel, size = 1, debris = true) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = Number.isFinite(size) ? clamp(size, 0.2, 3) : 1;
    const D = this.detail;
    const P = pos.clone();   // 지연 발생 위치가 이후에 움직이지 않도록 고정
    const vx = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.x : 0;
    const vy = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.y : 0;
    const vz = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.z : 0;
    const bx = vx * 0.3, by = vy * 0.3, bz = vz * 0.3;
    const FD = FX.FIREBALL_D * S;   // 목표 불덩이 지름 (m)
    const SD = FX.SMOKE_D_END * S;  // 목표 연기 구름 지름 (m)

    // 1단계: 백열 섬광 — 별 모양 스타버스트 + 점광원 + 짧은 화염구
    this.flashLight.position.copy(P);
    // 물리 단위계에 맞춰 가까운 거리에서도 과다 노출이 나지 않게 상한을 둔다
    this.flashLight.intensity = Math.min(150 * S, 340);
    this.flashT = FX.FLASH_LIFE;
    this.shake = Math.min(1, this.shake + 0.1 * S);
    this._flashStar(P, FX.STAR_D * S, FX.STAR_LIFE * (0.85 + Math.random() * 0.35));
    const flashN = Math.max(4, Math.round(7 * S * D));
    for (let i = 0; i < flashN; i++) {
      _v.randomDirection().multiplyScalar((4 + Math.random() * 10) * S);
      this.fire.spawn(P.x, P.y, P.z, bx + _v.x, by + _v.y, bz + _v.z,
        FX.FLASH_LIFE * 0.5, FX.FLASH_D * S * 0.6, FX.FLASH_D * S,
        12.5, 11.6, 9.6, 0.55, 4, 0, 3.2, 1.5, 0.42);
    }
    this._shockwave(P, FX.SHOCK_D_END * S, 0xffe6b0, FX.SHOCK_LIFE);
    // 점화 직후 한 번 더 작게 번쩍여 폭발이 '울리는' 느낌을 준다
    this._schedule(0.055, () => this._flashStar(P, FX.STAR_D * S * 0.46, 0.14));

    // 2단계: 백열→호박색 플라스마 코어 (불덩이보다 먼저 뜨겁게 타오른다)
    this._schedule(0.012, () => {
      const plasma = Math.max(5, Math.round(7 * S * D));
      for (let i = 0; i < plasma; i++) {
        _v.randomDirection().multiplyScalar(FD * 0.07);
        const cx = P.x + _v.x, cy = P.y + _v.y, cz = P.z + _v.z;
        _v.randomDirection().multiplyScalar((2 + Math.random() * 7) * S);
        this.fire.spawn(cx, cy, cz, bx + _v.x, by + _v.y, bz + _v.z,
          FX.PLASMA_LIFE * (0.7 + Math.random() * 0.7),
          FD * 0.18, FD * 0.62,
          15.0, 12.2, 8.4, 0.62, 2.2, 1.2,
          4.2, 1.35, 0.18,
          Math.random() * 6.2832, (Math.random() - 0.5) * 0.6, 1.5, 0.45);
      }
    });

    // 3단계: 불덩이. 목표 지름 FD를 3개 온도층이 공유한다 (1.5초에 약 FD).
    this._schedule(0.04, () => {
      const core = Math.max(6, Math.round(9 * S * D));
      for (let i = 0; i < core; i++) {
        _v.randomDirection().multiplyScalar(FD * 0.08);
        const cx = P.x + _v.x, cy = P.y + _v.y, cz = P.z + _v.z;
        _v.randomDirection().multiplyScalar((3 + Math.random() * 10) * S);
        this.fire.spawn(cx, cy, cz, bx + _v.x, by + _v.y, bz + _v.z,
          1.1, FD * 0.35, FD * 0.8, 2.85, 2.35, 1.65, 0.55, 1.8, 1.5,
          1.55, 0.55, 0.12, Math.random() * 6.2832, (Math.random() - 0.5) * 0.6, 1.3);
      }
      const mid = Math.max(8, Math.round(14 * S * D));
      for (let i = 0; i < mid; i++) {
        _v.randomDirection().multiplyScalar(FD * 0.12);
        const cx = P.x + _v.x, cy = P.y + _v.y, cz = P.z + _v.z;
        _v.randomDirection().multiplyScalar((2 + Math.random() * 10) * S);
        this.fire.spawn(cx, cy, cz, bx + _v.x, by + _v.y, bz + _v.z,
          2.0, FD * 0.5, FD * 1.05, 2.20, 1.28, 0.30, 0.46, 1.2, 2,
          0.88, 0.24, 0.04, Math.random() * 6.2832, (Math.random() - 0.5) * 0.6, 1.15);
      }
      const outer = Math.max(10, Math.round(18 * S * D));
      for (let i = 0; i < outer; i++) {
        _v.randomDirection().multiplyScalar(FD * 0.16);
        const cx = P.x + _v.x, cy = P.y + _v.y, cz = P.z + _v.z;
        _v.randomDirection().multiplyScalar((2 + Math.random() * 9) * S);
        this.fire.spawn(cx, cy, cz, bx + _v.x, by + _v.y, bz + _v.z,
          FX.FIREBALL_LIFE, FD * 0.6, FD * 1.2, 1.45, 0.60, 0.13, 0.38, 0.9, 2.5,
          0.55, 0.05, 0.02, Math.random() * 6.2832, (Math.random() - 0.5) * 0.5, 1);
      }
    });

    // 4단계: 유류 흑연 연기 기둥. 밝은 그을음은 smoke, 짙고 검은 기둥은 wsmoke(태양광 역광 산란)로 나눈다.
    this._schedule(0.16, () => {
      const initial = Math.max(14, Math.round(26 * S * D));
      for (let i = 0; i < initial; i++) {
        _v.randomDirection().multiplyScalar(SD * 0.12);
        const cx = P.x + _v.x, cy = P.y + _v.y, cz = P.z + _v.z;
        _v.randomDirection().multiplyScalar((1 + Math.random() * 4) * S);
        const g = 0.30 + Math.random() * 0.13;
        const warm = i % 3 === 0;   // 불덩이 가까운 아래쪽은 주황빛으로 비침
        if (i % 5 === 0) {
          // 짙은 흑연 구름: 알베도는 낮지만 역광에서 은빛 테두리가 살아난다
          const dg = 0.055 + Math.random() * 0.05;
          this.wsmoke.spawn(cx, cy, cz, bx + _v.x, by + _v.y + 1.2 * S, bz + _v.z,
            FX.SMOKE_LIFE * (0.9 + Math.random() * 0.2),
            FX.SMOKE_D_START * S * (0.6 + Math.random() * 0.45), SD * (0.5 + Math.random() * 0.22),
            dg, dg * 0.98, dg * 0.95, 0.40,
            0.45 + Math.random() * 0.6, 0.1 + Math.random() * 0.4,
            dg * 0.9, dg * 0.88, dg * 0.84, Math.random() * 6.2832, (Math.random() - 0.5) * 0.7,
            FX.SMOKE_FADE, 0.7 + Math.random() * 0.5);
        } else {
          this.smoke.spawn(cx, cy, cz, bx + _v.x, by + _v.y + (warm ? 0.5 : 1.5) * S, bz + _v.z,
            FX.SMOKE_LIFE * (0.9 + Math.random() * 0.2),
            FX.SMOKE_D_START * S * (0.6 + Math.random() * 0.5), SD * (0.55 + Math.random() * 0.2),
            warm ? 0.40 : g * 1.12, warm ? 0.20 : g, warm ? 0.08 : g * 0.86, 0.36,
            0.45 + Math.random() * 0.6, 0.1 + Math.random() * 0.4,
            g * 0.95, g * 0.9, g * 0.8, Math.random() * 6.2832, (Math.random() - 0.5) * 0.7,
            FX.SMOKE_FADE, 0.7 + Math.random() * 0.5);
        }
      }
      // 상승 기둥을 2초간 촘촘히 방출해 구름의 두께를 만든다.
      for (let k = 1; k <= 12; k++) {
        this._schedule(0.17 * k, () => {
          const cnt = Math.max(4, Math.round(10 * S * D));
          for (let i = 0; i < cnt; i++) {
            _v.randomDirection().multiplyScalar(SD * 0.1);
            const jx = _v.x, jy = _v.y, jz = _v.z;
            const g = 0.29 + Math.random() * 0.12;
            const cap = k > 7;   // 위쪽은 버섯처럼 넓게 퍼진다
            _v.randomDirection().multiplyScalar((1 + Math.random() * 5) * S);
            const px = P.x + jx, py = P.y + (2 + k * 0.5) * S + jy, pz = P.z + jz;
            const vy0 = by + (cap ? 2 + Math.random() * 3 : 1 + Math.random() * 3) * S;
            if (i % 3 === 0) {
              // 기둥 심부의 짙은 흑연 연기
              const dg = 0.05 + Math.random() * 0.045;
              this.wsmoke.spawn(px, py, pz, bx + _v.x, vy0, bz + _v.z,
                FX.SMOKE_LIFE, FX.SMOKE_D_START * S * 0.5,
                SD * (cap ? 0.5 + Math.random() * 0.12 : 0.38 + Math.random() * 0.18),
                dg, dg, dg * 0.94, 0.38,
                0.4 + Math.random() * 0.6, 0.1 + Math.random() * 0.35,
                dg * 0.92, dg * 0.9, dg * 0.86, Math.random() * 6.2832, (Math.random() - 0.5) * 0.7,
                FX.SMOKE_FADE, 0.7 + Math.random() * 0.6);
            } else {
              this.smoke.spawn(px, py, pz, bx + _v.x, vy0, bz + _v.z,
                FX.SMOKE_LIFE, FX.SMOKE_D_START * S * 0.5,
                SD * (cap ? 0.52 + Math.random() * 0.12 : 0.4 + Math.random() * 0.18),
                g * 1.1, g * 0.98, g * 0.84, 0.34,
                0.4 + Math.random() * 0.6, 0.1 + Math.random() * 0.35,
                g * 0.92, g * 0.87, g * 0.78, Math.random() * 6.2832, (Math.random() - 0.5) * 0.7,
                FX.SMOKE_FADE, 0.7 + Math.random() * 0.6);
            }
          }
        });
      }
    });

    // 5단계: 중력·공기저항을 받으며 흩어지는 백열 금속 불티
    this._emitEmbers(P, S, D, FD, bx, by, bz);
    if (debris) this._spawnDebris(P, vel, S, Math.max(3, Math.round(4 * S)));
  }

  /** 폭발 불티: 속도 방향으로 늘어난 백열 줄무늬가 중력에 끌려 떨어진다 */
  _emitEmbers(P, S, D, FD, bx, by, bz) {
    const n = Math.max(10, Math.round(26 * S * D));
    for (let i = 0; i < n; i++) {
      _v.randomDirection().multiplyScalar((6 + Math.random() * Math.random() * 48) * S);
      const life = FX.EMBER_LIFE * (0.45 + Math.random() * 0.95);
      const hot = Math.random();
      this.streaks.spawn(P.x + _v.x * 0.02, P.y + _v.y * 0.02, P.z + _v.z * 0.02,
        bx * 2 + _v.x, by * 2 + _v.y + Math.random() * 3 * S, bz * 2 + _v.z,
        life, FD * 0.055 + 1.2, 0.28,
        11.5, 4.6 + hot * 3.0, 0.9 + hot * 1.4, 0.92,
        0.55, -12,
        0.5, 0.06, 0.01,
        Math.random() * 6.2832, (Math.random() - 0.5) * 4.0, 1.2, 0.25);
    }
  }

  /** 작은 폭발 (미사일 근접신관 / 피탄) */
  burst(pos, vel, size = 0.4) { this.explosion(pos, vel, size, false); }

  /** 피격 스파크: 백열 금속 스파크 + 짧은 섬광 + 연기 퍼프 + 금속 파편. 수면이면 물기둥으로 바뀐다. */
  sparks(pos, n = 5) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const m = clamp(Math.round(n), 1, 40);
    const D = this.detail;
    // 수면에 떨어진 탄은 금속 스파크 대신 하얀 물기둥을 세운다
    const water = this.world && typeof this.world.isWater === 'function'
      && pos.y < 2.0 && this.world.isWater(pos.x, pos.z);
    if (water) {
      this.waterSplash(pos, clamp(0.26 + m * 0.035, 0.3, 0.9), 0.9);
      return;
    }
    // 1) 금속을 긁으며 튀는 백열 스파크 (속도 방향으로 늘어난다)
    for (let i = 0; i < m; i++) {
      _v.randomDirection().multiplyScalar(16 + Math.random() * 46);
      this.streaks.spawn(pos.x, pos.y, pos.z, _v.x, _v.y, _v.z,
        0.16 + Math.random() * 0.24, 2.0, 0.45,
        14.2, 6.8, 2.0, 0.9, 2.2, -14,
        1.1, 0.28, 0.04,
        Math.random() * 6.2832, (Math.random() - 0.5) * 3, 1.3, 0.2);
      if (i % 2 === 0) {
        this.fire.spawn(pos.x, pos.y, pos.z, _v.x * 0.45, _v.y * 0.45, _v.z * 0.45,
          0.10 + Math.random() * 0.14, 1.8, 0.45,
          8.4, 4.6, 1.4, 0.5, 3, -10,
          1.6, 0.3, 0.04,
          Math.random() * 6.2832, (Math.random() - 0.5) * 2, 1.4, 0.5);
      }
    }
    // 2) 피탄 순간의 작은 마그네슘 섬광
    if (m >= 3) {
      this.glow.spawn(pos.x, pos.y, pos.z, 0, 0, 0, 0.09, 3.6, 1.4,
        11.0, 9.6, 7.4, 0.55, 2, 0,
        6.4, 2.2, 0.6,
        Math.random() * 6.2832, (Math.random() - 0.5) * 2, 1.3, 0);
    }
    const puffs = Math.max(1, Math.round(m * 0.5 * D));
    for (let i = 0; i < puffs; i++) {
      _v.randomDirection().multiplyScalar(2 + Math.random() * 6);
      this.smoke.spawn(pos.x, pos.y, pos.z, _v.x, _v.y, _v.z,
        1.2 + Math.random() * 0.8, 0.8, 3.5, 0.26, 0.25, 0.24, 0.45, 1.4, 1.2,
        0.22, 0.21, 0.20, Math.random() * 6.2832, (Math.random() - 0.5) * 1.2, 1.4);
    }
    const bits = Math.max(0, Math.round(m * 0.4 * D));
    if (bits) this._spawnDebris(pos, null, 0.3, Math.min(bits, 3), true);
  }

  /**
   * 수면 명중: 하얀 물기둥 + 반짝이는 물방울 + 물안개 + 수면 충격 고리.
   * 상태를 저장하지 않고 한 번에 뿌리므로 프레임 할당이 없다.
   */
  waterSplash(pos, size = 1, energy = 1) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = clamp(Number.isFinite(size) ? size : 1, 0.2, 3);
    const E = clamp(Number.isFinite(energy) ? energy : 1, 0.2, 2.5);
    const D = this.detail;
    const n = Math.max(10, Math.round(44 * S * D));
    // 1) 솟구치는 물기둥: 위로 빠르게 뿜어 올랐다가 중력으로 떨어진다
    for (let i = 0; i < n; i++) {
      const ang = Math.random() * 6.2832;
      const rad = Math.random() * Math.random();
      const sp = (5 + Math.random() * 17) * E * S;
      _v.set(Math.cos(ang) * sp * 0.55, (8 + Math.random() * 20) * E * S * (0.6 + rad), Math.sin(ang) * sp * 0.55);
      const s0 = 1.2 * S + Math.random() * 1.6 * S;
      this.wsmoke.spawn(pos.x + Math.cos(ang) * rad * 6 * S, pos.y + 0.5, pos.z + Math.sin(ang) * rad * 6 * S,
        _v.x, _v.y, _v.z,
        FX.SPLASH_LIFE * (0.6 + Math.random() * 0.55), s0, s0 + (5 + Math.random() * 7) * S,
        0.93, 0.96, 1.0, 0.62, 1.05, -9.6,
        0.78, 0.86, 0.95,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.3, 1.35, 0.9);
    }
    // 2) 반짝이는 물방울 (속도 방향으로 늘어난 흰 줄무늬)
    const drops = Math.max(5, Math.round(20 * S * D));
    for (let i = 0; i < drops; i++) {
      const ang = Math.random() * 6.2832;
      _v.set(Math.cos(ang) * (3 + Math.random() * 14) * S, (12 + Math.random() * 22) * E * S, Math.sin(ang) * (3 + Math.random() * 14) * S);
      this.streaks.spawn(pos.x, pos.y + 0.8, pos.z, _v.x, _v.y, _v.z,
        0.35 + Math.random() * 0.5, 1.7, 0.5,
        2.2, 2.5, 2.9, 0.85, 0.75, -18,
        0.85, 0.93, 1.0,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.0, 1.2, 0.4);
    }
    // 3) 물안개: 기둥을 감싸는 옅은 흰 구름
    const mist = Math.max(2, Math.round(6 * S * D));
    for (let i = 0; i < mist; i++) {
      _v.randomDirection().multiplyScalar(3 + Math.random() * 7);
      this.wsmoke.spawn(pos.x, pos.y + 1.2, pos.z, _v.x, _v.y + 2, _v.z,
        2.6 + Math.random() * 1.8, 3.2 * S, (12 + Math.random() * 8) * S,
        0.88, 0.92, 0.97, 0.30, 1.5, -2.2,
        0.8, 0.86, 0.94,
        Math.random() * 6.2832, (Math.random() - 0.5) * 0.8, 1.5, 1.2);
    }
    // 4) 수면을 타고 퍼지는 고리
    this._shockwave(pos, FX.SHOCK_D_END * S * 0.55, 0xbfe6ff, 0.42);
  }

  /**
   * M61A1 발칸포 총구 화염: 별 모양 백열 스타버스트 + 포구 방향 불티 + 포구 연기.
   * dir 은 기수(사격) 방향, vel 은 발사기 속도(생략 가능).
   */
  muzzleFlash(pos, dir, size = 1, vel = null) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = clamp(Number.isFinite(size) ? size : 1, 0.2, 4);
    const D = this.detail;
    let ux = 0, uy = 0, uz = 1, hasDir = false;
    if (dir && Number.isFinite(dir.x + dir.y + dir.z)) {
      const l = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
      if (l > 1e-6) { ux = dir.x / l; uy = dir.y / l; uz = dir.z / l; hasDir = true; }
    }
    const vx = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.x : 0;
    const vy = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.y : 0;
    const vz = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.z : 0;
    // 1) 총구 별 모양 섬광 (매우 짧고 강렬하다)
    this._flashStar(pos, FX.MUZZLE_D * S, FX.MUZZLE_LIFE * 1.3);
    // 2) 포구에서 뻗어 나가는 백열 불티 (예광탄 줄기와 이어진다)
    const n = Math.max(3, Math.round(7 * S * D));
    for (let i = 0; i < n; i++) {
      const spread = hasDir ? 0.20 : 0.5;
      _v.set(ux + (Math.random() - 0.5) * spread,
        uy + (Math.random() - 0.5) * spread,
        uz + (Math.random() - 0.5) * spread);
      const l = _v.length();
      if (l > 1e-6) _v.multiplyScalar(1 / l); else _v.set(0, 0, 1);
      const sp = (46 + Math.random() * 90) * S;
      this.streaks.spawn(pos.x, pos.y, pos.z, vx + _v.x * sp, vy + _v.y * sp, vz + _v.z * sp,
        0.055 + Math.random() * 0.05, 3.6 * S, 0.8,
        14.6, 9.0, 3.0, 0.95, 3.4, -4,
        8.2, 2.6, 0.5,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.2, 1.1, 0.1);
    }
    // 3) 포구 연기: 총열 앞으로 밀려 나가며 옅게 사라진다
    const puffs = Math.max(1, Math.round(2 * S * D));
    for (let i = 0; i < puffs; i++) {
      const off = 0.5 + Math.random() * 1.5;
      this.smoke.spawn(pos.x + ux * off, pos.y + uy * off, pos.z + uz * off,
        vx * 0.92 + ux * (4 + Math.random() * 6) + (Math.random() - 0.5) * 3,
        vy * 0.92 + uy * (4 + Math.random() * 6) + Math.random() * 2,
        vz * 0.92 + uz * (4 + Math.random() * 6) + (Math.random() - 0.5) * 3,
        FX.GUNSMOKE_LIFE * (0.7 + Math.random() * 0.5),
        1.4 * S, 7.5 * S,
        0.58, 0.57, 0.55, 0.34, 1.6, 0.6,
        0.42, 0.41, 0.40,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.5, 1.4, 1.1);
    }
  }

  /** 예광탄 궤적: 진행 방향으로 늘어난 황금/주황 줄무늬 (밝은 심지 + 식은 꼬리) */
  tracerStreak(pos, vel, size = 1) {
    if (!pos || !vel || !Number.isFinite(pos.x + pos.y + pos.z + vel.x + vel.y + vel.z)) return;
    const S = clamp(Number.isFinite(size) ? size : 1, 0.2, 4);
    this.streaks.spawn(pos.x, pos.y, pos.z, vel.x, vel.y, vel.z,
      0.055, 3.2 * S, 1.4 * S,
      13.4, 7.4, 1.9, 0.95, 0.15, 0,
      7.6, 2.0, 0.22,
      Math.random() * 6.2832, 0, 1.1, 0);
  }

  /**
   * 미사일 발사: 점화 섬광 + 백열 로켓 모터 화염 코어 + 짙은 백색 배기연기.
   * dir 은 기수 방향, vel 은 발사기 속도.
   */
  missileLaunch(pos, dir, vel = null, size = 1) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = clamp(Number.isFinite(size) ? size : 1, 0.2, 3);
    const D = this.detail;
    let ux = 0, uy = 0, uz = 1;
    if (dir && Number.isFinite(dir.x + dir.y + dir.z)) {
      const l = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
      if (l > 1e-6) { ux = dir.x / l; uy = dir.y / l; uz = dir.z / l; }
    }
    const vx = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.x : 0;
    const vy = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.y : 0;
    const vz = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.z : 0;
    this._flashStar(pos, FX.STAR_D * S * 0.5, 0.18);
    // 1) 백열 화염 코어: 노즐 뒤로 짧고 뜨겁게 뿜는다
    const core = Math.max(3, Math.round(5 * S * D));
    for (let i = 0; i < core; i++) {
      this.fire.spawn(pos.x - ux * 0.6, pos.y - uy * 0.6, pos.z - uz * 0.6,
        vx - ux * (8 + Math.random() * 16), vy - uy * (8 + Math.random() * 16), vz - uz * (8 + Math.random() * 16),
        0.16 + Math.random() * 0.12, 1.6 * S, 4.2 * S,
        15.5, 12.0, 7.2, 0.72, 3.0, 0,
        7.2, 2.4, 0.5,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.2, 1.2, 0.5);
    }
    // 2) 짙은 백색 배기연기가 사방으로 터져 나온다
    const puff = Math.max(4, Math.round(9 * S * D));
    for (let i = 0; i < puff; i++) {
      _v.randomDirection().multiplyScalar(2 + Math.random() * 6);
      this.wsmoke.spawn(pos.x - ux * 1.2, pos.y - uy * 1.2, pos.z - uz * 1.2,
        vx * 0.6 + _v.x, vy * 0.6 + _v.y, vz * 0.6 + _v.z,
        FX.MISSILE_SMOKE_LIFE * (0.6 + Math.random() * 0.6),
        1.8 * S, (9 + Math.random() * 7) * S,
        0.93, 0.95, 0.98, 0.6, 1.0, -1.6,
        0.78, 0.82, 0.88,
        Math.random() * 6.2832, (Math.random() - 0.5) * 0.9, 1.3, 1.1);
    }
    // 3) 발사 충격으로 바닥을 훑는 고리
    this._shockwave(pos, FX.SHOCK_D_END * S * 0.22, 0xffe8c8, 0.22);
  }

  /**
   * 기만체(플레어) 투하: 마그네슘 백열 섬광 + 나선형 연기 꼬리 + 반짝이는 잔불.
   * 한 번 호출로 꼬리 전체를 깔아 두므로 상태 추적이 필요 없다.
   */
  flareBurst(pos, vel, size = 1) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = clamp(Number.isFinite(size) ? size : 1, 0.2, 3);
    const D = this.detail;
    const vx = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.x : 0;
    const vy = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.y : 0;
    const vz = vel && Number.isFinite(vel.x + vel.y + vel.z) ? vel.z : 0;
    // 1) 마그네슘 점화 섬광
    this._flashStar(pos, 14 * S, 0.30);
    const n = Math.max(4, Math.round(9 * S * D));
    for (let i = 0; i < n; i++) {
      _v.randomDirection().multiplyScalar(3 + Math.random() * 7);
      this.fire.spawn(pos.x, pos.y, pos.z, vx + _v.x, vy + _v.y, vz + _v.z,
        0.30 + Math.random() * 0.35, 2.4 * S, 6.5 * S,
        15.0, 13.2, 9.0, 0.8, 1.4, -2.2,
        3.2, 1.2, 0.35,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.4, 1.2, 0.5);
    }
    // 2) 나선형 연기 꼬리: 진행축에 수직인 두 축을 회전시켜 감아 올린다
    _v2.set(vx, vy, vz);
    const speed = _v2.length();
    if (speed > 1e-4) _v2.multiplyScalar(1 / speed); else _v2.set(0, -1, 0);
    _a1.set(0, 1, 0);
    if (Math.abs(_v2.y) > 0.9) _a1.set(1, 0, 0);
    _a1.crossVectors(_v2, _a1);
    if (_a1.lengthSq() < 1e-8) _a1.set(1, 0, 0);
    _a1.normalize();
    _a2.crossVectors(_v2, _a1).normalize();
    const steps = Math.max(10, Math.round(18 * (0.6 + 0.4 * D)));
    const back = clamp(speed, 30, 420) * 0.11;
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const phase = t * 6.2832 * 2.4;
      const rad = (0.4 + 2.4 * t) * S;
      const cs = Math.cos(phase), snPh = Math.sin(phase);
      const px = pos.x - _v2.x * back * t + (_a1.x * cs + _a2.x * snPh) * rad;
      const py = pos.y - _v2.y * back * t + (_a1.y * cs + _a2.y * snPh) * rad;
      const pz = pos.z - _v2.z * back * t + (_a1.z * cs + _a2.z * snPh) * rad;
      const fade = 1 - t * 0.7;
      this.wsmoke.spawn(px, py, pz, vx * 0.25, vy * 0.25, vz * 0.25,
        FX.FLARE_LIFE * (0.35 + Math.random() * 0.45) * (1.15 - t * 0.4),
        1.1 * S, (4.5 + Math.random() * 3.5) * S * fade,
        0.9, 0.91, 0.93, 0.34 * fade + 0.10, 0.9, 1.2,
        0.62, 0.63, 0.66,
        Math.random() * 6.2832, (Math.random() - 0.5) * 1.1, 1.35, 0.8);
    }
    // 3) 반짝이며 떨어지는 잔불
    const embers = Math.max(6, Math.round(14 * S * D));
    for (let i = 0; i < embers; i++) {
      _v.randomDirection().multiplyScalar(2 + Math.random() * 9);
      this.streaks.spawn(pos.x, pos.y, pos.z, vx * 0.7 + _v.x, vy * 0.7 + _v.y, vz * 0.7 + _v.z,
        0.9 + Math.random() * 1.3, 1.8 * S, 0.3,
        12.0, 8.4, 3.2, 0.9, 0.8, -6.5,
        7.0, 2.2, 0.4,
        Math.random() * 6.2832, (Math.random() - 0.5) * 3.4, 1.3, 0.4);
    }
  }

  /** 지면/수면 충돌: 흙먼지 기둥 또는 하얀 물기둥 */
  groundImpact(pos, size = 1) {
    if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) return;
    const S = Number.isFinite(size) ? clamp(size, 0.2, 3) : 1;
    const D = this.detail;
    const water = this.world && typeof this.world.isWater === 'function'
      ? this.world.isWater(pos.x, pos.z) : false;
    if (water) {
      // 수면 명중은 전용 물기둥 연출로 보낸다 (물보라·물안개·수면 고리)
      this.waterSplash(pos, S, clamp(0.8 + S * 0.6, 0.8, 2.2));
      return;
    }
    const cnt = Math.max(8, Math.round(46 * S * D));
    for (let i = 0; i < cnt; i++) {
      _v.set((Math.random() - 0.5) * 28, Math.random() * 22, (Math.random() - 0.5) * 28).multiplyScalar(S);
      this.smoke.spawn(pos.x, pos.y + 2, pos.z, _v.x, _v.y, _v.z,
        FX.DUST_LIFE * (0.7 + Math.random() * 0.3), 4 * S, 24 * S, 0.42, 0.37, 0.3, 0.5, 0.9, -1.2,
        0.5, 0.46, 0.4, Math.random() * 6.2832, (Math.random() - 0.5) * 0.7, 1.3);
    }
    // 흙먼지 속에서 튀는 작은 자갈과 불티
    const grains = Math.max(4, Math.round(14 * S * D));
    for (let i = 0; i < grains; i++) {
      _v.set((Math.random() - 0.5) * 34, 8 + Math.random() * 20, (Math.random() - 0.5) * 34).multiplyScalar(S);
      this.streaks.spawn(pos.x, pos.y + 1, pos.z, _v.x, _v.y, _v.z,
        0.3 + Math.random() * 0.4, 1.4, 0.4, 1.5, 1.1, 0.7, 0.8, 1.2, -14,
        0.9, 0.7, 0.45);
    }
    this._shockwave(pos, FX.SHOCK_D_END * S * 0.7, 0xd8b48a, 0.4);
  }

  update(dt, world, viewH, fov) {
    // 일시정지나 탭 복귀 직후의 비정상 시간이 입자·광원으로 새지 않게 막는다
    if (!Number.isFinite(dt)) dt = 0;
    if (world) this.world = world;
    if (world && world.sunDir && world.sunDir.lengthSq() > 1e-6) {
      this.smoke.mat.uniforms.uSunDir.value.copy(world.sunDir);
      this.wsmoke.mat.uniforms.uSunDir.value.copy(world.sunDir);
    }
    // 조명 모듈의 최신값을 연기 셰이더와 발광 상한에 나눠준다 (목록은 생성 시 한 번만 만든다)
    for (let i = 0; i < this._sunPS.length; i++) {
      const u = this._sunPS[i].mat.uniforms;
      if (u.uSunE) u.uSunE.value = SUN_E;
      if (u.uSkyMean) u.uSkyMean.value = LIGHT.skyMean;
      if (u.uSunColor) u.uSunColor.value.copy(LIGHT.sunColor);
    }
    for (let i = 0; i < this._emitPS.length; i++) {
      const u = this._emitPS[i].mat.uniforms;
      if (u.uFlash) u.uFlash.value = EMISSIVE.flash;
    }
    // 상층풍으로 연기를 흘려보낸다 (바람 값은 유한할 때만 씀)
    const wx = world && Number.isFinite(world.windX) ? world.windX * FX.SMOKE_WIND : 0;
    const wz = world && Number.isFinite(world.windZ) ? world.windZ * FX.SMOKE_WIND : 0;
    this.smoke.wind.set(Number.isFinite(wx) ? wx : 0, 0, Number.isFinite(wz) ? wz : 0);
    this.wsmoke.wind.copy(this.smoke.wind);

    // 프레임 시간이 늘어나면 발생량을 줄여 중간 품질에서도 60fps를 지킨다
    if (dt > 0 && dt < 0.5) {
      this.frameSmooth += (dt - this.frameSmooth) * 0.05;
      this.detail = clamp(0.018 / this.frameSmooth, 0.45, 1);
    }
    if (dt > 0) {
      this.time += dt;
      // 순서가 뒤섞여 들어와도 때가 된 것은 모두 골라 시간 순서대로 터뜨린다.
      // 매 프레임 새 배열을 만들지 않도록 예약 버퍼를 재사용한다.
      const due = this._due;
      due.length = 0;
      for (let k = this.pending.length - 1; k >= 0; k--) {
        if (this.pending[k].t <= this.time) {
          due.push(this.pending[k]);
          this.pending.splice(k, 1);
        }
      }
      if (due.length) {
        due.sort(_byTime);
        for (let k = 0; k < due.length; k++) due[k].fn();
      }
    }

    this.smoke.update(dt, viewH, fov);
    this.wsmoke.update(dt, viewH, fov);
    this.fire.update(dt, viewH, fov);
    this.streaks.update(dt, viewH, fov);
    this.glow.update(dt, viewH, fov);

    if (this.flashT > 0) {
      this.flashT -= dt;
      this.flashLight.intensity *= Math.exp(-dt * 9);
      if (this.flashT <= 0) this.flashLight.intensity = 0;
    }

    for (let i = this.shocks.length - 1; i >= 0; i--) {
      const r = this.shocks[i];
      r.t += dt;
      if (r.t < 0) { r.s.visible = false; continue; }
      if (r.t >= r.life) {
        r.s.visible = false;
        this.shockPool.push(r.s);
        this.shocks.splice(i, 1);
        continue;
      }
      r.s.visible = true;
      const k = r.t / r.life;
      const grow = r.ex === 1 ? 1 - (1 - k) * (1 - k) : 1 - Math.pow(clamp(1 - k, 0, 1), r.ex);
      r.s.scale.setScalar(lerp(r.s0, r.s1, grow));
      // 초반에 확 밝아졌다가 빠르게 잦아드는 충격파 특유의 곡선
      const flashIn = k < 0.12 ? k / 0.12 : 1;
      r.s.material.opacity = r.op * flashIn * (1 - k) * (1 - k);
      if (r.spin) r.s.material.rotation += r.spin * dt;
    }

    for (let i = this.debris.length - 1; i >= 0; i--) {
      const d = this.debris[i];
      d.life -= dt;
      d.v.y -= 9.8 * dt;
      d.v.multiplyScalar(Math.exp(-0.25 * dt));
      d.m.position.addScaledVector(d.v, dt);
      d.m.rotation.x += d.w.x * dt;
      d.m.rotation.y += d.w.y * dt;
      d.m.rotation.z += d.w.z * dt;
      // 처음엔 굵고 진한 줄기, 1~3초에 걸쳐 옅어진다. 중력으로 아래로 휜다.
      if (d.trail && d.trailT < d.trailMax) {
        d.trailT += dt;
        d.emit += dt;
        while (d.emit > FX.TRAIL_INTERVAL && this.smoke.count < this.smoke.max) {
          d.emit -= FX.TRAIL_INTERVAL;
          const fade = clamp(1 - d.trailT / d.trailMax, 0.15, 1);
          this.smoke.spawn(d.m.position.x, d.m.position.y, d.m.position.z,
            d.v.x * 0.2, d.v.y * 0.2 - 1.5, d.v.z * 0.2,
            FX.TRAIL_LIFE * (0.8 + Math.random() * 0.4), 3, FX.TRAIL_D_END,
            0.3 * fade + 0.06, 0.28 * fade + 0.06, 0.25 * fade + 0.05,
            0.55 * fade + 0.12, 0.6, -1.5,
            0.22, 0.21, 0.2, Math.random() * 6.2832, (Math.random() - 0.5) * 0.6, 1.5);
        }
      }
      const wx = d.m.position.x, wz = d.m.position.z;
      const gh = this.world ? this.world.heightAt(wx, wz) : 0;
      const sea = this.world && typeof this.world.isWater === 'function'
        ? this.world.isWater(wx, wz) : gh <= 0.2;
      if (sea) {
        // 바다에 떨어진 쇳조각은 둥둥 뜨지 않고 가라앉는다
        if (!d.splash && d.m.position.y <= 0.6) {
          d.splash = true;
          d.trail = false;
          // 닿는 순간 하얀 물보라를 몇 개 터뜨린다
          for (let k = 0; k < 3; k++) {
            _v3.set((Math.random() - 0.5) * 14, 6 + Math.random() * 10, (Math.random() - 0.5) * 14);
            this.smoke.spawn(wx, 0.8, wz, _v3.x, _v3.y, _v3.z,
              1.6 + Math.random() * 0.8, 1.5, 7, 0.72, 0.8, 0.88, 0.55, 1.1, -6,
              0.8, 0.86, 0.92, Math.random() * 6.2832, (Math.random() - 0.5) * 1.2, 1.4);
          }
        }
        if (d.m.position.y < 0.2) {
          // 물속에서는 더 빨리 가라앉고 회전을 멈춘다
          d.v.multiplyScalar(Math.exp(-1.6 * dt));
          d.v.y -= 6 * dt;
          d.w.multiplyScalar(Math.exp(-2.5 * dt));
          d.life -= dt * 1.5;
        }
        if (d.m.position.y < -8) d.life = Math.min(d.life, 0.1);
      } else if (d.m.position.y < gh) {
        d.m.position.y = gh;
        d.v.set(0, 0, 0);
        d.w.set(0, 0, 0);
        d.trail = false;
      }
      if (d.life <= 0) {
        d.m.visible = false;
        this.debrisPool.push(d.m);
        if (this._vecPool) { this._vecPool.push(d.v, d.w); }
        this.debris.splice(i, 1);
      }
    }
    this.shake = Math.max(0, this.shake - dt * 1.5);
  }
}

// ------------------------------------------------------------------ 연속 실크 윙팁 보텍스 리본
// 카메라 정렬 삼각형 띠로 끊김 없이 이어지는 날개끝 소용돌이 구름이다
const RIBBON_N = 120;
export class TrailRibbon {
  constructor(scene, { width = 0.55, life = 2.2, opacity = 0.65 } = {}) {
    this.scene = scene || null;
    this.N = RIBBON_N;
    this.life = life;
    this.centers = new Float32Array(this.N * 3);
    this.ages = new Float32Array(this.N);
    this.ints = new Float32Array(this.N);
    this.count = 0;
    this.acc = 0;
    this.time = 0;
    this.last = new THREE.Vector3(NaN, NaN, NaN);
    const N2 = this.N * 2;
    const g = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(new Float32Array(N2 * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aPrev = new THREE.BufferAttribute(new Float32Array(N2 * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aNext = new THREE.BufferAttribute(new Float32Array(N2 * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aSide = new THREE.BufferAttribute(new Float32Array(N2), 1).setUsage(THREE.StaticDrawUsage);
    this.aAge = new THREE.BufferAttribute(new Float32Array(N2), 1).setUsage(THREE.DynamicDrawUsage);
    this.aInt = new THREE.BufferAttribute(new Float32Array(N2), 1).setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.N; i++) {
      this.aSide.setX(i * 2, -1);
      this.aSide.setX(i * 2 + 1, 1);
    }
    this.aSide.needsUpdate = true;
    g.setAttribute('position', this.aPos);
    g.setAttribute('aPrev', this.aPrev);
    g.setAttribute('aNext', this.aNext);
    g.setAttribute('aSide', this.aSide);
    g.setAttribute('aAge', this.aAge);
    g.setAttribute('aInt', this.aInt);
    const idx = new Uint16Array((this.N - 1) * 6);
    let k = 0;
    for (let i = 0; i < this.N - 1; i++) {
      const r0 = i * 2, r1 = i * 2 + 1, r2 = i * 2 + 2, r3 = i * 2 + 3;
      idx[k++] = r0; idx[k++] = r1; idx[k++] = r2;
      idx[k++] = r1; idx[k++] = r3; idx[k++] = r2;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uWidth: { value: width },
          uLife: { value: life },
          uOpacity: { value: opacity },
          uTime: { value: 0 },
          uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
          uSunColor: { value: LIGHT.sunColor.clone() },
          uAmbient: { value: new THREE.Color(0.42, 0.46, 0.55) },
        },
      ]),
      vertexShader: /* glsl */`
        #include <common>
        #include <fog_pars_vertex>
        #include <logdepthbuf_pars_vertex>
        attribute vec3 aPrev; attribute vec3 aNext;
        attribute float aSide; attribute float aAge; attribute float aInt;
        uniform float uWidth; uniform float uLife; uniform vec3 uSunDir;
        varying float vAge; varying float vInt; varying float vSide;
        varying vec3 vViewV; varying vec3 vSunV;
        void main(){
          vAge = aAge; vInt = aInt; vSide = aSide;
          vec4 mvC = modelViewMatrix * vec4(position, 1.0);
          vec4 mvP = modelViewMatrix * vec4(aPrev, 1.0);
          vec4 mvN = modelViewMatrix * vec4(aNext, 1.0);
          vec3 tangent = mvN.xyz - mvP.xyz;
          float tl = length(tangent);
          vec3 tDir = tl > 1.0e-5 ? tangent / tl : vec3(0.0, 0.0, 1.0);
          vec3 toCam = -mvC.xyz;
          float vl = length(toCam);
          vec3 viewDir = vl > 1.0e-4 ? toCam / vl : vec3(0.0, 0.0, 1.0);
          vec3 sideV = cross(tDir, viewDir);
          float sl = length(sideV);
          vec3 sideDir = sl > 1.0e-6 ? sideV / sl : vec3(1.0, 0.0, 0.0);
          float grow = 0.3 + sqrt(max(vAge, 0.0)) * 1.8;
          float w = uWidth * grow;
          mvC.xyz += sideDir * (aSide * w * 0.5);
          vViewV = viewDir;
          vec3 sdV = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
          float sdl = length(sdV);
          vSunV = sdl > 1.0e-6 ? sdV / sdl : vec3(0.0, 1.0, 0.0);
          vec4 mvPosition = mvC;
          gl_Position = projectionMatrix * mvC;
          #include <logdepthbuf_vertex>
          #include <fog_vertex>
        }`,
      fragmentShader: /* glsl */`
        #include <common>
        #include <fog_pars_fragment>
        #include <logdepthbuf_pars_fragment>
        uniform vec3 uSunColor; uniform vec3 uAmbient;
        uniform float uLife; uniform float uTime; uniform float uOpacity;
        varying float vAge; varying float vInt; varying float vSide;
        varying vec3 vViewV; varying vec3 vSunV;
        float rh(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float rv(vec2 p){
          vec2 i = floor(p); vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(rh(i), rh(i + vec2(1.0, 0.0)), f.x), mix(rh(i + vec2(0.0, 1.0)), rh(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float rfbm(vec2 p){
          float v = 0.0; float a = 0.5;
          for (int k = 0; k < 4; k++){ v += a * rv(p); p *= 2.03; a *= 0.5; }
          return v;
        }
        void main(){
          #include <logdepthbuf_fragment>
          float life = max(uLife, 1.0e-3);
          float ageF = clamp(vAge / life, 0.0, 1.0);
          float tailFade = pow(max(1.0 - ageF, 0.0), 1.6);
          float headFade = smoothstep(0.0, 0.12, vAge);
          float core = exp(-vSide * vSide * 3.0);
          float along = vAge * 1.4 - uTime * 2.2;
          // 흐름 방향으로 길게 늘어난 저주파 덩어리 + 스팬 방향 미세 섬유 = 실크 결
          float n1 = rfbm(vec2(along * 0.8, vSide * 1.2));
          float n2 = rfbm(vec2(along * 2.6 + 11.0, vSide * 5.4 - uTime * 0.7));
          float n = n1 * 0.66 + n2 * 0.34;
          float erode = smoothstep(0.22, 0.78, n + (1.0 - ageF) * 0.35);
          // 가는 실크 섬유: 알파를 깎지 않고 아주 조금만 더한다
          float silk = pow(max(0.5 + 0.5 * sin(vSide * 23.0 + n2 * 6.2832 + along * 1.3), 0.0), 2.0);
          float a = uOpacity * vInt * core * tailFade * headFade * (0.30 + 0.70 * erode + 0.09 * silk * vInt);
          a = clamp(a, 0.0, 0.9);
          if (!(a > 0.004)) discard;
          vec3 vv = length(vViewV) > 1.0e-6 ? normalize(vViewV) : vec3(0.0, 0.0, 1.0);
          vec3 sv = length(vSunV) > 1.0e-6 ? normalize(vSunV) : vec3(0.0, 1.0, 0.0);
          float cosT = clamp(dot(vv, sv), -1.0, 1.0);
          float gg = 0.45;
          float denom = max(1.0 + gg * gg - 2.0 * gg * cosT, 1.0e-3);
          float hg = (1.0 - gg * gg) / (pow(max(denom, 0.0), 1.5) * 12.566);
          float phase = mix(1.0, hg * 12.566, 0.55);
          // 띠 양쪽 모서리에서 태양빛이 새어 나오는 은빛 림 (미 산란 느낌)
          float rim = pow(clamp(abs(vSide), 0.0, 1.0), 7.0);
          vec3 base = vec3(0.93, 0.95, 1.0);
          vec3 lit = uAmbient * (1.0 + 0.45 * rim)
                   + uSunColor * (0.35 + 0.65 * phase) * (1.0 + 1.35 * rim * phase);
          vec3 col = min(base * lit, vec3(18.0));
          gl_FragColor = vec4(col, a);
          #include <fog_fragment>
        }`,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true,
      blending: THREE.NormalBlending,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 6;
    this._sm = 0;
  }
  push(p, intensity, dt = 0.016) {
    if (!p || !Number.isFinite(p.x + p.y + p.z)) return;
    const it = Number.isFinite(intensity) ? clamp(intensity, 0, 1) : 0;
    const step = Number.isFinite(dt) ? Math.max(dt, 0) : 0.016;
    this.acc += step;
    if (this.count > 0) {
      const li = this.count - 1;
      const dx = p.x - this.centers[li * 3];
      const dy = p.y - this.centers[li * 3 + 1];
      const dz = p.z - this.centers[li * 3 + 2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const sameSpot = !(dist > 1.0e-4);
      if (this.acc < 0.016 && dist < 2.5 && !sameSpot) {
        this.centers[li * 3] = p.x; this.centers[li * 3 + 1] = p.y; this.centers[li * 3 + 2] = p.z;
        this.ints[li] = it;
        return;
      }
      if (sameSpot && this.acc < 0.016) {
        this.ints[li] = it;
        return;
      }
    }
    if (this.count >= this.N) {
      this.centers.copyWithin(0, 3);
      this.ages.copyWithin(0, 1);
      this.ints.copyWithin(0, 1);
      this.count = this.N - 1;
    }
    const i = this.count;
    this.centers[i * 3] = p.x; this.centers[i * 3 + 1] = p.y; this.centers[i * 3 + 2] = p.z;
    this.ages[i] = 0;
    this.ints[i] = it;
    this.count++;
    this.last.copy(p);
    this.acc = 0;
  }
  setSun(dir, sunColor, ambient) {
    if (dir && Number.isFinite(dir.x + dir.y + dir.z) && dir.lengthSq() > 1e-8) {
      this.mat.uniforms.uSunDir.value.copy(dir).normalize();
    }
    if (sunColor) this.mat.uniforms.uSunColor.value.copy(sunColor);
    if (ambient) this.mat.uniforms.uAmbient.value.copy(ambient);
  }
  update(dt) {
    const step = Number.isFinite(dt) ? Math.max(dt, 0) : 0;
    this.time += step;
    this.mat.uniforms.uTime.value = this.time;
    if (step > 0 && this.count > 0) {
      for (let i = 0; i < this.count; i++) this.ages[i] += step;
      let cut = 0;
      while (cut < this.count && this.ages[cut] > this.life) cut++;
      if (cut > 0) {
        const keep = this.count - cut;
        if (keep > 0) {
          this.centers.copyWithin(0, cut * 3, this.count * 3);
          this.ages.copyWithin(0, cut, this.count);
          this.ints.copyWithin(0, cut, this.count);
        }
        this.count = keep;
      }
    }
    let anyLit = false;
    for (let i = 0; i < this.count; i++) {
      if (this.ints[i] > 0.01) { anyLit = true; break; }
    }
    if (this.count < 2 || !anyLit) {
      this.mesh.visible = false;
      this.geo.setDrawRange(0, 0);
      return;
    }
    for (let i = 0; i < this.count; i++) {
      const pi = Math.max(0, i - 1) * 3;
      const ni = Math.min(this.count - 1, i + 1) * 3;
      const ci = i * 3;
      const cx = this.centers[ci], cy = this.centers[ci + 1], cz = this.centers[ci + 2];
      for (let k = 0; k < 2; k++) {
        const vi = i * 2 + k;
        this.aPos.setXYZ(vi, cx, cy, cz);
        this.aPrev.setXYZ(vi, this.centers[pi], this.centers[pi + 1], this.centers[pi + 2]);
        this.aNext.setXYZ(vi, this.centers[ni], this.centers[ni + 1], this.centers[ni + 2]);
        this.aAge.setX(vi, this.ages[i]);
        this.aInt.setX(vi, this.ints[i]);
      }
    }
    const vCount = this.count * 2;
    this.aPos.clearUpdateRanges();
    this.aPos.addUpdateRange(0, vCount * 3);
    this.aPrev.clearUpdateRanges();
    this.aPrev.addUpdateRange(0, vCount * 3);
    this.aNext.clearUpdateRanges();
    this.aNext.addUpdateRange(0, vCount * 3);
    this.aAge.clearUpdateRanges();
    this.aAge.addUpdateRange(0, vCount);
    this.aInt.clearUpdateRanges();
    this.aInt.addUpdateRange(0, vCount);
    this.aPos.needsUpdate = true;
    this.aPrev.needsUpdate = true;
    this.aNext.needsUpdate = true;
    this.aAge.needsUpdate = true;
    this.aInt.needsUpdate = true;
    this.geo.setDrawRange(0, (this.count - 1) * 6);
    this.mesh.visible = true;
  }
  dispose() {
    if (this.mesh && this.mesh.parent) this.mesh.parent.remove(this.mesh);
    if (this.geo) this.geo.dispose();
    if (this.mat) this.mat.dispose();
    this.mesh = null;
  }
}

// 동체 둘레에 잡히는 충격파 구름 고리이다
function buildCollarGeo(rBase, len) {
  const g = new THREE.CylinderGeometry(1, 1, len, 48, 12, true);
  g.rotateX(Math.PI / 2);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const t = clamp((z + len * 0.5) / len, 0, 1);
    const grow = 0.72 + 0.55 * t;
    pos.setX(i, x * rBase * grow);
    pos.setY(i, y * rBase * grow * 0.85);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}
// 충격파 고리 재질이다
function makeConeMat(alphaMul) {
  return new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uOpacity: { value: 0 },
        uTime: { value: 0 },
        uAlphaMul: { value: alphaMul },
        uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
        uSunColor: { value: LIGHT.sunColor.clone() },
        uAmbient: { value: new THREE.Color(0.42, 0.46, 0.55) },
      },
    ]),
    vertexShader: /* glsl */`
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vSunV;
      uniform vec3 uSunDir;
      void main(){
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vec3 nn = normalMatrix * normal;
        float nl = length(nn);
        vN = nl > 1.0e-6 ? nn / nl : vec3(0.0, 0.0, 1.0);
        vec3 vv = -mvPosition.xyz;
        float vl = length(vv);
        vV = vl > 1.0e-3 ? vv / vl : vec3(0.0, 0.0, 1.0);
        vec3 sd = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
        float sdl = length(sd);
        vSunV = sdl > 1.0e-6 ? sd / sdl : vec3(0.0, 1.0, 0.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <logdepthbuf_vertex>
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      uniform float uOpacity; uniform float uTime; uniform float uAlphaMul;
      uniform vec3 uSunColor; uniform vec3 uAmbient;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vSunV;
      float ch(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float cn(vec2 p){
        vec2 i = floor(p); vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(ch(i), ch(i + vec2(1.0, 0.0)), f.x), mix(ch(i + vec2(0.0, 1.0)), ch(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float cfbm(vec2 p){
        float v = 0.0; float a = 0.5;
        for (int k = 0; k < 4; k++){ v += a * cn(p); p *= 2.03; a *= 0.5; }
        return v;
      }
      void main(){
        #include <logdepthbuf_fragment>
        float axial = clamp(vUv.y, 0.0, 1.0);
        float head = smoothstep(0.0, 0.10, axial);
        float n = cfbm(vec2(vUv.x * 6.0, axial * 4.0 - uTime * 1.8));
        float n2b = cfbm(vec2(vUv.x * 11.0 + 3.7, axial * 7.0 - uTime * 2.6));
        float nn = n * 0.7 + n2b * 0.3;
        float rear = 1.0 - smoothstep(0.35, 1.0, axial + (nn - 0.5) * 0.45);
        vec3 sN = length(vN) > 1.0e-6 ? normalize(vN) : vec3(0.0, 0.0, 1.0);
        vec3 sV = length(vV) > 1.0e-6 ? normalize(vV) : vec3(0.0, 0.0, 1.0);
        float ndv = clamp(abs(dot(sN, sV)), 0.0, 1.0);
        float facing = pow(max(ndv, 0.0), 0.7);
        vec3 sL = length(vSunV) > 1.0e-6 ? normalize(vSunV) : vec3(0.0, 1.0, 0.0);
        float ndl = clamp((dot(sN, sL) + 0.6) / 1.6, 0.0, 1.0);
        float cosT = clamp(dot(sV, sL), -1.0, 1.0);
        float g2 = 0.6;
        float denom = max(1.0 + g2 * g2 - 2.0 * g2 * cosT, 1.0e-3);
        float hg = (1.0 - g2 * g2) / (pow(max(denom, 0.0), 1.5) * 12.566);
        float phase = mix(1.0, hg * 12.566, 0.55);
        // 껍질 실루엣을 따라 태양빛이 산란되는 은빛 림
        float rim = pow(max(1.0 - ndv, 0.0), 3.0);
        vec3 base = mix(vec3(0.86, 0.91, 1.0), vec3(1.0), nn);
        vec3 col = base * (uAmbient * (1.1 + 0.45 * rim)
                 + uSunColor * ndl * phase * (0.9 + 1.35 * rim));
        col = min(col, vec3(18.0));
        // 알파 식은 그대로 두어 얕은 카메라 각도에서의 가시성을 깎지 않는다
        float a = uOpacity * uAlphaMul * head * rear * facing * (0.35 + 0.65 * nn);
        a = clamp(a, 0.0, 0.9);
        if (!(a > 0.004)) discard;
        gl_FragColor = vec4(col, a);
        #include <fog_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true,
  });
}

/** 천음속 베이퍼 콘 (마하 0.95~1.02, 습한 저고도) */
export function makeVaporCone() {
  const outerMat = makeConeMat(1.0);
  const innerMat = makeConeMat(0.4);
  const outerGeo = buildCollarGeo(2.3, 7.0);
  const innerGeo = buildCollarGeo(2.3 * 0.85, 6.2);
  const outer = new THREE.Mesh(outerGeo, outerMat);
  outer.position.set(0, 0.3, 1.2);
  outer.renderOrder = 6;
  const inner = new THREE.Mesh(innerGeo, innerMat);
  inner.position.set(0, 0.3, 1.2);
  inner.renderOrder = 6;
  const group = new THREE.Group();
  group.add(outer);
  group.add(inner);
  group.visible = false;
  group.userData.mats = [outerMat, innerMat];
  group.userData.set = (v, t) => {
    const vv = Number.isFinite(v) ? clamp(v, 0, 1) : 0;
    for (const m of group.userData.mats) {
      m.uniforms.uOpacity.value = vv;
      if (Number.isFinite(t)) m.uniforms.uTime.value = t;
    }
    group.visible = vv > 0.01;
  };
  group.userData.setSun = (dir, sunColor, ambient) => {
    for (const m of group.userData.mats) {
      if (dir && Number.isFinite(dir.x + dir.y + dir.z) && dir.lengthSq() > 1e-8) {
        m.uniforms.uSunDir.value.copy(dir).normalize();
      }
      if (sunColor) m.uniforms.uSunColor.value.copy(sunColor);
      if (ambient) m.uniforms.uAmbient.value.copy(ambient);
    }
  };
  return group;
}

// 주익 상면 캠버를 따라 휜 응결 껍질 지오메트리이다.
// 기체 로컬 좌표 기준 주익 실측값 (f15c_v2 글비 모델의 주익 노드를 버텍스 단위로 측정):
//   앞전: 뿌리 z=-1.44 → 끝단 z=+2.74,  뒷전: 뿌리 z=+2.48 → 끝단 z=+4.16  (|x| 2.0~6.53)
//   상면 높이: 뿌리 y=0.536(앞전)~0.479(뒷전), 끝단 y=0.334~0.329 (시위 중앙이 0.03 정도 볼록)
// 이 단면을 그대로 재현해야 껍질이 날개에서 떠 보이거나 동체에 파묻히지 않는다.
const WING_PLANFORM = {
  rootX: 1.95, tipX: 6.50,
  leRootZ: -1.44, leTipZ: 2.74,
  teRootZ: 2.48, teTipZ: 4.16,
  leYRoot: 0.536, leYTip: 0.334,
  teYRoot: 0.478, teYTip: 0.329,
  bulgeRoot: 0.036, bulgeTip: 0.008,
};
// 시위 u(0 앞전 ~ 1 뒷전), 스팬 s(0 뿌리 ~ 1 끝단) 지점의 주익 상면 좌표
function wingSurfacePoint(u, s, out) {
  const W = WING_PLANFORM;
  const uu = clamp(u, 0, 1);
  const le = W.leRootZ + (W.leTipZ - W.leRootZ) * s;
  const te = W.teRootZ + (W.teTipZ - W.teRootZ) * s;
  const leY = W.leYRoot + (W.leYTip - W.leYRoot) * s;
  const teY = W.teYRoot + (W.teYTip - W.teYRoot) * s;
  const bulge = W.bulgeRoot + (W.bulgeTip - W.bulgeRoot) * s;
  // sin 은 0~1 구간에서 음수가 되지 않지만, 부동소수 오차로 음수가 새지 않게 한 번 더 막는다
  const sn = Math.sin(Math.PI * uu);
  const bump = Math.pow(Math.max(sn, 0), 1.3);
  out[0] = W.rootX + (W.tipX - W.rootX) * s;
  out[1] = leY + (teY - leY) * uu + bulge * bump;
  out[2] = le + (te - le) * uu;
  return out;
}
function buildWingShellGeo(layerH) {
  const g = new THREE.PlaneGeometry(1, 1, 30, 12);
  const pos = g.attributes.position;
  const p = [0, 0, 0];
  for (let i = 0; i < pos.count; i++) {
    // 평면 지오메트리의 uv.x 를 시위 방향, uv.y 를 스팬 방향으로 그대로 쓴다 (셰이더 vUv 규약 유지)
    const u = clamp(pos.getX(i) + 0.5, 0, 1);
    const s = clamp(pos.getY(i) + 0.5, 0, 1);
    wingSurfacePoint(u, s, p);
    pos.setXYZ(i, p[0], p[1] + layerH, p[2]);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}
// LEX(앞전 확장) 위를 따라 흐르는 앞전 와류 띠 지오메트리이다.
// 동체 숄더 상면 실측: z=-4.6 에서 y≈0.51~0.60(|x| 0.7~0.9), z=-1.6 에서 y≈0.61~0.69(|x| 0.7~2.1).
// 띠는 이 숄더 위를 2~9 cm 만 띄워 밀착시키고, 뒤로 갈수록 바깥으로 벌어져 주익 뿌리 앞전과 만난다.
function lexSurfacePoint(u, w, out) {
  const uu = clamp(u, 0, 1);
  const ww = clamp(w, 0, 1);
  const xIn = 0.70;
  const xOut = 0.95 + 1.15 * uu;   // 주익 뿌리 앞전(x≈2.0)과 자연스럽게 이어진다
  out[0] = xIn + (xOut - xIn) * ww;
  out[1] = 0.60 + 0.16 * uu - 0.055 * ww;   // 숄더 상면 + 2~9 cm
  out[2] = -5.00 + 3.45 * uu + 0.34 * ww;
  return out;
}
function buildLexStripGeo() {
  const g = new THREE.PlaneGeometry(1, 1, 20, 6);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    // uv.x: LEX 앞끝(-5.0)에서 주익 뿌리 앞전(-1.55)까지 흐르는 방향, uv.y: 안쪽에서 바깥쪽
    const u = clamp(pos.getX(i) + 0.5, 0, 1);
    const w = clamp(pos.getY(i) + 0.5, 0, 1);
    const p = lexSurfacePoint(u, w, [0, 0, 0]);
    pos.setXYZ(i, p[0], p[1], p[2]);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}
// 응결 껍질 재질이다
function makeOverWingMat(alphaMul) {
  return new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uIntensity: { value: 0 },
        uTime: { value: 0 },
        uLayerAlpha: { value: alphaMul },
        uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
        uSunColor: { value: LIGHT.sunColor.clone() },
        uAmbient: { value: new THREE.Color(0.42, 0.46, 0.55) },
      },
    ]),
    vertexShader: /* glsl */`
      #include <common>
      #include <fog_pars_vertex>
      #include <logdepthbuf_pars_vertex>
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vSunV;
      uniform vec3 uSunDir;
      void main(){
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vec3 nn = normalMatrix * normal;
        float nl = length(nn);
        vN = nl > 1.0e-6 ? nn / nl : vec3(0.0, 1.0, 0.0);
        vec3 vv = -mvPosition.xyz;
        float vl = length(vv);
        vV = vl > 1.0e-3 ? vv / vl : vec3(0.0, 0.0, 1.0);
        vec3 sd = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
        float sdl = length(sd);
        vSunV = sdl > 1.0e-6 ? sd / sdl : vec3(0.0, 1.0, 0.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <logdepthbuf_vertex>
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      #include <logdepthbuf_pars_fragment>
      uniform float uIntensity; uniform float uTime; uniform float uLayerAlpha;
      uniform vec3 uSunColor; uniform vec3 uAmbient;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vSunV;
      float oh(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float on(vec2 p){
        vec2 i = floor(p); vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(oh(i), oh(i + vec2(1.0, 0.0)), f.x), mix(oh(i + vec2(0.0, 1.0)), oh(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float ofbm(vec2 p){
        float v = 0.0; float a = 0.5;
        for (int k = 0; k < 4; k++){ v += a * on(p); p *= 2.07; a *= 0.5; }
        return v;
      }
      void main(){
        #include <logdepthbuf_fragment>
        vec3 sN = length(vN) > 1.0e-6 ? normalize(vN) : vec3(0.0, 1.0, 0.0);
        vec3 sV = length(vV) > 1.0e-6 ? normalize(vV) : vec3(0.0, 0.0, 1.0);
        float ndv = abs(dot(sN, sV));
        // 3인칭 체이스 카메라는 주익 상면을 10~20도로 얕게 본다 (ndv 0.17~0.34).
        // 예전 smoothstep(0.05, 0.35, ndv) 는 이 구간에서 알파를 절반 이하로 깎아 연출을 지웠다.
        // 각도 페이드를 0.015~0.13 으로 완화해 체이스에서도 풍성하게 보이고, 완전 엣지온에서만 사라지게 한다.
        float fres = smoothstep(0.015, 0.13, ndv);
        // 앞전 바로 뒤에서 피어올라 뒷전까지 이어진다 (예전에는 시위 10% 지점부터 급히 사라져 밀도가 낮았다)
        float le = smoothstep(0.0, 0.045, vUv.x);
        float aft = 1.0 - smoothstep(0.42, 0.98, vUv.x);
        float span = smoothstep(0.0, 0.05, vUv.y) * (1.0 - 0.70 * smoothstep(0.82, 1.0, vUv.y));
        float mask = le * aft * span;
        // 앞전 와류가 뒤로 흘러가며 두 갈래로 갈라지는 결: 스팬 방향으로 늘어선 줄기가 시위 방향으로 흐른다
        float warp = ofbm(vec2(vUv.x * 2.3 + 0.7, vUv.y * 3.1));
        float streak = ofbm(vec2(vUv.x * 3.4 - uTime * 1.9, vUv.y * 8.5 + warp * 0.9));
        float flow = ofbm(vec2(vUv.x * 5.2 - uTime * 1.5, vUv.y * 2.8 + uTime * 0.10));
        float billow = ofbm(vec2(vUv.x * 10.5 - uTime * 2.7, vUv.y * 5.6 + uTime * 0.22));
        // 시위 방향으로 아주 가늘게 흐르는 실크 섬유 결
        float fiber = ofbm(vec2(vUv.x * 17.0 - uTime * 3.1, vUv.y * 44.0 + warp * 3.0));
        float silk = pow(max(0.5 + 0.5 * sin(vUv.y * 38.0 + fiber * 9.0 + vUv.x * 4.0), 0.0), 2.0);
        float n = streak * 0.42 + flow * 0.33 + billow * 0.25;
        // 대비를 크게 잡아 뭉게진 덩어리와 얇은 줄기가 확실히 갈리게 한다
        float body = smoothstep(0.30, 0.62, n);
        float wisp = smoothstep(0.50, 0.82, n);
        vec3 sL = length(vSunV) > 1.0e-6 ? normalize(vSunV) : vec3(0.0, 1.0, 0.0);
        float ndl = clamp((dot(sN, sL) + 0.6) / 1.6, 0.0, 1.0);
        float cosT = clamp(dot(sV, sL), -1.0, 1.0);
        float g3 = 0.6;
        float denom = max(1.0 + g3 * g3 - 2.0 * g3 * cosT, 1.0e-3);
        float hg = (1.0 - g3 * g3) / (pow(max(denom, 0.0), 1.5) * 12.566);
        float phase = mix(1.0, hg * 12.566, 0.55);
        // 태양을 등지고 볼 때 응결 껍질 가장자리가 은빛으로 타오르는 미 산란 림
        float rim = pow(max(1.0 - clamp(ndv, 0.0, 1.0), 0.0), 3.0);
        vec3 base = mix(vec3(0.88, 0.92, 1.0), vec3(1.0), n);
        vec3 col = base * (uAmbient * (1.1 + 0.50 * rim)
                 + uSunColor * ndl * phase * (0.9 + 1.55 * rim));
        col += vec3(0.90, 0.95, 1.0) * uSunColor * (0.55 * rim * phase);
        col = min(col, vec3(18.0));
        // 알파는 기존 식을 그대로 유지하고 실크 결 만큼만 더한다 (얕은 각도 가시성 보존)
        float a = uIntensity * uLayerAlpha * mask * fres * (0.34 + 0.66 * body) * (0.72 + 0.48 * wisp + 0.12 * silk);
        a = clamp(a, 0.0, 0.92);
        if (!(a > 0.004)) discard;
        gl_FragColor = vec4(col, a);
        #include <fog_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true,
  });
}

/**
 * 고기동 주익 윗면 응결 베이퍼 (주익 캠버를 따라 휜 3겹 껍질 + LEX 앞전 와류 띠)
 * 지오메트리는 F-15C 주익/숄더 실측 좌표를 그대로 쓰므로 모델 로컬 원점에 그대로 붙인다.
 * 레이어 알파는 3겹이 겹쳐도 뿌옇게 뭉개지지 않도록 위로 갈수록 빠르게 옅어진다.
 */
export function makeOverWingVapor() {
  const layerAlphas = [0.62, 0.38, 0.22];
  const layerHeights = [0.09, 0.24, 0.42];
  const mats = layerAlphas.map((a) => makeOverWingMat(a));
  const lexMat = makeOverWingMat(0.58);
  const geos = layerHeights.map((h) => buildWingShellGeo(h));
  const lexGeo = buildLexStripGeo();
  const group = new THREE.Group();
  for (const sgn of [-1, 1]) {
    for (let li = 0; li < 3; li++) {
      const m = new THREE.Mesh(geos[li], mats[li]);
      if (sgn < 0) m.scale.x = -1;   // 좌우 한 쌍 (지오메트리가 우측 기준 절대 좌표)
      m.renderOrder = 6;
      group.add(m);
    }
    const lex = new THREE.Mesh(lexGeo, lexMat);
    if (sgn < 0) lex.scale.x = -1;
    lex.renderOrder = 6;
    group.add(lex);
  }
  group.visible = false;
  const allMats = mats.concat([lexMat]);
  group.userData.mats = allMats;
  group.userData.set = (v, t) => {
    const vv = Number.isFinite(v) ? clamp(v, 0, 1) : 0;
    for (const m of allMats) {
      m.uniforms.uIntensity.value = vv;
      if (Number.isFinite(t)) m.uniforms.uTime.value = t;
    }
    group.visible = vv > 0.01;
  };
  group.userData.setSun = (dir, sunColor, ambient) => {
    for (const m of allMats) {
      if (dir && Number.isFinite(dir.x + dir.y + dir.z) && dir.lengthSq() > 1e-8) {
        m.uniforms.uSunDir.value.copy(dir).normalize();
      }
      if (sunColor) m.uniforms.uSunColor.value.copy(sunColor);
      if (ambient) m.uniforms.uAmbient.value.copy(ambient);
    }
  };
  return group;
}
