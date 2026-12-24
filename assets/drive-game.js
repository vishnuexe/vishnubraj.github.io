/* =====================================================================
   Drive Game — a pseudo-3D drive along a real route.
   - Road bends come from the OSRM route geometry (heading change per step).
   - Hills come from real elevation samples (Open-Meteo), scaled to the road.
   - Scenery follows altitude: coconut country → ghat road → tea estates.
   - Kerala drives on the LEFT: oncoming traffic uses the right lane.
   Exposes window.DriveGame.start({ label, from, to, coords?, color?, onExit? })
   ===================================================================== */
(function () {
  'use strict';
  if (window.DriveGame) return;

  /* ------------------------------------------------------------ constants */
  const SEG = 200, ROAD_W = 1400, CAM_H = 1000, FOV = 100, DRAW = 220;
  const camDepth = 1 / Math.tan((FOV / 2) * Math.PI / 180);
  const playerZ = CAM_H * camDepth;
  const MAX = SEG * 60;                         // units per second
  const ACCEL = MAX / 5, BRAKE = -MAX * 1.1, DECEL = -MAX / 5, OFF_DECEL = -MAX / 1.6, OFF_LIMIT = MAX / 4;
  const CENTRIFUGAL = 0.28, KMH_MAX = 120;
  const CAR_W = 460;                            // world width of a car
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* --------------------------------------------------------------- helpers */
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rad = d => d * Math.PI / 180;
  function mulberry(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function hav(a, b) {
    const R = 6371000, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  function bearing(a, b) {
    const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function smooth(arr, r) {
    const out = new Array(arr.length); let sum = 0, n = 0;
    for (let i = 0; i < arr.length + r; i++) {
      if (i < arr.length) { sum += arr[i]; n++; }
      if (i - 2 * r - 1 >= 0) { sum -= arr[i - 2 * r - 1]; n--; }
      const c = i - r; if (c >= 0 && c < arr.length) out[c] = sum / n;
    }
    return out;
  }
  const fmtTime = s => { s = Math.max(0, s); const m = Math.floor(s / 60), r = s - m * 60; return m + ':' + (r < 10 ? '0' : '') + r.toFixed(1); };
  const rgb = (c, f, fog) => `rgb(${(c[0] + (fog[0] - c[0]) * f) | 0},${(c[1] + (fog[1] - c[1]) * f) | 0},${(c[2] + (fog[2] - c[2]) * f) | 0})`;
  const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ---------------------------------------------------------------- styles */
  const CSS = `
  #dg{position:fixed; inset:0; z-index:400; background:#000; color:#d4ffdf; font-family:'JetBrains Mono',ui-monospace,monospace; user-select:none; -webkit-user-select:none; touch-action:none;}
  #dg[hidden]{display:none;}
  #dg canvas.view{position:absolute; inset:0; width:100%; height:100%; display:block;}
  #dg .hud{position:absolute; inset:0; pointer-events:none; padding:max(14px,env(safe-area-inset-top)) 16px 16px;}
  #dg .hud .tl{position:absolute; left:16px; top:14px; max-width:46%;}
  #dg .hud .route{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(.95rem,2vw,1.25rem); color:#fff; text-shadow:0 2px 8px rgba(0,0,0,.8); letter-spacing:-.02em;}
  #dg .hud .region{font-size:.74rem; color:#00ff41; text-shadow:0 1px 4px #000; margin-top:2px;}
  #dg .hud .tr{position:absolute; right:64px; top:12px; text-align:right;}
  #dg .hud .spd{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(2rem,5vw,3.2rem); line-height:1; color:#fff; text-shadow:0 2px 12px rgba(0,0,0,.8);}
  #dg .hud .spd small{font-size:.8rem; font-family:'JetBrains Mono',monospace; color:#7dffa8; margin-left:4px;}
  #dg .hud .stats{font-size:.74rem; color:#d4ffdf; text-shadow:0 1px 4px #000; margin-top:6px; line-height:1.5;}
  #dg .hud .bar{position:absolute; left:50%; transform:translateX(-50%); top:14px; width:min(34vw,360px);}
  #dg .hud .bar .lbl{display:flex; justify-content:space-between; font-size:.68rem; color:#d4ffdf; text-shadow:0 1px 4px #000; margin-bottom:4px; gap:8px;}
  #dg .hud .bar .lbl span{white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
  #dg .hud .bar .trk{height:6px; border-radius:3px; background:rgba(0,0,0,.55); border:1px solid rgba(0,255,65,.35); overflow:hidden;}
  #dg .hud .bar .trk i{display:block; height:100%; width:0; background:linear-gradient(90deg,#00a82b,#00ff41); box-shadow:0 0 8px #00ff41;}
  #dg .hud .bar .km{text-align:center; font-size:.72rem; margin-top:4px; color:#fff; text-shadow:0 1px 4px #000;}
  #dg .mini{position:absolute; left:14px; bottom:14px; width:130px; height:130px; border-radius:14px; background:rgba(0,10,3,.7); border:1px solid rgba(0,255,65,.35); box-shadow:0 8px 30px rgba(0,0,0,.6);}
  #dg .toast{position:absolute; left:50%; top:22%; transform:translate(-50%,-50%); font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(1.2rem,4vw,2.2rem); color:#fff; text-shadow:0 3px 14px rgba(0,0,0,.9); opacity:0; transition:opacity .3s; text-align:center; white-space:nowrap;}
  #dg .toast.on{opacity:1;}
  #dg .toast.warn{color:#ffd400;}
  #dg .btns{position:absolute; right:12px; top:12px; display:flex; flex-direction:column; gap:8px; pointer-events:auto;}
  #dg .btns button{width:40px; height:40px; border-radius:12px; border:1px solid rgba(0,255,65,.4); background:rgba(0,12,4,.7); color:#00ff41; font:inherit; font-size:.95rem; cursor:pointer;}
  #dg .btns button:hover{background:#00ff41; color:#000;}
  #dg .touch{position:absolute; left:0; right:0; bottom:0; display:none; justify-content:space-between; align-items:flex-end; padding:0 14px max(18px,env(safe-area-inset-bottom)); pointer-events:none;}
  #dg .touch .grp{display:flex; gap:12px; pointer-events:auto;}
  #dg .touch button{width:74px; height:74px; border-radius:50%; border:1px solid rgba(255,255,255,.35); background:rgba(0,0,0,.35); color:#fff; font-size:1.6rem; -webkit-backdrop-filter:blur(4px); backdrop-filter:blur(4px); touch-action:none;}
  #dg .touch button.on{background:rgba(0,255,65,.45); border-color:#00ff41;}
  #dg .touch .gas{background:rgba(0,255,65,.18); border-color:rgba(0,255,65,.6);}
  #dg.touchmode .touch{display:flex;}
  #dg.touchmode .mini{bottom:auto; top:118px; width:96px; height:96px;}
  #dg .screen{position:absolute; inset:0; display:flex; align-items:center; justify-content:center; padding:18px; background:radial-gradient(ellipse at center, rgba(0,20,6,.55), rgba(0,0,0,.88)); overflow-y:auto;}
  #dg .screen[hidden]{display:none;}
  #dg .panel{width:min(560px,100%); background:rgba(2,11,5,.92); border:1px solid rgba(0,255,65,.3); border-radius:20px; padding:26px; box-shadow:0 30px 80px -20px #000; -webkit-backdrop-filter:blur(10px); backdrop-filter:blur(10px); margin:auto;}
  #dg .panel .eb{font-size:.72rem; letter-spacing:.14em; text-transform:uppercase; color:#3fa86a;}
  #dg .panel h2{font-family:'Space Grotesk',system-ui,sans-serif; font-size:clamp(1.6rem,4.5vw,2.4rem); letter-spacing:-.035em; line-height:1.05; color:#eafff0; margin:.4rem 0 .9rem;}
  #dg .facts{display:grid; grid-template-columns:repeat(auto-fit,minmax(110px,1fr)); gap:10px; margin:0 0 16px;}
  #dg .facts div{border:1px solid rgba(0,255,65,.18); border-radius:12px; padding:10px 12px; background:rgba(0,255,65,.04);}
  #dg .facts b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.3rem; color:#fff; letter-spacing:-.02em;}
  #dg .facts span{font-size:.7rem; color:#7fe8a5;}
  #dg .panel p{font-size:.82rem; color:#7fe8a5; line-height:1.6; margin:.4rem 0;}
  #dg .panel p.small{font-size:.7rem; color:#3fa86a;}
  #dg .keys{display:flex; flex-wrap:wrap; gap:6px 14px; font-size:.78rem; color:#d4ffdf; margin:10px 0 4px;}
  #dg kbd{font-family:inherit; font-size:.72rem; border:1px solid rgba(0,255,65,.45); border-bottom-width:2px; border-radius:5px; padding:0 .35rem; color:#00ff41; margin-right:3px;}
  #dg .row{display:flex; flex-wrap:wrap; gap:10px; margin-top:18px; align-items:center;}
  #dg .go{font:inherit; font-weight:700; font-size:.9rem; background:#00ff41; color:#000; border:0; border-radius:999px; padding:.8rem 1.4rem; cursor:pointer; box-shadow:0 0 6px rgba(0,255,65,.65),0 0 18px rgba(0,255,65,.35);}
  #dg .go:hover{filter:brightness(1.1);}
  #dg .ghost{font:inherit; font-size:.82rem; background:transparent; color:#00ff41; border:1px solid rgba(0,255,65,.45); border-radius:999px; padding:.72rem 1.1rem; cursor:pointer;}
  #dg .ghost:hover{background:rgba(0,255,65,.1);}
  #dg .tod{display:inline-flex; border:1px solid rgba(0,255,65,.35); border-radius:999px; overflow:hidden; margin-left:auto;}
  #dg .tod button{font:inherit; font-size:.74rem; background:transparent; color:#7fe8a5; border:0; padding:.45rem .8rem; cursor:pointer;}
  #dg .tod button[aria-pressed="true"]{background:#00ff41; color:#000;}
  #dg .loading{font-size:.9rem; color:#7fe8a5; text-align:center;}
  #dg .loading i{display:block; width:46px; height:46px; margin:0 auto 14px; border-radius:50%; border:2px solid rgba(0,255,65,.2); border-top-color:#00ff41; animation:dgspin 1s linear infinite;}
  @keyframes dgspin{to{transform:rotate(360deg);}}
  #dg .res{display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin:6px 0 10px;}
  #dg .res div{text-align:center; border:1px solid rgba(0,255,65,.18); border-radius:12px; padding:12px 6px;}
  #dg .res b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.5rem; color:#fff;}
  #dg .res span{font-size:.68rem; color:#7fe8a5;}
  #dg .pb{color:#ffd400; font-size:.85rem; font-weight:700;}
  #dg :focus-visible{outline:2px solid #00ff41; outline-offset:3px;}
  @media (max-width:640px){ #dg .hud .bar{top:64px; left:16px; transform:none; width:44vw;} #dg .hud .tl{max-width:60%;} #dg .hud .tr{right:62px;} #dg .panel{padding:20px;} }
  `;

  /* -------------------------------------------------------------- DOM build */
  let root, cv, ctx, mini, mctx, els = {};
  function buildDOM() {
    if (root) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = document.createElement('div'); root.id = 'dg'; root.hidden = true;
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Driving game');
    root.innerHTML = `
      <canvas class="view" aria-hidden="true"></canvas>
      <div class="hud" aria-hidden="true">
        <div class="tl"><div class="route" data-e="route"></div><div class="region" data-e="region"></div></div>
        <div class="bar"><div class="lbl"><span data-e="from"></span><span data-e="to"></span></div><div class="trk"><i data-e="prog"></i></div><div class="km" data-e="km"></div></div>
        <div class="tr"><div class="spd"><span data-e="spd">0</span><small>km/h</small></div><div class="stats" data-e="stats"></div></div>
        <div class="toast" data-e="toast"></div>
      </div>
      <canvas class="mini" width="260" height="260" aria-hidden="true"></canvas>
      <div class="btns"><button type="button" data-a="close" aria-label="Exit game" title="Exit (Esc)">✕</button><button type="button" data-a="pause" aria-label="Pause" title="Pause (P)">❚❚</button><button type="button" data-a="mute" aria-label="Toggle sound" title="Sound (M)">♪</button></div>
      <div class="touch" aria-hidden="true">
        <div class="grp"><button type="button" data-k="left">◀</button><button type="button" data-k="right">▶</button></div>
        <div class="grp"><button type="button" data-k="down">■</button><button type="button" class="gas" data-k="up">▲</button></div>
      </div>
      <div class="screen" data-e="screen"></div>`;
    document.body.appendChild(root);
    cv = root.querySelector('canvas.view'); ctx = cv.getContext('2d');
    mini = root.querySelector('canvas.mini'); mctx = mini.getContext('2d');
    root.querySelectorAll('[data-e]').forEach(e => els[e.dataset.e] = e);
    if (matchMedia('(pointer:coarse)').matches) root.classList.add('touchmode');

    root.querySelector('[data-a="close"]').addEventListener('click', exit);
    root.querySelector('[data-a="pause"]').addEventListener('click', () => togglePause());
    root.querySelector('[data-a="mute"]').addEventListener('click', toggleMute);
    root.querySelectorAll('.touch button').forEach(b => {
      const k = b.dataset.k;
      const on = e => { e.preventDefault(); keys[k] = true; b.classList.add('on'); b.setPointerCapture && b.setPointerCapture(e.pointerId); };
      const off = () => { keys[k] = false; b.classList.remove('on'); };
      b.addEventListener('pointerdown', on); b.addEventListener('pointerup', off); b.addEventListener('pointercancel', off); b.addEventListener('lostpointercapture', off);
      b.addEventListener('contextmenu', e => e.preventDefault());
    });
    addEventListener('resize', resize);
    document.addEventListener('visibilitychange', () => { if (document.hidden && G.state === 'drive') togglePause(true); });
  }

  /* ------------------------------------------------------------------ state */
  const keys = { left: false, right: false, up: false, down: false };
  let W = 960, H = 540, raf = 0, lastT = 0;
  let muted = localStorage.getItem('dg-muted') === '1';
  const G = {
    state: 'idle', opts: null, segs: [], N: 0, len: 0, mPerSeg: 25, totalKm: 0,
    pts: [], elev: [], hairpins: [], cars: [],
    pos: 0, x: -0.5, speed: 0, steer: 0, time: 0, crashes: 0, countdown: 0, finishedAt: 0,
    bgX: 0, shake: 0, night: false, toastT: 0, hpPassed: 0, maxKmh: 0, distSum: 0,
    elevOk: true, climb: 0, peak: 0
  };

  function resize() {
    if (!root || root.hidden) return;
    const s = Math.min(devicePixelRatio || 1, 1.5);
    W = Math.min(1600, Math.round(innerWidth * s)); H = Math.round(W * innerHeight / innerWidth);
    cv.width = W; cv.height = H;
    buildBackdrop();
  }

  /* ------------------------------------------------------- route → track */
  function resample(coords, N) {
    const p = coords.map(c => ({ lat: c[1], lng: c[0] }));
    const cum = [0];
    for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + hav(p[i - 1], p[i]));
    const D = cum[cum.length - 1], out = []; let j = 0;
    for (let k = 0; k <= N; k++) {
      const d = k * D / N;
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const span = (cum[j + 1] - cum[j]) || 1, t = clamp((d - cum[j]) / span, 0, 1);
      out.push({ lat: lerp(p[j].lat, p[j + 1].lat, t), lng: lerp(p[j].lng, p[j + 1].lng, t) });
    }
    return { pts: out, D };
  }

  async function fetchRoute(a, b) {
    const u = `https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`;
    const d = await fetch(u).then(r => r.json());
    if (d.code !== 'Ok' || !d.routes || !d.routes.length) throw new Error('no route');
    return d.routes[0].geometry.coordinates;
  }
  async function fetchElevation(pts) {
    const idx = [], n = Math.min(100, pts.length);
    for (let i = 0; i < n; i++) idx.push(Math.round(i * (pts.length - 1) / (n - 1)));
    const lat = idx.map(i => pts[i].lat.toFixed(5)).join(','), lng = idx.map(i => pts[i].lng.toFixed(5)).join(',');
    const d = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`).then(r => r.json());
    if (!d || !Array.isArray(d.elevation) || d.elevation.length !== idx.length) throw new Error('no elevation');
    // fill any gaps (null / NaN) from the nearest valid neighbour
    const ev = d.elevation.map(v => Number.isFinite(v) ? v : null);
    if (ev.every(v => v === null)) throw new Error('no elevation');
    let lastV = ev.find(v => v !== null);
    for (let i = 0; i < ev.length; i++) { if (ev[i] === null) ev[i] = lastV; else lastV = ev[i]; }
    d.elevation = ev;
    const e = new Array(pts.length);
    for (let s = 0; s < idx.length - 1; s++) for (let k = idx[s]; k <= idx[s + 1]; k++) e[k] = lerp(d.elevation[s], d.elevation[s + 1], (k - idx[s]) / ((idx[s + 1] - idx[s]) || 1));
    return e;
  }

  function buildTrack(coords, elev) {
    const N = G.N;
    const headings = []; let prevH = 0;
    for (let k = 0; k < N; k++) {
      const a = G.pts[k], b = G.pts[k + 1];
      const h = (a.lat === b.lat && a.lng === b.lng) ? prevH : bearing(a, b); headings.push(h); prevH = h;
    }
    const delta = [0];
    for (let k = 1; k < N; k++) delta.push(((headings[k] - headings[k - 1] + 540) % 360) - 180);
    const sm = smooth(delta, 3);
    // elevation
    let e = elev && elev.length === N + 1 && elev.every(Number.isFinite) ? smooth(elev, 6) : null;
    G.elevOk = !!e;
    if (!e) { const r = mulberry(N); let v = 0, dv = 0; e = []; for (let k = 0; k <= N; k++) { if (k % 60 === 0) dv = (r() - .5) * 2; v += dv; e.push(40 + v); } }
    G.elev = e;
    // hairpins: a near U-turn (>150° within ~200 m) on a hill road (junctions and roundabouts in towns don't count)
    const win = Math.max(4, Math.round(200 / G.mPerSeg)); G.hairpins = [];
    for (let k = 0; k < N - win; k++) {
      let s = 0; for (let j = 0; j < win; j++) s += delta[k + j];
      const mid = k + (win >> 1);
      if (Math.abs(s) > 150 && (!G.elevOk || e[mid] > 250)) { G.hairpins.push(mid); k += win * 2; }
    }
    const upm = SEG / G.mPerSeg * 1.15;
    G.climb = 0; G.peak = 0;
    for (let k = 1; k <= N; k++) { const d = e[k] - e[k - 1]; if (d > 0) G.climb += d; G.peak = Math.max(G.peak, e[k]); }
    const tail = 260, segs = [];
    const yAt = k => (e[Math.min(k, N)] - e[0]) * upm;
    for (let k = 0; k < N + tail; k++) {
      const el = e[Math.min(k, N)];
      segs.push({
        i: k,
        p1: { world: { y: yAt(k), z: k * SEG }, camera: {}, screen: {} },
        p2: { world: { y: yAt(k + 1), z: (k + 1) * SEG }, camera: {}, screen: {} },
        curve: k < N ? clamp(sm[k] * 0.85, -7, 7) : 0,
        band: el < 300 ? 0 : el < 900 ? 1 : 2,
        alt: Math.floor(k / 3) % 2, sprites: [], cars: [], clip: 0
      });
    }
    G.segs = segs; G.len = segs.length * SEG;
    placeScenery();
  }

  function placeScenery() {
    const r = mulberry(G.N * 7 + 3), N = G.N, segs = G.segs, add = (k, s) => { if (segs[k]) segs[k].sprites.push(s); };
    const town = k => k < N * 0.035 || (k > N * 0.965 && k <= N);
    for (let k = 12; k < N + 200; k += 2) {
      const s = segs[k], band = s.band, side = r() < .5 ? -1 : 1;
      if (k > N) { if (r() < .6) add(k, { kind: 'palm', off: side * (1.6 + r() * 2), s: .9 + r() * .4 }); continue; }
      if (town(k)) {
        if (r() < .7) add(k, { kind: r() < .5 ? 'house' : 'shop', off: side * (1.55 + r() * .8), s: .9 + r() * .3, c: (r() * 6) | 0 });
        if (r() < .3) add(k, { kind: 'palm', off: -side * (1.7 + r() * 1.6), s: 1 });
        continue;
      }
      if (band === 0) {
        if (r() < .55) add(k, { kind: 'palm', off: side * (1.45 + r() * 2.4), s: .85 + r() * .5 });
        if (r() < .18) add(k, { kind: r() < .5 ? 'banana' : 'tree', off: -side * (1.5 + r() * 2), s: .9 + r() * .4 });
        if (r() < .05) add(k, { kind: 'house', off: side * (1.7 + r()), s: 1, c: (r() * 6) | 0 });
      } else if (band === 1) {
        if (r() < .5) add(k, { kind: r() < .75 ? 'tree' : 'palm', off: side * (1.4 + r() * 2.2), s: .9 + r() * .6 });
        if (r() < .12) add(k, { kind: 'rock', off: -side * (1.3 + r() * .8), s: .7 + r() * .6 });
      } else {
        add(k, { kind: 'tea', off: -(1.45 + r() * .5), s: 1 + r() * .2 });
        add(k, { kind: 'tea', off: (1.45 + r() * .5), s: 1 + r() * .2 });
        if (r() < .35) add(k, { kind: 'tea', off: side * (2.4 + r() * 1.4), s: 1.1 });
        if (r() < .2) add(k, { kind: 'euc', off: side * (2 + r() * 2), s: .9 + r() * .5 });
      }
    }
    // km stones every km on the left verge, boards every 10 km
    const segPerKm = 1000 / G.mPerSeg, toName = G.opts.to.name.split(',')[0];
    for (let km = 1; km < G.totalKm; km++) {
      const k = Math.round(km * segPerKm), left = Math.max(0, Math.round(G.totalKm - km));
      if (km % 10 === 0) add(k, { kind: 'board', off: -1.75, s: 1, text: toName, sub: left + ' km' });
      else add(k, { kind: 'stone', off: -1.22, s: 1, text: String(left) });
    }
    G.hairpins.forEach(h => { const k = Math.max(5, h - Math.round(260 / G.mPerSeg)); add(k, { kind: 'hairpin', off: -1.3, s: 1 }); add(k, { kind: 'hairpin', off: 1.3, s: 1 }); });
    segs[6].gate = { text: 'START · ' + G.opts.from.name.split(',')[0].toUpperCase() };
    segs[N].gate = { text: 'WELCOME TO ' + toName.toUpperCase(), finish: true };
  }

  /* -------------------------------------------------------------- traffic */
  const CAR_COLORS = ['#e8e8e8', '#c62828', '#1565c0', '#9e9e9e', '#2e7d32', '#212121', '#f9a825', '#6d4c41'];
  function spawnCar(c, ahead) {
    const r = Math.random, oncoming = r() < .55;
    const typeR = r(), type = typeR < .55 ? 'car' : typeR < .72 ? 'auto' : typeR < .88 ? 'bus' : 'truck';
    const base = G.pos + playerZ;
    c.z = base + (ahead ? (40 + r() * (DRAW - 50)) : (DRAW - 10 + r() * 20)) * SEG;
    if (c.z > G.N * SEG) { c.z = -1e9; return c; }
    c.type = type; c.oncoming = oncoming;
    c.off = oncoming ? 0.5 + (r() - .5) * .12 : -0.5 + (r() - .5) * .12;
    const sp = type === 'auto' ? .18 : type === 'bus' || type === 'truck' ? .24 : .32;
    c.speed = (oncoming ? -1 : 1) * MAX * (sp + r() * .14);
    c.color = CAR_COLORS[(r() * CAR_COLORS.length) | 0];
    c.w = type === 'bus' || type === 'truck' ? CAR_W * 1.25 : type === 'auto' ? CAR_W * .78 : CAR_W;
    c.hit = false;
    return c;
  }
  function initTraffic() { G.cars = []; for (let i = 0; i < 26; i++) G.cars.push(spawnCar({}, true)); }

  /* ------------------------------------------------------------ backdrop */
  let backdrop = null, stars = null;
  function buildBackdrop() {
    const bw = W * 2, bh = Math.round(H * .5);
    backdrop = document.createElement('canvas'); backdrop.width = bw; backdrop.height = bh;
    const b = backdrop.getContext('2d'), r = mulberry(42);
    const layer = (amp, base, col, freq, ph) => {
      b.fillStyle = col; b.beginPath(); b.moveTo(0, bh);
      for (let x = 0; x <= bw; x += 4) {
        const t = x / bw * Math.PI * 2;
        const y = bh - base - amp * (0.55 * Math.sin(t * freq + ph) + 0.3 * Math.sin(t * freq * 2.3 + ph * 2) + 0.15 * Math.sin(t * freq * 5.1 + ph));
        b.lineTo(x, y);
      }
      b.lineTo(bw, bh); b.closePath(); b.fill();
    };
    layer(bh * .32, bh * .38, 'rgba(120,150,160,.55)', 3, r() * 6);
    layer(bh * .26, bh * .18, 'rgba(70,110,90,.85)', 5, r() * 6);
    layer(bh * .16, bh * .02, 'rgba(40,85,50,1)', 8, r() * 6);
    stars = document.createElement('canvas'); stars.width = W; stars.height = Math.round(H * .6);
    const s = stars.getContext('2d');
    for (let i = 0; i < 160; i++) { s.fillStyle = `rgba(255,255,255,${.3 + r() * .7})`; s.fillRect(r() * W, r() * stars.height, r() < .1 ? 2 : 1, r() < .1 ? 2 : 1); }
  }

  /* ------------------------------------------------------------ rendering */
  const COL = {
    road: [[92, 92, 96], [84, 84, 88]], rumble: [[236, 236, 236], [36, 36, 36]], line: [245, 245, 245],
    grass: [[[64, 140, 48], [56, 128, 42]], [[58, 122, 50], [50, 112, 44]], [[96, 176, 64], [84, 160, 54]]]
  };
  function project(p, cx, cy, cz) {
    p.camera.x = -cx; p.camera.y = (p.world.y || 0) - cy; p.camera.z = p.world.z - cz;
    p.screen.scale = camDepth / p.camera.z;
    p.screen.x = Math.round(W / 2 + p.screen.scale * p.camera.x * W / 2);
    p.screen.y = Math.round(H / 2 - p.screen.scale * p.camera.y * H / 2);
    p.screen.w = Math.round(p.screen.scale * ROAD_W * W / 2);
  }
  function quad(x1, y1, x2, y2, x3, y3, x4, y4, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x3, y3); ctx.lineTo(x4, y4); ctx.closePath(); ctx.fill(); }
  function drawSeg(s, fogF, fog) {
    const a = s.p1.screen, b = s.p2.screen, alt = s.alt;
    ctx.fillStyle = rgb(COL.grass[s.band][alt], fogF, fog); ctx.fillRect(0, b.y, W, a.y - b.y + 1);
    const r1 = a.w / 8, r2 = b.w / 8;
    const rc = rgb(COL.rumble[alt], fogF, fog);
    quad(a.x - a.w - r1, a.y, a.x - a.w, a.y, b.x - b.w, b.y, b.x - b.w - r2, b.y, rc);
    quad(a.x + a.w + r1, a.y, a.x + a.w, a.y, b.x + b.w, b.y, b.x + b.w + r2, b.y, rc);
    quad(a.x - a.w, a.y, a.x + a.w, a.y, b.x + b.w, b.y, b.x - b.w, b.y, rgb(COL.road[alt], fogF, fog));
    const lc = rgb(COL.line, fogF, fog), e1 = a.w / 40, e2 = b.w / 40;
    // edge lines
    quad(a.x - a.w + e1, a.y, a.x - a.w + e1 * 2.2, a.y, b.x - b.w + e2 * 2.2, b.y, b.x - b.w + e2, b.y, lc);
    quad(a.x + a.w - e1, a.y, a.x + a.w - e1 * 2.2, a.y, b.x + b.w - e2 * 2.2, b.y, b.x + b.w - e2, b.y, lc);
    // dashed centre line
    if (s.i % 4 < 2) quad(a.x - e1, a.y, a.x + e1, a.y, b.x + e2, b.y, b.x - e2, b.y, lc);
  }

  /* ---- procedural sprites: (x = centre, y = ground, w = width in px) ---- */
  function shade(hex, f) { const n = parseInt(hex.slice(1), 16); let r = n >> 16, g = n >> 8 & 255, b = n & 255; r = clamp(r * f, 0, 255) | 0; g = clamp(g * f, 0, 255) | 0; b = clamp(b * f, 0, 255) | 0; return `rgb(${r},${g},${b})`; }
  function rr(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  const SPR = {
    palm(x, y, w, sp) {
      const h = w * 2.5, lean = (sp.off > 0 ? 1 : -1) * w * .18, tx = x + lean, ty = y - h;
      ctx.strokeStyle = '#7a5a3a'; ctx.lineWidth = Math.max(1, w * .07); ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x + lean * .2, y - h * .6, tx, ty); ctx.stroke();
      ctx.fillStyle = '#2f7d32';
      for (let i = 0; i < 8; i++) {
        const ang = -Math.PI / 2 + (i - 3.5) * .42, L = w * .62;
        ctx.save(); ctx.translate(tx, ty); ctx.rotate(ang + Math.PI / 2);
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(L * .5, -L * .25, L, L * .35); ctx.quadraticCurveTo(L * .5, 0, 0, 0); ctx.fill();
        ctx.restore();
      }
      ctx.fillStyle = '#5d4026'; ctx.beginPath(); ctx.arc(tx, ty + w * .04, w * .07, 0, 7); ctx.fill();
    },
    banana(x, y, w) {
      ctx.strokeStyle = '#6b8e23'; ctx.lineWidth = Math.max(1, w * .08); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - w * .9); ctx.stroke();
      ctx.fillStyle = '#7cb342';
      for (let i = 0; i < 5; i++) { ctx.save(); ctx.translate(x, y - w * .9); ctx.rotate(-1.2 + i * .6); ctx.beginPath(); ctx.ellipse(w * .28, 0, w * .32, w * .1, 0, 0, 7); ctx.fill(); ctx.restore(); }
    },
    tree(x, y, w) {
      ctx.fillStyle = '#5d4037'; ctx.fillRect(x - w * .05, y - w * .6, w * .1, w * .6);
      ctx.fillStyle = '#2e6b2f'; ctx.beginPath(); ctx.arc(x, y - w * .95, w * .42, 0, 7); ctx.fill();
      ctx.fillStyle = '#3a7d3a'; ctx.beginPath(); ctx.arc(x - w * .2, y - w * .75, w * .3, 0, 7); ctx.arc(x + w * .22, y - w * .8, w * .3, 0, 7); ctx.fill();
    },
    euc(x, y, w) {
      ctx.fillStyle = '#d7ccc8'; ctx.fillRect(x - w * .04, y - w * 2.6, w * .08, w * 2.6);
      ctx.fillStyle = '#4e7d5a'; ctx.beginPath(); ctx.ellipse(x, y - w * 2.4, w * .32, w * .75, 0, 0, 7); ctx.fill();
      ctx.fillStyle = '#5f8f69'; ctx.beginPath(); ctx.ellipse(x + w * .08, y - w * 1.8, w * .25, w * .45, 0, 0, 7); ctx.fill();
    },
    tea(x, y, w) {
      const h = w * .34;
      ctx.fillStyle = '#2f8f3a'; rr(x - w / 2, y - h, w, h, h * .5); ctx.fill();
      ctx.fillStyle = '#4fb34a'; rr(x - w / 2 + w * .04, y - h, w * .92, h * .55, h * .4); ctx.fill();
      ctx.fillStyle = 'rgba(0,60,10,.35)'; ctx.fillRect(x - w / 2, y - h * .18, w, h * .18);
    },
    rock(x, y, w) {
      ctx.fillStyle = '#7d7d7d'; ctx.beginPath(); ctx.moveTo(x - w / 2, y); ctx.lineTo(x - w * .38, y - w * .35); ctx.lineTo(x - w * .05, y - w * .5); ctx.lineTo(x + w * .35, y - w * .3); ctx.lineTo(x + w / 2, y); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#9e9e9e'; ctx.beginPath(); ctx.moveTo(x - w * .38, y - w * .35); ctx.lineTo(x - w * .05, y - w * .5); ctx.lineTo(x, y - w * .25); ctx.closePath(); ctx.fill();
    },
    house(x, y, w, sp) {
      const walls = ['#f5e6c8', '#cfe8f5', '#f7d2d2', '#e3f2c8', '#fff3b0', '#e8d5f5'][sp.c || 0], h = w * .45;
      ctx.fillStyle = walls; ctx.fillRect(x - w * .42, y - h, w * .84, h);
      ctx.fillStyle = '#b5532f'; ctx.beginPath(); ctx.moveTo(x - w * .52, y - h); ctx.lineTo(x - w * .3, y - h - w * .3); ctx.lineTo(x + w * .3, y - h - w * .3); ctx.lineTo(x + w * .52, y - h); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#8d3b1e'; ctx.fillRect(x - w * .52, y - h - w * .02, w * 1.04, w * .03);
      ctx.fillStyle = '#6d4c41'; ctx.fillRect(x - w * .07, y - h * .6, w * .14, h * .6);
      ctx.fillStyle = '#4a6572'; ctx.fillRect(x - w * .32, y - h * .7, w * .14, h * .3); ctx.fillRect(x + w * .18, y - h * .7, w * .14, h * .3);
    },
    shop(x, y, w, sp) {
      const h = w * .42, aw = ['#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#00897b'][sp.c || 0];
      ctx.fillStyle = '#eeeeee'; ctx.fillRect(x - w * .45, y - h, w * .9, h);
      ctx.fillStyle = '#424242'; ctx.fillRect(x - w * .36, y - h * .62, w * .72, h * .62);
      for (let i = 0; i < 6; i++) { ctx.fillStyle = i % 2 ? '#fff' : aw; ctx.beginPath(); ctx.moveTo(x - w * .5 + i * w / 6, y - h * .62); ctx.lineTo(x - w * .5 + (i + 1) * w / 6, y - h * .62); ctx.lineTo(x - w * .45 + (i + 1) * w * .9 / 6, y - h * .9); ctx.lineTo(x - w * .45 + i * w * .9 / 6, y - h * .9); ctx.fill(); }
      ctx.fillStyle = aw; ctx.fillRect(x - w * .45, y - h * 1.12, w * .9, h * .22);
    },
    stone(x, y, w, sp) {
      const sw = w * .55, sh = w * .8;
      ctx.fillStyle = '#f2f2f2'; rr(x - sw / 2, y - sh, sw, sh, sw * .45); ctx.fill();
      ctx.save(); rr(x - sw / 2, y - sh, sw, sh, sw * .45); ctx.clip(); ctx.fillStyle = '#f2c400'; ctx.fillRect(x - sw / 2, y - sh, sw, sh * .38); ctx.restore();
      if (w > 18) { ctx.fillStyle = '#222'; ctx.font = `700 ${Math.round(sw * .42)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(sp.text, x, y - sh * .38); }
    },
    board(x, y, w, sp) {
      const bw = w, bh = w * .42, top = y - w * .95;
      ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x - bw * .38, top + bh, w * .035, y - top - bh); ctx.fillRect(x + bw * .35, top + bh, w * .035, y - top - bh);
      ctx.fillStyle = '#0b7a3e'; rr(x - bw / 2, top, bw, bh, bh * .1); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1, w * .012); rr(x - bw / 2 + bw * .03, top + bh * .07, bw * .94, bh * .86, bh * .08); ctx.stroke();
      if (w > 40) {
        ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = `700 ${Math.round(bh * .3)}px system-ui,sans-serif`; ctx.fillText(sp.text, x, top + bh * .36, bw * .88);
        ctx.font = `600 ${Math.round(bh * .26)}px system-ui,sans-serif`; ctx.fillText(sp.sub, x, top + bh * .7);
      }
    },
    hairpin(x, y, w) {
      const s = w * .55, cy = y - w * .95;
      ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x - w * .025, cy, w * .05, y - cy);
      ctx.fillStyle = '#ffd400'; ctx.beginPath(); ctx.moveTo(x, cy - s * .7); ctx.lineTo(x + s * .7, cy); ctx.lineTo(x, cy + s * .7); ctx.lineTo(x - s * .7, cy); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#111'; ctx.lineWidth = Math.max(1, w * .045);
      ctx.beginPath(); ctx.moveTo(x - s * .16, cy + s * .3); ctx.lineTo(x - s * .16, cy - s * .05); ctx.arc(x, cy - s * .05, s * .16, Math.PI, 0); ctx.lineTo(x + s * .16, cy + s * .2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x + s * .05, cy + s * .12); ctx.lineTo(x + s * .16, cy + s * .26); ctx.lineTo(x + s * .27, cy + s * .12); ctx.stroke();
    }
  };
  const SPR_W = { palm: 1100, banana: 700, tree: 1300, euc: 900, tea: 1500, rock: 900, house: 2200, shop: 1800, stone: 260, board: 1500, hairpin: 520 };

  function drawVehicle(c, x, y, w) {
    const back = !c.oncoming, t = c.type;
    ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.beginPath(); ctx.ellipse(x, y, w * .55, w * .08, 0, 0, 7); ctx.fill();
    if (t === 'bus' || t === 'truck') {
      const h = w * 1.05, body = t === 'bus' ? (c.color === '#f9a825' ? '#f9a825' : '#c62828') : '#ef6c00';
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .42, y - w * .1, w * .18, w * .1); ctx.fillRect(x + w * .24, y - w * .1, w * .18, w * .1);
      ctx.fillStyle = body; rr(x - w / 2, y - h, w, h - w * .06, w * .06); ctx.fill();
      ctx.fillStyle = t === 'bus' ? '#fff3e0' : '#1565c0'; ctx.fillRect(x - w / 2, y - h * .45, w, h * .1);
      ctx.fillStyle = '#263238'; ctx.fillRect(x - w * .42, y - h * .9, w * .84, h * .34);
      ctx.fillStyle = back ? '#ff1744' : '#fff8e1';
      ctx.fillRect(x - w * .46, y - h * .28, w * .1, w * .07); ctx.fillRect(x + w * .36, y - h * .28, w * .1, w * .07);
      if (t === 'truck' && back && w > 70) { ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(w * .07)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('HORN OK PLEASE', x, y - h * .2); }
    } else if (t === 'auto') {
      const h = w * .95;
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .44, y - w * .12, w * .14, w * .12); ctx.fillRect(x + w * .3, y - w * .12, w * .14, w * .12);
      ctx.fillStyle = '#212121'; rr(x - w * .46, y - h * .45, w * .92, h * .36, w * .08); ctx.fill();
      ctx.fillStyle = '#fdd835'; rr(x - w * .5, y - h, w, h * .5, w * .25); ctx.fill();
      ctx.fillStyle = '#37474f'; ctx.fillRect(x - w * .34, y - h * .82, w * .68, h * .26);
      ctx.fillStyle = back ? '#ff1744' : '#fff8e1'; ctx.beginPath(); ctx.arc(x - w * .32, y - h * .3, w * .06, 0, 7); ctx.arc(x + w * .32, y - h * .3, w * .06, 0, 7); ctx.fill();
    } else {
      const h = w * .62;
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .44, y - w * .12, w * .17, w * .12); ctx.fillRect(x + w * .27, y - w * .12, w * .17, w * .12);
      ctx.fillStyle = c.color; rr(x - w / 2, y - h * .62, w, h * .5, w * .1); ctx.fill();
      ctx.fillStyle = shade(c.color, .82); ctx.beginPath(); ctx.moveTo(x - w * .4, y - h * .6); ctx.lineTo(x - w * .3, y - h); ctx.lineTo(x + w * .3, y - h); ctx.lineTo(x + w * .4, y - h * .6); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#263238'; ctx.beginPath(); ctx.moveTo(x - w * .34, y - h * .64); ctx.lineTo(x - w * .27, y - h * .94); ctx.lineTo(x + w * .27, y - h * .94); ctx.lineTo(x + w * .34, y - h * .64); ctx.closePath(); ctx.fill();
      ctx.fillStyle = back ? '#ff1744' : '#fffde7';
      ctx.fillRect(x - w * .47, y - h * .5, w * .15, h * .1); ctx.fillRect(x + w * .32, y - h * .5, w * .15, h * .1);
      ctx.fillStyle = '#fafafa'; ctx.fillRect(x - w * .1, y - h * .32, w * .2, h * .08);
    }
    if (G.night && !back) { // oncoming headlight glare
      const g = ctx.createRadialGradient(x, y - w * .3, 0, x, y - w * .3, w * 1.2);
      g.addColorStop(0, 'rgba(255,250,220,.55)'); g.addColorStop(1, 'rgba(255,250,220,0)'); ctx.fillStyle = g; ctx.fillRect(x - w * 1.2, y - w * 1.5, w * 2.4, w * 2.4);
    }
  }

  function drawPlayer(braking) {
    const touch = root.classList.contains('touchmode'), w = Math.max(W * .21, Math.min(H * .16, W * .4)), h = w * .62, bounce = (Math.abs(G.x) > 1 && G.speed > 0) ? (Math.random() - .5) * w * .03 : (G.speed > 0 ? Math.sin(G.pos / 90) * w * .004 : 0);
    const x = W / 2, y = H - (touch ? Math.max(H * .15, 120 * (W / innerWidth)) : H * .035) + bounce;
    ctx.save(); ctx.translate(x, y); ctx.rotate(G.steer * .035); ctx.translate(-x, -y);
    ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.beginPath(); ctx.ellipse(x, y, w * .58, w * .09, 0, 0, 7); ctx.fill();
    ctx.fillStyle = '#111'; rr(x - w * .47, y - w * .17, w * .2, w * .17, w * .04); ctx.fill(); rr(x + w * .27, y - w * .17, w * .2, w * .17, w * .04); ctx.fill();
    ctx.fillStyle = '#d32f2f'; rr(x - w / 2, y - h * .66, w, h * .54, w * .1); ctx.fill();
    ctx.fillStyle = '#b71c1c'; ctx.beginPath(); ctx.moveTo(x - w * .42, y - h * .64); ctx.lineTo(x - w * .32, y - h); ctx.lineTo(x + w * .32, y - h); ctx.lineTo(x + w * .42, y - h * .64); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#1c2a33'; ctx.beginPath(); ctx.moveTo(x - w * .36, y - h * .67); ctx.lineTo(x - w * .29, y - h * .95); ctx.lineTo(x + w * .29, y - h * .95); ctx.lineTo(x + w * .36, y - h * .67); ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.beginPath(); ctx.moveTo(x - w * .3, y - h * .7); ctx.lineTo(x - w * .25, y - h * .92); ctx.lineTo(x - w * .05, y - h * .92); ctx.lineTo(x - w * .16, y - h * .7); ctx.fill();
    ctx.fillStyle = '#222'; ctx.fillRect(x - w * .5, y - h * .2, w, h * .08);
    const lit = braking ? '#ff3d3d' : '#9c1b1b';
    ctx.fillStyle = lit; rr(x - w * .48, y - h * .56, w * .18, h * .13, w * .02); ctx.fill(); rr(x + w * .3, y - h * .56, w * .18, h * .13, w * .02); ctx.fill();
    if (braking) { const g = ctx.createRadialGradient(x, y - h * .5, 0, x, y - h * .5, w * .7); g.addColorStop(0, 'rgba(255,40,40,.35)'); g.addColorStop(1, 'rgba(255,40,40,0)'); ctx.fillStyle = g; ctx.fillRect(x - w, y - h * 1.2, w * 2, h * 1.4); }
    ctx.fillStyle = '#fafafa'; ctx.fillRect(x - w * .11, y - h * .4, w * .22, h * .1);
    ctx.fillStyle = '#111'; ctx.font = `700 ${Math.round(h * .07)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('KL VBR', x, y - h * .35);
    ctx.restore();
  }

  function drawBackground(playerY) {
    const band = G.segs[Math.min(G.segs.length - 1, Math.floor((G.pos + playerZ) / SEG))].band;
    const g = ctx.createLinearGradient(0, 0, 0, H * .6);
    if (G.night) { g.addColorStop(0, '#02030a'); g.addColorStop(1, '#0b1a2a'); }
    else { g.addColorStop(0, '#4f9fd8'); g.addColorStop(1, band === 2 ? '#dbe9ee' : '#bfe3f2'); }
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    if (G.night && stars) ctx.drawImage(stars, 0, 0);
    if (!G.night) { ctx.fillStyle = 'rgba(255,255,255,.85)'; for (let i = 0; i < 5; i++) { const cx = ((i * 0.23 + G.bgX * .3) % 1.2 - .1) * W, cy = H * (.08 + (i % 3) * .06); ctx.beginPath(); ctx.ellipse(cx, cy, W * .07, H * .025, 0, 0, 7); ctx.ellipse(cx + W * .04, cy - H * .015, W * .05, H * .025, 0, 0, 7); ctx.fill(); } }
    if (backdrop) {
      const hScale = band === 2 ? 1.35 : band === 1 ? 1.15 : .85, bh = backdrop.height * hScale;
      const yTop = H / 2 - bh + H * .02 + clamp(playerY / 400, -H * .05, H * .12);
      const ox = -((G.bgX % 1 + 1) % 1) * W;
      ctx.globalAlpha = G.night ? .35 : 1;
      ctx.drawImage(backdrop, ox, yTop, W * 2, bh); ctx.drawImage(backdrop, ox + W * 2, yTop, W * 2, bh);
      ctx.globalAlpha = 1;
      ctx.fillStyle = G.night ? '#05100a' : '#284f2c'; ctx.fillRect(0, yTop + bh - 1, W, H);
    }
  }

  function render(braking) {
    const segs = G.segs, base = Math.floor(G.pos / SEG), basePct = (G.pos % SEG) / SEG;
    const pAbs = G.pos + playerZ, pi = Math.floor(pAbs / SEG), ps = segs[Math.min(pi, segs.length - 1)], pPct = (pAbs % SEG) / SEG;
    const playerY = lerp(ps.p1.world.y, ps.p2.world.y, pPct);
    const band = ps.band;
    G.fog = G.night ? [6, 10, 18] : band === 2 ? [214, 228, 230] : [196, 222, 226];
    const dens = band === 2 ? 3.2 : band === 1 ? 2 : 1.4;
    drawBackground(playerY);

    for (let n = 0; n < DRAW; n++) { const s = segs[base + n]; if (s) s.cars.length = 0; }
    for (const c of G.cars) { const si = Math.floor(c.z / SEG); if (si >= base && si < base + DRAW && segs[si]) segs[si].cars.push(c); }

    let maxy = H, x = 0, dx = -(segs[base].curve * basePct);
    const shakeX = G.shake > 0 ? (Math.random() - .5) * G.shake * 30 : 0;
    for (let n = 0; n < DRAW; n++) {
      const s = segs[base + n]; if (!s) break;
      const d = n / DRAW; s.fogF = clamp(1 - Math.exp(-d * d * dens), 0, 1);
      s.clip = maxy;
      project(s.p1, G.x * ROAD_W - x + shakeX, playerY + CAM_H, G.pos);
      project(s.p2, G.x * ROAD_W - x - dx + shakeX, playerY + CAM_H, G.pos);
      x += dx; dx += s.curve;
      if (s.p1.camera.z <= camDepth || s.p2.screen.y >= s.p1.screen.y || s.p2.screen.y >= maxy) continue;
      drawSeg(s, s.fogF, G.fog);
      maxy = s.p1.screen.y;
    }
    for (let n = DRAW - 1; n > 0; n--) {
      const s = segs[base + n]; if (!s || s.p1.camera.z <= camDepth) continue;
      const sc = s.p1.screen.scale, clipY = s.clip, needClip = clipY < H;
      if (needClip) { ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, clipY); ctx.clip(); }
      for (const sp of s.sprites) {
        const w = SPR_W[sp.kind] * sp.s * sc * W / 2; if (w < 1.5) continue;
        const sx = s.p1.screen.x + sc * sp.off * ROAD_W * W / 2;
        if (sx + w < -20 || sx - w > W + 20) continue;
        ctx.globalAlpha = 1 - s.fogF * .92;
        SPR[sp.kind](sx, s.p1.screen.y, w, sp);
        ctx.globalAlpha = 1;
      }
      if (s.gate) drawGate(s, sc);
      for (const c of s.cars) {
        const pct = (c.z % SEG) / SEG, csc = lerp(s.p1.screen.scale, s.p2.screen.scale, pct);
        const cx = lerp(s.p1.screen.x, s.p2.screen.x, pct) + csc * c.off * ROAD_W * W / 2;
        const cy = lerp(s.p1.screen.y, s.p2.screen.y, pct), w = c.w * csc * W / 2;
        if (w > 2) { ctx.globalAlpha = 1 - s.fogF * .9; drawVehicle(c, cx, cy, w); ctx.globalAlpha = 1; }
      }
      if (needClip) ctx.restore();
    }
    if (G.night) {
      const g = ctx.createRadialGradient(W / 2, H * .78, W * .05, W / 2, H * .7, W * .62);
      g.addColorStop(0, 'rgba(0,0,10,.05)'); g.addColorStop(.4, 'rgba(0,0,10,.5)'); g.addColorStop(1, 'rgba(0,0,10,.9)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
    drawPlayer(braking);
    if (G.state === 'countdown') {
      const n = Math.ceil(G.countdown);
      ctx.fillStyle = n > 0 ? '#fff' : '#00ff41'; ctx.font = `700 ${Math.round(H * .2)}px 'Space Grotesk',system-ui,sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 20;
      ctx.fillText(n > 0 ? String(n) : 'GO', W / 2, H * .38); ctx.shadowBlur = 0;
    }
  }
  function drawGate(s, sc) {
    const a = s.p1.screen, lx = a.x - a.w * 1.25, rx = a.x + a.w * 1.25, top = a.y - a.w * .9, bh = a.w * .22;
    if (a.w < 6) return;
    ctx.fillStyle = '#eeeeee'; ctx.fillRect(lx - a.w * .03, top, a.w * .06, a.y - top); ctx.fillRect(rx - a.w * .03, top, a.w * .06, a.y - top);
    ctx.fillStyle = s.gate.finish ? '#111' : '#0b7a3e'; ctx.fillRect(lx, top, rx - lx, bh);
    if (s.gate.finish) { const sq = bh / 2; for (let i = 0; lx + i * sq < rx; i++) { ctx.fillStyle = i % 2 ? '#fff' : '#111'; ctx.fillRect(lx + i * sq, top + bh, Math.min(sq, rx - lx - i * sq), sq * .6); } }
    if (a.w > 40) { ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(bh * .5)}px 'Space Grotesk',system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(s.gate.text, a.x, top + bh / 2, (rx - lx) * .92); }
  }

  /* ----------------------------------------------------------- minimap */
  let miniBase = null, miniProj = null;
  function buildMini() {
    const pts = G.pts, S = mini.width, pad = 22;
    let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
    pts.forEach(p => { minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng); });
    const kx = Math.cos(rad((minLat + maxLat) / 2)), spanX = (maxLng - minLng) * kx || 1e-6, spanY = (maxLat - minLat) || 1e-6, sc = (S - pad * 2) / Math.max(spanX, spanY);
    const ox = (S - spanX * sc) / 2, oy = (S - spanY * sc) / 2;
    miniProj = p => [ox + (p.lng - minLng) * kx * sc, S - (oy + (p.lat - minLat) * sc)];
    miniBase = document.createElement('canvas'); miniBase.width = miniBase.height = S;
    const m = miniBase.getContext('2d');
    m.strokeStyle = 'rgba(0,255,65,.25)'; m.lineWidth = 7; m.lineJoin = m.lineCap = 'round';
    m.beginPath(); pts.forEach((p, i) => { const [x, y] = miniProj(p); i ? m.lineTo(x, y) : m.moveTo(x, y); }); m.stroke();
    m.strokeStyle = G.opts.color || '#00ff41'; m.lineWidth = 3; m.stroke();
    const [ex, ey] = miniProj(pts[pts.length - 1]); m.fillStyle = '#fff'; m.beginPath(); m.arc(ex, ey, 6, 0, 7); m.fill();
  }
  function drawMini(k) {
    if (!miniBase) return;
    mctx.clearRect(0, 0, mini.width, mini.height); mctx.drawImage(miniBase, 0, 0);
    const p = G.pts[clamp(k, 0, G.pts.length - 1)], [x, y] = miniProj(p);
    mctx.fillStyle = '#ff3d3d'; mctx.strokeStyle = '#fff'; mctx.lineWidth = 3; mctx.beginPath(); mctx.arc(x, y, 8, 0, 7); mctx.fill(); mctx.stroke();
  }

  /* ----------------------------------------------------------------- audio */
  let ac = null, eng = null, engGain = null, filt = null;
  function audioInit() {
    if (ac) { ac.resume && ac.resume(); return; }
    try {
      ac = new (window.AudioContext || window.webkitAudioContext)();
      eng = ac.createOscillator(); eng.type = 'sawtooth'; filt = ac.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = 500;
      engGain = ac.createGain(); engGain.gain.value = 0; eng.connect(filt); filt.connect(engGain); engGain.connect(ac.destination); eng.start();
    } catch (e) { ac = null; }
  }
  function engine(pct, on) {
    if (!ac) return; const t = ac.currentTime;
    eng.frequency.setTargetAtTime(36 + pct * 150, t, .06); filt.frequency.setTargetAtTime(380 + pct * 900, t, .1);
    engGain.gain.setTargetAtTime(on && !muted ? .03 + pct * .03 : 0, t, .08);
  }
  function horn() {
    if (!ac || muted) return; const t = ac.currentTime, g = ac.createGain(); g.gain.setValueAtTime(.06, t); g.gain.setTargetAtTime(0, t + .32, .04); g.connect(ac.destination);
    [415, 523].forEach(f => { const o = ac.createOscillator(); o.type = 'square'; o.frequency.value = f; o.connect(g); o.start(t); o.stop(t + .5); });
  }
  function bump(strength) {
    if (!ac || muted) return; const t = ac.currentTime, len = ac.sampleRate * .3, buf = ac.createBuffer(1, len, ac.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
    const s = ac.createBufferSource(), g = ac.createGain(); g.gain.value = .25 * strength; s.buffer = buf; s.connect(g); g.connect(ac.destination); s.start(t);
  }
  function toggleMute() { muted = !muted; localStorage.setItem('dg-muted', muted ? '1' : '0'); root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪'; toast(muted ? 'Sound off' : 'Sound on'); }

  /* ------------------------------------------------------------- update */
  let toastTimer = 0;
  function toast(msg, warn) { const t = els.toast; t.textContent = msg; t.classList.toggle('warn', !!warn); t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 1600); }

  function update(dt) {
    const segs = G.segs;
    const pAbs = G.pos + playerZ, pi = Math.floor(pAbs / SEG), ps = segs[Math.min(pi, segs.length - 1)];
    const pct = G.speed / MAX, finished = G.state === 'finished';
    if (G.state === 'countdown') { G.countdown -= dt; if (G.countdown <= -0.6) G.state = 'drive'; }
    const canDrive = G.state === 'drive';
    const dxs = dt * 2 * pct;
    let steer = 0;
    if (canDrive && keys.left) steer = -1; else if (canDrive && keys.right) steer = 1;
    G.steer = lerp(G.steer, steer, Math.min(1, dt * 10));
    G.x += dxs * steer;
    G.x -= dxs * pct * ps.curve * CENTRIFUGAL;
    const braking = canDrive && keys.down || finished;
    if (canDrive && keys.up) G.speed += ACCEL * dt; else if (braking) G.speed += BRAKE * dt; else G.speed += DECEL * dt;
    if (Math.abs(G.x) > 1.05) {
      if (G.speed > OFF_LIMIT) G.speed += OFF_DECEL * dt;
      // scenery collisions
      for (const sp of ps.sprites) {
        const sw = SPR_W[sp.kind] * sp.s / ROAD_W * .5;
        if (sp.kind !== 'stone' && Math.abs(G.x - sp.off) < sw * .6 + .1 && G.speed > MAX * .1) { G.speed = MAX * .08; G.shake = .5; bump(1); toast('Ouch!', true); break; }
      }
    }
    G.x = clamp(G.x, -2.4, 2.4);
    G.speed = clamp(G.speed, 0, MAX);
    G.pos += G.speed * dt;

    // traffic
    for (const c of G.cars) {
      if (c.z < -1e8) { if (Math.random() < .02) spawnCar(c, false); continue; }
      c.z += c.speed * dt;
      const rel = c.z - pAbs;
      if (rel < -SEG * 6 || rel > SEG * (DRAW + 30) || c.z > G.N * SEG) { spawnCar(c, false); continue; }
      if (!c.hit && canDrive && Math.abs(rel) < SEG * .8) {
        const overlap = Math.abs(G.x - c.off) < (CAR_W + c.w) / ROAD_W * .36;
        if (overlap) {
          c.hit = true; G.shake = c.oncoming ? .9 : .4; bump(c.oncoming ? 1.4 : .7); G.crashes++;
          if (c.oncoming) { G.speed = 0; toast('Head-on! Keep LEFT', true); }
          else { G.speed = Math.max(0, c.speed * .7); G.pos = Math.max(0, c.z - playerZ - SEG); toast('Bumped!', true); }
        }
      }
    }
    if (G.shake > 0) G.shake = Math.max(0, G.shake - dt * 1.8);

    // background parallax follows the curve you're on
    G.bgX += ps.curve * pct * dt * .045;

    // progress
    const k = Math.min(G.N, Math.floor(pAbs / SEG));
    if (canDrive) {
      G.time += dt;
      const kmh = pct * KMH_MAX; G.maxKmh = Math.max(G.maxKmh, kmh);
      while (G.hpPassed < G.hairpins.length && k >= G.hairpins[G.hpPassed]) { G.hpPassed++; toast(`Hairpin ${G.hpPassed} / ${G.hairpins.length}`); }
      const ahead = G.hairpins[G.hpPassed]; if (ahead && ahead - k === Math.round(320 / G.mPerSeg)) toast('⚠ Hairpin ahead — brake!', true);
      if (pAbs >= G.N * SEG) { G.state = 'finished'; G.finishedAt = performance.now(); toast('You made it to ' + G.opts.to.name.split(',')[0] + '!'); horn(); }
    }
    if (finished && G.speed <= 0 && performance.now() - G.finishedAt > 900 && !G.endShown) { G.endShown = true; showEnd(); }
    engine(pct, G.state !== 'paused');
    return braking;
  }

  let hudT = 0;
  function hud(force) {
    const now = performance.now(); if (!force && now - hudT < 90) return; hudT = now;
    const pAbs = G.pos + playerZ, k = Math.min(G.N, Math.floor(pAbs / SEG)), frac = k / G.N;
    const ps = G.segs[Math.min(k, G.segs.length - 1)], el = G.elev[Math.min(k, G.N)];
    els.spd.textContent = Math.round(G.speed / MAX * KMH_MAX);
    els.prog.style.width = (frac * 100).toFixed(1) + '%';
    els.km.textContent = `${(frac * G.totalKm).toFixed(1)} / ${G.totalKm.toFixed(0)} km`;
    els.region.textContent = (ps.band === 0 ? 'Lowlands · coconut country' : ps.band === 1 ? 'Ghat road · climbing' : 'High range · tea estates') + ` · ${Math.round(el)} m`;
    els.stats.innerHTML = `⏱ ${fmtTime(G.time)}<br>↩ hairpins ${G.hpPassed}/${G.hairpins.length}${G.crashes ? `<br>✖ ${G.crashes} bump${G.crashes > 1 ? 's' : ''}` : ''}`;
    drawMini(k);
  }

  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(.05, (t - lastT) / 1000 || 0); lastT = t;
    if (G.state === 'paused' || G.state === 'intro' || G.state === 'idle' || G.state === 'loading' || G.state === 'end') {
      if (G.state !== 'loading' && G.segs.length) render(false);
      engine(0, false); return;
    }
    const braking = update(dt);
    render(braking); hud();
  }

  /* -------------------------------------------------------------- screens */
  function screen(html) { els.screen.innerHTML = html; els.screen.hidden = !html; const f = els.screen.querySelector('[data-focus]') || els.screen.querySelector('button'); f && f.focus({ preventScroll: true }); }
  function bestKey() { return 'dg-best-' + G.opts.label; }
  function showIntro() {
    G.state = 'intro';
    const best = parseFloat(localStorage.getItem(bestKey()));
    const fullMin = G.N / 60 / 60;
    screen(`<div class="panel">
      <div class="eb">Drive it yourself · route replica</div>
      <h2>${escH(G.opts.label)}</h2>
      <div class="facts">
        <div><b>${G.totalKm.toFixed(0)} km</b><span>real distance</span></div>
        <div><b>${Math.round(G.climb).toLocaleString()} m</b><span>total climb${G.elevOk ? '' : ' (est.)'}</span></div>
        <div><b>${Math.round(G.peak).toLocaleString()} m</b><span>highest point</span></div>
        <div><b>${G.hairpins.length}</b><span>hairpin bends</span></div>
      </div>
      <p>Every bend and climb comes from the real road. The distance is squeezed so the whole drive takes about ${Math.max(1, Math.round(fullMin * 1.5))}–${Math.max(2, Math.round(fullMin * 2.2))} minutes.</p>
      <p><b style="color:#ffd400">India drives on the left.</b> Oncoming buses, autos and lorries use the right lane, so overtake carefully.</p>
      <div class="keys"><span><kbd>↑</kbd>/<kbd>W</kbd> accelerate</span><span><kbd>↓</kbd>/<kbd>S</kbd> brake</span><span><kbd>←</kbd><kbd>→</kbd> steer</span><span><kbd>H</kbd> horn</span><span><kbd>P</kbd> pause</span></div>
      ${isFinite(best) ? `<p class="pb">Your best: ${fmtTime(best)}</p>` : ''}
      <div class="row"><button class="go" type="button" data-act="start" data-focus>Start driving ▶</button><button class="ghost" type="button" data-act="exit">Back to map</button>
        <span class="tod" role="group" aria-label="Time of day"><button type="button" data-tod="day" aria-pressed="${!G.night}">☀ Day</button><button type="button" data-tod="night" aria-pressed="${G.night}">☾ Night</button></span></div>
      <p class="small">Road shape: OpenStreetMap via OSRM · Elevation: ${G.elevOk ? 'Open-Meteo' : 'approximated (elevation service unavailable)'} · Starts at the current time in Kerala.</p>
    </div>`);
    els.screen.querySelector('[data-act="start"]').onclick = begin;
    els.screen.querySelector('[data-act="exit"]').onclick = exit;
    els.screen.querySelectorAll('[data-tod]').forEach(b => b.onclick = () => { G.night = b.dataset.tod === 'night'; els.screen.querySelectorAll('[data-tod]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); });
  }
  function reset() {
    G.pos = 0; G.x = -0.5; G.speed = 0; G.steer = 0; G.time = 0; G.crashes = 0; G.hpPassed = 0; G.maxKmh = 0; G.endShown = false; G.shake = 0;
    initTraffic();
  }
  function begin() { audioInit(); reset(); screen(''); G.state = 'countdown'; G.countdown = 3; hud(true); root.focus(); }
  function showEnd() {
    G.state = 'end';
    const key = bestKey(), prev = parseFloat(localStorage.getItem(key)), pb = !isFinite(prev) || G.time < prev;
    if (pb) localStorage.setItem(key, String(G.time));
    screen(`<div class="panel">
      <div class="eb">Arrived · ${escH(G.opts.to.name)}</div>
      <h2>${escH(G.opts.label)}</h2>
      <div class="res"><div><b>${fmtTime(G.time)}</b><span>your time</span></div><div><b>${G.crashes}</b><span>bumps</span></div><div><b>${Math.round(G.maxKmh)}</b><span>top km/h</span></div></div>
      ${pb ? '<p class="pb">★ New personal best on this road!</p>' : `<p>Your best here: ${fmtTime(prev)}</p>`}
      <p>That's ${G.totalKm.toFixed(0)} km of real road${G.hairpins.length ? ` and ${G.hairpins.length} hairpin${G.hairpins.length > 1 ? 's' : ''}` : ''}. I've done this one for real.</p>
      <div class="row"><button class="go" type="button" data-act="again" data-focus>Drive again ↻</button><button class="ghost" type="button" data-act="exit">Back to map</button></div>
    </div>`);
    els.screen.querySelector('[data-act="again"]').onclick = begin;
    els.screen.querySelector('[data-act="exit"]').onclick = exit;
  }
  function togglePause(force) {
    if (G.state === 'paused' && force !== true) {
      G.state = G._prev || 'drive'; screen(''); root.focus(); return;
    }
    if (G.state !== 'drive' && G.state !== 'countdown') return;
    G._prev = G.state; G.state = 'paused';
    screen(`<div class="panel" style="text-align:center"><div class="eb">Paused</div><h2>Taking a chai break ☕</h2>
      <div class="row" style="justify-content:center"><button class="go" type="button" data-act="resume" data-focus>Resume</button><button class="ghost" type="button" data-act="restart">Restart</button><button class="ghost" type="button" data-act="exit">Exit</button></div></div>`);
    els.screen.querySelector('[data-act="resume"]').onclick = () => togglePause();
    els.screen.querySelector('[data-act="restart"]').onclick = begin;
    els.screen.querySelector('[data-act="exit"]').onclick = exit;
  }

  /* ---------------------------------------------------------------- input */
  const KEYMAP = { ArrowLeft: 'left', a: 'left', A: 'left', ArrowRight: 'right', d: 'right', D: 'right', ArrowUp: 'up', w: 'up', W: 'up', ArrowDown: 'down', s: 'down', S: 'down', ' ': 'down' };
  function onKey(e) {
    if (!root || root.hidden) return;
    const down = e.type === 'keydown', k = KEYMAP[e.key];
    const inScreen = !els.screen.hidden;
    if (k && !inScreen) { keys[k] = down; e.preventDefault(); }
    if (down) {
      if (e.key === 'Escape') { e.preventDefault(); if (G.state === 'drive' || G.state === 'countdown') togglePause(); else if (G.state === 'paused') togglePause(); else exit(); }
      else if ((e.key === 'p' || e.key === 'P') && !inScreen) togglePause();
      else if (e.key === 'p' || e.key === 'P') { if (G.state === 'paused') togglePause(); }
      else if (e.key === 'm' || e.key === 'M') toggleMute();
      else if ((e.key === 'h' || e.key === 'H') && !e.repeat) horn();
      else if (e.key === 'Tab' && inScreen) { // trap focus in the panel
        const f = Array.from(root.querySelectorAll('.screen button, .btns button')); const i = f.indexOf(document.activeElement);
        e.preventDefault(); (f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length] || f[0]).focus();
      }
    }
    e.stopPropagation();
  }
  addEventListener('keydown', onKey, true);
  addEventListener('keyup', onKey, true);

  /* ------------------------------------------------------------ lifecycle */
  const elevCache = {};
  async function start(opts) {
    buildDOM();
    G.opts = opts; G.night = (() => { const h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date()); return h >= 19 || h < 6; })();
    root.hidden = false; root.tabIndex = -1; document.documentElement.style.overflow = 'hidden';
    resize();
    els.route.textContent = opts.label; els.from.textContent = opts.from.name; els.to.textContent = opts.to.name;
    root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪';
    G.state = 'loading'; G.segs = [];
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    screen(`<div class="loading" role="status"><i></i>Surveying the road from ${escH(opts.from.name)}…</div>`);
    cancelAnimationFrame(raf); lastT = performance.now(); raf = requestAnimationFrame(frame);
    try {
      const coords = opts.coords && opts.coords.length > 1 ? opts.coords : await fetchRoute(opts.from.ll, opts.to.ll);
      if (root.hidden) return;
      // total length first, then pick a resolution (~25 m per segment, capped)
      const probe = resample(coords, 10);
      G.totalKm = probe.D / 1000;
      G.N = clamp(Math.round(G.totalKm * 40), 800, 6000);
      const r = resample(coords, G.N); G.pts = r.pts; G.mPerSeg = r.D / G.N;
      const ck = opts.label + '|' + G.N;
      let elev = elevCache[ck] || null;
      for (let attempt = 0; !elev && attempt < 3; attempt++) {
        try { elev = await fetchElevation(G.pts); elevCache[ck] = elev; }
        catch (_) { await new Promise(r => setTimeout(r, 700 * (attempt + 1))); }
      }
      if (root.hidden) return;
      buildTrack(coords, elev); buildMini(); reset(); hud(true);
      showIntro();
    } catch (e) {
      screen(`<div class="panel"><div class="eb">Road closed</div><h2>Couldn't load this route</h2><p>The routing service didn't answer. Check your connection and try again.</p>
        <div class="row"><button class="go" type="button" data-act="retry" data-focus>Try again</button><button class="ghost" type="button" data-act="exit">Back to map</button></div></div>`);
      els.screen.querySelector('[data-act="retry"]').onclick = () => start(opts);
      els.screen.querySelector('[data-act="exit"]').onclick = exit;
    }
  }
  function exit() {
    if (!root || root.hidden) return;
    root.hidden = true; G.state = 'idle'; cancelAnimationFrame(raf);
    Object.keys(keys).forEach(k => keys[k] = false);
    engine(0, false); if (ac && ac.suspend) setTimeout(() => ac.suspend(), 200);
    document.documentElement.style.overflow = G.opts && G.opts.keepScrollLock ? 'hidden' : '';
    const cb = G.opts && G.opts.onExit; cb && cb();
  }

  window.DriveGame = { start, exit, get active() { return !!root && !root.hidden; } };
  if (/[?&]dgdebug\b/.test(location.search)) window.__dg = G;   // test hook, only with ?dgdebug
})();
