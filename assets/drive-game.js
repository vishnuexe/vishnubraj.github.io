/* =====================================================================
   Drive Game v2 — drive a replica of a real road.
   Road data
     · bends: OSRM route geometry (heading change per ~25 m step)
     · hills: Open-Meteo elevation (real grades pull you back uphill)
     · road names + sat-nav: OSRM route steps
     · scenery by altitude: coconut country → ghat road → tea estates
   Driving
     · auto gearbox with rpm + torque curve, engine braking, drag
     · grip model: understeer, slides, handbrake drifts, surface + rain grip
     · humps, potholes, cows, left-hand traffic with simple AI
     · chase / cockpit (right-hand drive) cameras, speed FOV, roll, shake
   Meta
     · 4 vehicles, weather (clear / monsoon / mist), time of day
     · score (overtakes, close calls, clean hairpins, drifts), medals,
       ghost of your best run per road + vehicle
     · keyboard, gamepad, touch buttons or tilt steering
   API: window.DriveGame.start({ label, from, to, coords?, color?, keepScrollLock?, onExit? })
   ===================================================================== */
(function () {
  'use strict';
  if (window.DriveGame) return;

  /* ============================================================ constants */
  const SEG = 200, ROAD_W = 1400, DRAW = 230, KMH = 100, REF_KMH = 120;
  const CAM_CHASE = 1000, CAM_COCKPIT = 470, BASE_FOV = 100;
  const BASE_DEPTH = 1 / Math.tan((BASE_FOV / 2) * Math.PI / 180);
  const playerZ = CAM_CHASE * BASE_DEPTH;
  const CF = 0.62;                                   // centrifugal strength
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const VEH = {
    hatch: { kind: 'hatch', name: 'Hatchback', desc: 'Nimble and balanced. A good first drive.', maxKmh: 150, accel: 1.0, brake: 1.0, grip: 1.0, steer: 2.3, gears: [0, 38, 62, 88, 116, 150], idle: 850, red: 6500, w: 460, color: '#d32f2f', sound: 'car', dash: 'car' },
    suv:   { kind: 'suv', name: 'SUV', desc: 'Planted on the ghats. Slow off the line, brilliant grip.', maxKmh: 160, accel: .84, brake: .95, grip: 1.14, steer: 2.0, gears: [0, 34, 60, 90, 122, 160], idle: 750, red: 4800, w: 540, color: '#eceff1', sound: 'diesel', dash: 'car' },
    auto:  { kind: 'auto', name: 'Auto-rickshaw', desc: 'Kerala\'s finest. Slow, twitchy, tips over if you push it.', maxKmh: 68, accel: .72, brake: .8, grip: .8, steer: 2.9, gears: [0, 18, 33, 50, 68], idle: 1300, red: 5600, w: 380, color: '#fdd835', sound: 'auto', dash: 'auto' },
    bike:  { kind: 'bike', name: 'Motorbike', desc: 'Thumping single. Quick, leans hard, less grip in the wet.', maxKmh: 132, accel: 1.16, brake: .86, grip: .93, steer: 2.6, gears: [0, 30, 55, 80, 106, 132], idle: 1000, red: 6000, w: 230, color: '#263238', sound: 'bike', dash: 'bike' }
  };

  /* ============================================================== helpers */
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rad = d => d * Math.PI / 180;
  function mulberry(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function hav(a, b) { const R = 6371000, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng); const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); }
  function bearing(a, b) { const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat)); const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng)); return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; }
  function smooth(arr, r) { const out = new Array(arr.length); let sum = 0, n = 0; for (let i = 0; i < arr.length + r; i++) { if (i < arr.length) { sum += arr[i]; n++; } if (i - 2 * r - 1 >= 0) { sum -= arr[i - 2 * r - 1]; n--; } const c = i - r; if (c >= 0 && c < arr.length) out[c] = sum / n; } return out; }
  const fmtTime = s => { if (!isFinite(s)) return '–'; s = Math.max(0, s); const m = Math.floor(s / 60), r = s - m * 60; return m + ':' + (r < 10 ? '0' : '') + r.toFixed(1); };
  const rgb = (c, f, fog) => `rgb(${(c[0] + (fog[0] - c[0]) * f) | 0},${(c[1] + (fog[1] - c[1]) * f) | 0},${(c[2] + (fog[2] - c[2]) * f) | 0})`;
  const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function shade(hex, f) { const n = parseInt(hex.slice(1), 16); return `rgb(${clamp((n >> 16) * f, 0, 255) | 0},${clamp((n >> 8 & 255) * f, 0, 255) | 0},${clamp((n & 255) * f, 0, 255) | 0})`; }
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} } };

  /* =============================================================== styles */
  const CSS = `
  #dg{position:fixed; inset:0; z-index:400; background:#000; color:#d4ffdf; font-family:'JetBrains Mono',ui-monospace,monospace; user-select:none; -webkit-user-select:none; touch-action:none; overflow:hidden;}
  #dg[hidden]{display:none;}
  #dg canvas.view{position:absolute; inset:0; width:100%; height:100%; display:block;}
  #dg .hud{position:absolute; inset:0; pointer-events:none; text-shadow:0 1px 4px rgba(0,0,0,.9);}
  #dg .tl{position:absolute; left:16px; top:14px; max-width:40%;}
  #dg .route{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(.95rem,2vw,1.2rem); color:#fff; letter-spacing:-.02em;}
  #dg .road{font-size:.76rem; color:#fff; margin-top:3px; display:flex; align-items:center; gap:6px; min-height:1.1em;}
  #dg .road .ref{background:#0b7a3e; color:#fff; border-radius:4px; padding:0 5px; font-weight:700; font-size:.7rem; text-shadow:none;}
  #dg .region{font-size:.7rem; color:#7dffa8; margin-top:2px;}
  #dg .bar{position:absolute; left:50%; transform:translateX(-50%); top:14px; width:min(34vw,380px); text-align:center;}
  #dg .bar .lbl{display:flex; justify-content:space-between; font-size:.66rem; color:#e8fff0; margin-bottom:4px; gap:8px;}
  #dg .bar .lbl span{white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
  #dg .bar .trk{position:relative; height:6px; border-radius:3px; background:rgba(0,0,0,.55); border:1px solid rgba(0,255,65,.35);}
  #dg .bar .trk i{position:absolute; left:0; top:0; bottom:0; width:0; border-radius:3px; background:linear-gradient(90deg,#00a82b,#00ff41); box-shadow:0 0 8px #00ff41;}
  #dg .bar .trk b{position:absolute; top:-3px; width:3px; height:12px; margin-left:-1px; background:#b388ff; border-radius:2px; box-shadow:0 0 6px #b388ff; display:none;}
  #dg .bar .km{font-size:.72rem; margin-top:4px; color:#fff;}
  #dg .delta{font-size:.78rem; font-weight:700; margin-top:2px; min-height:1.1em;}
  #dg .delta.ahead{color:#69f0ae;} #dg .delta.behind{color:#ff8a80;}
  #dg .nav{position:absolute; left:50%; transform:translateX(-50%); top:100px; display:none; align-items:center; gap:10px; background:rgba(11,122,62,.92); color:#fff; border-radius:12px; padding:7px 14px; font-size:.82rem; box-shadow:0 8px 24px rgba(0,0,0,.45); text-shadow:none; white-space:nowrap; max-width:86vw;}
  #dg .nav.on{display:flex;}
  #dg .nav b{font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.2rem;}
  #dg .nav span{overflow:hidden; text-overflow:ellipsis;}
  #dg .tr{position:absolute; right:64px; top:10px; text-align:right;}
  #dg .spd{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(2rem,5vw,3.2rem); line-height:1; color:#fff;}
  #dg .spd small{font-size:.75rem; font-family:'JetBrains Mono',monospace; color:#7dffa8; margin-left:4px;}
  #dg .gear{display:flex; align-items:center; justify-content:flex-end; gap:8px; margin-top:4px; font-size:.75rem;}
  #dg .gear b{font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.1rem; color:#fff; min-width:1ch;}
  #dg .rpm{width:96px; height:6px; border-radius:3px; background:rgba(0,0,0,.55); overflow:hidden; border:1px solid rgba(255,255,255,.2);}
  #dg .rpm i{display:block; height:100%; width:0; background:linear-gradient(90deg,#00e676 0 70%,#ffd600 70% 88%,#ff1744 88%); background-size:96px 100%;}
  #dg .stats{font-size:.72rem; color:#e8fff0; margin-top:6px; line-height:1.55;}
  #dg .score{font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.05rem; font-weight:700; color:#ffd740; margin-top:4px;}
  #dg .pops{position:absolute; left:50%; top:30%; transform:translateX(-50%); display:flex; flex-direction:column; align-items:center; gap:4px;}
  #dg .pop{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(1rem,2.6vw,1.45rem); color:#fff; animation:dgpop 1.4s ease forwards; white-space:nowrap;}
  #dg .pop.good{color:#ffd740;} #dg .pop.bad{color:#ff8a80;} #dg .pop.info{color:#e8fff0; font-size:clamp(.9rem,2.2vw,1.15rem);}
  @keyframes dgpop{0%{opacity:0; transform:translateY(10px) scale(.9);}12%{opacity:1; transform:none;}75%{opacity:1;}100%{opacity:0; transform:translateY(-14px);}}
  #dg .mini{position:absolute; left:14px; bottom:14px; width:130px; height:130px; border-radius:14px; background:rgba(0,10,3,.7); border:1px solid rgba(0,255,65,.35); box-shadow:0 8px 30px rgba(0,0,0,.6);}
  #dg .btns{position:absolute; right:12px; top:12px; display:flex; flex-direction:column; gap:8px;}
  #dg .btns button{width:40px; height:40px; border-radius:12px; border:1px solid rgba(0,255,65,.4); background:rgba(0,12,4,.7); color:#00ff41; font:inherit; font-size:.9rem; cursor:pointer;}
  #dg .btns button:hover{background:#00ff41; color:#000;}
  #dg .touch{position:absolute; left:0; right:0; bottom:0; display:none; justify-content:space-between; align-items:flex-end; padding:0 14px max(18px,env(safe-area-inset-bottom)); pointer-events:none;}
  #dg .touch .grp{display:flex; gap:12px; align-items:flex-end; pointer-events:auto;}
  #dg .touch button{width:72px; height:72px; border-radius:50%; border:1px solid rgba(255,255,255,.35); background:rgba(0,0,0,.35); color:#fff; font-size:1.5rem; -webkit-backdrop-filter:blur(4px); backdrop-filter:blur(4px); touch-action:none;}
  #dg .touch button.sm{width:54px; height:54px; font-size:.62rem; font-family:inherit; line-height:1.1;}
  #dg .touch button.on{background:rgba(0,255,65,.45); border-color:#00ff41;}
  #dg .touch .gas{background:rgba(0,255,65,.18); border-color:rgba(0,255,65,.6);}
  #dg.touchmode .touch{display:flex;}
  #dg.touchmode.tilt .touch .steer{visibility:hidden;}
  #dg.touchmode .mini{bottom:auto; top:136px; width:84px; height:84px;}
  #dg .screen{position:absolute; inset:0; display:flex; align-items:flex-start; justify-content:center; padding:18px; background:radial-gradient(ellipse at center, rgba(0,20,6,.55), rgba(0,0,0,.9)); overflow-y:auto; touch-action:pan-y;}
  #dg .screen[hidden]{display:none;}
  #dg .panel{width:min(760px,100%); background:rgba(2,11,5,.94); border:1px solid rgba(0,255,65,.3); border-radius:20px; padding:24px; box-shadow:0 30px 80px -20px #000; margin:auto;}
  #dg .panel.sm{width:min(520px,100%);}
  #dg .eb{font-size:.7rem; letter-spacing:.14em; text-transform:uppercase; color:#3fa86a;}
  #dg .panel h2{font-family:'Space Grotesk',system-ui,sans-serif; font-size:clamp(1.5rem,4.2vw,2.3rem); letter-spacing:-.035em; line-height:1.05; color:#eafff0; margin:.35rem 0 .9rem;}
  #dg h3{font-size:.7rem; letter-spacing:.14em; text-transform:uppercase; color:#3fa86a; font-weight:500; margin:16px 0 8px;}
  #dg .facts{display:grid; grid-template-columns:repeat(4,1fr); gap:8px;}
  #dg .facts div{border:1px solid rgba(0,255,65,.18); border-radius:12px; padding:9px 11px; background:rgba(0,255,65,.04);}
  #dg .facts b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.2rem; color:#fff;}
  #dg .facts span{font-size:.66rem; color:#7fe8a5;}
  #dg .vehs{display:grid; grid-template-columns:repeat(4,1fr); gap:8px;}
  #dg .veh{font:inherit; text-align:left; background:rgba(0,255,65,.03); border:1px solid rgba(0,255,65,.18); border-radius:14px; padding:8px; color:#d4ffdf; cursor:pointer; transition:border-color .2s, background .2s;}
  #dg .veh:hover{border-color:rgba(0,255,65,.5);}
  #dg .veh[aria-pressed="true"]{border-color:#00ff41; background:rgba(0,255,65,.1); box-shadow:0 0 0 1px #00ff41 inset;}
  #dg .veh canvas{width:100%; height:auto; aspect-ratio:4/3; display:block; border-radius:9px; background:linear-gradient(#4f9fd8,#bfe3f2 60%,#5d5d62 60%);}
  #dg .veh b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:.92rem; color:#fff; margin:6px 0 4px;}
  #dg .veh .st{display:grid; grid-template-columns:auto 1fr; gap:2px 6px; font-size:.6rem; color:#7fe8a5; align-items:center;}
  #dg .veh .st i{height:4px; border-radius:2px; background:rgba(0,255,65,.12); position:relative; overflow:hidden;}
  #dg .veh .st i::after{content:""; position:absolute; left:0; top:0; bottom:0; width:var(--v); background:#00ff41;}
  #dg .vdesc{font-size:.76rem; color:#7fe8a5; margin-top:8px; min-height:1.3em;}
  #dg .opts{display:grid; grid-template-columns:auto 1fr; gap:8px 12px; align-items:center; font-size:.76rem;}
  #dg .seg{display:inline-flex; flex-wrap:wrap; border:1px solid rgba(0,255,65,.35); border-radius:14px; overflow:hidden; justify-self:start;}
  #dg .seg button{font:inherit; font-size:.72rem; background:transparent; color:#7fe8a5; border:0; padding:.42rem .75rem; cursor:pointer;}
  #dg .seg button[aria-pressed="true"]{background:#00ff41; color:#000;}
  #dg .medals{display:flex; flex-wrap:wrap; gap:8px 16px; font-size:.78rem; color:#e8fff0;}
  #dg p{font-size:.8rem; color:#7fe8a5; line-height:1.6; margin:.4rem 0;}
  #dg p.small{font-size:.68rem; color:#3fa86a;}
  #dg .keys{display:flex; flex-wrap:wrap; gap:6px 14px; font-size:.74rem; color:#d4ffdf; margin:6px 0 2px;}
  #dg kbd{font-family:inherit; font-size:.7rem; border:1px solid rgba(0,255,65,.45); border-bottom-width:2px; border-radius:5px; padding:0 .35rem; color:#00ff41; margin-right:3px;}
  #dg .row{display:flex; flex-wrap:wrap; gap:10px; margin-top:16px; align-items:center;}
  #dg .go{font:inherit; font-weight:700; font-size:.9rem; background:#00ff41; color:#000; border:0; border-radius:999px; padding:.8rem 1.4rem; cursor:pointer; box-shadow:0 0 6px rgba(0,255,65,.65),0 0 18px rgba(0,255,65,.35);}
  #dg .go:hover{filter:brightness(1.1);}
  #dg .ghost{font:inherit; font-size:.8rem; background:transparent; color:#00ff41; border:1px solid rgba(0,255,65,.45); border-radius:999px; padding:.72rem 1.1rem; cursor:pointer;}
  #dg .ghost:hover{background:rgba(0,255,65,.1);}
  #dg .loading{font-size:.9rem; color:#7fe8a5; text-align:center; margin:auto;}
  #dg .loading i{display:block; width:46px; height:46px; margin:0 auto 14px; border-radius:50%; border:2px solid rgba(0,255,65,.2); border-top-color:#00ff41; animation:dgspin 1s linear infinite;}
  @keyframes dgspin{to{transform:rotate(360deg);}}
  #dg .res{display:grid; grid-template-columns:repeat(3,1fr); gap:8px; margin:4px 0 10px;}
  #dg .res div{text-align:center; border:1px solid rgba(0,255,65,.18); border-radius:12px; padding:10px 6px;}
  #dg .res b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.4rem; color:#fff;}
  #dg .res span{font-size:.66rem; color:#7fe8a5;}
  #dg .medal{font-size:2.6rem; line-height:1; float:right; margin-left:12px;}
  #dg .brk{width:100%; border-collapse:collapse; font-size:.76rem; margin-top:4px;}
  #dg .brk td{padding:3px 0; border-bottom:1px dashed rgba(0,255,65,.15); color:#d4ffdf;}
  #dg .brk td:last-child{text-align:right; color:#ffd740;}
  #dg .pb{color:#ffd740; font-size:.85rem; font-weight:700;}
  #dg :focus-visible{outline:2px solid #00ff41; outline-offset:3px;}
  @media (max-width:700px){
    #dg .facts{grid-template-columns:repeat(2,1fr);}
    #dg .vehs{grid-template-columns:repeat(2,1fr);}
    #dg .panel{padding:18px;}
    #dg .bar{left:16px; transform:none; top:64px; width:50vw; text-align:left;}
    #dg .road{white-space:nowrap; overflow:hidden;}
    #dg .road span:last-child{overflow:hidden; text-overflow:ellipsis; min-width:0;}
    #dg .region{display:none;}
    #dg .stats{font-size:.66rem;}
    #dg .touch{padding-left:10px; padding-right:10px;}
    #dg .touch .grp{gap:8px;}
    #dg .touch button{width:62px; height:62px;}
    #dg .touch button.sm{width:48px; height:48px;}
    #dg .nav{top:auto; bottom:110px;}
    #dg .tl{max-width:48%;}
    #dg .tr{right:60px;}
  }`;

  /* ================================================================== DOM */
  let root, cv, ctx, mini, mctx, lightCv, lctx, els = {};
  function buildDOM() {
    if (root) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = document.createElement('div'); root.id = 'dg'; root.hidden = true; root.tabIndex = -1;
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Driving game');
    root.innerHTML = `
      <canvas class="view" aria-hidden="true"></canvas>
      <div class="hud" aria-hidden="true">
        <div class="tl"><div class="route" data-e="route"></div><div class="road" data-e="road"></div><div class="region" data-e="region"></div></div>
        <div class="bar"><div class="lbl"><span data-e="from"></span><span data-e="to"></span></div><div class="trk"><i data-e="prog"></i><b data-e="gmark"></b></div><div class="km" data-e="km"></div><div class="delta" data-e="delta"></div></div>
        <div class="nav" data-e="nav"><b data-e="navarrow">↑</b><span data-e="navtext"></span></div>
        <div class="tr"><div class="spd"><span data-e="spd">0</span><small>km/h</small></div><div class="gear"><span class="rpm"><i data-e="rpm"></i></span><b data-e="gear">1</b></div><div class="score" data-e="score">0</div><div class="stats" data-e="stats"></div></div>
        <div class="pops" data-e="pops"></div>
      </div>
      <canvas class="mini" width="260" height="260" aria-hidden="true"></canvas>
      <div class="btns">
        <button type="button" data-a="close" aria-label="Exit game" title="Exit">✕</button>
        <button type="button" data-a="pause" aria-label="Pause" title="Pause (P)">❚❚</button>
        <button type="button" data-a="view" aria-label="Switch camera" title="Camera (C)">◉</button>
        <button type="button" data-a="mute" aria-label="Toggle sound" title="Sound (M)">♪</button>
        <button type="button" data-a="horn" aria-label="Horn" title="Horn (H)">📯</button>
      </div>
      <div class="touch" aria-hidden="true">
        <div class="grp steer"><button type="button" data-k="left">◀</button><button type="button" data-k="right">▶</button></div>
        <div class="grp"><button type="button" class="sm" data-k="hand">HAND<br>BRAKE</button><button type="button" data-k="down">■</button><button type="button" class="gas" data-k="up">▲</button></div>
      </div>
      <div class="screen" data-e="screen"></div>`;
    document.body.appendChild(root);
    cv = root.querySelector('canvas.view'); ctx = cv.getContext('2d');
    mini = root.querySelector('canvas.mini'); mctx = mini.getContext('2d');
    lightCv = document.createElement('canvas'); lctx = lightCv.getContext('2d');
    root.querySelectorAll('[data-e]').forEach(e => els[e.dataset.e] = e);
    if (matchMedia('(pointer:coarse)').matches) root.classList.add('touchmode');

    root.querySelector('[data-a="close"]').addEventListener('click', exit);
    root.querySelector('[data-a="pause"]').addEventListener('click', () => togglePause());
    root.querySelector('[data-a="view"]').addEventListener('click', toggleView);
    root.querySelector('[data-a="mute"]').addEventListener('click', toggleMute);
    root.querySelector('[data-a="horn"]').addEventListener('click', honk);
    root.querySelectorAll('.touch button').forEach(b => {
      const k = b.dataset.k;
      const on = e => { e.preventDefault(); keys[k] = true; b.classList.add('on'); try { b.setPointerCapture(e.pointerId); } catch (_) {} };
      const off = () => { keys[k] = false; b.classList.remove('on'); };
      b.addEventListener('pointerdown', on); b.addEventListener('pointerup', off); b.addEventListener('pointercancel', off); b.addEventListener('lostpointercapture', off);
      b.addEventListener('contextmenu', e => e.preventDefault());
    });
    addEventListener('resize', resize);
    document.addEventListener('visibilitychange', () => { if (document.hidden && (G.state === 'drive' || G.state === 'countdown')) togglePause(true); });
    addEventListener('deviceorientation', e => {
      const ang = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
      tiltVal = ang === 90 ? e.beta : (ang === -90 || ang === 270) ? -e.beta : e.gamma;
    });
  }

  /* ================================================================ state */
  const keys = { left: false, right: false, up: false, down: false, hand: false };
  let tiltVal = null, W = 960, H = 540, raf = 0, lastT = 0, muted = store.get('dg-muted', false);
  const DEFAULTS = { veh: 'hatch', weather: 'clear', tod: 'auto', view: 'chase', autoAccel: false, laneAssist: false, steerMode: 'buttons' };
  const savedSet = store.get('dg-settings', null);
  const G = {
    state: 'idle', opts: null, set: Object.assign({}, DEFAULTS, savedSet || {}),
    segs: [], N: 0, mPerSeg: 25, totalKm: 0, pts: [], elev: [], hairpins: [], nav: [], elevOk: true, climb: 0, peak: 0,
    cars: [], cows: [], parts: [], drops: [], glass: [],
    pos: 0, x: -0.5, vx: 0, speed: 0, gear: 1, rpm: 800, shiftT: 0, steerIn: 0, thr: 0, slide: 0, yaw: 0, roll: 0, lean: 0,
    airY: 0, airV: 0, camX: -0.5, shake: 0, spin: 0, spinA: 0, bob: 0, lastSeg: 0, braking: false,
    time: 0, countdown: 0, finishedAt: 0, endShown: false, bgX: 0, tod: 'day',
    score: 0, combo: 1, comboT: 0, overtakes: 0, nearMiss: 0, cleanHp: 0, driftPts: 0, driftAcc: 0, driftIdle: 0, crashes: 0, hpPassed: 0, lastIncidentK: -1e9, maxKmh: 0,
    ghost: null, rec: null, recT: 0, navIdx: 0, offT: 0, wiper: 0
  };
  const spec = () => VEH[G.set.veh] || VEH.hatch;
  const saveSettings = () => store.set('dg-settings', G.set);

  function resize() {
    if (!root || root.hidden) return;
    const s = Math.min(devicePixelRatio || 1, 1.5);
    W = Math.min(1600, Math.round(innerWidth * s)); H = Math.round(W * innerHeight / innerWidth);
    cv.width = W; cv.height = H; lightCv.width = W; lightCv.height = H;
    buildBackdrop(); initDrops();
  }

  /* ========================================================= route → track */
  function resample(coords, N) {
    const p = coords.map(c => ({ lat: c[1], lng: c[0] })), cum = [0];
    for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + hav(p[i - 1], p[i]));
    const D = cum[cum.length - 1], out = []; let j = 0;
    for (let k = 0; k <= N; k++) {
      const d = k * D / N;
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const t = clamp((d - cum[j]) / ((cum[j + 1] - cum[j]) || 1), 0, 1);
      out.push({ lat: lerp(p[j].lat, p[j + 1].lat, t), lng: lerp(p[j].lng, p[j + 1].lng, t) });
    }
    return { pts: out, D };
  }
  const routeCache = {}, elevCache = {};
  async function fetchRoute(a, b) {
    const key = a.join() + '|' + b.join(); if (routeCache[key]) return routeCache[key];
    const u = `https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson&steps=true`;
    const d = await fetch(u).then(r => r.json());
    if (d.code !== 'Ok' || !d.routes || !d.routes.length) throw new Error('no route');
    const rt = d.routes[0], steps = []; let acc = 0;
    (rt.legs || []).forEach(l => (l.steps || []).forEach(s => { steps.push({ d: acc, name: s.name || '', ref: s.ref || '', type: s.maneuver && s.maneuver.type, mod: s.maneuver && s.maneuver.modifier }); acc += s.distance; }));
    return (routeCache[key] = { coords: rt.geometry.coordinates, steps });
  }
  async function fetchElevation(pts) {
    const idx = [], n = Math.min(100, pts.length);
    for (let i = 0; i < n; i++) idx.push(Math.round(i * (pts.length - 1) / (n - 1)));
    const lat = idx.map(i => pts[i].lat.toFixed(5)).join(','), lng = idx.map(i => pts[i].lng.toFixed(5)).join(',');
    const d = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });
    if (!d || !Array.isArray(d.elevation) || d.elevation.length !== idx.length) throw new Error('no elevation');
    const ev = d.elevation.map(v => Number.isFinite(v) ? v : null);
    if (ev.every(v => v === null)) throw new Error('no elevation');
    let last = ev.find(v => v !== null); for (let i = 0; i < ev.length; i++) { if (ev[i] === null) ev[i] = last; else last = ev[i]; }
    const e = new Array(pts.length);
    for (let s = 0; s < idx.length - 1; s++) for (let k = idx[s]; k <= idx[s + 1]; k++) e[k] = lerp(ev[s], ev[s + 1], (k - idx[s]) / ((idx[s + 1] - idx[s]) || 1));
    return e;
  }

  function buildTrack(elev, steps) {
    const N = G.N, headings = []; let prevH = 0;
    for (let k = 0; k < N; k++) { const a = G.pts[k], b = G.pts[k + 1]; const h = (a.lat === b.lat && a.lng === b.lng) ? prevH : bearing(a, b); headings.push(h); prevH = h; }
    const delta = [0]; for (let k = 1; k < N; k++) delta.push(((headings[k] - headings[k - 1] + 540) % 360) - 180);
    const sm = smooth(delta, 3);
    let e = elev && elev.length === N + 1 && elev.every(Number.isFinite) ? smooth(elev, 6) : null;
    G.elevOk = !!e;
    if (!e) { const r = mulberry(N); let v = 0, dv = 0; e = []; for (let k = 0; k <= N; k++) { if (k % 60 === 0) dv = (r() - .5) * 2; v += dv; e.push(40 + v); } }
    G.elev = e;
    const win = Math.max(4, Math.round(200 / G.mPerSeg)); G.hairpins = [];
    for (let k = 0; k < N - win; k++) { let s = 0; for (let j = 0; j < win; j++) s += delta[k + j]; const mid = k + (win >> 1); if (Math.abs(s) > 150 && (!G.elevOk || e[mid] > 250)) { G.hairpins.push(mid); k += win * 2; } }
    const upm = SEG / G.mPerSeg * 1.15; G.climb = 0; G.peak = 0;
    for (let k = 1; k <= N; k++) { const d = e[k] - e[k - 1]; if (d > 0) G.climb += d; G.peak = Math.max(G.peak, e[k]); }
    const tail = 280, segs = [], yAt = k => (e[Math.min(k, N)] - e[0]) * upm;
    const townEdge = Math.min(N * .04, 1600 / G.mPerSeg);
    for (let k = 0; k < N + tail; k++) {
      const el = e[Math.min(k, N)], el2 = e[Math.min(k + 1, N)];
      segs.push({ i: k, p1: { world: { y: yAt(k), z: k * SEG }, camera: {}, screen: {} }, p2: { world: { y: yAt(k + 1), z: (k + 1) * SEG }, camera: {}, screen: {} },
        curve: k < N ? clamp(sm[k] * 0.85, -7, 7) : 0, grade: k < N ? clamp((el2 - el) / G.mPerSeg, -.18, .18) : 0,
        band: el < 300 ? 0 : el < 900 ? 1 : 2, town: k < townEdge || (k > N - townEdge && k <= N + 40),
        alt: Math.floor(k / 3) % 2, sprites: [], cars: [], cows: [], clip: 0, fogF: 0 });
    }
    G.segs = segs;
    buildNav(steps);
    placeScenery();
  }

  function buildNav(steps) {
    G.nav = []; G.navIdx = 0;
    if (!steps || !steps.length) return;
    let lastL = null;
    steps.forEach(s => {
      if (s.type === 'arrive') return;
      const ref = s.ref ? s.ref.split(';')[0].trim() : '', l = ref + '|' + (s.name || '');
      if (l === '|' || l === lastL) return; lastL = l;
      G.nav.push({ k: Math.min(G.N, Math.round(s.d / G.mPerSeg)), ref, name: s.name || '', mod: s.mod || 'straight' });
    });
  }

  function placeScenery() {
    const r = mulberry(G.N * 7 + 3), N = G.N, segs = G.segs, add = (k, s) => { if (segs[k]) segs[k].sprites.push(s); };
    let nextHump = 30;
    for (let k = 12; k < N + 220; k += 2) {
      const s = segs[k], band = s.band, side = r() < .5 ? -1 : 1;
      if (k > N + 30) { if (r() < .6) add(k, { kind: 'palm', off: side * (1.6 + r() * 2), s: .9 + r() * .4 }); continue; }
      if (s.town) {
        if (r() < .62) add(k, { kind: r() < .5 ? 'house' : 'shop', off: side * (1.6 + r() * .9), s: .9 + r() * .3, c: (r() * 6) | 0, solid: 1 });
        if (k % 8 === 0) add(k, { kind: 'lamp', off: (k % 16 === 0 ? -1 : 1) * 1.22, s: 1, solid: 1 });
        if (r() < .25) add(k, { kind: 'palm', off: -side * (1.9 + r() * 1.6), s: 1 });
        if (r() < .02) add(k, { kind: 'busstop', off: -1.5, s: 1, solid: 1 });
        if (k >= nextHump && k < N - 20) { s.hump = true; add(Math.max(4, k - 14), { kind: 'humpsign', off: -1.3, s: 1 }); nextHump = k + 40 + ((r() * 50) | 0); }
        else if (r() < .02) s.zebra = true;
        continue;
      }
      if (band === 0) {
        if (r() < .55) add(k, { kind: 'palm', off: side * (1.45 + r() * 2.4), s: .85 + r() * .5, solid: 1 });
        if (r() < .18) add(k, { kind: r() < .5 ? 'banana' : 'tree', off: -side * (1.5 + r() * 2), s: .9 + r() * .4, solid: 1 });
        if (r() < .05) add(k, { kind: 'house', off: side * (1.75 + r()), s: 1, c: (r() * 6) | 0, solid: 1 });
      } else if (band === 1) {
        if (r() < .5) add(k, { kind: r() < .75 ? 'tree' : 'palm', off: side * (1.4 + r() * 2.2), s: .9 + r() * .6, solid: 1 });
        if (r() < .12) add(k, { kind: 'rock', off: -side * (1.3 + r() * .8), s: .7 + r() * .6, solid: 1 });
      } else {
        add(k, { kind: 'tea', off: -(1.45 + r() * .5), s: 1 + r() * .2 });
        add(k, { kind: 'tea', off: (1.45 + r() * .5), s: 1 + r() * .2 });
        if (r() < .35) add(k, { kind: 'tea', off: side * (2.4 + r() * 1.4), s: 1.1 });
        if (r() < .2) add(k, { kind: 'euc', off: side * (2 + r() * 2), s: .9 + r() * .5, solid: 1 });
      }
      if (band < 2 && r() < .045) s.pothole = { off: (r() < .55 ? -.5 : .5) + (r() - .5) * .3, sz: .7 + r() * .5 };
    }
    const segPerKm = 1000 / G.mPerSeg, toName = G.opts.to.name.split(',')[0];
    for (let km = 1; km < G.totalKm; km++) {
      const k = Math.round(km * segPerKm), left = Math.max(0, Math.round(G.totalKm - km));
      if (km % 10 === 0) add(k, { kind: 'board', off: -1.75, s: 1, text: toName, sub: left + ' km' });
      else add(k, { kind: 'stone', off: -1.22, s: 1, text: String(left) });
    }
    G.nav.forEach((n, i) => { if (i > 0 && n.k > 20 && n.k < N - 10) add(n.k - 6, { kind: 'board', off: 1.75, s: 1, text: n.ref || n.name, sub: n.ref && n.name ? n.name : '' }); });
    G.hairpins.forEach(h => { const k = Math.max(5, h - Math.round(260 / G.mPerSeg)); add(k, { kind: 'hairpin', off: -1.3, s: 1 }); add(k, { kind: 'hairpin', off: 1.3, s: 1 }); });
    segs[6].gate = { text: 'START · ' + G.opts.from.name.split(',')[0].toUpperCase() };
    segs[N].gate = { text: 'WELCOME TO ' + toName.toUpperCase(), finish: true };
  }

  /* medal targets from the road itself: the fastest safe speed through every bend */
  function medalTargets(S) {
    const cap = S.grip * 2.0 * (G.set.weather === 'rain' ? .78 : 1);
    let t = 0;
    for (let k = 0; k < G.N; k++) {
      const c = Math.abs(G.segs[k].curve), vSafe = c > .01 ? Math.sqrt(cap / (c * CF)) : 9;
      t += SEG / (Math.max(25, Math.min(S.maxKmh * .97, vSafe * REF_KMH)) * KMH);
    }
    t += 4;
    return { gold: t * 1.2, silver: t * 1.45, bronze: t * 1.8 };
  }

  /* ============================================================ traffic */
  const CAR_COLORS = ['#e8e8e8', '#c62828', '#1565c0', '#9e9e9e', '#2e7d32', '#212121', '#f9a825', '#6d4c41', '#ffffff', '#455a64'];
  function spawnCar(c, ahead) {
    const r = Math.random, pAbs = G.pos + playerZ;
    c.z = pAbs + (ahead ? (30 + r() * (DRAW - 40)) : (DRAW - 10 + r() * 25)) * SEG;
    if (c.z > (G.N - 5) * SEG || c.z < 40 * SEG) { c.z = -1e9; return c; }
    const tr = r(); c.type = tr < .52 ? 'car' : tr < .7 ? 'auto' : tr < .86 ? 'bus' : 'truck';
    c.oncoming = r() < .52;
    c.lane = c.oncoming ? .5 : -.5; c.x = c.lane + (r() - .5) * .1;
    const base = { car: [58, 80], auto: [34, 46], bus: [45, 62], truck: [38, 52] }[c.type];
    c.base = (base[0] + r() * (base[1] - base[0])) * KMH;
    c.speed = c.oncoming ? -c.base : c.base;
    c.color = CAR_COLORS[(r() * CAR_COLORS.length) | 0];
    c.w = c.type === 'bus' || c.type === 'truck' ? 600 : c.type === 'auto' ? 380 : 470;
    c.hit = false; c.passed = false; c.near = false; c.pull = 0; c.flash = 0; c.honked = false; c.braking = false; c.prevRel = c.z - pAbs;
    return c;
  }
  function initTraffic() { G.cars = []; for (let i = 0; i < 24; i++) G.cars.push(spawnCar({}, true)); G.cows = []; }

  /* =========================================================== backdrop */
  let backdrop = null, stars = null;
  function buildBackdrop() {
    const bw = W * 2, bh = Math.round(H * .5);
    backdrop = document.createElement('canvas'); backdrop.width = bw; backdrop.height = bh;
    const b = backdrop.getContext('2d'), r = mulberry(42);
    const layer = (amp, base, col, freq, ph) => { b.fillStyle = col; b.beginPath(); b.moveTo(0, bh); for (let x = 0; x <= bw; x += 4) { const t = x / bw * Math.PI * 2; b.lineTo(x, bh - base - amp * (.55 * Math.sin(t * freq + ph) + .3 * Math.sin(t * freq * 2.3 + ph * 2) + .15 * Math.sin(t * freq * 5.1 + ph))); } b.lineTo(bw, bh); b.closePath(); b.fill(); };
    layer(bh * .32, bh * .38, 'rgba(120,150,160,.55)', 3, r() * 6);
    layer(bh * .26, bh * .18, 'rgba(70,110,90,.85)', 5, r() * 6);
    layer(bh * .16, bh * .02, 'rgba(40,85,50,1)', 8, r() * 6);
    stars = document.createElement('canvas'); stars.width = W; stars.height = Math.round(H * .6);
    const s = stars.getContext('2d');
    for (let i = 0; i < 180; i++) { s.fillStyle = `rgba(255,255,255,${.3 + r() * .7})`; s.fillRect(r() * W, r() * stars.height, r() < .1 ? 2 : 1, r() < .1 ? 2 : 1); }
  }
  function initDrops() { G.drops = []; for (let i = 0; i < 170; i++) G.drops.push({ x: Math.random() * W, y: Math.random() * H, l: .5 + Math.random(), s: .7 + Math.random() * .6 }); G.glass = []; }

  /* ============================================================= drawing */
  const COL = { road: [[92, 92, 96], [84, 84, 88]], wet: [[62, 64, 70], [56, 58, 64]], rumble: [[236, 236, 236], [36, 36, 36]], line: [245, 245, 245],
    grass: [[[64, 140, 48], [56, 128, 42]], [[58, 122, 50], [50, 112, 44]], [[96, 176, 64], [84, 160, 54]]] };
  function project(p, cx, cy, cz, depth) {
    p.camera.x = -cx; p.camera.y = (p.world.y || 0) - cy; p.camera.z = p.world.z - cz;
    p.screen.scale = depth / p.camera.z;
    p.screen.x = Math.round(W / 2 + p.screen.scale * p.camera.x * W / 2);
    p.screen.y = Math.round(H / 2 - p.screen.scale * p.camera.y * H / 2);
    p.screen.w = Math.round(p.screen.scale * ROAD_W * W / 2);
  }
  function quad(x1, y1, x2, y2, x3, y3, x4, y4, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x3, y3); ctx.lineTo(x4, y4); ctx.closePath(); ctx.fill(); }
  function rr(x, y, w, h, r) { r = Math.max(0, Math.min(r, w / 2, h / 2)); ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  function glow(x, y, r, c) { const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, c); g.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2); }

  function drawSeg(s, f, fog) {
    const a = s.p1.screen, b = s.p2.screen, alt = s.alt, wet = G.set.weather === 'rain';
    ctx.fillStyle = rgb(COL.grass[s.band][alt], f, fog); ctx.fillRect(-W * .25, b.y, W * 1.5, a.y - b.y + 1);
    const r1 = a.w / 8, r2 = b.w / 8, rc = rgb(COL.rumble[alt], f, fog);
    quad(a.x - a.w - r1, a.y, a.x - a.w, a.y, b.x - b.w, b.y, b.x - b.w - r2, b.y, rc);
    quad(a.x + a.w + r1, a.y, a.x + a.w, a.y, b.x + b.w, b.y, b.x + b.w + r2, b.y, rc);
    quad(a.x - a.w, a.y, a.x + a.w, a.y, b.x + b.w, b.y, b.x - b.w, b.y, rgb((wet ? COL.wet : COL.road)[alt], f, fog));
    const lc = rgb(COL.line, f, fog), e1 = a.w / 40, e2 = b.w / 40;
    quad(a.x - a.w + e1, a.y, a.x - a.w + e1 * 2.2, a.y, b.x - b.w + e2 * 2.2, b.y, b.x - b.w + e2, b.y, lc);
    quad(a.x + a.w - e1, a.y, a.x + a.w - e1 * 2.2, a.y, b.x + b.w - e2 * 2.2, b.y, b.x + b.w - e2, b.y, lc);
    if (s.hump) {
      for (let i = 0; i < 8; i++) { const t1 = i / 8, t2 = (i + 1) / 8; quad(lerp(a.x - a.w, a.x + a.w, t1), a.y, lerp(a.x - a.w, a.x + a.w, t2), a.y, lerp(b.x - b.w, b.x + b.w, t2), b.y, lerp(b.x - b.w, b.x + b.w, t1), b.y, rgb(i % 2 ? [30, 30, 30] : [250, 200, 0], f, fog)); }
    } else if (s.zebra) {
      for (let i = 0; i < 9; i += 2) { const t1 = .08 + i / 10.5, t2 = t1 + .06; quad(lerp(a.x - a.w, a.x + a.w, t1), a.y, lerp(a.x - a.w, a.x + a.w, t2), a.y, lerp(b.x - b.w, b.x + b.w, t2), b.y, lerp(b.x - b.w, b.x + b.w, t1), b.y, lc); }
    } else if (s.i % 4 < 2) quad(a.x - e1, a.y, a.x + e1, a.y, b.x + e2, b.y, b.x - e2, b.y, lc);
    if (s.pothole && a.y - b.y > 1) {
      const cx = lerp(a.x, b.x, .5) + s.pothole.off * lerp(a.w, b.w, .5), cy = lerp(a.y, b.y, .5);
      ctx.fillStyle = rgb(wet ? [70, 90, 110] : [48, 46, 46], f, fog); ctx.beginPath(); ctx.ellipse(cx, cy, a.w * .09 * s.pothole.sz, Math.max(1, (a.y - b.y) * .45), 0, 0, 7); ctx.fill();
    }
    if (wet && a.y - b.y > 2 && s.i % 7 === 0) { ctx.fillStyle = `rgba(200,215,235,${.08 * (1 - f)})`; ctx.fillRect(a.x - a.w * .9, b.y, a.w * 1.8, a.y - b.y); }
  }

  /* ---- scenery sprites (x = centre, y = ground, w = width px) ---- */
  const lamps = [], glows = [];
  const night = () => G.tod !== 'day';
  const SPR = {
    palm(x, y, w, sp) { const h = w * 2.5, lean = (sp.off > 0 ? 1 : -1) * w * .18, tx = x + lean, ty = y - h; ctx.strokeStyle = '#7a5a3a'; ctx.lineWidth = Math.max(1, w * .07); ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x + lean * .2, y - h * .6, tx, ty); ctx.stroke(); ctx.fillStyle = '#2f7d32'; for (let i = 0; i < 8; i++) { const L = w * .62; ctx.save(); ctx.translate(tx, ty); ctx.rotate((i - 3.5) * .42); ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(L * .5, -L * .25, L, L * .35); ctx.quadraticCurveTo(L * .5, 0, 0, 0); ctx.fill(); ctx.restore(); } ctx.fillStyle = '#5d4026'; ctx.beginPath(); ctx.arc(tx, ty + w * .04, w * .07, 0, 7); ctx.fill(); },
    banana(x, y, w) { ctx.strokeStyle = '#6b8e23'; ctx.lineWidth = Math.max(1, w * .08); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - w * .9); ctx.stroke(); ctx.fillStyle = '#7cb342'; for (let i = 0; i < 5; i++) { ctx.save(); ctx.translate(x, y - w * .9); ctx.rotate(-1.2 + i * .6); ctx.beginPath(); ctx.ellipse(w * .28, 0, w * .32, w * .1, 0, 0, 7); ctx.fill(); ctx.restore(); } },
    tree(x, y, w) { ctx.fillStyle = 'rgba(0,0,0,.18)'; ctx.beginPath(); ctx.ellipse(x, y, w * .45, w * .06, 0, 0, 7); ctx.fill(); ctx.fillStyle = '#5d4037'; ctx.fillRect(x - w * .05, y - w * .6, w * .1, w * .6); ctx.fillStyle = '#2e6b2f'; ctx.beginPath(); ctx.arc(x, y - w * .95, w * .42, 0, 7); ctx.fill(); ctx.fillStyle = '#3a7d3a'; ctx.beginPath(); ctx.arc(x - w * .2, y - w * .75, w * .3, 0, 7); ctx.arc(x + w * .22, y - w * .8, w * .3, 0, 7); ctx.fill(); },
    euc(x, y, w) { ctx.fillStyle = '#d7ccc8'; ctx.fillRect(x - w * .04, y - w * 2.6, w * .08, w * 2.6); ctx.fillStyle = '#4e7d5a'; ctx.beginPath(); ctx.ellipse(x, y - w * 2.4, w * .32, w * .75, 0, 0, 7); ctx.fill(); ctx.fillStyle = '#5f8f69'; ctx.beginPath(); ctx.ellipse(x + w * .08, y - w * 1.8, w * .25, w * .45, 0, 0, 7); ctx.fill(); },
    tea(x, y, w) { const h = w * .34; ctx.fillStyle = '#2f8f3a'; rr(x - w / 2, y - h, w, h, h * .5); ctx.fill(); ctx.fillStyle = '#4fb34a'; rr(x - w / 2 + w * .04, y - h, w * .92, h * .55, h * .4); ctx.fill(); ctx.fillStyle = 'rgba(0,60,10,.35)'; ctx.fillRect(x - w / 2, y - h * .18, w, h * .18); },
    rock(x, y, w) { ctx.fillStyle = '#7d7d7d'; ctx.beginPath(); ctx.moveTo(x - w / 2, y); ctx.lineTo(x - w * .38, y - w * .35); ctx.lineTo(x - w * .05, y - w * .5); ctx.lineTo(x + w * .35, y - w * .3); ctx.lineTo(x + w / 2, y); ctx.closePath(); ctx.fill(); ctx.fillStyle = '#9e9e9e'; ctx.beginPath(); ctx.moveTo(x - w * .38, y - w * .35); ctx.lineTo(x - w * .05, y - w * .5); ctx.lineTo(x, y - w * .25); ctx.closePath(); ctx.fill(); },
    house(x, y, w, sp) { const walls = ['#f5e6c8', '#cfe8f5', '#f7d2d2', '#e3f2c8', '#fff3b0', '#e8d5f5'][sp.c || 0], h = w * .45; ctx.fillStyle = walls; ctx.fillRect(x - w * .42, y - h, w * .84, h); ctx.fillStyle = '#b5532f'; ctx.beginPath(); ctx.moveTo(x - w * .52, y - h); ctx.lineTo(x - w * .3, y - h - w * .3); ctx.lineTo(x + w * .3, y - h - w * .3); ctx.lineTo(x + w * .52, y - h); ctx.closePath(); ctx.fill(); ctx.fillStyle = '#8d3b1e'; ctx.fillRect(x - w * .52, y - h - w * .02, w * 1.04, w * .03); ctx.fillStyle = '#6d4c41'; ctx.fillRect(x - w * .07, y - h * .6, w * .14, h * .6); ctx.fillStyle = night() ? '#ffd77a' : '#4a6572'; ctx.fillRect(x - w * .32, y - h * .7, w * .14, h * .3); ctx.fillRect(x + w * .18, y - h * .7, w * .14, h * .3); if (night()) glows.push({ x: x - w * .25, y: y - h * .55, r: w * .22, c: 'rgba(255,200,110,.35)' }); },
    shop(x, y, w, sp) { const h = w * .42, aw = ['#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#00897b'][sp.c || 0]; ctx.fillStyle = '#eeeeee'; ctx.fillRect(x - w * .45, y - h, w * .9, h); ctx.fillStyle = night() ? '#ffcf70' : '#424242'; ctx.fillRect(x - w * .36, y - h * .62, w * .72, h * .62); for (let i = 0; i < 6; i++) { ctx.fillStyle = i % 2 ? '#fff' : aw; ctx.beginPath(); ctx.moveTo(x - w * .5 + i * w / 6, y - h * .62); ctx.lineTo(x - w * .5 + (i + 1) * w / 6, y - h * .62); ctx.lineTo(x - w * .45 + (i + 1) * w * .9 / 6, y - h * .9); ctx.lineTo(x - w * .45 + i * w * .9 / 6, y - h * .9); ctx.fill(); } ctx.fillStyle = aw; ctx.fillRect(x - w * .45, y - h * 1.12, w * .9, h * .22); if (night()) glows.push({ x, y: y - h * .3, r: w * .45, c: 'rgba(255,190,90,.3)' }); },
    lamp(x, y, w, sp) { const h = w * 3, dir = sp.off > 0 ? -1 : 1; ctx.strokeStyle = '#9ea7ad'; ctx.lineWidth = Math.max(1, w * .08); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - h); ctx.lineTo(x + dir * w * .7, y - h - w * .1); ctx.stroke(); ctx.fillStyle = night() ? '#fff6d5' : '#cfd8dc'; ctx.fillRect(x + dir * w * .5, y - h - w * .1, dir * w * .35, w * .14); if (night()) { lamps.push({ x: x + dir * w * .65, y, top: y - h, r: w * 2.6 }); glows.push({ x: x + dir * w * .65, y: y - h, r: w * .9, c: 'rgba(255,240,190,.7)' }); } },
    busstop(x, y, w) { const h = w * .5; ctx.fillStyle = '#90a4ae'; ctx.fillRect(x - w * .45, y - h, w * .04, h); ctx.fillRect(x + w * .41, y - h, w * .04, h); ctx.fillStyle = '#1565c0'; ctx.fillRect(x - w * .5, y - h - w * .06, w, w * .08); ctx.fillStyle = '#795548'; ctx.fillRect(x - w * .35, y - h * .35, w * .7, w * .04); if (w > 50) { ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(w * .05)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('BUS STOP', x, y - h - w * .02); } },
    stone(x, y, w, sp) { const sw = w * .55, sh = w * .8; ctx.fillStyle = '#f2f2f2'; rr(x - sw / 2, y - sh, sw, sh, sw * .45); ctx.fill(); ctx.save(); rr(x - sw / 2, y - sh, sw, sh, sw * .45); ctx.clip(); ctx.fillStyle = '#f2c400'; ctx.fillRect(x - sw / 2, y - sh, sw, sh * .38); ctx.restore(); if (w > 18) { ctx.fillStyle = '#222'; ctx.font = `700 ${Math.round(sw * .42)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(sp.text, x, y - sh * .38); } },
    board(x, y, w, sp) { const bw = w, bh = w * .42, top = y - w * .95; ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x - bw * .38, top + bh, w * .035, y - top - bh); ctx.fillRect(x + bw * .35, top + bh, w * .035, y - top - bh); ctx.fillStyle = '#0b7a3e'; rr(x - bw / 2, top, bw, bh, bh * .1); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1, w * .012); rr(x - bw / 2 + bw * .03, top + bh * .07, bw * .94, bh * .86, bh * .08); ctx.stroke(); if (w > 40) { ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = `700 ${Math.round(bh * (sp.sub ? .3 : .38))}px system-ui,sans-serif`; ctx.fillText(sp.text, x, top + bh * (sp.sub ? .36 : .5), bw * .88); if (sp.sub) { ctx.font = `600 ${Math.round(bh * .22)}px system-ui,sans-serif`; ctx.fillText(sp.sub, x, top + bh * .7, bw * .88); } } },
    hairpin(x, y, w) { const s = w * .55, cy = y - w * .95; ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x - w * .025, cy, w * .05, y - cy); ctx.fillStyle = '#ffd400'; ctx.beginPath(); ctx.moveTo(x, cy - s * .7); ctx.lineTo(x + s * .7, cy); ctx.lineTo(x, cy + s * .7); ctx.lineTo(x - s * .7, cy); ctx.closePath(); ctx.fill(); ctx.strokeStyle = '#111'; ctx.lineWidth = Math.max(1, w * .045); ctx.beginPath(); ctx.moveTo(x - s * .16, cy + s * .3); ctx.lineTo(x - s * .16, cy - s * .05); ctx.arc(x, cy - s * .05, s * .16, Math.PI, 0); ctx.lineTo(x + s * .16, cy + s * .2); ctx.stroke(); ctx.beginPath(); ctx.moveTo(x + s * .05, cy + s * .12); ctx.lineTo(x + s * .16, cy + s * .26); ctx.lineTo(x + s * .27, cy + s * .12); ctx.stroke(); },
    humpsign(x, y, w) { const s = w * .55, cy = y - w * .95; ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x - w * .025, cy, w * .05, y - cy); ctx.fillStyle = '#fff'; ctx.strokeStyle = '#d50000'; ctx.lineWidth = Math.max(1, w * .07); ctx.beginPath(); ctx.moveTo(x, cy - s * .62); ctx.lineTo(x + s * .62, cy + s * .45); ctx.lineTo(x - s * .62, cy + s * .45); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.fillStyle = '#111'; ctx.beginPath(); ctx.ellipse(x, cy + s * .3, s * .3, s * .14, 0, Math.PI, 0); ctx.fill(); },
    cow(x, y, w, c) { const d = c.dir || 1, h = w * .55; ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.beginPath(); ctx.ellipse(x, y, w * .5, w * .06, 0, 0, 7); ctx.fill(); ctx.fillStyle = c.col; for (const lx of [-.32, -.18, .18, .32]) ctx.fillRect(x + lx * w - w * .03, y - h * .5, w * .06, h * .5); rr(x - w * .4, y - h, w * .8, h * .55, h * .25); ctx.fill(); ctx.fillStyle = 'rgba(80,50,30,.8)'; ctx.beginPath(); ctx.ellipse(x - w * .1, y - h * .78, w * .12, h * .14, 0, 0, 7); ctx.fill(); ctx.fillStyle = c.col; ctx.beginPath(); ctx.ellipse(x + d * w * .46, y - h * .92, w * .13, h * .16, d * .4, 0, 7); ctx.fill(); ctx.strokeStyle = '#e0d6c3'; ctx.lineWidth = Math.max(1, w * .025); ctx.beginPath(); ctx.moveTo(x + d * w * .42, y - h * 1.05); ctx.lineTo(x + d * w * .38, y - h * 1.2); ctx.moveTo(x + d * w * .5, y - h * 1.05); ctx.lineTo(x + d * w * .56, y - h * 1.2); ctx.stroke(); }
  };
  const SPR_W = { palm: 1100, banana: 700, tree: 1300, euc: 900, tea: 1500, rock: 900, house: 2200, shop: 1800, lamp: 260, busstop: 1500, stone: 260, board: 1500, hairpin: 520, humpsign: 520 };

  /* ---- traffic vehicles ---- */
  function drawTraffic(c, x, y, w) {
    const back = !c.oncoming, t = c.type, dark = night();
    ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.beginPath(); ctx.ellipse(x, y, w * .55, w * .08, 0, 0, 7); ctx.fill();
    const tail = c.braking || dark ? '#ff1744' : '#b71c1c', head = '#fffde7';
    let lightY, lx;
    if (t === 'bus' || t === 'truck') {
      const h = w * 1.05, body = t === 'bus' ? (c.color === '#f9a825' ? '#f9a825' : '#c62828') : '#ef6c00';
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .42, y - w * .1, w * .18, w * .1); ctx.fillRect(x + w * .24, y - w * .1, w * .18, w * .1);
      ctx.fillStyle = body; rr(x - w / 2, y - h, w, h - w * .06, w * .06); ctx.fill();
      ctx.fillStyle = t === 'bus' ? '#fff3e0' : '#1565c0'; ctx.fillRect(x - w / 2, y - h * .45, w, h * .1);
      ctx.fillStyle = '#263238'; ctx.fillRect(x - w * .42, y - h * .9, w * .84, h * .34);
      lightY = y - h * .25; lx = w * .41; ctx.fillStyle = back ? tail : head; ctx.fillRect(x - w * .46, lightY - w * .035, w * .1, w * .07); ctx.fillRect(x + w * .36, lightY - w * .035, w * .1, w * .07);
      if (t === 'truck' && back && w > 70) { ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(w * .07)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('HORN OK PLEASE', x, y - h * .16); }
    } else if (t === 'auto') {
      const h = w * .95;
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .44, y - w * .12, w * .14, w * .12); ctx.fillRect(x + w * .3, y - w * .12, w * .14, w * .12);
      ctx.fillStyle = '#212121'; rr(x - w * .46, y - h * .45, w * .92, h * .36, w * .08); ctx.fill();
      ctx.fillStyle = '#fdd835'; rr(x - w * .5, y - h, w, h * .5, w * .25); ctx.fill();
      ctx.fillStyle = '#37474f'; ctx.fillRect(x - w * .34, y - h * .82, w * .68, h * .26);
      lightY = y - h * .3; lx = w * .32; ctx.fillStyle = back ? tail : head; ctx.beginPath(); ctx.arc(x - lx, lightY, w * .06, 0, 7); ctx.arc(x + lx, lightY, w * .06, 0, 7); ctx.fill();
    } else {
      const h = w * .62;
      ctx.fillStyle = '#111'; ctx.fillRect(x - w * .44, y - w * .12, w * .17, w * .12); ctx.fillRect(x + w * .27, y - w * .12, w * .17, w * .12);
      ctx.fillStyle = c.color; rr(x - w / 2, y - h * .62, w, h * .5, w * .1); ctx.fill();
      ctx.fillStyle = shade(c.color, .82); ctx.beginPath(); ctx.moveTo(x - w * .4, y - h * .6); ctx.lineTo(x - w * .3, y - h); ctx.lineTo(x + w * .3, y - h); ctx.lineTo(x + w * .4, y - h * .6); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#263238'; ctx.beginPath(); ctx.moveTo(x - w * .34, y - h * .64); ctx.lineTo(x - w * .27, y - h * .94); ctx.lineTo(x + w * .27, y - h * .94); ctx.lineTo(x + w * .34, y - h * .64); ctx.closePath(); ctx.fill();
      lightY = y - h * .45; lx = w * .4; ctx.fillStyle = back ? tail : head; ctx.fillRect(x - w * .47, lightY - h * .05, w * .15, h * .1); ctx.fillRect(x + w * .32, lightY - h * .05, w * .15, h * .1);
      ctx.fillStyle = '#fafafa'; ctx.fillRect(x - w * .1, y - h * .32, w * .2, h * .08);
    }
    if (back && (c.braking || dark)) { const r = w * (c.braking ? .28 : .16); glows.push({ x: x - lx, y: lightY, r, c: 'rgba(255,30,30,.55)' }, { x: x + lx, y: lightY, r, c: 'rgba(255,30,30,.55)' }); }
    if (!back && (dark || c.flash > 0)) {
      const r = w * (c.flash > 0 ? 1.3 : .7);
      glows.push({ x: x - lx, y: lightY, r, c: 'rgba(255,250,220,.75)' }, { x: x + lx, y: lightY, r, c: 'rgba(255,250,220,.75)' });
      if (dark) lamps.push({ x, y: y + w * .4, top: lightY, r: w * 1.3 });
    }
  }

  /* ---- player vehicles, seen from behind ---- */
  function drawPlayerVeh(kind, x, y, w, o) {
    const S = VEH[kind], col = o.color || S.color, brake = o.brake, lit = night() && !o.ghost;
    ctx.save();
    if (o.ghost) ctx.globalAlpha *= .42;
    ctx.fillStyle = 'rgba(0,0,0,.42)'; ctx.beginPath(); ctx.ellipse(x, y + (o.shadow || 0), w * .58 * (kind === 'bike' ? 1.6 : 1), w * .09, 0, 0, 7); ctx.fill();
    if (kind === 'bike') {
      ctx.translate(x, y); ctx.rotate(o.lean || 0); ctx.translate(-x, -y);
      const b = w;
      ctx.fillStyle = '#111'; rr(x - b * .12, y - b * .7, b * .24, b * .7, b * .1); ctx.fill();
      ctx.fillStyle = '#37474f'; rr(x - b * .2, y - b * 1.05, b * .4, b * .42, b * .08); ctx.fill();
      ctx.fillStyle = brake ? '#ff3d3d' : '#b71c1c'; rr(x - b * .12, y - b * 1.0, b * .24, b * .1, b * .03); ctx.fill();
      ctx.fillStyle = '#fafafa'; ctx.fillRect(x - b * .13, y - b * .86, b * .26, b * .12);
      ctx.fillStyle = '#9e9e9e'; ctx.fillRect(x + b * .2, y - b * .45, b * .26, b * .09);
      ctx.fillStyle = '#1a237e'; ctx.fillRect(x - b * .36, y - b * 1.12, b * .22, b * .34); ctx.fillRect(x + b * .14, y - b * 1.12, b * .22, b * .34);
      ctx.fillStyle = '#1b5e20'; rr(x - b * .42, y - b * 1.85, b * .84, b * .85, b * .25); ctx.fill();
      ctx.fillStyle = '#263238'; ctx.fillRect(x - b * .64, y - b * 1.55, b * .26, b * .12); ctx.fillRect(x + b * .38, y - b * 1.55, b * .26, b * .12);
      ctx.fillStyle = o.ghost ? col : '#e53935'; ctx.beginPath(); ctx.arc(x, y - b * 2.1, b * .3, 0, 7); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.beginPath(); ctx.arc(x - b * .1, y - b * 2.2, b * .1, 0, 7); ctx.fill();
      if (brake || lit) glow(x, y - b * .95, b * (brake ? .8 : .4), 'rgba(255,40,40,.35)');
      ctx.restore(); return;
    }
    ctx.fillStyle = '#111';
    const ww = kind === 'auto' ? w * .14 : w * .2, wx = kind === 'auto' ? w * .42 : w * .47;
    rr(x - wx, y - w * .17, ww, w * .17, w * .04); ctx.fill(); rr(x + wx - ww, y - w * .17, ww, w * .17, w * .04); ctx.fill();
    ctx.translate(x, y); ctx.rotate(o.roll || 0); ctx.translate(-x, -y);
    if (kind === 'auto') {
      const h = w * .95;
      ctx.fillStyle = '#212121'; rr(x - w * .46, y - h * .48, w * .92, h * .38, w * .08); ctx.fill();
      ctx.fillStyle = col; rr(x - w * .5, y - h, w, h * .52, w * .25); ctx.fill();
      ctx.fillStyle = '#263238'; rr(x - w * .3, y - h * .86, w * .6, h * .26, w * .05); ctx.fill();
      ctx.fillStyle = '#fafafa'; ctx.fillRect(x - w * .14, y - h * .3, w * .28, h * .09);
      ctx.fillStyle = '#111'; ctx.font = `700 ${Math.max(6, Math.round(h * .06))}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('KL VBR', x, y - h * .255);
      ctx.fillStyle = brake ? '#ff3d3d' : '#9c1b1b'; ctx.beginPath(); ctx.arc(x - w * .34, y - h * .34, w * .06, 0, 7); ctx.arc(x + w * .34, y - h * .34, w * .06, 0, 7); ctx.fill();
      if (brake || lit) { const r = w * (brake ? .35 : .18); glow(x - w * .34, y - h * .34, r, 'rgba(255,40,40,.45)'); glow(x + w * .34, y - h * .34, r, 'rgba(255,40,40,.45)'); }
      ctx.restore(); return;
    }
    const suv = kind === 'suv', h = w * (suv ? .78 : .62);
    ctx.fillStyle = '#222'; rr(x - w * .5, y - h * .3, w, h * .14, w * .04); ctx.fill();
    ctx.fillStyle = col; rr(x - w / 2, y - h * .68, w, h * .44, w * (suv ? .05 : .1)); ctx.fill();
    ctx.fillStyle = shade(col.length === 7 ? col : '#d32f2f', .82); ctx.beginPath(); ctx.moveTo(x - w * (suv ? .47 : .42), y - h * .66); ctx.lineTo(x - w * (suv ? .43 : .32), y - h); ctx.lineTo(x + w * (suv ? .43 : .32), y - h); ctx.lineTo(x + w * (suv ? .47 : .42), y - h * .66); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#1c2a33'; ctx.beginPath(); ctx.moveTo(x - w * (suv ? .41 : .36), y - h * .69); ctx.lineTo(x - w * (suv ? .39 : .29), y - h * .95); ctx.lineTo(x + w * (suv ? .39 : .29), y - h * .95); ctx.lineTo(x + w * (suv ? .41 : .36), y - h * .69); ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.beginPath(); ctx.moveTo(x - w * .3, y - h * .72); ctx.lineTo(x - w * .25, y - h * .92); ctx.lineTo(x - w * .05, y - h * .92); ctx.lineTo(x - w * .16, y - h * .72); ctx.fill();
    if (suv) { ctx.fillStyle = '#111'; ctx.fillRect(x - w * .4, y - h * 1.03, w * .8, h * .03); ctx.fillStyle = '#263238'; ctx.beginPath(); ctx.arc(x, y - h * .44, w * .14, 0, 7); ctx.fill(); ctx.fillStyle = '#90a4ae'; ctx.beginPath(); ctx.arc(x, y - h * .44, w * .06, 0, 7); ctx.fill(); }
    ctx.fillStyle = brake ? '#ff3d3d' : '#9c1b1b'; rr(x - w * .48, y - h * .6, w * .17, h * .13, w * .02); ctx.fill(); rr(x + w * .31, y - h * .6, w * .17, h * .13, w * .02); ctx.fill();
    if (brake || lit) { const r = w * (brake ? .4 : .2); glow(x - w * .4, y - h * .54, r, 'rgba(255,40,40,.4)'); glow(x + w * .4, y - h * .54, r, 'rgba(255,40,40,.4)'); }
    ctx.fillStyle = '#fafafa'; ctx.fillRect(x - w * .11, y - h * (suv ? .24 : .42), w * .22, h * (suv ? .08 : .1));
    if (!suv && w > 60) { ctx.fillStyle = '#111'; ctx.font = `700 ${Math.round(h * .07)}px system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('KL VBR', x, y - h * .37); }
    ctx.restore();
  }

  function drawGate(s) {
    const a = s.p1.screen, lx = a.x - a.w * 1.25, rx = a.x + a.w * 1.25, top = a.y - a.w * .9, bh = a.w * .22;
    if (a.w < 6) return;
    ctx.fillStyle = '#eeeeee'; ctx.fillRect(lx - a.w * .03, top, a.w * .06, a.y - top); ctx.fillRect(rx - a.w * .03, top, a.w * .06, a.y - top);
    ctx.fillStyle = s.gate.finish ? '#111' : '#0b7a3e'; ctx.fillRect(lx, top, rx - lx, bh);
    if (s.gate.finish) { const sq = bh / 2; for (let i = 0; lx + i * sq < rx; i++) { ctx.fillStyle = i % 2 ? '#fff' : '#111'; ctx.fillRect(lx + i * sq, top + bh, Math.min(sq, rx - lx - i * sq), sq * .6); } }
    if (a.w > 40) { ctx.fillStyle = '#fff'; ctx.font = `700 ${Math.round(bh * .5)}px 'Space Grotesk',system-ui,sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(s.gate.text, a.x, top + bh / 2, (rx - lx) * .92); }
  }

  /* ---- sky ---- */
  function skyColors() {
    const w = G.set.weather;
    if (G.tod === 'night') return ['#02030a', '#0b1a2a'];
    if (G.tod === 'dusk') return w === 'rain' ? ['#3b3a4a', '#a06a5a'] : ['#2b2d5c', '#f39a5b'];
    if (w === 'rain') return ['#59646d', '#a5b0b7'];
    if (w === 'mist') return ['#a9b8bf', '#e3e9ea'];
    return ['#4f9fd8', '#bfe3f2'];
  }
  function fogColor(band) {
    if (G.tod === 'night') return [6, 10, 18];
    if (G.tod === 'dusk') return [196, 138, 112];
    if (G.set.weather === 'rain') return [150, 160, 168];
    if (G.set.weather === 'mist') return [222, 228, 230];
    return band === 2 ? [214, 228, 230] : [196, 222, 226];
  }
  function drawBackground(playerY, band) {
    const [c1, c2] = skyColors(), g = ctx.createLinearGradient(0, 0, 0, H * .6);
    g.addColorStop(0, c1); g.addColorStop(1, c2); ctx.fillStyle = g; ctx.fillRect(-W * .25, -H * .25, W * 1.5, H * 1.5);
    if (G.tod === 'night' && stars && G.set.weather === 'clear') ctx.drawImage(stars, 0, 0);
    if (G.tod === 'dusk' && G.set.weather !== 'rain') glow(W * .72, H * .42, W * .22, 'rgba(255,190,110,.55)');
    if (G.tod === 'day' && G.set.weather === 'clear') { ctx.fillStyle = 'rgba(255,255,255,.85)'; for (let i = 0; i < 5; i++) { const cx = (((i * .23 + G.bgX * .3) % 1.2) + 1.2) % 1.2 * W - .1 * W, cy = H * (.08 + (i % 3) * .06); ctx.beginPath(); ctx.ellipse(cx, cy, W * .07, H * .025, 0, 0, 7); ctx.ellipse(cx + W * .04, cy - H * .015, W * .05, H * .025, 0, 0, 7); ctx.fill(); } }
    if (backdrop) {
      const hScale = band === 2 ? 1.35 : band === 1 ? 1.15 : .85, bh = backdrop.height * hScale;
      const yTop = H / 2 - bh + H * .02 + clamp(playerY / 400, -H * .05, H * .12), ox = -((G.bgX % 1 + 1) % 1) * W * 2;
      ctx.globalAlpha = G.tod === 'night' ? .3 : G.set.weather === 'mist' ? .45 : G.set.weather === 'rain' ? .6 : 1;
      ctx.drawImage(backdrop, ox - W * 2, yTop, W * 2, bh); ctx.drawImage(backdrop, ox, yTop, W * 2, bh); ctx.drawImage(backdrop, ox + W * 2, yTop, W * 2, bh);
      ctx.globalAlpha = 1;
      ctx.fillStyle = G.tod === 'night' ? '#05100a' : '#284f2c'; ctx.fillRect(-W * .25, yTop + bh - 1, W * 1.5, H);
    }
  }

  /* ---- particles (screen space) ---- */
  function addPart(p) { if (G.parts.length < 320) G.parts.push(p); }
  function stepParts(dt) {
    for (let i = G.parts.length - 1; i >= 0; i--) {
      const p = G.parts[i]; p.life -= dt; if (p.life <= 0) { G.parts.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.vy += (p.g || 0) * dt; p.size += (p.grow || 0) * dt;
    }
  }
  function drawParts() {
    for (const p of G.parts) {
      const a = clamp(p.life / p.max, 0, 1);
      if (p.type === 'spark') { ctx.strokeStyle = `rgba(255,${180 + (Math.random() * 60) | 0},80,${a})`; ctx.lineWidth = Math.max(1, W / 700); ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.vx * .03, p.y - p.vy * .03); ctx.stroke(); }
      else { ctx.fillStyle = p.col.replace('A', (a * p.alpha).toFixed(3)); ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 7); ctx.fill(); }
    }
  }

  /* ---- lighting (dusk / night): darkness with headlight + lamp cut-outs ---- */
  function drawLighting(px, py, pw, cockpit) {
    const dark = G.tod === 'night' ? .9 : G.tod === 'dusk' ? .38 : 0; if (!dark) return;
    lctx.globalCompositeOperation = 'source-over'; lctx.clearRect(0, 0, W, H);
    lctx.fillStyle = `rgba(2,4,14,${dark})`; lctx.fillRect(0, 0, W, H);
    lctx.globalCompositeOperation = 'destination-out'; lctx.filter = 'blur(' + Math.round(W / 90) + 'px)';
    const hx = cockpit ? W / 2 : px, hy = cockpit ? H : py - pw * .2, horizon = H * .5, spread = cockpit ? W * .5 : pw * .45;
    const g = lctx.createLinearGradient(0, hy, 0, horizon);
    g.addColorStop(0, 'rgba(0,0,0,.95)'); g.addColorStop(.6, 'rgba(0,0,0,.7)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    lctx.fillStyle = g; lctx.beginPath(); lctx.moveTo(hx - spread, hy); lctx.lineTo(hx + spread, hy); lctx.lineTo(W / 2 + (hx - W / 2) * .3 + W * .3, horizon); lctx.lineTo(W / 2 + (hx - W / 2) * .3 - W * .3, horizon); lctx.closePath(); lctx.fill();
    if (!cockpit) { const rg = lctx.createRadialGradient(hx, hy, 0, hx, hy, pw * 1.4); rg.addColorStop(0, 'rgba(0,0,0,.9)'); rg.addColorStop(1, 'rgba(0,0,0,0)'); lctx.fillStyle = rg; lctx.fillRect(hx - pw * 1.4, hy - pw * 1.4, pw * 2.8, pw * 2.8); }
    for (const l of lamps) { const r = Math.max(4, l.r); const lg = lctx.createRadialGradient(l.x, l.y, 0, l.x, l.y, r); lg.addColorStop(0, 'rgba(0,0,0,.85)'); lg.addColorStop(1, 'rgba(0,0,0,0)'); lctx.fillStyle = lg; lctx.fillRect(l.x - r, l.top - r * .2, r * 2, l.y - l.top + r * 1.2); }
    lctx.filter = 'none';
    ctx.drawImage(lightCv, 0, 0);
  }
  function drawGlows() {
    if (!glows.length) return;
    const saved = ctx.globalCompositeOperation; ctx.globalCompositeOperation = 'lighter';
    for (const gl of glows) if (gl.r > 1) glow(gl.x, gl.y, gl.r, gl.c);
    ctx.globalCompositeOperation = saved;
  }

  /* ---- weather + speed overlays ---- */
  function drawRain(dt, v) {
    if (G.set.weather !== 'rain') return;
    ctx.strokeStyle = 'rgba(200,215,235,.38)'; ctx.lineWidth = Math.max(1, W / 1000); ctx.beginPath();
    const slant = -G.steerIn * .3 - .18;
    for (const d of G.drops) {
      d.y += (H * 1.4 * d.s + v * H * .9) * dt; d.x += slant * H * .5 * dt;
      if (d.y > H) { d.y = -20; d.x = Math.random() * W; } if (d.x < 0) d.x += W; if (d.x > W) d.x -= W;
      const L = H * .035 * d.l * (1 + v); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + slant * L, d.y + L);
    }
    ctx.stroke(); ctx.fillStyle = 'rgba(20,30,45,.12)'; ctx.fillRect(0, 0, W, H);
  }
  function drawSpeedLines(v) {
    if (v < .78 || reduceMotion) return;
    const a = clamp((v - .78) * 1.6, 0, .5); ctx.strokeStyle = `rgba(255,255,255,${a})`; ctx.lineWidth = Math.max(1, W / 800); ctx.beginPath();
    for (let i = 0; i < 26; i++) { const ang = Math.random() * Math.PI * 2, r1 = W * (.42 + Math.random() * .2), r2 = r1 + W * (.08 + Math.random() * .12), cx = W / 2, cy = H * .52; ctx.moveTo(cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1 * .6); ctx.lineTo(cx + Math.cos(ang) * r2, cy + Math.sin(ang) * r2 * .6); }
    ctx.stroke();
  }

  /* ---- cockpit (India is right-hand drive: the wheel sits on the right) ---- */
  function dial(x, y, r, val, label, red) {
    ctx.fillStyle = '#0a0a0a'; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
    ctx.strokeStyle = '#3a3a3a'; ctx.lineWidth = r * .08; ctx.stroke();
    const a0 = Math.PI * .75, a1 = Math.PI * 2.25;
    for (let i = 0; i <= 10; i++) { const a = lerp(a0, a1, i / 10); ctx.strokeStyle = red && i >= 8 ? '#ff1744' : '#cfd8dc'; ctx.lineWidth = r * .05; ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * r * .78, y + Math.sin(a) * r * .78); ctx.lineTo(x + Math.cos(a) * r * .92, y + Math.sin(a) * r * .92); ctx.stroke(); }
    const a = lerp(a0, a1, clamp(val, 0, 1)); ctx.strokeStyle = '#ff5252'; ctx.lineWidth = r * .07; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(a) * r * .8, y + Math.sin(a) * r * .8); ctx.stroke();
    ctx.fillStyle = '#90a4ae'; ctx.font = `${Math.max(7, Math.round(r * .2))}px 'JetBrains Mono',monospace`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(label, x, y + r * .5);
  }
  function drawCockpit(S, dt) {
    const dh = Math.min(H * .3, W * .26), top = H - dh, rain = G.set.weather === 'rain', spdN = (G.speed / KMH) / (S.maxKmh * 1.1);
    if (S.dash === 'car') {
      if (rain) {
        G.wiper += dt * 2.6; const ph = (Math.sin(G.wiper) + 1) / 2, ang = lerp(-.15, 1.45, ph);
        if (Math.random() < .5 && G.glass.length < 90) G.glass.push({ x: Math.random() * W, y: Math.random() * top, r: W * (.002 + Math.random() * .004) });
        if (ph > .97 || ph < .03) G.glass.length = 0;
        ctx.fillStyle = 'rgba(220,235,255,.35)'; for (const d of G.glass) { ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 7); ctx.fill(); }
        ctx.strokeStyle = '#111'; ctx.lineWidth = W * .006; ctx.lineCap = 'round';
        for (const wx of [W * .28, W * .62]) { ctx.beginPath(); ctx.moveTo(wx, top + dh * .05); ctx.lineTo(wx - Math.cos(ang) * H * .55, top + dh * .05 - Math.sin(ang) * H * .55); ctx.stroke(); }
      }
      ctx.fillStyle = '#0c0e10';
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(W * .1, 0); ctx.lineTo(W * .02, top + dh * .25); ctx.lineTo(0, top + dh * .25); ctx.fill();
      ctx.beginPath(); ctx.moveTo(W, 0); ctx.lineTo(W * .9, 0); ctx.lineTo(W * .98, top + dh * .25); ctx.lineTo(W, top + dh * .25); ctx.fill();
      ctx.fillRect(0, 0, W, H * .045);
      const my = H * .13; ctx.fillStyle = '#111'; ctx.fillRect(W * .495, H * .04, W * .01, my - H * .04); rr(W * .4, my, W * .2, H * .06, H * .02); ctx.fill();
      const [c1, c2] = skyColors(), mg = ctx.createLinearGradient(0, my + H * .005, 0, my + H * .055); mg.addColorStop(0, c1); mg.addColorStop(.6, c2); mg.addColorStop(.6, '#5a5a60'); mg.addColorStop(1, '#3a3a40');
      ctx.fillStyle = mg; rr(W * .405, my + H * .005, W * .19, H * .05, H * .015); ctx.fill();
      ctx.fillStyle = shade(S.color, .55); ctx.beginPath(); ctx.moveTo(0, top + dh * .2); ctx.quadraticCurveTo(W / 2, top - dh * .15, W, top + dh * .2); ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.fill();
      ctx.fillStyle = '#16191c'; ctx.beginPath(); ctx.moveTo(0, top + dh * .42); ctx.quadraticCurveTo(W / 2, top + dh * .18, W, top + dh * .42); ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.fill();
      const cx = W * .64, gy = top + dh * .55, gr = dh * .2;
      dial(cx - gr * 1.15, gy, gr, (G.rpm - S.idle) / (S.red - S.idle) * .92 + .04, 'RPM', true);
      dial(cx + gr * 1.15, gy, gr, spdN, 'km/h', false);
      ctx.fillStyle = '#00e676'; ctx.font = `700 ${Math.round(gr * .5)}px 'JetBrains Mono',monospace`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(G.gear), cx, gy);
      const wx = cx, wy = H + dh * .12, wr = dh * .62;
      ctx.save(); ctx.translate(wx, wy); ctx.rotate(G.steerIn * 1.7);
      ctx.strokeStyle = '#0b0b0b'; ctx.lineWidth = dh * .09; ctx.beginPath(); ctx.arc(0, 0, wr, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#111'; ctx.fillRect(-wr, -dh * .035, wr * 2, dh * .07); ctx.fillRect(-dh * .035, 0, dh * .07, wr);
      ctx.fillStyle = '#1d1d1d'; ctx.beginPath(); ctx.arc(0, 0, wr * .28, 0, 7); ctx.fill();
      ctx.fillStyle = '#c62828'; ctx.fillRect(-dh * .02, -wr - dh * .045, dh * .04, dh * .09);
      ctx.restore();
    } else {
      const bike = S.dash === 'bike';
      if (!bike) { ctx.fillStyle = '#1b1b1b'; ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(W, 0); ctx.lineTo(W, H * .1); ctx.quadraticCurveTo(W / 2, H * .17, 0, H * .1); ctx.fill(); ctx.fillStyle = '#fdd835'; ctx.fillRect(0, H * .1, W * .03, H * .75); ctx.fillRect(W * .97, H * .1, W * .03, H * .75); ctx.fillStyle = '#212121'; ctx.beginPath(); ctx.moveTo(0, H * .86); ctx.quadraticCurveTo(W / 2, H * .78, W, H * .86); ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.fill(); }
      else { ctx.fillStyle = '#37474f'; ctx.beginPath(); ctx.ellipse(W / 2, H * 1.02, W * .2, H * .16, 0, Math.PI, 0); ctx.fill(); ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.beginPath(); ctx.ellipse(W / 2 - W * .05, H * .95, W * .05, H * .03, 0, 0, 7); ctx.fill(); }
      ctx.save(); ctx.translate(W / 2, H * .93); ctx.rotate(G.steerIn * .28);
      ctx.strokeStyle = '#111'; ctx.lineWidth = H * .025; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(-W * .32, -H * .02); ctx.quadraticCurveTo(0, -H * .09, W * .32, -H * .02); ctx.stroke();
      ctx.fillStyle = '#3e2723'; rr(-W * .36, -H * .045, W * .08, H * .05, H * .02); ctx.fill(); rr(W * .28, -H * .045, W * .08, H * .05, H * .02); ctx.fill();
      if (bike) { const [c1] = skyColors(); for (const sx of [-1, 1]) { ctx.strokeStyle = '#222'; ctx.lineWidth = H * .008; ctx.beginPath(); ctx.moveTo(sx * W * .27, -H * .05); ctx.lineTo(sx * W * .32, -H * .17); ctx.stroke(); ctx.fillStyle = '#222'; ctx.beginPath(); ctx.ellipse(sx * W * .33, -H * .2, W * .045, H * .035, 0, 0, 7); ctx.fill(); ctx.fillStyle = c1; ctx.beginPath(); ctx.ellipse(sx * W * .33, -H * .2, W * .036, H * .026, 0, 0, 7); ctx.fill(); } }
      dial(0, -H * .1, Math.min(H, W) * .07, spdN, 'km/h', false);
      ctx.restore();
    }
  }

  /* ============================================================= render */
  function camTransform(roll, sx, sy) { ctx.translate(W / 2, H / 2); ctx.rotate(roll); const sc = 1 + Math.abs(roll) * 1.4; ctx.scale(sc, sc); ctx.translate(-W / 2 + sx, -H / 2 + sy); }
  function render(dt) {
    const segs = G.segs, S = spec(), cockpit = G.set.view === 'cockpit';
    const pAbs = G.pos + playerZ, camZ = cockpit ? pAbs - 30 : G.pos;
    const base = Math.floor(camZ / SEG), basePct = (camZ % SEG) / SEG;
    const pi = Math.min(segs.length - 1, Math.floor(pAbs / SEG)), ps = segs[pi], pPct = (pAbs % SEG) / SEG;
    const playerY = lerp(ps.p1.world.y, ps.p2.world.y, pPct), v = G.speed / KMH / REF_KMH;
    const fov = BASE_FOV + (cockpit ? 8 : 14) * Math.min(v, 1.25), depth = 1 / Math.tan(rad(fov / 2));
    const camH = (cockpit ? CAM_COCKPIT : CAM_CHASE) + G.airY * (cockpit ? 1 : .5) + (cockpit ? G.bob : 0);
    const camX = cockpit ? G.x : G.camX;
    const fog = fogColor(ps.band), dens = (ps.band === 2 ? 3.2 : ps.band === 1 ? 2 : 1.4) * (G.set.weather === 'mist' ? 2.4 : G.set.weather === 'rain' ? 1.6 : 1);
    const shk = reduceMotion ? 0 : G.shake, sx = (Math.random() - .5) * shk * W * .03, sy = (Math.random() - .5) * shk * H * .03 + (!reduceMotion && Math.abs(G.x) > 1.08 && G.speed > 300 ? (Math.random() - .5) * H * .006 : 0);
    let roll = cockpit ? (S.kind === 'bike' ? -G.lean * .55 : -G.roll * .8) : clamp(-ps.curve * v * .011, -.07, .07);
    if (reduceMotion) roll = 0;
    lamps.length = 0; glows.length = 0;

    ctx.save(); camTransform(roll, sx, sy);
    drawBackground(playerY, ps.band);

    for (let n = 0; n < DRAW; n++) { const s = segs[base + n]; if (s) { s.cars.length = 0; s.cows.length = 0; } }
    for (const c of G.cars) { const si = Math.floor(c.z / SEG); if (si >= base && si < base + DRAW && segs[si]) segs[si].cars.push(c); }
    for (const c of G.cows) { const si = Math.floor(c.z / SEG); if (si >= base && si < base + DRAW && segs[si]) segs[si].cows.push(c); }
    let ghostSeg = -1, gz = 0, gx = 0;
    if (G.ghost && (G.state === 'drive' || G.state === 'finished')) { const gp = ghostAt(G.time); if (gp) { gz = gp.z + playerZ; gx = gp.x; ghostSeg = Math.floor(gz / SEG); } }

    // the player's vehicle (drawn in depth order inside the sprite pass)
    const sP = BASE_DEPTH / playerZ, portrait = H > W;
    const pw = S.w * sP * W / 2 * (portrait ? Math.min(1.8, H / W * .85) : 1);
    const touch = root.classList.contains('touchmode');
    const py = H - (touch ? Math.max(H * .15, 120 * (W / innerWidth)) : H * .035) - G.airY * sP * H / 2 * .6;
    const px = W / 2 + (G.x - camX) * ROAD_W * sP * W / 2;
    let playerDrawn = cockpit;
    const drawPlayer = () => {
      playerDrawn = true;
      ctx.save(); ctx.translate(px, py); ctx.rotate(G.yaw + G.spinA); ctx.translate(-px, -py);
      drawPlayerVeh(S.kind, px, py, pw, { brake: G.braking, roll: G.roll, lean: G.lean, shadow: G.airY * sP * H / 2 * .6 });
      ctx.restore();
      if (dt > 0) spawnEffects(px, py, pw, S, ps);
    };
    let maxy = H, x = 0, dx = -(segs[base].curve * basePct);
    for (let n = 0; n < DRAW; n++) {
      const s = segs[base + n]; if (!s) break;
      const d = n / DRAW; s.fogF = clamp(1 - Math.exp(-d * d * dens), 0, 1);
      s.clip = maxy;
      project(s.p1, camX * ROAD_W - x, playerY + camH, camZ, depth);
      project(s.p2, camX * ROAD_W - x - dx, playerY + camH, camZ, depth);
      x += dx; dx += s.curve;
      if (s.p1.camera.z <= depth || s.p2.screen.y >= s.p1.screen.y || s.p2.screen.y >= maxy) continue;
      drawSeg(s, s.fogF, fog);
      maxy = s.p1.screen.y;
    }
    for (let n = DRAW - 1; n > 0; n--) {
      const s = segs[base + n]; if (!s || s.p1.camera.z <= depth) continue;
      const scl = s.p1.screen.scale, clipY = s.clip, needClip = clipY < H;
      if (needClip) { ctx.save(); ctx.beginPath(); ctx.rect(-W, -H, W * 3, clipY + H); ctx.clip(); }
      for (const sp of s.sprites) {
        const w = SPR_W[sp.kind] * sp.s * scl * W / 2; if (w < 1.5) continue;
        const spx = s.p1.screen.x + scl * sp.off * ROAD_W * W / 2;
        if (spx + w * 1.5 < -W * .2 || spx - w * 1.5 > W * 1.2) continue;
        ctx.globalAlpha = 1 - s.fogF * .92; SPR[sp.kind](spx, s.p1.screen.y, w, sp); ctx.globalAlpha = 1;
      }
      if (s.gate) drawGate(s);
      const at = (z, off, ww) => { const pct = (z % SEG) / SEG, csc = lerp(s.p1.screen.scale, s.p2.screen.scale, pct); return { x: lerp(s.p1.screen.x, s.p2.screen.x, pct) + csc * off * ROAD_W * W / 2, y: lerp(s.p1.screen.y, s.p2.screen.y, pct), w: ww * csc * W / 2 }; };
      for (const c of s.cows) { const p = at(c.z, c.x, 520); if (p.w > 2) { ctx.globalAlpha = 1 - s.fogF * .9; SPR.cow(p.x, p.y, p.w, c); ctx.globalAlpha = 1; } }
      for (const c of s.cars) { const p = at(c.z, c.x, c.w); if (p.w > 2) { ctx.globalAlpha = 1 - s.fogF * .9; drawTraffic(c, p.x, p.y, p.w); ctx.globalAlpha = 1; } }
      if (s.i === ghostSeg && gz > pAbs + SEG * .5) { const p = at(gz, gx, S.w); if (p.w > 2) drawPlayerVeh(S.kind, p.x, p.y, p.w, { ghost: true, color: '#b388ff' }); }
      if (needClip) ctx.restore();
      if (!playerDrawn && s.i <= pi) drawPlayer();
    }

    if (!playerDrawn) drawPlayer();
    drawParts();
    ctx.restore();

    drawLighting(px, py, pw, cockpit);
    ctx.save(); camTransform(roll, sx, sy); drawGlows(); ctx.restore();
    drawRain(dt, v);
    drawSpeedLines(v);
    if (cockpit) drawCockpit(S, dt);
    if (G.state === 'countdown') {
      const n = Math.ceil(G.countdown);
      ctx.fillStyle = n > 0 ? '#fff' : '#00ff41'; ctx.font = `700 ${Math.round(Math.min(W, H) * .22)}px 'Space Grotesk',system-ui,sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 20;
      ctx.fillText(n > 0 ? String(n) : 'GO', W / 2, H * .38); ctx.shadowBlur = 0;
    }
  }

  function spawnEffects(px, py, pw, S, ps) {
    const off = Math.abs(G.x) > 1.08, wet = G.set.weather === 'rain', wheels = S.kind === 'bike' ? [0] : [-.42, .42];
    if (G.slide > .12 && G.speed > 500 && !off) for (const wx of wheels) addPart({ x: px + wx * pw, y: py - pw * .05, vx: (Math.random() - .5) * pw * .6, vy: -pw * (.2 + Math.random() * .3), life: .9, max: .9, size: pw * .06, grow: pw * .35, col: 'rgba(230,230,230,A)', alpha: clamp(G.slide, .2, .6) });
    if (off && G.speed > 300) for (const wx of wheels) if (Math.random() < .7) addPart({ x: px + wx * pw, y: py - pw * .05, vx: (Math.random() - .5) * pw * .8, vy: -pw * (.3 + Math.random() * .4), life: .7, max: .7, size: pw * .05, grow: pw * .3, col: ps.band === 2 ? 'rgba(120,90,60,A)' : 'rgba(170,140,90,A)', alpha: .5 });
    if (wet && G.speed > 600) for (const wx of wheels) if (Math.random() < .8) addPart({ x: px + wx * pw, y: py - pw * .04, vx: (Math.random() - .5) * pw * .5, vy: -pw * (.15 + Math.random() * .2), life: .45, max: .45, size: pw * .04, grow: pw * .25, col: 'rgba(210,220,235,A)', alpha: .4 });
    if ((S.sound === 'auto' || S.sound === 'diesel') && G.thr > .6 && G.speed < 4000 && Math.random() < .3) addPart({ x: px + pw * .3, y: py - pw * .12, vx: pw * .1, vy: -pw * .2, life: .8, max: .8, size: pw * .03, grow: pw * .12, col: 'rgba(90,90,90,A)', alpha: .45 });
    if (G.sparkReq) { for (let i = 0; i < 26; i++) addPart({ type: 'spark', x: px + (Math.random() - .5) * pw, y: py - pw * .3, vx: (Math.random() - .5) * pw * 6, vy: -Math.random() * pw * 5, g: pw * 9, life: .5 + Math.random() * .4, max: .9, size: 1 }); G.sparkReq = 0; }
  }

  /* ============================================================ minimap */
  let miniBase = null, miniProj = null;
  function buildMini() {
    const pts = G.pts, S = mini.width, pad = 22; let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
    pts.forEach(p => { minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng); });
    const kx = Math.cos(rad((minLat + maxLat) / 2)), spanX = (maxLng - minLng) * kx || 1e-6, spanY = (maxLat - minLat) || 1e-6, sc = (S - pad * 2) / Math.max(spanX, spanY);
    const ox = (S - spanX * sc) / 2, oy = (S - spanY * sc) / 2;
    miniProj = p => [ox + (p.lng - minLng) * kx * sc, S - (oy + (p.lat - minLat) * sc)];
    miniBase = document.createElement('canvas'); miniBase.width = miniBase.height = S;
    const m = miniBase.getContext('2d'); m.strokeStyle = 'rgba(0,255,65,.25)'; m.lineWidth = 7; m.lineJoin = m.lineCap = 'round';
    m.beginPath(); pts.forEach((p, i) => { const [x, y] = miniProj(p); i ? m.lineTo(x, y) : m.moveTo(x, y); }); m.stroke();
    m.strokeStyle = G.opts.color || '#00ff41'; m.lineWidth = 3; m.stroke();
    const [ex, ey] = miniProj(pts[pts.length - 1]); m.fillStyle = '#fff'; m.beginPath(); m.arc(ex, ey, 6, 0, 7); m.fill();
  }
  function drawMini(k) {
    if (!miniBase) return; mctx.clearRect(0, 0, mini.width, mini.height); mctx.drawImage(miniBase, 0, 0);
    if (G.ghost && G.state === 'drive') { const gp = ghostAt(G.time); if (gp) { const gk = clamp(Math.floor((gp.z + playerZ) / SEG), 0, G.pts.length - 1); const [gx, gy] = miniProj(G.pts[gk]); mctx.fillStyle = '#b388ff'; mctx.beginPath(); mctx.arc(gx, gy, 6, 0, 7); mctx.fill(); } }
    const [x, y] = miniProj(G.pts[clamp(k, 0, G.pts.length - 1)]);
    mctx.fillStyle = '#ff3d3d'; mctx.strokeStyle = '#fff'; mctx.lineWidth = 3; mctx.beginPath(); mctx.arc(x, y, 8, 0, 7); mctx.fill(); mctx.stroke();
  }

  /* ============================================================== audio */
  const AU = {};
  function audioInit() {
    if (AU.ac) { AU.ac.resume && AU.ac.resume(); return; }
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)(); AU.ac = ac;
      AU.master = ac.createGain(); AU.master.gain.value = muted ? 0 : .9; AU.master.connect(ac.destination);
      AU.o1 = ac.createOscillator(); AU.o1.type = 'sawtooth'; AU.o2 = ac.createOscillator(); AU.o2.type = 'square';
      const g1 = ac.createGain(); g1.gain.value = .6; const g2 = ac.createGain(); g2.gain.value = .35;
      AU.lp = ac.createBiquadFilter(); AU.lp.type = 'lowpass'; AU.lp.Q.value = 3;
      AU.trem = ac.createGain(); AU.trem.gain.value = 1;
      AU.lfo = ac.createOscillator(); AU.lfo.type = 'square'; AU.lfoG = ac.createGain(); AU.lfoG.gain.value = 0; AU.lfo.connect(AU.lfoG); AU.lfoG.connect(AU.trem.gain);
      AU.eng = ac.createGain(); AU.eng.gain.value = 0;
      AU.o1.connect(g1); g1.connect(AU.lp); AU.o2.connect(g2); g2.connect(AU.lp); AU.lp.connect(AU.trem); AU.trem.connect(AU.eng); AU.eng.connect(AU.master);
      const buf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate), d = buf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; AU.noise = buf;
      const mk = (type, f, q) => { const s = ac.createBufferSource(); s.buffer = buf; s.loop = true; const fl = ac.createBiquadFilter(); fl.type = type; fl.frequency.value = f; if (q) fl.Q.value = q; const g = ac.createGain(); g.gain.value = 0; s.connect(fl); fl.connect(g); g.connect(AU.master); s.start(); return g; };
      AU.squeal = mk('bandpass', 1900, 9); AU.wind = mk('lowpass', 700); AU.rumble = mk('lowpass', 160); AU.rain = mk('highpass', 2600);
      [AU.o1, AU.o2, AU.lfo].forEach(o => o.start());
    } catch (e) { AU.ac = null; }
  }
  function audioUpdate(S, active, off) {
    if (!AU.ac) return; const t = AU.ac.currentTime;
    const rpmN = clamp((G.rpm - S.idle) / (S.red - S.idle), 0, 1.1), kmh = G.speed / KMH;
    const P = { car: [34, 190], diesel: [26, 115], auto: [22, 90], bike: [18, 100] }[S.sound];
    const f = P[0] + rpmN * P[1], trem = S.sound === 'auto' || S.sound === 'bike';
    AU.o1.frequency.setTargetAtTime(f, t, .03); AU.o2.frequency.setTargetAtTime(f * .5, t, .03);
    AU.lp.frequency.setTargetAtTime(280 + rpmN * 1300 + G.thr * 500, t, .05);
    AU.lfo.frequency.setTargetAtTime(Math.max(4, f / (S.sound === 'auto' ? 1.5 : 3)), t, .05);
    AU.lfoG.gain.setTargetAtTime(trem ? .45 : 0, t, .1); AU.trem.gain.setTargetAtTime(trem ? .55 : 1, t, .1);
    AU.eng.gain.setTargetAtTime(active ? (.045 + G.thr * .045 + rpmN * .03) * (G.shiftT > 0 ? .45 : 1) : 0, t, .05);
    AU.squeal.gain.setTargetAtTime(active && !off ? clamp((G.slide - .08) * .3, 0, .12) : 0, t, .05);
    AU.wind.gain.setTargetAtTime(active ? clamp((kmh / 150) ** 2 * .12, 0, .14) : 0, t, .2);
    AU.rumble.gain.setTargetAtTime(active && off && kmh > 5 ? .28 : 0, t, .05);
    AU.rain.gain.setTargetAtTime(active && G.set.weather === 'rain' ? .05 : 0, t, .3);
  }
  function tone(freqs, type, dur, vol, glide) {
    if (!AU.ac || muted) return; const ac = AU.ac, t = ac.currentTime, g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.setTargetAtTime(0, t + dur * .7, dur * .15); g.connect(AU.master);
    freqs.forEach(f => { const o = ac.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, t); if (glide) o.frequency.exponentialRampToValueAtTime(f * glide, t + dur); o.connect(g); o.start(t); o.stop(t + dur + .2); });
  }
  function noiseHit(vol, dur, freq) { if (!AU.ac || muted) return; const ac = AU.ac, t = ac.currentTime, s = ac.createBufferSource(); s.buffer = AU.noise; const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = freq || 900; const g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + dur); s.connect(f); f.connect(g); g.connect(AU.master); s.start(t); s.stop(t + dur + .05); }
  const sfx = {
    horn() { const k = spec().kind; if (k === 'auto') { tone([880], 'square', .12, .05); setTimeout(() => tone([880], 'square', .12, .05), 160); } else if (k === 'bike') tone([520, 620], 'square', .3, .05); else tone([415, 523], 'square', .42, .06); },
    crash(big) { noiseHit(big ? .6 : .35, big ? .7 : .35, big ? 1400 : 700); tone([70], 'sine', .3, big ? .3 : .15, .5); },
    bump() { noiseHit(.25, .18, 250); tone([55], 'sine', .15, .2, .6); },
    moo() { tone([170], 'sawtooth', .7, .05, .7); },
    whoosh() { noiseHit(.18, .35, 2200); },
    shift() { noiseHit(.04, .06, 400); },
    good() { tone([660, 990], 'triangle', .18, .04); },
    finish() { [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => tone([f], 'triangle', .25, .06), i * 120)); },
    honkFrom(vol) { tone([392, 466], 'square', .35, .03 * clamp(vol, .2, 1)); }
  };
  function toggleMute() { muted = !muted; store.set('dg-muted', muted); if (AU.master) AU.master.gain.value = muted ? 0 : .9; root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪'; pop(muted ? 'Sound off' : 'Sound on', 'info'); }

  /* ============================================================== input */
  let gpPrev = [];
  function readInput(dt) {
    let steerT = (keys.right ? 1 : 0) - (keys.left ? 1 : 0), thr = keys.up ? 1 : 0, brk = keys.down ? 1 : 0, hb = keys.hand, analog = false;
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let gp = null; for (const p of pads) if (p && p.connected) { gp = p; break; }
    if (gp) {
      const ax = gp.axes[0] || 0; if (Math.abs(ax) > .12) { steerT = ax; analog = true; }
      const bv = i => gp.buttons[i] ? (gp.buttons[i].value || (gp.buttons[i].pressed ? 1 : 0)) : 0;
      thr = Math.max(thr, bv(7), bv(0)); brk = Math.max(brk, bv(6)); hb = hb || bv(1) > .5;
      const press = i => bv(i) > .5 && !gpPrev[i];
      if (press(2)) honk(); if (press(3)) toggleView(); if (press(9)) togglePause();
      gpPrev = gp.buttons.map(b => b.pressed);
    }
    if (G.set.steerMode === 'tilt' && tiltVal != null && root.classList.contains('touchmode')) { steerT = clamp(tiltVal / 24, -1, 1); analog = true; }
    if (G.set.autoAccel && brk < .1 && !hb) thr = Math.max(thr, 1);
    if (analog) G.steerIn += (steerT - G.steerIn) * Math.min(1, dt * 14);
    else { const rate = steerT === 0 ? 6.5 : (Math.sign(steerT) !== Math.sign(G.steerIn) ? 7 : 3.6); G.steerIn += clamp(steerT - G.steerIn, -rate * dt, rate * dt); }
    G.thr += clamp(thr - G.thr, -6 * dt, 4 * dt);
    return { steer: G.steerIn, throttle: G.thr, brake: brk, handbrake: hb };
  }
  const KEYMAP = { ArrowLeft: 'left', a: 'left', ArrowRight: 'right', d: 'right', ArrowUp: 'up', w: 'up', ArrowDown: 'down', s: 'down', ' ': 'hand' };
  function onKey(e) {
    if (!root || root.hidden) return;
    const down = e.type === 'keydown', key = e.key.length === 1 ? e.key.toLowerCase() : e.key, k = KEYMAP[key], inScreen = !els.screen.hidden;
    if (k && !inScreen) { keys[k] = down; e.preventDefault(); }
    if (down) {
      if (key === 'Escape') { e.preventDefault(); if (G.state === 'drive' || G.state === 'countdown' || G.state === 'paused') togglePause(); else exit(); }
      else if (key === 'p') { if (!inScreen || G.state === 'paused') togglePause(); }
      else if (key === 'm') toggleMute();
      else if (key === 'h' && !e.repeat) honk();
      else if (key === 'c' && !e.repeat) toggleView();
      else if (key === 'r' && !inScreen && G.state === 'drive') recover();
      else if (key === 'Tab' && inScreen) { const f = Array.from(root.querySelectorAll('.screen button, .btns button')); const i = f.indexOf(document.activeElement); e.preventDefault(); (f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length] || f[0]).focus(); }
    }
    e.stopPropagation();
  }
  addEventListener('keydown', onKey, true); addEventListener('keyup', onKey, true);

  function honk() {
    if (!root || root.hidden) return; audioInit(); sfx.horn();
    if (G.state !== 'drive') return;
    const pAbs = G.pos + playerZ;
    G.cows.forEach(c => { if (c.z > pAbs && c.z - pAbs < SEG * 70) { c.scared = 1; c.dir = c.x > G.x ? 1 : -1; } });
    G.cars.forEach(c => { if (!c.oncoming && c.z > pAbs && c.z - pAbs < SEG * 32 && Math.abs(c.x - G.x) < .6) c.pull = 4; });
  }
  function toggleView() { G.set.view = G.set.view === 'cockpit' ? 'chase' : 'cockpit'; saveSettings(); if (G.state === 'drive' || G.state === 'countdown') pop(G.set.view === 'cockpit' ? 'Cockpit view' : 'Chase view', 'info'); }
  function recover() { G.x = -0.5; G.vx = 0; G.camX = -0.5; G.speed = Math.min(G.speed, 20 * KMH); G.spin = 0; G.spinA = 0; G.yaw = 0; G.offHint = 0; pop('Back on the road', 'info'); }

  /* ============================================================ scoring */
  function pop(text, cls) {
    if (!els.pops) return;
    const p = document.createElement('div'); p.className = 'pop ' + (cls || ''); p.textContent = text;
    els.pops.appendChild(p); while (els.pops.children.length > 4) els.pops.firstChild.remove();
    setTimeout(() => p.remove(), 1450);
  }
  function addScore(pts, label) {
    G.combo = G.comboT > 0 ? Math.min(5, G.combo + 1) : 1; G.comboT = 4;
    const v = Math.round(pts * G.combo); G.score += v; pop(`${label} +${v}${G.combo > 1 ? '  ×' + G.combo : ''}`, 'good'); sfx.good();
  }
  function incident(big, msg) {
    G.crashes++; G.combo = 1; G.comboT = 0; G.lastIncidentK = Math.floor((G.pos + playerZ) / SEG);
    G.score = Math.max(0, G.score - (big ? 200 : 60)); G.shake = big ? 1 : .45; G.sparkReq = 1; sfx.crash(big);
    if (msg) pop(msg, 'bad');
    if (navigator.vibrate && big && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) try { navigator.vibrate(120); } catch (_) {}
  }

  /* ============================================================ ghost */
  function ghostKey() { return 'dg-ghost-' + G.opts.label + '-' + G.set.veh; }
  function ghostAt(t) {
    const g = G.ghost; if (!g || !g.t || !g.t.length) return null;
    if (t >= g.t[g.t.length - 1]) return { z: g.z[g.z.length - 1], x: g.x[g.x.length - 1] };
    let lo = 0, hi = g.t.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (g.t[m] <= t) lo = m; else hi = m; }
    const f = clamp((t - g.t[lo]) / ((g.t[hi] - g.t[lo]) || 1), 0, 1); return { z: lerp(g.z[lo], g.z[hi], f), x: lerp(g.x[lo], g.x[hi], f) };
  }
  function ghostTimeAt(z) {
    const g = G.ghost; if (!g || !g.z || !g.z.length || z > g.z[g.z.length - 1] || z < g.z[0]) return null;
    let lo = 0, hi = g.z.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (g.z[m] <= z) lo = m; else hi = m; }
    const f = clamp((z - g.z[lo]) / ((g.z[hi] - g.z[lo]) || 1), 0, 1); return lerp(g.t[lo], g.t[hi], f);
  }

  /* ============================================================ physics */
  function update(dt) {
    const S = spec(), segs = G.segs;
    const pAbs = G.pos + playerZ, pi = Math.min(segs.length - 1, Math.floor(pAbs / SEG)), ps = segs[pi];
    if (G.state === 'countdown') { G.countdown -= dt; if (G.countdown <= -0.6) G.state = 'drive'; }
    const canDrive = G.state === 'drive', finished = G.state === 'finished';
    const raw = readInput(dt);
    const inp = canDrive ? raw : { steer: 0, throttle: G.state === 'countdown' ? raw.throttle : 0, brake: finished ? 1 : 0, handbrake: false };
    if (!canDrive) G.steerIn = lerp(G.steerIn, 0, Math.min(1, dt * 6));
    if (G.spin > 0) { G.spin -= dt; inp.throttle = 0; inp.brake = 1; inp.steer = 0; G.spinA += dt * 11 * clamp(G.spin, 0, 1); if (G.spin <= 0) G.spinA = 0; }
    const kmh = G.speed / KMH, v = kmh / REF_KMH, wet = G.set.weather === 'rain', off = Math.abs(G.x) > 1.08;

    // ---- gearbox ----
    const gears = S.gears, n = gears.length - 1;
    if (G.shiftT > 0) G.shiftT -= dt;
    else if (G.gear < n && kmh > gears[G.gear] * .95 && inp.throttle > .1) { G.gear++; G.shiftT = .2; sfx.shift(); }
    else if (G.gear > 1 && kmh < gears[G.gear - 1] * .62) { G.gear--; G.shiftT = .1; }
    let rpm = S.idle + clamp(kmh / gears[G.gear], 0, 1.04) * (S.red - S.idle);
    if (G.gear === 1 && kmh < gears[1] * .45) rpm = Math.max(rpm, S.idle + inp.throttle * .5 * (S.red - S.idle));
    if (G.state === 'countdown') rpm = S.idle + inp.throttle * .7 * (S.red - S.idle);
    G.rpm = lerp(G.rpm, rpm, Math.min(1, dt * 12));

    // ---- longitudinal ----
    const A = 2600 * S.accel, gf = Math.pow(gears[1] / gears[G.gear], .55);
    const tq = .72 + .38 * Math.sin(Math.PI * clamp((G.rpm - S.idle) / (S.red - S.idle), 0, 1));
    let a = 0;
    if (G.shiftT <= 0 && canDrive) a += inp.throttle * A * gf * tq * Math.max(0, 1 - Math.pow(kmh / S.maxKmh, 3));
    if (G.speed > 0) a -= inp.brake * 9000 * S.brake * (wet ? .75 : 1) * (off ? .7 : 1);
    if (inp.throttle < .05) a -= 280 + kmh * 5;
    a -= .012 * kmh * kmh;
    if (G.airY <= 0 && (canDrive || finished)) a -= ps.grade * 4200;
    if (off) a -= kmh > 42 ? 3600 : 500;
    if (inp.handbrake && G.speed > 0) a -= 2300;
    G.braking = inp.brake > .1 || finished || inp.handbrake;

    // ---- lateral: steering vs centrifugal force, limited by grip ----
    const grip = S.grip * (off ? .55 : 1) * (wet ? (S.kind === 'bike' ? .7 : .78) : 1) * (inp.handbrake ? .55 : 1) * (G.airY > 0 ? .1 : 1);
    const cap = grip * 2.0;
    const auth = S.steer * clamp(v * 3, 0, 1) * (1 - .35 * Math.min(v, 1.4) / 1.4);
    const want = inp.steer * auth;
    const target = Math.abs(want) > cap ? Math.sign(want) * cap : want;
    const centrif = ps.curve * v * v * CF;
    const slide = Math.max(0, Math.abs(centrif) - cap) + (inp.handbrake ? v * .8 : 0) + Math.max(0, Math.abs(want) - cap) * .4;
    let net = target - centrif;
    if (G.set.laneAssist && Math.abs(inp.steer) < .05 && !off && canDrive) { const lane = G.x < 0 ? -.5 : .5; net += (lane - G.x) * 1.5 * clamp(v * 2, 0, 1); }
    G.vx += (net - G.vx) * Math.min(1, dt * 6 * Math.max(.2, grip));
    G.x += G.vx * dt;
    a -= slide * 2200;
    G.slide = lerp(G.slide, slide, Math.min(1, dt * 10));

    // auto-rickshaws tip if you push them too hard through a bend
    if (S.kind === 'auto' && canDrive && G.spin <= 0 && Math.abs(centrif) > cap * 1.35 && v > .3) { G.spin = 1.4; incident(true, 'The auto tipped! Slow down in bends'); }

    G.speed = clamp(G.speed + a * dt, 0, S.maxKmh * KMH * 1.03);
    G.pos += G.speed * dt;

    // humps send you airborne; potholes hurt
    if (G.airY > 0 || G.airV > 0) { G.airV -= 4200 * dt; G.airY += G.airV * dt; if (G.airY <= 0) { if (G.airV < -500) { sfx.bump(); G.shake = Math.max(G.shake, .35); } G.airY = 0; G.airV = 0; } }
    const nk = Math.floor((G.pos + playerZ) / SEG);
    for (let k = G.lastSeg + 1; k <= nk && k < segs.length; k++) {
      const s = segs[k];
      if (s.hump && G.airY <= 0 && kmh > 28) { G.airV = (kmh - 28) * 15; G.speed *= .93; sfx.bump(); if (kmh > 60) { pop('Easy on the humps!', 'bad'); G.shake = .5; } }
      if (s.pothole && G.airY <= 0 && Math.abs(G.x - s.pothole.off) < .2 * s.pothole.sz + .05 && kmh > 15) { G.speed *= .88; G.shake = Math.max(G.shake, .45); sfx.bump(); pop('Pothole!', 'bad'); G.vx += (Math.random() - .5) * 1.2; }
    }
    G.lastSeg = nk;

    // scenery collisions off the road
    if (Math.abs(G.x) > 1.2 && G.speed > 4 * KMH) {
      let hit = false;
      for (const s2 of [ps, segs[pi + 1]]) { if (!s2 || hit) continue; for (const sp of s2.sprites) { if (!sp.solid) continue; const hw = SPR_W[sp.kind] * sp.s / ROAD_W * (sp.kind === 'lamp' ? .3 : .28); if (Math.abs(G.x - sp.off) < hw + .1) { const big = G.speed > 30 * KMH; G.speed *= .2; G.vx = -Math.sign(G.x) * 1.8; incident(big, 'Ouch!'); hit = true; break; } } }
    }
    G.x = clamp(G.x, -2.6, 2.6);
    if (off) { G.offT += dt; G.lastIncidentK = nk; } else G.offT = 0;
    if (G.offT > 2.5 && G.speed < 8 * KMH && canDrive && !G.offHint) { G.offHint = 1; pop('Press R to get back on the road', 'info'); }

    // visuals: yaw, body roll, bike lean, camera follow, bob
    G.yaw = lerp(G.yaw, clamp(-Math.sign(ps.curve) * G.slide * .22 + G.vx * .035, -.4, .4), Math.min(1, dt * 6));
    G.roll = lerp(G.roll, clamp(-centrif * .045 * (S.kind === 'auto' ? 1.8 : S.kind === 'suv' ? 1.3 : 1) + inp.steer * .015, -.16, .16), Math.min(1, dt * 5));
    G.lean = lerp(G.lean, clamp(ps.curve * v * v * .09 + inp.steer * .22 * v, -.65, .65), Math.min(1, dt * 5));
    G.camX += (G.x - G.camX) * Math.min(1, dt * 4.5);
    G.bob = Math.sin(G.pos / 140) * Math.min(1, v) * 6 + (off ? (Math.random() - .5) * 20 : 0);
    if (G.shake > 0) G.shake = Math.max(0, G.shake - dt * 1.8);
    G.bgX += ps.curve * v * dt * .045;

    trafficUpdate(dt, G.pos + playerZ, canDrive);
    cowsUpdate(dt, G.pos + playerZ, canDrive, ps);
    stepParts(dt);

    // scoring + progress
    if (G.comboT > 0) { G.comboT -= dt; if (G.comboT <= 0) G.combo = 1; }
    if (canDrive) {
      G.time += dt; G.maxKmh = Math.max(G.maxKmh, kmh);
      if (G.slide > .15 && !off && v > .3 && G.spin <= 0) { G.driftAcc += G.slide * dt * 320; G.driftIdle = 0; }
      else if (G.driftAcc > 0) { G.driftIdle += dt; if (G.driftIdle > .35) { if (G.driftAcc > 40) { const p = Math.round(G.driftAcc); G.driftPts += p; addScore(p, 'Drift'); } G.driftAcc = 0; } }
      const k = Math.min(G.N, nk);
      while (G.hpPassed < G.hairpins.length && k >= G.hairpins[G.hpPassed]) {
        const h = G.hairpins[G.hpPassed]; G.hpPassed++;
        if (G.lastIncidentK < h - Math.round(200 / G.mPerSeg)) { G.cleanHp++; addScore(150, `Clean hairpin ${G.hpPassed}/${G.hairpins.length}`); }
        else pop(`Hairpin ${G.hpPassed}/${G.hairpins.length}`, 'info');
      }
      const ahead = G.hairpins[G.hpPassed]; if (ahead && ahead - k === Math.round(320 / G.mPerSeg) && G.warnedHp !== ahead) { G.warnedHp = ahead; pop('⚠ Hairpin ahead — brake!', 'bad'); }
      G.recT += dt; if (G.recT >= .1) { G.recT = 0; const r = G.rec; const z = Math.max(G.pos, r.z.length ? r.z[r.z.length - 1] : 0); r.t.push(+G.time.toFixed(2)); r.z.push(Math.round(z)); r.x.push(+G.x.toFixed(2)); }
      if (G.pos + playerZ >= G.N * SEG) { G.state = 'finished'; G.finishedAt = performance.now(); pop('You made it to ' + G.opts.to.name.split(',')[0] + '!', 'good'); sfx.finish(); }
    }
    if (finished && G.speed <= 0 && performance.now() - G.finishedAt > 900 && !G.endShown) { G.endShown = true; showEnd(); }
    audioUpdate(S, G.state !== 'paused', off);
  }

  function trafficUpdate(dt, pAbs, canDrive) {
    const S = spec(), pw = S.w / ROAD_W;
    for (const c of G.cars) {
      if (c.z < -1e8) { if (Math.random() < .03) spawnCar(c, false); continue; }
      const si = Math.floor(c.z / SEG), cs = G.segs[Math.max(0, Math.min(G.segs.length - 1, si))];
      if (!c.oncoming) {
        // same-direction traffic slows for bends; a honk makes it pull over
        const tgt = c.base * clamp(1.5 / (1 + Math.abs(cs.curve) * .55), .35, 1) * (c.pull > 0 ? .65 : 1);
        c.braking = c.speed > tgt + 120; c.speed += clamp(tgt - c.speed, -2200 * dt, 900 * dt);
        if (c.pull > 0) c.pull -= dt;
        const lx = c.pull > 0 ? -.86 : c.lane; c.x += clamp(lx - c.x, -.7 * dt, .7 * dt);
      } else {
        const tgt = -c.base * clamp(1.5 / (1 + Math.abs(cs.curve) * .55), .4, 1); c.speed += clamp(tgt - c.speed, -1500 * dt, 1500 * dt);
        const rel0 = c.z - pAbs;
        // oncoming drivers flash and honk if you're in their lane
        if (canDrive && G.x > .05 && rel0 > 0 && rel0 < SEG * 45 && Math.abs(G.x - c.x) < .7) { c.flash = (c.flash || 0) > 0 ? c.flash - dt : .3; if (!c.honked) { c.honked = true; sfx.honkFrom(1 - rel0 / (SEG * 45)); } }
        else c.flash = 0;
      }
      c.z += c.speed * dt;
      const rel = c.z - pAbs;
      if (rel < -SEG * 8 || rel > SEG * (DRAW + 40) || c.z > G.N * SEG) { spawnCar(c, false); continue; }
      if (canDrive && G.spin <= 0) {
        if (!c.oncoming && !c.passed && c.prevRel > 0 && rel < -SEG * .6 && !c.hit) { c.passed = true; G.overtakes++; addScore(100, 'Overtake'); }
        if (c.oncoming && !c.near && !c.hit && c.prevRel > 0 && rel <= 0) { c.near = true; const gap = Math.abs(G.x - c.x) - (pw + c.w / ROAD_W) / 2; if (gap < .22 && G.speed > 30 * KMH) { G.nearMiss++; addScore(50, 'Close call'); sfx.whoosh(); } }
        if (!c.hit && Math.abs(rel) < SEG * .7 && G.airY < 300) {
          const lim = (pw + c.w / ROAD_W) / 2 * .9, d = G.x - c.x;
          if (Math.abs(d) < lim) {
            c.hit = true;
            if (c.oncoming) { G.spin = 1.3; G.speed *= .1; incident(true, 'Head-on! Keep LEFT'); c.speed = -200; }
            else if (Math.abs(d) > lim * .65) { G.vx = Math.sign(d || 1) * 2; G.speed *= .85; incident(false, 'Scraped!'); setTimeout(() => { c.hit = false; }, 600); }
            else { G.speed = Math.max(0, c.speed * .8 - 400); G.pos = Math.max(0, c.z - playerZ - SEG * .8); G.vx = Math.sign(d || 1) * .8; c.speed += 500; incident(false, 'Rear-ended!'); setTimeout(() => { c.hit = false; }, 1200); }
          }
        }
      }
      c.prevRel = c.z - pAbs;
    }
  }

  function cowsUpdate(dt, pAbs, canDrive, ps) {
    if (canDrive && G.cows.length < 2 && ps.band < 2 && Math.random() < dt * .1) {
      const z = pAbs + SEG * (70 + Math.random() * 90);
      if (z < (G.N - 10) * SEG) { const dir = Math.random() < .5 ? 1 : -1; G.cows.push({ z, x: -dir * (1.3 + Math.random() * .4), dir, sp: .12 + Math.random() * .12, wait: Math.random() < .4 ? 1.5 + Math.random() * 2 : 0, col: Math.random() < .5 ? '#f3ede1' : '#8d6e63', hit: false, scared: 0 }); }
    }
    for (let i = G.cows.length - 1; i >= 0; i--) {
      const c = G.cows[i], rel = c.z - pAbs;
      if (c.scared) c.x += c.dir * .9 * dt;
      else if (c.wait > 0 && Math.abs(c.x) < .6) c.wait -= dt;
      else c.x += c.dir * c.sp * dt;
      if (rel < -SEG * 6 || Math.abs(c.x) > 1.9) { G.cows.splice(i, 1); continue; }
      if (canDrive && !c.hit && Math.abs(rel) < SEG * .7 && Math.abs(G.x - c.x) < .32) { c.hit = true; c.scared = 1; G.speed = Math.min(G.speed, 12 * KMH); sfx.moo(); incident(false, 'Moo! Watch out for cows'); }
    }
  }

  /* ============================================================= HUD */
  let hudT = 0;
  const ARROWS = { left: '↰', 'slight left': '↖', 'sharp left': '↰', right: '↱', 'slight right': '↗', 'sharp right': '↱', straight: '↑', uturn: '↶' };
  function hud(force) {
    const now = performance.now(); if (!force && now - hudT < 90) return; hudT = now;
    const S = spec(), pAbs = G.pos + playerZ, k = Math.min(G.N, Math.floor(pAbs / SEG)), frac = k / G.N;
    const ps = G.segs[Math.min(k, G.segs.length - 1)], el = G.elev[Math.min(k, G.N)];
    els.spd.textContent = Math.round(G.speed / KMH);
    els.gear.textContent = G.speed < 30 && G.thr < .05 ? 'N' : G.gear;
    els.rpm.style.width = (clamp((G.rpm - S.idle) / (S.red - S.idle), 0, 1) * 100).toFixed(0) + '%';
    els.prog.style.width = (frac * 100).toFixed(1) + '%';
    els.km.textContent = `${(frac * G.totalKm).toFixed(1)} / ${G.totalKm.toFixed(0)} km · ⏱ ${fmtTime(G.time)}`;
    els.region.textContent = (ps.town ? 'Town' : ps.band === 0 ? 'Lowlands · coconut country' : ps.band === 1 ? 'Ghat road' : 'High range · tea estates') + ` · ${Math.round(el)} m · ${ps.grade > .035 ? '▲ climbing' : ps.grade < -.035 ? '▼ descending' : 'level'}`;
    els.score.textContent = G.score.toLocaleString() + ' pts' + (G.combo > 1 ? ` ×${G.combo}` : '');
    els.stats.innerHTML = `↩ ${G.hpPassed}/${G.hairpins.length} hairpins${G.crashes ? `<br>✖ ${G.crashes} incident${G.crashes > 1 ? 's' : ''}` : ''}`;
    while (G.navIdx < G.nav.length - 1 && k >= G.nav[G.navIdx + 1].k) G.navIdx++;
    const cur = G.nav[G.navIdx], nxt = G.nav[G.navIdx + 1];
    els.road.innerHTML = cur ? `${cur.ref ? `<span class="ref">${escH(cur.ref)}</span>` : ''}<span>${escH(cur.name || (cur.ref ? '' : 'Unnamed road'))}</span>` : '';
    if (nxt && G.state === 'drive') { const dist = (nxt.k - k) * G.mPerSeg; if (dist < 700 && dist > 0) { els.nav.classList.add('on'); els.navarrow.textContent = ARROWS[nxt.mod] || '↑'; els.navtext.textContent = `${dist < 100 ? 'Now' : 'In ' + Math.round(dist / 50) * 50 + ' m'} · onto ${nxt.ref ? nxt.ref + ' ' : ''}${nxt.name}`.trim(); } else els.nav.classList.remove('on'); }
    else els.nav.classList.remove('on');
    if (G.ghost && G.state === 'drive') {
      const gt = ghostTimeAt(G.pos), gp = ghostAt(G.time);
      if (gp) { els.gmark.style.display = 'block'; els.gmark.style.left = (clamp((gp.z + playerZ) / SEG / G.N, 0, 1) * 100).toFixed(1) + '%'; }
      if (gt != null && G.time > 1) { const d = G.time - gt; els.delta.textContent = `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}s vs best`; els.delta.className = 'delta ' + (d > 0 ? 'behind' : 'ahead'); }
    } else { els.delta.textContent = ''; els.gmark.style.display = 'none'; }
    drawMini(k);
  }

  /* ============================================================ loop */
  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(.05, (t - lastT) / 1000 || 0); lastT = t;
    if (G.state === 'loading' || G.state === 'idle') return;
    if (G.state === 'paused' || G.state === 'intro' || G.state === 'end') { if (G.segs.length) render(0); audioUpdate(spec(), false, false); return; }
    update(dt); render(dt); hud();
  }

  /* ========================================================== screens */
  function screen(html) { els.screen.innerHTML = html; els.screen.hidden = !html; const f = els.screen.querySelector('[data-focus]') || els.screen.querySelector('button'); f && f.focus({ preventScroll: true }); }
  function bestKey() { return 'dg-best-' + G.opts.label + '-' + G.set.veh; }
  function bestTime() { const v = store.get(bestKey(), null); return typeof v === 'number' ? v : NaN; }
  function resolveTod() { if (G.set.tod !== 'auto') return G.set.tod; const h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date()); return h >= 6 && h < 17 ? 'day' : h >= 17 && h < 19 ? 'dusk' : 'night'; }

  function previewVeh(cvs, kind) {
    const c = cvs.getContext('2d'), saved = ctx, sW = W, sH = H, tod = G.tod; ctx = c; W = cvs.width; H = cvs.height; G.tod = 'day';
    c.clearRect(0, 0, W, H); c.fillStyle = '#5d5d62'; c.fillRect(0, H * .6, W, H); c.fillStyle = '#fff'; c.fillRect(W * .48, H * .72, W * .04, H * .28);
    const S = VEH[kind]; drawPlayerVeh(kind, W / 2, H * .93, W * .5 * (S.w / 460) * (kind === 'bike' ? 1.1 : 1), { brake: false });
    ctx = saved; W = sW; H = sH; G.tod = tod;
  }

  function showIntro() {
    G.state = 'intro'; G.tod = resolveTod();
    const set = G.set, touch = root.classList.contains('touchmode');
    const segBtn = (key, val, label) => `<button type="button" data-set="${key}" data-val="${val}" aria-pressed="${String(set[key]) === String(val)}">${label}</button>`;
    const togBtn = (key, label) => `<button type="button" data-set="${key}" data-val="${!set[key]}" aria-pressed="${!!set[key]}">${set[key] ? '✓ ' : ''}${label}</button>`;
    const stat = (v, max) => `<i style="--v:${Math.round(clamp(v / max, 0, 1) * 100)}%"></i>`;
    screen(`<div class="panel">
      <div class="eb">Drive it yourself · route replica</div>
      <h2>${escH(G.opts.label)}</h2>
      <div class="facts">
        <div><b>${G.totalKm.toFixed(0)} km</b><span>real distance</span></div>
        <div><b>${Math.round(G.climb).toLocaleString()} m</b><span>total climb${G.elevOk ? '' : ' (est.)'}</span></div>
        <div><b>${Math.round(G.peak).toLocaleString()} m</b><span>highest point</span></div>
        <div><b>${G.hairpins.length}</b><span>hairpin bends</span></div>
      </div>
      <h3>Pick your ride</h3>
      <div class="vehs">${Object.values(VEH).map(V => `<button type="button" class="veh" data-veh="${V.kind}" aria-pressed="${set.veh === V.kind}"><canvas width="200" height="150" aria-hidden="true"></canvas><b>${V.name}</b><span class="st"><span>speed</span>${stat(V.maxKmh, 160)}<span>accel</span>${stat(V.accel, 1.16)}<span>grip</span>${stat(V.grip, 1.14)}</span></button>`).join('')}</div>
      <div class="vdesc" data-e2="vdesc"></div>
      <h3>Conditions &amp; options</h3>
      <div class="opts">
        <span>Weather</span><span class="seg">${segBtn('weather', 'clear', '☀ Clear')}${segBtn('weather', 'rain', '🌧 Monsoon')}${segBtn('weather', 'mist', '🌫 Mist')}</span>
        <span>Time</span><span class="seg">${segBtn('tod', 'auto', 'Now in Kerala')}${segBtn('tod', 'day', 'Day')}${segBtn('tod', 'dusk', 'Dusk')}${segBtn('tod', 'night', 'Night')}</span>
        <span>Camera</span><span class="seg">${segBtn('view', 'chase', 'Chase')}${segBtn('view', 'cockpit', 'Cockpit')}</span>
        <span>Assists</span><span class="seg">${togBtn('autoAccel', 'Auto-throttle')}${togBtn('laneAssist', 'Lane assist')}</span>
        ${touch ? `<span>Steering</span><span class="seg">${segBtn('steerMode', 'buttons', 'Buttons')}${segBtn('steerMode', 'tilt', 'Tilt phone')}</span>` : ''}
      </div>
      <h3>Targets</h3>
      <div class="medals" data-e2="medals"></div>
      <p><b style="color:#ffd400">India drives on the left.</b> Oncoming traffic uses the right lane: overtake carefully. Honk to make slow vehicles (and cows) move aside.</p>
      <div class="keys"><span><kbd>↑</kbd> gas</span><span><kbd>↓</kbd> brake</span><span><kbd>←</kbd><kbd>→</kbd> steer</span><span><kbd>Space</kbd> handbrake</span><span><kbd>H</kbd> horn</span><span><kbd>C</kbd> camera</span><span><kbd>R</kbd> recover</span><span><kbd>P</kbd> pause</span><span>🎮 gamepad works too</span></div>
      <div class="row"><button class="go" type="button" data-act="start" data-focus>Start driving ▶</button><button class="ghost" type="button" data-act="exit">Back to map</button></div>
      <p class="small">Road shape and names: OpenStreetMap via OSRM · Elevation: ${G.elevOk ? 'Open-Meteo' : 'approximated (elevation service unavailable)'} · Distance is compressed so a drive takes a few minutes.</p>
    </div>`);
    const sc = els.screen;
    sc.querySelectorAll('.veh').forEach(b => previewVeh(b.querySelector('canvas'), b.dataset.veh));
    const refresh = () => {
      const S = spec(), m = medalTargets(S), best = bestTime(), gh = store.get(ghostKey(), null);
      sc.querySelector('[data-e2="vdesc"]').textContent = S.name + ': ' + S.desc;
      sc.querySelector('[data-e2="medals"]').innerHTML = `<span>🥇 ${fmtTime(m.gold)}</span><span>🥈 ${fmtTime(m.silver)}</span><span>🥉 ${fmtTime(m.bronze)}</span><span>Your best: <b style="color:#ffd740">${fmtTime(best)}</b></span>${gh ? '<span style="color:#b388ff">👻 your best run will race you as a ghost</span>' : ''}`;
    };
    refresh();
    sc.querySelectorAll('.veh').forEach(b => b.onclick = () => { G.set.veh = b.dataset.veh; saveSettings(); sc.querySelectorAll('.veh').forEach(x => x.setAttribute('aria-pressed', String(x === b))); refresh(); });
    sc.querySelectorAll('[data-set]').forEach(b => b.onclick = async () => {
      const key = b.dataset.set; let val = b.dataset.val; if (val === 'true' || val === 'false') val = val === 'true';
      if (key === 'steerMode' && val === 'tilt' && window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') { try { const r = await DeviceOrientationEvent.requestPermission(); if (r !== 'granted') return; } catch (_) { return; } }
      G.set[key] = val; saveSettings(); root.classList.toggle('tilt', G.set.steerMode === 'tilt');
      const y = els.screen.scrollTop; showIntro(); els.screen.scrollTop = y;
      const again = els.screen.querySelector(`[data-set="${key}"][aria-pressed="true"]`); again && again.focus({ preventScroll: true });
    });
    sc.querySelector('[data-act="start"]').onclick = begin;
    sc.querySelector('[data-act="exit"]').onclick = exit;
  }
  function reset() {
    Object.assign(G, { pos: 0, x: -0.5, vx: 0, speed: 0, gear: 1, rpm: spec().idle, shiftT: 0, steerIn: 0, thr: 0, slide: 0, yaw: 0, roll: 0, lean: 0, airY: 0, airV: 0, camX: -0.5, shake: 0, spin: 0, spinA: 0, lastSeg: 0, braking: false,
      time: 0, endShown: false, score: 0, combo: 1, comboT: 0, overtakes: 0, nearMiss: 0, cleanHp: 0, driftPts: 0, driftAcc: 0, driftIdle: 0, crashes: 0, hpPassed: 0, lastIncidentK: -1e9, maxKmh: 0, warnedHp: -1,
      rec: { t: [], z: [], x: [] }, recT: 0, navIdx: 0, offT: 0, offHint: 0, parts: [] });
    G.ghost = store.get(ghostKey(), null);
    initTraffic(); if (els.pops) els.pops.innerHTML = '';
  }
  function begin() { audioInit(); G.tod = resolveTod(); root.classList.toggle('tilt', G.set.steerMode === 'tilt'); reset(); screen(''); G.state = 'countdown'; G.countdown = 3; hud(true); root.focus({ preventScroll: true }); if (H > W && !G.rotTip) { G.rotTip = 1; pop('Tip: landscape is best', 'info'); } }

  function showEnd() {
    G.state = 'end';
    const S = spec(), m = medalTargets(S), t = G.time, prev = bestTime(), pb = !isFinite(prev) || t < prev;
    const medal = t <= m.gold ? ['🥇', 'Gold medal'] : t <= m.silver ? ['🥈', 'Silver medal'] : t <= m.bronze ? ['🥉', 'Bronze medal'] : ['🏁', 'Finished'];
    if (pb) { store.set(bestKey(), t); store.set(ghostKey(), G.rec); }
    const clean = G.crashes === 0, finalScore = G.score + (clean ? 500 : 0);
    screen(`<div class="panel sm">
      <span class="medal">${medal[0]}</span>
      <div class="eb">Arrived · ${escH(G.opts.to.name)} · ${S.name}</div>
      <h2>${medal[1]}</h2>
      <div class="res"><div><b>${fmtTime(t)}</b><span>your time</span></div><div><b>${finalScore.toLocaleString()}</b><span>points</span></div><div><b>${Math.round(G.maxKmh)}</b><span>top km/h</span></div></div>
      ${pb ? '<p class="pb">★ New personal best! Your ghost is saved for next time.</p>' : `<p>Your best with the ${S.name.toLowerCase()}: ${fmtTime(prev)} (${(t - prev > 0 ? '+' : '−') + Math.abs(t - prev).toFixed(1)}s)</p>`}
      <table class="brk">
        <tr><td>Overtakes</td><td>${G.overtakes}</td></tr>
        <tr><td>Close calls</td><td>${G.nearMiss}</td></tr>
        <tr><td>Clean hairpins</td><td>${G.cleanHp} / ${G.hairpins.length}</td></tr>
        <tr><td>Drift points</td><td>${G.driftPts}</td></tr>
        <tr><td>Incidents</td><td>${G.crashes}${clean ? ' · clean run +500' : ''}</td></tr>
      </table>
      <p>Medal times: 🥇 ${fmtTime(m.gold)} · 🥈 ${fmtTime(m.silver)} · 🥉 ${fmtTime(m.bronze)}</p>
      <p>${G.totalKm.toFixed(0)} km of real road${G.hairpins.length ? ` and ${G.hairpins.length} hairpins` : ''}. I've driven this one for real.</p>
      <div class="row"><button class="go" type="button" data-act="again" data-focus>Drive again ↻</button><button class="ghost" type="button" data-act="garage">Change car</button><button class="ghost" type="button" data-act="exit">Back to map</button></div>
    </div>`);
    els.screen.querySelector('[data-act="again"]').onclick = begin;
    els.screen.querySelector('[data-act="garage"]').onclick = showIntro;
    els.screen.querySelector('[data-act="exit"]').onclick = exit;
  }
  function togglePause(force) {
    if (G.state === 'paused' && force !== true) { G.state = G._prev || 'drive'; screen(''); root.focus({ preventScroll: true }); return; }
    if (G.state !== 'drive' && G.state !== 'countdown') return;
    G._prev = G.state; G.state = 'paused'; Object.keys(keys).forEach(k => keys[k] = false);
    screen(`<div class="panel sm" style="text-align:center"><div class="eb">Paused · ${fmtTime(G.time)}</div><h2>Chai break ☕</h2>
      <div class="row" style="justify-content:center"><button class="go" type="button" data-act="resume" data-focus>Resume</button><button class="ghost" type="button" data-act="restart">Restart</button><button class="ghost" type="button" data-act="garage">Change car</button><button class="ghost" type="button" data-act="exit">Exit</button></div>
      <div class="keys" style="justify-content:center; margin-top:14px"><span><kbd>Space</kbd> handbrake</span><span><kbd>H</kbd> horn</span><span><kbd>C</kbd> camera</span><span><kbd>R</kbd> recover</span></div></div>`);
    els.screen.querySelector('[data-act="resume"]').onclick = () => togglePause();
    els.screen.querySelector('[data-act="restart"]').onclick = begin;
    els.screen.querySelector('[data-act="garage"]').onclick = showIntro;
    els.screen.querySelector('[data-act="exit"]').onclick = exit;
  }

  /* ========================================================= lifecycle */
  async function start(opts) {
    buildDOM();
    if (!savedSet && root.classList.contains('touchmode')) G.set.autoAccel = true;   // phones: start with auto-throttle on
    G.opts = opts; G.tod = resolveTod();
    root.hidden = false; document.documentElement.style.overflow = 'hidden';
    resize();
    els.route.textContent = opts.label; els.from.textContent = opts.from.name; els.to.textContent = opts.to.name; els.road.textContent = ''; els.region.textContent = '';
    root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪';
    G.state = 'loading'; G.segs = [];
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    screen(`<div class="loading" role="status"><i></i>Surveying the road from ${escH(opts.from.name)}…</div>`);
    cancelAnimationFrame(raf); lastT = performance.now(); raf = requestAnimationFrame(frame);
    try {
      let coords = null, steps = null;
      try { const r = await fetchRoute(opts.from.ll, opts.to.ll); coords = r.coords; steps = r.steps; }
      catch (e) { if (opts.coords && opts.coords.length > 1) coords = opts.coords; else throw e; }
      if (root.hidden) return;
      const probe = resample(coords, 10); G.totalKm = probe.D / 1000;
      G.N = clamp(Math.round(G.totalKm * 40), 800, 6000);
      const r = resample(coords, G.N); G.pts = r.pts; G.mPerSeg = r.D / G.N;
      const ck = opts.label + '|' + G.N; let elev = elevCache[ck] || null;
      for (let attempt = 0; !elev && attempt < 3; attempt++) { try { elev = await fetchElevation(G.pts); elevCache[ck] = elev; } catch (_) { await new Promise(res => setTimeout(res, 700 * (attempt + 1))); } }
      if (root.hidden) return;
      buildTrack(elev, steps); buildMini(); reset(); hud(true);
      showIntro();
    } catch (e) {
      screen(`<div class="panel sm"><div class="eb">Road closed</div><h2>Couldn't load this route</h2><p>The routing service didn't answer. Check your connection and try again.</p>
        <div class="row"><button class="go" type="button" data-act="retry" data-focus>Try again</button><button class="ghost" type="button" data-act="exit">Back to map</button></div></div>`);
      els.screen.querySelector('[data-act="retry"]').onclick = () => start(opts);
      els.screen.querySelector('[data-act="exit"]').onclick = exit;
    }
  }
  function exit() {
    if (!root || root.hidden) return;
    root.hidden = true; G.state = 'idle'; cancelAnimationFrame(raf);
    Object.keys(keys).forEach(k => keys[k] = false);
    if (AU.ac) { audioUpdate(spec(), false, false); setTimeout(() => AU.ac && AU.ac.suspend && AU.ac.suspend(), 250); }
    document.documentElement.style.overflow = G.opts && G.opts.keepScrollLock ? 'hidden' : '';
    const cb = G.opts && G.opts.onExit; cb && cb();
  }

  window.DriveGame = { start, exit, get active() { return !!root && !root.hidden; } };
  if (/[?&]dgdebug\b/.test(location.search)) window.__dg = G;   // test hook, only with ?dgdebug
})();
