// HUD (헤드업 표시기) + 전술 상태 MFD + 전술 레이더 PPI + 텔레메트리 (2D 캔버스 오버레이)
// 구성
//  - 중앙: 피치 래더 / FPM / LCOS 건 조준점 / DLZ / SHOOT 큐
//  - 좌우: 스크롤 속도 테이프(마하·G) / 스크롤 고도 테이프(RALT·VSI) / 상단 방위 테이프
//  - 좌하단: 엔진·연료·무장·기체 상태 전술 MFD
//  - 우하단: 360도 나침반 링 + RWR 아크 + 기지 활주로 미니맵을 포함한 전술 레이더 PPI
// 성능: 베젤, 눈금, 동심원, 기체 실루엣, 테이프 눈금은 오프스크린 캔버스와 캐시 경로로
//       한 번만 굽고, 매 프레임에는 가변 요소(바늘, 표적, 테이프 이동)만 그린다.
import * as THREE from 'three';
import { R2D, D2R, MS2KT, M2FT, KG2LB, clamp } from './math.js';
import { gunLead, MISSILES } from './weapons.js';

const _v = new THREE.Vector3(), _w = new THREE.Vector3(), _f = new THREE.Vector3(), _r = new THREE.Vector3(), _p = new THREE.Vector3();
// 피치 사다리·비행경로 계산용 재사용 벡터 (매 프레임 새로 만들지 않음)
const _hA = new THREE.Vector3(), _hB = new THREE.Vector3(), _hC = new THREE.Vector3(), _hD = new THREE.Vector3();
// 레이더/패널 계산용 재사용 벡터
const _t1 = new THREE.Vector3(), _t2 = new THREE.Vector3(), _t3 = new THREE.Vector3();
const NM = 1852;
const TAU = Math.PI * 2;
// 기지 활주로 (월드 원점, 36/18 방위 = 정남북). world.js 의 RUNWAY 정의와 동일하다.
const BASE = { x: 0, z: 0, hdg: 0, len: 3200 };

// 단색 HUD 그린 (약 #7dff9a, 알파 0.9). MFD는 배경 어둡게 + 그린/흰/시안/앰버/빨강만 쓴다.
const H_GREEN = 'rgba(125,255,154,0.92)';
const H_DIM = 'rgba(125,255,154,0.45)';
const H_FAINT = 'rgba(125,255,154,0.22)';
const C_WHITE = 'rgba(232,242,236,0.92)';
const C_WHITE_DIM = 'rgba(232,242,236,0.38)';
const C_AMBER = 'rgba(232,163,61,0.95)';
const C_ORANGE = 'rgba(255,150,60,0.95)';
const C_RED = 'rgba(255,90,74,0.95)';
const C_CYAN = 'rgba(112,226,255,0.92)';
const C_CYAN_DIM = 'rgba(112,226,255,0.46)';
const C_CYAN_FAINT = 'rgba(112,226,255,0.18)';
const MONO = '"IBM Plex Mono","JetBrains Mono",Consolas,"D2Coding",monospace';
const SANS = '"Pretendard","IBM Plex Sans KR","Malgun Gothic","Apple SD Gothic Neo",sans-serif';

export class HUD {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = 0; this.H = 0; this.dpr = 1;
    this.showTelemetry = false;
    this.radarRange = 40000;
    this.radarAuto = false;
    this.blink = 0;
    this.color = H_GREEN;
    this.maxDpr = 2;
    this.ui = 1; // 해상도 대응 UI 스케일 (CSS 픽셀 기준)
    // 정적 레이어 보관용 오프스크린 저장소 (리사이즈 때만 갱신)
    this._bezelCache = new Map();
    this._radarCache = new Map();
    this._markCache = new Map();
    this._storesCache = null;
    this._storesKey = '';
    // 프레임당 문자열 생성을 막기 위한 폰트 보관함
    this._fonts = {};
    this._updateFontCache();
  }
  resize(w, h) {
    this.dpr = Math.min(window.devicePixelRatio || 1, this.maxDpr || 2);
    this.W = w; this.H = h;
    this.cv.width = w * this.dpr; this.cv.height = h * this.dpr;
    this.cv.style.width = w + 'px'; this.cv.style.height = h + 'px';
    this.ui = clamp(Math.min(w, h) / 860, 0.72, 1.35);
    // 화면 크기와 배율이 바뀌면 정적 베젤과 눈금 경로를 다시 굽는다
    this._bezelCache.clear();
    this._radarCache.clear();
    this._markCache.clear();
    this._storesCache = null;
    this._updateFontCache();
  }
  // 자주 쓰는 폰트 문자열을 미리 만들어 매 프레임 생성을 피한다
  _updateFontCache() {
    const f = (px, wt) => `${wt ? wt + ' ' : ''}${Math.round(this.fz(px))}px ${MONO}`;
    const s = (px, wt) => `${wt ? wt + ' ' : ''}${Math.round(this.fz(px))}px ${SANS}`;
    const F = this._fonts;
    F.f6 = f(6); F.f7 = f(7); F.f8 = f(8); F.f9 = f(9); F.f10 = f(10);
    F.f11 = f(11); F.f12 = f(12); F.f14 = f(14); F.f17 = f(17);
    F.f6b = f(6, '600'); F.f7b = f(7, '600'); F.f8b = f(8, '600'); F.f9b = f(9, '600');
    F.f10b = f(10, '600'); F.f11b = f(11, '600'); F.f12b = f(12, '600'); F.f14b = f(14, '700');
    F.s9 = s(9); F.s10 = s(10); F.s11b = s(11, '600');
    F.f17b = `700 ${Math.round(this.fz(17))}px ${SANS}`;
    F.f14s = `700 ${Math.round(this.fz(14))}px ${SANS}`;
  }

  /** 월드 점 → 화면 좌표 */
  project(p, cam) {
    _w.copy(p).applyMatrix4(cam.matrixWorldInverse);
    const front = _w.z < 0;
    _v.copy(p).project(cam);
    return { x: (_v.x + 1) * 0.5 * this.W, y: (1 - _v.y) * 0.5 * this.H, front };
  }
  projDir(d, cam) { return this.project(_p.copy(cam.position).addScaledVector(d, 1000), cam); }

  draw(game, cam, dt) {
    const ctx = this.ctx;
    this.blink = (this.blink + dt) % 1;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    const pl = game.player;
    if (!pl) return;
    const cockpit = game.camMode === 'cockpit';
    this.f = this.H / (2 * Math.tan((cam.fov * D2R) / 2));

    // 태양 렌즈 플레어 (지형에 가려지면 표시 안 함)
    this.drawSunFlare(game, cam);
    // G 효과(시야 협착/블랙아웃/레드아웃)
    this.drawGEffects(game);

    // 할로 덮개가 그리는 도중에 끊겨도 다음 프레임에 남지 않게 보장
    try {
      if (pl.alive && game.hudOn) {
        if (cockpit) this.drawConformal(game, cam);
        else this.drawExternal(game, cam);
        this.drawTargets(game, cam);
      }
      this.drawPanel(game);
      this.drawRadar(game);
      if (this.showTelemetry) this.drawTelemetry(game);
      this.drawMessages(game);
    } finally {
      this.haloOff();
    }
  }

  // 작은 글자 하한: 화면 높이 600px → 11px, 1080px → 14px 사이 선형 보간
  fz(px) {
    const f = this.H <= 600 ? 11 : this.H >= 1080 ? 14 : 11 + (this.H - 600) * 3 / 480;
    return Math.max(px * this.ui, f * Math.min(1, px / 11));
  }
  // HUD 공통 스타일: 얇은 선 + 단색 그린. shadowBlur 없이 halo 래퍼로 가독성 확보.
  hudStyle(u) {
    const ctx = this.ctx;
    ctx.strokeStyle = H_GREEN; ctx.fillStyle = H_GREEN;
    ctx.lineWidth = 1.1 * u;
    ctx.shadowBlur = 0;
    this.haloOn();
  }
  hudClear() { this.haloOff(); }
  // halo: 이후 stroke/fillText/fillRect 호출마다 어두운 외곽을 먼저 그린다 (밝은 하늘 대응)
  haloOn() {
    const ctx = this.ctx;
    if (ctx._halo) return;
    ctx._halo = true;
    ctx._stroke0 = ctx.stroke;
    ctx._fillText0 = ctx.fillText;
    ctx._fillRect0 = ctx.fillRect;
    ctx._strokeText0 = ctx.strokeText;
    const self = this;
    ctx.stroke = function (...a) {
      ctx.save();
      try {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(0,20,10,0.6)';
        ctx.lineWidth = (ctx.lineWidth || 1) + 1.8 * self.ui;
        ctx._stroke0(...a);
      } finally {
        ctx.restore();
      }
      ctx._stroke0(...a);
    };
    ctx.fillText = function (t, x, y, ...a) {
      ctx.save();
      try {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(0,20,10,0.6)';
        ctx.lineWidth = 3 * self.ui;
        ctx.lineJoin = 'round';
        try { ctx._strokeText0(t, x, y, ...a); } catch (e) { /* 구형 캔버스 대비 */ }
      } finally {
        ctx.restore();
      }
      ctx._fillText0(t, x, y, ...a);
    };
    ctx.fillRect = function (...a) {
      ctx._fillRect0(...a);
      ctx.save();
      try {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(0,20,10,0.6)';
        ctx.lineWidth = 1.5 * self.ui;
        try { ctx.strokeRect(...a); } catch (e) { /* 무시 */ }
      } finally {
        ctx.restore();
      }
    };
  }
  haloOff() {
    const ctx = this.ctx;
    if (!ctx._halo) return;
    ctx.stroke = ctx._stroke0; ctx.fillText = ctx._fillText0; ctx.fillRect = ctx._fillRect0;
    delete ctx._stroke0; delete ctx._fillText0; delete ctx._fillRect0; delete ctx._strokeText0; delete ctx._halo;
  }

  // ------------------------------------------------------------------ 공통 그리기 도구
  // 오프스크린 캔버스 (CSS 픽셀 좌표계로 미리 배율 적용)
  _mk(w, h) {
    const dpr = this.dpr;
    const cv = document.createElement('canvas');
    cv.width = Math.max(2, Math.ceil(w * dpr));
    cv.height = Math.max(2, Math.ceil(h * dpr));
    const c = cv.getContext('2d');
    c.scale(dpr, dpr);
    return { cv, c };
  }
  // 반복 눈금은 경로로 한 번만 만들고 평행 이동해서 찍는다
  _marks(key, build) {
    let hit = this._markCache.get(key);
    if (hit) return hit;
    let out;
    if (typeof Path2D !== 'undefined') {
      const p = new Path2D();
      build(p);
      out = { path: p };
    } else {
      const segs = [];
      build({ moveTo: (x, y) => segs.push(0, x, y), lineTo: (x, y) => segs.push(1, x, y) });
      out = { segs };
    }
    if (this._markCache.size > 32) this._markCache.clear();
    this._markCache.set(key, out);
    return out;
  }
  _strokeMarks(m) {
    const ctx = this.ctx;
    if (m.path) { ctx.stroke(m.path); return; }
    const s = m.segs;
    ctx.beginPath();
    for (let i = 0; i < s.length; i += 3) {
      if (s[i] === 0) ctx.moveTo(s[i + 1], s[i + 2]); else ctx.lineTo(s[i + 1], s[i + 2]);
    }
    ctx.stroke();
  }
  // 짧은 문자열 출력 (폰트/색/정렬을 한 번에)
  txt(t, x, y, font, color, align = 'left', baseline = 'middle') {
    const c = this.ctx;
    c.font = font; c.fillStyle = color; c.textAlign = align; c.textBaseline = baseline;
    c.fillText(t, x, y);
  }
  // 채움 막대 (뒤판 + 값)
  bar(x, y, w, h, frac, col) {
    const c = this.ctx;
    c.fillStyle = 'rgba(150,205,190,0.13)'; c.fillRect(x, y, w, h);
    c.fillStyle = col; c.fillRect(x, y, w * clamp(frac, 0, 1), h);
  }

  // ------------------------------------------------------------------ 속도·고도·방위 테이프
  // o = { cx, cy, gx0, gx1, top, bot, tapeH, compact }
  drawFlightTapes(game, o) {
    const u = this.ui, fm = game.player.fm, s = fm.s;
    this.haloOn();
    this._headingTape(game, o);
    this._speedTape(game, o);
    this._altTape(game, o);
  }
  _headingTape(game, o) {
    const ctx = this.ctx, u = this.ui, fm = game.player.fm, s = fm.s;
    const hdg = ((s.heading * R2D) % 360 + 360) % 360;
    const hw = Math.min(o.gx1 - o.gx0 - 24 * u, (o.compact ? 240 : 330) * u);
    const cx = o.cx, half = hw / 2;
    const ppd = clamp(hw / 86, 3.1 * u, 5.2 * u);   // 도당 픽셀
    const y0 = o.top + (o.compact ? 4 : 6) * u;
    const ty = y0 + 9 * u;
    ctx.save();
    ctx.beginPath(); ctx.rect(cx - half, y0 - 2 * u, hw, 26 * u); ctx.clip();
    // 좌우 끝 페이드용 기준선
    ctx.strokeStyle = H_FAINT; ctx.lineWidth = 1 * u;
    ctx.beginPath(); ctx.moveTo(cx - half, ty); ctx.lineTo(cx + half, ty); ctx.stroke();
    // 눈금 (5도 간격, 30도는 길게) — 캐시 경로를 두 번 평행 이동해 감는다
    ctx.strokeStyle = H_GREEN;
    const m = this._marks(`hdg${Math.round(ppd * 100)}`, (p) => {
      for (let d = 0; d < 720; d += 5) {
        const x = d * ppd;
        const len = d % 30 === 0 ? 8 * u : (d % 10 === 0 ? 5.5 * u : 3.4 * u);
        p.moveTo(x, 0); p.lineTo(x, len);
      }
    });
    for (const shift of [0, 360 * ppd]) {
      ctx.save();
      ctx.translate(cx - hdg * ppd - shift, ty);
      this._strokeMarks(m);
      ctx.restore();
    }
    // 숫자 눈금 (10도 간격)
    ctx.font = this._fonts.f9;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const d0 = Math.floor((hdg - 46) / 10) * 10, d1 = Math.ceil((hdg + 46) / 10) * 10;
    for (let d = d0; d <= d1; d += 10) {
      const x = cx + (d - hdg) * ppd;
      if (x < cx - half + 8 * u || x > cx + half - 8 * u) continue;
      const val = ((d % 360) + 360) % 360;
      ctx.fillText(String(Math.round(val / 10)).padStart(2, '0'), x, ty - 5 * u);
    }
    ctx.restore();
    // 중앙 기수 박스
    const bw = 44 * u, bh = 17 * u, bx = cx - bw / 2, by = y0 + 2 * u;
    ctx.fillStyle = 'rgba(0,14,10,0.62)'; ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1.1 * u; ctx.strokeRect(bx, by, bw, bh);
    this.txt(String(Math.round(hdg) % 360).padStart(3, '0'), cx, by + bh / 2 + 0.5 * u, this._fonts.f12b, H_GREEN, 'center');
    // 중앙 지시 캐럿
    ctx.fillStyle = H_GREEN;
    ctx.beginPath();
    ctx.moveTo(cx, by + bh + 5 * u); ctx.lineTo(cx - 4 * u, by + bh + 1 * u); ctx.lineTo(cx + 4 * u, by + bh + 1 * u);
    ctx.closePath(); ctx.fill();
    // 록온 표적 방위 다이아몬드
    const tgt = game.player.lock;
    if (tgt && tgt.alive) {
      const dx = tgt.fm.pos.x - fm.pos.x, dz = tgt.fm.pos.z - fm.pos.z;
      let brg = ((Math.atan2(dx, -dz) * R2D) % 360 + 360) % 360;
      let dd = brg - hdg;
      if (dd > 180) dd -= 360; else if (dd < -180) dd += 360;
      const x = clamp(cx + dd * ppd, cx - half + 6 * u, cx + half - 6 * u);
      ctx.fillStyle = C_RED; ctx.strokeStyle = C_RED; ctx.lineWidth = 1.2 * u;
      ctx.beginPath(); ctx.moveTo(x, ty + 15 * u); ctx.lineTo(x + 4.6 * u, ty + 10 * u);
      ctx.lineTo(x, ty + 5 * u); ctx.lineTo(x - 4.6 * u, ty + 10 * u); ctx.closePath(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, ty); ctx.lineTo(x, ty + 5 * u); ctx.stroke();
    }
  }
  _speedTape(game, o) {
    const ctx = this.ctx, u = this.ui, fm = game.player.fm, s = fm.s;
    const tw = (o.compact ? 46 : 52) * u, th = o.tapeH;
    const x0 = o.gx0 + 12 * u;
    const cy = o.cy;
    const cas = clamp(s.cas * MS2KT, 0, 900);
    const ppk = th / (o.compact ? 185 : 225);   // kt당 픽셀
    const ty0 = cy - th / 2, ty1 = cy + th / 2;
    ctx.save();
    ctx.beginPath(); ctx.rect(x0 - 2 * u, ty0, tw + 4 * u, th); ctx.clip();
    ctx.fillStyle = 'rgba(0,14,10,0.20)'; ctx.fillRect(x0 - 2 * u, ty0, tw + 4 * u, th);
    // 눈금 (10kt 간격, 50kt 마다 길게)
    const m = this._marks(`spd${Math.round(ppk * 100)}`, (p) => {
      for (let kt = 0; kt <= 900; kt += 10) {
        const y = kt * ppk;
        const len = kt % 50 === 0 ? 13 * u : (kt % 20 === 0 ? 8 * u : 5 * u);
        p.moveTo(tw, y); p.lineTo(tw - len, y);
      }
    });
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1 * u;
    ctx.save();
    ctx.translate(x0, cy - cas * ppk);
    this._strokeMarks(m);
    ctx.restore();
    // 숫자 (50kt 간격)
    ctx.font = this._fonts.f8b; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const k0 = Math.max(0, Math.floor((cas - th / 2 / ppk) / 50) * 50), k1 = cas + th / 2 / ppk;
    for (let kt = k0; kt <= k1; kt += 50) {
      const y = cy + (kt - cas) * ppk;
      if (y < ty0 + 7 * u || y > ty1 - 7 * u) continue;
      ctx.fillStyle = H_DIM;
      ctx.fillText(String(kt), x0 + 3 * u, y);
    }
    // 테이프 테두리
    ctx.strokeStyle = H_FAINT; ctx.lineWidth = 1 * u;
    ctx.beginPath(); ctx.moveTo(x0 + tw, ty0); ctx.lineTo(x0 + tw, ty1); ctx.stroke();
    ctx.restore();
    // 현재 CAS 박스
    const bw = 46 * u, bh = 18 * u, bx = x0 + tw + 3 * u, by = cy - bh / 2;
    ctx.fillStyle = 'rgba(0,14,10,0.62)'; ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1.2 * u; ctx.strokeRect(bx, by, bw, bh);
    this.txt(String(Math.round(s.cas * MS2KT)), bx + bw - 4 * u, by + bh / 2 + 0.5 * u, this._fonts.f14b, H_GREEN, 'right');
    ctx.fillStyle = H_GREEN;
    ctx.beginPath();
    ctx.moveTo(x0 + tw - 1 * u, cy); ctx.lineTo(x0 + tw + 4 * u, cy - 4 * u); ctx.lineTo(x0 + tw + 4 * u, cy + 4 * u);
    ctx.closePath(); ctx.fill();
    // 마하수 + G 하중 막대
    this.txt(`M ${s.M.toFixed(2)}`, x0, ty1 + 12 * u, this._fonts.f10b, C_WHITE, 'left');
    const gY = ty1 + 27 * u, gW = tw + 46 * u;
    this.txt(`G ${s.nz.toFixed(1)}`, x0, gY - 7 * u, this._fonts.f8b, s.nz > 8.5 ? C_AMBER : H_DIM, 'left');
    this.txt(`MAX ${fm.maxG.toFixed(1)}`, x0 + gW, gY - 7 * u, this._fonts.f7b, C_WHITE_DIM, 'right');
    this.bar(x0, gY, gW, 4.6 * u, s.nz / 12, s.nz > 8.5 ? C_AMBER : H_GREEN);
    ctx.fillStyle = C_WHITE_DIM; ctx.fillRect(x0 + gW * 0.75, gY - 2 * u, 1.2 * u, 8.6 * u);
    ctx.fillStyle = s.nz > 8.5 ? C_RED : H_DIM;
    ctx.fillRect(x0 + gW * clamp(fm.maxG / 12, 0, 1), gY - 1.6 * u, 1.4 * u, 7.8 * u);
  }
  _altTape(game, o) {
    const ctx = this.ctx, u = this.ui, fm = game.player.fm, s = fm.s;
    const tw = (o.compact ? 50 : 56) * u, th = o.tapeH;
    const x1 = o.gx1 - 12 * u, x0 = x1 - tw;
    const cy = o.cy;
    const alt = Math.max(0, fm.pos.y * M2FT);
    const ppf = th / (o.compact ? 12000 : 15500);
    const ty0 = cy - th / 2, ty1 = cy + th / 2;
    ctx.save();
    ctx.beginPath(); ctx.rect(x0 - 2 * u, ty0, tw + 4 * u, th); ctx.clip();
    ctx.fillStyle = 'rgba(0,14,10,0.20)'; ctx.fillRect(x0 - 2 * u, ty0, tw + 4 * u, th);
    // 눈금 (250ft 간격, 1000ft 마다 라벨)
    const m = this._marks(`alt${Math.round(ppf * 1000)}`, (p) => {
      for (let ft = 0; ft <= 80000; ft += 250) {
        const y = ft * ppf;
        const len = ft % 1000 === 0 ? 12 * u : 6 * u;
        p.moveTo(0, y); p.lineTo(len, y);
      }
    });
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1 * u;
    ctx.save();
    ctx.translate(x0, cy - alt * ppf);
    this._strokeMarks(m);
    ctx.restore();
    ctx.font = this._fonts.f8b; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    const f0 = Math.max(0, Math.floor((alt - th / 2 / ppf) / 1000) * 1000), f1 = alt + th / 2 / ppf;
    for (let ft = f0; ft <= f1; ft += 1000) {
      const y = cy + (ft - alt) * ppf;
      if (y < ty0 + 7 * u || y > ty1 - 7 * u) continue;
      ctx.fillStyle = H_DIM;
      ctx.fillText(`${Math.round(ft / 1000)}k`, x1 - 3 * u, y);
    }
    ctx.strokeStyle = H_FAINT; ctx.lineWidth = 1 * u;
    ctx.beginPath(); ctx.moveTo(x0, ty0); ctx.lineTo(x0, ty1); ctx.stroke();
    ctx.restore();
    // 현재 고도 박스
    const bw = 50 * u, bh = 18 * u, bx = x0 - 3 * u - bw, by = cy - bh / 2;
    ctx.fillStyle = 'rgba(0,14,10,0.62)'; ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1.2 * u; ctx.strokeRect(bx, by, bw, bh);
    this.txt(this.fmtAlt(fm.pos.y * M2FT), bx + bw - 4 * u, by + bh / 2 + 0.5 * u, this._fonts.f14b, H_GREEN, 'right');
    ctx.fillStyle = H_GREEN;
    ctx.beginPath();
    ctx.moveTo(x0 + 1 * u, cy); ctx.lineTo(x0 - 4 * u, cy - 4 * u); ctx.lineTo(x0 - 4 * u, cy + 4 * u);
    ctx.closePath(); ctx.fill();
    // 레이더 고도
    this.txt(`RALT ${this.fmtAlt(s.agl * M2FT)}`, x1, ty1 + 12 * u, this._fonts.f10b, C_WHITE, 'right');
    // 수직 속도계 (VSI)
    const vx = x1 + 3 * u, vw = 6 * u, vy0 = cy - 24 * u, vy1 = cy + 24 * u;
    ctx.strokeStyle = H_FAINT; ctx.lineWidth = 1 * u;
    ctx.strokeRect(vx, vy0, vw, vy1 - vy0);
    const vsi = clamp(s.vs * 196.85, -6000, 6000);
    const vp = vy1 - (vsi + 6000) / 12000 * (vy1 - vy0);
    ctx.fillStyle = Math.abs(vsi) > 3000 ? C_AMBER : H_GREEN;
    ctx.fillRect(vx + 1 * u, vp - 1 * u, vw - 2 * u, 2 * u);
    ctx.beginPath();
    if (vsi >= 0) { ctx.moveTo(vx + vw / 2, vp - 2 * u); ctx.lineTo(vx + vw / 2 - 2.6 * u, vp - 6 * u); ctx.lineTo(vx + vw / 2 + 2.6 * u, vp - 6 * u); }
    else { ctx.moveTo(vx + vw / 2, vp + 2 * u); ctx.lineTo(vx + vw / 2 - 2.6 * u, vp + 6 * u); ctx.lineTo(vx + vw / 2 + 2.6 * u, vp + 6 * u); }
    ctx.closePath(); ctx.fill();
    this.txt('VSI', vx + vw / 2, vy0 - 6 * u, this._fonts.f6b, C_WHITE_DIM, 'center');
  }

  // ------------------------------------------------------------------ 조종석 HUD (정합형, HUD 유리 영역 안만)
  drawConformal(game, cam) {
    const ctx = this.ctx, pl = game.player, fm = pl.fm, s = fm.s, u = this.ui;
    const W = this.W, H = this.H;
    // 유리: 보어사이트 투영점 기준. 위 = bs.y-0.20H, 아래 = min(bs.y+0.15H, 0.62H).
    const fwd = _hA.set(0, 0, -1).applyQuaternion(fm.quat);
    const bs = this.projDir(fwd, cam);
    if (!bs.front) return;
    const gy1 = Math.min(bs.y + H * 0.15, H * 0.62);
    const gy0 = Math.max(8, Math.min(bs.y - H * 0.20, gy1 - 120 * u));
    const gh = gy1 - gy0, gw = gh * 1.18;
    const gcx = clamp(bs.x, gw / 2 + 8, W - gw / 2 - 8);
    const gx0 = gcx - gw / 2, gx1 = gcx + gw / 2;
    // 조준 심볼은 실제 보어사이트 투영점 기준 (화면 고정점 사용 금지)
    const cx = bs.x, cy = bs.y;
    const hw = gw / 2, top = gy0, bot = gy1;
    ctx.save();
    ctx.beginPath(); ctx.rect(gx0, gy0, gw, gh); ctx.clip();

    this.hudStyle(u);
    ctx.font = this._fonts.f11;
    ctx.textBaseline = 'middle';

    // --- 피치 래더 (속도벡터 방위 기준, 양수 실선 / 음수 점선)
    const vel = _hB.copy(fm.vel);
    const spd = vel.length();
    const hspd = Math.hypot(vel.x, vel.z);
    const trk = spd > 15 ? Math.atan2(vel.x, -vel.z) : s.heading;
    const gam = spd > 15 ? s.gamma : s.theta;
    // 수직 비행에서는 방위가 흔들리니 기체 오른쪽 날개 방향으로 부드럽게 바꿈
    _hC.set(Math.cos(trk), 0, Math.sin(trk));
    let blend = 0;
    const gdeg = Math.abs(gam) * R2D;
    if (gdeg > 80) blend = Math.max(blend, Math.min((gdeg - 80) / 10, 1));
    if (hspd < 15) blend = Math.max(blend, Math.min((15 - hspd) / 15, 1));
    let trkS = trk;
    if (blend > 0) {
      _hD.set(1, 0, 0).applyQuaternion(fm.quat);
      _hC.lerp(_hD, blend).normalize();
      const noseAz = Math.atan2(fwd.x, -fwd.z);
      const dw = Math.atan2(Math.sin(noseAz - trk), Math.cos(noseAz - trk));
      trkS = trk + dw * blend;
    }
    const right = _hC;
    const dirAt = (p) => _r.set(Math.sin(trkS) * Math.cos(p), Math.sin(p), -Math.cos(trkS) * Math.cos(p));
    const pt = (dir, off) => this.projDir(_f.copy(dir).addScaledVector(right, off).normalize(), cam);
    const g0 = Math.round(gam * R2D / 5) * 5;
    ctx.lineWidth = 0.9 * u; // 래더는 외부 시점보다 약간 얇게
    for (let p = g0 - 30; p <= g0 + 30; p += 5) {
      if (p < -90 || p > 90) continue;
      const d = dirAt(p * D2R);
      if (p === 0) {
        const a = pt(d, -0.55), b = pt(d, -0.05), c = pt(d, 0.05), e = pt(d, 0.55);
        if (!a.front || !e.front) continue;
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.moveTo(c.x, c.y); ctx.lineTo(e.x, e.y); ctx.stroke();
        continue;
      }
      const w0 = 0.03, w1 = 0.07;
      const a = pt(d, -w1), b = pt(d, -w0), c = pt(d, w0), e = pt(d, w1);
      if (!a.front || !e.front) continue;
      // 유리 밖 바는 그리지 않음
      const mx = (a.x + e.x) / 2, my = (a.y + e.y) / 2;
      if (mx < gx0 + 4 || mx > gx1 - 4 || my < gy0 + 4 || my > gy1 - 4) continue;
      ctx.setLineDash(p < 0 ? [5 * u, 4 * u] : []);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      ctx.moveTo(c.x, c.y); ctx.lineTo(e.x, e.y);
      ctx.stroke();
      ctx.setLineDash([]);
      // 숫자는 우측에만 작게 (유리 안에 들어갈 때만)
      if (Math.abs(p) >= 10) {
        const dx = e.x - a.x, dy = e.y - a.y;
        const ang = Math.atan2(dy, dx);
        const nx = e.x + Math.cos(ang) * 10 * u, ny = e.y + Math.sin(ang) * 10 * u - 6 * u;
        if (nx > gx0 + 4 && nx < gx1 - 4 && ny > gy0 + 4 && ny < gy1 - 4) {
          ctx.font = this._fonts.f9;
          ctx.fillText(String(Math.abs(p)), nx, ny);
          ctx.font = this._fonts.f11;
        }
      }
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1.1 * u;

    // --- 비행경로 표시기 (FPM)
    let fpmX = cx, fpmY = cy;
    if (spd > 15) {
      const fp = this.projDir(vel.normalize(), cam);
      if (fp.front) { fpmX = fp.x; fpmY = fp.y; }
    }
    const m = 22 * u;
    const caged = fpmX < gcx - hw + m || fpmX > gcx + hw - m || fpmY < top + m || fpmY > bot - m;
    fpmX = clamp(fpmX, gcx - hw + m, gcx + hw - m); fpmY = clamp(fpmY, top + m, bot - m);
    ctx.beginPath(); ctx.arc(fpmX, fpmY, 6.5 * u, 0, Math.PI * 2);
    ctx.moveTo(fpmX - 6.5 * u, fpmY); ctx.lineTo(fpmX - 18 * u, fpmY);
    ctx.moveTo(fpmX + 6.5 * u, fpmY); ctx.lineTo(fpmX + 18 * u, fpmY);
    ctx.moveTo(fpmX, fpmY - 6.5 * u); ctx.lineTo(fpmX, fpmY - 13 * u); ctx.stroke();
    if (caged) {
      ctx.beginPath();
      ctx.moveTo(fpmX - 8 * u, fpmY - 8 * u); ctx.lineTo(fpmX + 8 * u, fpmY + 8 * u);
      ctx.moveTo(fpmX + 8 * u, fpmY - 8 * u); ctx.lineTo(fpmX - 8 * u, fpmY + 8 * u);
      ctx.stroke();
    }

    // --- 워터라인 (기수 기준선)
    ctx.beginPath();
    ctx.moveTo(cx - 26 * u, cy); ctx.lineTo(cx - 8 * u, cy); ctx.lineTo(cx - 4 * u, cy + 5 * u);
    ctx.moveTo(cx + 26 * u, cy); ctx.lineTo(cx + 8 * u, cy); ctx.lineTo(cx + 4 * u, cy + 5 * u);
    ctx.moveTo(cx, cy); ctx.lineTo(cx, cy + 5 * u);
    ctx.stroke();

    // --- 스크롤 테이프 (상단 방위 / 좌 속도 / 우 고도)
    const tapeH = clamp(gh * 0.50, 92 * u, 190 * u);
    this.drawFlightTapes(game, { cx, cy, gx0, gx1, top, bot, tapeH, compact: false });

    // --- 선택 무장 + 기관포 잔탄 (유리 좌하단)
    if (bot - 30 * u > cy + tapeH / 2 + 34 * u) {
      ctx.textAlign = 'left';
      this.txt(this.wShort(game), gx0 + 12 * u, bot - 30 * u, this._fonts.f11b, C_WHITE, 'left');
      if (pl.weapon === 'GUN' || pl.gunAlways) {
        const gbw = 52 * u, gfrac = clamp(fm.ammo / 940, 0, 1);
        this.bar(gx0 + 12 * u, bot - 21 * u, gbw, 3.6 * u, gfrac, gfrac < 0.2 ? C_AMBER : H_GREEN);
        this.txt(String(Math.round(fm.ammo)), gx0 + 12 * u + gbw + 4 * u, bot - 19.5 * u, this._fonts.f8b, C_WHITE_DIM, 'left');
      }
    }
    // 패드락 표시 (시점 고정 중)
    if (game.padlock && pl.lock && pl.lock.alive) {
      this.txt('PADLOCK', gx0 + 12 * u, gy0 + 14 * u, this._fonts.f8b, C_CYAN_DIM, 'left');
    }

    // --- 무장 조준 심볼
    this.drawWeaponSymbology(game, cam, { cx, cy, hw, top, bot });
    // --- 경고 (HUD 안)
    this.drawWarnings(game, cx, cy + 58 * u);
    this.haloOff();
    ctx.restore();
  }

  fmtAlt(ft) {
    ft = Math.round(ft / 10) * 10;
    if (ft >= 1000) return `${Math.floor(ft / 1000)},${String(ft % 1000).padStart(3, '0')}`;
    return String(ft);
  }
  // 작은 HUD 숫자 박스 (단정한 헤어라인)
  hudBox(x, y, w, h, txt) {
    const ctx = this.ctx, u = this.ui;
    ctx.strokeRect(x, y, w, h);
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.font = this._fonts.f14b || `600 ${Math.round(this.fz(14))}px ${MONO}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(txt, x + w - 5 * u, y + h / 2 + 1);
    ctx.restore();
  }
  // 예전 box API 유지 (외부 시점용 별칭)
  box(x, y, w, h, txt) { this.hudBox(x, y, w, h, txt); }
  // 선택 무장 짧게 (예: 'SRM 4')
  wShort(game) {
    const pl = game.player;
    if (pl.weapon === 'GUN') return `GUN ${Math.round(pl.fm.ammo)}`;
    if (pl.weapon === 'SRM') return `SRM ${pl.stores.aim9}`;
    return `MRM ${pl.stores.aim120}`;
  }

  // ------------------------------------------------------------------ 외부/추적 시점: 중앙 축소·간소화 HUD
  drawExternal(game, cam) {
    const ctx = this.ctx, pl = game.player, fm = pl.fm, s = fm.s, u = this.ui;
    const W = this.W, H = this.H;
    const cx = W / 2, cy = H * 0.44;
    const gx0 = cx - Math.min(W / 2 - 16 * u, 330 * u);
    const gx1 = cx + Math.min(W / 2 - 16 * u, 330 * u);
    ctx.save();
    this.hudStyle(u);
    ctx.font = this._fonts.f11;
    ctx.textBaseline = 'middle';
    // 스크롤 테이프 (축소판)
    this.drawFlightTapes(game, { cx, cy, gx0, gx1, top: cy - 116 * u, bot: cy + 116 * u, tapeH: 170 * u, compact: true });
    // 중앙 워터라인 십자
    ctx.beginPath();
    ctx.moveTo(cx - 22 * u, cy); ctx.lineTo(cx - 7 * u, cy);
    ctx.moveTo(cx + 7 * u, cy); ctx.lineTo(cx + 22 * u, cy);
    ctx.moveTo(cx, cy - 8 * u); ctx.lineTo(cx, cy - 2 * u);
    ctx.stroke();
    // 무장 조준(표적 박스/조준점만)
    this.drawWeaponSymbology(game, cam, { cx, cy: H / 2, hw: W / 2, top: 0, bot: H, external: true });
    // 선택 무장
    const wy = cy + 126 * u;
    this.txt(this.wShort(game), cx, wy, this._fonts.f10b, C_WHITE, 'center');
    if (pl.weapon === 'GUN' || pl.gunAlways) {
      const gbw = 56 * u;
      this.bar(cx - gbw / 2, wy + 9 * u, gbw, 3.4 * u, clamp(fm.ammo / 940, 0, 1), fm.ammo < 190 ? C_AMBER : H_GREEN);
    }
    this.drawWarnings(game, cx, H * 0.66);
    this.haloOff();
    ctx.restore();
  }

  // ------------------------------------------------------------------ 무장 심볼 (기존 기능 유지, 선만 정갈하게)
  drawWeaponSymbology(game, cam, box) {
    const ctx = this.ctx, pl = game.player, fm = pl.fm, f = this.f, u = this.ui;
    const tgt = pl.lock;
    const wpn = pl.weapon;
    const fwd = _hA.set(0, 0, -1).applyQuaternion(fm.quat);
    const bs = this.projDir(fwd, cam);
    this.hudStyle(u);
    ctx.font = this._fonts.f11;
    // 표적 지정 박스 (TD box)
    if (tgt && tgt.alive) {
      const p = this.project(tgt.fm.pos, cam);
      const range = tgt.fm.pos.distanceTo(fm.pos);
      const los = _r.subVectors(tgt.fm.pos, fm.pos).normalize();
      const vc = -los.dot(_v.subVectors(tgt.fm.vel, fm.vel));
      const inBox = p.front && p.x > box.cx - box.hw && p.x < box.cx + box.hw && p.y > box.top && p.y < box.bot;
      if (inBox) {
        ctx.strokeRect(p.x - 12 * u, p.y - 12 * u, 24 * u, 24 * u);
      } else if (bs.front) {
        const ang = Math.acos(clamp(fwd.dot(los), -1, 1)) * R2D;
        const dir = p.front ? Math.atan2(p.y - bs.y, p.x - bs.x) : Math.atan2(-(p.y - bs.y), -(p.x - bs.x));
        ctx.beginPath(); ctx.moveTo(bs.x, bs.y); ctx.lineTo(bs.x + Math.cos(dir) * 60 * u, bs.y + Math.sin(dir) * 60 * u); ctx.stroke();
        ctx.textAlign = 'center'; ctx.fillText(Math.round(ang) + '°', bs.x + Math.cos(dir) * 74 * u, bs.y + Math.sin(dir) * 74 * u);
      }
      // 표적 거리/접근 속도 (해리 단위 통일)
      if (box.external) {
        ctx.textAlign = 'right';
        ctx.fillText(`${(range / NM).toFixed(1)} NM`, this.W / 2 + 150 * u, this.H * 0.44 + 40 * u);
        ctx.fillText(`${Math.round(vc * MS2KT)}`, this.W / 2 + 150 * u, this.H * 0.44 + 53 * u);
      } else {
        const ry = box.bot - 30 * u;
        ctx.textAlign = 'right';
        this.txt(`${(range / NM).toFixed(1)} NM`, box.cx + box.hw - 12 * u, ry, this._fonts.f10b, C_WHITE, 'right');
        this.txt(`Vc ${Math.round(vc * MS2KT)}`, box.cx + box.hw - 12 * u, ry + 12 * u, this._fonts.f8b, C_WHITE_DIM, 'right');
      }
      // 기관포 리드 조준점 (LCOS)
      if ((wpn === 'GUN' || pl.gunAlways) && range < 3000) {
        const lead = gunLead(pl, tgt, _hB);
        const lp = this.projDir(lead.dir, cam);
        if (lp.front) {
          ctx.beginPath(); ctx.arc(lp.x, lp.y, 20 * u, 0, Math.PI * 2); ctx.stroke();
          ctx.beginPath(); ctx.arc(lp.x, lp.y, 1.8 * u, 0, Math.PI * 2); ctx.fill();
          const frac = clamp(range / 2200, 0, 1);
          ctx.lineWidth = 3 * u;
          ctx.beginPath(); ctx.arc(lp.x, lp.y, 20 * u, -Math.PI / 2, -Math.PI / 2 + frac * Math.PI * 2); ctx.stroke();
          ctx.lineWidth = 1.1 * u;
          const err = Math.hypot(lp.x - bs.x, lp.y - bs.y);
          if (range < 1100 && err < 22 * u) { ctx.textAlign = 'center'; if (this.blink < 0.6) ctx.fillText('SHOOT', bs.x, bs.y + 44 * u); }
        }
      }
    }
    if ((wpn === 'GUN' || pl.gunAlways) && !(tgt && tgt.alive && tgt.fm.pos.distanceTo(fm.pos) < 3000) && bs.front) {
      ctx.beginPath(); ctx.arc(bs.x, bs.y + Math.tan(1.5 * D2R) * f, Math.tan(1.6 * D2R) * f, 0, Math.PI * 2); ctx.stroke();
    }
    if (wpn === 'SRM') {
      const st = pl.seeker;
      if (st.target) {
        const p = this.project(st.target.fm.pos, cam);
        if (p.front) { ctx.beginPath(); ctx.arc(p.x, p.y, 14 * u, 0, Math.PI * 2); ctx.stroke(); }
      } else if (bs.front) {
        ctx.beginPath(); ctx.arc(bs.x, bs.y, Math.tan(3 * D2R) * f, 0, Math.PI * 2); ctx.stroke();
      }
    }
    if (wpn === 'MRM' && bs.front) {
      ctx.beginPath(); ctx.arc(bs.x, bs.y, Math.tan(10 * D2R) * f, 0, Math.PI * 2); ctx.stroke();
    }
    // DLZ 세로 눈금 (테이프와 겹치지 않게 안쪽에 배치)
    if ((wpn === 'MRM' || wpn === 'SRM') && tgt && tgt.alive) {
      const dlz = pl.dlz(wpn, tgt);
      const x = box.external ? this.W / 2 + 176 * u : box.cx + box.hw - 128 * u;
      const y0 = box.external ? this.H * 0.3 : box.top + 54 * u, h = (box.external ? 130 : 110) * u;
      const scale = dlz.rMax * 1.3;
      const yOf = (r) => y0 + h - clamp(r / scale, 0, 1) * h;
      ctx.beginPath(); ctx.moveTo(x, yOf(dlz.rMin)); ctx.lineTo(x, yOf(dlz.rMax)); ctx.stroke();
      for (const r of [dlz.rMin, dlz.rMax]) { ctx.beginPath(); ctx.moveTo(x - 5 * u, yOf(r)); ctx.lineTo(x + 5 * u, yOf(r)); ctx.stroke(); }
      ctx.fillRect(x - 3 * u, yOf(dlz.rNe), 6 * u, Math.max(0, yOf(dlz.rMin) - yOf(dlz.rNe)));
      const ry = yOf(dlz.range);
      ctx.beginPath(); ctx.moveTo(x - 7 * u, ry); ctx.lineTo(x - 15 * u, ry - 4 * u); ctx.lineTo(x - 15 * u, ry + 4 * u); ctx.closePath(); ctx.fill();
      if (dlz.inRange && bs.front && this.blink < 0.6) { ctx.textAlign = 'center'; ctx.fillText('SHOOT', bs.x, bs.y + 44 * u); }
    }
  }

  // 경고는 최대 2개만, 미사일 경보는 크게. 그 외는 조용히.
  drawWarnings(game, x, y) {
    const ctx = this.ctx, u = this.ui, w = game.player.warnings;
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const show = this.blink < 0.55;
    const crit = w.filter(k => /MISSILE|PULL/i.test(k.text));
    const rest = w.filter(k => !/MISSILE|PULL/i.test(k.text)).slice(0, 1);
    let yy = y;
    for (const k of [...crit, ...rest]) {
      if (k.blink && !show) { yy += 22 * u; continue; }
      const big = /MISSILE|PULL/i.test(k.text);
      ctx.font = big ? this._fonts.f17b : this._fonts.f12b;
      ctx.fillStyle = k.color === '#ff4040' ? C_RED : (k.color === '#ffc24a' ? C_AMBER : H_GREEN);
      ctx.fillText(k.text, x, yy);
      yy += (big ? 24 : 17) * u;
    }
    // 미사일 경보 방향 화살 (작게)
    for (const mdir of game.player.threatDirs || []) {
      ctx.save();
      ctx.translate(x, y - 110 * u);
      ctx.rotate(mdir);
      ctx.fillStyle = C_RED;
      ctx.beginPath(); ctx.moveTo(0, -80 * u); ctx.lineTo(-7 * u, -66 * u); ctx.lineTo(7 * u, -66 * u); ctx.closePath(); ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ 표적 마커 (식별 보조 — 문자 최소화)
  drawTargets(game, cam, cockpit) {
    const ctx = this.ctx, pl = game.player, u = this.ui;
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1.1 * u;
    ctx.font = this._fonts.f10;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const e of game.aircraft) {
      if (e === pl || !e.alive) continue;
      const d = e.fm.pos.distanceTo(pl.fm.pos);
      if (d > 60000) continue;
      const p = this.project(e.fm.pos, cam);
      if (!p.front || p.x < 0 || p.x > this.W || p.y < 0 || p.y > this.H) continue;
      const locked = pl.lock === e;
      const hostile = e.side !== pl.side;
      ctx.strokeStyle = ctx.fillStyle = locked ? C_RED : (hostile ? C_AMBER : H_DIM);
      const r = 6 * u, oy = 10 * u;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r - oy); ctx.lineTo(p.x + r, p.y - oy); ctx.lineTo(p.x, p.y + r - oy); ctx.lineTo(p.x - r, p.y - oy);
      ctx.closePath(); ctx.stroke();
      // 거리는 록온 표적만 (다른 표시와 같은 해리 단위)
      if (locked) ctx.fillText(`${(d / NM).toFixed(1)} NM`, p.x, p.y - oy - r - 9 * u);
    }
    // 미사일: 아군(흰 점), 적(빨강 점멸)
    for (const m of game.weapons.missiles) {
      if (!m.alive) continue;
      const p = this.project(m.pos, cam);
      if (!p.front) continue;
      if (m.owner === pl) { ctx.strokeStyle = C_WHITE_DIM; ctx.beginPath(); ctx.arc(p.x, p.y, 2.5 * u, 0, Math.PI * 2); ctx.stroke(); }
      else if (this.blink < 0.6) { ctx.fillStyle = C_RED; ctx.beginPath(); ctx.arc(p.x, p.y, 3 * u, 0, Math.PI * 2); ctx.fill(); }
    }
    ctx.restore();
  }

  // ================================================================== 좌하단 전술 상태 MFD
  // 배치 계산은 정적 레이어와 가변 레이어가 공유한다 (좌표 어긋남 방지)
  _panelLayout(w, h) {
    const u = this.ui;
    const inset = 11 * u;
    const px = inset, py = inset, pw = w - inset * 2, ph = h - inset * 2;
    const headH = 13 * u;
    const chipH = 19 * u;
    const engY = py + headH;
    const engH = 73 * u;
    const cenY = engY + engH + 5 * u;
    const chipY = py + ph - chipH;
    const cenH = chipY - 5 * u - cenY;
    const gR = 20 * u, gY = engY + 26 * u;
    const g1X = px + 27 * u, g2X = px + 79 * u;
    const fx = px + 106 * u, fw = pw - 106 * u - 1 * u;
    const afX = px + 46 * u, afY = cenY + cenH * 0.52, afL = Math.min(cenH - 6 * u, 92 * u);
    const rx = px + 96 * u, rw = pw - 96 * u - 1 * u;
    const chipGap = 4 * u, chipW = (pw - chipGap * 5) / 6;
    return { inset, px, py, pw, ph, headH, engY, engH, cenY, cenH, chipY, chipH, gR, gY, g1X, g2X, fx, fw, afX, afY, afL, rx, rw, chipGap, chipW };
  }

  // 2겹 브러시드 티타늄 베젤 + 모서리 볼트 + OSB 버튼 (한 번만 굽는다)
  _bezel(w, h, kind) {
    const u = this.ui, dpr = this.dpr;
    const key = `${kind}${Math.round(w)}x${Math.round(h)}@${Math.round(dpr * 100)}@${Math.round(u * 100)}`;
    let hit = this._bezelCache.get(key);
    if (hit) return hit;
    const { cv, c } = this._mk(w, h);
    // 1겹: 바깥 브러시드 금속
    let g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#545d68'); g.addColorStop(0.26, '#39424c'); g.addColorStop(0.74, '#242b33'); g.addColorStop(1, '#12161b');
    c.fillStyle = g; c.fillRect(0, 0, w, h);
    // 금속 결 (가로 미세선)
    c.fillStyle = 'rgba(255,255,255,0.035)';
    for (let yy = 2 * u; yy < h; yy += 3 * u) c.fillRect(0, yy, w, 1);
    // 2겹: 안쪽 프레임
    const b1 = 5.5 * u;
    g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#272e36'); g.addColorStop(1, '#090c10');
    c.fillStyle = g; c.fillRect(b1, b1, w - b1 * 2, h - b1 * 2);
    c.strokeStyle = 'rgba(255,255,255,0.10)'; c.lineWidth = 1;
    c.strokeRect(b1 + 0.5, b1 + 0.5, w - b1 * 2 - 1, h - b1 * 2 - 1);
    // OSB 소프트키 버튼
    const nub = (nx, ny, nw, nh) => {
      c.fillStyle = '#333b44'; c.fillRect(nx, ny, nw, nh);
      c.strokeStyle = 'rgba(255,255,255,0.16)'; c.lineWidth = 1;
      c.strokeRect(nx + 0.5, ny + 0.5, nw - 1, nh - 1);
      c.fillStyle = 'rgba(125,255,154,0.20)';
      c.fillRect(nx + 1.2, ny + nh - 1.4, nw - 2.4, 0.9);
    };
    if (kind === 'mfd') {
      for (let i = 0; i < 4; i++) {
        const nx = 3 * u + (w - 6 * u - 8 * u) * (i / 3);
        nub(nx, 1.6 * u, 8 * u, 2.6 * u);
        nub(nx, h - 4.2 * u, 8 * u, 2.6 * u);
      }
      for (let i = 0; i < 3; i++) {
        const ny = 3 * u + (h - 6 * u - 6 * u) * (i / 2);
        nub(1.6 * u, ny, 2.6 * u, 6 * u);
        nub(w - 4.2 * u, ny, 2.6 * u, 6 * u);
      }
    } else {
      for (let i = 0; i < 3; i++) {
        const nx = 4 * u + (w - 8 * u - 9 * u) * (i / 2);
        nub(nx, 1.6 * u, 9 * u, 2.8 * u);
        nub(nx, h - 4.4 * u, 9 * u, 2.8 * u);
      }
      for (let i = 0; i < 3; i++) {
        const ny = 5 * u + (h - 10 * u - 9 * u) * (i / 2);
        nub(1.6 * u, ny, 2.8 * u, 9 * u);
        nub(w - 4.4 * u, ny, 2.8 * u, 9 * u);
      }
    }
    // 화면 유리
    const scr = 11 * u;
    c.fillStyle = 'rgba(3,8,7,0.96)';
    c.fillRect(scr, scr, w - scr * 2, h - scr * 2);
    // 모서리 볼트 4개 + 일자 홈
    for (const [sx, sy] of [[3.2 * u, 3.2 * u], [w - 3.2 * u, 3.2 * u], [3.2 * u, h - 3.2 * u], [w - 3.2 * u, h - 3.2 * u]]) {
      const rg = c.createRadialGradient(sx - 0.8, sy - 0.8, 0.4, sx, sy, 3.2 * u);
      rg.addColorStop(0, '#5b6570'); rg.addColorStop(1, '#12161a');
      c.fillStyle = rg;
      c.beginPath(); c.arc(sx, sy, 2.6 * u, 0, TAU); c.fill();
      c.strokeStyle = 'rgba(0,0,0,0.7)'; c.lineWidth = 1; c.stroke();
      c.strokeStyle = 'rgba(220,228,236,0.5)';
      c.beginPath(); c.moveTo(sx - 1.5 * u, sy + 0.8 * u); c.lineTo(sx + 1.5 * u, sy - 0.8 * u); c.stroke();
    }
    // 유리 반사 (굽기 때만 그라디언트 생성)
    c.save();
    c.beginPath(); c.rect(scr, scr, w - scr * 2, h - scr * 2); c.clip();
    const gl = c.createLinearGradient(scr, scr, w - scr, h - scr);
    gl.addColorStop(0, 'rgba(255,255,255,0.055)'); gl.addColorStop(0.4, 'rgba(255,255,255,0.012)'); gl.addColorStop(0.62, 'rgba(255,255,255,0)');
    c.fillStyle = gl; c.fillRect(scr, scr, w - scr * 2, h - scr * 2);
    c.restore();
    // 스크린 헤어라인
    c.strokeStyle = 'rgba(110,226,255,0.16)'; c.lineWidth = 1;
    c.strokeRect(scr - 0.5, scr - 0.5, w - scr * 2 + 1, h - scr * 2 + 1);
    if (this._bezelCache.size > 16) this._bezelCache.clear();
    const out = { cv, scr, b1 };
    this._bezelCache.set(key, out);
    return out;
  }

  // MFD 정적 레이어: 섹션 구분선, 게이지 뒤판, 눈금, 칩 프레임, 고정 라벨
  _panelStatic(w, h, L) {
    const u = this.ui;
    const key = `PS${Math.round(w)}x${Math.round(h)}@${Math.round(this.dpr * 100)}@${Math.round(u * 100)}`;
    let hit = this._bezelCache.get(key);
    if (hit) return hit;
    const { cv, c } = this._mk(w, h);
    const F = this._fonts;
    const T = (t, x, y, font, color, align) => {
      c.font = font; c.fillStyle = color; c.textAlign = align || 'left'; c.textBaseline = 'middle';
      c.fillText(t, x, y);
    };
    const frame = (x, y, w2, h2) => { c.strokeStyle = 'rgba(140,205,190,0.20)'; c.lineWidth = 1; c.strokeRect(x, y, w2, h2); };
    // 상단 OSB 소프트키 라벨
    const lbl = ['ENG', 'WPN', 'SYS', 'CHK'];
    const lx = [0.13, 0.38, 0.63, 0.88];
    for (let i = 0; i < 4; i++) T(lbl[i], L.px + L.pw * lx[i], L.py + L.headH * 0.55, F.f7b, 'rgba(112,226,255,0.60)', 'center');
    c.strokeStyle = 'rgba(110,226,255,0.16)'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(L.px, L.engY - 2 * u); c.lineTo(L.px + L.pw, L.engY - 2 * u); c.stroke();

    // --- 엔진 뒤판
    T('F100-PW-220', L.px + 2 * u, L.engY + L.engH - 6 * u, F.f6b, 'rgba(232,242,236,0.26)', 'left');
    for (let i = 0; i < 2; i++) {
      const gx = L.g1X + i * (L.g2X - L.g1X);
      c.strokeStyle = 'rgba(140,205,190,0.15)'; c.lineWidth = 2.6 * u;
      c.beginPath(); c.arc(gx, L.gY, L.gR, Math.PI * 0.75, Math.PI * 2.25); c.stroke();
      for (let k = 0; k <= 6; k++) {
        const a = Math.PI * 0.75 + Math.PI * 1.5 * (k / 6);
        c.strokeStyle = k % 2 === 0 ? 'rgba(140,205,190,0.42)' : 'rgba(140,205,190,0.22)';
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(gx + Math.cos(a) * (L.gR + 1.6 * u), L.gY + Math.sin(a) * (L.gR + 1.6 * u));
        c.lineTo(gx + Math.cos(a) * (L.gR + 4.6 * u), L.gY + Math.sin(a) * (L.gR + 4.6 * u));
        c.stroke();
      }
      // A/B 발광 막대 프레임
      const abY = L.engY + 52 * u, abW = 40 * u;
      frame(gx - abW / 2, abY, abW, 4.5 * u);
      T('A/B', gx + abW / 2, abY - 4 * u, F.f6b, 'rgba(232,242,236,0.26)', 'right');
    }
    // --- 스로틀 / 연료
    T('THR', L.fx, L.engY + 8 * u, F.f7b, 'rgba(232,242,236,0.34)', 'left');
    frame(L.fx + 22 * u, L.engY + 5.5 * u, L.fw - 22 * u, 5 * u);
    T('FUEL', L.fx, L.engY + 26 * u, F.f7b, 'rgba(232,242,236,0.34)', 'left');
    frame(L.fx + 22 * u, L.engY + 23.5 * u, L.fw - 22 * u, 6 * u);
    // --- 중앙 구분선
    c.strokeStyle = 'rgba(110,226,255,0.16)'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(L.px, L.cenY - 2.5 * u); c.lineTo(L.px + L.pw, L.cenY - 2.5 * u); c.stroke();
    // --- 무장/기체
    T('M61A1 20MM', L.rx, L.cenY + 8 * u, F.f7b, 'rgba(232,242,236,0.34)', 'left');
    frame(L.rx, L.cenY + 15 * u, L.rw, 4.6 * u);
    const bx0 = L.rx, by0 = L.cenY + 24 * u, bW = 54 * u, bH = 21 * u;
    frame(bx0, by0, bW, bH); frame(bx0 + bW + 6 * u, by0, bW, bH); frame(bx0 + (bW + 6 * u) * 2, by0, L.rw - (bW + 6 * u) * 2, bH);
    T('FLR', bx0 + 3 * u, by0 + 5 * u, F.f6b, 'rgba(232,242,236,0.34)', 'left');
    T('CHF', bx0 + bW + 9 * u, by0 + 5 * u, F.f6b, 'rgba(232,242,236,0.34)', 'left');
    T('WPN', bx0 + (bW + 6 * u) * 2 + 3 * u, by0 + 5 * u, F.f6b, 'rgba(232,242,236,0.34)', 'left');
    // --- 기체 손상 막대
    T('HULL', L.rx, L.cenY + 58 * u, F.f7b, 'rgba(232,242,236,0.34)', 'left');
    frame(L.rx, L.cenY + 64 * u, L.rw, 6 * u);
    for (let i = 1; i < 10; i++) {
      c.fillStyle = 'rgba(140,205,190,0.18)';
      c.fillRect(L.rx + L.rw * i / 10, L.cenY + 64 * u, 1, 6 * u);
    }
    // --- 하단 시스템 칩 프레임
    for (let i = 0; i < 6; i++) {
      const cx0 = L.px + i * (L.chipW + L.chipGap);
      c.strokeStyle = 'rgba(140,205,190,0.20)'; c.lineWidth = 1;
      c.strokeRect(cx0, L.chipY, L.chipW, L.chipH);
    }
    c.strokeStyle = 'rgba(110,226,255,0.14)'; c.lineWidth = 1;
    c.beginPath(); c.moveTo(L.px, L.chipY - 3.5 * u); c.lineTo(L.px + L.pw, L.chipY - 3.5 * u); c.stroke();
    if (this._bezelCache.size > 20) this._bezelCache.clear();
    const out = { cv };
    this._bezelCache.set(key, out);
    return out;
  }

  drawPanel(game) {
    const ctx = this.ctx, pl = game.player, fm = pl.fm, u = this.ui;
    const F = this._fonts;
    const w = 300 * u, h = 226 * u, x = 10 * u, y = this.H - h - 10 * u;
    this.haloOff();
    ctx.save();
    ctx.shadowBlur = 0;
    const bz = this._bezel(w, h, 'mfd');
    ctx.drawImage(bz.cv, x, y, w, h);
    const L = this._panelLayout(w, h);
    ctx.drawImage(this._panelStatic(w, h, L).cv, x, y, w, h);
    const X = x, Y = y;

    // --- 엔진 원호 게이지 + A/B 발광
    for (let i = 0; i < 2; i++) {
      const en = fm.engines[i];
      const gx = X + L.g1X + i * (L.g2X - L.g1X), gy = Y + L.gY, r = L.gR;
      const a0 = Math.PI * 0.75, a1 = Math.PI * 2.25;
      const frac = clamp(en.n / 1.05, 0, 1);
      const col = en.failed ? C_RED : (en.ab > 0.05 ? C_AMBER : H_GREEN);
      ctx.strokeStyle = col; ctx.lineWidth = 3.2 * u;
      ctx.beginPath(); ctx.arc(gx, gy, r, a0, a0 + (a1 - a0) * frac); ctx.stroke();
      ctx.lineWidth = 1;
      // 바늘 끝 표시
      const av = a0 + (a1 - a0) * frac;
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(gx + Math.cos(av) * r, gy + Math.sin(av) * r, 1.9 * u, 0, TAU); ctx.fill();
      this.txt(i === 0 ? 'L' : 'R', gx - 12 * u, gy - 7 * u, F.f7b, C_WHITE_DIM, 'center');
      if (en.failed) {
        this.txt('FAIL', gx, gy + 2 * u, F.f9b, this.blink < 0.5 ? C_RED : C_AMBER, 'center');
      } else {
        this.txt(String(Math.round(en.n * 100)), gx - 1.5 * u, gy + 2 * u, F.f12b, col, 'right');
        this.txt('%', gx + 1.5 * u, gy + 3.5 * u, F.f7, C_WHITE_DIM, 'left');
      }
      // A/B 막대 (점화 시 앰버/오렌지 발광)
      const abY = Y + L.engY + 52 * u, abW = 40 * u, abX = gx - abW / 2;
      if (en.ab > 0.02 && !en.failed) {
        const fa = clamp(en.ab, 0, 1);
        ctx.fillStyle = 'rgba(255,150,60,0.26)';
        ctx.fillRect(abX - 1.2 * u, abY - 1.4 * u, abW * fa + 2.4 * u, 7.3 * u);
        ctx.fillStyle = en.ab > 0.6 ? C_ORANGE : C_AMBER;
        ctx.fillRect(abX, abY, abW * fa, 4.5 * u);
        this.txt(`AB${Math.max(1, Math.ceil(en.ab * 5))}`, abX + abW, abY + 8.5 * u, F.f6b, C_AMBER, 'right');
      }
    }
    // --- 스로틀 / 연료
    const fx = X + L.fx, fw = L.fw;
    this.bar(fx + 22 * u, Y + L.engY + 5.5 * u, fw - 22 * u, 5 * u, clamp(fm.ctl.throttle, 0, 1), fm.ctl.throttle > 0.8 ? C_AMBER : H_GREEN);
    const fuelLb = fm.fuel * KG2LB;
    const fuelFrac = clamp(fuelLb / 13500, 0, 1);
    const fuelCol = fuelLb < 2500 ? (this.blink < 0.5 ? C_RED : C_AMBER) : H_GREEN;
    this.bar(fx + 22 * u, Y + L.engY + 23.5 * u, fw - 22 * u, 6 * u, fuelFrac, fuelCol);
    // 연료 정밀 눈금 (10% 간격)
    ctx.fillStyle = 'rgba(6,14,12,0.55)';
    for (let k = 1; k < 10; k++) ctx.fillRect(fx + 22 * u + (fw - 22 * u) * k / 10, Y + L.engY + 23.5 * u, 1, 6 * u);
    // 연료 % + BINGO
    this.txt(`${Math.round(fuelFrac * 100)}%`, fx + fw, Y + L.engY + 37 * u, F.f9b, fuelCol, 'right');
    this.txt(`${(fuelLb / 1000).toFixed(1)}k LB`, fx + 22 * u, Y + L.engY + 37 * u, F.f8, C_WHITE_DIM, 'left');
    if (fuelLb < 2500) this.txt('BINGO', fx, Y + L.engY + 37 * u, F.f8b, this.blink < 0.5 ? C_RED : C_AMBER, 'left');
    // 연료 소모율 / 총중량
    this.txt(`FF ${(fm.s.ff * 3.6).toFixed(1)} T/H`, fx, Y + L.engY + 50 * u, F.f7, C_WHITE_DIM, 'left');
    this.txt(`M ${(fm.mass / 1000).toFixed(1)} T`, fx + fw, Y + L.engY + 50 * u, F.f7, C_WHITE_DIM, 'right');

    // --- 중앙: F-15C 탑뷰 와이어프레임
    const hp = clamp(fm.hp, 0, 100);
    const tone = hp >= 70 ? 0 : (hp >= 35 ? 1 : 2);
    this._drawAirframe(X + L.afX, Y + L.afY, L.afL, tone, pl);

    // --- 중앙 우측: 기관포 / 카운터 / 무장 / 손상
    const rx = X + L.rx, rw = L.rw;
    this.bar(rx, Y + L.cenY + 15 * u, rw, 4.6 * u, clamp(fm.ammo / 940, 0, 1), fm.ammo < 190 ? C_AMBER : H_GREEN);
    this.txt(String(Math.round(fm.ammo)), rx + rw, Y + L.cenY + 8 * u, F.f10b, fm.ammo < 190 ? C_AMBER : C_WHITE, 'right');
    const bx0 = rx, by0 = Y + L.cenY + 24 * u, bW = 54 * u, bH = 21 * u;
    this.txt(String(pl.flares), bx0 + bW - 3 * u, by0 + 15 * u, F.f11b, pl.flares <= 5 ? C_AMBER : H_GREEN, 'right');
    this.txt(String(pl.chaff), bx0 + bW + 6 * u + bW - 3 * u, by0 + 15 * u, F.f11b, pl.chaff <= 5 ? C_AMBER : H_GREEN, 'right');
    this.txt(this.wShort(game), bx0 + (bW + 6 * u) * 2 + 3 * u, by0 + 15 * u, F.f9b, C_WHITE, 'left');
    // 미사일 잔탄 요약
    this.txt(`9X ${pl.stores.aim9}   120C ${pl.stores.aim120}`, rx, Y + L.cenY + 51 * u, F.f8, C_WHITE_DIM, 'left');
    // 기체 손상 막대 (10칸)
    const hpCol = tone === 0 ? H_GREEN : (tone === 1 ? C_AMBER : C_RED);
    for (let i = 0; i < 10; i++) {
      const on = hp >= (i + 1) * 10;
      ctx.fillStyle = on ? hpCol : 'rgba(232,242,236,0.08)';
      ctx.fillRect(rx + rw * i / 10 + 0.8, Y + L.cenY + 64 * u, rw / 10 - 1.6, 6 * u);
    }
    this.txt(`${Math.round(hp)}`, rx + rw, Y + L.cenY + 58 * u, F.f8b, hpCol, 'right');
    // 추적 상태
    const ntrk = game.radar ? [...game.radar.tracks.values()].filter(tr => tr.a.side !== pl.side).length : 0;
    this.txt(`RDR ${pl.lock ? 'STT' : 'RWS'}`, rx, Y + L.cenY + 77 * u, F.f7b, pl.lock ? C_RED : C_CYAN_DIM, 'left');
    this.txt(`TRK ${ntrk}`, rx + rw, Y + L.cenY + 77 * u, F.f7b, C_WHITE_DIM, 'right');

    // --- 하단 시스템 칩
    const chips = [
      ['CAS', fm.casOn, H_GREEN],
      ['GEAR', fm.gearPos > 0.5, fm.gearPos > 0.99 ? C_WHITE : C_AMBER],
      ['FLAP', fm.flapPos > 0.5, C_AMBER],
      ['BRK', fm.ctl.brake > 0.1, C_AMBER],
      [`G ${fm.s.nz.toFixed(1)}`, true, fm.s.nz > 8.5 ? C_AMBER : C_CYAN],
      [`MAX ${fm.maxG.toFixed(1)}`, fm.maxG > 9, fm.maxG > 9 ? C_AMBER : C_CYAN],
    ];
    for (let i = 0; i < 6; i++) {
      const cx0 = X + L.px + i * (L.chipW + L.chipGap);
      const [label, on, col] = chips[i];
      if (on) {
        ctx.fillStyle = i >= 4 ? 'rgba(112,226,255,0.16)' : 'rgba(112,226,255,0.12)';
        ctx.fillRect(cx0 + 0.8, Y + L.chipY + 0.8, L.chipW - 1.6, L.chipH - 1.6);
      }
      this.txt(label, cx0 + L.chipW / 2, Y + L.chipY + L.chipH / 2 + 0.5 * u, F.f7b, on ? col : 'rgba(232,242,236,0.30)', 'center');
    }
    ctx.restore();
  }

  // F-15C 탑뷰 와이어프레임: 상태별 3가지 색만 오프스크린에 굽고 스테이션 점은 매번 찍는다
  _airframeSprite(len, tone) {
    const u = this.ui;
    const key = `AF${Math.round(len)}@${Math.round(this.dpr * 100)}@${Math.round(u * 100)}@${tone}`;
    if (this._storesCache && this._storesKey === key) return this._storesCache;
    const dpr = this.dpr;
    const wid = len * 0.70;
    const pad = 8 * u;
    const cw = wid + pad * 2, ch = len + pad * 2;
    const cv = document.createElement('canvas');
    cv.width = Math.max(2, Math.ceil(cw * dpr)); cv.height = Math.max(2, Math.ceil(ch * dpr));
    const b = cv.getContext('2d');
    b.scale(dpr, dpr);
    b.translate(cw / 2, pad);
    const col = tone === 0 ? 'rgba(125,255,154,0.72)' : (tone === 1 ? 'rgba(232,163,61,0.78)' : 'rgba(255,90,74,0.82)');
    const dim = tone === 0 ? 'rgba(125,255,154,0.30)' : (tone === 1 ? 'rgba(232,163,61,0.34)' : 'rgba(255,90,74,0.36)');
    const L = len;
    b.strokeStyle = col; b.lineWidth = Math.max(0.7, 0.045 * L);
    b.lineJoin = 'round';
    // 동체 (기수 → 꼬리)
    b.beginPath();
    b.moveTo(0, 0);
    b.lineTo(L * 0.045, L * 0.16);
    b.lineTo(L * 0.062, L * 0.58);
    b.lineTo(L * 0.052, L * 0.90);
    b.lineTo(L * 0.016, L * 0.98);
    b.lineTo(-L * 0.016, L * 0.98);
    b.lineTo(-L * 0.052, L * 0.90);
    b.lineTo(-L * 0.062, L * 0.58);
    b.lineTo(-L * 0.045, L * 0.16);
    b.closePath(); b.stroke();
    // 주익 (크롭 델타)
    b.beginPath();
    b.moveTo(-L * 0.055, L * 0.34);
    b.lineTo(-wid / 2 + L * 0.02, L * 0.60);
    b.lineTo(-wid / 2 + L * 0.02, L * 0.68);
    b.lineTo(-L * 0.052, L * 0.72);
    b.moveTo(L * 0.055, L * 0.34);
    b.lineTo(wid / 2 - L * 0.02, L * 0.60);
    b.lineTo(wid / 2 - L * 0.02, L * 0.68);
    b.lineTo(L * 0.052, L * 0.72);
    b.stroke();
    // 수평 미익
    b.strokeStyle = dim;
    b.beginPath();
    b.moveTo(-L * 0.05, L * 0.88); b.lineTo(-wid * 0.36, L * 0.97); b.lineTo(-wid * 0.30, L * 1.0);
    b.moveTo(L * 0.05, L * 0.88); b.lineTo(wid * 0.36, L * 0.97); b.lineTo(wid * 0.30, L * 1.0);
    b.stroke();
    // 쌍수직 미익
    b.beginPath();
    b.moveTo(-L * 0.075, L * 0.80); b.lineTo(-L * 0.12, L * 0.99);
    b.moveTo(L * 0.075, L * 0.80); b.lineTo(L * 0.12, L * 0.99);
    b.stroke();
    // 흡기 / 동체 라인
    b.strokeStyle = dim; b.lineWidth = Math.max(0.6, 0.032 * L);
    b.beginPath();
    b.moveTo(-L * 0.03, L * 0.30); b.lineTo(-L * 0.045, L * 0.66);
    b.moveTo(L * 0.03, L * 0.30); b.lineTo(L * 0.045, L * 0.66);
    b.stroke();
    // 기수 콕핏 캐노피
    b.strokeStyle = col;
    b.beginPath(); b.moveTo(0, L * 0.14); b.lineTo(0, L * 0.30); b.stroke();
    // 기체 스프라이트는 상태별 1장씩만 보관하므로 다른 정적 캐시를 건드리지 않는다
    const out = { cv, cw, ch };
    this._storesCache = out;
    this._storesKey = key;
    return out;
  }
  // 기체 와이어프레임 + 파일런별 미사일 점등 + 기수 기준선
  _drawAirframe(cx, cy, len, tone, pl) {
    const u = this.ui;
    const { cv, cw, ch } = this._airframeSprite(len, tone);
    const ctx = this.ctx;
    ctx.save();
    ctx.drawImage(cv, cx - cw / 2, cy - ch / 2, cw, ch);
    // 스테이션: [x비율, y비율, 종류] — 9X 4발(익단·익하) + 120C 4발(동체)
    const l = len;
    const st = [
      [-0.50, 0.64, '9'], [0.50, 0.64, '9'], [-0.34, 0.62, '9'], [0.34, 0.62, '9'],
      [-0.075, 0.42, '1'], [0.075, 0.42, '1'], [-0.075, 0.54, '1'], [0.075, 0.54, '1'],
    ];
    const n9 = pl.stores.aim9, n120 = pl.stores.aim120;
    let c9 = 0, c1 = 0;
    const onCol = tone === 2 ? C_RED : H_GREEN;
    for (const [dx, dy, k] of st) {
      const has = k === '9' ? (c9++ < n9) : (c1++ < n120);
      const px = cx + dx * l * 0.70, py = cy - len / 2 + dy * l;
      ctx.fillStyle = has ? onCol : 'rgba(232,242,236,0.15)';
      ctx.beginPath(); ctx.arc(px, py, has ? 2.1 * u : 1.5 * u, 0, TAU); ctx.fill();
      if (has) {
        ctx.fillStyle = k === '9' ? C_CYAN : C_AMBER;
        ctx.beginPath(); ctx.arc(px, py, 0.9 * u, 0, TAU); ctx.fill();
      }
    }
    ctx.restore();
  }

  // ================================================================== 우하단 전술 레이더 PPI
  _compassDial(S, Rc) {
    const u = this.ui;
    const key = `CD${Math.round(S)}@${Math.round(Rc)}@${Math.round(this.dpr * 100)}@${Math.round(u * 100)}`;
    let hit = this._radarCache.get(key);
    if (hit) return hit;
    const { cv, c } = this._mk(S, S);
    const cx = S / 2, cy = S / 2;
    c.strokeStyle = 'rgba(125,255,154,0.10)'; c.lineWidth = 1;
    c.beginPath(); c.arc(cx, cy, Rc - 7 * u, 0, TAU); c.stroke();
    for (let deg = 0; deg < 360; deg += 5) {
      const a = deg * D2R;
      const major = deg % 30 === 0, mid = deg % 10 === 0;
      const len = major ? 7 * u : (mid ? 4.4 * u : 2.4 * u);
      const sx = cx + Math.sin(a) * Rc, sy = cy - Math.cos(a) * Rc;
      const ex = cx + Math.sin(a) * (Rc - len), ey = cy - Math.cos(a) * (Rc - len);
      c.strokeStyle = major ? 'rgba(160,255,200,0.62)' : (mid ? 'rgba(125,255,154,0.34)' : 'rgba(125,255,154,0.15)');
      c.lineWidth = major ? 1.5 : 1;
      c.beginPath(); c.moveTo(sx, sy); c.lineTo(ex, ey); c.stroke();
    }
    // 10도 눈금 숫자 (30도마다)
    c.font = `600 ${Math.max(6, Math.round(this.fz(6)))}px ${MONO}`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    for (let deg = 0; deg < 360; deg += 30) {
      if (deg % 90 === 0) continue;
      const a = deg * D2R;
      c.fillStyle = 'rgba(232,242,236,0.32)';
      c.fillText(String(deg / 10).padStart(2, '0'), cx + Math.sin(a) * (Rc - 12 * u), cy - Math.cos(a) * (Rc - 12 * u));
    }
    if (this._radarCache.size > 24) this._radarCache.clear();
    const out = { cv };
    this._radarCache.set(key, out);
    return out;
  }
  _radarBase(S, Rp) {
    const u = this.ui;
    const key = `RB${Math.round(S)}@${Math.round(Rp)}@${Math.round(this.dpr * 100)}@${Math.round(u * 100)}`;
    let hit = this._radarCache.get(key);
    if (hit) return hit;
    const { cv, c } = this._mk(S, S);
    const cx = S / 2, cy = S / 2;
    // 인광 밑칠
    const g = c.createRadialGradient(cx, cy, Rp * 0.04, cx, cy, Rp);
    g.addColorStop(0, 'rgba(80,220,150,0.10)');
    g.addColorStop(0.55, 'rgba(60,190,140,0.05)');
    g.addColorStop(1, 'rgba(40,160,120,0.015)');
    c.fillStyle = g; c.beginPath(); c.arc(cx, cy, Rp, 0, TAU); c.fill();
    // 주사 구역 (좌우 60도)
    const LIM = 60 * D2R;
    c.fillStyle = 'rgba(125,255,154,0.035)';
    c.beginPath(); c.moveTo(cx, cy); c.arc(cx, cy, Rp, -Math.PI / 2 - LIM, -Math.PI / 2 + LIM); c.closePath(); c.fill();
    // 거리 동심원 4단
    for (let i = 1; i <= 4; i++) {
      const r = Rp * i / 4;
      c.strokeStyle = i === 4 ? 'rgba(125,255,154,0.42)' : 'rgba(125,255,154,0.15)';
      c.lineWidth = i === 4 ? 1.3 : 1;
      c.beginPath(); c.arc(cx, cy, r, 0, TAU); c.stroke();
    }
    // 10도 방위 눈금
    for (let deg = -60; deg <= 60; deg += 10) {
      const major = deg % 30 === 0;
      const a = -Math.PI / 2 + deg * D2R;
      const len = major ? 8 * u : 4.5 * u;
      const sx = cx + Math.cos(a) * Rp, sy = cy + Math.sin(a) * Rp;
      const ex = cx + Math.cos(a) * (Rp - len), ey = cy + Math.sin(a) * (Rp - len);
      c.strokeStyle = Math.abs(deg) === 60 ? 'rgba(125,255,154,0.42)' : (major ? 'rgba(125,255,154,0.30)' : 'rgba(125,255,154,0.15)');
      c.lineWidth = major ? 1.4 : 1;
      c.beginPath(); c.moveTo(sx, sy); c.lineTo(ex, ey); c.stroke();
    }
    // 중앙 십자
    c.strokeStyle = 'rgba(125,255,154,0.16)'; c.lineWidth = 1;
    c.beginPath();
    c.moveTo(cx, cy - Rp); c.lineTo(cx, cy - 8 * u);
    c.moveTo(cx, cy + 8 * u); c.lineTo(cx, cy + Rp);
    c.moveTo(cx - Rp, cy); c.lineTo(cx - 8 * u, cy);
    c.moveTo(cx + 8 * u, cy); c.lineTo(cx + Rp, cy);
    c.stroke();
    if (this._radarCache.size > 24) this._radarCache.clear();
    const out = { cv };
    this._radarCache.set(key, out);
    return out;
  }

  drawRadar(game) {
    const ctx = this.ctx, pl = game.player, fm = pl.fm, RD = game.radar, u = this.ui;
    const F = this._fonts;
    const S = clamp(Math.min(this.W, this.H) * 0.31, 170 * u, 250 * u);
    const mx = this.W - S - 10 * u, my = this.H - S - 10 * u;
    const mode = pl.lock ? 'STT' : 'RWS';
    const rangeNm = Math.round(this.radarRange / NM);
    this.haloOff();
    ctx.save();
    ctx.shadowBlur = 0;
    const bz = this._bezel(S, S, 'rdr');
    ctx.drawImage(bz.cv, mx, my, S, S);
    const scr = bz.scr;
    const cx = mx + S / 2, cy = my + S / 2;
    const Rc = S / 2 - scr - 1.5 * u;
    const Rp = Rc - 22 * u;
    const hdg = fm.s.heading;
    // --- 360도 회전 나침반 카드
    ctx.save();
    ctx.translate(cx, cy); ctx.rotate(-hdg);
    ctx.drawImage(this._compassDial(S, Rc).cv, -S / 2, -S / 2, S, S);
    ctx.restore();
    // 방위 문자는 수직 유지
    const letters = [['N', 0], ['E', 90], ['S', 180], ['W', 270]];
    for (const [ch, deg] of letters) {
      const a = deg * D2R - hdg;
      const r = Rc - 13.5 * u;
      this.txt(ch, cx + Math.sin(a) * r, cy - Math.cos(a) * r, F.f8b, ch === 'N' ? C_CYAN : C_WHITE_DIM, 'center');
    }
    // --- PPI
    const toScope = (p) => {
      const dx = p.x - fm.pos.x, dz = p.z - fm.pos.z;
      const brg = Math.atan2(dx, -dz) - hdg;
      const d = Math.hypot(dx, dz) / this.radarRange * Rp;
      return { x: cx + Math.sin(brg) * d, y: cy - Math.cos(brg) * d, d, brg };
    };
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, Rp, 0, TAU); ctx.clip();
    ctx.drawImage(this._radarBase(S, Rp).cv, mx, my, S, S);
    // 3단 인광 스윕 잔상
    if (RD && pl.alive) {
      const az = RD.az;
      const cones = [[0.46, 'rgba(125,255,154,0.035)'], [0.30, 'rgba(125,255,154,0.06)'], [0.16, 'rgba(125,255,154,0.10)'], [0.06, 'rgba(125,255,154,0.16)']];
      for (const [wd, col] of cones) {
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, Rp, -Math.PI / 2 + az - wd, -Math.PI / 2 + az);
        ctx.closePath(); ctx.fill();
      }
    }
    // --- 기지 활주로 미니맵 마커 (은은한 시안)
    {
      const bp = toScope(BASE);
      const inside = bp.d <= Rp;
      const k = inside ? 1 : Rp / bp.d;
      const bx = cx + Math.sin(bp.brg) * Math.min(bp.d, Rp) * k;
      const by = cy - Math.cos(bp.brg) * Math.min(bp.d, Rp) * k;
      const rl = Math.max(7 * u, BASE.len / this.radarRange * Rp);
      const rw2 = 2.6 * u;
      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(-hdg);
      ctx.globalAlpha = inside ? 0.42 : 0.20;
      ctx.strokeStyle = C_CYAN; ctx.lineWidth = 1.2 * u;
      ctx.strokeRect(-rw2 / 2, -rl / 2, rw2, rl);
      ctx.globalAlpha = inside ? 0.26 : 0.12;
      ctx.beginPath(); ctx.moveTo(0, -rl / 2); ctx.lineTo(0, rl / 2); ctx.stroke();
      ctx.globalAlpha = 1;
      if (!inside) {
        ctx.fillStyle = C_CYAN_DIM;
        ctx.beginPath();
        ctx.moveTo(0, -rl / 2 - 4 * u); ctx.lineTo(-2.6 * u, -rl / 2 - 0.5 * u); ctx.lineTo(2.6 * u, -rl / 2 - 0.5 * u);
        ctx.closePath(); ctx.fill();
      }
      ctx.restore();
    }
    // 안테나 주사선
    if (RD && pl.alive) {
      const ax2 = cx + Math.sin(RD.az) * Rp, ay2 = cy - Math.cos(RD.az) * Rp;
      ctx.strokeStyle = pl.lock ? 'rgba(255,120,100,0.8)' : 'rgba(125,255,154,0.75)';
      ctx.lineWidth = 1.3 * u;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(ax2, ay2); ctx.stroke();
      ctx.lineWidth = 1;
    }
    // --- 레이더 트랙
    let lockInfo = null;
    if (RD) for (const tr of RD.tracks.values()) {
      const age = game.time - tr.t;
      const p = toScope(tr.pos);
      if (p.d > Rp) continue;
      const locked = pl.lock === tr.a;
      const hostile = tr.a.side !== pl.side;
      const col = locked ? C_RED : (hostile ? C_AMBER : H_DIM);
      ctx.globalAlpha = locked ? 1 : clamp(1 - age / 8, 0.22, 1);
      // 속도 벡터선
      const ev = tr.vel, esp = Math.hypot(ev.x, ev.z);
      if (esp > 5) {
        const eb = Math.atan2(ev.x, -ev.z) - hdg;
        const el = clamp(esp * MS2KT / 55, 7, 18) * u;
        ctx.strokeStyle = col; ctx.lineWidth = 1.6 * u;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x + Math.sin(eb) * el, p.y - Math.cos(eb) * el); ctx.stroke();
        ctx.lineWidth = 1;
      }
      // 심볼: 적 = 채운 마름모, 아군 = 빈 사각
      if (hostile) {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 3.6 * u); ctx.lineTo(p.x + 3.6 * u, p.y); ctx.lineTo(p.x, p.y + 3.6 * u); ctx.lineTo(p.x - 3.6 * u, p.y);
        ctx.closePath(); ctx.fill();
      } else {
        ctx.strokeStyle = col; ctx.lineWidth = 1.2 * u;
        ctx.strokeRect(p.x - 3 * u, p.y - 3 * u, 6 * u, 6 * u);
        ctx.lineWidth = 1;
      }
      // 고도차
      const dy = (tr.pos.y - fm.pos.y) * M2FT / 1000;
      if (p.d < Rp - 14 * u) {
        const sign = dy >= 0 ? '+' : '-';
        ctx.font = F.f6b; ctx.fillStyle = hostile ? C_WHITE_DIM : H_FAINT;
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(`${sign}${Math.abs(dy).toFixed(1)}k`, p.x + 6 * u, p.y + 1 * u);
      }
      // 록온: STT 브래킷
      if (locked) {
        const bs2 = 10 * u;
        ctx.strokeStyle = C_RED; ctx.lineWidth = 1.4 * u;
        ctx.beginPath();
        ctx.moveTo(p.x - bs2, p.y - bs2 + 4 * u); ctx.lineTo(p.x - bs2, p.y - bs2); ctx.lineTo(p.x - bs2 + 4 * u, p.y - bs2);
        ctx.moveTo(p.x + bs2 - 4 * u, p.y - bs2); ctx.lineTo(p.x + bs2, p.y - bs2); ctx.lineTo(p.x + bs2, p.y - bs2 + 4 * u);
        ctx.moveTo(p.x - bs2, p.y + bs2 - 4 * u); ctx.lineTo(p.x - bs2, p.y + bs2); ctx.lineTo(p.x - bs2 + 4 * u, p.y + bs2);
        ctx.moveTo(p.x + bs2 - 4 * u, p.y + bs2); ctx.lineTo(p.x + bs2, p.y + bs2); ctx.lineTo(p.x + bs2, p.y + bs2 - 4 * u);
        ctx.stroke();
        ctx.lineWidth = 1;
        lockInfo = tr;
      }
    }
    ctx.globalAlpha = 1;
    // 육안 접촉(탤리): 10 km 이내 가시 적 — 스코프 밖이면 테두리 화살
    if (RD) for (const a of RD.visual) {
      const p = toScope(a.fm.pos);
      if (p.d <= Rp - 4 * u) {
        ctx.strokeStyle = C_AMBER; ctx.lineWidth = 1.6 * u;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 5 * u); ctx.lineTo(p.x + 5 * u, p.y); ctx.lineTo(p.x, p.y + 5 * u); ctx.lineTo(p.x - 5 * u, p.y);
        ctx.closePath(); ctx.stroke();
        ctx.lineWidth = 1;
        const vv = a.fm.vel, vsp = Math.hypot(vv.x, vv.z);
        if (vsp > 5) {
          const vb = Math.atan2(vv.x, -vv.z) - hdg;
          ctx.lineWidth = 1.6 * u;
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x + Math.sin(vb) * 12 * u, p.y - Math.cos(vb) * 12 * u); ctx.stroke();
          ctx.lineWidth = 1;
        }
      } else {
        const ang = p.brg;
        ctx.fillStyle = C_AMBER;
        ctx.beginPath();
        ctx.moveTo(cx + Math.sin(ang) * (Rp - 1 * u), cy - Math.cos(ang) * (Rp - 1 * u));
        ctx.lineTo(cx + Math.sin(ang - 0.10) * (Rp - 9 * u), cy - Math.cos(ang - 0.10) * (Rp - 9 * u));
        ctx.lineTo(cx + Math.sin(ang + 0.10) * (Rp - 9 * u), cy - Math.cos(ang + 0.10) * (Rp - 9 * u));
        ctx.closePath(); ctx.fill();
      }
    }
    // 미사일: 아군 흰점, 적 미사일 점멸
    for (const m of game.weapons.missiles) {
      if (!m.alive) continue;
      const p = toScope(m.pos);
      if (p.d > Rp) continue;
      if (m.owner === pl) { ctx.fillStyle = C_WHITE_DIM; ctx.fillRect(p.x - 1, p.y - 1, 2, 2); }
      else if (this.blink < 0.5) { ctx.fillStyle = C_RED; ctx.beginPath(); ctx.arc(p.x, p.y, 2.4 * u, 0, TAU); ctx.fill(); }
    }
    // 자기 위치
    ctx.strokeStyle = H_GREEN; ctx.lineWidth = 1.2 * u;
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6 * u); ctx.lineTo(cx - 4.5 * u, cy + 4 * u); ctx.lineTo(cx + 4.5 * u, cy + 4 * u);
    ctx.closePath(); ctx.stroke();
    ctx.restore();

    // --- 거리 링 라벨
    ctx.font = F.f6b; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    for (let i = 1; i <= 4; i++) {
      const r = Rp * i / 4;
      ctx.fillStyle = i === 4 ? H_DIM : H_FAINT;
      ctx.fillText(`${(this.radarRange * i / 4 / NM).toFixed(0)}`, cx + r * 0.707 + 2 * u, cy + r * 0.707 - 3 * u);
    }

    // --- RWR 위협 아크 (앰버/레드 펄스)
    const thr = [];
    for (const br of pl.threatDirs || []) thr.push([br, 2]);
    for (const a of game.aircraft) {
      if (a === pl || !a.alive || a.side === pl.side || a.lock !== pl) continue;
      const dx = a.fm.pos.x - fm.pos.x, dz = a.fm.pos.z - fm.pos.z;
      thr.push([Math.atan2(dx, -dz) - hdg, 1]);
    }
    const rwR = Rc - 19 * u;
    for (const [br, lvl] of thr) {
      const pulse = 0.35 + 0.65 * Math.abs(Math.sin(game.time * 5 + br * 2.5));
      ctx.strokeStyle = lvl === 2 ? `rgba(255,90,74,${0.35 + 0.6 * pulse})` : `rgba(232,163,61,${0.28 + 0.5 * pulse})`;
      ctx.lineWidth = 4.4 * u;
      ctx.beginPath(); ctx.arc(cx, cy, rwR, -Math.PI / 2 + br - 0.15, -Math.PI / 2 + br + 0.15); ctx.stroke();
    }
    ctx.lineWidth = 1;

    // --- OSB 라벨
    const lx = mx + scr + 5 * u, rx = mx + S - scr - 5 * u, ty = my + scr + 8 * u, by = my + S - scr - 8 * u;
    this.txt(this.radarAuto ? `RNG AUTO ${rangeNm}` : `RNG ${rangeNm}`, lx, ty, F.f7b, this.radarAuto ? C_CYAN_DIM : 'rgba(232,242,236,0.45)', 'left');
    this.txt(mode, rx, ty, F.f8b, mode === 'STT' ? C_RED : H_GREEN, 'right');
    this.txt('ACM', lx, by, F.f7b, 'rgba(232,242,236,0.45)', 'left');
    this.txt('AUTO', rx, by, F.f7b, this.radarAuto ? C_CYAN : 'rgba(232,242,236,0.45)', 'right');

    // --- 하단 데이터 바
    const barW = S * 0.70, barH = 15 * u, barX = mx + (S - barW) / 2, barY = my + S - scr - barH - 2.5 * u;
    ctx.fillStyle = 'rgba(2,10,8,0.78)'; ctx.fillRect(barX, barY, barW, barH);
    ctx.strokeStyle = pl.lock ? 'rgba(255,120,100,0.32)' : 'rgba(125,255,154,0.20)'; ctx.lineWidth = 1;
    ctx.strokeRect(barX, barY, barW, barH);
    if (lockInfo) {
      const tfm = lockInfo.a.fm;
      const r = _t1.copy(tfm.pos).sub(fm.pos).length();
      const vc = -_t2.copy(tfm.vel).sub(fm.vel).dot(_t1.normalize()) * MS2KT;
      const fwd = _t3.set(0, 0, -1).applyQuaternion(fm.quat);
      const ata = Math.acos(clamp(fwd.dot(_t1), -1, 1)) * R2D;
      const cells = [
        ['RNG', `${(r / NM).toFixed(1)} NM`],
        ['VC', `${Math.round(vc)} KT`],
        ['ALT', `${Math.round(tfm.pos.y * M2FT / 100) / 10}k`],
        ['ATA', `${Math.round(ata)}`],
      ];
      const cw = barW / 4;
      ctx.font = F.f6b; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let i = 0; i < 4; i++) {
        const x = barX + cw * (i + 0.5);
        ctx.fillStyle = 'rgba(232,242,236,0.42)';
        ctx.fillText(cells[i][0], x, barY + 4.5 * u);
        this.txt(cells[i][1], x, barY + 10.7 * u, F.f8b, i === 0 ? C_AMBER : C_WHITE, 'center');
      }
    } else {
      const n = RD ? [...RD.tracks.values()].filter(tr => tr.a.side !== pl.side).length : 0;
      this.txt(n ? `TRK ${n}   SCAN` : 'SCAN', cx, barY + barH / 2 + 0.5 * u, F.f8b, C_WHITE_DIM, 'center');
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ 텔레메트리 (디버그용, 단색 정리)
  drawTelemetry(game) {
    const ctx = this.ctx, fm = game.player.fm, s = fm.s, e = fm.engines;
    const L = [
      ['TAS', `${(s.V * MS2KT).toFixed(0)} kt  ${(s.V * 3.6).toFixed(0)} km/h`],
      ['CAS / Mach', `${(s.cas * MS2KT).toFixed(0)} kt  M${s.M.toFixed(3)}`],
      ['ALT / AGL', `${fm.pos.y.toFixed(0)} m  /  ${s.agl.toFixed(0)} m`],
      ['a / b', `${(s.alpha * R2D).toFixed(2)}  ${(s.beta * R2D).toFixed(2)} deg`],
      ['nz ny nx', `${s.nz.toFixed(2)}  ${s.ny.toFixed(2)}  ${s.nx.toFixed(2)} G`],
      ['p q r', `${(fm.omega.x * R2D).toFixed(1)}  ${(fm.omega.y * R2D).toFixed(1)}  ${(fm.omega.z * R2D).toFixed(1)} d/s`],
      ['phi th psi gam', `${(s.phi * R2D).toFixed(1)}  ${(s.theta * R2D).toFixed(1)}  ${(((s.heading * R2D) + 360) % 360).toFixed(1)}  ${(s.gamma * R2D).toFixed(1)}`],
      ['Thrust FF', `${(s.thrust / 1000).toFixed(1)} kN  ${s.ff.toFixed(2)} kg/s`],
      ['Mass', `${fm.mass.toFixed(0)} kg`],
      ['ENG N / AB', `${(e[0].n * 100).toFixed(1)}% ${e[0].ab.toFixed(2)}  |  ${(e[1].n * 100).toFixed(1)}% ${e[1].ab.toFixed(2)}`],
      ['FCS', `${fm.casOn ? 'CAS/NDI' : 'DIRECT'}  blend ${fm.fcs.blend.toFixed(2)} ${fm.fcs.alphaLimited ? 'a-LIMIT' : ''}`],
    ];
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.font = this._fonts.f12;
    ctx.textBaseline = 'top';
    const x = 14, y = 14, w = 330, h = L.length * 16 + 16;
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; this.rrect(x, y, w, h, 4); ctx.fill();
    L.forEach(([k, v], i) => { ctx.fillStyle = H_DIM; ctx.fillText(k, x + 10, y + 8 + i * 16); ctx.fillStyle = C_WHITE; ctx.fillText(v, x + 130, y + 8 + i * 16); });
    ctx.restore();
  }

  drawSunFlare(game, cam) {
    const world = game.world, sd = world.sunDir;
    const p = this.projDir(sd, cam);
    const W = this.W, H = this.H;
    if (!p.front || p.x < -W * 0.3 || p.x > W * 1.3 || p.y < -H * 0.3 || p.y > H * 1.3) return;
    for (const d of [150, 600, 2000, 5000, 12000, 25000]) {
      const x = cam.position.x + sd.x * d, y = cam.position.y + sd.y * d, z = cam.position.z + sd.z * d;
      if (y < world.heightAt(x, z)) return;
    }
    const ctx = this.ctx;
    const edge = clamp(1 - Math.max(Math.abs(p.x / W - 0.5), Math.abs(p.y / H - 0.5)) * 1.6, 0, 1);
    if (edge <= 0) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const glow = (x, y, r, rgb, a) => {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `rgba(${rgb},${a})`); g.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    };
    glow(p.x, p.y, H * 0.3, '255,236,200', 0.07 * edge);
    glow(p.x, p.y, H * 0.06, '255,250,235', 0.3 * edge);
    // 별빛 광선
    ctx.strokeStyle = `rgba(255,245,225,${0.12 * edge})`;
    ctx.lineWidth = 1.5;
    for (let i = 0; i < 6; i++) {
      const a = i * Math.PI / 3 + 0.2, L = H * (i % 2 ? 0.12 : 0.2);
      ctx.beginPath(); ctx.moveTo(p.x - Math.cos(a) * L, p.y - Math.sin(a) * L); ctx.lineTo(p.x + Math.cos(a) * L, p.y + Math.sin(a) * L); ctx.stroke();
    }
    // 렌즈 고스트 (태양 → 화면 중심 축)
    const vx = W / 2 - p.x, vy = H / 2 - p.y;
    const ghosts = [[0.45, 0.025, '120,200,255', 0.10], [0.75, 0.05, '255,190,120', 0.07], [1.15, 0.018, '160,255,190', 0.12], [1.45, 0.09, '140,150,255', 0.05], [1.9, 0.035, '255,160,220', 0.08]];
    for (const [t, r, rgb, a] of ghosts) glow(p.x + vx * t, p.y + vy * t, H * r * 2, rgb, a * edge);
    ctx.restore();
  }

  drawGEffects(game) {
    const g = game.gEffect;
    if (!g) return;
    const ctx = this.ctx, W = this.W, H = this.H;
    if (g.black > 0.01) {
      const r0 = Math.max(0.02, 1 - g.black) * Math.max(W, H) * 0.55;
      const grd = ctx.createRadialGradient(W / 2, H / 2, r0 * 0.4, W / 2, H / 2, r0 * 1.2 + 1);
      grd.addColorStop(0, 'rgba(0,0,0,0)');
      grd.addColorStop(1, `rgba(0,0,0,${clamp(g.black * 1.4, 0, 1)})`);
      ctx.fillStyle = grd; ctx.fillRect(0, 0, W, H);
      if (g.black > 0.85) { ctx.fillStyle = `rgba(0,0,0,${(g.black - 0.85) / 0.15})`; ctx.fillRect(0, 0, W, H); }
    }
    if (g.red > 0.01) { ctx.fillStyle = `rgba(150,0,0,${clamp(g.red * 0.8, 0, 0.85)})`; ctx.fillRect(0, 0, W, H); }
  }

  // ------------------------------------------------------------------ 메시지: 이벤트 때만 최신 1줄 3초, 머지 전은 금지 아이콘+거리
  drawMessages(game) {
    const ctx = this.ctx, u = this.ui;
    // 같은 글자라도 매번 새로 띄우도록 메시지 객체별 시각 보관 (재시작해도 저절로 초기화)
    if (!this._msgBorn) this._msgBorn = new WeakMap();
    const now = game.time;
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    this.haloOn();
    const isCrit = (m) => /MISSILE|미사일|피격|FIGHT|격추|PULL|SPIKE|경고/i.test(m.text) || (m.color || '').startsWith('255,60') || (m.color || '').startsWith('255,40');
    let y = 26 * u;
    // 최신 메시지 1개만, HUD 기준 3초 후 사라짐
    if (game.messages.length) {
      const m0 = game.messages[0];
      let born = now;
      if (m0 && typeof m0 === 'object') {
        if (!this._msgBorn.has(m0)) this._msgBorn.set(m0, now);
        born = this._msgBorn.get(m0);
      }
      const age = now - born;
      const T = 3.0;
      if (age <= T) {
        const crit = isCrit(m0);
        const a = Math.min(clamp(m0.t, 0, 1), clamp((T - age) / 0.7, 0, 1), clamp(age / 0.15 + 0.2, 0, 1));
        ctx.font = crit ? this._fonts.f14s : this._fonts.s10;
        // 화면을 넘기면 글자를 줄임
        let text = m0.text;
        while (text.length > 10 && ctx.measureText(text).width > this.W * 0.8) text = text.slice(0, -2);
        if (text !== m0.text) text += '…';
        const tw = ctx.measureText(text).width;
        const pw = tw + 30 * u, ph = 22 * u;
        ctx.globalAlpha = a;
        ctx.fillStyle = 'rgba(4,9,7,0.74)';
        ctx.fillRect(this.W / 2 - pw / 2, y, pw, ph);
        // 좌우 액센트 라인
        const acc = /미사일|피격|MISSILE/i.test(text) ? C_RED : (crit ? C_AMBER : H_DIM);
        ctx.fillStyle = acc;
        ctx.fillRect(this.W / 2 - pw / 2, y, 1.6 * u, ph);
        ctx.fillRect(this.W / 2 + pw / 2 - 1.6 * u, y, 1.6 * u, ph);
        ctx.globalAlpha = 1;
        if (/미사일|피격|MISSILE/i.test(text)) ctx.fillStyle = C_RED;
        else if (crit) ctx.fillStyle = C_AMBER;
        else ctx.fillStyle = `rgba(232,242,236,${a})`;
        ctx.fillText(text, this.W / 2, y + ph / 2 + 1);
        y += ph + 6 * u;
      }
    }
    // 머지 전(BFM ingress): 상태 문구 대신 금지 아이콘 + 거리 숫자. 머지 후·그 외는 표시 안 함.
    if (game.bfm && game.bfm.phase === 'ingress') {
      let bd = -1;
      for (const a of game.aircraft) {
        if (a.side === 'red' && a.alive) {
          const d = a.fm.pos.distanceTo(game.player.fm.pos);
          if (bd < 0 || d < bd) bd = d;
        }
      }
      if (bd >= 0) {
        const iy = y + 9 * u, ir = 7.5 * u, tx = this.W / 2;
        ctx.strokeStyle = C_AMBER; ctx.lineWidth = 1.6 * u;
        ctx.beginPath(); ctx.arc(tx - 30 * u, iy, ir, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(tx - 30 * u - ir * 0.7, iy + ir * 0.7);
        ctx.lineTo(tx - 30 * u + ir * 0.7, iy - ir * 0.7);
        ctx.stroke();
        ctx.font = this._fonts.f12b;
        ctx.fillStyle = C_WHITE;
        ctx.fillText((bd / NM).toFixed(1), tx + 2 * u, iy + 1);
      }
    }
    this.haloOff();
    ctx.restore();
  }

  rrect(x, y, w, h, r) {
    const c = this.ctx;
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }
}
