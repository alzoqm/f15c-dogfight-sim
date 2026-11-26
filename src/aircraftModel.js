// 절차적 F-15C 3D 모델 (실치수, m). 로컬 좌표: 기수 -Z, 위 +Y, 우측 +X, 원점 = 무게중심
// 움직이는 조종면(에일러론/플랩/스태빌레이터/러더/스피드브레이크), 랜딩기어, 애프터버너 화염 포함
import * as THREE from 'three';
import { clamp, lerp, mulberry32 } from './math.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { DecalGeometry } from 'three/addons/geometries/DecalGeometry.js';
import { EMISSIVE, LIGHT, registerEnvMaterial } from './lighting.js';

// 공력좌표 (x 전방, y 우측, z 위) → three 로컬
const P = (x, y, z) => new THREE.Vector3(y, z, -x);

// ---------------- 텍스처 ----------------
// 높이 캔버스를 노멀맵으로 변환 (소벨 방식, 타일 래핑)
function heightToNormal(src, strength = 2.2) {
  const w = src.width, h = src.height;
  const sd = src.getContext('2d').getImageData(0, 0, w, h).data;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const c = cv.getContext('2d');
  const out = c.createImageData(w, h);
  const hv = (x, y) => sd[((((y + h) % h) * w) + ((x + w) % w)) * 4] / 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (hv(x - 1, y) - hv(x + 1, y)) * strength;
      const dy = (hv(x, y - 1) - hv(x, y + 1)) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const o = (y * w + x) * 4;
      // 빨강 채널은 오른쪽 기울기 그대로, 초록 채널은 캔버스 아래 방향 뒤집기 반영
      out.data[o] = (dx * inv * 0.5 + 0.5) * 255;
      out.data[o + 1] = (-dy * inv * 0.5 + 0.5) * 255;
      out.data[o + 2] = (inv * 0.5 + 0.5) * 255;
      out.data[o + 3] = 255;
    }
  }
  c.putImageData(out, 0, 0);
  return cv;
}

// USAF 에어 슈페리어리티 블루 2톤 위장 + 패널/리벳/풍화 (map + normalMap + roughnessMap)
function makeSkinMaps(seed, paint) {
  const S = 1024; // 논리 해상도 (아래 그리기 코드는 그대로)
  const TS = 2048; // 실제 텍스처 해상도
  const cv = document.createElement('canvas');
  cv.width = cv.height = TS;
  const c = cv.getContext('2d');
  c.scale(TS / S, TS / S); // 이후 그리기는 1024 좌표계, 출력은 2048
  const rnd = mulberry32(seed);
  const aggr = paint === 'aggressor';
  // 기본 2톤: 밝은 쪽과 어두운 쪽
  // 밝은 청회색 2톤 (FS 36375 밝은 회청 / FS 36251 중간 회색 느낌)
  const light = aggr ? '#b3a284' : '#7f8a96';
  const dark = aggr ? '#7d7f6e' : '#646f7b';
  c.fillStyle = light;
  c.fillRect(0, 0, S, S);
  // 위장 무늬: 큰 불규칙 다각형 덩어리 (보로노이 영역 분할, 일부 영역만 진한 색)
  // 타일 래핑을 위해 지터 그리드 + 래핑 거리로 영역을 가름
  {
    const G = 4, VN = 256;
    const vrnd = mulberry32(seed * 31 + 7);
    const jx = new Float64Array(G * G), jy = new Float64Array(G * G), jd = new Uint8Array(G * G);
    for (let k = 0; k < G * G; k++) {
      jx[k] = 0.15 + vrnd() * 0.7;
      jy[k] = 0.15 + vrnd() * 0.7;
      jd[k] = vrnd() < 0.45 ? 1 : 0;
    }
    const vcv = document.createElement('canvas');
    vcv.width = vcv.height = VN;
    const vx = vcv.getContext('2d');
    const img = vx.createImageData(VN, VN);
    const px = img.data;
    const lc = [parseInt(light.slice(1, 3), 16), parseInt(light.slice(3, 5), 16), parseInt(light.slice(5, 7), 16)];
    const dc = [parseInt(dark.slice(1, 3), 16), parseInt(dark.slice(3, 5), 16), parseInt(dark.slice(5, 7), 16)];
    const cell = VN / G, half = VN / 2;
    for (let iy = 0; iy < VN; iy++) {
      const cy0 = Math.floor(iy / cell);
      for (let ix = 0; ix < VN; ix++) {
        const cx0 = Math.floor(ix / cell);
        let best = Infinity, darkWin = 0;
        for (let ay = -1; ay <= 1; ay++) {
          const gy = (((cy0 + ay) % G) + G) % G;
          for (let ax = -1; ax <= 1; ax++) {
            const gx = (((cx0 + ax) % G) + G) % G;
            const k = gy * G + gx;
            let sx = (gx + jx[k]) * cell - ix;
            let sy = (gy + jy[k]) * cell - iy;
            if (sx > half) sx -= VN; else if (sx < -half) sx += VN;
            if (sy > half) sy -= VN; else if (sy < -half) sy += VN;
            const d2 = sx * sx + sy * sy;
            if (d2 < best) { best = d2; darkWin = jd[k]; }
          }
        }
        const o = (iy * VN + ix) * 4;
        const cc = darkWin ? dc : lc;
        px[o] = cc[0]; px[o + 1] = cc[1]; px[o + 2] = cc[2]; px[o + 3] = 255;
      }
    }
    vx.putImageData(img, 0, 0);
    // 256 → 1024 논리(2048 실제) 확대: 경계가 약 8px 부드럽게 섞임
    c.imageSmoothingEnabled = true;
    c.drawImage(vcv, 0, 0, S, S);
  }
  // 저주파 색 번짐만 약하게 (햇빛 바램 느낌)
  for (let i = 0; i < 36; i++) {
    const x = rnd() * S, y = rnd() * S, r = 60 + rnd() * 120;
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    const warm = rnd() < 0.5;
    g.addColorStop(0, warm ? 'rgba(255,250,235,0.03)' : 'rgba(40,55,65,0.03)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g;
    c.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // 높이(패널 홈) + 거칠기 + 금속도 캔버스 (무광 도료와 금속 패널 대비용)
  const H = 512;
  const hcv = document.createElement('canvas');
  hcv.width = hcv.height = H;
  const hc = hcv.getContext('2d');
  hc.fillStyle = '#ffffff';
  hc.fillRect(0, 0, H, H);
  const rcv = document.createElement('canvas');
  rcv.width = rcv.height = H;
  const rc = rcv.getContext('2d');
  rc.fillStyle = '#a8a8a8';
  rc.fillRect(0, 0, H, H);
  const mcv = document.createElement('canvas');
  mcv.width = mcv.height = H;
  const mc = mcv.getContext('2d');
  mc.fillStyle = '#1a1a1a';
  mc.fillRect(0, 0, H, H);

  // 구조 패널선 (프레임 가로 + 세로 보강재, 선명하게)
  const frames = [];
  for (let i = 0; i < 8; i++) frames.push(((i + 0.3 + rnd() * 0.4) * H) / 8);
  const longerons = [];
  for (let i = 0; i < 8; i++) longerons.push(((i + 0.3 + rnd() * 0.4) * H) / 8);
  const drawPanelSet = (ctx, lineStyle, lw) => {
    ctx.strokeStyle = lineStyle;
    ctx.lineWidth = lw;
    for (const p of frames) { ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(H, p); ctx.stroke(); }
    for (const p of longerons) { ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, H); ctx.stroke(); }
  };
  // 색상 맵 패널선 (선명하게)
  drawPanelSet(c, 'rgba(28,34,40,0.45)', 1.5);
  // 높이 맵 패널 홈
  drawPanelSet(hc, '#7a7a7a', 1.5);
  // 접근 패널 (사각 + 원형)
  const rects = [];
  for (let i = 0; i < 18; i++) rects.push([rnd() * H, rnd() * H, 20 + rnd() * 50, 14 + rnd() * 34]);
  const circles = [];
  for (let i = 0; i < 10; i++) circles.push([rnd() * H, rnd() * H, 6 + rnd() * 12]);
  for (const [ctx, stroke, lw] of [[c, 'rgba(28,34,40,0.42)', 1.2], [hc, '#7a7a7a', 1.2]]) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    for (const [x, y, w, h] of rects) ctx.strokeRect(x, y, w, h);
    for (const [x, y, r] of circles) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke(); }
  }
  // 패널별 미세 톤 변주 (햇빛에 기체 곡면이 살아나도록)
  {
    const xs = [0, ...longerons.slice().sort((a, b) => a - b), H];
    const ys = [0, ...frames.slice().sort((a, b) => a - b), H];
    for (let ix = 0; ix < xs.length - 1; ix++) {
      for (let iy = 0; iy < ys.length - 1; iy++) {
        const x0 = xs[ix], x1 = xs[ix + 1], y0 = ys[iy], y1 = ys[iy + 1];
        const v = (rnd() - 0.5) * 0.09;
        c.fillStyle = v >= 0 ? `rgba(255,252,244,${v})` : `rgba(22,30,38,${-v})`;
        c.fillRect(x0, y0, x1 - x0, y1 - y0);
        const rv = (rnd() - 0.5) * 0.16;
        rc.fillStyle = rv >= 0 ? `rgba(200,200,200,${rv})` : `rgba(70,70,70,${-rv})`;
        rc.fillRect(x0, y0, x1 - x0, y1 - y0);
      }
    }
  }
  // 리벳 줄 (패널선 따라 촘촘한 점, 가까이서 볼 때 정밀감)
  {
    c.fillStyle = 'rgba(25,31,37,0.5)';
    hc.fillStyle = '#6f6f6f';
    for (const p of frames) {
      for (let x = 4; x < H; x += 7) {
        c.fillRect(x, p - 2.2, 1.4, 1.4);
        c.fillStyle = 'rgba(235,240,245,0.28)';
        c.fillRect(x, p + 1.2, 1.4, 1);
        c.fillStyle = 'rgba(25,31,37,0.5)';
        hc.fillRect(x, p - 1, 1.4, 2);
      }
    }
    for (const p of longerons) {
      for (let y = 4; y < H; y += 7) {
        c.fillRect(p - 2.2, y, 1.4, 1.4);
        hc.fillRect(p - 1, y, 2, 1.4);
      }
    }
  }
  // 금속 정비 패널 (거칠기 낮고 금속도 높게, 광택 대비)
  for (let i = 0; i < 9; i++) {
    const x = rnd() * H, y = rnd() * H, w = 26 + rnd() * 60, h = 18 + rnd() * 40;
    rc.fillStyle = 'rgba(89,89,89,0.9)';
    rc.fillRect(x, y, w, h);
    mc.fillStyle = 'rgba(217,217,217,0.9)';
    mc.fillRect(x, y, w, h);
    c.strokeStyle = 'rgba(30,36,42,0.5)';
    c.lineWidth = 1.2;
    c.strokeRect(x, y, w, h);
  }
  // 공기 흐름 방향 유막과 그을음 줄무늬 (기수에서 뒤쪽으로 길게)
  for (let i = 0; i < 90; i++) {
    const x = rnd() * H, y = rnd() * H, len = 60 + rnd() * 170, w = 2 + rnd() * 5;
    const dark = rnd() < 0.75;
    const g = c.createLinearGradient(x, y, x + len, y);
    g.addColorStop(0, dark ? 'rgba(30,28,24,0.16)' : 'rgba(235,230,215,0.10)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g;
    c.fillRect(x, y, len, w);
    const rg = rc.createLinearGradient(x, y, x + len, y);
    rg.addColorStop(0, 'rgba(150,150,150,0.28)');
    rg.addColorStop(1, 'rgba(150,150,150,0)');
    rc.fillStyle = rg;
    rc.fillRect(x, y, len, w);
  }
  // 무광 도료 얼룩 (거칠기 위주, 넓고 옅게)
  for (let i = 0; i < 14; i++) {
    const x = rnd() * H, y = rnd() * H, len = 40 + rnd() * 120, w = 6 + rnd() * 14;
    const g = rc.createLinearGradient(x, y, x + len, y);
    g.addColorStop(0, 'rgba(184,184,184,0.4)');
    g.addColorStop(1, 'rgba(184,184,184,0)');
    rc.fillStyle = g;
    rc.fillRect(x, y, len, w);
  }

  const map = new THREE.CanvasTexture(cv);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const ncv = heightToNormal(hcv, 1.6);
  const normalMap = new THREE.CanvasTexture(ncv);
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.anisotropy = 8;
  const roughnessMap = new THREE.CanvasTexture(rcv);
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  const metalnessMap = new THREE.CanvasTexture(mcv);
  metalnessMap.wrapS = metalnessMap.wrapT = THREE.RepeatWrapping;
  return { map, normalMap, roughnessMap, metalnessMap };
}

// 도장별 절차 스킨 보관함 (같은 도장은 텍스처 재생성 없이 공유)
const SKIN_CACHE = new Map();
function getSkinMaps(seed, paint) {
  const key = `${paint}:${seed}`;
  let hit = SKIN_CACHE.get(key);
  if (!hit) {
    hit = makeSkinMaps(seed, paint);
    SKIN_CACHE.set(key, hit);
  }
  return hit;
}

// 노즐 열변색 베어메탈 (청보라와 황동 그리고 건메탈이 겹친 실제 티타늄 느낌)
function makeNozzleMaps() {
  const W = 256, H = 64;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  // 캔버스 위가 노즐 출구 쪽, 아래가 앞쪽 (열에 따라 색이 달라짐)
  const g = c.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0.0, '#191512');
  g.addColorStop(0.18, '#2a2f45');
  g.addColorStop(0.34, '#4a4d8a');
  g.addColorStop(0.48, '#6a4a6e');
  g.addColorStop(0.62, '#7d5a3a');
  g.addColorStop(0.78, '#5d5d60');
  g.addColorStop(1.0, '#3d3a36');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);
  // 페탈별 밝기 차이 (열받은 금속 패널 느낌)
  const rnd = mulberry32(7);
  for (let x = 0; x < W; x += Math.round(W / 15)) {
    c.fillStyle = 'rgba(0,0,0,0.35)';
    c.fillRect(x, 0, 2, H);
    c.fillStyle = `rgba(255,240,220,${0.04 + rnd() * 0.08})`;
    c.fillRect(x + 2, 0, 3, H);
  }
  // 푸른빛과 황동빛 얼룩
  for (let i = 0; i < 90; i++) {
    const y = rnd() * H;
    const warm = y > H * 0.45 && y < H * 0.75;
    c.fillStyle = warm ? `rgba(220,160,90,${0.05 + rnd() * 0.1})` : `rgba(110,130,220,${0.05 + rnd() * 0.1})`;
    c.fillRect(rnd() * W, y, 3 + rnd() * 10, 1 + rnd() * 3);
  }
  // 그을음 얼룩
  for (let i = 0; i < 110; i++) {
    c.fillStyle = `rgba(15,12,10,${0.05 + rnd() * 0.12})`;
    c.fillRect(rnd() * W, rnd() * H, 2 + rnd() * 8, 1 + rnd() * 3);
  }
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// 계기판 MFD 화면 (발광 텍스처)
function makeMfdTexture(seed) {
  const cv = document.createElement('canvas');
  cv.width = 128; cv.height = 128;
  const c = cv.getContext('2d');
  const rnd = mulberry32(seed);
  c.fillStyle = '#06120c';
  c.fillRect(0, 0, 128, 128);
  c.strokeStyle = '#2aff7a';
  c.lineWidth = 2;
  c.strokeRect(4, 4, 120, 120);
  c.strokeStyle = '#1fd465';
  c.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    c.beginPath();
    c.moveTo(10, 20 + i * 16);
    c.lineTo(10 + 30 + rnd() * 80, 20 + i * 16);
    c.stroke();
  }
  c.beginPath();
  c.arc(88, 88, 22, 0, Math.PI * 2);
  c.stroke();
  c.beginPath();
  c.moveTo(88, 88);
  c.lineTo(88 + 14, 88 - 8);
  c.stroke();
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// 계기판 레이더 화면 (부채꼴 소인 + 거리 고리, 가운데 MFD용)
function makeRadarTexture(seed) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const c = cv.getContext('2d');
  const rnd = mulberry32(seed);
  c.fillStyle = '#06120c';
  c.fillRect(0, 0, 128, 128);
  c.strokeStyle = '#2aff7a';
  c.lineWidth = 2;
  c.strokeRect(4, 4, 120, 120);
  // 거리 고리 + 부채꼴 방위선
  c.strokeStyle = '#1fd465';
  c.lineWidth = 1;
  for (const r of [18, 32, 46]) { c.beginPath(); c.arc(64, 110, r, Math.PI * 1.15, Math.PI * 1.85); c.stroke(); }
  for (let i = -2; i <= 2; i++) {
    const a = -Math.PI / 2 + i * 0.28;
    c.beginPath(); c.moveTo(64, 110);
    c.lineTo(64 + Math.cos(a) * 48, 110 + Math.sin(a) * 48); c.stroke();
  }
  // 소인선 + 블립
  c.strokeStyle = '#7dffb0';
  c.beginPath(); c.moveTo(64, 110); c.lineTo(64 + 30, 110 - 34); c.stroke();
  c.fillStyle = '#2aff7a';
  for (let i = 0; i < 5; i++) {
    const a = -Math.PI / 2 + (rnd() - 0.5) * 1.6, r = 12 + rnd() * 32;
    c.fillRect(64 + Math.cos(a) * r - 1, 110 + Math.sin(a) * r - 1, 3, 3);
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// 흡입구 램프면 (위 밝은 회색에서 아래 검정으로 짙어짐)
function makeRampTexture() {
  const W = 64, H = 64;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  const g = c.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0.0, '#8b9094');
  g.addColorStop(0.45, '#4a4e52');
  g.addColorStop(1.0, '#060707');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// 터빈면 (노즐 안쪽 어두운 회전날개 느낌)
function makeTurbineTexture() {
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d');
  c.fillStyle = '#0b0a09';
  c.fillRect(0, 0, S, S);
  c.translate(S / 2, S / 2);
  for (let i = 0; i < 24; i++) {
    c.rotate((Math.PI * 2) / 24);
    const g = c.createLinearGradient(0, 0, 0, S / 2);
    g.addColorStop(0, '#3a3a3c');
    g.addColorStop(1, '#101012');
    c.fillStyle = g;
    c.fillRect(-2, 6, 4, S / 2 - 10);
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function textTexture(lines, w = 256, h = 128, color = '#1d2328', font = 'bold 44px Arial') {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const c = cv.getContext('2d');
  c.clearRect(0, 0, w, h);
  c.fillStyle = color;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  lines.forEach((ln, i) => { c.font = ln.font || font; c.fillText(ln.text, w / 2, (h / (lines.length + 1)) * (i + 1)); });
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// 미군 성조기 + 바 (간략 성조 문양)
function starBarsTexture() {
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 128;
  const c = cv.getContext('2d');
  c.clearRect(0, 0, 256, 128);
  // 좌우 바
  c.fillStyle = '#f2f3f0';
  c.fillRect(8, 44, 76, 40);
  c.fillRect(172, 44, 76, 40);
  c.fillStyle = '#2b3a67';
  c.fillRect(8, 44, 76, 9);
  c.fillRect(8, 75, 76, 9);
  c.fillRect(172, 44, 76, 9);
  c.fillRect(172, 75, 76, 9);
  // 중앙 원 + 별
  c.fillStyle = '#f2f3f0';
  c.beginPath(); c.arc(128, 64, 32, 0, Math.PI * 2); c.fill();
  c.fillStyle = '#2b3a67';
  c.beginPath(); c.arc(128, 64, 29, 0, Math.PI * 2); c.fill();
  c.fillStyle = '#f2f3f0';
  c.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = -Math.PI / 2 + (i * Math.PI * 4) / 5;
    const px = 128 + Math.cos(a) * 22, py = 64 + Math.sin(a) * 22;
    i ? c.lineTo(px, py) : c.moveTo(px, py);
  }
  c.closePath(); c.fill();
  // 빨간 테두리 (저시인성 표시의 붉은 외곽선 느낌)
  c.strokeStyle = '#8a2a22';
  c.lineWidth = 3;
  c.beginPath(); c.arc(128, 64, 31, 0, Math.PI * 2); c.stroke();
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function glowTexture(inner = 'rgba(255,255,255,1)', outer = 'rgba(255,255,255,0)') {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const c = cv.getContext('2d');
  const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, inner); g.addColorStop(0.25, inner.replace(/[\d.]+\)$/, '0.6)')); g.addColorStop(1, outer);
  c.fillStyle = g; c.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(cv);
  // 발광 스프라이트 색 번짐 방지용 색공간 지정
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// 캐노피 유리 공용 생성기, 전송 패스 없이 투명 혼합만 사용해 속도 확보
function makeCanopyGlassMaterial(opacity) {
  // 투명도 낮은 물리 재질로 반사 하이라이트만 살림
  const m = new THREE.MeshPhysicalMaterial({
    color: 0xf4f2ea, roughness: 0.02, metalness: 0.0,
    transparent: true, opacity: opacity,
    clearcoat: 1.0, clearcoatRoughness: 0.03,
    envMapIntensity: 1.4, depthWrite: false, side: THREE.DoubleSide,
  });
  // 가장자리로 갈수록 불투명해지는 프레넬 알파로 유리 두께감 표현
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      '{\n float fresA = mix(0.06, 0.55, pow(clamp(1.0 - abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), 5.0));\n diffuseColor.a = fresA * 0.32;\n}\n#include <opaque_fragment>'
    );
  };
  m.customProgramCacheKey = () => 'canopy-fresnel-v1';
  return m;
}

// ---------------- 형상 생성기 ----------------
/** 초타원 단면 로프트. stations: [x, halfWidth, heightTop, heightBottom, zCenter, exponent] */
function loft(stations, segs = 40, uvScale = 3) {
  const ring = segs + 1, pos = [], uv = [], idx = [];
  for (let i = 0; i < stations.length; i++) {
    const [x, w, ht, hb, zc, n] = stations[i];
    for (let k = 0; k <= segs; k++) {
      const th = (k / segs) * Math.PI * 2, co = Math.cos(th), si = Math.sin(th);
      const y = w * Math.sign(co) * Math.pow(Math.abs(co), 2 / n);
      const z = zc + (si >= 0 ? ht : hb) * Math.sign(si) * Math.pow(Math.abs(si), 2 / n);
      const p = P(x, y, z);
      pos.push(p.x, p.y, p.z);
      uv.push((k / segs) * 2.5, x / uvScale);
    }
  }
  for (let i = 0; i < stations.length - 1; i++) {
    for (let k = 0; k < segs; k++) {
      const a = i * ring + k, b = (i + 1) * ring + k, cc = (i + 1) * ring + k + 1, d = i * ring + k + 1;
      idx.push(a, d, b, b, d, cc);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  ensureAoAttr(g, 1);
  return g;
}

/**
 * 양력면(날개/미익) 생성. rootLE/rootTE/tipLE/tipTE: 공력좌표 [x,y,z], tdir: 두께 방향(공력좌표),
 * thick: [뿌리, 끝] 두께비, 범위 u(시위)∈[u0,u1], v(스팬)∈[v0,v1], origin: 빼줄 기준점(힌지)
 */
function surface(o) {
  const { rootLE, rootTE, tipLE, tipTE, tdir, thick, u0 = 0, u1 = 1, v0 = 0, v1 = 1, nu = 12, nv = 6, origin = null, camber = 0.8 } = o;
  const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  const prof = (u) => 4 * (Math.sqrt(Math.max(u, 0)) - u);   // 최대 1 @ u=0.25
  const pts = (u, v, side) => {
    const le = lerp3(rootLE, tipLE, v), te = lerp3(rootTE, tipTE, v);
    const p = lerp3(le, te, u);
    const chord = Math.hypot(te[0] - le[0], te[1] - le[1], te[2] - le[2]);
    const t = 0.5 * lerp(thick[0], thick[1], v) * chord * prof(u) * (side > 0 ? 1 : camber);
    let x = p[0] + tdir[0] * t * side, y = p[1] + tdir[1] * t * side, z = p[2] + tdir[2] * t * side;
    if (origin) { x -= origin[0]; y -= origin[1]; z -= origin[2]; }
    const q = P(x, y, z);
    return [q.x, q.y, q.z];
  };
  const pos = [], uv = [], idx = [];
  const W = nu + 1;
  for (const side of [1, -1]) {
    const base = pos.length / 3;
    for (let j = 0; j <= nv; j++) {
      const v = lerp(v0, v1, j / nv);
      for (let i = 0; i <= nu; i++) {
        const u = lerp(u0, u1, i / nu);
        const p = pts(u, v, side);
        pos.push(...p);
        uv.push(p[2] / 3, p[0] / 3);
      }
    }
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const a = base + j * W + i, b = base + j * W + i + 1, cc = base + (j + 1) * W + i + 1, d = base + (j + 1) * W + i;
      if (side > 0) idx.push(a, b, d, b, cc, d); else idx.push(a, d, b, b, d, cc);
    }
  }
  // 가장자리 (앞쪽 절단면 u0, 뒤쪽 u1, 뿌리 v0, 끝 v1, UV는 면과 연속되게)
  const edge = (list) => {
    const base = pos.length / 3;
    for (const [u, v] of list) {
      const q1 = pts(u, v, 1), q2 = pts(u, v, -1);
      pos.push(...q1); uv.push(q1[2] / 3, q1[0] / 3);
      pos.push(...q2); uv.push(q2[2] / 3, q2[0] / 3);
    }
    for (let k = 0; k < list.length - 1; k++) { const a = base + k * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  };
  const along = (fixedU, fixedV) => {
    const l = [];
    if (fixedU !== null) for (let j = 0; j <= nv; j++) l.push([fixedU, lerp(v0, v1, j / nv)]);
    else for (let i = 0; i <= nu; i++) l.push([lerp(u0, u1, i / nu), fixedV]);
    return l;
  };
  if (u0 > 0.001) edge(along(u0, null));
  edge(along(null, v0));
  edge(along(null, v1));
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  ensureAoAttr(g, 1);
  return g;
}

/** 표면 위 한 점 (힌지 계산용) */
function surfPoint(o, u, v) {
  const l = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
  return l(l(o.rootLE, o.tipLE, v), l(o.rootTE, o.tipTE, v), u);
}

/** 조종면: 힌지축을 중심으로 회전하는 Object3D 반환. 양의 각 = 뒷전이 아래(+tdir 반대)/우측 */
function controlSurface(spec, u0, v0, v1, mat, flipAxis = false) {
  const h0 = surfPoint(spec, u0, v0), h1 = surfPoint(spec, u0, v1);
  const geo = surface({ ...spec, u0, u1: 1, v0, v1, nu: 6, nv: 4, origin: h0 });
  const mesh = new THREE.Mesh(geo, mat);
  const pivot = new THREE.Object3D();
  pivot.position.copy(P(...h0));
  const axis = P(...h1).sub(P(...h0)).normalize();
  if (flipAxis ? axis.y < 0 : axis.x < 0) axis.negate();
  pivot.userData.axis = axis;
  pivot.add(mesh);
  mesh.castShadow = mesh.receiveShadow = true;
  return pivot;
}

// 미사일 핀 지오메트리 (얇은 사다리꼴 판: x 시위, y 스팬)
function missileFinGeo(span, chordRoot, chordTip, thick) {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(chordRoot, 0);
  shape.lineTo(chordRoot - (chordRoot - chordTip) / 2, span);
  shape.lineTo((chordRoot - chordTip) / 2, span);
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: thick, bevelEnabled: false });
  g.translate(0, 0, -thick / 2);
  return g;
}

// 발사 때마다 새로 만들지 않는 공유 자재 보관함 (지오메트리·기본 재질)
const _missileGeoCache = new Map();
const _sharedMissileGeoSet = new Set();
let _sharedMissileMats = null;
function getSharedMissileMats() {
  if (!_sharedMissileMats) {
    _sharedMissileMats = {
      missile: new THREE.MeshStandardMaterial({ color: 0xdedfdc, roughness: 0.5, metalness: 0.2 }),
      seeker: new THREE.MeshStandardMaterial({ color: 0x223040, roughness: 0.1, metalness: 0.6 }),
      band: new THREE.MeshStandardMaterial({ color: 0x7a4a28, roughness: 0.5 }),
      bandY: new THREE.MeshStandardMaterial({ color: 0xe0b93a, roughness: 0.45, metalness: 0.1 }),
      bandB: new THREE.MeshStandardMaterial({ color: 0x7a4a28, roughness: 0.5, metalness: 0.1 }),
      raceway: new THREE.MeshStandardMaterial({ color: 0xc9cdc9, roughness: 0.55, metalness: 0.25 }),
      stencil: new THREE.MeshStandardMaterial({ color: 0x3a3f42, roughness: 0.6, metalness: 0.1 }),
      glass: new THREE.MeshStandardMaterial({ color: 0x3a2a18, roughness: 0.08, metalness: 0.7 }),
    };
    // 기체 유리(캐노피)와 구분용 표시 (겉모양 묶음에만 씀)
    _sharedMissileMats.glass.userData.seekerGlass = true;
  }
  return _sharedMissileMats;
}
const _bakeE = new THREE.Euler(), _bakeQ = new THREE.Quaternion();
const _bakeP = new THREE.Vector3(), _bakeS = new THREE.Vector3(), _bakeM = new THREE.Matrix4();
// 지오메트리에 오브젝트 변환(위치·회전·크기)을 그대로 구워 넣기
function _bakeGeo(geo, x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  _bakeE.set(rx, ry, rz);
  _bakeQ.setFromEuler(_bakeE);
  _bakeP.set(x, y, z);
  _bakeS.set(sx, sy, sz);
  _bakeM.compose(_bakeP, _bakeQ, _bakeS);
  geo.applyMatrix4(_bakeM);
  return geo;
}

/** 기종별 미사일 외형 (재질별 병합으로 드로우콜 절감, 지오메트리 공유) */
function makeMissileMesh(type, mats) {
  const t = String(type || 'AIM-9');
  const kind = (t === 'R-73') ? 'R73' : (t === 'R-77') ? 'R77'
    : (t === 'AIM-120' || t === 'AIM-120C' || t === 'MRM') ? 'A120' : 'A9X';
  const shared = getSharedMissileMats();
  const M = mats || shared;
  const matBody = (M && M.missile) || shared.missile;
  const matSeeker = (M && M.seeker) || shared.seeker;
  const matBand = (M && M.band) || shared.band;
  const matBandY = (M && M.bandY) || shared.bandY;
  const matBandB = (M && M.bandB) || shared.bandB;
  const matRace = (M && M.raceway) || shared.raceway;
  const matStencil = (M && M.stencil) || shared.stencil;
  const matGlass = (M && M.glass && M.glass.userData.seekerGlass) ? M.glass : shared.glass;
  let cached = _missileGeoCache.get(kind);
  if (!cached) {
    // 재질 슬롯별 지오메트리 모음 (위치·회전 구워 넣고 같은 슬롯끼리 병합)
    const buckets = new Map();
    const put = (slot, geo) => {
      let g2 = geo;
      if (g2.index) { const ni = g2.toNonIndexed(); g2.dispose(); g2 = ni; }
      if (!buckets.has(slot)) buckets.set(slot, []);
      buckets.get(slot).push(g2);
    };
    const HP = Math.PI / 2;
    let L = 3;
    if (kind === 'A120') {
      // 가늘고 긴 탄체, 잘린 삼각 핀 (노랑 탄두띠·갈색 모터띠·배선 덮개·표식)
      L = 3.65;
      const r = 0.089;
      put('body', _bakeGeo(new THREE.CylinderGeometry(r, r, L * 0.86, 16), 0, 0, L * 0.02, HP, 0, 0));
      put('body', _bakeGeo(new THREE.ConeGeometry(r, L * 0.14, 16), 0, 0, -L * 0.5 + L * 0.07, -HP, 0, 0));
      put('seeker', _bakeGeo(new THREE.SphereGeometry(r * 0.35, 8, 6), 0, 0, -L * 0.5, 0, 0, 0, 1, 1, 1.6));
      put('bandY', _bakeGeo(new THREE.CylinderGeometry(r * 1.015, r * 1.015, 0.07, 16), 0, 0, -L * 0.28, HP, 0, 0));
      put('bandB', _bakeGeo(new THREE.CylinderGeometry(r * 1.015, r * 1.015, 0.09, 16), 0, 0, L * 0.22, HP, 0, 0));
      put('seeker', _bakeGeo(new THREE.CylinderGeometry(r * 1.01, r * 1.01, 0.05, 16), 0, 0, L * 0.3, HP, 0, 0));
      put('raceway', _bakeGeo(new THREE.BoxGeometry(0.02, 0.025, L * 0.62), 0, r * 0.98, L * 0.02, 0, 0, 0));
      put('stencil', _bakeGeo(new THREE.BoxGeometry(0.005, 0.05, 0.30), r * 0.99, 0.02, 0.2, 0, 0, 0));
      for (let kIdx = 0; kIdx < 4; kIdx++) {
        const a = (kIdx / 4) * Math.PI * 2;
        const px = Math.cos(a) * r, py = Math.sin(a) * r;
        put('body', _bakeGeo(missileFinGeo(0.14, 0.22, 0.1, 0.008), px, py, -L * 0.28, 0, HP, a - HP));
        put('body', _bakeGeo(missileFinGeo(0.2, 0.3, 0.12, 0.01), px, py, L * 0.38, 0, HP, a - HP));
      }
      put('seeker', _bakeGeo(new THREE.CylinderGeometry(r * 0.8, r * 0.9, 0.12, 16, 1, true), 0, 0, L * 0.5, HP, 0, 0));
    } else if (kind === 'R77') {
      // 굵은 탄체 + 격자 꼬리날개
      L = 3.6;
      const r = 0.1;
      put('body', _bakeGeo(new THREE.CylinderGeometry(r, r, L * 0.84, 16), 0, 0, L * 0.02, HP, 0, 0));
      put('body', _bakeGeo(new THREE.SphereGeometry(r, 16, 12, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0, -L * 0.4, -HP, 0, 0, 1, 1, 1.8));
      put('band', _bakeGeo(new THREE.CylinderGeometry(r * 1.015, r * 1.015, 0.08, 16), 0, 0, -L * 0.2, HP, 0, 0));
      for (let kIdx = 0; kIdx < 4; kIdx++) {
        const a = (kIdx / 4) * Math.PI * 2 + Math.PI / 4;
        put('body', _bakeGeo(missileFinGeo(0.16, 0.2, 0.1, 0.01), Math.cos(a) * r, Math.sin(a) * r, -L * 0.22, 0, HP, a - HP));
      }
      const w = 0.3, h = 0.26, bar = 0.012;
      const bars = [];
      bars.push([h / 2, 0, bar, w]); bars.push([-h / 2, 0, bar, w]);
      bars.push([0, -w / 2, h, bar]); bars.push([0, w / 2, h, bar]);
      for (let i = 1; i < 4; i++) bars.push([-h / 2 + (h * i) / 4, 0, bar * 0.7, w]);
      for (let i = 1; i < 4; i++) bars.push([0, -w / 2 + (w * i) / 4, h, bar * 0.7]);
      for (let kIdx = 0; kIdx < 4; kIdx++) {
        const a = (kIdx / 4) * Math.PI * 2;
        const th = a - HP;
        const gx = Math.cos(a) * (r + h / 2 - 0.02), gy = Math.sin(a) * (r + h / 2 - 0.02), gz = L * 0.36;
        const sn = Math.sin(th), cs = Math.cos(th);
        for (const [by, bz, hgt, wid] of bars) {
          put('body', _bakeGeo(new THREE.BoxGeometry(bar, hgt, wid), gx - by * sn, gy + by * cs, gz + bz, 0, 0, th));
        }
      }
    } else if (kind === 'R73') {
      // 둥근 노즈 + 긴 스트레이크 + 대형 꼬리날개
      L = 2.93;
      const r = 0.085;
      put('body', _bakeGeo(new THREE.CylinderGeometry(r, r * 0.96, L * 0.8, 16), 0, 0, L * 0.04, HP, 0, 0));
      put('seeker', _bakeGeo(new THREE.SphereGeometry(r * 0.96, 16, 12, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0, -L * 0.36, -HP, 0, 0, 1, 1, 2.0));
      put('seeker', _bakeGeo(new THREE.CylinderGeometry(0.006, 0.006, 0.16, 6), 0, 0, -L * 0.5 - 0.07, HP, 0, 0));
      put('band', _bakeGeo(new THREE.CylinderGeometry(r * 1.015, r * 1.015, 0.08, 16), 0, 0, -L * 0.18, HP, 0, 0));
      for (let kIdx = 0; kIdx < 4; kIdx++) {
        const a = (kIdx / 4) * Math.PI * 2;
        const px = Math.cos(a) * r, py = Math.sin(a) * r;
        put('body', _bakeGeo(missileFinGeo(0.1, 0.5, 0.08, 0.008), px, py, -L * 0.18, 0, HP, a - HP));
        put('body', _bakeGeo(missileFinGeo(0.26, 0.34, 0.14, 0.01), px, py, L * 0.34, 0, HP, a - HP));
      }
    } else {
      // 가늘고 짧은 탄체, 소형 카나드 + 롤러론 꼬리날개 (노랑·갈색 띠·배선·롤러론 원반)
      L = 2.87;
      const r = 0.0635;
      put('body', _bakeGeo(new THREE.CylinderGeometry(r, r, L * 0.82, 14), 0, 0, L * 0.03, HP, 0, 0));
      put('glass', _bakeGeo(new THREE.SphereGeometry(r, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0, -L * 0.38, -HP, 0, 0, 1, 1, 1.9));
      put('bandY', _bakeGeo(new THREE.CylinderGeometry(r * 1.02, r * 1.02, 0.05, 14), 0, 0, -L * 0.30, HP, 0, 0));
      put('bandB', _bakeGeo(new THREE.CylinderGeometry(r * 1.02, r * 1.02, 0.07, 14), 0, 0, -L * 0.18, HP, 0, 0));
      put('raceway', _bakeGeo(new THREE.BoxGeometry(0.014, 0.018, L * 0.60), 0, r * 0.98, L * 0.02, 0, 0, 0));
      put('stencil', _bakeGeo(new THREE.BoxGeometry(0.004, 0.035, 0.22), r * 0.99, 0.015, 0.35, 0, 0, 0));
      for (let kIdx = 0; kIdx < 4; kIdx++) {
        const a = (kIdx / 4) * Math.PI * 2 + Math.PI / 4;
        const px = Math.cos(a) * r, py = Math.sin(a) * r;
        put('body', _bakeGeo(missileFinGeo(0.09, 0.14, 0.09, 0.007), px, py, -L * 0.24, 0, HP, a - HP));
        put('body', _bakeGeo(missileFinGeo(0.17, 0.24, 0.12, 0.008), px, py, L * 0.36, 0, HP, a - HP));
        put('seeker', _bakeGeo(new THREE.CylinderGeometry(0.016, 0.016, 0.03, 8), Math.cos(a) * (r + 0.17), Math.sin(a) * (r + 0.17), L * 0.36 + 0.1, 0, 0, a - HP));
        put('seeker', _bakeGeo(new THREE.CylinderGeometry(0.028, 0.028, 0.012, 12), Math.cos(a) * (r + 0.17), Math.sin(a) * (r + 0.17), L * 0.36 + 0.02, HP, 0, 0));
      }
      put('seeker', _bakeGeo(new THREE.CylinderGeometry(r * 0.75, r * 0.9, 0.1, 14, 1, true), 0, 0, L * 0.47, HP, 0, 0));
    }
    const merged = [];
    for (const [slot, geos] of buckets) {
      // mergeGeometries 는 geometries[0].attributes 를 Object.keys 로 읽으므로
      // 빈 배열이나 지오메트리가 아닌 항목이 들어오면 원인 불명 TypeError 가 된다 → 먼저 걸러낸다
      const list = geos.filter((g) => g && g.isBufferGeometry && g.attributes && g.attributes.position);
      const mg = list.length ? mergeGeometries(list, false) : null;
      if (mg) {
        for (const s of list) s.dispose();
        merged.push({ slot, geo: mg });
      } else {
        for (const s of list) merged.push({ slot, geo: s });
      }
    }
    cached = { L, merged };
    _missileGeoCache.set(kind, cached);
    for (const e of merged) _sharedMissileGeoSet.add(e.geo);
  }
  const g = new THREE.Group();
  const slotMat = { body: matBody, seeker: matSeeker, band: matBand, bandY: matBandY, bandB: matBandB, raceway: matRace, stencil: matStencil, glass: matGlass };
  for (const e of cached.merged) {
    const m = new THREE.Mesh(e.geo, slotMat[e.slot] || matBody);
    m.castShadow = true;
    g.add(m);
  }
  g.userData.length = cached.L;
  return g;
}
export { makeMissileMesh, getSharedMissileMats };

// 거리 기반 디테일 조절용 카메라 위치 보관함 (update opts.camPos가 없을 때 사용)
const _lodCam = new THREE.Vector3();
let _lodCamValid = false;
export function setLodCameraPos(v) {
  if (!v || !isFinite(v.x + v.y + v.z)) return;
  _lodCam.set(v.x, v.y, v.z);
  _lodCamValid = true;
}
export function clearLodCameraPos() { _lodCamValid = false; }

// 공유 자재(도장·미사일 보관함)를 건드리지 않고 기체 개별 자재만 정리
export function disposeModel(root) {
  if (!root) return;
  const keepMats = new Set();
  for (const k of Object.keys(PAINT_MATS)) {
    const M = PAINT_MATS[k];
    if (M) for (const m of Object.values(M)) keepMats.add(m);
  }
  if (_sharedMissileMats) for (const m of Object.values(_sharedMissileMats)) keepMats.add(m);
  // 공유 재질이 쓰는 텍스처도 함께 보호 (발광·도장 공용 맵 오파괴 방지)
  const keepTex = new Set();
  for (const m of keepMats) {
    if (!m) continue;
    for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap']) if (m[k]) keepTex.add(m[k]);
  }
  root.traverse(o => {
    if (o.isMesh) {
      const g = o.geometry;
      if (g && !_sharedMissileGeoSet.has(g)) g.dispose();
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of ms) {
        if (!m || keepMats.has(m) || m.userData.keepShared) continue;
        if (m.map && !keepTex.has(m.map)) m.map.dispose?.();
        m.dispose();
      }
    } else if (o.isSprite) {
      const m = o.material;
      if (m && !keepMats.has(m)) {
        if (m.map && !keepTex.has(m.map)) m.map.dispose?.();
        m.dispose();
      }
    }
  });
}

// ---------------- 화염 셰이더 ----------------
function flameMaterial() {
  let abCore = 6, abDiamond = 4, abMid = 1.5, abOuter = 0.4;
  try {
    if (EMISSIVE) {
      if (EMISSIVE.abCore !== undefined) abCore = EMISSIVE.abCore;
      if (EMISSIVE.abDiamond !== undefined) abDiamond = EMISSIVE.abDiamond;
      if (EMISSIVE.abMid !== undefined) abMid = EMISSIVE.abMid;
      if (EMISSIVE.abOuter !== undefined) abOuter = EMISSIVE.abOuter;
    }
  } catch (e) { /* 규격 없을 때는 기본값 유지 */ }
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 0 },
      uSeed: { value: Math.random() * 10 },
      uThrottle: { value: 1 },
      uLen: { value: 5 },
      uAbCore: { value: abCore },
      uAbDiamond: { value: abDiamond },
      uAbMid: { value: abMid },
      uAbOuter: { value: abOuter },
    },
    vertexShader: /* glsl */`
      #include <common>
      #include <logdepthbuf_pars_vertex>
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vLocal;
      void main(){
        vUv = uv;
        vLocal = position;
        vec4 mv = modelViewMatrix * vec4(position,1.0);
        vec3 nn = normalMatrix * normal;
        float nl = length(nn);
        vN = nl > 1e-6 ? nn / nl : vec3(0.0, 0.0, 1.0);
        vec3 vv = -mv.xyz;
        float vl = length(vv);
        vV = vl > 1e-3 ? vv / vl : vec3(0.0, 0.0, 1.0);
        gl_Position = projectionMatrix * mv;
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <logdepthbuf_pars_fragment>
      uniform float uTime; uniform float uIntensity; uniform float uSeed; uniform float uThrottle; uniform float uLen;
      uniform float uAbCore; uniform float uAbDiamond; uniform float uAbMid; uniform float uAbOuter;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV; varying vec3 vLocal;
      void main(){
        #include <logdepthbuf_fragment>
        float ax = vLocal.z * uLen;
        float axN = clamp(ax / max(uLen, 0.001), 0.0, 1.0);
        vec3 sN = length(vN) > 1e-6 ? normalize(vN) : vec3(0.0, 0.0, 1.0);
        vec3 sV = length(vV) > 1e-6 ? normalize(vV) : vec3(0.0, 0.0, 1.0);
        float facing = clamp(abs(dot(sN, sV)), 0.0, 1.0);
        float thick = clamp(2.0 * (0.46 - 0.36 * axN) * (0.25 + 0.75 * facing), 0.0, 1.2);
        float edge = smoothstep(0.0, 0.55, facing);
        edge = clamp(edge, 0.0, 1.0);
        vec3 rayO = vec3(0.0, 0.0, ax);
        vec3 rayD = vec3(0.0, 0.0, 1.0);
        vec3 vd = sV;
        float vdl = length(vd);
        vec3 vdir = vdl > 1e-6 ? vd / vdl : vec3(0.0, 0.0, 1.0);
        float accCore = 0.0; float accDia = 0.0; float accMid = 0.0;
        for (int i = 0; i < 7; i++) {
          float fi = float(i);
          float t = (fi - 3.0) * 0.09 * thick;
          float sx = ax + vdir.z * t * 2.0;
          float sxc = clamp(sx, 0.0, 32.0);
          float decay = exp(-sxc / 2.5);
          float coreE = exp(-sxc / 0.9) * uAbCore;
          float dia = 0.0;
          for (int k = 0; k < 5; k++) {
            float fk = float(k);
            float cx = 0.6 + fk * 1.0;
            float dd = (sxc - cx) / 0.28;
            dia = dia + exp(-dd * dd) * exp(-cx / 2.5);
          }
          dia = dia * uAbDiamond;
          float midE = decay * uAbMid;
          accCore = accCore + coreE / 7.0;
          accDia = accDia + dia / 7.0;
          accMid = accMid + midE / 7.0;
        }
        float flick = 0.9 + 0.10 * sin(uTime * 47.0 + uSeed + ax * 2.2) * sin(uTime * 29.0 + uSeed * 1.7);
        flick = clamp(flick, 0.75, 1.15);
        vec3 cCore = vec3(0.85, 0.93, 1.0);
        vec3 cShock = vec3(1.0, 0.96, 0.82);
        vec3 cMid = vec3(1.0, 0.55, 0.18);
        vec3 cOuter = vec3(0.85, 0.30, 0.08);
        vec3 col = cOuter * (accMid * 0.35 + uAbOuter * 0.25);
        col = col + cMid * accMid * 0.45 * flick;
        col = col + cShock * accDia * 0.5 * flick;
        col = col + cCore * accCore * 0.55;
        float alpha = clamp((accCore * 0.30 + accDia * 0.35 + accMid * 0.30) * thick * edge * clamp(uIntensity, 0.0, 2.0) * flick, 0.0, 1.0);
        alpha = alpha * (1.0 - smoothstep(0.75, 1.0, axN));
        alpha = clamp(alpha, 0.0, 1.0);
        gl_FragColor = vec4(min(col, vec3(6.0)), clamp(alpha, 0.0, 1.0));
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.FrontSide,
  });
}

// ---------------- F-15 모델 ----------------
// ---------------- GLB(F-15C v2) 경로: 노드 이름 매핑표 (v2 쪽 이름이 바뀌면 여기만 고친다) ----------------
const NODE = {
  stabR: 'stab_R', stabL: 'stab_L',
  ailR: 'ail_R', ailL: 'ail_L',
  flapR: 'flap_R', flapL: 'flap_L',
  rudR: 'rud_R', rudL: 'rud_L',
  speedbrake: 'speedbrake',
  gearN: 'gear_N', gearL: 'gear_L', gearR: 'gear_R',
  nozzleL: 'nozzle_L', nozzleR: 'nozzle_R',
  canopy: 'canopy', cockpit: 'cockpit',
  wingL: 'wing_L', wingR: 'wing_R',
  finL: 'fin_L', finR: 'fin_R',
  fuselage: 'fuselage', pylonL: 'pylon_L', pylonR: 'pylon_R',
  intakeL: 'intake_L', intakeR: 'intake_R',
  navLightL: 'navlight_L', navLightR: 'navlight_R', navLightT: 'navlight_T',
};
// GLB 재질 이름 → 역할 (v2 에는 skin_dark 가 없고 dark 로 되어 있음)
const MAT_ROLE = {
  skin: 'skin', skin_dark: 'dark', dark: 'dark',
  glass: 'glass', cockpit: 'cockpit', gear: 'gear', tire: 'tire',
  metal_nozzle: 'nozzle', metal: 'nozzle',
};

// 오브젝트 공간 도장 + 해석적 패널 라인 + 정점 차폐 공용부
// 반복 타일 대신 기체 좌표 기준으로 위장을 계산해 가까이서도 깨지지 않게 함
function ensureAoAttr(geo, fill) {
  if (!geo || !geo.attributes || !geo.attributes.position) return null;
  const n = geo.attributes.position.count;
  if (geo.attributes.ao && geo.attributes.ao.count === n) return geo.attributes.ao;
  const arr = new Float32Array(n);
  const v = (fill === undefined) ? 1 : fill;
  for (let i = 0; i < n; i++) arr[i] = v;
  geo.setAttribute('ao', new THREE.BufferAttribute(arr, 1));
  return geo.attributes.ao;
}
// 마스터 글브 지오메트리에 1회 정점 차폐 굽기 (접합부·틈·골짜기·파일런 아래를 어둡게)
function bakeVertexAoForScene(scene) {
  const boxes = [];
  try {
    for (const nm of ['intake_L', 'intake_R', 'pylon_L', 'pylon_R', 'fuselage']) {
      const o = scene.getObjectByName(nm);
      if (!o) continue;
      o.updateWorldMatrix(true, false);
      boxes.push({ name: nm, box: new THREE.Box3().setFromObject(o) });
    }
  } catch (e) { /* 박스 수집 실패는 해석식으로만 진행 */ }
  const wp = new THREE.Vector3();
  const wn = new THREE.Vector3();
  const nm2 = new THREE.Matrix3();
  scene.updateMatrixWorld(true);
  scene.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
    const g = o.geometry;
    const n = g.attributes.position.count;
    const arr = new Float32Array(n);
    o.updateWorldMatrix(true, false);
    nm2.getNormalMatrix(o.matrixWorld);
    const hasN = !!g.attributes.normal;
    for (let i = 0; i < n; i++) {
      wp.fromBufferAttribute(g.attributes.position, i).applyMatrix4(o.matrixWorld);
      if (hasN) { wn.fromBufferAttribute(g.attributes.normal, i).applyMatrix3(nm2); }
      else { wn.set(0, 1, 0); }
      const nl = wn.length();
      if (nl > 1e-6) wn.divideScalar(nl); else wn.set(0, 1, 0);
      let ao = 1;
      const ax = Math.abs(wp.x);
      // 동체 중심 골짜기는 살짝 어둡게
      ao -= 0.12 * Math.max(0, 1 - Math.abs(wp.y + 0.2) / 1.2) * Math.max(0, 1 - ax / 1.4);
      // 주날개와 동체가 만나는 뿌리 줄은 더 어둡게
      if (ax > 0.9 && ax < 2.6 && Math.abs(wp.y) < 0.7 && wp.z > -3 && wp.z < 3) ao -= 0.28;
      // 엔진 사이 골짜기는 깊게
      if (ax < 0.8 && wp.z > 4 && wp.z < 9) ao -= 0.22;
      // 박스 근처 틈새 차폐 (흡입구 틈·파일런 아래)
      for (const b of boxes) {
        const c = b.box.getCenter(new THREE.Vector3());
        const dx = Math.abs(wp.x - c.x), dy = wp.y - c.y, dz = Math.abs(wp.z - c.z);
        const nearX = Math.max(0, 1 - dx / 1.2), nearZ = Math.max(0, 1 - dz / 1.6);
        if (b.name.indexOf('pylon') >= 0 && dy < 0 && dy > -0.9) ao -= 0.30 * nearX * nearZ;
        if (b.name.indexOf('intake') >= 0 && dx < 0.9 && Math.abs(dy) < 0.9 && Math.abs(dz) < 1.4) ao -= 0.22;
      }
      // 아래를 보는 면과 안쪽으로 말린 면은 공간 차폐로 어둡게
      const downFace = 1 - (wn.y * 0.5 + 0.5);
      ao -= 0.18 * downFace * Math.max(0, 1 - ax / 4);
      // 위쪽 수평면은 하늘이 열어주므로 밝게 유지
      ao += 0.06 * (wn.y * 0.5 + 0.5);
      if (ao < 0.32) ao = 0.32;
      if (ao > 1) ao = 1;
      arr[i] = ao;
    }
    g.setAttribute('ao', new THREE.BufferAttribute(arr, 1));
  });
}
// 오브젝트 공간 위장 + 패널 홈 + 풍화 셰이더 걸기
function attachObjSpacePaint(mat, opts) {
  const paint = (opts && opts.paint) || 'usaf';
  const role = (opts && opts.role) || 'skin';
  const aggr = paint === 'aggressor';
  const lightCol = aggr ? new THREE.Color(0xb3a284) : new THREE.Color(0x8892a0);
  const darkCol = aggr ? new THREE.Color(0x6f7a5e) : new THREE.Color(0x4d565f);
  if (mat && mat.color) mat.color.setRGB(1, 1, 1);
  const prevHook = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader) => {
    if (prevHook) prevHook(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float ao;\nvarying vec3 vObjPos;\nvarying vec3 vObjN;\nvarying float vAo;\nvarying vec3 vViewGroove;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObjPos = position;\nvObjN = normal;\nvAo = ao;\nvViewGroove = normalize(normalMatrix * normal);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', [
        '#include <common>',
        'varying vec3 vObjPos;',
        'varying vec3 vObjN;',
        'varying float vAo;',
        'varying vec3 vViewGroove;',
        'uniform float uAggr;',
        'float paintHash(vec3 p) { vec3 q = fract(p * 0.3183099 + vec3(0.11, 0.17, 0.13)); q = q + dot(q, q.yzx + 19.19); float h = (q.x + q.y) * q.z; float f = fract(h * h); return clamp(f, 0.0, 1.0); }',
        'float paintNoise(vec3 p) { vec3 ip = floor(p); vec3 fp = fract(p); vec3 u = fp * fp * (3.0 - 2.0 * fp); float res = 0.0; res = mix(res, 1.0, 0.0); float n000 = paintHash(ip); float n100 = paintHash(ip + vec3(1.0, 0.0, 0.0)); float n010 = paintHash(ip + vec3(0.0, 1.0, 0.0)); float n110 = paintHash(ip + vec3(1.0, 1.0, 0.0)); float n001 = paintHash(ip + vec3(0.0, 0.0, 1.0)); float n101 = paintHash(ip + vec3(1.0, 0.0, 1.0)); float n011 = paintHash(ip + vec3(0.0, 1.0, 1.0)); float n111 = paintHash(ip + vec3(1.0, 1.0, 1.0)); vec3 w = clamp(u, vec3(0.0), vec3(1.0)); float x1 = mix(mix(n000, n100, w.x), mix(n010, n110, w.x), w.y); float x2 = mix(mix(n001, n101, w.x), mix(n011, n111, w.x), w.y); return clamp(mix(x1, x2, w.z), 0.0, 1.0); }',
        'float paintFbm(vec3 p) { float a = 0.5; float s = 0.0; vec3 q = p; for (int i = 0; i < 3; i++) { s = s + a * paintNoise(q); q = q * 2.13 + vec3(1.7, 9.2, 4.1); a = a * 0.5; } return clamp(s, 0.0, 1.0); }',
        'float panelRect(vec2 p, vec2 b) { vec2 d = abs(p) - b; vec2 q = max(d, vec2(0.0)); float outside = length(q); float inside = min(max(d.x, d.y), 0.0); return clamp(outside + inside, -1.0, 1.0); }',
      ].join('\n'))
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        '{',
        '  vec3 lc = vec3(' + lightCol.r.toFixed(3) + ', ' + lightCol.g.toFixed(3) + ', ' + lightCol.b.toFixed(3) + ');',
        '  vec3 dc = vec3(' + darkCol.r.toFixed(3) + ', ' + darkCol.g.toFixed(3) + ', ' + darkCol.b.toFixed(3) + ');',
        '  float planeN = paintFbm(vec3(vObjPos.x * 0.55, vObjPos.y * 0.35, vObjPos.z * 0.55));',
        '  float planeN2 = paintFbm(vec3(vObjPos.x * 1.4 + 7.3, vObjPos.y * 1.1, vObjPos.z * 1.4));',
        '  float blotchN = planeN * 0.72 + planeN2 * 0.28;',
        '  float feather = 0.055;',
        '  float blotch = smoothstep(0.46 - feather, 0.46 + feather, blotchN);',
        '  vec3 baseCol = mix(lc, dc, blotch);',
        '  float fp = abs(fwidth(vObjPos.x)) + abs(fwidth(vObjPos.y)) + abs(fwidth(vObjPos.z));',
        '  fp = clamp(fp, 0.0006, 0.05);',
        '  float repZ = abs(fract(vObjPos.z / 1.25 + 0.5) - 0.5) * 1.25;',
        '  float repX = abs(fract(vObjPos.x / 0.9 + 0.5) - 0.5) * 0.9;',
        '  float repY = abs(fract(vObjPos.y / 0.9 + 0.5) - 0.5) * 0.9;',
        '  float dPanel = min(repZ, min(repX * 0.7 + 0.12, repY * 0.7 + 0.18));',
        '  float dAcc1 = panelRect(vec2(vObjPos.x - 0.4, vObjPos.z - 1.2), vec2(0.30, 0.22));',
        '  float dAcc2 = panelRect(vec2(vObjPos.x + 0.9, vObjPos.z + 2.6), vec2(0.24, 0.18));',
        '  dPanel = min(dPanel, min(abs(dAcc1), abs(dAcc2)));',
        '  float pw = max(0.002, 0.7 * fp);',
        '  float footFade = 1.0 - smoothstep(0.012, 0.045, fp);',
        '  footFade = clamp(footFade, 0.25, 1.0);',
        '  float lineM = (1.0 - smoothstep(pw * 0.5, pw * 0.5 + fp, dPanel)) * footFade;',
        '  lineM = clamp(lineM, 0.0, 1.0);',
        '  baseCol = baseCol * (1.0 - 0.14 * lineM);',
        '  float riv = 0.0;',
        '  if (fp < 0.003) {',
        '    vec2 rp = vec2(vObjPos.x / 0.025, vObjPos.z / 0.025);',
        '    vec2 rf = abs(fract(rp + 0.5) - 0.5);',
        '    float rd = min(rf.x, rf.y) * 0.025;',
        '    float dot2 = 1.0 - smoothstep(0.0012, 0.0012 + fp * 0.7, rd);',
        '    riv = clamp(dot2, 0.0, 1.0) * lineM * (1.0 - smoothstep(0.0015, 0.003, fp));',
        '    baseCol = baseCol * (1.0 - 0.10 * riv);',
        '  }',
        '  float streak = paintFbm(vec3(vObjPos.x * 3.2, vObjPos.y * 2.4, vObjPos.z * 0.45));',
        '  float flowM = clamp(streak, 0.0, 1.0) * 0.10;',
        '  baseCol = baseCol * (1.0 - flowM);',
        '  float tailM = smoothstep(4.5, 9.0, vObjPos.z);',
        '  baseCol = baseCol * (1.0 - 0.16 * clamp(tailM, 0.0, 1.0));',
        '  float walkM = (1.0 - smoothstep(0.25, 0.55, abs(abs(vObjPos.x) - 1.55))) * (1.0 - smoothstep(0.4, 0.9, abs(vObjPos.y - 0.55))) * (1.0 - smoothstep(1.6, 2.8, abs(vObjPos.z + 0.4)));',
        '  walkM = clamp(walkM, 0.0, 1.0);',
        '  float scuff = paintNoise(vObjPos * 14.0);',
        '  baseCol = baseCol * (1.0 - 0.08 * walkM * clamp(scuff, 0.0, 1.0));',
        '  vec3 on2 = vObjN;',
        '  float ol = length(on2);',
        '  vec3 okn = ol > 1e-6 ? on2 / ol : vec3(0.0, 1.0, 0.0);',
        '  float noseM = clamp(-okn.z, 0.0, 1.0) * (1.0 - smoothstep(0.2, 0.6, abs(okn.y)));',
        '  baseCol = mix(baseCol, vec3(0.62, 0.63, 0.64), clamp(noseM * 0.22, 0.0, 1.0));',
        '  diffuseColor.rgb = baseCol;',
        '  diffuseColor.a = diffuseColor.a;',
        '}',
      ].join('\n'))
      .replace('#include <roughnessmap_fragment>', [
        '#include <roughnessmap_fragment>',
        '{',
        '  float fp2 = abs(fwidth(vObjPos.x)) + abs(fwidth(vObjPos.y)) + abs(fwidth(vObjPos.z));',
        '  fp2 = clamp(fp2, 0.0006, 0.05);',
        '  float repZ2 = abs(fract(vObjPos.z / 1.25 + 0.5) - 0.5) * 1.25;',
        '  float pw2 = max(0.002, 0.7 * fp2);',
        '  float line2 = 1.0 - smoothstep(pw2 * 0.5, pw2 * 0.5 + fp2, repZ2);',
        '  roughnessFactor = clamp(roughnessFactor + 0.10 * clamp(line2, 0.0, 1.0), 0.05, 1.0);',
        '}',
      ].join('\n'))
      .replace('#include <normal_fragment_maps>', [
        '#include <normal_fragment_maps>',
        '{',
        '  float fp3 = abs(fwidth(vObjPos.x)) + abs(fwidth(vObjPos.y)) + abs(fwidth(vObjPos.z));',
        '  fp3 = clamp(fp3, 0.0006, 0.05);',
        '  float repZ3 = abs(fract(vObjPos.z / 1.25 + 0.5) - 0.5) * 1.25;',
        '  float pw3 = max(0.002, 0.7 * fp3);',
        '  float line3 = 1.0 - smoothstep(pw3 * 0.5, pw3 * 0.5 + fp3, repZ3);',
        '  line3 = clamp(line3, 0.0, 1.0);',
        '  vec3 gN = vObjN;',
        '  float gl = length(gN);',
        '  vec3 gn = gl > 1e-6 ? gN / gl : vec3(0.0, 1.0, 0.0);',
        '  // normalize(normalMatrix * gn) 상당: 정점에서 normalMatrix 변환한 vViewGroove 사용',
        '  vec3 grooveV = length(vViewGroove) > 1e-6 ? normalize(vViewGroove) : gn;',
        '  normal = normalize(normal - grooveV * line3 * 0.35);',
        '}',
      ].join('\n'))
      .replace('#include <lights_fragment_end>', [
        '#include <lights_fragment_end>',
        '{',
        '  float aoF = clamp(vAo, 0.0, 1.0);',
        '  reflectedLight.indirectDiffuse = reflectedLight.indirectDiffuse * (0.35 + 0.65 * aoF);',
        '  reflectedLight.indirectSpecular = reflectedLight.indirectSpecular * (0.35 + 0.65 * aoF);',
        '  reflectedLight.directDiffuse = reflectedLight.directDiffuse * (0.85 + 0.15 * aoF);',
        '}',
      ].join('\n'));
  };
  mat.customProgramCacheKey = () => 'objpaint-' + paint + '-' + role;
  try {
    const regFn = registerEnvMaterial;
    if (typeof regFn === 'function') regFn(mat, 1.0);
  } catch (e) { /* 환경 등록 실패는 무시 */ }
}
const PAINT_MATS = {};
function getPaintMats(paint) {
  if (PAINT_MATS[paint]) return PAINT_MATS[paint];
  const skin = getSkinMaps(paint === 'aggressor' ? 21 : 5, paint);
  const M = {
    // 닫힌 외피는 앞면만 그려 채우기 비용 절감 (유리·노즐 안쪽은 양면 유지)
    skin: new THREE.MeshPhysicalMaterial({ color: 0xffffff, map: skin.map, normalMap: skin.normalMap, normalScale: new THREE.Vector2(0.35, 0.35), roughnessMap: skin.roughnessMap, metalnessMap: skin.metalnessMap, roughness: 1.0, metalness: 1.0, clearcoat: 0.15, clearcoatRoughness: 0.5, envMapIntensity: 0.9, side: THREE.FrontSide }),
    dark: new THREE.MeshStandardMaterial({ color: 0x3a4046, roughness: 0.62, metalness: 0.25, normalMap: skin.normalMap, normalScale: new THREE.Vector2(0.3, 0.3), side: THREE.FrontSide }),
    glass: makeCanopyGlassMaterial(0.08),
    glassHud: new THREE.MeshStandardMaterial({ color: 0x3a5a44, roughness: 0.12, metalness: 0.0, transparent: true, opacity: 0.28, emissive: 0x9fd8b0, emissiveIntensity: 0.10, envMapIntensity: 0.8, side: THREE.DoubleSide, depthWrite: false }),
    cockpit: new THREE.MeshStandardMaterial({ color: 0x16191e, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.25 }),
    gear: new THREE.MeshStandardMaterial({ color: 0xd9dbd8, roughness: 0.45, metalness: 0.5 }),
    tire: new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.95 }),
    nozzle: new THREE.MeshStandardMaterial({ map: makeNozzleMaps(), color: 0xb8b0a6, roughness: 0.3, metalness: 0.85, envMapIntensity: 1.1, side: THREE.DoubleSide }),
    nozzleIn: new THREE.MeshStandardMaterial({ color: 0x201c19, roughness: 0.42, metalness: 0.85, envMapIntensity: 0.7, side: THREE.DoubleSide }),
  };
  try {
    attachObjSpacePaint(M.skin, { paint, role: 'skin' });
    attachObjSpacePaint(M.dark, { paint, role: 'dark' });
  } catch (e) { /* 도장 걸기 실패는 기본 색으로 표시 */ }
  try {
    const regFn2 = registerEnvMaterial;
    if (typeof regFn2 === 'function') { regFn2(M.skin, 1.0); regFn2(M.dark, 1.0); regFn2(M.glass, 1.2); regFn2(M.nozzle, 1.0); regFn2(M.cockpit, 0.25); }
  } catch (e) { /* 환경 등록 실패는 무시 */ }
  try {
    const mfdI = (EMISSIVE && EMISSIVE.mfd !== undefined) ? EMISSIVE.mfd : 0.10;
    if (M.glassHud && M.glassHud.emissiveIntensity !== undefined) M.glassHud.emissiveIntensity = mfdI;
  } catch (e) { /* 발광 규격 맞춤 실패는 무시 */ }
  PAINT_MATS[paint] = M;
  return M;
}

let F15_CACHE = null, F15_FAILED = false;
// 지엘비 부착물 좌표 교정
// v2 원본의 navlight_L / navlight_R / navlight_T 세 노드는 축이 뒤바뀐 채 내보내져
// (-4.45, 0.34, +-6.5), (-9.52, 0.02, 0) 이라는 공중에 떠 있다.
// 날개끝과 꼬리 좌표를 지오메트리 정점에서 다시 구해 노드를 제자리로 옮긴다.
function fixStrayNodes(scene) {
  try {
    const vertsOf = (obj) => {
      const out = [];
      const v = new THREE.Vector3();
      obj.updateWorldMatrix(true, false);
      obj.traverse(m => {
        if (!m.isMesh || !m.geometry || !m.geometry.attributes || !m.geometry.attributes.position) return;
        const p = m.geometry.attributes.position;
        for (let i = 0; i < p.count; i++) out.push(v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld).clone());
      });
      return out;
    };
    const band = (vs, key, target, tol) => {
      const pick = vs.filter(v => Math.abs(v[key] - target) < tol);
      const src = pick.length ? pick : vs;
      let sx = 0, sy = 0, sz = 0;
      for (const v of src) { sx += v.x; sy += v.y; sz += v.z; }
      const n = src.length || 1;
      return { x: sx / n, y: sy / n, z: sz / n };
    };
    const sides = [[NODE.wingL, NODE.navLightL, -1], [NODE.wingR, NODE.navLightR, 1]];
    for (const [wingName, lightName, sgn] of sides) {
      const wing = scene.getObjectByName(wingName);
      const light = scene.getObjectByName(lightName);
      if (!wing || !light) continue;
      const vs = vertsOf(wing);
      if (!vs.length) continue;
      let maxAbs = 0;
      for (const v of vs) maxAbs = Math.max(maxAbs, Math.abs(v.x));
      const c = band(vs, 'x', sgn * maxAbs, 0.02);
      light.position.set(sgn * (maxAbs + 0.02), c.y, c.z);
    }
    const fuse = scene.getObjectByName(NODE.fuselage);
    const tailLight = scene.getObjectByName(NODE.navLightT);
    if (fuse && tailLight) {
      const vs = vertsOf(fuse);
      if (vs.length) {
        let maxZ = -1e9;
        for (const v of vs) maxZ = Math.max(maxZ, v.z);
        const c = band(vs, 'z', maxZ, 0.05);
        tailLight.position.set(c.x, c.y, maxZ + 0.02);
      }
    }
  } catch (e) { console.warn('[기체] 지엘비 부착물 교정 실패:', e && e.message ? e.message : e); }
}

export async function preloadF15() {
  if (F15_CACHE || F15_FAILED) return F15_CACHE;
  try {
    const gltf = await new GLTFLoader().loadAsync('src/models/f15c_v2.glb');
    const scene = gltf.scene;
    scene.updateMatrixWorld(true);
    fixStrayNodes(scene);
    scene.updateMatrixWorld(true);
    try { bakeVertexAoForScene(scene); } catch (e) { /* 차폐 굽기 실패는 밝음 1로 둠 */ }
    scene.traverse((o) => { if (o.isMesh && o.geometry) ensureAoAttr(o.geometry, 1); });
    F15_CACHE = { scene, hard: computeHardpoints(scene) };
  } catch (e) {
    F15_FAILED = true;
    console.warn('[기체] f15c_v2.glb 로드 실패, 절차적 모델로 대체:', e && e.message ? e.message : e);
  }
  return F15_CACHE;
}

// 하드포인트: GLB 지오메트리에서 직접 계산 (v2 가 바뀌어도 따라감)
function meshWorldBox(obj) {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  obj.updateWorldMatrix(true, false);
  obj.traverse(o => {
    if (!o.isMesh || !o.geometry) return;
    const p = o.geometry.attributes.position;
    if (!p) return;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(o.matrixWorld);
      box.expandByPoint(v);
    }
  });
  return box;
}
function computeHardpoints(scene) {
  const H = {
    navL: new THREE.Vector3(-6.55, -0.4, 2.6), navR: new THREE.Vector3(6.55, -0.4, 2.6),
    tail: new THREE.Vector3(0, 0.1, 8.7),
    exitL: new THREE.Vector3(-0.7, -0.03, 9.4), exitR: new THREE.Vector3(0.7, -0.03, 9.4),
    pylonL: new THREE.Vector3(-3.8, -0.4, 0.7), pylonR: new THREE.Vector3(3.8, -0.4, 0.7),
    beaconTop: new THREE.Vector3(0, 1.0, -1.5), beaconBelly: new THREE.Vector3(0, -1.0, 0.5),
  };
  try {
    const tip = (name, sgn) => {
      const o = scene.getObjectByName(name);
      if (!o) return null;
      let best = null;
      const v = new THREE.Vector3();
      o.updateWorldMatrix(true, false);
      o.traverse(m => {
        if (!m.isMesh || !m.geometry || !m.geometry.attributes.position) return;
        const p = m.geometry.attributes.position;
        for (let i = 0; i < p.count; i++) {
          v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld);
          if (!best || Math.abs(v.x) * sgn > Math.abs(best.x) * sgn) best = v.clone();
        }
      });
      return best;
    };
    const wl = tip(NODE.wingL, -1), wr = tip(NODE.wingR, 1);
    if (wl) H.navL.copy(wl).add(new THREE.Vector3(-0.05, 0, 0));
    if (wr) H.navR.copy(wr).add(new THREE.Vector3(0.05, 0, 0));
    const f = scene.getObjectByName(NODE.fuselage);
    if (f) {
      const b = meshWorldBox(f);
      H.tail.set(0, b.max.y - 0.25, b.max.z - 0.05);
      H.beaconTop.set(0, b.max.y + 0.02, -1.0);
      H.beaconBelly.set(0, b.min.y - 0.02, 0.5);
    }
    for (const [key, node] of [['exitL', NODE.nozzleL], ['exitR', NODE.nozzleR]]) {
      const o = scene.getObjectByName(node);
      if (o) { const b = meshWorldBox(o); const c = b.getCenter(new THREE.Vector3()); H[key].set(c.x, c.y, b.max.z + 0.05); }
    }
    for (const [key, node] of [['pylonL', NODE.pylonL], ['pylonR', NODE.pylonR]]) {
      const o = scene.getObjectByName(node);
      if (o) H[key].copy(meshWorldBox(o).getCenter(new THREE.Vector3()));
    }
    // 항법등 노드가 있으면 그 월드 위치를 씀 (없으면 위 지오메트리 계산값 유지)
    for (const [key, node] of [['navL', NODE.navLightL], ['navR', NODE.navLightR], ['tail', NODE.navLightT]]) {
      try {
        const o = scene.getObjectByName(node);
        if (o) H[key].copy(meshWorldBox(o).getCenter(new THREE.Vector3()));
      } catch (e) { /* 해당 노드 없음: 계산값 유지 */ }
    }
    // 좌우 바뀐 도장 방지: 빨강(좌)은 음의 끝, 초록(우)은 양의 끝
    if (H.navL.x > H.navR.x) {
      const tmp = H.navL.clone();
      H.navL.copy(H.navR);
      H.navR.copy(tmp);
    }
    // 노드가 동체 안쪽에 박혀 있으면 날개끝 바깥으로 밀어 형상 끝에 맞춤
    if (wl) {
      H.navL.x = Math.min(H.navL.x, wl.x - 0.02);
      if (!scene.getObjectByName(NODE.navLightL)) H.navL.copy(wl).add(new THREE.Vector3(-0.05, 0, 0));
    }
    if (wr) {
      H.navR.x = Math.max(H.navR.x, wr.x + 0.02);
      if (!scene.getObjectByName(NODE.navLightR)) H.navR.copy(wr).add(new THREE.Vector3(0.05, 0, 0));
    }
    // 꼬리 흰색등이 동체 끝에서 벗어나면 끝단으로 되돌림
    try {
      const fz = scene.getObjectByName(NODE.fuselage) ? meshWorldBox(scene.getObjectByName(NODE.fuselage)).max.z : null;
      if (fz !== null && Math.abs(H.tail.z - (fz - 0.05)) > 1.0) H.tail.set(0, H.tail.y, fz - 0.05);
    } catch (e) { /* 끝단 되돌리기 실패는 무시 */ }
  } catch (e) { console.warn('[기체] 하드포인트 계산 실패, 기본값 사용:', e && e.message ? e.message : e); }
  return H;
}

// 실시간 조종석 공용 빌더. 절차 경로와 지엘비 경로가 함께 쓴다.
// group: 조종석 묶음, C: 공력좌표 변환, E: 조종사 눈 위치(C 좌표계), face: 계기판 앞면 기울임 묶음
// 배치 원칙: 모든 소품을 눈 기준 오프셋(전방 f, 우측 r, 위 u)으로 잡아 두 경로의 시야를 같게 유지한다.
function buildLiveCockpit(group, C, E, face, hood) {
  const MS2KT = 1.943844;
  const M2FT = 3.28084;
  const R2D = 57.29577951308232;
  const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
  const wrapPi = (a) => { let v = a; while (v > Math.PI) v -= Math.PI * 2; while (v < -Math.PI) v += Math.PI * 2; return v; };
  const EX = (E && isFinite(E.x) && isFinite(E.z)) ? E : { x: 5.07, y: 0, z: 1.00 };
  const at = (f, r, u) => C(EX.x + f, EX.y + r, EX.z + u);
  const host = group;
  // 판면(기울인 면)에 붙는 소품은 face 안에, 나머지는 group 에 직접 넣는다
  const addTo = (parent, geo, mat, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); parent.add(m); return m; };
  const fPut = (geo, mat, x, y, z) => { const m = addTo(face || group, geo, mat, x, y, z); m.castShadow = m.receiveShadow = true; return m; };
  const gPut = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.castShadow = false; m.receiveShadow = false; group.add(m); return m; };
  const bezelMat = new THREE.MeshStandardMaterial({ color: 0x252a30, roughness: 0.38, metalness: 0.72, envMapIntensity: 0.55 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x121519, roughness: 0.93, metalness: 0.04, envMapIntensity: 0.20 });
  const keyMat = new THREE.MeshStandardMaterial({ color: 0x14181c, roughness: 0.62, metalness: 0.20, emissive: 0x1f6a3a, emissiveIntensity: 0.22, envMapIntensity: 0.30 });
  try { registerEnvMaterial(bezelMat, 0.55); registerEnvMaterial(darkMat, 0.20); registerEnvMaterial(keyMat, 0.30); } catch (e) { /* 환경 등록 실패 무시 */ }
  // 512 정방형 화면 세 면. 무조명 기본 재질이라 난반사 없이 표시만 또렷하게 보인다
  const mkCanvas = (s) => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const ctx = cv.getContext('2d');
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    return { cv, ctx, tex };
  };
  const S = 512;
  const vsd = mkCanvas(S);
  const hsi = mkCanvas(S);
  const tews = mkCanvas(S);
  const scrGeo = new THREE.PlaneGeometry(0.118, 0.118);
  const vsdMat = new THREE.MeshBasicMaterial({ map: vsd.tex, toneMapped: false });
  const hsiMat = new THREE.MeshBasicMaterial({ map: hsi.tex, toneMapped: false });
  const tewsMat = new THREE.MeshBasicMaterial({ map: tews.tex, toneMapped: false });
  const MFD_X = [-0.165, 0, 0.165];
  const MFD_Y = 0.140;
  // 경사 베벨이 있는 사각 베젤 링 (안쪽에 화면이 깊이 들어앉는다)
  const frameGeo = (wo, ho, wi, hi, depth, bev) => {
    const sh = new THREE.Shape();
    sh.moveTo(-wo / 2, -ho / 2);
    sh.lineTo(wo / 2, -ho / 2);
    sh.lineTo(wo / 2, ho / 2);
    sh.lineTo(-wo / 2, ho / 2);
    sh.closePath();
    const hole = new THREE.Path();
    hole.moveTo(-wi / 2, -hi / 2);
    hole.lineTo(-wi / 2, hi / 2);
    hole.lineTo(wi / 2, hi / 2);
    hole.lineTo(wi / 2, -hi / 2);
    hole.closePath();
    sh.holes.push(hole);
    const g = new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: true, bevelThickness: bev, bevelSize: bev, bevelSegments: 2, steps: 1, curveSegments: 2 });
    g.center();
    return g;
  };
  const mfdFrameGeo = frameGeo(0.148, 0.148, 0.122, 0.122, 0.006, 0.0024);
  const mfdMats = [vsdMat, hsiMat, tewsMat];
  for (let i = 0; i < 3; i++) {
    // 어두운 홈에 들어앉은 화면
    fPut(new THREE.BoxGeometry(0.128, 0.128, 0.006), darkMat, MFD_X[i], MFD_Y, 0.0010);
    const scr = fPut(scrGeo, mfdMats[i], MFD_X[i], MFD_Y, 0.0045);
    scr.userData.eyeCheck = false;
    // 경사진 금속 베젤
    fPut(mfdFrameGeo, bezelMat, MFD_X[i], MFD_Y, 0.0065);
    // 모서리 볼트 4개
    for (const bx of [-0.0785, 0.0785]) {
      for (const by of [-0.0785, 0.0785]) {
        const bolt = fPut(new THREE.CylinderGeometry(0.0032, 0.0032, 0.0036, 8), bezelMat, MFD_X[i] + bx, MFD_Y + by, 0.0120);
        bolt.rotation.x = Math.PI / 2;
        bolt.castShadow = false;
      }
    }
  }
  // 능동 스위치 버튼 30개 (화면당 위아래 5개씩) - 둥근 금속 키캡 인스턴스
  {
    const osbGeo = new RoundedBoxGeometry(0.026, 0.013, 0.011, 2, 0.0025);
    const osb = new THREE.InstancedMesh(osbGeo, keyMat, 30);
    const dm = new THREE.Object3D();
    let oi = 0;
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 5; i++) {
        for (const sy of [-1, 1]) {
          dm.position.set(MFD_X[s] + (i - 2) * 0.0265, MFD_Y + sy * 0.0845, 0.0060);
          dm.rotation.set(0, 0, 0);
          dm.updateMatrix();
          osb.setMatrixAt(oi++, dm.matrix);
        }
      }
    }
    osb.instanceMatrix.needsUpdate = true;
    if (face) face.add(osb); else group.add(osb);
  }
  // ---------- 왼쪽 브이에스디 화면 ----------
  const drawVSD = (ctx, fm, ac, game, t, scan) => {
    const W = S;
    const phi = num(fm && fm.s ? fm.s.phi : 0, 0);
    const theta = num(fm && fm.s ? fm.s.theta : 0, 0);
    const casKt = num(fm && fm.s ? fm.s.cas : 0, 0) * MS2KT;
    const mach = num(fm && fm.s ? fm.s.M : 0, 0);
    const altFt = num(fm && fm.pos ? fm.pos.y : 0, 0) * M2FT;
    const vsFpm = num(fm && fm.s ? fm.s.vs : 0, 0) * M2FT;
    const gLoad = num(fm && fm.s ? fm.s.nz : 1, 1);
    const aoaDeg = num(fm && fm.s ? fm.s.alpha : 0, 0) * R2D;
    ctx.fillStyle = '#020a06';
    ctx.fillRect(0, 0, W, W);
    // 배경 격자
    ctx.strokeStyle = 'rgba(38,120,72,0.30)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      ctx.beginPath(); ctx.moveTo(i * 64, 0); ctx.lineTo(i * 64, W); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i * 64); ctx.lineTo(W, i * 64); ctx.stroke();
    }
    // 상단 머리글
    ctx.fillStyle = '#0a2013'; ctx.fillRect(0, 0, W, 46);
    ctx.fillStyle = '#5dff9e'; ctx.font = 'bold 26px monospace'; ctx.textAlign = 'left';
    ctx.fillText('RWS  40', 14, 33);
    ctx.textAlign = 'right';
    ctx.fillText(Math.round(casKt / 10) * 10 + ' KT', W - 14, 33);
    // 가운데 창: 인공수평선 사다리 + 레이더 소인
    const winX = 104, winY = 56, winW = 304, winH = 292;
    ctx.save();
    ctx.beginPath(); ctx.rect(winX, winY, winW, winH); ctx.clip();
    ctx.translate(winX + winW / 2, winY + winH / 2);
    ctx.rotate(-phi);
    ctx.translate(0, theta * 262);
    ctx.fillStyle = '#0d3a5c'; ctx.fillRect(-400, -520, 800, 520);
    ctx.fillStyle = '#4d3413'; ctx.fillRect(-400, 0, 800, 520);
    ctx.fillStyle = '#f4fff8'; ctx.fillRect(-400, -2, 800, 4);
    ctx.strokeStyle = 'rgba(235,255,240,1.0)'; ctx.lineWidth = 3;
    ctx.fillStyle = '#d8ffe2'; ctx.font = 'bold 17px monospace'; ctx.textAlign = 'left';
    for (let d = -35; d <= 35; d += 5) {
      if (!d) continue;
      const y = -d * 4.4;
      if (y < -winH || y > winH) continue;
      const w = d % 10 === 0 ? 84 : 44;
      ctx.beginPath(); ctx.moveTo(-w, y); ctx.lineTo(-14, y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(14, y); ctx.lineTo(w, y); ctx.stroke();
      if (d % 10 === 0) { ctx.fillText(String(Math.abs(d)), w + 6, y + 6); ctx.fillText(String(Math.abs(d)), -w - 34, y + 6); }
    }
    // 표적 회랑과 적 블립
    try {
      const tgt = game && typeof game.viewTarget === 'function' ? game.viewTarget() : null;
      if (tgt && tgt.fm && tgt.fm.pos && fm && fm.pos) {
        const dx = tgt.fm.pos.x - fm.pos.x; const dz = tgt.fm.pos.z - fm.pos.z;
        const brg = wrapPi(Math.atan2(dx, -dz) - num(fm.s.heading, 0));
        const rng = Math.hypot(dx, dz);
        const k = Math.max(0.12, Math.min(1, 9000 / Math.max(900, rng)));
        const bx = Math.sin(brg) * 128 * k; const by = -Math.cos(brg) * 128 * k;
        const locked = ac && ac.lock === tgt;
        ctx.fillStyle = locked ? '#ff5a45' : '#35ff8a';
        ctx.fillRect(bx - 6, by - 6, 12, 12);
        if (locked) { ctx.strokeStyle = '#ff5a45'; ctx.lineWidth = 3; ctx.strokeRect(bx - 12, by - 12, 24, 24); }
      }
    } catch (e) { /* 표적 없으면 사다리만 */ }
    // 레이더 소인 바
    const sa = scan % (Math.PI * 2);
    ctx.strokeStyle = 'rgba(70,255,150,0.85)'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(0, 146); ctx.lineTo(Math.sin(sa) * 150, 146 - Math.cos(sa) * 120); ctx.stroke();
    ctx.restore();
    // 기수 기호
    ctx.strokeStyle = '#f5ff3c'; ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(228, 202); ctx.lineTo(250, 202); ctx.lineTo(256, 216); ctx.lineTo(262, 202); ctx.lineTo(284, 202);
    ctx.stroke();
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 3; ctx.strokeRect(winX, winY, winW, winH);
    // 좌우 테이프
    ctx.fillStyle = '#020a06'; ctx.fillRect(0, winY, winX - 6, winH); ctx.fillRect(winX + winW + 6, winY, W - winX - winW - 6, winH);
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 2;
    ctx.strokeRect(10, winY + 6, winX - 22, winH - 12);
    ctx.strokeRect(winX + winW + 12, winY + 6, W - winX - winW - 22, winH - 12);
    ctx.fillStyle = '#6dffa8'; ctx.font = 'bold 40px monospace'; ctx.textAlign = 'center';
    ctx.fillText(String(Math.round(casKt)), winX / 2 - 2, winY + 92);
    ctx.font = 'bold 22px monospace'; ctx.fillText('KT', winX / 2 - 2, winY + 120);
    ctx.fillStyle = '#a8ffd0'; ctx.font = 'bold 28px monospace';
    ctx.fillText('M' + mach.toFixed(2), winX / 2 - 2, winY + 186);
    ctx.fillText('G' + gLoad.toFixed(1), winX / 2 - 2, winY + 226);
    ctx.font = 'bold 22px monospace';
    ctx.fillText('A' + aoaDeg.toFixed(0), winX / 2 - 2, winY + 262);
    const altTxt = altFt >= 1000 ? (altFt / 1000).toFixed(1) + 'K' : String(Math.round(altFt));
    const tapeR = (winX + winW + 6 + W) / 2;
    ctx.fillStyle = '#6dffa8'; ctx.font = 'bold 40px monospace';
    ctx.fillText(altTxt, tapeR, winY + 92);
    ctx.font = 'bold 22px monospace'; ctx.fillText('FT', tapeR, winY + 120);
    ctx.fillStyle = '#a8ffd0'; ctx.font = 'bold 26px monospace';
    ctx.fillText((vsFpm >= 0 ? '+' : '') + Math.round(vsFpm / 10) * 10, tapeR, winY + 186);
    ctx.font = 'bold 20px monospace'; ctx.fillText('VS', tapeR, winY + 212);
    // 하단 상태줄
    ctx.fillStyle = '#0a2013'; ctx.fillRect(0, 356, W, 156);
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 2; ctx.strokeRect(10, 360, W - 20, 146);
    ctx.textAlign = 'left'; ctx.fillStyle = '#5dff9e'; ctx.font = 'bold 26px monospace';
    let wline = 'GUN  ' + num(fm && fm.ammo, 0);
    try {
      if (ac && ac.weapon === 'SRM') wline = 'SRM 9X  ' + num(ac.stores ? ac.stores.aim9 : 0, 0);
      else if (ac && ac.weapon === 'MRM') wline = 'MRM 120  ' + num(ac.stores ? ac.stores.aim120 : 0, 0);
    } catch (e) { /* 무장 정보 없으면 기관포 */ }
    ctx.fillText(wline, 26, 404);
    ctx.fillText('FLR ' + num(ac ? ac.flares : 0, 0) + '   CHF ' + num(ac ? ac.chaff : 0, 0), 26, 448);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#d8ffe2';
    let tline = 'NO TRACK';
    try {
      const tg = game && typeof game.viewTarget === 'function' ? game.viewTarget() : null;
      if (tg && tg.fm && tg.fm.pos && fm && fm.pos) {
        const rng = Math.hypot(tg.fm.pos.x - fm.pos.x, tg.fm.pos.z - fm.pos.z);
        tline = 'TRK ' + (rng / 1000).toFixed(1) + 'KM';
      }
    } catch (e) { tline = 'NO TRACK'; }
    ctx.fillText(tline, W - 26, 404);
    ctx.fillStyle = '#8affbe';
    ctx.fillText('VSD', W - 26, 448);
  };
  // ---------- 가운데 엠피시디(에이치에스아이) 화면 ----------
  const drawHSI = (ctx, fm, ac, game) => {
    const W = S;
    const hdg = num(fm && fm.s ? fm.s.heading : 0, 0);
    ctx.fillStyle = '#020a06';
    ctx.fillRect(0, 0, W, W);
    const cx = 256, cy = 268, rad = 168;
    // 장미 회전
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-hdg);
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(0, 0, rad, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 0, rad - 26, 0, Math.PI * 2); ctx.stroke();
    // 눈금 5도
    ctx.lineWidth = 2;
    for (let d = 0; d < 72; d++) {
      const aa = (d / 72) * Math.PI * 2;
      const long = d % 9 === 0;
      const r0 = rad - (long ? 26 : 14);
      ctx.strokeStyle = long ? '#6dffa8' : 'rgba(60,220,130,0.7)';
      ctx.beginPath();
      ctx.moveTo(Math.sin(aa) * r0, -Math.cos(aa) * r0);
      ctx.lineTo(Math.sin(aa) * rad, -Math.cos(aa) * rad);
      ctx.stroke();
    }
    // 방위 숫자
    ctx.fillStyle = '#8affbe'; ctx.font = 'bold 24px monospace'; ctx.textAlign = 'center';
    for (let k = 0; k < 4; k++) {
      const aa = (k * Math.PI) / 2;
      ctx.save(); ctx.rotate(aa); ctx.translate(0, -(rad - 48)); ctx.rotate(-aa);
      ctx.fillText(String(k * 9) + '0', 0, 8);
      ctx.restore();
    }
    ctx.restore();
    // 중앙 기체 기호 + 표적 방위
    ctx.strokeStyle = '#f5ff3c'; ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(cx, cy - 44); ctx.lineTo(cx, cy + 44);
    ctx.moveTo(cx - 40, cy - 8); ctx.lineTo(cx - 12, cy - 8);
    ctx.moveTo(cx + 12, cy - 8); ctx.lineTo(cx + 40, cy - 8);
    ctx.moveTo(cx - 16, cy + 34); ctx.lineTo(cx + 16, cy + 34);
    ctx.stroke();
    try {
      const dirs = (ac && ac.threatDirs) || [];
      for (const b of dirs) {
        const bb = typeof b === 'number' && isFinite(b) ? b : 0;
        const bx = cx + Math.sin(bb) * (rad + 8); const by = cy - Math.cos(bb) * (rad + 8);
        ctx.strokeStyle = '#ff5040'; ctx.lineWidth = 5;
        ctx.beginPath(); ctx.arc(bx, by, 13, bb - 0.8, bb + 0.8); ctx.stroke();
      }
      const tgt = game && typeof game.viewTarget === 'function' ? game.viewTarget() : null;
      if (tgt && tgt.fm && tgt.fm.pos && fm && fm.pos) {
        const dx = tgt.fm.pos.x - fm.pos.x; const dz = tgt.fm.pos.z - fm.pos.z;
        const brg = wrapPi(Math.atan2(dx, -dz) - hdg);
        const bx = cx + Math.sin(brg) * (rad - 62); const by = cy - Math.cos(brg) * (rad - 62);
        // 적 방위선 (중심에서 표적 방위로 뻗는 선)
        ctx.strokeStyle = 'rgba(255,144,64,0.85)'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.sin(brg) * (rad - 30), cy - Math.cos(brg) * (rad - 30)); ctx.stroke();
        ctx.strokeStyle = '#ff9040'; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.arc(bx, by, 11, brg - 0.9, brg + 0.9); ctx.stroke();
      }
    } catch (e) { /* 방위 없으면 장미만 */ }
    // 상단 기수 방위
    const deg = ((((hdg * R2D) % 360) + 360) % 360);
    ctx.fillStyle = '#d8ffe2'; ctx.font = 'bold 46px monospace'; ctx.textAlign = 'center';
    ctx.fillText(String(Math.round(deg)).padStart(3, '0') + '°', 256, 54);
    ctx.fillStyle = '#5dff9e'; ctx.font = 'bold 20px monospace';
    ctx.fillText('HDG', 256, 80);
    // 하단 무장 표시
    let wpn = 'GUN ' + num(fm && fm.ammo, 0);
    try {
      if (ac && ac.weapon === 'SRM') wpn = 'SRM 9X x' + num(ac.stores ? ac.stores.aim9 : 0, 0);
      else if (ac && ac.weapon === 'MRM') wpn = 'MRM 120 x' + num(ac.stores ? ac.stores.aim120 : 0, 0);
    } catch (e) { wpn = 'GUN'; }
    ctx.fillStyle = '#0a2013'; ctx.fillRect(28, 456, 456, 42);
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 3; ctx.strokeRect(28, 456, 456, 42);
    ctx.fillStyle = '#8affbe'; ctx.font = 'bold 26px monospace';
    ctx.fillText(wpn, 256, 484);
  };
  // ---------- 오른쪽 티이더블유에스(엔진·경고) 화면 ----------
  const drawTEWS = (ctx, fm, ac) => {
    const W = S;
    ctx.fillStyle = '#020a06';
    ctx.fillRect(0, 0, W, W);
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 3; ctx.strokeRect(8, 8, W - 16, W - 16);
    const e0 = (fm && fm.engines && fm.engines[0]) ? fm.engines[0] : { n: 0, ab: 0 };
    const e1 = (fm && fm.engines && fm.engines[1]) ? fm.engines[1] : { n: 0, ab: 0 };
    const gauge = (x, en, label) => {
      const nn = Math.max(0, Math.min(1, num(en.n, 0)));
      const ab = num(en.ab, 0);
      ctx.strokeStyle = '#12492a'; ctx.lineWidth = 22;
      ctx.beginPath(); ctx.arc(x, 190, 78, Math.PI * 0.8, Math.PI * 2.2); ctx.stroke();
      ctx.strokeStyle = ab > 0.1 ? '#ffa040' : '#3dff96'; ctx.lineWidth = 22;
      ctx.beginPath(); ctx.arc(x, 190, 78, Math.PI * 0.8, Math.PI * 0.8 + nn * Math.PI * 1.4); ctx.stroke();
      ctx.fillStyle = '#f2fff8'; ctx.font = 'bold 40px monospace'; ctx.textAlign = 'center';
      ctx.fillText(String(Math.round(nn * 100)), x, 178);
      ctx.font = 'bold 20px monospace'; ctx.fillStyle = '#7dffb0';
      ctx.fillText('RPM %', x, 204);
      ctx.fillStyle = '#5dff9e'; ctx.font = 'bold 22px monospace';
      ctx.fillText(label, x, 300);
      const egt = Math.round(320 + nn * 380 + (ab > 0.1 ? 180 : 0));
      ctx.fillText('EGT ' + egt, x, 328);
      ctx.fillStyle = ab > 0.1 ? '#ffa040' : '#1d6a3c';
      ctx.fillRect(x - 54, 340, 108, 16);
      if (ab > 0.1) { ctx.fillStyle = '#ffd08a'; ctx.fillText('A/B', x, 384); }
    };
    gauge(140, e0, 'ENG L');
    gauge(372, e1, 'ENG R');
    // 연료
    const fuelFrac = Math.max(0, Math.min(1, num(fm && fm.fuel, 0) / 6103));
    ctx.strokeStyle = '#2fff86'; ctx.lineWidth = 3; ctx.strokeRect(36, 400, 440, 30);
    ctx.fillStyle = fuelFrac < 0.25 ? '#ff9040' : '#3dff96';
    ctx.fillRect(40, 404, 432 * fuelFrac, 22);
    ctx.fillStyle = '#020a06'; ctx.font = 'bold 22px monospace'; ctx.textAlign = 'center';
    ctx.fillText('FUEL ' + Math.round(num(fm && fm.fuel, 0)) + ' KG', 256, 421);
    // 알더블유아르 고리
    let n9 = 0, n120 = 0, gun = 0, fl = 0, ch = 0;
    try {
      if (ac && ac.stores) { n9 = num(ac.stores.aim9, 0); n120 = num(ac.stores.aim120, 0); }
      gun = num(fm && fm.ammo, 0); fl = num(ac ? ac.flares : 0, 0); ch = num(ac ? ac.chaff : 0, 0);
    } catch (e) { /* 수량 없으면 0 */ }
    ctx.fillStyle = '#8affbe'; ctx.font = 'bold 22px monospace'; ctx.textAlign = 'left';
    ctx.fillText('9X ' + n9 + '   120 ' + n120 + '   GUN ' + gun, 36, 468);
    ctx.fillText('FLR ' + fl + '   CHF ' + ch, 36, 496);
    try {
      const dirs = (ac && ac.threatDirs) || [];
      ctx.strokeStyle = '#35ff85'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(400, 476, 26, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#35ff85';
      ctx.beginPath(); ctx.moveTo(400, 466); ctx.lineTo(393, 480); ctx.lineTo(407, 480); ctx.closePath(); ctx.fill();
      for (const b of dirs) {
        const bb = typeof b === 'number' && isFinite(b) ? b : 0;
        const bx = 400 + Math.sin(bb) * 26; const by = 476 - Math.cos(bb) * 26;
        ctx.fillStyle = '#ff4040'; ctx.beginPath(); ctx.arc(bx, by, 7, 0, Math.PI * 2); ctx.fill();
      }
    } catch (e) { /* 고리만 */ }
  };
  // ---------- 아날로그 예비 계기 (에이디아이·속도·고도) ----------
  const DIAL_Y = 0.005;
  const ADI_X = -0.062, SPD_X = 0.075, ALT_X = 0.205;
  const dialR = 0.033;
  const adiCv = document.createElement('canvas');
  adiCv.width = adiCv.height = 256;
  const adiCtx = adiCv.getContext('2d');
  const adiTex = new THREE.CanvasTexture(adiCv);
  adiTex.colorSpace = THREE.SRGBColorSpace;
  adiTex.generateMipmaps = false;
  adiTex.minFilter = THREE.LinearFilter;
  const pxPerDeg = 3.4;
  const drawADI = (theta) => {
    const c = adiCtx, W = 256, cy = 128;
    const hz = cy + Math.max(-44, Math.min(44, theta * R2D)) * pxPerDeg;
    c.fillStyle = '#1d55a8'; c.fillRect(0, 0, W, Math.max(0, hz));
    c.fillStyle = '#6d4a24'; c.fillRect(0, Math.max(0, hz), W, W - Math.max(0, hz));
    c.fillStyle = '#f4f8ff'; c.fillRect(0, hz - 2.5, W, 5);
    c.strokeStyle = '#f4f8ff'; c.lineWidth = 4;
    c.fillStyle = '#f4f8ff'; c.font = 'bold 16px monospace'; c.textAlign = 'left';
    for (let d = -30; d <= 30; d += 5) {
      if (!d) continue;
      const y = hz - d * pxPerDeg;
      if (y < 12 || y > W - 12) continue;
      const w = d % 10 === 0 ? 46 : 26;
      c.fillRect(128 - w / 2, y - 1.5, w, 3);
      if (d % 10 === 0) c.fillText(String(Math.abs(d)), 128 + w / 2 + 6, y + 6);
    }
  };
  drawADI(0);
  const adiBall = fPut(new THREE.CircleGeometry(dialR, 40), new THREE.MeshBasicMaterial({ map: adiTex, toneMapped: false }), ADI_X, DIAL_Y, 0.006);
  adiBall.userData.eyeCheck = false;
  // 다이얼 둘레 입체 베젤과 고정 기체 기호
  fPut(new THREE.TorusGeometry(dialR + 0.004, 0.0045, 8, 36), bezelMat, ADI_X, DIAL_Y, 0.009);
  fPut(new THREE.BoxGeometry(0.036, 0.0045, 0.002), new THREE.MeshBasicMaterial({ color: 0xf5ff3c, toneMapped: false }), ADI_X, DIAL_Y, 0.010);
  fPut(new THREE.BoxGeometry(0.004, 0.014, 0.002), new THREE.MeshBasicMaterial({ color: 0xf5ff3c, toneMapped: false }), ADI_X, DIAL_Y + 0.004, 0.010);
  // 속도계·고도계 판면 (한 번만 그리는 정적 텍스처)
  const dialFace = (labels, sub) => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256;
    const c = cv.getContext('2d');
    c.fillStyle = '#0b0e11'; c.fillRect(0, 0, 256, 256);
    c.strokeStyle = '#eef4ff'; c.lineWidth = 4;
    c.beginPath(); c.arc(128, 128, 108, 0, Math.PI * 2); c.stroke();
    c.fillStyle = '#eef4ff'; c.font = 'bold 22px monospace'; c.textAlign = 'center'; c.textBaseline = 'middle';
    for (let d = 0; d < 10; d++) {
      const a = -Math.PI * 0.75 + (d / 10) * Math.PI * 1.5;
      const sx = 128 + Math.sin(a) * 96, sy = 128 - Math.cos(a) * 96;
      c.save(); c.translate(sx, sy); c.rotate(a);
      c.fillText(labels[d], 0, 0);
      c.restore();
    }
    for (let d = 0; d < 50; d++) {
      const a = -Math.PI * 0.75 + (d / 50) * Math.PI * 1.5;
      const r0 = d % 5 === 0 ? 100 : 106;
      c.strokeStyle = d % 5 === 0 ? '#eef4ff' : 'rgba(210,225,255,0.7)';
      c.lineWidth = d % 5 === 0 ? 4 : 2;
      c.beginPath();
      c.moveTo(128 + Math.sin(a) * r0, 128 - Math.cos(a) * r0);
      c.lineTo(128 + Math.sin(a) * 108, 128 - Math.cos(a) * 108);
      c.stroke();
    }
    c.fillStyle = '#8fb4ff'; c.font = 'bold 18px monospace';
    c.fillText(sub, 128, 66);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };
  const spdTex = dialFace(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'], 'KT x100');
  const altTex = dialFace(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'], 'FT x1000');
  fPut(new THREE.CircleGeometry(dialR, 40), new THREE.MeshBasicMaterial({ map: spdTex, toneMapped: false }), SPD_X, DIAL_Y, 0.006).userData.eyeCheck = false;
  fPut(new THREE.CircleGeometry(dialR, 40), new THREE.MeshBasicMaterial({ map: altTex, toneMapped: false }), ALT_X, DIAL_Y, 0.006).userData.eyeCheck = false;
  fPut(new THREE.TorusGeometry(dialR + 0.004, 0.0045, 8, 36), bezelMat, SPD_X, DIAL_Y, 0.009);
  fPut(new THREE.TorusGeometry(dialR + 0.004, 0.0045, 8, 36), bezelMat, ALT_X, DIAL_Y, 0.009);
  // 바늘: 밝은 흰색으로 대비를 최대로
  // 바늘: 밝은 흰색으로 대비를 최대로 (어두운 조종석에서도 한눈에 보임)
  const needleW = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const mkNeedle = (len, w, mat) => {
    const g = new THREE.BoxGeometry(w, len, 0.0015);
    g.translate(0, len / 2 - 0.004, 0);
    return new THREE.Mesh(g, mat);
  };
  const spdPivot = new THREE.Group();
  spdPivot.position.set(SPD_X, DIAL_Y, 0.0105);
  if (face) face.add(spdPivot); else group.add(spdPivot);
  spdPivot.add(mkNeedle(0.030, 0.0042, needleW));
  const altPivot100 = new THREE.Group();
  altPivot100.position.set(ALT_X, DIAL_Y, 0.0105);
  if (face) face.add(altPivot100); else group.add(altPivot100);
  altPivot100.add(mkNeedle(0.032, 0.0035, needleW));
  const altPivot1000 = new THREE.Group();
  altPivot1000.position.set(ALT_X, DIAL_Y, 0.0125);
  if (face) face.add(altPivot1000); else group.add(altPivot1000);
  altPivot1000.add(mkNeedle(0.023, 0.0060, needleW));
  // ---------- 글레어실드 경고등: 금속 베젤에 매립된 발광 라벨 ----------
  // 주 경고등 5개(요청 라벨) + 보조 상태등 4개(A/B, GEAR, FLAP, BRK)를 한 묶음으로 관리한다.
  const lampDefs = [
    { x: -0.300, text: 'MASTER CAUTION', off: 0x241a08, on: 0xffa020, tone: '#ffcf9a' },
    { x: -0.150, text: 'FIRE L', off: 0x261010, on: 0xff3020, tone: '#ff9f92' },
    { x: 0.000, text: 'FIRE R', off: 0x261010, on: 0xff3020, tone: '#ff9f92' },
    { x: 0.150, text: 'LOCK', off: 0x102412, on: 0x3aff86, tone: '#a9ffc8' },
    { x: 0.300, text: 'LAUNCH', off: 0x241a06, on: 0xffb02a, tone: '#ffe0a0' },
  ];
  const auxDefs = [
    { x: -0.275, text: 'A/B', off: 0x241804, on: 0xff9020, tone: '#ffc98f' },
    { x: -0.165, text: 'GEAR', off: 0x102010, on: 0x2aff7a, tone: '#a9ffc8' },
    { x: 0.165, text: 'FLAP', off: 0x241804, on: 0xffb020, tone: '#ffe0a0' },
    { x: 0.275, text: 'BRK', off: 0x241804, on: 0xffb020, tone: '#ffe0a0' },
  ];
  const lamps = [];
  const hoodParent = hood || group;
  {
    const bezelGeo = new RoundedBoxGeometry(0.040, 0.007, 0.030, 2, 0.0025);
    const wellGeo = new RoundedBoxGeometry(0.033, 0.005, 0.023, 2, 0.0020);
    const lensGeo = new THREE.BoxGeometry(0.027, 0.0035, 0.017);
    for (const d of lampDefs) {
      const bez = new THREE.Mesh(bezelGeo, bezelMat);
      bez.position.set(d.x, 0.0380, 0.082);
      bez.castShadow = bez.receiveShadow = true;
      hoodParent.add(bez);
      const well = new THREE.Mesh(wellGeo, darkMat);
      well.position.set(d.x, 0.0370, 0.082);
      hoodParent.add(well);
      const mat = new THREE.MeshBasicMaterial({ color: d.off, toneMapped: false });
      const lens = new THREE.Mesh(lensGeo, mat);
      lens.position.set(d.x, 0.0378, 0.082);
      hoodParent.add(lens);
      const lab = new THREE.Mesh(
        new THREE.PlaneGeometry(0.120, 0.017),
        new THREE.MeshBasicMaterial({ map: textTexture([{ text: d.text, font: 'bold 24px Arial' }], 256, 36, d.tone), transparent: true, opacity: 0.92, toneMapped: false, depthWrite: false })
      );
      lab.position.set(d.x, 0.0337, 0.030);
      lab.rotation.x = -Math.PI / 2 + 0.10;
      hoodParent.add(lab);
      lamps.push({ mat, on: d.on, off: d.off });
    }
    // 보조 상태등 4개: 앞쪽 브로우에 작게 배치
    const auxBezel = new RoundedBoxGeometry(0.026, 0.005, 0.020, 2, 0.0020);
    const auxWell = new RoundedBoxGeometry(0.021, 0.004, 0.015, 2, 0.0016);
    const auxLens = new THREE.BoxGeometry(0.016, 0.003, 0.011);
    for (const d of auxDefs) {
      const bez = new THREE.Mesh(auxBezel, bezelMat);
      bez.position.set(d.x, 0.0365, -0.058);
      bez.castShadow = bez.receiveShadow = true;
      hoodParent.add(bez);
      const well = new THREE.Mesh(auxWell, darkMat);
      well.position.set(d.x, 0.0360, -0.058);
      hoodParent.add(well);
      const mat = new THREE.MeshBasicMaterial({ color: d.off, toneMapped: false });
      const lens = new THREE.Mesh(auxLens, mat);
      lens.position.set(d.x, 0.0366, -0.058);
      hoodParent.add(lens);
      const lab = new THREE.Mesh(
        new THREE.PlaneGeometry(0.064, 0.010),
        new THREE.MeshBasicMaterial({ map: textTexture([{ text: d.text, font: 'bold 20px Arial' }], 128, 24, d.tone), transparent: true, opacity: 0.85, toneMapped: false, depthWrite: false })
      );
      lab.position.set(d.x, 0.0328, -0.086);
      lab.rotation.x = -Math.PI / 2 + 0.10;
      hoodParent.add(lab);
      lamps.push({ mat, on: d.on, off: d.off });
    }
  }
  // ---------- 유에프시 자판과 녹색 엘이디 채널 표시 ----------
  {
    fPut(new RoundedBoxGeometry(0.18, 0.14, 0.018, 2, 0.006), darkMat, -0.29, -0.020, 0.006);
    const keyGeo = new THREE.BoxGeometry(0.026, 0.022, 0.008);
    const keys = new THREE.InstancedMesh(keyGeo, keyMat, 20);
    const dm = new THREE.Object3D();
    let ki = 0;
    for (let rI = 0; rI < 4; rI++) {
      for (let cI = 0; cI < 5; cI++) {
        dm.position.set(-0.29 + (cI - 2) * 0.030, 0.002 - rI * 0.026, 0.017);
        dm.rotation.set(0, 0, 0);
        dm.updateMatrix();
        keys.setMatrixAt(ki++, dm.matrix);
      }
    }
    keys.instanceMatrix.needsUpdate = true;
    if (face) face.add(keys); else group.add(keys);
  }
  const ufcCv = document.createElement('canvas');
  ufcCv.width = 256; ufcCv.height = 48;
  const ufcCtx = ufcCv.getContext('2d');
  const ufcTex = new THREE.CanvasTexture(ufcCv);
  ufcTex.colorSpace = THREE.SRGBColorSpace;
  const drawUFC = (ch, freq, blink) => {
    const c = ufcCtx;
    c.fillStyle = '#031a08'; c.fillRect(0, 0, 256, 48);
    c.fillStyle = '#2aff7a'; c.font = 'bold 26px monospace'; c.textAlign = 'left';
    c.fillText('CH', 8, 33);
    c.fillText(String(ch).padStart(2, '0'), 48, 33);
    c.textAlign = 'right';
    c.fillText(freq.toFixed(3), 246, 33);
    if (blink) { c.fillStyle = '#9dffc0'; c.fillRect(178, 10, 8, 26); }
    ufcTex.needsUpdate = true;
  };
  drawUFC(12, 251.0, true);
  fPut(new THREE.PlaneGeometry(0.155, 0.026), new THREE.MeshBasicMaterial({ map: ufcTex, toneMapped: false }), -0.29, 0.030, 0.0165).userData.eyeCheck = false;
  // ---------- 캐노피 보 왼쪽 받음각 지시등 ----------
  const aoaHousing = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.15, 0.024), new THREE.MeshStandardMaterial({ color: 0x0c0e11, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.25 }));
  aoaHousing.position.copy(at(0.775, -0.255, -0.114));
  aoaHousing.rotation.x = -0.26;
  group.add(aoaHousing);
  try { registerEnvMaterial(aoaHousing.material, 0.25); } catch (e) { /* 환경 등록 실패 무시 */ }
  const mkAoaLamp = (du, off) => {
    const mat = new THREE.MeshBasicMaterial({ color: off, toneMapped: false });
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.017, 0.008), mat);
    m.position.copy(at(0.79, -0.255, -0.114 + du));
    m.rotation.x = -0.26;
    group.add(m);
    return { mat, off };
  };
  const aoaTop = mkAoaLamp(0.050, 0x202010);
  const aoaMid = mkAoaLamp(0.0, 0x102010);
  const aoaLow = mkAoaLamp(-0.050, 0x201010);
  // ---------- HOTAS 스틱: 인체공학 그립 + 트림 햇/캐슬/피클/방아쇠 가드/주름 부츠 ----------
  const stickPivot = new THREE.Group();
  stickPivot.position.copy(at(0.34, 0, -0.62));
  group.add(stickPivot);
  {
    const ctex = getCockpitTextures();
    const gripN = ctex.leatherNormal.clone();
    gripN.repeat.set(3, 3);
    gripN.needsUpdate = true;
    const rubber = new THREE.MeshStandardMaterial({ color: 0x1b1e22, roughness: 0.96, metalness: 0.03, normalMap: gripN, normalScale: new THREE.Vector2(0.70, 0.70), envMapIntensity: 0.18 });
    const gripMetal = new THREE.MeshStandardMaterial({ color: 0x2b3036, roughness: 0.38, metalness: 0.72, envMapIntensity: 0.55 });
    const redMat = new THREE.MeshStandardMaterial({ color: 0x8f2019, roughness: 0.50, metalness: 0.15, emissive: 0x1a0201, envMapIntensity: 0.35 });
    try { registerEnvMaterial(gripMetal, 0.55); registerEnvMaterial(rubber, 0.18); } catch (e) { /* 환경 등록 실패 무시 */ }
    // 바닥 페데스탈: 스틱이 공중에 뜨지 않게 바닥판과 연결
    const basePlate = new THREE.Mesh(new RoundedBoxGeometry(0.170, 0.026, 0.150, 2, 0.012), darkMat);
    basePlate.position.copy(at(0.34, 0, -0.832));
    basePlate.castShadow = basePlate.receiveShadow = true;
    group.add(basePlate);
    const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.056, 0.205, 14), gripMetal);
    pedestal.position.copy(at(0.34, 0, -0.730));
    pedestal.castShadow = pedestal.receiveShadow = true;
    group.add(pedestal);
    // 주름 가죽 부츠 (Lathe)
    const bootPts = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      const rr = 0.021 + 0.030 * Math.pow(1 - t, 1.35) + 0.0032 * Math.sin(t * Math.PI * 6);
      bootPts.push(new THREE.Vector2(Math.max(0.019, rr), -0.014 + t * 0.082));
    }
    const boot = new THREE.Mesh(new THREE.LatheGeometry(bootPts, 18), rubber);
    boot.castShadow = boot.receiveShadow = true;
    stickPivot.add(boot);
    const bootRing = new THREE.Mesh(new THREE.TorusGeometry(0.0525, 0.0040, 8, 20), gripMetal);
    bootRing.position.set(0, -0.012, 0);
    bootRing.rotation.x = Math.PI / 2;
    stickPivot.add(bootRing);
    // 샤프트
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.0165, 0.0215, 0.265, 12), gripMetal);
    shaft.position.set(0, 0.178, 0);
    shaft.castShadow = shaft.receiveShadow = true;
    stickPivot.add(shaft);
    // 인체공학 그립 (Lathe 프로파일)
    const gripPts = [
      new THREE.Vector2(0.0190, 0.000), new THREE.Vector2(0.0270, 0.010),
      new THREE.Vector2(0.0330, 0.030), new THREE.Vector2(0.0345, 0.052),
      new THREE.Vector2(0.0310, 0.072), new THREE.Vector2(0.0250, 0.088),
      new THREE.Vector2(0.0160, 0.100), new THREE.Vector2(0.0000, 0.106),
    ];
    const grip = new THREE.Mesh(new THREE.LatheGeometry(gripPts, 20), rubber);
    grip.position.set(0, 0.300, 0);
    grip.castShadow = grip.receiveShadow = true;
    stickPivot.add(grip);
    // 주름진 고무 리브
    const ribDefs = [[0.314, 0.0312], [0.334, 0.0344], [0.354, 0.0332], [0.374, 0.0290], [0.393, 0.0230]];
    for (const [ry, rr] of ribDefs) {
      const rib = new THREE.Mesh(new THREE.TorusGeometry(rr, 0.0022, 6, 18), rubber);
      rib.position.set(0, ry, 0);
      rib.rotation.x = Math.PI / 2;
      rib.castShadow = true;
      stickPivot.add(rib);
    }
    // 손바닥 받침과 엄지 받침
    const palm = new THREE.Mesh(new RoundedBoxGeometry(0.046, 0.072, 0.020, 2, 0.008), rubber);
    palm.position.set(0, 0.362, 0.028);
    palm.rotation.x = 0.06;
    palm.castShadow = true;
    stickPivot.add(palm);
    const thumb = new THREE.Mesh(new RoundedBoxGeometry(0.016, 0.050, 0.042, 2, 0.006), rubber);
    thumb.position.set(-0.031, 0.372, 0.002);
    thumb.rotation.z = 0.12;
    thumb.castShadow = true;
    stickPivot.add(thumb);
    // 상단 4방향 트림 햇
    const hatBase = new THREE.Mesh(new THREE.CylinderGeometry(0.0115, 0.0125, 0.008, 14), gripMetal);
    hatBase.position.set(0, 0.409, 0);
    hatBase.castShadow = true;
    stickPivot.add(hatBase);
    for (const [hx, hz, hw, hd] of [[0.0075, 0, 0.009, 0.008], [-0.0075, 0, 0.009, 0.008], [0, 0.0075, 0.008, 0.009], [0, -0.0075, 0.008, 0.009]]) {
      const pad = new THREE.Mesh(new THREE.BoxGeometry(hw, 0.004, hd), gripMetal);
      pad.position.set(hx, 0.4145, hz);
      pad.castShadow = true;
      stickPivot.add(pad);
    }
    // 캐슬 스위치
    const castle = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.010, 0.006, 10), gripMetal);
    castle.position.set(0.006, 0.386, -0.027);
    castle.rotation.x = -0.35;
    castle.castShadow = true;
    stickPivot.add(castle);
    const castleBarA = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.004, 0.006), gripMetal);
    castleBarA.position.set(0.006, 0.388, -0.027);
    castleBarA.rotation.x = -0.35;
    stickPivot.add(castleBarA);
    const castleBarB = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.004, 0.020), gripMetal);
    castleBarB.position.set(0.006, 0.388, -0.027);
    castleBarB.rotation.x = -0.35;
    stickPivot.add(castleBarB);
    // 빨간 무장 발사(피클) 버튼
    const pickleRing = new THREE.Mesh(new THREE.TorusGeometry(0.0092, 0.0016, 6, 14), gripMetal);
    pickleRing.position.set(0, 0.4065, -0.008);
    pickleRing.rotation.x = Math.PI / 2;
    stickPivot.add(pickleRing);
    const pickle = new THREE.Mesh(new THREE.CylinderGeometry(0.0076, 0.0076, 0.007, 12), redMat);
    pickle.position.set(0, 0.4065, -0.008);
    pickle.castShadow = true;
    stickPivot.add(pickle);
    // 방아쇠와 금속 가드
    const trig = new THREE.Mesh(new THREE.BoxGeometry(0.011, 0.030, 0.010), redMat);
    trig.position.set(0, 0.342, -0.030);
    trig.rotation.x = 0.30;
    trig.castShadow = true;
    stickPivot.add(trig);
    const guard = new THREE.Mesh(new THREE.TorusGeometry(0.019, 0.0022, 6, 16, Math.PI), gripMetal);
    guard.position.set(0, 0.336, -0.026);
    guard.rotation.y = Math.PI / 2;
    guard.castShadow = true;
    stickPivot.add(guard);
  }
  // 스로틀 쿼드런트 (왼쪽 콘솔 위 레버 2개) - 콘솔 상판에 받침으로 고정
  {
    const quadBase = new THREE.Mesh(new RoundedBoxGeometry(0.195, 0.052, 0.330, 2, 0.016), darkMat);
    quadBase.position.copy(at(0.14, -0.35, -0.578));
    quadBase.castShadow = quadBase.receiveShadow = true;
    group.add(quadBase);
    const quad = new THREE.Mesh(new RoundedBoxGeometry(0.17, 0.09, 0.30, 2, 0.02), darkMat);
    quad.position.copy(at(0.14, -0.35, -0.540));
    quad.castShadow = quad.receiveShadow = true;
    group.add(quad);
  }
  const thrPivotL = new THREE.Group();
  thrPivotL.position.copy(at(0.10, -0.36, -0.50));
  group.add(thrPivotL);
  const thrPivotR = new THREE.Group();
  thrPivotR.position.copy(at(0.06, -0.30, -0.50));
  group.add(thrPivotR);
  for (const [pv, dz] of [[thrPivotL, 0], [thrPivotR, 0.02]]) {
    const lev = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.028, 0.24), new THREE.MeshStandardMaterial({ color: 0x2a2f34, roughness: 0.55, metalness: 0.3 }));
    lev.position.set(0, 0.045, 0.02 + dz);
    pv.add(lev);
    const grip = new THREE.Mesh(new RoundedBoxGeometry(0.048, 0.048, 0.085, 2, 0.012), new THREE.MeshStandardMaterial({ color: 0x3a4046, roughness: 0.55, metalness: 0.25 }));
    grip.position.set(0, 0.062, -0.085 + dz);
    pv.add(grip);
  }
  // ---------- 캐노피 보 뒷면 거울 3장 ----------
  {
    const mcv = document.createElement('canvas'); mcv.width = 64; mcv.height = 32;
    const mc = mcv.getContext('2d');
    const g = mc.createLinearGradient(0, 0, 0, 32);
    g.addColorStop(0, '#3a444c'); g.addColorStop(0.5, '#14181c'); g.addColorStop(1, '#05070a');
    mc.fillStyle = g; mc.fillRect(0, 0, 64, 32);
    const mtex = new THREE.CanvasTexture(mcv); mtex.colorSpace = THREE.SRGBColorSpace;
    const mmat = new THREE.MeshBasicMaterial({ map: mtex, toneMapped: false });
    for (const mdef of [[-0.165, 0.34], [0, 0], [0.165, -0.34]]) {
      const mu = mdef[0], mr = mdef[1];
      const mir = new THREE.Mesh(new THREE.PlaneGeometry(0.10, 0.050), mmat);
      mir.position.copy(at(-0.42, mu, 0.02));
      mir.rotation.y = Math.PI + mr;
      mir.rotation.x = -0.14;
      group.add(mir);
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, Math.abs(mu) > 0.01 ? 0.16 : 0.07, 6), bezelMat);
      rod.position.copy(at(-0.44, mu * 0.5, 0.036));
      rod.rotation.z = Math.PI / 2;
      group.add(rod);
    }
  }
  // ---------- 갱신 상태 ----------
  const live = {
    vsd, hsi, tews, adiTex, adiBall,
    spdPivot, altPivot100, altPivot1000,
    aoaTop, aoaMid, aoaLow, lamps,
    stickPivot, thrPivotL, thrPivotR,
    last: { vsd: -9, hsi: -9, tews: -9, ufc: -9, adi: -9 }, scan: 0, lastPhi: -9,
  };
  const tick = (fm, opts, t) => {
    try {
      const time = typeof t === 'number' && isFinite(t) ? t : 0;
      const ck = (opts && opts.cockpit) || null;
      const ac = ck ? ck.ac : null;
      const game = ck ? ck.game : null;
      if (!fm) return;
      const ctl = fm.ctl || { pitch: 0, roll: 0, throttle: 0 };
      const ss = fm.s || {};
      const phi = num(ss.phi, 0);
      const theta = num(ss.theta, 0);
      const casKt = num(ss.cas, 0) * MS2KT;
      const altFt = num(fm.pos ? fm.pos.y : 0, 0) * M2FT;
      // 손잡이는 표적 정보와 무관하게 항상 실시간
      stickPivot.rotation.x = num(ctl.pitch, 0) * 0.26;
      stickPivot.rotation.z = -num(ctl.roll, 0) * 0.22;
      const thr = Math.max(0, Math.min(1.15, num(ctl.throttle, 0)));
      thrPivotL.rotation.x = -0.10 - thr * 0.38;
      thrPivotR.rotation.x = -0.10 - Math.max(0, Math.min(1, thr)) * 0.38;
      // 아날로그 계기는 매 프레임 (눈으로 확인 가능한 움직임)
      adiBall.rotation.z = phi;
      if (Math.abs(phi - live.lastPhi) > 1e-4 || time - live.last.adi > 1 / 24) {
        drawADI(theta);
        adiTex.needsUpdate = true;
        live.lastPhi = phi;
        live.last.adi = time;
      }
      spdPivot.rotation.z = 2.35 - Math.max(0, Math.min(1, casKt / 900)) * 4.71;
      const a100 = ((altFt % 1000) + 1000) % 1000;
      const a1000 = ((altFt % 10000) + 10000) % 10000;
      altPivot100.rotation.z = -(a100 / 1000) * Math.PI * 2;
      altPivot1000.rotation.z = -(a1000 / 10000) * Math.PI * 2;
      // 받음각 지시등
      const alphaDeg = num(ss.alpha, 0) * R2D;
      aoaTop.mat.color.setHex(alphaDeg < 9 ? 0xffd22a : 0x202010);
      aoaMid.mat.color.setHex(alphaDeg >= 9 && alphaDeg <= 13 ? 0x2aff7a : 0x102010);
      aoaLow.mat.color.setHex(alphaDeg > 13 ? 0xff4030 : 0x201010);
      // 글레어실드 경고등: 주 5개 + 보조 4개
      let hasWarn = false;
      try { hasWarn = !!(ac && ac.warnings && ac.warnings.length); } catch (e) { hasWarn = false; }
      const blink = (time % 0.8) < 0.5;
      const gp = num(fm.gearPos, 1);
      let abOn = false, fireL = false, fireR = false;
      try {
        abOn = !!((fm.engines && fm.engines[0] && fm.engines[0].ab > 0.1) || (fm.engines && fm.engines[1] && fm.engines[1].ab > 0.1));
        fireL = !!(fm.engines && fm.engines[0] && fm.engines[0].failed);
        fireR = !!(fm.engines && fm.engines[1] && fm.engines[1].failed);
      } catch (e) { abOn = false; fireL = fireR = false; }
      let locked = false, launchReady = false;
      try {
        locked = !!(ac && ac.lock);
        launchReady = locked && !!ac.weapon && ac.weapon !== 'GUN';
      } catch (e) { locked = false; launchReady = false; }
      const state = {
        0: hasWarn ? (blink ? 1 : 0.35) : 0,
        1: fireL ? (blink ? 1 : 0.40) : 0,
        2: fireR ? (blink ? 1 : 0.40) : 0,
        3: locked ? 1 : 0,
        4: launchReady ? (blink ? 1 : 0.50) : 0,
        5: abOn ? 1 : 0,
        6: gp > 0.02 && gp < 0.99 ? (blink ? 1 : 0.3) : (gp >= 0.99 ? 1 : 0),
        7: num(fm.flapPos, 0) > 0.1 ? 1 : 0,
        8: num(fm.sbPos, 0) > 0.1 ? 1 : 0,
      };
      for (let i = 0; i < lamps.length; i++) {
        const l = lamps[i];
        const on = state[i] > 0.5;
        l.mat.color.setHex(on ? l.on : l.off);
      }
      // 1인칭(또는 조종석 묶음이 보이는 동안)에는 표적·무장 없이도 화면 3면을 계속 갱신
      const inView = !!ck || !host || host.visible !== false;
      if (!inView) return;
      if (time - live.last.vsd >= 1 / 20) {
        drawVSD(vsd.ctx, fm, ac, game, time, live.scan);
        vsd.tex.needsUpdate = true;
        live.last.vsd = time;
        live.scan += 0.55;
      }
      if (time - live.last.hsi >= 1 / 20) {
        drawHSI(hsi.ctx, fm, ac, game);
        hsi.tex.needsUpdate = true;
        live.last.hsi = time;
      }
      if (time - live.last.tews >= 1 / 10) {
        drawTEWS(tews.ctx, fm, ac);
        tews.tex.needsUpdate = true;
        live.last.tews = time;
      }
      if (time - live.last.ufc >= 1 / 4) {
        const ch = 12 + (Math.floor(time / 5) % 8);
        drawUFC(ch, 251 + ((Math.floor(time * 4) % 900) / 1000), (time % 1) < 0.5);
        live.last.ufc = time;
      }
    } catch (e) { /* 계기 갱신 실패는 렌더 유지 */ }
  };
  try {
    const dummyFm = {
      s: { phi: 0, theta: 0, heading: 0, cas: 150, M: 0.45, vs: 0, alpha: 0.16, nz: 1 },
      pos: { y: 3000 }, fuel: 4500, ammo: 940, gearPos: 1, flapPos: 0, sbPos: 0,
      engines: [{ n: 0.8, ab: 0 }, { n: 0.8, ab: 0 }],
      ctl: { pitch: 0, roll: 0, throttle: 0.8 },
    };
    const dummyAc = { stores: { aim9: 4, aim120: 4 }, flares: 30, chaff: 30, weapon: 'GUN', warnings: [], threatDirs: [], lock: null };
    drawVSD(vsd.ctx, dummyFm, dummyAc, null, 0, 0.8); vsd.tex.needsUpdate = true;
    drawHSI(hsi.ctx, dummyFm, dummyAc, null); hsi.tex.needsUpdate = true;
    drawTEWS(tews.ctx, dummyFm, dummyAc); tews.tex.needsUpdate = true;
    drawUFC(12, 251.0, true);
    tick(dummyFm, null, 0);
  } catch (e) { /* 초기 화면 실패는 무시 */ }
  live.tick = tick;
  group.userData.live = live;
}

// ---- 조종석 내부 절차적 텍스처 (가죽 스티플 / 브러시드 알루미늄) ----
// 글레어실드의 단조로운 회색 박스 느낌을 없애기 위한 무광 가죽 요철과 가공 금속 질감.
let _cockpitTexCache = null;
function getCockpitTextures() {
  if (_cockpitTexCache) return _cockpitTexCache;
  const rnd = mulberry32(0x5eeda11);
  const S = 256;
  // 색상: 어두운 차콜 가죽 + 미세 스티플
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d');
  c.fillStyle = '#1a1d21';
  c.fillRect(0, 0, S, S);
  // 높이: 회색 바탕에 요철 알갱이를 찍어 노멀맵으로 변환
  const hv = document.createElement('canvas');
  hv.width = hv.height = S;
  const hc = hv.getContext('2d');
  hc.fillStyle = '#808080';
  hc.fillRect(0, 0, S, S);
  for (let i = 0; i < 8200; i++) {
    const x = rnd() * S, y = rnd() * S, r = 0.55 + rnd() * 1.45;
    const tone = 14 + Math.floor(rnd() * 26);
    c.fillStyle = 'rgba(' + (tone + 6) + ',' + (tone + 8) + ',' + (tone + 10) + ',' + (0.08 + rnd() * 0.20) + ')';
    c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
    const g = 116 + Math.floor((rnd() - 0.5) * 96);
    hc.fillStyle = 'rgb(' + g + ',' + g + ',' + g + ')';
    hc.beginPath(); hc.arc(x, y, r, 0, Math.PI * 2); hc.fill();
  }
  // 가죽 이음선 두 줄 (박음질 느낌)
  for (const yy of [62, 194]) {
    c.strokeStyle = 'rgba(7,8,10,0.62)';
    c.lineWidth = 2.4;
    c.beginPath(); c.moveTo(0, yy); c.lineTo(S, yy); c.stroke();
    c.strokeStyle = 'rgba(120,126,132,0.16)';
    c.lineWidth = 1;
    c.beginPath(); c.moveTo(0, yy + 2.5); c.lineTo(S, yy + 2.5); c.stroke();
    hc.strokeStyle = 'rgb(56,56,56)';
    hc.lineWidth = 2.4;
    hc.beginPath(); hc.moveTo(0, yy); hc.lineTo(S, yy); hc.stroke();
  }
  const map = new THREE.CanvasTexture(cv);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(4, 2);
  map.anisotropy = 4;
  const normal = new THREE.CanvasTexture(heightToNormal(hv, 2.6));
  normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  normal.repeat.set(4, 2);
  normal.anisotropy = 4;
  // 브러시드 알루미늄: 미세 연마선
  const A = 128;
  const acv = document.createElement('canvas');
  acv.width = acv.height = A;
  const ac = acv.getContext('2d');
  ac.fillStyle = '#9aa1a7';
  ac.fillRect(0, 0, A, A);
  for (let i = 0; i < 760; i++) {
    const y = rnd() * A;
    const v = 96 + Math.floor(rnd() * 88);
    ac.strokeStyle = 'rgba(' + v + ',' + (v + 4) + ',' + (v + 8) + ',' + (0.05 + rnd() * 0.17) + ')';
    ac.lineWidth = 0.5 + rnd() * 1.1;
    ac.beginPath();
    ac.moveTo(0, y);
    ac.lineTo(A, y + (rnd() - 0.5) * 2);
    ac.stroke();
  }
  const aluMap = new THREE.CanvasTexture(acv);
  aluMap.colorSpace = THREE.SRGBColorSpace;
  aluMap.wrapS = aluMap.wrapT = THREE.RepeatWrapping;
  aluMap.repeat.set(1, 6);
  aluMap.anisotropy = 4;
  _cockpitTexCache = { leatherMap: map, leatherNormal: normal, aluMap };
  return _cockpitTexCache;
}

// ---- 조종석 내부 공용 (절차/GLB 공용)
// C: 공력좌표(전방 x, 우측 y, 위 z) -> three 로컬 변환, eyeC: 같은 좌표계의 조종사 눈 위치.
// 실측 기준: 캐노피 유리 개구부 z=-5.65..-3.05, 유리 정점 y=1.419(중심 z=-5.10),
// z=-4.50 에서 1.305, z=-4.10 에서 1.218, z=-3.50 에서 1.098 (glb 정점 직접 측정값).
function addCockpitInterior(group, C, gearMat, eyeC) {
  const emis = 0x050607;
  const E = (eyeC && isFinite(eyeC.x) && isFinite(eyeC.z)) ? eyeC : new THREE.Vector3(5.07, 0, 1.00);
  // 눈 기준 배치 헬퍼: 전방 f, 우측 r, 위 u (미터)
  const at = (f, r, u) => C(E.x + f, E.y + r, E.z + u);
  // 군용 무광 차콜 계기판. 반사를 억제해 어두운 조종석 느낌 유지
  const cpMat = new THREE.MeshStandardMaterial({ color: 0x14171b, roughness: 0.94, metalness: 0.0, emissive: emis, envMapIntensity: 0.22 });
  const cpLight = new THREE.MeshStandardMaterial({ color: 0x1b1f24, roughness: 0.88, metalness: 0.0, emissive: emis, envMapIntensity: 0.25 });
  const metal = new THREE.MeshStandardMaterial({ color: 0x2b3036, roughness: 0.42, metalness: 0.62, emissive: 0x020304, envMapIntensity: 0.5 });
  try { registerEnvMaterial(cpMat, 0.22); registerEnvMaterial(cpLight, 0.25); registerEnvMaterial(metal, 0.5); } catch (e) { /* 환경 등록 실패 무시 */ }
  const put = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.castShadow = m.receiveShadow = true; group.add(m); return m; };
  const rbox = (w, h, d, r = 0.02) => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, 0.45 * Math.min(w, h, d)));
  // 내부 마감재: 무광 가죽(요철 노멀) / 어두운 격벽 / 브러시드 알루미늄 / 경고등 베젤
  const ctex = getCockpitTextures();
  const leather = new THREE.MeshStandardMaterial({
    map: ctex.leatherMap, normalMap: ctex.leatherNormal,
    normalScale: new THREE.Vector2(0.55, 0.55),
    color: 0xffffff, roughness: 0.95, metalness: 0.02, emissive: 0x060708, envMapIntensity: 0.20,
  });
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x0f1215, roughness: 0.97, metalness: 0.0,
    normalMap: ctex.leatherNormal, normalScale: new THREE.Vector2(0.30, 0.30),
    emissive: 0x020304, envMapIntensity: 0.12, side: THREE.DoubleSide,
  });
  const alu = new THREE.MeshStandardMaterial({
    map: ctex.aluMap, color: 0xffffff, roughness: 0.32, metalness: 0.86, envMapIntensity: 0.72,
  });
  const blackMat = new THREE.MeshStandardMaterial({ color: 0x090b0d, roughness: 1.0, metalness: 0.0, envMapIntensity: 0.08 });
  try {
    registerEnvMaterial(leather, 0.20);
    registerEnvMaterial(wallMat, 0.12);
    registerEnvMaterial(alu, 0.72);
  } catch (e) { /* 환경 등록 실패 무시 */ }
  // 두 점을 잇는 얇은 금속 지주 (허드 마운트 등)
  const rodBetween = (parent, p0, p1, radius, mat) => {
    const dir = new THREE.Vector3().subVectors(p1, p0);
    const len = Math.max(dir.length(), 0.001);
    const m = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 8), mat);
    m.position.copy(p0).addScaledVector(dir, 0.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  };
  // 조종석 바닥판 (발밑 덮개, 눈 아래 0.86m)
  const floorPan = put(rbox(1.00, 0.05, 2.30, 0.02), cpMat);
  floorPan.position.copy(at(-0.05, 0, -0.86));
  // ================= 물샐틈없는 조종석 통 (Watertight Cockpit Tub) =================
  // 눈 기준 로컬 좌표(x=우, y=위, z=뒤)로 묶어 측벽/격벽/레일을 서로 겹치게 붙인다.
  // 좌우 측벽은 바닥(up=-0.86)에서 캐노피 레일(up=-0.175)까지 연속이며,
  // 상단 폭은 캐노피 유리 안쪽 여유(|x|<=0.44)를 넘지 않는다.
  const tub = new THREE.Group();
  tub.position.copy(at(0, 0, 0));
  tub.userData.eyeCheck = false;
  group.add(tub);
  const TUB_FRONT = 0.655, TUB_REAR = -0.55;
  const TUB_LEN = TUB_FRONT - TUB_REAR;
  // (r,u) 단면: 안쪽 면을 따라 내려간 뒤 바깥 면으로 되돌아오는 얇은 곡면 벽
  const WALL_PROFILE = [
    [0.425, -0.178], [0.430, -0.260], [0.438, -0.380], [0.445, -0.500],
    [0.452, -0.620], [0.460, -0.740], [0.468, -0.820], [0.472, -0.852],
    [0.484, -0.852], [0.480, -0.820], [0.472, -0.740], [0.464, -0.620],
    [0.457, -0.500], [0.450, -0.380], [0.442, -0.260], [0.437, -0.178],
  ];
  for (const sgn of [-1, 1]) {
    const sh = new THREE.Shape();
    WALL_PROFILE.forEach((p, i) => {
      const x = p[0] * sgn, y = p[1];
      if (i) sh.lineTo(x, y); else sh.moveTo(x, y);
    });
    sh.closePath();
    const wg = new THREE.ExtrudeGeometry(sh, { depth: TUB_LEN, bevelEnabled: false, steps: 1, curveSegments: 1 });
    wg.translate(0, 0, -TUB_FRONT);
    const wm = new THREE.Mesh(wg, wallMat);
    wm.castShadow = wm.receiveShadow = true;
    wm.userData.eyeCheck = false;
    tub.add(wm);
    // 측벽 상단 캡 (레일 아래를 막는 수평 띠)
    const capStrip = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.014, 1.22), cpLight);
    capStrip.position.set(sgn * 0.430, -0.172, -0.010);
    capStrip.castShadow = capStrip.receiveShadow = true;
    tub.add(capStrip);
    // 측벽 가로 보강 이음새
    for (const st of [ { u: -0.455, r: 0.4435 }, { u: -0.680, r: 0.4575 } ]) {
      const seam = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.008, 1.18), cpLight);
      seam.position.set(sgn * (st.r - 0.004), st.u, -0.010);
      seam.castShadow = seam.receiveShadow = true;
      tub.add(seam);
    }
    // 바닥 세로 배수/케이블 덕트 (발밑 디테일)
    if (sgn > 0) {
      for (const bx of [-0.175, 0.175]) {
        const strip = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.005, 0.95), blackMat);
        strip.position.set(bx, -0.8335, -0.230);
        tub.add(strip);
      }
    }
  }
  // 전방 격벽: 발밑(f=0.65)을 막고 위쪽은 글레어실드 아래로 겹친다 (아래는 넓고 위는 실 폭 안쪽)
  {
    const fwd = new THREE.Group();
    fwd.position.set(0, -0.520, -0.635);
    const fsh = new THREE.Shape();
    fsh.moveTo(-0.490, -0.360);
    fsh.lineTo(0.490, -0.360);
    fsh.lineTo(0.468, 0.360);
    fsh.lineTo(-0.468, 0.360);
    fsh.closePath();
    const fgeo = new THREE.ExtrudeGeometry(fsh, { depth: 0.045, bevelEnabled: false, steps: 1, curveSegments: 1 });
    fgeo.translate(0, 0, -0.0225);
    const plate = new THREE.Mesh(fgeo, wallMat);
    plate.castShadow = plate.receiveShadow = true;
    plate.userData.eyeCheck = false;
    fwd.add(plate);
    for (const ry of [-0.190, 0.070, 0.280]) {
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.930, 0.020, 0.014), cpLight);
      rib.position.set(0, ry, 0.028);
      rib.castShadow = rib.receiveShadow = true;
      fwd.add(rib);
    }
    const duct = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.017, 0.62, 8), cpLight);
    duct.position.set(0.30, 0.02, 0.024);
    duct.rotation.z = Math.PI / 2;
    fwd.add(duct);
    // 페달 장착 브래킷
    for (const sgn of [-1, 1]) {
      const brk = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.045, 0.030), metal);
      brk.position.set(sgn * 0.13, -0.165, 0.034);
      fwd.add(brk);
    }
    tub.add(fwd);
  }
  // 후방 격벽: 등받이 뒤를 막아 뒤쪽 하부로 하늘이 새지 않게 한다 (아래는 넓고 위는 유리 폭 안쪽)
  {
    const rsh = new THREE.Shape();
    rsh.moveTo(-0.490, -0.430);
    rsh.lineTo(0.490, -0.430);
    rsh.lineTo(0.435, 0.430);
    rsh.lineTo(-0.435, 0.430);
    rsh.closePath();
    const rgeo = new THREE.ExtrudeGeometry(rsh, { depth: 0.045, bevelEnabled: false, steps: 1, curveSegments: 1 });
    rgeo.translate(0, 0, -0.0225);
    const rear = new THREE.Mesh(rgeo, wallMat);
    rear.position.set(0, -0.430, 0.550);
    rear.castShadow = rear.receiveShadow = true;
    rear.userData.eyeCheck = false;
    tub.add(rear);
    const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.865, 0.026, 0.075), cpLight);
    topRail.position.set(0, 0.012, 0.545);
    topRail.castShadow = topRail.receiveShadow = true;
    tub.add(topRail);
    // 정비 접근 패널과 나사 4개
    const access = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.22, 0.008), cpLight);
    access.position.set(0.10, -0.44, 0.525);
    tub.add(access);
    for (const [ax, ay] of [[-0.12, 0.085], [0.12, 0.085], [-0.12, -0.085], [0.12, -0.085]]) {
      const bolt = new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.006, 8), alu);
      bolt.position.set(0.10 + ax, -0.44 + ay, 0.520);
      bolt.rotation.x = Math.PI / 2;
      tub.add(bolt);
    }
  }
  // 글레어실드 아래 스커트: 글레어실드 뒷면과 계기판 상단 사이의 하늘 비침을 막는다
  {
    const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.940, 0.022, 0.200), wallMat);
    skirt.position.set(0, -0.166, -0.523);
    skirt.rotation.x = -0.412;
    skirt.castShadow = skirt.receiveShadow = true;
    skirt.userData.eyeCheck = false;
    tub.add(skirt);
    // 계기판 좌우와 측벽 사이 마감 페어링
    for (const sgn of [-1, 1]) {
      const cheek = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.520, 0.130), cpMat);
      cheek.position.set(sgn * 0.432, -0.360, -0.460);
      cheek.castShadow = cheek.receiveShadow = true;
      tub.add(cheek);
    }
  }
  // ---- 캐노피 레일: 글레어실드와 같은 높이(up=-0.175)로 내리고 앞끝을 페어링으로 접합 ----
  {
    const boltGeo = new THREE.CylinderGeometry(0.0042, 0.0042, 0.0045, 8);
    const bolts = new THREE.InstancedMesh(boltGeo, alu, 18);
    const dm = new THREE.Object3D();
    let bi = 0;
    for (const sgn of [-1, 1]) {
      const rail = new THREE.Mesh(rbox(0.048, 0.036, 1.160, 0.012), cpLight);
      rail.position.set(sgn * 0.404, -0.176, 0.000);
      rail.castShadow = rail.receiveShadow = true;
      tub.add(rail);
      const insert = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.004, 1.140), alu);
      insert.position.set(sgn * 0.404, -0.156, 0.000);
      insert.castShadow = insert.receiveShadow = true;
      tub.add(insert);
      const seal = new THREE.Mesh(new THREE.BoxGeometry(0.052, 0.012, 1.150), blackMat);
      seal.position.set(sgn * 0.404, -0.196, 0.000);
      tub.add(seal);
      // 앞끝 페어링: 레일이 글레어실드 좌우 볼(cheek)과 자연스럽게 만난다
      const fair = new THREE.Mesh(rbox(0.090, 0.064, 0.210, 0.022), cpLight);
      fair.position.set(sgn * 0.428, -0.180, -0.560);
      fair.rotation.y = sgn * 0.045;
      fair.castShadow = fair.receiveShadow = true;
      tub.add(fair);
      const pad = new THREE.Mesh(rbox(0.070, 0.010, 0.180, 0.008), leather);
      pad.position.set(sgn * 0.428, -0.146, -0.560);
      pad.castShadow = pad.receiveShadow = true;
      tub.add(pad);
      // 뒤끝 마감 캡
      const endCap = new THREE.Mesh(rbox(0.056, 0.046, 0.070, 0.012), cpLight);
      endCap.position.set(sgn * 0.404, -0.178, 0.585);
      endCap.castShadow = endCap.receiveShadow = true;
      tub.add(endCap);
      for (let k = 0; k < 9; k++) {
        dm.position.set(sgn * 0.404, -0.1535, -0.520 + k * 0.130);
        dm.rotation.set(0, 0, 0);
        dm.updateMatrix();
        bolts.setMatrixAt(bi++, dm.matrix);
      }
    }
    bolts.instanceMatrix.needsUpdate = true;
    tub.add(bolts);
  }
  // ---- 계기판: 판면은 조종사 쪽으로 15도 젖힌 좌표계로 묶는다 ----
  const FACE_TILT = -0.26;
  const face = new THREE.Group();
  face.position.copy(at(0.46, 0, -0.375));
  face.rotation.x = FACE_TILT;
  group.add(face);
  const fPut = (geo, mat, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; face.add(m); return m; };
  // 판 본체 (앞면이 판면과 일치하도록 뒤로 6cm)
  fPut(rbox(0.84, 0.52, 0.062, 0.014), cpMat, 0, 0, -0.031);
  // ---- 계기판 디테일: 서브패널 이음새·주변 볼트·마스터 암/기어/비상 투하 ----
  {
    // 분할 서브패널 이음새
    for (const sx of [-0.245, 0.245]) {
      const seam = new THREE.Mesh(new THREE.BoxGeometry(0.0045, 0.500, 0.004), blackMat);
      seam.position.set(sx, 0, 0.0012);
      face.add(seam);
    }
    for (const [sy, w] of [[0.238, 0.800], [-0.112, 0.800], [-0.252, 0.520]]) {
      const seam = new THREE.Mesh(new THREE.BoxGeometry(w, 0.0035, 0.004), blackMat);
      seam.position.set(0, sy, 0.0012);
      face.add(seam);
    }
    // 판 주변 고정 볼트
    const boltGeo = new THREE.CylinderGeometry(0.0034, 0.0034, 0.004, 8);
    const boltMesh = new THREE.InstancedMesh(boltGeo, alu, 32);
    const dm = new THREE.Object3D();
    let bi = 0;
    for (let i = 0; i < 9; i++) {
      const yy = -0.240 + i * 0.060;
      for (const sx of [-0.405, 0.405]) {
        dm.position.set(sx, yy, 0.0035);
        dm.rotation.set(Math.PI / 2, 0, 0);
        dm.updateMatrix();
        boltMesh.setMatrixAt(bi++, dm.matrix);
      }
    }
    for (let i = 0; i < 7; i++) {
      const xx = -0.390 + i * 0.130;
      for (const sy of [-0.252, 0.252]) {
        dm.position.set(xx, sy, 0.0035);
        dm.rotation.set(Math.PI / 2, 0, 0);
        dm.updateMatrix();
        boltMesh.setMatrixAt(bi++, dm.matrix);
      }
    }
    boltMesh.instanceMatrix.needsUpdate = true;
    boltMesh.userData.eyeCheck = false;
    face.add(boltMesh);
    // 좌측 마스터 암 토글 (붉은 안전 가드)
    fPut(rbox(0.060, 0.046, 0.012, 0.005), metal, -0.325, -0.178, 0.006);
    const guardMat = new THREE.MeshStandardMaterial({ color: 0x8c211a, roughness: 0.48, metalness: 0.18, emissive: 0x160300, envMapIntensity: 0.4 });
    for (const gx of [-0.019, 0.019]) {
      fPut(new THREE.BoxGeometry(0.006, 0.038, 0.006), guardMat, -0.325 + gx, -0.163, 0.019);
    }
    fPut(new THREE.BoxGeometry(0.044, 0.006, 0.006), guardMat, -0.325, -0.142, 0.019);
    const toggle = fPut(new THREE.CylinderGeometry(0.004, 0.004, 0.030, 8), alu, -0.325, -0.170, 0.020);
    toggle.rotation.x = 0.45;
    fPut(new THREE.SphereGeometry(0.0062, 10, 8), metal, -0.325, -0.1555, 0.0265);
    const armLab = new THREE.Mesh(
      new THREE.PlaneGeometry(0.104, 0.014),
      new THREE.MeshBasicMaterial({ map: textTexture([{ text: 'MASTER ARM', font: 'bold 20px Arial' }], 256, 32, '#ffc07a'), transparent: true, toneMapped: false, depthWrite: false })
    );
    armLab.position.set(-0.325, -0.215, 0.0105);
    face.add(armLab);
    // 좌측 랜딩기어 레버 (바퀴 노브)
    fPut(rbox(0.052, 0.058, 0.014, 0.005), metal, -0.185, -0.178, 0.006);
    const gearPivot = new THREE.Group();
    gearPivot.position.set(-0.185, -0.176, 0.014);
    gearPivot.rotation.x = 0.55;
    face.add(gearPivot);
    const gearStalk = new THREE.Mesh(new THREE.CylinderGeometry(0.0035, 0.0045, 0.068, 8), alu);
    gearStalk.position.y = 0.034;
    gearStalk.castShadow = true;
    gearPivot.add(gearStalk);
    const gearWheelMat = new THREE.MeshStandardMaterial({ color: 0x24282c, roughness: 0.55, metalness: 0.25, envMapIntensity: 0.4 });
    const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.014, 0.0032, 6, 16), gearWheelMat);
    wheel.position.y = 0.070;
    wheel.rotation.x = Math.PI / 2;
    wheel.castShadow = true;
    gearPivot.add(wheel);
    for (let k = 0; k < 3; k++) {
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.0025, 0.004), alu);
      spoke.position.y = 0.070;
      spoke.rotation.y = k * Math.PI / 3;
      gearPivot.add(spoke);
    }
    const gearHub = new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.008, 10), alu);
    gearHub.position.y = 0.070;
    gearPivot.add(gearHub);
    const gearLab = new THREE.Mesh(
      new THREE.PlaneGeometry(0.070, 0.014),
      new THREE.MeshBasicMaterial({ map: textTexture([{ text: 'GEAR', font: 'bold 20px Arial' }], 128, 32, '#ffc07a'), transparent: true, toneMapped: false, depthWrite: false })
    );
    gearLab.position.set(-0.185, -0.215, 0.0105);
    face.add(gearLab);
    // 우측 비상 투하 버튼 (보호 링)
    const jettBase = fPut(new THREE.CylinderGeometry(0.021, 0.022, 0.010, 14), metal, 0.325, -0.180, 0.006);
    jettBase.rotation.x = Math.PI / 2;
    const jettBtn = fPut(new THREE.CylinderGeometry(0.013, 0.013, 0.009, 14), new THREE.MeshStandardMaterial({ color: 0xa3251c, roughness: 0.45, metalness: 0.2, emissive: 0x2a0502, envMapIntensity: 0.4 }), 0.325, -0.180, 0.015);
    jettBtn.rotation.x = Math.PI / 2;
    const jettRing = fPut(new THREE.TorusGeometry(0.0175, 0.0030, 6, 18), new THREE.MeshStandardMaterial({ color: 0x6e1a14, roughness: 0.55, metalness: 0.2 }), 0.325, -0.180, 0.014);
    const jettLab = new THREE.Mesh(
      new THREE.PlaneGeometry(0.094, 0.014),
      new THREE.MeshBasicMaterial({ map: textTexture([{ text: 'EMER JETT', font: 'bold 20px Arial' }], 256, 32, '#ffc07a'), transparent: true, toneMapped: false, depthWrite: false })
    );
    jettLab.position.set(0.325, -0.215, 0.0105);
    face.add(jettLab);
    // 우측 백라이트 계기판 문자 (은은한 녹색)
    fPut(rbox(0.112, 0.112, 0.008, 0.004), blackMat, 0.330, -0.055, 0.004);
    const bl = new THREE.Mesh(
      new THREE.PlaneGeometry(0.100, 0.100),
      new THREE.MeshBasicMaterial({ map: textTexture([{ text: 'HYD' }, { text: 'FUEL' }, { text: 'CANOPY' }], 128, 128, '#79e8a8', 'bold 20px monospace'), transparent: true, opacity: 0.9, toneMapped: false, depthWrite: false })
    );
    bl.position.set(0.330, -0.055, 0.0095);
    face.add(bl);
  }
  // ---- 글레어실드: 다단 경사 브로우 + 가죽 스티플 + 매립형 허드 콜리메이터 ----
  const coam = new THREE.Group();
  coam.position.copy(at(0.56, 0, -0.175));
  coam.rotation.x = 0.04;
  group.add(coam);
  {
    const addCoam = (mesh) => { mesh.castShadow = true; mesh.receiveShadow = true; coam.add(mesh); return mesh; };
    // 본체: 단조로운 회색 박스 대신 무광 가죽 요철면
    addCoam(new THREE.Mesh(rbox(0.940, 0.055, 0.245, 0.020), leather));
    // 다단 경사 브로우 (뒤 경고등 단 -> 가운데 단 -> 앞 경사 턱)
    const rearTier = addCoam(new THREE.Mesh(rbox(0.900, 0.011, 0.070, 0.006), leather));
    rearTier.position.set(0, 0.0300, 0.082);
    const midTier = addCoam(new THREE.Mesh(rbox(0.930, 0.007, 0.062, 0.004), leather));
    midTier.position.set(0, 0.0295, 0.018);
    const frontLip = addCoam(new THREE.Mesh(rbox(0.950, 0.012, 0.080, 0.006), leather));
    frontLip.position.set(0, 0.0245, -0.090);
    frontLip.rotation.x = -0.10;
    // 앞쪽 아래 무광 금속 턱
    const lip = addCoam(new THREE.Mesh(rbox(0.860, 0.014, 0.044, 0.006), metal));
    lip.position.set(0, -0.012, -0.124);
    // 좌우 제상 통풍구 (defroster louver)
    for (const sgn of [-1, 1]) {
      const housing = addCoam(new THREE.Mesh(rbox(0.100, 0.006, 0.046, 0.003), blackMat));
      housing.position.set(sgn * 0.398, 0.0325, -0.086);
      housing.rotation.x = -0.10;
      for (let k = 0; k < 4; k++) {
        const blade = addCoam(new THREE.Mesh(new THREE.BoxGeometry(0.088, 0.0035, 0.006), metal));
        blade.position.set(sgn * 0.398, 0.0370, -0.101 + k * 0.011);
        blade.rotation.x = 0.62;
      }
    }
    // 고정 볼트 (뒤쪽 경고등 단에만 배치해 통풍구와 겹치지 않게 한다)
    for (const [bx, bz] of [[-0.435, 0.070], [0.435, 0.070], [-0.435, 0.108], [0.435, 0.108], [-0.300, 0.118], [0.300, 0.118]]) {
      const bolt = addCoam(new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.006, 8), alu));
      bolt.position.set(bx, 0.0385, bz);
    }
    // 허드 투사 하우징 (글레어실드 중앙에 매립)
    const hudBase = addCoam(new THREE.Mesh(rbox(0.190, 0.036, 0.135, 0.012), cpMat));
    hudBase.position.set(0, 0.039, -0.050);
    const hudNose = addCoam(new THREE.Mesh(rbox(0.170, 0.024, 0.050, 0.008), cpMat));
    hudNose.position.set(0, 0.052, -0.112);
    hudNose.rotation.x = 0.35;
    // 원형 광학 콜리메이터 렌즈 (청록 반사 코팅)
    const lensMat = new THREE.MeshPhysicalMaterial({
      color: 0x0d3a38, roughness: 0.06, metalness: 0.55,
      clearcoat: 1.0, clearcoatRoughness: 0.04,
      iridescence: 0.85, iridescenceIOR: 1.85, iridescenceThicknessRange: [120, 520],
      emissive: 0x0b6f63, emissiveIntensity: 0.30, envMapIntensity: 1.6,
    });
    try { registerEnvMaterial(lensMat, 1.6); } catch (e) { /* 환경 등록 실패 무시 */ }
    const lens = addCoam(new THREE.Mesh(new THREE.CylinderGeometry(0.029, 0.031, 0.012, 28), lensMat));
    lens.position.set(0, 0.0605, -0.045);
    lens.rotation.x = 0.95;
    const lensRing = addCoam(new THREE.Mesh(new THREE.TorusGeometry(0.0315, 0.0040, 8, 28), alu));
    lensRing.position.set(0, 0.0643, -0.0394);
    lensRing.rotation.x = -0.62;
    const lensGlow = addCoam(new THREE.Mesh(new THREE.CircleGeometry(0.025, 24), new THREE.MeshBasicMaterial({ color: 0x2affd0, transparent: true, opacity: 0.20, toneMapped: false, depthWrite: false, side: THREE.DoubleSide })));
    lensGlow.position.set(0, 0.0645, -0.0392);
    lensGlow.rotation.x = -0.62;
    // 결상 유리 2장 (세계 기준 약 7도 젖힘, 눈 높이 부근)
    for (let gi = 0; gi < 2; gi++) {
      const glass = new THREE.Mesh(
        new THREE.PlaneGeometry(0.150, 0.130),
        new THREE.MeshPhysicalMaterial({ color: 0x2a4a3a, transparent: true, opacity: 0.062 - gi * 0.020, emissive: 0x7dffb0, emissiveIntensity: 0.16 * (gi === 0 ? 1 : 0.55), roughness: 0.05, metalness: 0.0, clearcoat: 1.0, clearcoatRoughness: 0.04, side: THREE.DoubleSide, depthWrite: false })
      );
      glass.position.set(0, 0.195 + gi * 0.006, -0.048 - gi * 0.014);
      glass.rotation.x = -0.24 - gi * 0.02;
      glass.userData.eyeCheck = false;
      coam.add(glass);
    }
    // 상단 슬림 프레임과 결상유리 좌우 알루미늄 지주 (중앙 조준원 바깥쪽)
    const topBar = addCoam(new THREE.Mesh(rbox(0.176, 0.007, 0.013, 0.003), alu));
    topBar.position.set(0, 0.260, -0.0645);
    topBar.rotation.x = -0.24;
    const botBar = addCoam(new THREE.Mesh(rbox(0.176, 0.007, 0.013, 0.003), alu));
    botBar.position.set(0, 0.132, -0.0325);
    botBar.rotation.x = -0.24;
    for (const sgn of [-1, 1]) {
      rodBetween(coam, new THREE.Vector3(sgn * 0.084, 0.057, -0.0325), new THREE.Vector3(sgn * 0.084, 0.260, -0.0645), 0.0028, alu);
      const bracket = addCoam(new THREE.Mesh(rbox(0.016, 0.010, 0.022, 0.003), metal));
      bracket.position.set(sgn * 0.084, 0.056, -0.0320);
    }
  }
  // ---- 옆 콘솔: 측벽 안쪽에 밀착시켜 벽과의 틈을 없앤다 ----
  for (const sgn of [-1, 1]) {
    const cons = put(rbox(0.190, 0.145, 1.020, 0.030), cpLight);
    cons.position.copy(at(0.10, sgn * 0.350, -0.662));
    // 측벽 쪽 마감 레일 (콘솔과 측벽 사이를 메우는 띠)
    const edge = put(rbox(0.026, 0.170, 1.040, 0.008), metal);
    edge.position.copy(at(0.10, sgn * 0.444, -0.660));
    const innerTrim = put(new THREE.BoxGeometry(0.014, 0.010, 1.000), metal);
    innerTrim.position.copy(at(0.10, sgn * 0.257, -0.586));
    // 콘솔 상판 스위치 뭉치 (스로틀 쿼드런트 뒤쪽에 2열로 배치)
    for (let bi = 0; bi < 8; bi++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.014, 0.030), new THREE.MeshStandardMaterial({ color: bi % 3 ? 0x1d3a22 : 0x3a2a12, roughness: 0.7 }));
      b.position.copy(at(-0.100 - (bi % 4) * 0.080, sgn * (bi < 4 ? 0.300 : 0.400), -0.5835));
      b.castShadow = b.receiveShadow = true;
      group.add(b);
    }
    const lab = new THREE.Mesh(
      new THREE.PlaneGeometry(0.170, 0.034),
      new THREE.MeshBasicMaterial({ map: textTexture([{ text: 'FUEL  ENG  HYD  IFF', font: 'bold 24px Arial' }], 512, 48, '#9aa2a8'), transparent: true, toneMapped: false, depthWrite: false })
    );
    lab.position.copy(at(0.485, sgn * 0.350, -0.5870));
    lab.rotation.x = -Math.PI / 2;
    lab.rotation.z = sgn > 0 ? 0 : Math.PI;
    group.add(lab);
  }
  // ---- 에이시즈 2 사출좌석 (등받이·머리받침·낙하산팩·레일) ----
  // 유리 안쪽 여유(정점 측정): 머리받침 윗면 y=1.19, z=-4.45 유리면 약 1.28 -> 여유 약 9.1cm
  // 노랑 손잡이 윗면 y=1.171, z=-4.53 유리면 약 1.31 -> 여유 약 13.8cm
  {
    const seatMat = new THREE.MeshStandardMaterial({ color: 0x2a3126, roughness: 0.92, metalness: 0.05 });
    const pan = put(rbox(0.46, 0.10, 0.48, 0.03), seatMat);
    pan.position.copy(at(-0.02, 0, -0.64));
    const back = put(rbox(0.44, 0.52, 0.10, 0.03), seatMat);
    back.position.copy(at(-0.31, 0, -0.33));
    back.rotation.x = 0.12;
    const headrest = put(rbox(0.28, 0.30, 0.15, 0.04), cpMat);
    headrest.position.copy(at(-0.30, 0, -0.08));
    // 노랑검정 손잡이 (머리받침 앞면 위쪽에 붙임)
    {
      const hcv = document.createElement('canvas');
      hcv.width = 64; hcv.height = 16;
      const hc = hcv.getContext('2d');
      hc.fillStyle = '#d6b23a'; hc.fillRect(0, 0, 64, 16);
      hc.fillStyle = '#141414';
      for (let sI = 0; sI < 4; sI++) hc.fillRect(sI * 16 + 4, 0, 8, 16);
      const htx = new THREE.CanvasTexture(hcv);
      htx.colorSpace = THREE.SRGBColorSpace;
      const handle = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.045, 0.05), new THREE.MeshStandardMaterial({ color: 0xffffff, map: htx, roughness: 0.55 }));
      handle.position.copy(at(-0.225, 0, 0.028));
      group.add(handle);
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.20, 8), metal);
      bar.position.copy(at(-0.212, 0, 0.032));
      bar.rotation.z = Math.PI / 2;
      group.add(bar);
    }
    // 낙하산 팩과 어깨끈
    const pack = put(rbox(0.40, 0.34, 0.13, 0.03), seatMat);
    pack.position.copy(at(-0.42, 0, -0.34));
    const harnessMat = new THREE.MeshStandardMaterial({ color: 0x4a4436, roughness: 0.85 });
    for (const sgn of [-1, 1]) {
      const strap = put(new THREE.BoxGeometry(0.07, 0.02, 0.42), harnessMat);
      strap.position.copy(at(-0.18, sgn * 0.13, -0.22));
      strap.rotation.x = -0.18;
    }
    // 사출 레일 두 줄
    for (const sgn of [-1, 1]) {
      const railBar = put(new THREE.BoxGeometry(0.04, 0.04, 0.92), gearMat);
      railBar.position.copy(at(-0.36, sgn * 0.20, -0.30));
      railBar.rotation.x = 0.10;
    }
  }
  // 발판 (러더 페달) - 전방 격벽 안쪽으로 넣어 격벽을 뚫지 않게 한다
  for (const sgn of [-1, 1]) {
    const pedal = put(rbox(0.110, 0.155, 0.028, 0.010), cpLight);
    pedal.position.copy(at(0.585, sgn * 0.130, -0.715));
    pedal.rotation.x = 0.35;
    const pad = put(rbox(0.092, 0.115, 0.008, 0.006), blackMat);
    pad.position.copy(at(0.573, sgn * 0.130, -0.716));
    pad.rotation.x = 0.35;
    const link = put(new THREE.CylinderGeometry(0.008, 0.008, 0.070, 8), metal);
    link.position.copy(at(0.612, sgn * 0.130, -0.742));
    link.rotation.x = 0.75;
  }
  // ---- 실시간 계기 묶음 연결 ----
  try { buildLiveCockpit(group, C, E, face, coam); } catch (e) { /* 실시간 연결 실패는 정적 표시 유지 */ }
  // 1인칭 검증 예외: 계기판 판면과 글레어 후드는 시야 아래쪽에 설계상 자리한 부품이므로 제외한다
  try {
    face.traverse(o => { o.userData.eyeCheck = false; });
    coam.traverse(o => { o.userData.eyeCheck = false; });
    tub.traverse(o => { o.userData.eyeCheck = false; });
  } catch (e) { /* 검증 예외 설정 실패는 무시 */ }
}

function buildGLBF15({ paint = 'usaf', cockpit = true } = {}) {
  const root = new THREE.Group();
  const M = getPaintMats(paint);
  const model = F15_CACHE.scene.clone(true);
  root.add(model);
  const N = (n) => model.getObjectByName(NODE[n] || n);
  const roleMat = { skin: M.skin, dark: M.dark, glass: M.glass, cockpit: M.cockpit, gear: M.gear, tire: M.tire, nozzle: M.nozzle };
  const matToRole = new Map();
  const applyRole = (o, extra) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const mapped = mats.map(m => {
      let role = MAT_ROLE[(m && m.name || '').trim()];
      if (!role && m && matToRole.has(m)) role = matToRole.get(m);
      if (!role) return null;
      const dst = (extra && extra[role]) || roleMat[role] || null;
      if (dst) matToRole.set(dst, role);
      return dst;
    });
    if (mapped.every(Boolean)) o.material = Array.isArray(o.material) ? mapped : mapped[0];
  };
  model.traverse(o => {
    applyRole(o);
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const isGlass = mats.includes(M.glass) || mats.includes(M.glassHud);
    o.castShadow = o.receiveShadow = !isGlass;
    if (isGlass) o.renderOrder = 2;
  });
  // 캐노피: 유리는 어두운 금빛 반사 유리, 프레임은 동체색
  { const cn = model.getObjectByName(NODE.canopy); if (cn) cn.traverse(o => applyRole(o, { glass: M.glass, dark: M.skin })); }
  // 조종석 HUD 유리: 옅은 발광 느낌
  { const ck = model.getObjectByName(NODE.cockpit); if (ck) ck.traverse(o => applyRole(o, { glass: M.glassHud })); }
  // 이름 모르는 작은 노드(피토·안테나·기관포 개구 등): 블렌더 기본 재질이면 skin으로 (깨짐 방지)
  {
    const known = new Set([...Object.values(roleMat), M.glassHud]);
    const isDefaultMat = (m) => {
      const nm = (m && m.name || '').trim();
      return !nm || nm === 'Principled BSDF' || /^Material(\.|$)/.test(nm);
    };
    model.traverse(o => {
      if (!o.isMesh) return;
      if (Array.isArray(o.material)) {
        let ch = false;
        const arr = o.material.map(m => {
          const f = (m && !known.has(m) && isDefaultMat(m)) ? M.skin : m;
          if (f !== m) ch = true;
          return f;
        });
        if (ch) o.material = arr;
      } else if (o.material && !known.has(o.material) && isDefaultMat(o.material)) {
        o.material = M.skin;
      }
    });
  }
  // 1인칭에서 숨길 유리 메쉬 목록 (프레임은 남김)
  const glassMeshes = [];
  model.traverse(o => {
    if (!o.isMesh) return;
    const ms = Array.isArray(o.material) ? o.material : [o.material];
    if (ms.some(m => m && m.transparent)) glassMeshes.push(o);
  });
  const NP = (n) => { const o = N(n); if (!o && !buildGLBF15._warned) console.warn('[기체] GLB 노드 없음:', NODE[n] || n); return o; };
  const surfaces = { stabR: NP('stabR'), stabL: NP('stabL'), ailR: NP('ailR'), ailL: NP('ailL'), flapR: NP('flapR'), flapL: NP('flapL'), rudR: NP('rudR'), rudL: NP('rudL') };
  buildGLBF15._warned = true;
  const sb = NP('speedbrake');
  const canopy = NP('canopy');
  // 조종석 (game.js 가 cockpitGroup.visible 을 토글하므로 래퍼 유지)
  const cockpitGroup = new THREE.Group();
  cockpitGroup.visible = false;
  const cockpitNode = NP('cockpit');
  // 지엘비 조종석 껍데기(욕조·옆 콘솔·캐노피 실)는 3인칭에서도 보여야 구멍이 생기지 않으므로
  // cockpitGroup 에 넣지 않고 모델 쪽에 그대로 둔다. 1인칭 전용 소품만 cockpitGroup 에 담는다.
  // 조종석 내부: 공용 내부를 눈 위치 기준으로 배치한다
  if (cockpit) {
    try {
      const eyeY = 1.12, eyeZ = -4.75;
      const src = cockpitNode || model.getObjectByName(NODE.canopy) || model;
      const box = meshWorldBox(src);
      const cxB = isFinite(box.min.x + box.max.x) ? (box.min.x + box.max.x) / 2 : 0;
      let zG = isFinite(box.min.z) ? box.min.z + 0.15 : eyeZ - 1.05;
      if (!(zG < eyeZ - 0.5)) zG = eyeZ - 1.05;
      const dG = Math.max(0.6, eyeZ - zG);
      const yTopReq = eyeY - 0.287 * dG;   // 투영식 y_top=eye-0.287d -> 글레어실드 윗변 화면 y 약 460
      const dyQ = (yTopReq - 0.15) - 0.635;
      const dxQ = -zG - 5.82;
      const Q = (x, y, z) => new THREE.Vector3(y + cxB, z + dyQ, -(x + dxQ));
      // 같은 변환에서의 눈 위치: Q(눈) 이 세계 눈 좌표 (0, 1.12, -4.75) 와 일치하도록 역산
      const eyeC = new THREE.Vector3(-eyeZ - dxQ, -cxB, eyeY - dyQ);
      addCockpitInterior(cockpitGroup, Q, M.gear, eyeC);
    } catch (e) { console.warn('[기체] GLB 조종석 내부 배치 실패:', e && e.message ? e.message : e); }
  }
  root.add(cockpitGroup);
  // 외부용 조종석 내부 (3인칭 전용)
  // 캐노피 유리 윗면 정점 측정값: z=-4.80 1.363 / z=-4.50 1.305 / z=-4.10 1.218 / z=-3.50 1.098
  // 머리받침·헬멧·손잡이 윗면을 유리에서 8~12cm 아래로 내려 유리를 뚫지 않게 한다
  const pilotGroup = new THREE.Group();
  root.add(pilotGroup);
  if (cockpit) {
    try {
      const eyeY = 1.12, eyeZ = -4.75;
      const src = cockpitNode || model.getObjectByName(NODE.canopy) || model;
      const box = meshWorldBox(src);
      const cxB = isFinite(box.min.x + box.max.x) ? (box.min.x + box.max.x) / 2 : 0;
      const add = (geo, mat, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; pilotGroup.add(m); return m; };
      // 조종석 바닥 (유리 아래를 막는 어두운 판, 실 아래에 깔림)
      add(new THREE.BoxGeometry(0.94, 0.05, 2.00), M.cockpit, cxB, 0.42, -4.62);
      // 계기판 덮개와 글레어실드 (3인칭에서 계기판 자리가 뚫려 보이지 않게 막는 판)
      add(new THREE.BoxGeometry(0.86, 0.36, 0.22), M.cockpit, cxB, 0.64, -5.14);
      const shieldY = add(new THREE.BoxGeometry(0.90, 0.06, 0.20), M.cockpit, cxB, 0.845, -5.26);
      shieldY.rotation.x = 0.22;
      // 사출좌석: 팬·등받이·머리받침 (윗면 y=1.165, z=-4.35 유리면 약 1.259 -> 여유 약 9.4cm)
      add(new THREE.BoxGeometry(0.46, 0.10, 0.50), M.cockpit, cxB, 0.55, -4.65);
      const seatBack = add(new THREE.BoxGeometry(0.44, 0.52, 0.10), M.cockpit, cxB, 0.86, -4.40);
      seatBack.rotation.x = 0.12;
      add(new THREE.BoxGeometry(0.28, 0.30, 0.15), M.cockpit, cxB, 1.015, -4.35);
      // 노란 손잡이 (머리받침 앞면 위쪽, 윗면 y=1.1225)
      const handleMat = new THREE.MeshStandardMaterial({ color: 0xd6b23a, roughness: 0.55, metalness: 0.05 });
      add(new THREE.BoxGeometry(0.11, 0.045, 0.060), handleMat, cxB, 1.100, -4.410);
      // 낙하산 팩과 하네스
      add(new THREE.BoxGeometry(0.40, 0.36, 0.12), M.cockpit, cxB, 0.80, -4.24);
      const harnessMat = new THREE.MeshStandardMaterial({ color: 0x4a4436, roughness: 0.85 });
      for (const sgn of [-1, 1]) {
        const strap = add(new THREE.BoxGeometry(0.07, 0.02, 0.40), harnessMat, cxB + sgn * 0.12, 0.93, -4.52);
        strap.rotation.x = -0.30;
      }
      // 조종사: 헬멧·바이저·산소마스크·비행복·팔 (스틱과 스로틀을 잡은 자세)
      const helmetMat = new THREE.MeshPhysicalMaterial({ color: 0xe2e2da, roughness: 0.35, metalness: 0.05, clearcoat: 0.6, clearcoatRoughness: 0.3, envMapIntensity: 0.8 });
      const visorHouseMat = new THREE.MeshStandardMaterial({ color: 0x2a2e33, roughness: 0.6, metalness: 0.3 });
      const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x1a2028, roughness: 0.05, metalness: 0.1, clearcoat: 1.0, clearcoatRoughness: 0.05, transparent: true, opacity: 0.92, envMapIntensity: 1.4 });
      const suitMat = new THREE.MeshStandardMaterial({ color: 0x5a6248, roughness: 0.85, metalness: 0 });
      const gSuitMat = new THREE.MeshStandardMaterial({ color: 0x4c523e, roughness: 0.9, metalness: 0 });
      // 헬멧 윗면 y=1.225, z=-4.66 유리면 약 1.322 -> 여유 약 9.7cm
      add(new THREE.SphereGeometry(0.145, 20, 14), helmetMat, cxB, 1.080, -4.66);
      add(new THREE.BoxGeometry(0.16, 0.05, 0.10), visorHouseMat, cxB, 1.140, -4.60);
      const visor = add(new THREE.SphereGeometry(0.140, 20, 14, -Math.PI / 2.6, Math.PI / 1.3, Math.PI / 3.4, Math.PI / 4), visorMat, cxB, 1.080, -4.66);
      visor.rotation.y = -Math.PI / 2;
      const mask = add(new THREE.BoxGeometry(0.11, 0.10, 0.09), new THREE.MeshStandardMaterial({ color: 0x2e3336, roughness: 0.7 }), cxB, 0.995, -4.53);
      mask.rotation.x = 0.15;
      {
        const hosePts = [new THREE.Vector3(cxB, 0.97, -4.50), new THREE.Vector3(cxB + 0.07, 0.90, -4.40), new THREE.Vector3(cxB + 0.04, 0.84, -4.26)];
        const hoseCurve = new THREE.CatmullRomCurve3(hosePts);
        const hose = new THREE.Mesh(new THREE.TubeGeometry(hoseCurve, 12, 0.026, 8, false), new THREE.MeshStandardMaterial({ color: 0x3a3d38, roughness: 0.8 }));
        hose.castShadow = true;
        pilotGroup.add(hose);
      }
      // 상체 (어깨 윗면 y=1.02, z=-4.50 유리 1.305 -> 여유 28cm)
      const torso = add(new THREE.BoxGeometry(0.44, 0.28, 0.26), suitMat, cxB, 0.88, -4.50);
      torso.rotation.x = -0.06;
      for (const sgn of [-1, 1]) {
        const gLeg = add(new THREE.BoxGeometry(0.15, 0.15, 0.40), gSuitMat, cxB + sgn * 0.12, 0.58, -4.72);
        gLeg.rotation.x = 0.06;
        // 오른팔은 스틱, 왼팔은 스로틀 쪽으로 뻗는다
        const upper = new THREE.Vector3(cxB + sgn * 0.21, 0.96, -4.56);
        const lower = sgn > 0
          ? new THREE.Vector3(cxB + 0.05, 0.87, -5.03)
          : new THREE.Vector3(cxB - 0.33, 0.71, -5.07);
        const dir = lower.clone().sub(upper);
        const armLen = Math.max(dir.length(), 0.001);
        const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, armLen, 4, 8), suitMat);
        arm.position.copy(upper).addScaledVector(dir, 0.5);
        arm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
        arm.castShadow = true;
        pilotGroup.add(arm);
      }
    } catch (e) { console.warn('[기체] GLB 외부 조종석 배치 실패:', e && e.message ? e.message : e); }
  }
  pilotGroup.traverse(o => { if (o.isMesh) o.userData.lodDetail = true; });
  // 무장 (파일런·동체 표면에 밀착, 레이캐스트로 반매립 위치 계산)
  // 배열 순서는 game.js AIM9_ST·AIM120_ST와 1:1 대응 (i번 메쉬가 i번 스테이션, 발사 때 사라지는 위치 일치)
  const H = F15_CACHE.hard;
  root.updateMatrixWorld(true);
  const aim9 = [], aim120 = [];
  {
    // 날개끝 발사대가 없으므로 주날개 파일런 옆면에 발사 레일을 붙이고 미사일을 레일에 맞춤
    const railMat = new THREE.MeshStandardMaterial({ color: 0x3c4147, roughness: 0.55, metalness: 0.4 });
    for (const rd of [{ px: H.pylonL.x, py: H.pylonL.y, pz: H.pylonL.z }, { px: H.pylonR.x, py: H.pylonR.y, pz: H.pylonR.z }]) {
      for (const side of [-1, 1]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.10, 2.35), railMat);
        rail.position.set(rd.px + side * 0.22, rd.py - 0.42, rd.pz + 0.1);
        rail.castShadow = rail.receiveShadow = true;
        rail.userData.lodDetail = true;
        root.add(rail);
        const shoeF = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.06, 0.18), railMat);
        shoeF.position.set(rd.px + side * 0.22, rd.py - 0.35, rd.pz - 0.75);
        root.add(shoeF);
        const shoeR = shoeF.clone();
        shoeR.position.set(rd.px + side * 0.22, rd.py - 0.35, rd.pz + 0.85);
        root.add(shoeR);
      }
    }
    // AIM-9X: 좌안쪽(ST0)·우안쪽(ST1)·좌바깥(ST2)·우바깥(ST3), 레일 아래에 밀착
    const spots9 = [
      { x: H.pylonL.x + 0.22, y: H.pylonL.y - 0.55, z: H.pylonL.z + 0.1 },
      { x: H.pylonR.x - 0.22, y: H.pylonR.y - 0.55, z: H.pylonR.z + 0.1 },
      { x: H.pylonL.x - 0.22, y: H.pylonL.y - 0.55, z: H.pylonL.z + 0.1 },
      { x: H.pylonR.x + 0.22, y: H.pylonR.y - 0.55, z: H.pylonR.z + 0.1 },
    ];
    for (const sp of spots9) {
      const m = makeMissileMesh('AIM-9X', undefined);
      m.position.set(sp.x, sp.y, sp.z);
      root.add(m);
      aim9.push(m);
    }
  }
  {
    // 동체 아래 AIM-120C x4: 흡입구 덕트 박스 기준 (덕트 아랫면에 윗면 반매립 0.05)
    // x = 덕트 폭 안쪽/바깥쪽 1/4, 앞끝 s≥7.5·중앙 s 8.5~12.5 (s = 노즈 기점, 노즈 z는 동체 박스에서 측정)
    const LM = 3.65, LR = 0.089; // AIM-120C 길이·반경 (makeMissileMesh와 동일)
    let fusMinZ = -10.05;
    try { const f = N('fuselage'); if (f) fusMinZ = meshWorldBox(f).min.z; } catch (e) { /* 폴백값 유지 */ }
    const noseMinZ = fusMinZ + 7.5;
    const cz = Math.min(Math.max(noseMinZ + LM / 2, fusMinZ + 8.5), fusMinZ + 12.5);
    // 앞줄·뒷줄 Z (ST 앞뒤 간격 4.8과 같은 간격으로 벌림, 앞 2발은 앞줄·뒤 2발은 뒷줄)
    const czF = cz - 2.4, czR = cz + 2.4;
    const spots = [];
    for (const key of ['intakeL', 'intakeR']) {
      let nd = null;
      try { nd = N(key); } catch (e) { nd = null; }
      if (!nd) continue;
      const b = meshWorldBox(nd);
      const w = b.max.x - b.min.x;
      if (!(w > 0)) continue;
      for (const fx of [0.25, 0.75]) spots.push({ x: b.min.x + w * fx, y: b.min.y + 0.05 - LR });
    }
    if (spots.length !== 4) {
      // 노드 없음: 기존 고정 배치 폴백 (동체 표면 레이캐스트)
      // 고정 좌표는 앞우·앞좌·뒤우·뒤좌 순이므로 ST 순서(앞좌·앞우·뒤좌·뒤우)로 뒤집어 담기
      spots.length = 0;
      const fuse = N('fuselage');
      const rc = new THREE.Raycaster();
      const dn = new THREE.Vector3(0, -1, 0);
      const raw = [];
      for (const [x, z] of [[1.42, -2.2], [-1.42, -2.2], [1.42, 2.6], [-1.42, 2.6]]) {
        let y = -0.82;
        if (fuse) {
          rc.set(new THREE.Vector3(x, 3, z), dn);
          const hits = rc.intersectObject(fuse, true);
          if (hits.length) {
            let minY = Infinity;
            for (const h of hits) minY = Math.min(minY, h.point.y);
            y = minY - 0.03;
          }
        }
        raw.push({ x, y, z });
      }
      // 앞좌(ST0)·앞우(ST1)·뒤좌(ST2)·뒤우(ST3)
      spots.push(raw[1], raw[0], raw[3], raw[2]);
    } else {
      // 덕트 4점(좌25·좌75·우25·우75)을 ST 순서로 재배열: 앞좌·앞우·뒤좌·뒤우 (가운데 둘을 앞줄로)
      const ordered = [spots[1], spots[2], spots[0], spots[3]];
      ordered[0].z = czF; ordered[1].z = czF;
      ordered[2].z = czR; ordered[3].z = czR;
      spots.length = 0;
      spots.push(...ordered);
    }
    for (const s of spots) {
      const m = makeMissileMesh('AIM-120C', undefined);
      m.position.set(s.x, s.y, s.z !== undefined ? s.z : cz);
      root.add(m);
      aim120.push(m);
    }
  }
  // 랜딩기어 (GLB 노드 그대로 사용, 피벗 = 힌지)
  const gears = [{ pivot: NP('gearN') }, { pivot: NP('gearL') }, { pivot: NP('gearR') }].filter(g => g.pivot);
  // 단일 원뿔 해석적 플룸 (원뿔 1개 + 셰이더 안 7단계 방출 적분)
  const flames = [];
  for (const key of ['exitL', 'exitR']) {
    const g = new THREE.Group();
    g.position.copy(H[key]);
    const mat = flameMaterial();
    const geo = new THREE.CylinderGeometry(0.46, 0.09, 1, 20, 8, true);
    geo.translate(0, -0.5, 0);
    geo.rotateX(-Math.PI / 2);
    ensureAoAttr(geo, 1);
    const outerF = new THREE.Mesh(geo, mat);
    g.add(outerF);
    g.visible = false;
    root.add(g);
    flames.push({ g, mat, outerF, innerF: outerF, coreF: outerF, mesh: outerF });
  }
  // 애프터버너 점광원 (꼬리 과조명 막기 위해 상한 6 준수)
  let abLightCd = 6;
  try { if (EMISSIVE && EMISSIVE.abLightCd !== undefined) abLightCd = EMISSIVE.abLightCd; } catch (e) { /* 기본값 유지 */ }
  if (!(abLightCd > 0)) abLightCd = 6;
  if (abLightCd > 6) abLightCd = 6;
  const abLight = new THREE.PointLight(0xff9a4a, 0, 26, 2);
  try {
    abLight.position.set((H.exitL.x + H.exitR.x) / 2, 0, Math.max(H.exitL.z, H.exitR.z) + 2.2);
  } catch { abLight.position.set(0, 0, 9.5); }
  root.add(abLight);
  // 항법등·충돌방지등 (GLB 하드포인트)
  const glowTex = glowTexture();
  const mkLight = (color, p, size) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }));
    sp.scale.setScalar(size);
    sp.position.copy(p);
    root.add(sp);
    return sp;
  };
  const navL = mkLight(0xff2020, H.navL, 0.3);
  const navR = mkLight(0x20ff40, H.navR, 0.3);
  const navTail = mkLight(0xffffff, H.tail, 0.25);
  const strobes = [mkLight(0xffffff, H.navL, 0.55), mkLight(0xffffff, H.navR, 0.55)];
  const beaconTop = mkLight(0xff3020, H.beaconTop, 0.35);
  const beaconBelly = mkLight(0xff3020, H.beaconBelly, 0.35);
  // 노즐 발광판 (AB 때만 켬) + 터키 페더 개폐용 스케일
  const nozzles = [];
  // 노즐 안쪽 그을림 덮개 (GLB 금속 안쪽면의 하늘 반사를 가림, 출구에서 앞으로 1.5)
  const sleeveGeo = new THREE.CylinderGeometry(0.46, 0.40, 1.5, 20, 1, true);
  sleeveGeo.rotateX(Math.PI / 2);
  for (const key of ['nozzleL', 'nozzleR']) {
    const nz = NP(key);
    if (!nz) continue;
    const exit = key === 'nozzleL' ? H.exitL : H.exitR;
    const glow = new THREE.Mesh(new THREE.CircleGeometry(0.4, 24), new THREE.MeshBasicMaterial({ color: 0xff8a3a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.position.set(exit.x, exit.y, exit.z - 0.35);
    root.add(glow);
    const sleeve = new THREE.Mesh(sleeveGeo, M.nozzleIn);
    sleeve.position.set(exit.x, exit.y, exit.z - 0.85);
    sleeve.userData.lodDetail = true;
    root.add(sleeve);
    const cap = new THREE.Mesh(new THREE.CircleGeometry(0.40, 20), M.nozzleIn);
    cap.position.set(exit.x, exit.y, exit.z - 1.58);
    cap.userData.lodDetail = true;
    root.add(cap);
    nozzles.push({ group: nz, glow, sleeve, cap });
  }
  // 외부 디테일 + 노즐 안쪽 보강 (피토·받음각 날개·안테나·브레이크 로드·덕트·터빈)
  let partsLandingLamp = null;
  let partsLandingMat = null;
  {
    const extMat = M.dark;
    const putExt = (geo, x, y, z) => {
      ensureAoAttr(geo, 1);
      const m = new THREE.Mesh(geo, extMat);
      m.position.set(x, y, z);
      m.castShadow = m.receiveShadow = true;
      m.userData.lodDetail = true;
      root.add(m);
      return m;
    };
    // 기수 피토관 + 받음각 베인 (노즈 왼쪽 아래)
    putExt(new THREE.CylinderGeometry(0.012, 0.018, 0.6, 6), 0.12, -0.15, -9.6).rotation.x = Math.PI / 2 - 0.05;
    const aoaVane = putExt(new THREE.BoxGeometry(0.02, 0.10, 0.10), -0.30, -0.10, -8.9);
    aoaVane.rotation.z = 0.3;
    // 블레이드 안테나 (위 2·아래 1) + 꼬리 끝 채찍
    putExt(new THREE.BoxGeometry(0.06, 0.30, 0.28), 0, 0.95, 1.2);
    putExt(new THREE.BoxGeometry(0.06, 0.26, 0.24), 0, 0.85, -3.0);
    putExt(new THREE.BoxGeometry(0.06, 0.26, 0.24), 0, -0.90, -1.0);
    putExt(new THREE.CylinderGeometry(0.008, 0.012, 0.5, 6), 0, 0.05, 9.0).rotation.x = Math.PI / 2;
    // 에어브레이크 힌지 + 작동 로드
    for (const sgn of [-1, 1]) {
      const hinge = putExt(new THREE.CylinderGeometry(0.035, 0.035, 0.5, 8), 0, 0.72, 2.0 + sgn * 0.4);
      hinge.rotation.z = Math.PI / 2;
      const rod = putExt(new THREE.CylinderGeometry(0.018, 0.018, 0.55, 6), sgn * 0.25, 0.55, 2.1);
      rod.rotation.x = 0.5;
    }
    // 전륜 착륙등 + 유도등 (기수 기어 다리 앞)
    const landMat = new THREE.MeshStandardMaterial({ color: 0xf5f2e8, emissive: 0xfff2cc, emissiveIntensity: 0.0, roughness: 0.3 });
    const landLamp = new THREE.Mesh(new THREE.SphereGeometry(0.06, 10, 8), landMat);
    landLamp.position.set(0, -0.55, -7.6);
    root.add(landLamp);
    partsLandingLamp = landLamp;
    partsLandingMat = landMat;
    // 흡입구 안쪽 덕트 + 경계층 분리판 (어두운 그라데이션)
    for (const sgn of [-1, 1]) {
      const duct = new THREE.Mesh(new THREE.CylinderGeometry(0.52, 0.58, 2.2, 16, 1, true), M.nozzleIn);
      duct.position.set(sgn * 1.36, -0.05, -3.2);
      duct.rotation.x = Math.PI / 2;
      duct.userData.lodDetail = true;
      root.add(duct);
      const splitter = putExt(new THREE.BoxGeometry(0.03, 0.9, 2.2), sgn * 0.92, -0.05, -3.4);
      splitter.castShadow = false;
    }
    // 노즐 안쪽 터빈 + 화염 안정기 링 + 터키 페더 15장
    for (const key of ['nozzleL', 'nozzleR']) {
      const exit = key === 'nozzleL' ? H.exitL : H.exitR;
      const turbTex = makeTurbineTexture();
      const turb = new THREE.Mesh(new THREE.CircleGeometry(0.36, 24), new THREE.MeshStandardMaterial({ map: turbTex, roughness: 0.5, metalness: 0.7 }));
      turb.position.set(exit.x, exit.y, exit.z - 1.35);
      turb.rotation.y = Math.PI;
      turb.userData.lodDetail = true;
      root.add(turb);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.025, 8, 24), M.nozzle);
      ring.position.set(exit.x, exit.y, exit.z - 1.0);
      ring.userData.lodDetail = true;
      root.add(ring);
      for (let fi = 0; fi < 15; fi++) {
        const a = (fi / 15) * Math.PI * 2;
        const feather = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.06, 0.55), M.nozzle);
        feather.position.set(exit.x + Math.cos(a) * 0.46, exit.y + Math.sin(a) * 0.46, exit.z - 0.25);
        feather.rotation.z = a;
        feather.rotation.y = -0.10;
        feather.userData.lodDetail = true;
        root.add(feather);
      }
    }
    // 캐노피 안쪽 은은한 반사층 (1인칭에서도 프레임이 보이도록 바깥 유리와 분리)
    try {
      const cnNode = model.getObjectByName(NODE.canopy);
      if (cnNode) {
        const inner = new THREE.Mesh(new THREE.SphereGeometry(0.98, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshPhysicalMaterial({ color: 0xf4f2ea, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.03, clearcoat: 1.0, envMapIntensity: 0.6, side: THREE.DoubleSide, depthWrite: false }));
        inner.scale.set(0.60, 0.75, 1.95);
        inner.position.set(0, 1.05, -4.55);
        inner.renderOrder = 3;
        root.add(inner);
      }
    } catch (e) { /* 반사층 실패는 무시 */ }
  }
  // 저시인성 마킹 (조명 받는 재질 + 곡면 밀착 투영)
  const slimeMats = [];
  {
    const aggrTail = paint === 'aggressor';
    const lowGrey = aggrTail ? '#6a5a4a' : '#565e66';
    const tailTex = textTexture(aggrTail
      ? [{ text: '65 AGRS', font: 'bold 44px Arial' }]
      : [{ text: 'EG', font: 'bold 64px Arial' }, { text: '33FW 84-0010', font: 'bold 24px Arial' }], 256, 200, lowGrey);
    const bars = starBarsTexture();
    const markMat = (map) => new THREE.MeshStandardMaterial({ map, transparent: true, roughness: 0.55, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, depthWrite: false, envMapIntensity: 0.5 });
    const fuseMesh = N('fuselage') || model;
    const putMark = (map, pos, rotY, size) => {
      let geo = null;
      try {
        const ori = new THREE.Euler(0, rotY, 0);
        const sz = new THREE.Vector3(size[0], size[1], 0.5);
        geo = new DecalGeometry(fuseMesh, pos, ori, sz);
      } catch (e) { geo = null; }
      if (!geo) geo = new THREE.PlaneGeometry(size[0], size[1]);
      const m = new THREE.Mesh(geo, markMat(map));
      if (!geo.isDecalGeometry && geo.type === 'PlaneGeometry') {
        m.position.copy(pos);
        m.rotation.y = rotY;
      }
      m.userData.lodDetail = true;
      m.renderOrder = 1;
      root.add(m);
      return m;
    };
    for (const sgn of [-1, 1]) {
      const rotY = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      putMark(tailTex, new THREE.Vector3(sgn * 1.45, 2.0, 6.95), rotY, [1.5, 1.15]);
      putMark(bars, new THREE.Vector3(sgn * 1.63, 0.1, -0.6), rotY, [1.7, 0.85]);
      putMark(textTexture([{ text: 'U.S. AIR FORCE', font: 'bold 40px Arial' }], 512, 64, lowGrey), new THREE.Vector3(sgn * 1.57, -0.15, -2.6), rotY, [1.6, 0.32]);
      putMark(textTexture([{ text: 'RESCUE', font: 'bold 34px Arial' }], 256, 64, lowGrey), new THREE.Vector3(sgn * 0.85, 0.25, -5.2), rotY, [0.55, 0.22]);
      putMark(textTexture([{ text: 'NO STEP', font: 'bold 30px Arial' }], 256, 64, lowGrey), new THREE.Vector3(sgn * 2.1, 0.55, 0.2), rotY, [0.7, 0.18]);
      putMark(textTexture([{ text: 'DANGER', font: 'bold 30px Arial' }], 256, 64, lowGrey), new THREE.Vector3(sgn * 1.45, -0.35, -3.4), rotY, [0.6, 0.18]);
    }
    for (const sgn of [-1, 1]) {
      const sm = new THREE.MeshStandardMaterial({ color: 0x6a7256, roughness: 0.6, metalness: 0.0, emissive: 0xcfe08a, emissiveIntensity: 0.0, polygonOffset: true, polygonOffsetFactor: -2 });
      slimeMats.push(sm);
      const slime = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.08), sm);
      slime.position.set(sgn * 1.63, 0.45, 1.5);
      slime.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      slime.userData.lodDetail = true;
      root.add(slime);
    }
  }
  const parts = { surfaces, sb, canopy, pilotGroup, cockpitGroup, aim9, aim120, gears, flames, nozzles, navL, navR, navTail, strobes, beaconTop, beaconBelly, abLight, slimes: slimeMats, _lodFar: false };
  // 거리 기반 디테일 조절 (1.5km 밖은 작은 부속 숨김 + 그림자 끔, 상태 바뀔 때만 순회)
  const applyLod = (camPos) => {
    let far = false;
    if (camPos && isFinite(camPos.x + camPos.y + camPos.z)) {
      const dx = root.position.x - camPos.x, dy = root.position.y - camPos.y, dz = root.position.z - camPos.z;
      far = (dx * dx + dy * dy + dz * dz) > 1500 * 1500;
    }
    if (far === parts._lodFar) return far;
    parts._lodFar = far;
    root.traverse(o => {
      if (!o.isMesh) return;
      if (far) {
        if (o.userData._cs === undefined) o.userData._cs = o.castShadow;
        o.castShadow = false;
        if (o.userData.lodDetail) o.visible = false;
      } else {
        if (o.userData._cs !== undefined) o.castShadow = o.userData._cs;
        if (o.userData.lodDetail) o.visible = true;
      }
    });
    return far;
  };
  const D = Math.PI / 180;
  function update(fm, time, opts = {}) {
    const s = fm.surf;
    // 1인칭에서는 유리만 숨기고 프레임과 보는뼈는 남김 (시야 가림 없음)
    const hideGlass = cockpitGroup.visible;
    for (let gi = 0; gi < glassMeshes.length; gi++) glassMeshes[gi].visible = !hideGlass;
    if (canopy) canopy.visible = true;
    const setRot = (pivot, ang) => { if (pivot) pivot.rotation.x = ang; };
    setRot(surfaces.stabR, -(s.de + 0.45 * s.da));
    setRot(surfaces.stabL, -(s.de - 0.45 * s.da));
    setRot(surfaces.ailR, -s.da);
    setRot(surfaces.ailL, s.da);
    setRot(surfaces.flapR, fm.flapPos * 30 * D);
    setRot(surfaces.flapL, fm.flapPos * 30 * D);
    if (surfaces.rudR) surfaces.rudR.rotation.y = s.dr;
    if (surfaces.rudL) surfaces.rudL.rotation.y = s.dr;
    if (sb) sb.rotation.x = -fm.sbPos * 45 * D;
    for (let i = 0; i < gears.length; i++) {
      const gg = gears[i];
      if (!gg || !gg.pivot) continue;
      gg.pivot.rotation.x = (1 - fm.gearPos) * (Math.PI / 2);
      gg.pivot.visible = fm.gearPos > 0.02;
    }
    for (let i = 0; i < 2; i++) {
      const en = fm.engines ? fm.engines[i] : { ab: 0, n: 0, nozzle: 0.5 };
      const f = flames[i], nz = nozzles[i];
      const ab = en.ab || 0;
      if (f) {
        f.g.visible = ab > 0.02;
        if (f.g.visible) {
          const flick = 1 + 0.07 * Math.sin(time * 47 + i * 2) + 0.03 * Math.sin(time * 89 + i * 5);
          const len = (1.2 + 6.8 * ab) * flick;
          f.outerF.scale.set(0.85 + 0.2 * ab, 0.85 + 0.2 * ab, len);
          if (f.mat.uniforms.uTime) f.mat.uniforms.uTime.value = time;
          if (f.mat.uniforms.uIntensity) f.mat.uniforms.uIntensity.value = 0.5 + 0.95 * ab;
          if (f.mat.uniforms.uThrottle) f.mat.uniforms.uThrottle.value = clamp(ab, 0.05, 1);
          if (f.mat.uniforms.uLen) f.mat.uniforms.uLen.value = len;
        }
      }
      if (nz) {
        nz.glow.material.opacity = clamp((ab - 0.02) * 1.6, 0, 1);
        const open = 1 + (en.nozzle || 0) * 0.12;
        nz.group.scale.set(open, open, 1);
      }
    }
    {
      const e0 = fm.engines && fm.engines[0] ? (fm.engines[0].ab || 0) : 0;
      const e1 = fm.engines && fm.engines[1] ? (fm.engines[1].ab || 0) : 0;
      const abMax = clamp(Math.max(e0, e1), 0, 1);
      abLight.intensity = Math.min(abLightCd * abMax, abLightCd);
      abLight.visible = abMax > 0.02;
    }
    // 카메라가 없으면 기존처럼 전부 표시 (멀면 저장소·조종사·데칼·슬리브 숨김)
    const camPos = (opts && opts.camPos) || (_lodCamValid ? _lodCam : null);
    const wasFar = parts._lodFar;
    const far = applyLod(camPos);
    if (opts.stores) {
      parts._lastStores = { aim9: opts.stores.aim9, aim120: opts.stores.aim120 };
      for (let i = 0; i < 4; i++) {
        if (aim9[i]) aim9[i].visible = !far && i < opts.stores.aim9;
        if (aim120[i]) aim120[i].visible = !far && i < opts.stores.aim120;
      }
    } else if (far) {
      for (let i = 0; i < 4; i++) { if (aim9[i]) aim9[i].visible = false; if (aim120[i]) aim120[i].visible = false; }
    } else if (wasFar) {
      // 복귀 때 장착 정보가 없어도 마지막 기록으로 미사일 표시 복원 (기록 없으면 전부 표시)
      const ls = parts._lastStores;
      for (let i = 0; i < 4; i++) {
        if (aim9[i]) aim9[i].visible = ls ? i < ls.aim9 : true;
        if (aim120[i]) aim120[i].visible = ls ? i < ls.aim120 : true;
      }
    }
    const cyc = time % 1.4;
    const strobeOn = cyc < 0.05 || (cyc > 0.12 && cyc < 0.17);
    for (const st of strobes) st.visible = strobeOn;
    const beaconOn = (time % 1.0) < 0.5;
    beaconTop.visible = beaconBelly.visible = beaconOn;
    const navOn = opts.lights !== false;
    navL.visible = navR.visible = navTail.visible = navOn;
    for (const sm of slimeMats) sm.emissiveIntensity = navOn ? 0.30 : 0.0;
    if (partsLandingMat) partsLandingMat.emissiveIntensity = (fm.gearPos > 0.5) ? 1.2 : 0.0;
    if (partsLandingLamp) partsLandingLamp.visible = fm.gearPos > 0.5;
    if (parts.cockpitGroup?.visible) parts.cockpitGroup.userData.live?.tick(fm, opts, time);
  }
  // 1인칭 검증: 눈(로컬 0, 1.12, -4.75) 근처 0.3 m 안에 시야 중앙(35도 원뿔)을 가리는 메시 경고
  // (캐노피는 1인칭에서 숨으므로 검사 제외, 조종석 내부+노드는 포함)
  if (cockpit) {
    try {
      const eye = new THREE.Vector3(0, 1.12, -4.75);
      const viewDir = new THREE.Vector3(0, -0.07, -1).normalize();
      root.updateMatrixWorld(true);
      const v = new THREE.Vector3();
      const bad = [];
      cockpitGroup.traverse(o => {
        if (!o.isMesh || !o.geometry) return;
        if (!o.visible) return;
        if (o.userData && o.userData.eyeCheck === false) return; // 설계상 아래 덮개(글레어 껍질) 제외
        const oms = Array.isArray(o.material) ? o.material : [o.material];
        if (oms.some(mm => mm && mm.transparent)) return; // 1인칭에서 숨기는 유리는 검사 제외
        if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
        const s = o.geometry.boundingSphere.clone().applyMatrix4(o.matrixWorld);
        v.copy(s.center).sub(eye);
        const dist = Math.max(0, v.length() - s.radius);
        if (dist > 0.6) return;
        const ang = v.lengthSq() > 1e-9 ? v.clone().normalize().angleTo(viewDir) * 180 / Math.PI : 0;
        const col = o.material && o.material.color ? '#' + o.material.color.getHexString() : '?';
        if (dist < 0.3 && ang < 35) bad.push({ d: +dist.toFixed(2), a: +ang.toFixed(1), info: col });
      });
      if (bad.length) console.warn('[기체] 1인칭 눈앞 장애물', bad);
    } catch (e) { /* 검증 실패는 무시 (렌더에 영향 없음) */ }
  }
  root.userData.update = update;
  root.userData.parts = parts;
  return root;
}

export function buildF15({ paint = 'usaf', cockpit = true } = {}) {
  if (F15_CACHE && F15_CACHE.scene) return buildGLBF15({ paint, cockpit });
  if (!F15_CACHE && !F15_FAILED) console.warn('[기체] GLB 캐시 없음: 절차적 모델로 대체 (preloadF15 호출 필요)');
  return buildProceduralF15({ paint, cockpit });
}

function buildProceduralF15({ paint = 'usaf', cockpit = true } = {}) {
  const root = new THREE.Group();
  const scheme = paint === 'aggressor'
    ? { base: 0xffffff, dark: 0x5d6152, tail: 'AGGRESSOR', num: '' }
    : { base: 0xffffff, dark: 0x39424a, tail: 'EG', num: '84-0010' };
  const skin = getSkinMaps(paint === 'aggressor' ? 21 : 5, paint);
  const nozzleMap = makeNozzleMaps();
  const turbineTex = makeTurbineTexture();
  const M = {
    // 무광 위장도료: 절차적 map + normalMap + roughnessMap + metalnessMap (닫힌 외피는 앞면만)
    body: new THREE.MeshPhysicalMaterial({ color: scheme.base, map: skin.map, normalMap: skin.normalMap, normalScale: new THREE.Vector2(0.35, 0.35), roughnessMap: skin.roughnessMap, metalnessMap: skin.metalnessMap, roughness: 1.0, metalness: 1.0, clearcoat: 0.15, clearcoatRoughness: 0.5, envMapIntensity: 0.9, side: THREE.FrontSide }),
    dark: new THREE.MeshPhysicalMaterial({ color: 0xd6dce2, map: skin.map, normalMap: skin.normalMap, normalScale: new THREE.Vector2(0.35, 0.35), roughnessMap: skin.roughnessMap, metalnessMap: skin.metalnessMap, roughness: 1.0, metalness: 1.0, clearcoat: 0.15, clearcoatRoughness: 0.5, envMapIntensity: 0.9, side: THREE.FrontSide }),
    radome: new THREE.MeshStandardMaterial({ color: 0x8d9297, roughness: 0.72, metalness: 0.05, envMapIntensity: 0.5 }),
    nozzle: new THREE.MeshStandardMaterial({ map: nozzleMap, color: 0xb8b0a6, roughness: 0.3, metalness: 0.85, envMapIntensity: 1.1, side: THREE.DoubleSide }),
    nozzleIn: new THREE.MeshStandardMaterial({ color: 0x201c19, roughness: 0.42, metalness: 0.85, envMapIntensity: 0.7, side: THREE.DoubleSide }),
    inside: new THREE.MeshStandardMaterial({ color: 0x0e1013, roughness: 0.92, metalness: 0.05, side: THREE.DoubleSide }),
    turbine: new THREE.MeshBasicMaterial({ map: turbineTex }),
    glass: makeCanopyGlassMaterial(0.08),
    gear: new THREE.MeshStandardMaterial({ color: 0xd9dbd8, roughness: 0.45, metalness: 0.5 }),
    tire: new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.95 }),
    missile: new THREE.MeshStandardMaterial({ color: 0xdedfdc, roughness: 0.5, metalness: 0.2 }),
    seeker: new THREE.MeshStandardMaterial({ color: 0x223040, roughness: 0.1, metalness: 0.6 }),
    band: new THREE.MeshStandardMaterial({ color: 0x7a4a28, roughness: 0.5 }),
    bandY: new THREE.MeshStandardMaterial({ color: 0xe0b93a, roughness: 0.45 }),
    bandB: new THREE.MeshStandardMaterial({ color: 0x7a4a28, roughness: 0.5 }),
    raceway: new THREE.MeshStandardMaterial({ color: 0xc9cdc9, roughness: 0.55, metalness: 0.25 }),
    stencil: new THREE.MeshStandardMaterial({ color: 0x3a3f42, roughness: 0.6 }),
    pilot: new THREE.MeshStandardMaterial({ color: 0x4b5340, roughness: 0.8 }),
    helmet: new THREE.MeshStandardMaterial({ color: 0xe0e0d8, roughness: 0.4 }),
    slime: new THREE.MeshStandardMaterial({ color: 0x6a7256, roughness: 0.6, emissive: 0xcfe08a, emissiveIntensity: 0.0 }),
  };
  try {
    attachObjSpacePaint(M.body, { paint, role: 'skin' });
    attachObjSpacePaint(M.dark, { paint, role: 'dark' });
  } catch (e) { /* 절차 도장 걸기 실패는 기본 색 유지 */ }
  try {
    const regFn3 = registerEnvMaterial;
    if (typeof regFn3 === 'function') { regFn3(M.body, 1.0); regFn3(M.dark, 1.0); regFn3(M.glass, 1.2); regFn3(M.nozzle, 1.0); }
  } catch (e) { /* 환경 등록 실패는 무시 */ }
  const add = (geo, mat, parent = root) => { ensureAoAttr(geo, 1); const m = new THREE.Mesh(geo, mat); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };

  // ---- 전방 동체 (아래로 약간 처진 오자이브 레이돔)
  add(loft([
    [9.72, 0.012, 0.012, 0.012, -0.3, 2], [9.55, 0.06, 0.055, 0.065, -0.28, 2],
    [9.2, 0.15, 0.14, 0.17, -0.24, 2], [8.8, 0.27, 0.25, 0.3, -0.18, 2],
    [8.3, 0.4, 0.37, 0.43, -0.12, 2.1], [7.8, 0.52, 0.48, 0.55, -0.05, 2.2],
    [7.3, 0.62, 0.56, 0.63, 0.0, 2.4], [7.0, 0.67, 0.6, 0.66, 0.04, 2.6],
  ], 40), M.radome);
  // 피토관 (기수 우측) + 받음각 베인 (기수 좌측)
  const pitot = add(new THREE.CylinderGeometry(0.012, 0.02, 0.85, 6), M.dark);
  pitot.rotation.x = Math.PI / 2 + 0.03;
  pitot.position.copy(P(9.35, 0.17, -0.22));
  const aoa = add(new THREE.BoxGeometry(0.02, 0.12, 0.06), M.dark);
  aoa.position.copy(P(8.6, -0.32, -0.1));
  // ---- 조종석 주변 상부 (캐노피 데크 융기, 아래쪽 볼륨 확대)
  add(loft([
    [7.0, 0.67, 0.6, 0.66, 0.04, 2.6], [6.3, 0.74, 0.66, 0.74, 0.06, 2.8],
    [5.4, 0.8, 0.72, 0.85, 0.02, 3.0], [4.5, 0.86, 0.72, 0.9, 0.0, 3.2],
    [3.6, 0.92, 0.7, 0.94, -0.02, 3.4], [2.6, 0.98, 0.68, 0.96, -0.04, 3.6],
    [1.6, 1.02, 0.66, 0.96, -0.05, 3.7], [0.5, 1.04, 0.64, 0.96, -0.05, 3.8],
  ], 40), M.body);
  // 등뼈 덮개 (캐노피 뒤 볼록한 스파인)
  add(loft([
    [3.4, 0.5, 0.34, 0.1, 0.72, 3], [2.0, 0.62, 0.3, 0.08, 0.7, 3.2],
    [0.0, 0.7, 0.28, 0.06, 0.66, 3.4], [-2.2, 0.68, 0.26, 0.05, 0.62, 3.4], [-4.0, 0.6, 0.24, 0.04, 0.58, 3.2],
  ], 28), M.body);
  // ---- 중앙 동체 (흡입구부터 이어지는 넓고 평평한 리프팅 바디)
  add(loft([
    [4.7, 1.62, 0.5, 0.85, -0.12, 7], [3.2, 1.78, 0.6, 0.92, -0.08, 7],
    [0.5, 1.8, 0.62, 0.92, -0.06, 7], [-2.5, 1.78, 0.6, 0.88, -0.06, 6.5],
    [-5.0, 1.7, 0.56, 0.8, -0.06, 6], [-6.6, 1.52, 0.5, 0.7, -0.06, 5],
    [-7.5, 1.3, 0.44, 0.6, -0.06, 4],
  ], 40), M.body);
  // ---- 동체 측면 콘포멀 라인 (CFT 느낌의 볼록한 측선)
  for (const sgn of [-1, 1]) {
    const cft = add(loft([
      [2.6, 0.28, 0.3, 0.42, -0.28, 3], [1.0, 0.34, 0.36, 0.5, -0.3, 3],
      [-1.5, 0.34, 0.36, 0.5, -0.3, 3], [-4.0, 0.3, 0.32, 0.44, -0.3, 3], [-5.6, 0.2, 0.22, 0.3, -0.28, 3],
    ], 20), M.body);
    cft.position.x = sgn * 1.66;
  }
  // ---- 사각 가변 흡입구 (입구는 조종석 옆 x 4.2, 덕트는 뒤로 동체에 매끈하게 합류)
  const rampTex = makeRampTexture();
  const rampMat = new THREE.MeshStandardMaterial({ map: rampTex, roughness: 0.6, metalness: 0.4, side: THREE.DoubleSide });
  for (const sgn of [-1, 1]) {
    // 경계층 분리판 (동체와 덕트 사이 얇은 판 + 좁은 틈)
    const splitter = add(new THREE.BoxGeometry(0.03, 1.0, 2.6), M.dark);
    splitter.position.copy(P(3.0, sgn * 0.86, -0.1));
    const inlet = add(loft([
      [4.2, 0.44, 0.5, 0.6, -0.15, 8], [3.4, 0.46, 0.54, 0.64, -0.14, 8],
      [2.4, 0.48, 0.56, 0.68, -0.12, 8], [1.4, 0.48, 0.56, 0.7, -0.1, 8],
      [0.8, 0.5, 0.3, 0.7, -0.1, 8],
    ], 24), M.body);
    inlet.position.x = sgn * 1.36;
    // 바깥 윗모서리 둥근 비드 (모서리 각짐 완화)
    const bead = add(new THREE.CylinderGeometry(0.1, 0.1, 2.8, 10), M.body);
    bead.rotation.x = Math.PI / 2;
    bead.position.copy(P(2.8, sgn * 1.7, 0.22));
    // 흡입구 입구 (어두운 개구부, 아래가 앞으로 나온 사선)
    const mouth = new THREE.Mesh(new THREE.PlaneGeometry(0.88, 1.1), M.inside);
    mouth.position.copy(P(4.16, sgn * 1.36, -0.2));
    mouth.rotation.x = 0.25;
    mouth.rotation.y = Math.PI;
    root.add(mouth);
    // 내부 램프 (위 밝은 회색에서 아래 검정으로 짙어지는 경사판)
    const ramp = new THREE.Mesh(new THREE.PlaneGeometry(0.86, 1.0), rampMat);
    ramp.position.copy(P(3.8, sgn * 1.36, 0.28));
    ramp.rotation.x = -Math.PI / 2 + 0.55;
    ramp.rotation.y = Math.PI;
    root.add(ramp);
    // 상단 립 (앞으로 숙인 쐐기, 바깥 모서리가 아래로 기울어짐)
    const lip = add(new THREE.BoxGeometry(0.9, 0.06, 0.95), M.dark);
    lip.position.copy(P(4.3, sgn * 1.36, 0.42));
    lip.rotation.x = -0.15;
    lip.rotation.z = -0.08 * sgn;
    // 하단 립 (앞으로 나온 아랫입술)
    const lipLo = add(new THREE.BoxGeometry(0.95, 0.06, 0.9), M.dark);
    lipLo.position.copy(P(4.32, sgn * 1.36, -0.88));
  }
  // ---- 엔진 나셀 + 터키 페더 노즐 (페탈 디테일 + 어두운 캐비티)
  const nozzles = [];
  for (const sgn of [-1, 1]) {
    const nac = add(new THREE.CylinderGeometry(0.62, 0.64, 3.2, 28, 1, true), M.dark);
    nac.rotation.x = Math.PI / 2;
    nac.position.copy(P(-6.2, sgn * 0.68, -0.06));
    const noz = new THREE.Group();
    noz.position.copy(P(-7.8, sgn * 0.68, -0.06));
    // 노즐 외곽 원뿔면 (앞 넓고 뒤 좁은 수렴형, 티타늄 열변색)
    const cone = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.63, 1.2, 30, 1, true), M.nozzle);
    cone.rotation.x = Math.PI / 2;
    cone.position.z = 0.6;
    cone.castShadow = true;
    noz.add(cone);
    // 터키 페더 이음 15줄 (원뿔면을 따라 길쭉하게 겹친 가는 띠)
    for (let pi = 0; pi < 15; pi++) {
      const a = (pi / 15) * Math.PI * 2;
      const holder = new THREE.Object3D();
      holder.rotation.z = a;
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.055, 1.16), M.nozzle);
      strip.position.set(0.598, 0.028, 0.6);
      strip.rotation.y = -0.067; // 원뿔 수렴각을 따라 기울임
      strip.castShadow = true;
      holder.add(strip);
      noz.add(holder);
    }
    // 내부 어두운 캐비티 + 깊은 터빈면 (뒤에서 봐도 바큇살처럼 보이지 않게)
    const inner = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.54, 1.1, 24, 1, true), M.nozzleIn);
    inner.rotation.x = Math.PI / 2;
    inner.position.z = 0.55;
    inner.userData.lodDetail = true;
    const turb = new THREE.Mesh(new THREE.CircleGeometry(0.48, 24), M.turbine);
    turb.position.z = 0.05;
    const back = new THREE.Mesh(new THREE.CircleGeometry(0.5, 24), new THREE.MeshBasicMaterial({ color: 0x0a0908 }));
    back.position.z = 0.04;
    // 애프터버너 발광판 (MIL 이하에서는 꺼둠, update에서 ab 때만 켬)
    const glow = new THREE.Mesh(new THREE.CircleGeometry(0.4, 24), new THREE.MeshBasicMaterial({ color: 0xff8a3a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.position.z = 0.35;
    noz.add(inner, back, turb, glow);
    root.add(noz);
    nozzles.push({ group: noz, inner, glow });
  }
  // 테일 붐 (미익 장착부)
  for (const sgn of [-1, 1]) {
    const boom = add(new THREE.BoxGeometry(0.32, 0.5, 4.8), M.body);
    boom.position.copy(P(-6.6, sgn * 1.62, -0.08));
  }
  // 테일콘 + 감속산 + 어레스팅 후크
  add(loft([
    [-6.6, 1.0, 0.4, 0.5, -0.05, 4], [-7.6, 0.72, 0.34, 0.42, -0.06, 4], [-8.3, 0.4, 0.24, 0.3, -0.06, 3.5],
  ], 24), M.body);
  const hook = add(new THREE.BoxGeometry(0.08, 0.1, 1.4), M.dark);
  hook.position.copy(P(-7.6, 0, -0.62));
  hook.rotation.z = 0.12;

  // ---- 주익 (대형 하이마운트 클립드 델타, 끝단 클립)
  const dih = -Math.tan(1 * Math.PI / 180);
  const wingSpec = (sgn) => ({
    rootLE: [2.9, sgn * 1.35, -0.28], rootTE: [-4.3, sgn * 1.35, -0.28],
    tipLE: [-2.55, sgn * 6.55, -0.28 + 5.2 * dih], tipTE: [-4.25, sgn * 6.55, -0.28 + 5.2 * dih],
    tdir: [0, 0, 1], thick: [0.05, 0.028], camber: 0.7,
  });
  const surfaces = {};
  for (const [sgn, name] of [[1, 'R'], [-1, 'L']]) {
    const spec = wingSpec(sgn);
    // 고정부 (플랩/에일러론 영역 제외)
    add(surface({ ...spec, u0: 0, u1: 1, v0: 0, v1: 0.06, nu: 12, nv: 1 }), M.body);
    add(surface({ ...spec, u0: 0, u1: 0.72, v0: 0.06, v1: 0.52, nu: 12, nv: 5 }), M.body);
    add(surface({ ...spec, u0: 0, u1: 1, v0: 0.52, v1: 0.6, nu: 12, nv: 1 }), M.body);
    add(surface({ ...spec, u0: 0, u1: 0.74, v0: 0.6, v1: 0.92, nu: 12, nv: 4 }), M.body);
    add(surface({ ...spec, u0: 0, u1: 1, v0: 0.92, v1: 1, nu: 12, nv: 1 }), M.body);
    const flap = controlSurface(spec, 0.72, 0.06, 0.52, M.body);
    const ail = controlSurface(spec, 0.74, 0.6, 0.92, M.body);
    root.add(flap, ail);
    surfaces['flap' + name] = flap;
    surfaces['ail' + name] = ail;
    // 윙팁 클립 단면 마감 스트립
    const tipStrip = add(new THREE.BoxGeometry(0.05, 0.09, 1.7), M.dark);
    tipStrip.position.copy(P(-3.4, sgn * 6.55, -0.37));
    // 파일런 + 발사 레일
    const pyl = add(new THREE.BoxGeometry(0.16, 0.5, 2.6), M.body);
    pyl.position.copy(P(-0.6, sgn * 3.4, -0.55));
    const rail = add(new THREE.BoxGeometry(0.1, 0.12, 2.2), M.dark);
    rail.position.copy(P(-0.5, sgn * 3.4, -0.84));
  }
  // 중앙선 파일런 (연료탱크 장착 위치, 평소에는 빈 파일런)
  const clPyl = add(new THREE.BoxGeometry(0.2, 0.5, 3.0), M.body);
  clPyl.position.copy(P(-0.8, 0, -0.95));

  // ---- 전가동 수평안정판 (스태빌레이터, 도그투스 앞전)
  for (const [sgn, name] of [[1, 'R'], [-1, 'L']]) {
    const pivotX = -7.0;
    const spec = {
      rootLE: [-5.2, sgn * 1.8, -0.1], rootTE: [-8.7, sgn * 1.8, -0.1],
      tipLE: [-7.9, sgn * 4.35, -0.1], tipTE: [-9.1, sgn * 4.35, -0.1],
      tdir: [0, 0, 1], thick: [0.045, 0.028], camber: 1,
    };
    const geo = surface({ ...spec, nu: 10, nv: 5, origin: [pivotX, 0, -0.1] });
    const mesh = new THREE.Mesh(geo, M.body);
    mesh.castShadow = mesh.receiveShadow = true;
    const pivot = new THREE.Object3D();
    pivot.position.copy(P(pivotX, 0, -0.1));
    pivot.userData.axis = new THREE.Vector3(1, 0, 0);
    pivot.add(mesh);
    root.add(pivot);
    surfaces['stab' + name] = pivot;
  }

  // ---- 쌍수직미익 + 러더 (바깥 기울기 0, 수직)
  for (const [sgn, name] of [[1, 'R'], [-1, 'L']]) {
    const spec = {
      rootLE: [-4.3, sgn * 1.62, 0.3], rootTE: [-8.15, sgn * 1.62, 0.3],
      tipLE: [-6.7, sgn * 1.62, 3.3], tipTE: [-7.9, sgn * 1.62, 3.5],
      tdir: [0, 1, 0], thick: [0.065, 0.045], camber: 1,
    };
    add(surface({ ...spec, u0: 0, u1: 1, v0: 0.55, v1: 1, nu: 10, nv: 4 }), M.body);
    add(surface({ ...spec, u0: 0, u1: 0.68, v0: 0, v1: 0.55, nu: 10, nv: 4 }), M.body);
    const rud = controlSurface(spec, 0.68, 0.02, 0.55, M.body, true);
    root.add(rud);
    surfaces['rud' + name] = rud;
    // 꼬리 표식 (코드 + 일련번호)
    const tex = textTexture(paint === 'aggressor'
      ? [{ text: '65 AGRS', font: 'bold 30px Arial' }]
      : [{ text: 'EG', font: 'bold 64px Arial' }, { text: scheme.num, font: 'bold 26px Arial' }, { text: '33 FW', font: 'bold 24px Arial' }], 256, 200, paint === 'aggressor' ? '#6a5a4a' : '#565e66');
    const decal = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.15), new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.55, metalness: 0.0, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, envMapIntensity: 0.5 }));
    decal.position.copy(P(-6.95, sgn * 1.78, 2.0));
    decal.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
    decal.userData.lodDetail = true;
    root.add(decal);
    // 미익 끝단 ECM 안테나 페어링 (위쪽 끝을 감싸는 덮개)
    const ecm = add(new THREE.BoxGeometry(0.14, 0.28, 0.8), M.dark);
    ecm.position.copy(P(-7.3, sgn * 1.62, 3.42));
  }

  // ---- 동체 측면 저시인성 표식 (조명 받는 재질 + 곡면 밀착)
  {
    const lowGrey = paint === 'aggressor' ? '#6a5a4a' : '#565e66';
    const bars = starBarsTexture();
    const stdMark = (map) => new THREE.MeshStandardMaterial({ map, transparent: true, roughness: 0.55, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -2, depthWrite: false, envMapIntensity: 0.5 });
    for (const sgn of [-1, 1]) {
      const d = new THREE.Mesh(new THREE.PlaneGeometry(1.7, 0.85), stdMark(bars));
      d.position.copy(P(0.6, sgn * 1.83, 0.1));
      d.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      d.userData.lodDetail = true;
      root.add(d);
      const t = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.32), stdMark(textTexture([{ text: 'U.S. AIR FORCE', font: 'bold 40px Arial' }], 512, 64, lowGrey)));
      t.position.copy(P(2.6, sgn * 1.83, -0.15));
      t.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      t.userData.lodDetail = true;
      root.add(t);
      const r = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 0.22), stdMark(textTexture([{ text: 'RESCUE', font: 'bold 34px Arial' }], 256, 64, lowGrey)));
      r.position.copy(P(5.2, sgn * 0.88, 0.25));
      r.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      r.userData.lodDetail = true;
      root.add(r);
      const ns = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.18), stdMark(textTexture([{ text: 'NO STEP', font: 'bold 30px Arial' }], 256, 64, lowGrey)));
      ns.position.copy(P(-1.0, sgn * 1.83, 0.45));
      ns.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
      ns.userData.lodDetail = true;
      root.add(ns);
    }
  }
  // 편대등 (꺼짐은 도장·켜짐은 발광 0.3)
  for (const sgn of [-1, 1]) {
    const slime = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.08), M.slime);
    slime.position.copy(P(-1.5, sgn * 1.83, 0.45));
    slime.rotation.y = sgn > 0 ? Math.PI / 2 : -Math.PI / 2;
    slime.userData.lodDetail = true;
    root.add(slime);
  }

  // ---- 안테나류
  {
    // 등 위 블레이드 안테나 2개 + 배 아래 블레이드
    const blade = (x, y, z, h) => {
      const b = add(new THREE.BoxGeometry(0.06, h, 0.3), M.dark);
      b.position.copy(P(x, y, z));
      return b;
    };
    blade(1.2, 0, 0.95, 0.35);
    blade(-3.2, 0, 0.85, 0.3);
    blade(-1.0, 0, -0.95, 0.3);
    // 기수 아래 IFF 안테나
    const iff = add(new THREE.BoxGeometry(0.3, 0.16, 0.08), M.dark);
    iff.position.copy(P(6.6, 0, -0.62));
    // 꼬리 끝 항법 안테나
    const whip = add(new THREE.CylinderGeometry(0.008, 0.012, 0.5, 6), M.dark);
    whip.rotation.x = Math.PI / 2;
    whip.position.copy(P(-8.5, 0, 0.0));
  }
  // M61 기관포 배출구 (우측 스트레이크)
  {
    const gun = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.18), M.inside);
    gun.position.copy(P(3.4, 1.79, 0.1));
    gun.rotation.y = Math.PI / 2;
    root.add(gun);
  }

  // ---- 스피드 브레이크 (동체 상부, 앞쪽 힌지 + 리브)
  const sb = new THREE.Object3D();
  sb.position.copy(P(2.0, 0, 0.68));
  const sbMesh = add(new THREE.BoxGeometry(1.2, 0.05, 2.4), M.body, sb);
  sbMesh.position.set(0, 0, 1.2);
  for (let i = -2; i <= 2; i++) {
    const ribGeo = new THREE.BoxGeometry(1.14, 0.02, 0.08);
    ensureAoAttr(ribGeo, 1);
    const rib = new THREE.Mesh(ribGeo, M.dark);
    rib.position.set(0, 0.035, 1.2 + i * 0.4);
    sb.add(rib);
  }
  root.add(sb);

  // ---- 버블 캐노피 (프레임 포함) + 조종사
  const canopyGroup = new THREE.Group();
  const canopy = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2), M.glass);
  canopy.scale.set(0.62, 0.78, 2.0);
  canopy.position.copy(P(4.3, 0, 0.55));
  canopy.renderOrder = 2;
  canopyGroup.add(canopy);
  // 앞 윈드스크린 (경사진 별도 패널)
  const shield = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 12, 0, Math.PI * 2, 0, Math.PI / 2), M.glass);
  shield.scale.set(0.58, 0.7, 0.8);
  shield.position.copy(P(5.75, 0, 0.5));
  shield.rotation.x = 0.0;
  shield.renderOrder = 2;
  canopyGroup.add(shield);
  // 프레임: 좌우 방향(동체 단면) 반원 아치 2개 + 측면 실 (중심선 앞뒤 프레임 없음)
  const frameMat = M.dark;
  const arch = (x, z, r, rake, tube = 0.011) => {
    const fGeo = new THREE.TorusGeometry(r, tube, 8, 40, Math.PI);
    ensureAoAttr(fGeo, 1);
    const f = new THREE.Mesh(fGeo, frameMat);
    f.position.copy(P(x, 0, z));
    f.rotation.x = rake;
    f.castShadow = true;
    canopyGroup.add(f);
  };
  // 앞 아치는 카메라 바로 위·약간 뒤 (정면 시야에 안 들어옴), 뒤 아치도 얇게
  arch(4.55, 0.6, 0.66, 0.1);
  arch(3.3, 0.58, 0.62, 0.1);
  // 윈드실드 좌우 기둥 (옆 가장자리에 걸치게)
  for (const sgn of [-1, 1]) {
    const a = P(5.95, sgn * 0.58, 0.7), b = P(5.15, sgn * 0.48, 1.18);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const postGeo = new THREE.CylinderGeometry(0.011, 0.011, len, 6);
    ensureAoAttr(postGeo, 1);
    const post = new THREE.Mesh(postGeo, frameMat);
    post.position.copy(a).addScaledVector(dir, 0.5);
    post.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    post.castShadow = true;
    canopyGroup.add(post);
  }
  for (const sgn of [-1, 1]) {
    const sillGeo = new THREE.BoxGeometry(0.05, 0.05, 2.9);
    ensureAoAttr(sillGeo, 1);
    const sill = new THREE.Mesh(sillGeo, frameMat);
    sill.position.copy(P(4.55, sgn * 0.58, 0.6));
    sill.castShadow = true;
    canopyGroup.add(sill);
  }
  root.add(canopyGroup);
  const pilotGroup = new THREE.Group();
  const helmet = add(new THREE.SphereGeometry(0.15, 16, 12), M.helmet, pilotGroup);
  helmet.position.copy(P(4.25, 0, 0.98));
  // 바이저 하우징 + 반사 바이저 + 산소마스크 + 주름호스
  const visor = new THREE.Mesh(new THREE.SphereGeometry(0.145, 16, 12, -Math.PI / 2.6, Math.PI / 1.3, Math.PI / 3.4, Math.PI / 4), new THREE.MeshPhysicalMaterial({ color: 0x1a2028, roughness: 0.05, metalness: 0.1, clearcoat: 1.0, clearcoatRoughness: 0.05, envMapIntensity: 1.4 }));
  visor.position.copy(P(4.25, 0, 0.98));
  visor.rotation.y = -Math.PI / 2;
  pilotGroup.add(visor);
  const house = add(new THREE.BoxGeometry(0.10, 0.06, 0.16), M.inside, pilotGroup);
  house.position.copy(P(4.22, 0, 1.06));
  // 산소 마스크 느낌의 아래턱 + 주름 호스
  const mask = add(new THREE.BoxGeometry(0.14, 0.14, 0.12), M.pilot, pilotGroup);
  mask.position.copy(P(4.38, 0, 0.88));
  {
    const hosePts = [P(4.42, 0.05, 0.86), P(4.35, 0.12, 0.72), P(4.25, 0.10, 0.60)];
    const hoseCurve = new THREE.CatmullRomCurve3(hosePts);
    const hose = new THREE.Mesh(new THREE.TubeGeometry(hoseCurve, 10, 0.025, 6, false), M.pilot);
    pilotGroup.add(hose);
  }
  const torso = add(new THREE.BoxGeometry(0.45, 0.55, 0.3), M.pilot, pilotGroup);
  torso.position.copy(P(4.15, 0, 0.62));
  for (const sgn of [-1, 1]) {
    const upper = P(4.35, sgn * 0.28, 0.66);
    const lower = P(4.55, sgn * 0.20, 0.55);
    const dir = lower.clone().sub(upper);
    const armLen = Math.max(dir.length(), 0.001);
    const dn = dir.length() > 1e-6 ? dir.clone().normalize() : new THREE.Vector3(0, 1, 0);
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.07, armLen, 4, 8), M.pilot);
    arm.position.copy(upper).addScaledVector(dir, 0.5);
    arm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dn);
    arm.castShadow = true;
    pilotGroup.add(arm);
    const leg = add(new THREE.BoxGeometry(0.5, 0.18, 0.16), M.pilot, pilotGroup);
    leg.position.copy(P(4.7, sgn * 0.18, 0.5));
  }
  const seat = add(new THREE.BoxGeometry(0.55, 0.9, 0.2), M.inside, pilotGroup);
  seat.position.copy(P(3.9, 0, 0.75));
  root.add(pilotGroup);
  // 멀리서는 조종사 낱개 메쉬까지 숨김
  pilotGroup.traverse(o => { if (o.isMesh) o.userData.lodDetail = true; });

  // ---- 조종석 내부 (조종석 시점 전용, GLB와 공용 빌더)
  const cockpitGroup = new THREE.Group();
  if (cockpit) {
    // 절차 경로의 눈 위치: P(x,y,z) = (y, z, -x) 이므로 세계 눈 (0,1.12,-4.75) 은 (4.75, 0, 1.12)
    addCockpitInterior(cockpitGroup, P, M.gear, new THREE.Vector3(4.75, 0, 1.12));
    cockpitGroup.visible = false;
    root.add(cockpitGroup);
  }

  // ---- 무장 (AIM-9 x4 날개 파일런, AIM-120 x4 동체)
  const aim9 = [], aim120 = [];
  for (const [y, z] of [[3.4 - 0.32, -0.75], [3.4 + 0.32, -0.75]]) {
    for (const sgn of [-1, 1]) {
      const m = makeMissileMesh('AIM-9X', M);
      m.position.copy(P(-0.4, sgn * y, z));
      m.traverse(o => { o.castShadow = true; });
      root.add(m);
      aim9.push(m);
    }
  }
  for (const [x, y] of [[2.2, 1.42], [-2.6, 1.42]]) {
    for (const sgn of [-1, 1]) {
      const m = makeMissileMesh('AIM-120C', M);
      m.position.copy(P(x, sgn * y, -1.02));
      m.traverse(o => { o.castShadow = true; });
      root.add(m);
      aim120.push(m);
    }
  }

  // ---- 랜딩기어 (전방 접힘) + 기어 도어
  const gearDoors = [];
  const mkGear = (hinge, len, wheelR, wheelW, twin) => {
    const pivot = new THREE.Group();
    pivot.position.copy(P(...hinge));
    const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.07, len, 10), M.gear);
    strut.position.y = -len / 2;
    pivot.add(strut);
    // 스트럿 토크링크 (가느다란 보조봉)
    const linkGeo = new THREE.CylinderGeometry(0.02, 0.02, len * 0.6, 6);
    ensureAoAttr(linkGeo, 1);
    const link = new THREE.Mesh(linkGeo, M.dark);
    link.position.set(0.09, -len * 0.45, 0);
    link.rotation.z = 0.2;
    pivot.add(link);
    const wheelG = new THREE.Group();
    wheelG.position.y = -len;
    const tGeo = new THREE.CylinderGeometry(wheelR, wheelR, wheelW, 20);
    tGeo.rotateZ(Math.PI / 2);
    const hubGeo = new THREE.CylinderGeometry(wheelR * 0.55, wheelR * 0.55, wheelW * 1.05, 12);
    hubGeo.rotateZ(Math.PI / 2);
    for (const off of twin ? [-0.13, 0.13] : [0]) {
      const t = new THREE.Mesh(tGeo, M.tire); t.position.x = off; t.castShadow = true;
      const h = new THREE.Mesh(hubGeo, M.gear); h.position.x = off;
      wheelG.add(t, h);
    }
    pivot.add(wheelG);
    pivot.traverse(o => { o.castShadow = true; });
    root.add(pivot);
    return { pivot, wheelG, len, wheelR };
  };
  const gearZ = -2.2;
  const nose = mkGear([4.4, 0, -0.62], (-0.62 - (gearZ + 0.29)), 0.29, 0.18, true);
  const gL = mkGear([-0.75, -1.38, -0.7], (-0.7 - (gearZ + 0.42)), 0.42, 0.25, false);
  const gR = mkGear([-0.75, 1.38, -0.7], (-0.7 - (gearZ + 0.42)), 0.42, 0.25, false);
  const gears = [nose, gL, gR];
  // 기어 도어 (스트럿에 붙어 함께 움직임 + 고정식 뒷문)
  {
    const doorMat = M.body;
    const mkDoor = (w, h, x, y, z, parent) => {
      const dGeo = new THREE.BoxGeometry(w, h, 0.03);
      ensureAoAttr(dGeo, 1);
      const d = new THREE.Mesh(dGeo, doorMat);
      d.position.set(x, y, z);
      d.castShadow = true;
      parent.add(d);
      gearDoors.push(d);
      return d;
    };
    // 전륜: 스트럿 양옆 도어
    for (const sgn of [-1, 1]) mkDoor(0.03, 1.1, sgn * 0.2, -0.7, 0, nose.pivot);
    // 주륜: 스트럿 바깥 도어 + 동체 고정 뒷문
    mkDoor(0.03, 0.9, -0.28, -0.55, 0, gL.pivot);
    mkDoor(0.03, 0.9, 0.28, -0.55, 0, gR.pivot);
    for (const sgn of [-1, 1]) {
      const aftGeo = new THREE.BoxGeometry(0.5, 0.04, 1.1);
      ensureAoAttr(aftGeo, 1);
      const aft = new THREE.Mesh(aftGeo, doorMat);
      aft.position.copy(P(-1.7, sgn * 1.38, -0.78));
      aft.castShadow = true;
      root.add(aft);
    }
  }

  // ---- 애프터버너 화염 (다이아몬드 쇼크 콘 + 밝은 코어)
  const flames = [];
  for (let i = 0; i < 2; i++) {
    const sgn = i === 0 ? -1 : 1;
    const g = new THREE.Group();
    g.position.copy(P(-8.75, sgn * 0.68, -0.06));
    const mat = flameMaterial();
    const geo = new THREE.CylinderGeometry(0.46, 0.09, 1, 20, 8, true);
    geo.translate(0, -0.5, 0);
    geo.rotateX(-Math.PI / 2);
    ensureAoAttr(geo, 1);
    const outerF = new THREE.Mesh(geo, mat);
    g.add(outerF);
    g.visible = false;
    root.add(g);
    flames.push({ g, mat, outerF, innerF: outerF, coreF: outerF, mesh: outerF });
  }
  // 애프터버너 점광원 (꼬리 과조명 막기 위해 상한 6 준수)
  let abLightCdP = 6;
  try { if (EMISSIVE && EMISSIVE.abLightCd !== undefined) abLightCdP = EMISSIVE.abLightCd; } catch (e) { /* 기본값 유지 */ }
  if (!(abLightCdP > 0)) abLightCdP = 6;
  if (abLightCdP > 6) abLightCdP = 6;
  const abLight = new THREE.PointLight(0xff9a4a, 0, 26, 2);
  abLight.position.copy(P(-9.4, 0, -0.06));
  root.add(abLight);

  // ---- 항법등 / 충돌방지등 (빨강 좌·초록 우·흰색 꼬리 + 스트로브 + 비컨)
  const glowTex = glowTexture();
  const mkLight = (color, p, size = 1.4) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }));
    sp.scale.setScalar(size);
    sp.position.copy(p);
    root.add(sp);
    return sp;
  };
  // 점광원 크기 작게 (근거리 약 0.3 m), 블룸 과다 방지
  const navL = mkLight(0xff2020, P(-2.6, -6.55, -0.4), 0.3);
  const navR = mkLight(0x20ff40, P(-2.6, 6.55, -0.4), 0.3);
  const navTail = mkLight(0xffffff, P(-8.4, 0, -0.1), 0.25);
  const strobes = [mkLight(0xffffff, P(-7.3, -1.7, 3.45), 0.55), mkLight(0xffffff, P(-7.3, 1.7, 3.45), 0.55)];
  const beaconTop = mkLight(0xff3020, P(-2.0, 0, 0.95), 0.35);
  const beaconBelly = mkLight(0xff3020, P(0.5, 0, -1.0), 0.35);

  root.traverse(o => { if (o.isMesh && o.material !== M.glass) { o.castShadow = true; o.receiveShadow = true; } });

  const parts = { surfaces, sb, canopy, pilotGroup, cockpitGroup, aim9, aim120, gears, flames, nozzles, navL, navR, navTail, strobes, beaconTop, beaconBelly, abLight, _lodFar: false };
  const D = Math.PI / 180;

  // 거리 기반 디테일 조절 (1.5km 밖은 작은 부속 숨김 + 그림자 끔, 상태 바뀔 때만 순회)
  const applyLod = (camPos) => {
    let far = false;
    if (camPos && isFinite(camPos.x + camPos.y + camPos.z)) {
      const dx = root.position.x - camPos.x, dy = root.position.y - camPos.y, dz = root.position.z - camPos.z;
      far = (dx * dx + dy * dy + dz * dz) > 1500 * 1500;
    }
    if (far === parts._lodFar) return far;
    parts._lodFar = far;
    root.traverse(o => {
      if (!o.isMesh) return;
      if (far) {
        if (o.userData._cs === undefined) o.userData._cs = o.castShadow;
        o.castShadow = false;
        if (o.userData.lodDetail) o.visible = false;
      } else {
        if (o.userData._cs !== undefined) o.castShadow = o.userData._cs;
        if (o.userData.lodDetail) o.visible = true;
      }
    });
    return far;
  };

  /** 비행모델 상태로 시각 요소 갱신 */
  function update(fm, time, opts = {}) {
    const s = fm.surf;
    // 1인칭에서는 바깥 유리를 숨기고 옅은 안쪽 반사만 남김
    try {
      const hideP = !!cockpitGroup.visible;
      if (typeof canopy !== 'undefined' && canopy) canopy.visible = !hideP;
      if (typeof shield !== 'undefined' && shield) shield.visible = !hideP;
    } catch (e) { /* 유리 숨김 실패는 무시 */ }
    const setRot = (pivot, ang) => pivot.quaternion.setFromAxisAngle(pivot.userData.axis, ang);
    // 스태빌레이터: 기수올림(de>0) → 뒷전 위. 차동 작동으로 롤 보조
    setRot(surfaces.stabR, -(s.de + 0.45 * s.da));
    setRot(surfaces.stabL, -(s.de - 0.45 * s.da));
    setRot(surfaces.ailR, -s.da);
    setRot(surfaces.ailL, s.da);
    setRot(surfaces.flapR, fm.flapPos * 30 * D);
    setRot(surfaces.flapL, fm.flapPos * 30 * D);
    setRot(surfaces.rudR, s.dr);
    setRot(surfaces.rudL, s.dr);
    sb.rotation.x = -fm.sbPos * 45 * D;   // 뒷전이 위로 열림
    // 기어 (gearPos 1 = 내림)
    for (let i = 0; i < 3; i++) {
      const gg = gears[i];
      gg.pivot.rotation.x = (1 - fm.gearPos) * (Math.PI / 2) * (i === 0 ? 1 : 1);
      gg.pivot.visible = fm.gearPos > 0.02;
      gg.wheelG.position.y = -gg.len + (fm.gearContact?.[i] || 0);
      if (i === 0) gg.wheelG.rotation.y = -fm.steer;
    }
    // 엔진/화염 (단일 원뿔 길이·밝기 변화)
    for (let i = 0; i < 2; i++) {
      const en = fm.engines ? fm.engines[i] : { ab: 0, n: 0, nozzle: 0.5 };
      const f = flames[i], nz = nozzles[i];
      const ab = en.ab || 0;
      f.g.visible = ab > 0.02;
      if (f.g.visible) {
        const flick = 1 + 0.06 * Math.sin(time * 47 + i * 2);
        const len = (1.6 + 5.2 * ab) * flick;
        f.outerF.scale.set(0.85 + 0.2 * ab, 0.85 + 0.2 * ab, len);
        f.mat.uniforms.uTime.value = time;
        f.mat.uniforms.uIntensity.value = 0.55 + 0.6 * ab;
        if (f.mat.uniforms.uThrottle) f.mat.uniforms.uThrottle.value = clamp(ab, 0.05, 1);
        if (f.mat.uniforms.uLen) f.mat.uniforms.uLen.value = len;
      }
      // MIL 이하에서는 발광 없음, 애프터버너일 때만 발광
      nz.glow.material.opacity = clamp((ab - 0.02) * 1.6, 0, 1);
      const open = 1 + (en.nozzle || 0) * 0.12;
      nz.inner.scale.set(open, 1, open);
    }
    {
      const e0 = fm.engines && fm.engines[0] ? (fm.engines[0].ab || 0) : 0;
      const e1 = fm.engines && fm.engines[1] ? (fm.engines[1].ab || 0) : 0;
      const abMax = clamp(Math.max(e0, e1), 0, 1);
      abLight.intensity = Math.min(abLightCdP * abMax, abLightCdP);
      abLight.visible = abMax > 0.02;
    }
    // 무장 표시 (카메라가 없으면 기존처럼 전부 표시, 멀면 저장소 숨김)
    const camPos = (opts && opts.camPos) || (_lodCamValid ? _lodCam : null);
    const wasFar = parts._lodFar;
    const far = applyLod(camPos);
    if (opts.stores) {
      parts._lastStores = { aim9: opts.stores.aim9, aim120: opts.stores.aim120 };
      for (let i = 0; i < 4; i++) {
        aim9[i].visible = !far && i < opts.stores.aim9;
        aim120[i].visible = !far && i < opts.stores.aim120;
      }
    } else if (far) {
      for (let i = 0; i < 4; i++) { aim9[i].visible = false; aim120[i].visible = false; }
    } else if (wasFar) {
      // 복귀 때 장착 정보가 없어도 마지막 기록으로 미사일 표시 복원 (기록 없으면 전부 표시)
      const ls = parts._lastStores;
      for (let i = 0; i < 4; i++) {
        aim9[i].visible = ls ? i < ls.aim9 : true;
        aim120[i].visible = ls ? i < ls.aim120 : true;
      }
    }
    // 등화: 스트로브 이중 점멸 + 비컨 회전등 느낌
    const cyc = time % 1.4;
    const strobeOn = cyc < 0.05 || (cyc > 0.12 && cyc < 0.17);
    for (const st of strobes) st.visible = strobeOn;
    const beaconOn = (time % 1.0) < 0.5;
    beaconTop.visible = beaconBelly.visible = beaconOn;
    const navOn = opts.lights !== false;
    navL.visible = navR.visible = navTail.visible = navOn;
    if (M.slime) M.slime.emissiveIntensity = navOn ? 0.30 : 0.0;
    if (parts.cockpitGroup?.visible) parts.cockpitGroup.userData.live?.tick(fm, opts, time);
  }

  root.userData.update = update;
  root.userData.parts = parts;
  // 1인칭 검증: 조종사 눈(로컬 0, 1.12, -4.75) 근처 0.3 m 안에 시야 중앙을 가리는 메시가 없는지 확인
  if (cockpit) {
    try {
      const eye = new THREE.Vector3(0, 1.12, -4.75);
      const viewDir = new THREE.Vector3(0, -0.07, -1).normalize();
      const showC = cockpitGroup.visible, showP = pilotGroup.visible;
      cockpitGroup.visible = true;
      pilotGroup.visible = false;
      root.updateMatrixWorld(true);
      const near = [];
      const v = new THREE.Vector3(), vd = new THREE.Vector3();
      root.traverse(o => {
        if (!o.isMesh || !o.visible) return;
        const g = o.geometry;
        if (!g) return;
        if (!g.boundingSphere) g.computeBoundingSphere();
        const s = g.boundingSphere.clone().applyMatrix4(o.matrixWorld);
        vd.copy(s.center).sub(eye);
        const dist = Math.max(0, vd.length() - s.radius);
        if (dist > 0.5) return;
        const ang = vd.lengthSq() > 1e-9 ? vd.normalize().angleTo(viewDir) * 180 / Math.PI : 0;
        const col = o.material && o.material.color ? '#' + o.material.color.getHexString() : '?';
        near.push({ d: dist, a: ang, info: `${g.type} ${col} @(${s.center.x.toFixed(2)},${s.center.y.toFixed(2)},${s.center.z.toFixed(2)})` });
      });
      cockpitGroup.visible = showC;
      pilotGroup.visible = showP;
      const bad = near.filter(e => e.d < 0.3 && e.a < 35);
      if (bad.length) console.warn('[기체모델] 1인칭 눈앞 장애물', bad);
    } catch (e) { /* 검증 실패는 무시 (렌더에 영향 없음) */ }
  }
  return root;
}
