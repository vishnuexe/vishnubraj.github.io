/* =====================================================================
   Ghat Drift — a 3D drift game on the real roads I've driven.
   · Each route is cut into rally stages (~4 km) at true scale, plus a
     ~1.2 km sprint through its twistiest stretch (the default run).
   · Road shape: OSRM geometry. Hills: elevation data (road profile + a
     terrain grid), so climbs, drops and hairpins are the real ones.
     Both ship with the site in data/routes; OSRM/Open-Meteo are fallbacks.
   · Car: 120 Hz bicycle model with load transfer, Pacejka-style tyres,
     friction circle, RWD power oversteer, handbrake, nitro, auto box.
   · Models, textures and skies: assets/drift (credits there), three.js: assets/vendor
   · Drift scoring: angle ≥ 9° above 6 m/s scores each new metre of road;
     switching sides within 2 s after 8 m adds +0.5× up to 3×.
     Tarmac only; hitting things, leaving the road or R loses the combo.
   · Keyboard, gamepad, touch (steering pad + pedals) or tilt.
   API: window.Drift3D.start({ label, from, to, coords?, color?, keepScrollLock?, onExit? })
   ===================================================================== */
(function () {
  'use strict';
  if (window.Drift3D) return;

  const HERE = new URL('.', document.currentScript ? document.currentScript.src : location.href).href;
  const THREE_URL = HERE + 'vendor/three-drift.min.js', ASSETS = HERE + 'drift/', VER = '?v=5', GRASS_TOP = 8;   // three.js r170 + glTF loader, bundled by scripts/build_three.sh
  let THREE = null;
  const loadThree = () => THREE ? Promise.resolve(THREE) : import(THREE_URL).then(m => (THREE = m));

  /* ------------------------------------------------------------ helpers */
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const lerp = (a, b, t) => a + (b - a) * t;
  const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const rad = d => d * Math.PI / 180;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const touchDevice = matchMedia('(pointer:coarse)').matches;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} } };
  const fmt = s => { if (!isFinite(s)) return '–'; s = Math.max(0, s); const m = Math.floor(s / 60), r = s - m * 60; return m + ':' + (r < 10 ? '0' : '') + r.toFixed(2); };
  const escH = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function hav(a, b) { const R = 6371000, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng); const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); }
  function bearing(a, b) { const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat)); const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng)); return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; }
  function mulberry(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function hash2(x, z) { let h = Math.imul(x | 0, 374761393) ^ Math.imul(z | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
  function vnoise(x, z) { const xi = Math.floor(x), zi = Math.floor(z), xf = x - xi, zf = z - zi, u = xf * xf * (3 - 2 * xf), v = zf * zf * (3 - 2 * zf); return lerp(lerp(hash2(xi, zi), hash2(xi + 1, zi), u), lerp(hash2(xi, zi + 1), hash2(xi + 1, zi + 1), u), v) * 2 - 1; }
  const fbm = (x, z) => vnoise(x, z) * .55 + vnoise(x * 2.1 + 5.3, z * 2.1 - 1.7) * .28 + vnoise(x * 4.3 - 3.1, z * 4.3 + 7.7) * .17;
  function smooth1(a, r) { const n = a.length, o = new Array(n); for (let i = 0; i < n; i++) { let s = 0, c = 0; for (let k = -r; k <= r; k++) { const j = i + k; if (j >= 0 && j < n) { s += a[j]; c++; } } o[i] = s / c; } return o; }

  /* ------------------------------------------------------------ network */
  const jcache = {};
  async function getJSON(url, tries = 2, ms = 7000) {
    if (jcache[url]) return jcache[url];
    let err;
    for (let i = 0; i < tries; i++) {
      const ac = new AbortController(), to = setTimeout(() => ac.abort(), ms);
      try { const r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); const j = await r.json(); jcache[url] = j; return j; }
      catch (e) { err = e.name === 'AbortError' ? new Error('The map service took too long') : e; if (i < tries - 1) await sleep(700); }
      finally { clearTimeout(to); }
    }
    throw err;
  }
  async function fetchRoute(a, b) {
    const d = await getJSON(`https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson&steps=true`);
    if (d.code !== 'Ok' || !d.routes || !d.routes.length) throw new Error('no route');
    const rt = d.routes[0], steps = []; let acc = 0;
    (rt.legs || []).forEach(l => (l.steps || []).forEach(s => { steps.push({ d: acc, name: s.name || '', ref: (s.ref || '').split(';')[0].trim() }); acc += s.distance; }));
    return { coords: rt.geometry.coordinates, steps };
  }
  let elevDown = 0;   // after a failure, skip elevation calls for 20 s instead of retrying one by one
  let saved = null;   // the route file shipped with the site (scripts/build_routes.py), if there is one
  function savedElev(p) {
    const at = (y, x) => { const row = saved.rows[y], v = row && row[1][x - row[0]]; return v === undefined ? null : v; };
    const gy = p.lat / saved.cell, gx = p.lng / saved.cell, y = Math.floor(gy), x = Math.floor(gx), c = [at(y, x), at(y, x + 1), at(y + 1, x), at(y + 1, x + 1)];
    if (c.includes(null)) return null;
    return lerp(lerp(c[0], c[1], gx - x), lerp(c[2], c[3], gx - x), gy - y);
  }
  async function fetchElev(pts) {
    if (saved) { const v = pts.map(savedElev); if (!v.includes(null)) return v; }
    if (performance.now() < elevDown) throw new Error('elevation');
    try { return await fetchElevRaw(pts); } catch (e) { elevDown = performance.now() + 20000; throw e; }
  }
  async function fetchElevRaw(pts) {
    const lat = pts.map(p => p.lat.toFixed(5)).join(','), lng = pts.map(p => p.lng.toFixed(5)).join(',');
    const d = await getJSON(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`);
    if (!d || !Array.isArray(d.elevation) || d.elevation.length !== pts.length) throw new Error('elevation');
    const ev = d.elevation.map(v => Number.isFinite(v) ? v : null);
    if (ev.every(v => v === null)) throw new Error('elevation');
    let last = ev.find(v => v !== null); for (let i = 0; i < ev.length; i++) { if (ev[i] === null) ev[i] = last; else last = ev[i]; }
    return ev;
  }

  /* ------------------------------------------------- route → stages */
  function cumDist(ll) { const c = [0]; for (let i = 1; i < ll.length; i++) c.push(c[i - 1] + hav(ll[i - 1], ll[i])); return c; }
  function resampleLL(ll, cum, d0, d1, step) {
    const out = [], n = Math.max(1, Math.round((d1 - d0) / step)); let j = 0;
    for (let k = 0; k <= n; k++) {
      const d = d0 + (d1 - d0) * k / n;
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const t = clamp((d - cum[j]) / ((cum[j + 1] - cum[j]) || 1), 0, 1);
      out.push({ lat: lerp(ll[j].lat, ll[j + 1].lat, t), lng: lerp(ll[j].lng, ll[j + 1].lng, t) });
    }
    return out;
  }
  async function analyseRoute(opts, say) {
    say('Fetching the route…');
    let coords = null, steps = [];
    saved = null;
    if (opts.data) { try { saved = await getJSON(opts.data); } catch (_) {} }
    if (saved) { coords = saved.coords; steps = saved.steps; }
    else try { const r = await fetchRoute(opts.from.ll, opts.to.ll); coords = r.coords; steps = r.steps; }
    catch (e) { if (opts.coords && opts.coords.length > 1) coords = opts.coords; else throw e; }
    const ll = coords.map(c => ({ lat: c[1], lng: c[0] })), cum = cumDist(ll), D = cum[cum.length - 1];
    const STEP = 25, pts = resampleLL(ll, cum, 0, D, STEP), N = pts.length - 1;
    const head = []; let ph = 0;
    for (let k = 0; k < N; k++) { const a = pts[k], b = pts[k + 1]; const h = (a.lat === b.lat && a.lng === b.lng) ? ph : bearing(a, b); head.push(h); ph = h; }
    const delta = [0]; for (let k = 1; k < N; k++) delta.push(((head[k] - head[k - 1] + 540) % 360) - 180);
    say('Reading the hills…');
    let prof = null;
    if (saved) { const q = saved.prof, m = q.length - 1; prof = pts.map((_, i) => { const x = i / N * m, j = Math.min(m - 1, Math.floor(x)); return lerp(q[j], q[j + 1], x - j); }); }
    else try {
      const idx = []; for (let i = 0; i < 100; i++) idx.push(Math.round(i * N / 99));
      const ev = await fetchElev(idx.map(i => pts[i]));
      prof = new Array(N + 1);
      for (let s = 0; s < 99; s++) for (let k = idx[s]; k <= idx[s + 1]; k++) prof[k] = lerp(ev[s], ev[s + 1], (k - idx[s]) / ((idx[s + 1] - idx[s]) || 1));
    } catch (_) { prof = null; }
    const hair = [], win = 8;
    for (let k = 0; k < N - win; k++) { let s = 0; for (let j = 0; j < win; j++) s += delta[k + j]; const mid = k + (win >> 1); if (Math.abs(s) > 150 && (!prof || prof[mid] > 250)) { hair.push(mid * STEP); k += win * 2; } }
    const nSt = Math.max(1, Math.round(D / 4000)), len = D / nSt, stages = [];
    const mk = (k, s0, s1) => {
      const i0 = Math.floor(s0 / STEP), i1 = Math.min(N - 1, Math.ceil(s1 / STEP));
      let tw = 0, climb = 0, lo = 1e9, hi = -1e9;
      for (let i = i0; i < i1; i++) { tw += Math.abs(delta[i]); if (prof) { const dd = prof[i + 1] - prof[i]; if (dd > 0) climb += dd; lo = Math.min(lo, prof[i]); hi = Math.max(hi, prof[i]); } }
      const mid = (s0 + s1) / 2; let st = null; for (const s of steps) { if (s.d <= mid) st = s; else break; }
      const hp = hair.filter(h => h >= s0 && h < s1).length;
      return { k, s0, s1, km: (s1 - s0) / 1000, twist: tw / ((s1 - s0) / 1000), hairpins: hp, climb, lo, hi, ref: st ? st.ref : '', road: st ? st.name : '', thumb: pts.slice(i0, i1 + 1), elev: prof ? prof.slice(i0, i1 + 1) : null };
    };
    for (let k = 0; k < nSt; k++) stages.push(mk(k, k * len, (k + 1) * len));
    let best = 0; stages.forEach((s, i) => { if (s.twist + s.hairpins * 60 > stages[best].twist + stages[best].hairpins * 60) best = i; });
    // the sprint: the best 1.2 km of the whole road, so a first visit is a minute long, not five
    const SPR = 1200, w = SPR / STEP;
    if (D > SPR * 2) {
      const turn = delta.map(d => Math.min(40, Math.abs(d))); let sum = 0, top = -1, at = 0;
      for (let i = 0; i < N; i++) {
        sum += turn[i] || 0; if (i >= w) sum -= turn[i - w] || 0;
        const e = (i + 1) * STEP, b = e - SPR; if (b < 0) continue;
        const v = sum + hair.filter(h => h > b + 80 && h < e - 60).length * 120; if (v > top) { top = v; at = b; }
      }
      stages.unshift(mk('sprint', at, at + SPR)); best++;
    }
    return { ll, cum, D, prof, saved: !!saved, hair, stages, best, steps, STEP };
  }

  /* ------------------------------------------------- stage geometry data */
  async function stageData(R, k, say) {
    const st = R.stages[k], LEAD = 140;
    const a = Math.max(0, st.s0 - LEAD), b = Math.min(R.D, st.s1 + LEAD);
    const raw = resampleLL(R.ll, R.cum, a, b, 3);
    const o = resampleLL(R.ll, R.cum, st.s0, st.s0 + 1, 1)[0];
    const lat0 = o.lat, lng0 = o.lng, kx = Math.cos(rad(lat0)) * 111320, kz = 110540;
    let P = raw.map(p => [(p.lng - lng0) * kx, -(p.lat - lat0) * kz]);
    const sm = (Q, r) => Q.map((_, i) => { let sx = 0, sz = 0, c = 0; for (let j = Math.max(0, i - r); j <= Math.min(Q.length - 1, i + r); j++) { sx += Q[j][0]; sz += Q[j][1]; c++; } return [sx / c, sz / c]; });
    P = sm(sm(sm(P, 2), 2), 1);
    // map lines pinch the apex of a hairpin to 6–8 m; open anything tighter than ~11 m into the wide bulb real ghat hairpins have
    for (let it = 0; it < 160; it++) {
      const m = P.length, w = new Float32Array(m); let tight = false;   // w: how hard to push outwards, signed by the turn
      for (let i = 2; i < m - 2; i++) {
        const ax = P[i][0] - P[i - 2][0], az = P[i][1] - P[i - 2][1], bx = P[i + 2][0] - P[i][0], bz = P[i + 2][1] - P[i][1];
        const turn = Math.atan2(ax * bz - az * bx, ax * bx + az * bz), arc = (Math.hypot(ax, az) + Math.hypot(bx, bz)) / 2;
        if (arc / Math.max(Math.abs(turn), 1e-6) < 11) { tight = true; for (let j = Math.max(1, i - 8); j <= Math.min(m - 2, i + 8); j++) { const f = 1 - Math.abs(j - i) / 9; if (f > Math.abs(w[j])) w[j] = f * Math.sign(turn); } }
      }
      if (!tight) break;
      P = P.map((p, i) => {
        if (!w[i]) return p;
        const A = P[i - 1], B = P[i + 1], tx = B[0] - A[0], tz = B[1] - A[1], l = Math.hypot(tx, tz) || 1, k = Math.abs(w[i]) * .5, o = w[i] * .22;
        return [lerp(p[0], (A[0] + B[0]) / 2, k) + tz / l * o, lerp(p[1], (A[1] + B[1]) / 2, k) - tx / l * o];
      });
    }
    // resample at 2 m along the smoothed polyline
    const cum = [0]; for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
    const L = cum[cum.length - 1], n = Math.max(20, Math.round(L / 2)) + 1, CX = new Float32Array(n), CZ = new Float32Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) { const d = L * i / (n - 1); while (j < cum.length - 2 && cum[j + 1] < d) j++; const t = clamp((d - cum[j]) / ((cum[j + 1] - cum[j]) || 1), 0, 1); CX[i] = lerp(P[j][0], P[j + 1][0], t); CZ[i] = lerp(P[j][1], P[j + 1][1], t); }
    const frac = d => clamp(Math.round((d - a) / (b - a) * (n - 1)), 0, n - 1);
    const toLL = (x, z) => ({ lat: lat0 - z / kz, lng: lng0 + x / kx });
    say('Surveying the road profile…');
    let H = null, elevOk = true;
    const fromProf = () => { H = []; for (let i = 0; i < n; i++) { const d = a + (b - a) * i / (n - 1), q = clamp(d / R.STEP, 0, R.prof.length - 1), qi = Math.floor(q); H.push(lerp(R.prof[qi], R.prof[Math.min(qi + 1, R.prof.length - 1)], q - qi)); } };
    if (R.saved) fromProf();
    else try {
      const idx = []; for (let i = 0; i < 100; i++) idx.push(Math.round(i * (n - 1) / 99));
      const ev = await fetchElev(idx.map(i => toLL(CX[i], CZ[i])));
      H = new Array(n); for (let s = 0; s < 99; s++) for (let q = idx[s]; q <= idx[s + 1]; q++) H[q] = lerp(ev[s], ev[s + 1], (q - idx[s]) / ((idx[s + 1] - idx[s]) || 1));
    } catch (_) {
      elevOk = false;
      if (R.prof) fromProf();
      else H = new Array(n).fill(30);
    }
    for (let p = 0; p < 3; p++) H = smooth1(H, 12);
    // real ghat roads rarely exceed ~10–12 %: clamp DEM noise (forward + backward pass, averaged)
    { const g = .12 * 2, F = H.slice(), B = H.slice();
      for (let i = 1; i < n; i++) F[i] = clamp(F[i], F[i - 1] - g, F[i - 1] + g);
      for (let i = n - 2; i >= 0; i--) B[i] = clamp(B[i], B[i + 1] - g, B[i + 1] + g);
      H = smooth1(F.map((v, i) => (v + B[i]) / 2), 8); }
    // terrain DEM grid
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let i = 0; i < n; i++) { x0 = Math.min(x0, CX[i]); x1 = Math.max(x1, CX[i]); z0 = Math.min(z0, CZ[i]); z1 = Math.max(z1, CZ[i]); }
    const PAD = 900; x0 -= PAD; x1 += PAD; z0 -= PAD; z1 += PAD;
    say('Mapping the valleys…');
    let dem = null;
    try {
      const G = 14, pts = [];
      for (let gz = 0; gz < G; gz++) for (let gx = 0; gx < G; gx++) pts.push(toLL(lerp(x0, x1, gx / (G - 1)), lerp(z0, z1, gz / (G - 1))));
      const e1 = await fetchElev(pts.slice(0, 98)), e2 = await fetchElev(pts.slice(98));
      dem = { n: G, x0, z0, dx: (x1 - x0) / (G - 1), dz: (z1 - z0) / (G - 1), v: Float32Array.from(e1.concat(e2)) };
    } catch (_) { dem = null; }
    const hairIdx = R.hair.filter(h => h > a + 30 && h < b - 30).map(h => ({ i: frac(h), num: R.hair.indexOf(h) + 1 }));
    const kms = []; for (let km = Math.ceil(a / 1000); km * 1000 < b; km++) if (km > 0) kms.push({ i: frac(km * 1000), km, left: Math.max(0, Math.round(R.D / 1000 - km)) });
    return { n, CX, CZ, H, elevOk, dem, bbox: { x0, x1, z0, z1 }, iStart: frac(st.s0), iEnd: frac(st.s1), hairIdx, kms, st, kmFrom: st.s0 / 1000 };
  }

  /* ================================================================ CSS */
  const CSS = `
  #d3{position:fixed; inset:0; z-index:410; background:#000; color:#e8fff0; font-family:'JetBrains Mono',ui-monospace,monospace; user-select:none; -webkit-user-select:none; touch-action:none; overflow:hidden; -webkit-tap-highlight-color:transparent;}
  #d3[hidden]{display:none;}
  #d3 canvas.gl{position:absolute; inset:0; width:100%; height:100%; display:block;}
  #d3 .hud{position:absolute; inset:0; pointer-events:none; text-shadow:0 1px 3px rgba(0,0,0,.85);}
  #d3.nohud .hud, #d3.nohud .mini, #d3.nohud .speedo{display:none;}
  #d3 .tl{position:absolute; left:16px; top:14px; max-width:36vw;}
  #d3 .ttl{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(.95rem,1.8vw,1.15rem); color:#fff; letter-spacing:-.02em;}
  #d3 .road{font-size:.72rem; margin-top:3px; display:flex; gap:6px; align-items:center; white-space:nowrap; overflow:hidden;}
  #d3 .road .ref{background:#0b7a3e; border-radius:4px; padding:0 5px; font-weight:700; text-shadow:none;}
  #d3 .prog{margin-top:7px; width:min(260px,34vw); height:5px; border-radius:3px; background:rgba(0,0,0,.5); border:1px solid rgba(255,255,255,.25); overflow:hidden;}
  #d3 .prog i{display:block; height:100%; width:0; background:linear-gradient(90deg,#00c853,#00ff41);}
  #d3 .km{font-size:.68rem; margin-top:4px; color:#cfe;}
  #d3 .tc{position:absolute; left:50%; top:10px; transform:translateX(-50%); text-align:center;}
  #d3 .clock{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(1.6rem,3.6vw,2.4rem); color:#fff; font-variant-numeric:tabular-nums; line-height:1;}
  #d3 .sub{font-size:.7rem; margin-top:3px; color:#cfe;}
  #d3 .tot{font-size:.78rem; margin-top:2px; color:#ffd740; font-weight:700;}
  #d3 .drift{position:absolute; left:50%; top:24%; transform:translateX(-50%); text-align:center; opacity:0; transition:opacity .25s;}
  #d3 .drift.on{opacity:1;}
  #d3 .drift .pts{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(1.6rem,4.5vw,2.8rem); color:#ffd740; line-height:1;}
  #d3 .drift .mul{font-size:.95rem; color:#fff; margin-left:6px;}
  #d3 .drift .ang{font-size:.75rem; color:#fff; margin-top:4px; letter-spacing:.08em;}
  #d3 .drift .bar{width:180px; height:5px; margin:5px auto 0; background:rgba(0,0,0,.45); border-radius:3px; overflow:hidden;}
  #d3 .drift .bar i{display:block; height:100%; width:0; background:linear-gradient(90deg,#ffd740,#ff6d00);}
  #d3 .toasts{position:absolute; left:50%; top:38%; transform:translateX(-50%); display:flex; flex-direction:column; gap:4px; align-items:center;}
  #d3 .toast{font-family:'Space Grotesk',system-ui,sans-serif; font-weight:700; font-size:clamp(.95rem,2.4vw,1.3rem); color:#fff; white-space:nowrap; animation:d3t 1.6s ease forwards;}
  #d3 .toast.good{color:#ffd740;} #d3 .toast.bad{color:#ff8a80;}
  @keyframes d3t{0%{opacity:0; transform:translateY(8px);}12%{opacity:1; transform:none;}75%{opacity:1;}100%{opacity:0; transform:translateY(-10px);}}
  #d3 .lights{position:absolute; left:50%; top:30%; transform:translateX(-50%); display:none; gap:14px; padding:12px 16px; background:rgba(0,0,0,.6); border-radius:16px;}
  #d3 .lights.on{display:flex;}
  #d3 .lights i{width:34px; height:34px; border-radius:50%; background:#311; box-shadow:inset 0 0 6px #000;}
  #d3 .lights i.r{background:#ff1744; box-shadow:0 0 18px #ff1744;} #d3 .lights i.g{background:#00e676; box-shadow:0 0 18px #00e676;}
  #d3 .speedo{position:absolute; right:14px; bottom:14px; width:170px; height:170px; pointer-events:none;}
  #d3 .mini{position:absolute; left:14px; bottom:14px; width:140px; height:140px; border-radius:14px; background:rgba(0,10,4,.55); border:1px solid rgba(255,255,255,.18);}
  #d3 .btns{position:absolute; right:12px; top:12px; display:flex; gap:8px;}
  #d3 .btns button{width:40px; height:40px; border-radius:12px; border:1px solid rgba(255,255,255,.3); background:rgba(0,0,0,.45); color:#fff; font:inherit; font-size:.85rem; cursor:pointer; -webkit-backdrop-filter:blur(6px); backdrop-filter:blur(6px);}
  #d3 .btns button:hover{background:#00ff41; color:#000;}
  #d3 .touch{position:absolute; left:0; right:0; bottom:0; display:none; justify-content:space-between; align-items:flex-end; padding:0 max(14px,env(safe-area-inset-left)) max(14px,env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left)); pointer-events:none;}
  #d3.touch .touch{display:flex;}
  #d3 .zone{display:none; position:absolute; left:0; bottom:0; width:52%; height:62%; touch-action:none;} #d3.touch .zone{display:block;} #d3.tilt .zone{display:none;}
  #d3 .pad{pointer-events:none; position:relative; width:min(46vw,270px); height:96px; border-radius:48px; background:rgba(0,0,0,.3); border:1px solid rgba(255,255,255,.3); -webkit-backdrop-filter:blur(4px); backdrop-filter:blur(4px); touch-action:none;}
  #d3 .pad::before,#d3 .pad::after{content:"◀"; position:absolute; top:50%; left:16px; transform:translateY(-50%); color:rgba(255,255,255,.45); font-size:1.1rem;}
  #d3 .pad::after{content:"▶"; left:auto; right:16px;}
  #d3 .pad b{position:absolute; top:50%; left:50%; width:74px; height:74px; margin:-37px 0 0 -37px; border-radius:50%; background:rgba(255,255,255,.85); box-shadow:0 4px 18px rgba(0,0,0,.4);}
  #d3.tilt .pad{visibility:hidden;}
  #d3.touch .pad,#d3.touch .pedals button,#d3.touch .btns button,#d3.touch .mini{-webkit-backdrop-filter:none; backdrop-filter:none;}   /* blurring the live picture is costly on phones */
  #d3 .pedals{pointer-events:auto; touch-action:none; padding:14px 0 0 14px; display:grid; grid-template-columns:auto auto; grid-template-rows:auto auto; gap:10px; align-items:end;}
  #d3 .pedals button{border-radius:50%; border:1px solid rgba(255,255,255,.4); background:rgba(0,0,0,.35); color:#fff; font:700 .7rem 'JetBrains Mono',monospace; -webkit-backdrop-filter:blur(4px); backdrop-filter:blur(4px); touch-action:none; letter-spacing:.04em;}
  #d3 .pedals .hb{width:64px; height:64px; grid-column:1; grid-row:1; justify-self:end;}
  #d3 .pedals .no{width:64px; height:64px; grid-column:2; grid-row:1; justify-self:center; border-color:#40c4ff; color:#80d8ff;}
  #d3 .pedals .br{width:76px; height:76px; grid-column:1; grid-row:2;}
  #d3 .pedals .gas{width:96px; height:96px; grid-column:2; grid-row:2; background:rgba(0,255,65,.2); border-color:rgba(0,255,65,.7);}
  #d3 .pedals button.on{background:rgba(255,255,255,.55); color:#000;}
  #d3 .pedals .no.cd{opacity:.4;}
  #d3.touch .speedo{right:max(10px,env(safe-area-inset-right)); bottom:auto; top:60px; width:108px; height:108px;}
  #d3.touch .tc{left:50%; right:auto; transform:translateX(-50%); text-align:center; top:8px;}
  #d3.touch .mini{bottom:auto; top:96px; width:96px; height:96px;}
  #d3 .screen{position:absolute; inset:0; display:flex; justify-content:center; align-items:flex-start; padding:16px; overflow-y:auto; background:radial-gradient(ellipse at center, rgba(0,18,8,.5), rgba(0,0,0,.88)); touch-action:pan-y;}
  #d3 .screen[hidden]{display:none;}
  #d3 .gap{display:inline-block; margin-top:3px; padding:1px 8px; border-radius:999px; background:rgba(0,0,0,.45); font-size:.78rem; font-weight:700;} #d3 .gap:empty{display:none;} #d3 .gap.up{color:#5dff9b;} #d3 .gap.dn{color:#ff9e80;}
  #d3 .panel{width:min(880px,100%); margin:auto; background:rgba(3,12,6,.94); border:1px solid rgba(0,255,65,.3); border-radius:20px; padding:22px; box-shadow:0 30px 80px -20px #000;}
  #d3 .panel.sm{width:min(520px,100%);}
  #d3 .eb{font-size:.68rem; letter-spacing:.14em; text-transform:uppercase; color:#3fa86a;}
  #d3 h2{font-family:'Space Grotesk',system-ui,sans-serif; font-size:clamp(1.4rem,4vw,2.2rem); letter-spacing:-.035em; line-height:1.05; color:#eafff0; margin:.3rem 0 .7rem;}
  #d3 h3{font-size:.68rem; letter-spacing:.14em; text-transform:uppercase; color:#3fa86a; font-weight:500; margin:14px 0 8px;}
  #d3 p{font-size:.8rem; color:#7fe8a5; line-height:1.6; margin:.4rem 0;}
  #d3 p.small{font-size:.68rem; color:#3fa86a;}
  #d3 .stages{display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:8px; max-height:min(46vh,420px); overflow-y:auto; padding:2px; overscroll-behavior:contain;}
  #d3 .stg{font:inherit; text-align:left; color:#d4ffdf; background:rgba(0,255,65,.03); border:1px solid rgba(0,255,65,.18); border-radius:14px; padding:8px 10px; cursor:pointer; display:grid; grid-template-columns:58px 1fr; gap:4px 10px; align-items:center;}
  #d3 .stg:hover{border-color:rgba(0,255,65,.5);}
  #d3 .stg[aria-pressed="true"]{border-color:#00ff41; background:rgba(0,255,65,.1); box-shadow:0 0 0 1px #00ff41 inset;}
  #d3 .stg canvas{width:58px; height:58px; grid-row:span 3; border-radius:8px; background:rgba(0,0,0,.35);}
  #d3 .stg b{font-family:'Space Grotesk',system-ui,sans-serif; color:#fff; font-size:.9rem;}
  #d3 .stg span{font-size:.64rem; color:#7fe8a5; line-height:1.35;}
  #d3 .stg em{font-style:normal; font-size:.58rem; color:#000; background:#ffd740; border-radius:999px; padding:0 6px; margin-left:4px;}
  #d3 .stg.spr{width:100%; grid-template-columns:84px 1fr; padding:12px 14px;} #d3 .stg.spr canvas{width:84px; height:84px;} #d3 .stg.spr b{font-size:1.15rem;} #d3 .stg.spr span{font-size:.74rem;} #d3 .stg.spr em{font-size:.66rem; vertical-align:middle;}
  #d3 .how{color:#d4ffdf; margin:12px 0;} #d3 .how b{color:#ffd740;}
  #d3 details{border-top:1px solid rgba(0,255,65,.18);} #d3 details[open]{padding-bottom:12px;}
  #d3 summary{cursor:pointer; font-size:.78rem; color:#d4ffdf; padding:11px 2px;} #d3 summary:hover{color:#00ff41;}
  #d3 .opts{display:grid; grid-template-columns:auto 1fr; gap:8px 12px; align-items:center; font-size:.74rem;}
  #d3 .seg{display:inline-flex; flex-wrap:wrap; border:1px solid rgba(0,255,65,.35); border-radius:14px; overflow:hidden; justify-self:start;}
  #d3 .seg button{font:inherit; font-size:.7rem; background:transparent; color:#7fe8a5; border:0; padding:.42rem .7rem; cursor:pointer;}
  #d3 .seg button[aria-pressed="true"]{background:#00ff41; color:#000;}
  #d3 .paint{display:flex; gap:8px;}
  #d3 .paint button{width:28px; height:28px; border-radius:50%; border:2px solid rgba(255,255,255,.3); cursor:pointer;}
  #d3 .paint button[aria-pressed="true"]{border-color:#fff; box-shadow:0 0 0 2px #00ff41;}
  #d3 .keys{display:flex; flex-wrap:wrap; gap:6px 14px; font-size:.72rem; color:#d4ffdf; margin:6px 0 2px;}
  #d3 kbd{font-family:inherit; font-size:.68rem; border:1px solid rgba(0,255,65,.45); border-bottom-width:2px; border-radius:5px; padding:0 .35rem; color:#00ff41; margin-right:3px;}
  #d3 .row{display:flex; flex-wrap:wrap; gap:10px; margin-top:14px; align-items:center;}
  #d3 .go{font:inherit; font-weight:700; font-size:.9rem; background:#00ff41; color:#000; border:0; border-radius:999px; padding:.8rem 1.4rem; cursor:pointer; box-shadow:0 0 6px rgba(0,255,65,.65),0 0 18px rgba(0,255,65,.35);}
  #d3 .ghost{font:inherit; font-size:.8rem; background:transparent; color:#00ff41; border:1px solid rgba(0,255,65,.45); border-radius:999px; padding:.72rem 1.1rem; cursor:pointer;}
  #d3 .ghost:hover{background:rgba(0,255,65,.1);}
  #d3 .loading{margin:auto; text-align:center; font-size:.9rem; color:#7fe8a5;}
  #d3 .loading i{display:block; width:46px; height:46px; margin:0 auto 14px; border-radius:50%; border:2px solid rgba(0,255,65,.2); border-top-color:#00ff41; animation:d3s 1s linear infinite;}
  @keyframes d3s{to{transform:rotate(360deg);}}
  #d3 .res{display:grid; grid-template-columns:repeat(3,1fr); gap:8px; margin:6px 0 10px;}
  #d3 .res div{text-align:center; border:1px solid rgba(0,255,65,.18); border-radius:12px; padding:10px 6px;}
  #d3 .res b{display:block; font-family:'Space Grotesk',system-ui,sans-serif; font-size:1.35rem; color:#fff;}
  #d3 .res span{font-size:.64rem; color:#7fe8a5;}
  #d3 .pb{color:#ffd740; font-weight:700; font-size:.85rem;}
  #d3 :focus-visible{outline:2px solid #00ff41; outline-offset:3px;}
  #d3 .rot{position:absolute; left:50%; top:30%; transform:translateX(-50%); font-size:.72rem; background:rgba(0,0,0,.6); padding:6px 12px; border-radius:999px; display:none;}
  @media (orientation:portrait){ #d3.touch.cdn .rot{display:block;} }
  @media (max-width:700px){
    #d3 .tl{max-width:52vw;} #d3 .tc{top:56px; left:auto; right:12px; transform:none; text-align:right;} #d3.touch .tc{left:auto; right:12px; transform:none; text-align:right; top:56px;} #d3.touch .speedo{top:auto; bottom:calc(max(14px,env(safe-area-inset-bottom)) + 190px); width:96px; height:96px;}
    #d3 .clock{font-size:1.4rem;} #d3 .btns button{width:36px; height:36px;}
    #d3 .panel{padding:16px;} #d3 .stages{grid-template-columns:1fr; max-height:38vh;}
  }

  @media (orientation:portrait) and (max-width:700px){
    #d3.touch .rot{top:44%;} #d3.touch [data-a="cam"]{display:none;}
    #d3 .tl{max-width:44vw;} #d3.touch .mini{top:auto; bottom:calc(max(14px,env(safe-area-inset-bottom)) + 112px); width:84px; height:84px;}
    #d3.touch .speedo{bottom:auto; top:156px; width:88px; height:88px;}
    #d3 .row.stick{gap:6px;} #d3 .row.stick .go{flex:1 1 100%;} #d3 .row.stick .ghost{flex:1; padding:.6rem .4rem; font-size:.74rem; white-space:nowrap;}
  }
  #d3 .row.stick{position:sticky; bottom:-16px; margin:14px -22px -22px; padding:12px 22px calc(12px + env(safe-area-inset-bottom)); background:linear-gradient(180deg,rgba(3,12,6,.85),rgba(3,12,6,.98) 30%); border-radius:0 0 20px 20px; z-index:2;}
  @media (max-height:480px){
    #d3 .screen{padding:8px max(8px,env(safe-area-inset-left));} #d3 .panel{padding:12px 14px;} #d3 h2{font-size:1.15rem; margin:.15rem 0 .35rem;} #d3 p{font-size:.68rem; margin:.25rem 0;} #d3 h3{margin:8px 0 6px;}
    #d3 .stages{max-height:none; grid-template-columns:repeat(auto-fill,minmax(190px,1fr));} #d3 .stg{padding:6px 8px;}
    #d3 .row.stick{bottom:-8px; margin:10px -14px -12px; padding:8px 14px calc(8px + env(safe-area-inset-bottom));} #d3 .go{padding:.6rem 1.1rem;} #d3 .ghost{padding:.5rem .9rem;}
  }
  @media (max-height:480px){ #d3.touch .speedo{top:56px; width:96px; height:96px;} #d3.touch .mini{display:none;} #d3 .tc{top:8px;} #d3 .pad{height:84px;} #d3 .pedals .gas{width:84px; height:84px;} }
  `;

  /* ================================================================ DOM */
  let root, glc, els = {}, miniCv, miniCtx, spCv, spCtx;
  function buildDOM() {
    if (root) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = document.createElement('div'); root.id = 'd3'; root.hidden = true; root.tabIndex = -1;
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Ghat Drift driving game');
    root.innerHTML = `
      <canvas class="gl" aria-hidden="true"></canvas>
      <div class="hud" aria-hidden="true">
        <div class="tl"><div class="ttl" data-e="ttl"></div><div class="road" data-e="road"></div><div class="prog"><i data-e="prog"></i></div><div class="km" data-e="km"></div></div>
        <div class="tc"><div class="clock" data-e="clock">0:00.00</div><div class="sub" data-e="sub"></div><div class="tot" data-e="tot"></div><div class="gap" data-e="gap"></div></div>
        <div class="drift" data-e="drift"><div><span class="pts" data-e="dpts">0</span><span class="mul" data-e="dmul">×1</span></div><div class="bar"><i data-e="dbar"></i></div><div class="ang" data-e="dang"></div></div>
        <div class="toasts" data-e="toasts"></div>
        <div class="lights" data-e="lights"><i></i><i></i><i></i></div>
        <div class="rot">↻ Landscape plays best</div>
      </div>
      <canvas class="speedo" width="340" height="340" aria-hidden="true"></canvas>
      <canvas class="mini" width="280" height="280" aria-hidden="true"></canvas>
      <div class="btns">
        <button type="button" data-a="reset" aria-label="Back on the road" title="Back on the road (R)">↺</button>
        <button type="button" data-a="cam" aria-label="Switch camera" title="Camera (C)">◉</button>
        <button type="button" data-a="mute" aria-label="Toggle sound" title="Sound (N)">♪</button>
        <button type="button" data-a="pause" aria-label="Pause" title="Pause (P)">❚❚</button>
        <button type="button" data-a="close" aria-label="Exit game" title="Exit">✕</button>
      </div>
      <div class="zone" data-e="zone" aria-hidden="true"></div>
      <div class="touch" data-e="touch" aria-hidden="true">
        <div class="pad" data-e="pad"><b data-e="knob"></b></div>
        <div class="pedals">
          <button type="button" class="hb" data-k="hb">DRIFT</button>
          <button type="button" class="no" data-k="nitro">NOS</button>
          <button type="button" class="br" data-k="brake">BRAKE</button>
          <button type="button" class="gas" data-k="gas">GAS</button>
        </div>
      </div>
      <div class="screen" data-e="screen"></div>`;
    document.body.appendChild(root);
    glc = root.querySelector('canvas.gl');
    root.querySelectorAll('[data-e]').forEach(e => els[e.dataset.e] = e);
    miniCv = root.querySelector('canvas.mini'); miniCtx = miniCv.getContext('2d');
    spCv = root.querySelector('canvas.speedo'); spCtx = spCv.getContext('2d');
    if (touchDevice) root.classList.add('touch');
    root.querySelector('[data-a="close"]').onclick = exit;
    root.querySelector('[data-a="pause"]').onclick = () => togglePause();
    root.querySelector('[data-a="reset"]').onclick = () => { if (G.state === 'drive') recover(); root.focus({ preventScroll: true }); };
    root.querySelector('[data-a="cam"]').onclick = cycleCam;
    root.querySelector('[data-a="mute"]').onclick = toggleMute;
    // pedals are one surface: every finger presses whatever pedal it is nearest to, so a thumb can slide from GAS to BRAKE
    const pedals = root.querySelector('.pedals'), pb = Array.from(pedals.querySelectorAll('button')), fingers = new Map();
    const press = () => pb.forEach(b => { const on = Array.from(fingers.values()).includes(b); touchIn[b.dataset.k] = on ? 1 : 0; b.classList.toggle('on', on); });
    const nearest = e => { let best = null, bd = 1e9; for (const b of pb) { const r = b.getBoundingClientRect(), d = Math.hypot(e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2) / r.width; if (d < bd) { bd = d; best = b; } } return best; };
    pedals.addEventListener('pointerdown', e => { e.preventDefault(); try { pedals.setPointerCapture(e.pointerId); } catch (_) {} fingers.set(e.pointerId, nearest(e)); press(); audioInit(); });
    pedals.addEventListener('pointermove', e => { if (!fingers.has(e.pointerId)) return; const b = nearest(e); if (b !== fingers.get(e.pointerId)) { fingers.set(e.pointerId, b); press(); } });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) pedals.addEventListener(t, e => { if (fingers.delete(e.pointerId)) press(); });
    pedals.addEventListener('contextmenu', e => e.preventDefault());
    // steering: put a thumb down anywhere in the lower left and slide. The pad moves under the thumb, and follows it past full lock
    const pad = els.pad, zone = els.zone; let pid = null, cx = 0;
    const steer = v => { touchIn.steer = Math.sign(v) * Math.pow(Math.abs(v), 1.15); els.knob.style.transform = `translateX(${v * (pad.clientWidth / 2 - 40)}px)`; };
    const seat = (dx, dy) => { pad.style.transform = dx || dy ? `translate(${dx}px,${dy}px)` : ''; };
    const move = e => {
      if (e.pointerId !== pid) return; const w = pad.clientWidth / 2 - 40, d = e.clientX - cx;
      if (Math.abs(d) > w) { cx += d - Math.sign(d) * w; seat(cx - pad.offsetLeft - pad.offsetWidth / 2 - els.touch.offsetLeft, pad.dataset.dy * 1); }
      steer(clamp((e.clientX - cx) / w, -1, 1));
    };
    zone.addEventListener('pointerdown', e => {
      if (pid != null) return; e.preventDefault(); pid = e.pointerId; try { zone.setPointerCapture(pid); } catch (_) {}
      seat(0, 0); const r = pad.getBoundingClientRect(), h = r.width / 2 - 8; cx = clamp(e.clientX, h, innerWidth - h);
      pad.dataset.dy = Math.min(0, e.clientY - r.top - r.height / 2); seat(cx - r.left - r.width / 2, pad.dataset.dy * 1); steer(0); move(e); audioInit();
    });
    const up = e => { if (e.pointerId !== pid) return; pid = null; seat(0, 0); steer(0); };
    zone.addEventListener('pointermove', move); for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) zone.addEventListener(t, up);
    zone.addEventListener('contextmenu', e => e.preventDefault());
    addEventListener('resize', resize);
    document.addEventListener('visibilitychange', () => { if (document.hidden) togglePause(true); });
    addEventListener('deviceorientation', e => { const ang = (window.screen.orientation && window.screen.orientation.angle) || window.orientation || 0; tilt = ang === 90 ? e.beta : (ang === -90 || ang === 270) ? -e.beta : e.gamma; });
  }

  /* ============================================================= state */
  const PAINTS = [['#1348c4', 'Bayside blue'], ['#d50000', 'Racing red'], ['#00c853', 'Matrix green'], ['#ffc400', 'Kerala gold'], ['#14161a', 'Midnight black'], ['#eceff1', 'Pearl white']];
  // auto-gas used to be on by default on phones: forget that saved value once. The new car starts in its own blue unless another colour was picked
  const readSet = () => { const o = store.get('d3-settings', null) || {}; if (!(o.v >= 2)) delete o.autogas; if (o.v !== 3) { if (o.paint === '#d50000' || o.paint === '#1e3a8a') delete o.paint; o.v = 3; } return o; };
  const DEF = { paint: '#1348c4', cam: 'chase', wx: 'day', assist: true, abs: true, autogas: false, steer: 'pad', full: true, ghost: true, v: 3 };
  const G = { state: 'idle', set: Object.assign({}, DEF, readSet()), opts: null, R: null, S: null, stageK: 0, hud: true };
  const save = () => store.set('d3-settings', G.set);
  const keys = {}, touchIn = { steer: 0, gas: 0, brake: 0, hb: 0, nitro: 0 };
  let tilt = null, muted = store.get('d3-muted', false), raf = 0;

  /* ======================================================= 3D world */
  let renderer = null, scene = null, camera = null, sun = null, hemi = null, skyMesh = null, pmremRT = null;
  let W3 = null;            // world (geometry queries)
  let carObj = null;        // car meshes
  let fx = null;            // particles, skids, rain
  const disposables = [];
  const track = o => { disposables.push(o); return o; };

  function canvasTex(w, h, draw, repeat) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 1;
    if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
    return track(t);
  }
  function noiseFill(g, w, h, base, amp, n) { g.fillStyle = base; g.fillRect(0, 0, w, h); const r = mulberry(7); for (let i = 0; i < n; i++) { const v = (r() - .5) * amp; g.fillStyle = v > 0 ? `rgba(255,255,255,${v})` : `rgba(0,0,0,${-v})`; g.fillRect(r() * w, r() * h, 1 + r() * 2, 1 + r() * 2); } }

  /* ---------- geometry helpers: merge coloured parts for instancing ---------- */
  function part(geo, hex, m) {
    const g = geo.index ? geo.toNonIndexed() : geo; geo !== g && geo.dispose();
    if (m) g.applyMatrix4(m);
    const n = g.attributes.position.count, c = new Float32Array(n * 3), col = new THREE.Color(hex);
    for (let i = 0; i < n; i++) { c[i * 3] = col.r; c[i * 3 + 1] = col.g; c[i * 3 + 2] = col.b; }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3)); g.deleteAttribute('uv'); return g;
  }
  function merge(parts) {
    let n = 0; parts.forEach(p => n += p.attributes.position.count);
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3); let o = 0;
    parts.forEach(p => { pos.set(p.attributes.position.array, o * 3); nor.set(p.attributes.normal.array, o * 3); col.set(p.attributes.color.array, o * 3); o += p.attributes.position.count; p.dispose(); });
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeBoundingSphere(); return track(g);
  }
  const TRS = (x, y, z, rx, ry, rz, sx, sy, sz) => new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx || 0, ry || 0, rz || 0, 'YXZ')), new THREE.Vector3(sx || 1, sy == null ? (sx || 1) : sy, sz == null ? (sx || 1) : sz));

  function speciesGeos() {
    const G0 = {};
    G0.pole = merge([part(new THREE.BoxGeometry(.24, 9, .24), '#b8b8b0', TRS(0, 4.5, 0)), part(new THREE.BoxGeometry(1.6, .12, .12), '#8a8a84', TRS(0, 8.6, 0))]);
    G0.post = merge([part(new THREE.BoxGeometry(.08, 1.1, .08), '#9e9e9e', TRS(0, .55, 0))]);
    return G0;
  }

  /* ---------- graphics kit: textured foliage, asphalt, wind ---------- */
  const WIND = { value: 0 }, GLOW = { value: .3 };
  function tpart(geo, m, hex, opt) {
    const g = geo.index ? geo.toNonIndexed() : geo; if (g !== geo) geo.dispose();
    if (m) g.applyMatrix4(m);
    const n = g.attributes.position.count, c = new Float32Array(n * 3), col = new THREE.Color(hex);
    for (let i = 0; i < n; i++) { c[i * 3] = col.r; c[i * 3 + 1] = col.g; c[i * 3 + 2] = col.b; }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    const p = g.attributes.position, no = g.attributes.normal, v = new THREE.Vector3();
    if (opt && opt.center) { const C0 = opt.center; for (let i = 0; i < n; i++) { v.set(p.getX(i) - C0[0], (p.getY(i) - C0[1]) + (opt.up || 0), p.getZ(i) - C0[2]).normalize(); no.setXYZ(i, v.x, v.y, v.z); } }
    else if (opt && opt.upK != null) { for (let i = 0; i < n; i++) { v.set(no.getX(i), no.getY(i), no.getZ(i)); if (v.y < 0) v.negate(); v.y += opt.upK; v.normalize(); no.setXYZ(i, v.x, v.y, v.z); } }
    if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    return g;
  }
  function tmerge(parts) {
    let n = 0; parts.forEach(p => n += p.attributes.position.count);
    const A = { position: new Float32Array(n * 3), normal: new Float32Array(n * 3), color: new Float32Array(n * 3), uv: new Float32Array(n * 2) }; let o = 0;
    parts.forEach(p => { for (const k in A) A[k].set(p.attributes[k].array, o * (k === 'uv' ? 2 : 3)); o += p.attributes.position.count; p.dispose(); });
    const g = new THREE.BufferGeometry(); for (const k in A) g.setAttribute(k, new THREE.BufferAttribute(A[k], k === 'uv' ? 2 : 3));
    g.computeBoundingSphere(); return track(g);
  }
  function strip(segs, fn) {
    const pos = [], uv = [], idx = [];
    for (let i = 0; i <= segs; i++) { const t = i / segs; for (const s of [-1, 0, 1]) { const q = fn(t, s); pos.push(q[0], q[1], q[2]); uv.push(s * .5 + .5, t); } }
    for (let i = 0; i < segs; i++) { const a = i * 3; idx.push(a, a + 3, a + 1, a + 1, a + 3, a + 4, a + 1, a + 4, a + 2, a + 2, a + 4, a + 5); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx); g.computeVertexNormals(); return g;
  }
  function leafMat(map, sway, a2c) {
    const m = track(new THREE.MeshLambertMaterial({ map, alphaTest: .5, side: THREE.DoubleSide, vertexColors: true, alphaToCoverage: !!a2c }));
    m.onBeforeCompile = sh => {
      sh.uniforms.uWind = WIND; sh.uniforms.uGlow = GLOW;   // light coming through the leaves
      sh.vertexShader = 'uniform float uWind;\n' + sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      #ifdef USE_INSTANCING
        float wph = dot(instanceMatrix[3].xz, vec2(.13, .17));
      #else
        float wph = 0.;
      #endif
        float whh = max(position.y, 0.) * ${sway.toFixed(4)};
        transformed.x += sin(uWind * 1.7 + wph + position.z * .4) * whh;
        transformed.z += cos(uWind * 1.3 + wph * 1.3 + position.x * .4) * whh * .7;`);
      sh.fragmentShader = sh.fragmentShader.replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\n\tnormal = normalize( vNormal );').replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += diffuseColor.rgb * uGlow;').replace('void main() {', 'uniform float uGlow;\nvoid main() {');
    };
    m.customProgramCacheKey = () => 'leaf' + sway + (a2c ? 'a' : '');
    return m;
  }
  /* ---------- asset kit: open-source models and photo textures in assets/drift (see CREDITS.md there) ---------- */
  const KIT = { tex: {}, sky: {} };
  const tuneTex = (t, o) => { t.colorSpace = o.data ? THREE.NoColorSpace : THREE.SRGBColorSpace; if (o.repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = o.aniso ? Math.min(o.aniso, renderer.capabilities.getMaxAnisotropy()) : 1; return t; };
  const loadTex = (name, o = {}) => new THREE.TextureLoader().loadAsync(ASSETS + name + '.webp' + VER).then(t => tuneTex(t, o));
  function floatGeo(mesh) {   // un-quantise a compressed mesh and bake its node transform in
    mesh.updateWorldMatrix(true, false); const s = mesh.geometry, g = new THREE.BufferGeometry();
    for (const k of ['position', 'normal', 'uv']) { const a = s.attributes[k]; if (!a) continue; const d = new Float32Array(a.count * a.itemSize); for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) d[i * a.itemSize + c] = a.getComponent(i, c); g.setAttribute(k, new THREE.BufferAttribute(d, a.itemSize)); }
    g.setIndex(s.index.clone()); g.applyMatrix4(mesh.matrixWorld); g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 3).fill(1), 3)); g.computeBoundingSphere(); return g;
  }
  async function loadKit() {
    if (KIT.ready) return;
    const gl = new THREE.GLTFLoader().setMeshoptDecoder(THREE.MeshoptDecoder), glb = n => gl.loadAsync(ASSETS + n + '.glb' + VER).then(g => g.scene);
    const G0 = { repeat: true, aniso: 8 }, N0 = { repeat: true, data: true, aniso: 4 }, T = {};
    const tex = [...['asphalt', 'tarmac', 'grass', 'drygrass', 'forest', 'laterite', 'rock', 'stones', 'concrete', 'plaster', 'tin', 'tiles', 'bark'].map(k => [k, G0]), ...['tarmac_n', 'grass_n', 'laterite_n', 'stones_n'].map(k => [k, N0]), ...['shop', 'smoke', 'plants', 'palm', 'oak', 'ash', 'tall', 'bush', 'bushy'].map(k => [k, {}])];
    const [car, wheel, brake, driver, trees, rock] = await Promise.all([glb('car'), glb('wheel'), glb('brake'), glb('driver'), glb('trees'), glb('rock'), ...tex.map(([n, o]) => loadTex(n, o).then(t => (T[n] = t)))]);
    KIT.trees = {};
    trees.traverse(o => { if (!o.isMesh) return; const m = /^(oak|ash|tall|bush)([TL])/.exec(o.name) || /^(oak|ash|tall|bush)([TL])/.exec(o.parent.name); if (m) (KIT.trees[m[1]] = KIT.trees[m[1]] || {})[m[2]] = { geo: floatGeo(o), map: o.material.map }; });
    rock.traverse(o => { if (o.isMesh) KIT.rock = { geo: floatGeo(o), map: o.material.map }; });
    car.traverse(o => { if (o.isMesh && o.material.name === 'Brake optics') KIT.optics = o.material.map; });
    Object.assign(KIT, { car, wheel, brake, driver, tex: T, ready: true });
  }
  const loadSky = k => KIT.sky[k] || (KIT.sky[k] = loadTex('sky_' + k).then(t => { t.wrapS = THREE.RepeatWrapping; t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; return t; }).catch(e => { delete KIT.sky[k]; throw e; }));

  // ground: photo grass, laterite and rock mixed by slope and distance from the road, mapped in world space
  function makeLand(low, wet) {
    const T = KIT.tex, m = track(new THREE.MeshStandardMaterial({ vertexColors: true, map: T.grass, roughness: wet ? .72 : .96, envMapIntensity: .6 }));
    m.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, { tRed: { value: T.laterite }, tRock: { value: T.rock }, tDry: { value: T.drygrass }, tFor: { value: T.forest }, tGN: { value: T.grass_n }, tRN: { value: T.laterite_n } });
      sh.vertexShader = 'attribute float aRoad; varying float vRoad; varying vec3 vWP, vWN;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vRoad = aRoad; vWP = position; vWN = normal;');
      sh.fragmentShader = 'uniform sampler2D tRed, tRock, tDry, tFor, tGN, tRN; varying float vRoad; varying vec3 vWP, vWN; float wRed, wRock;\n' + sh.fragmentShader
        .replace('#include <map_fragment>', `
        vec2 gp = vWP.xz; vec3 gn = normalize( vWN );
        vec3 g1 = texture2D( map, gp * .23 ).rgb, g2 = texture2D( tDry, vec2( gp.y, -gp.x ) * .19 ).rgb, g3 = texture2D( tFor, gp * .17 ).rgb;
        float n1 = texture2D( tDry, gp * .013, 2. ).g * 6. , n2 = texture2D( tFor, gp.yx * .0071 + .4, 2. ).g * 9., nz = clamp( texture2D( tDry, gp * .043 + .2, 1. ).g * 5.6, 0., 1.4 ) - .35, slope = 1. - gn.y;
        // meadow, dry patches and leafy forest floor drift into each other
        vec3 cg = mix( g1, g2, smoothstep( .75, 1.15, n1 ) * .75 ); cg = mix( cg, g3, smoothstep( .8, 1.15, n2 ) * smoothstep( 9., 22., vRoad ) * .85 );
        cg *= mix( .82, 1.18, clamp( nz, 0., 1. ) ) * vec3( .8, .92, .85 );
        wRed = max( 1. - smoothstep( 3.7 + nz * 1.5, 5. + nz * 2.2, vRoad ), smoothstep( .07, .2, slope + ( nz - .5 ) * .1 ) * ( 1. - smoothstep( 9., 34., vRoad ) ) * .85 );
        wRock = smoothstep( .2, .34, slope + ( nz - .5 ) * .16 ) * smoothstep( 7., 11., vRoad );
        vec2 rp = abs( gn.x ) > abs( gn.z ) ? vWP.zy : vWP.xy; vec2 cp = slope > .3 ? rp : gp;   // steep cuts are mapped from the side so the soil doesn't smear
        vec3 cr = texture2D( tRed, cp * .27 ).rgb * mix( vec3( 1. ), texture2D( tRed, gp.yx * .061 ).rgb * 4.5, .4 ) * vec3( .95, .9, .85 );
        vec3 ck = texture2D( tRock, mix( gp, rp, step( .35, slope ) ) * vec2( .055, .11 ) ).rgb * vec3( 1., .98, .92 );
        diffuseColor.rgb *= mix( mix( cg * vColor, cr, wRed ), ck, wRock );`)
        .replace('#include <color_fragment>', '')
        .replace('#include <normal_fragment_maps>', `
        vec3 tn = mix( texture2D( tGN, gp * .23 ).xyz, texture2D( tRN, gp * .27 ).xyz, wRed ) * 2. - 1.;
        normal = normalize( ( viewMatrix * vec4( normalize( gn * tn.z + vec3( tn.x, 0., tn.y ) * 1.1 ), 0. ) ).xyz );`);
    };
    m.customProgramCacheKey = () => 'land'; return m;
  }
  // tarmac: photo asphalt with the lines, polished wheel tracks, dusty edges and puddles done in the shader so they stay sharp
  function makeRoad(wet) {
    const T = KIT.tex, m = track(new THREE.MeshStandardMaterial({ map: T.tarmac, normalMap: T.tarmac_n, normalScale: new THREE.Vector2(.8, .8), roughness: 1, envMapIntensity: wet ? 1.3 : .7 }));
    m.onBeforeCompile = sh => {
      sh.uniforms.tCr = { value: T.asphalt };
      sh.fragmentShader = 'uniform sampler2D tCr; float rWet, rLine, rTrk; vec2 rUv;\n' + sh.fragmentShader
        .replace('#include <map_fragment>', `
        float lat = ( .5 - vMapUv.x ) * 7., al = vMapUv.y * 12., aa = fwidth( lat ) + .004, ad = fwidth( al ) + .01; rUv = vec2( lat, al ) * .45;
        vec3 as = texture2D( map, rUv ).rgb;
        float ck = texture2D( tCr, vec2( lat, al ) * .29 ).g, big = texture2D( tCr, vec2( al, lat ) * .039 + .37, 4.5 ).g / .1;
        float gr = dot( as, vec3( .333 ) ) * mix( 1., clamp( ck / .075, .25, 1. ), smoothstep( .8, 1.1, big ) ) * .82;   // old cracks only in the worn stretches rTrk = exp( -pow( ( abs( abs( lat ) - 1.75 ) - .74 ) / .27, 2. ) );
        vec3 col = mix( vec3( gr ), as * gr / max( dot( as, vec3( .333 ) ), .001 ), .7 ) * mix( .75, 1.15, clamp( big * .5, 0., 1. ) ) * ( 1. - rTrk * .2 );
        float dst = smoothstep( 2.9, 3.6, abs( lat ) + ( big - 1. ) * .25 ); col = mix( col, vec3( .2, .115, .07 ) * ( .5 + gr * 5. ), dst * .55 );
        float wear = smoothstep( .03, .1, gr ) * .7 + .28, L = abs( lat );
        rLine = smoothstep( 3.08 - aa, 3.08 + aa, L ) * ( 1. - smoothstep( 3.2 - aa, 3.2 + aa, L ) );
        float ds = abs( fract( al / 9. ) - .5 ) * 9.; rLine = max( rLine, ( 1. - smoothstep( .06 - aa, .06 + aa, L ) ) * ( 1. - smoothstep( 1.6 - ad, 1.6 + ad, ds ) ) ); rLine *= wear;
        col = mix( col, vec3( .72, .71, .66 ), rLine );
        rWet = ${wet ? 'clamp( smoothstep( .8, 1.5, big ) * .8 + rTrk * .35 + .15, 0., 1. ) * ( 1. - dst * .5 )' : '0.'};
        diffuseColor.rgb *= col * ( 1. - rWet * .45 );`)
        .replace('#include <roughnessmap_fragment>', `float roughnessFactor = mix( .93 - rTrk * .2 - rLine * .3 , .08, rWet * ${wet ? '.9' : '0.'} );`)
        .replace('#include <normal_fragment_maps>', `
        vec3 mapN = texture2D( normalMap, rUv ).xyz * 2. - 1.; mapN.xy *= normalScale * ( 1. - rWet * .85 ); normal = normalize( tbn * mapN );`);
    };
    m.customProgramCacheKey = () => 'road' + wet; return m;
  }

  /* trees: full models around the car, camera-facing pictures of the same trees further out */
  const TREE_DIM = { palm: [5.3, 11], oak: [5.76, 11], ash: [5.76, 12], tall: [5.85, 15], bush: [1.35, 2.1] };
  class Forest {
    constructor(q) { this.q = q; this.R = q.low ? 42 : 85; this.cap = q.low ? 16 : 70; this.uC = { value: new THREE.Vector3() }; this.uR = { value: this.R }; this.it = {}; this.t = 0; for (const k in TREE_DIM) this.it[k] = { all: [], ch: new Map() }; }
    add(kind, ck, x, y, z, rot, s, col) { const o = this.it[kind], e = { x, y, z, m: TRS(x, y, z, 0, rot, 0, s), c: new THREE.Color(col), d: 0 }; o.all.push(e); let a = o.ch.get(ck); if (!a) o.ch.set(ck, a = []); a.push(e); }
    build(parent, palm) {   // palm: the coconut palm made in foliageKit, the other species come from trees.glb
      for (const k in this.it) {
        const o = this.it[k], [hw, h] = TREE_DIM[k], src = k === 'palm' ? palm : KIT.trees[k]; if (!o.all.length) continue;
        const mk = (p, mat, cast) => { const im = new THREE.InstancedMesh(p.geo, mat, this.cap); im.setColorAt(0, new THREE.Color(1, 1, 1)); im.count = 0; im.frustumCulled = false; im.castShadow = cast; im.receiveShadow = true; parent.add(im); return im; };
        o.T = mk(src.T, src.T.mat || track(new THREE.MeshLambertMaterial({ map: KIT.tex.bark, color: new THREE.Color(1.7, 1.6, 1.5) })), true); o.L = mk(src.L, src.L.mat || leafMat(src.L.map, .006, !this.q.low), true);
        const g = track(new THREE.PlaneGeometry(hw * 2, h)); g.translate(0, h / 2, 0);
        const mat = track(new THREE.MeshLambertMaterial({ map: KIT.tex[k], alphaTest: .42, alphaToCoverage: !this.q.low }));
        mat.onBeforeCompile = sh => {
          sh.uniforms.uC = this.uC; sh.uniforms.uR = this.uR;
          sh.vertexShader = 'uniform vec3 uC; uniform float uR;\n' + sh.vertexShader.replace('#include <project_vertex>', `
          vec3 io = instanceMatrix[3].xyz; vec2 tc = normalize( cameraPosition.xz - io.xz + 1e-4 ); vec3 rt = vec3( tc.y, 0., -tc.x ); float is = length( instanceMatrix[1].xyz );
          vec3 wp = io + rt * position.x * is + vec3( 0., position.y * is, 0. ); vec4 mvPosition = viewMatrix * vec4( wp, 1. ); gl_Position = projectionMatrix * mvPosition;
          vNormal = normalize( ( viewMatrix * vec4( normalize( vec3( tc.x * .7, .8, tc.y * .7 ) + rt * position.x * .1 ), 0. ) ).xyz );
          if ( distance( io.xz, uC.xz ) < uR ) gl_Position = vec4( 0., 0., 2., 0. );`);
        };
        mat.customProgramCacheKey = () => 'bill';
        for (const a of o.ch.values()) { const im = new THREE.InstancedMesh(g, mat, a.length); a.forEach((e, i) => { im.setMatrixAt(i, e.m); im.setColorAt(i, e.c); }); im.computeBoundingSphere(); im.boundingSphere.radius += 20; parent.add(im); }
      }
    }
    update(x, y, z, dt) {
      this.t -= dt; if (this.t > 0) return; this.t = .15;
      let R = this.R; const sel = {};
      for (;;) {   // shrink the model radius until every species fits its instance budget
        let ok = true; for (const k in this.it) { const s = sel[k] = this.it[k].all.filter(e => (e.x - x) ** 2 + (e.z - z) ** 2 < R * R); if (s.length > this.cap) ok = false; }
        if (ok) break; R *= .88;
      }
      this.uC.value.set(x, y, z); this.uR.value = R;
      for (const k in this.it) { const o = this.it[k]; if (!o.T) continue; for (const im of [o.T, o.L]) { sel[k].forEach((e, i) => { im.setMatrixAt(i, e.m); if (im === o.L) im.setColorAt(i, e.c); }); im.count = sel[k].length; im.instanceMatrix.needsUpdate = true; im.instanceColor.needsUpdate = true; } }
    }
  }
  const PLANTS = {
    sun: [6, 31, 500, 481, 1.5, 2], hydrangea: [518, 27, 500, 485, 1.5, 3], bigfern: [1030, 11, 500, 501, 1.35, 2], blossom: [1542, 20, 500, 492, 1.35, 3],
    azalea: [10, 522, 391, 246, 1.7, 3], hedge: [416, 522, 398, 246, 1.6, 3], reed: [827, 522, 243, 246, 1.35, 2], bracken: [1082, 591, 244, 177, 1.1, 2], daisy: [1338, 528, 244, 240, .8, 2], yellow: [1594, 530, 244, 238, .9, 2],
    g0: [11, 778, 379, 246, 1.35, 3], g1: [410, 778, 380, 246, 1.5, 3], g2: [817, 778, 366, 246, 1.5, 2], g3: [1207, 778, 387, 246, 1.4, 2], g4: [1610, 778, 380, 246, 1.4, 2]
  };
  function cardUV(g, x, y, w, h) { const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, (x + uv.getX(i) * w) / 2048, 1 - (y + (1 - uv.getY(i)) * h) / 1024); return g; }
  function buildingGeos() {   // front faces +z; UVs in metres so the photo textures keep their scale
    const box = (w, h, d, x, y, z, hex, k) => { const g = new THREE.BoxGeometry(w, h, d), uv = g.attributes.uv, nn = g.attributes.normal; for (let i = 0; i < uv.count; i++) { const sx = Math.abs(nn.getX(i)) > .5 ? d : w, sy = Math.abs(nn.getY(i)) > .5 ? d : h; uv.setXY(i, uv.getX(i) * sx / k, uv.getY(i) * sy / k); } return tpart(g, TRS(x, y, z), hex); };
    const slab = (w, len, pitch, x, y, z, hex, k) => tpart((() => { const g = new THREE.BoxGeometry(w, .07, len), uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w / k, uv.getY(i) * len / k); return g; })(), TRS(x, y, z, pitch, 0, 0), hex);
    const tri = (h, d, x, y) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute([x, y, -d, x, y, d, x, y + h, 0, x, y, d, x, y, -d, x, y + h, 0], 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 1, 1, 0, 0, 2, 0, 1, 1], 2)); g.computeVertexNormals(); return tpart(g, null, '#ffffff'); };
    const B = {};
    B.hWall = tmerge([box(7, 3.2, 5, 0, 1.6, 0, '#ffffff', 2), box(7.6, 1.6, 7, 0, -.7, .6, '#b9b2a6', 2), tri(1.7, 2.5, -3.5, 3.2), tri(1.7, 2.5, 3.5, 3.2)]);
    const win = (x, z, r) => { const p = [[1.2, 1.1, .1, 0, 1.75, 0, '#6d4c33'], [.5, .9, .13, -.28, 1.75, 0, '#23343c'], [.5, .9, .13, .28, 1.75, 0, '#23343c'], [1.4, .08, .35, 0, 1.16, .1, '#d8d2c4']]; return p.map(([w, h, d, a, y, b, c]) => box(w, h, d, a, y, b, c, 1).applyMatrix4(TRS(x, 0, z, 0, r, 0))); };
    B.hTrim = tmerge([...win(-2.2, 2.52, 0), ...win(2.2, 2.52, 0), ...win(3.52, 0, Math.PI / 2), ...win(-3.52, 0, -Math.PI / 2), box(1.1, 2.1, .12, 0, 1.05, 2.52, '#5d3a22', 1), ...[-3.3, -1.1, 1.1, 3.3].map(x => box(.2, 2.5, .2, x, 1.25, 3.9, '#efe9dc', 1)), box(7.4, .14, .3, 0, 2.5, 3.9, '#8a5a38', 1)]);
    B.hRoof = tmerge([slab(8.2, 3.7, .6, 0, 4.0, 1.5, '#ffffff', 2.2), slab(8.2, 3.7, -.6, 0, 4.0, -1.5, '#ffffff', 2.2), slab(8.2, 2.1, .3, 0, 2.75, 3.35, '#ffffff', 2.2), box(8.3, .16, .3, 0, 5.05, 0, '#b0a8a0', 1)]);
    B.sWall = tmerge([box(6, 3, .2, 0, 1.5, -2, '#ffffff', 3), box(.2, 3, 4, -2.9, 1.5, 0, '#ffffff', 3), box(.2, 3, 4, 2.9, 1.5, 0, '#ffffff', 3), box(7, 1.6, 5.6, 0, -.72, .5, '#c8c4ba', 3)]);
    B.sFront = tmerge([tpart(new THREE.PlaneGeometry(5.7, 2.85), TRS(0, 1.45, 1.95), '#ffffff')]);
    B.sRoof = tmerge([slab(6.9, 6.2, .14, 0, 3.15, .6, '#ffffff', 2)]);
    B.sTrim = tmerge([...[-2.9, 2.9].map(x => box(.1, 2.8, .1, x, 1.4, 3.3, '#5f6a70', 1)), box(4.8, .98, .06, 0, 3.05, 3.38, '#3a3a3a', 1), box(2.6, .06, .5, -1.2, .55, 2.75, '#8a5f3a', 1), box(.06, .5, .4, -2.3, .28, 2.75, '#5b4027', 1), box(.06, .5, .4, -.1, .28, 2.75, '#5b4027', 1), box(.5, .75, .5, 1.6, .4, 2.6, '#c62828', 1), box(.5, .3, .5, 2.2, .16, 2.6, '#1565c0', 1), box(.45, .26, .45, 2.2, .44, 2.6, '#f9a825', 1)]);
    return B;
  }
  function foliageKit(q) {
    const leafTex = canvasTex(256, 256, g => { const r = mulberry(31); for (let i = 0; i < 460; i++) { const a = r() * Math.PI * 2, d0 = Math.sqrt(r()) * 112, x = 128 + Math.cos(a) * d0, y = 128 + Math.sin(a) * d0, L = 8 + r() * 9; g.fillStyle = `hsl(${92 + r() * 32},${42 + r() * 26}%,${24 + r() * 30 - d0 / 14}%)`; g.save(); g.translate(x, y); g.rotate(a + (r() - .5) * 1.4); g.beginPath(); g.ellipse(0, 0, L, L * .42, 0, 0, 7); g.fill(); g.strokeStyle = 'rgba(10,40,0,.35)'; g.lineWidth = .8; g.beginPath(); g.moveTo(-L, 0); g.lineTo(L, 0); g.stroke(); g.restore(); } });
    const palmTex = canvasTex(128, 512, (g, w, h) => { const r = mulberry(41); for (let y = h - 26; y > 6; y -= 5) { const t = 1 - y / h, L = (w / 2 - 3) * Math.min(1, t * 3 + .3) * (1 - t * .8); for (const s of [-1, 1]) { g.strokeStyle = `hsl(${78 + r() * 30},${46 + r() * 22}%,${24 + r() * 18}%)`; g.lineWidth = 2.6 + r() * 1.6; g.beginPath(); g.moveTo(w / 2, y); g.quadraticCurveTo(w / 2 + s * L * .55, y - 4, w / 2 + s * L, y - 12 - r() * 8); g.stroke(); } } g.strokeStyle = '#8a7a3a'; g.lineWidth = 4; g.beginPath(); g.moveTo(w / 2, h); g.lineTo(w / 2, 2); g.stroke(); });
    const bananaTex = canvasTex(128, 256, (g, w, h) => { const r = mulberry(51); g.fillStyle = '#5c9c33'; g.beginPath(); g.moveTo(w / 2, h); g.bezierCurveTo(w * 1.04, h * .78, w * 1.02, h * .18, w / 2, 0); g.bezierCurveTo(-w * .02, h * .18, -w * .04, h * .78, w / 2, h); g.fill(); g.strokeStyle = 'rgba(25,60,10,.35)'; g.lineWidth = 1; for (let y = h - 8; y > 6; y -= 5) { g.beginPath(); g.moveTo(w / 2, y); g.lineTo(w * .05, y - 14); g.moveTo(w / 2, y); g.lineTo(w * .95, y - 14); g.stroke(); } g.globalCompositeOperation = 'destination-out'; for (let i = 0; i < 7; i++) { const y = 20 + r() * (h - 60), s = r() < .5; g.save(); g.translate(s ? w * .25 : w * .75, y); g.rotate(s ? .35 : -.35); g.fillRect(-w * .3, 0, w * .6, 1.6); g.restore(); } g.globalCompositeOperation = 'source-over'; g.fillStyle = '#cfe08f'; g.fillRect(w / 2 - 2, 0, 4, h); });
    const teaTex = canvasTex(256, 256, (g, w, h) => { g.fillStyle = '#2d6a20'; g.fillRect(0, 0, w, h); const r = mulberry(81); for (let i = 0; i < 1400; i++) { g.fillStyle = `hsl(${78 + r() * 24},${36 + r() * 18}%,${20 + r() * 26}%)`; g.save(); g.translate(r() * w, r() * h); g.rotate(r() * 7); g.beginPath(); g.ellipse(0, 0, 5, 2.4, 0, 0, 7); g.fill(); g.restore(); } }, true);
    const barkTex = canvasTex(64, 256, (g, w, h) => { noiseFill(g, w, h, '#d8d0c4', .3, 1500); const r = mulberry(91); for (let i = 0; i < 40; i++) { g.strokeStyle = `rgba(40,30,20,${.15 + r() * .25})`; g.lineWidth = 1 + r() * 2; const x = r() * w; g.beginPath(); g.moveTo(x, 0); g.bezierCurveTo(x + (r() - .5) * 8, h * .3, x + (r() - .5) * 8, h * .7, x + (r() - .5) * 6, h); g.stroke(); } for (let y = 0; y < h; y += 18 + r() * 10) { g.fillStyle = 'rgba(40,30,20,.18)'; g.fillRect(0, y, w, 2); } }, true);
    const a2c = !q.low;
    const M = {
      leaf: leafMat(leafTex, .012, a2c), palm: leafMat(palmTex, .02, a2c), banana: leafMat(bananaTex, .03, a2c),
      plants: leafMat(KIT.tex.plants, .02, a2c), grass: leafMat(KIT.tex.plants, .07, a2c),
      tea: track(new THREE.MeshLambertMaterial({ map: teaTex, vertexColors: true })), bark: track(new THREE.MeshLambertMaterial({ map: barkTex, vertexColors: true }))
    };
    const R = mulberry(5), Gx = {};
    const cards = (centers, n, size, tint, parts) => { for (const c of centers) for (let k = 0; k < n; k++) { const s = size * c[3] * (.8 + R() * .4); parts.push(tpart(new THREE.PlaneGeometry(s, s), TRS(c[0] + (R() - .5) * c[3] * .7, c[1] + (R() - .5) * c[3] * .5, c[2] + (R() - .5) * c[3] * .7, (R() - .5) * 2.4, R() * Math.PI, (R() - .5) * 1.2), k % 3 ? tint : new THREE.Color(tint).multiplyScalar(.78).getHex(), { center: c, up: .35 })); } };
    // coconut palm
    { const t = new THREE.CylinderGeometry(.14, .22, 8, 8, 8, true), p = t.attributes.position; for (let i = 0; i < p.count; i++) { const y = p.getY(i) + 4; p.setX(i, p.getX(i) + .025 * y * y); } t.translate(0, 4, 0); t.computeVertexNormals();
      const tr = [tpart(t, null, '#a08a6a'), tpart(new THREE.CylinderGeometry(.2, .14, .5, 8), TRS(1.6, 8, 0), '#7d6a3a')];
      for (let k = 0; k < 5; k++) tr.push(tpart(new THREE.SphereGeometry(.17, 8, 6), TRS(1.6 + Math.cos(k * 1.3) * .22, 7.75, Math.sin(k * 1.3) * .22), k % 2 ? '#6f8a2a' : '#8a6a22'));
      const fr = [];
      for (let k = 0; k < 13; k++) { const yaw = k * Math.PI * 2 / 13 + R() * .3, lift = .75 - (k % 3) * .42 - R() * .15, L = 3.6 + R() * .9;
        fr.push(tpart(strip(8, (t, s) => { const d = t * L, w = 1.15 * Math.min(1, t * 5 + .1) * (1 - t * .55); return [Math.cos(lift) * d, Math.sin(lift) * d - .38 * d * d / L - Math.abs(s) * .1 * Math.min(1, t * 4), s * w]; }), TRS(1.6, 8.05, 0, 0, yaw, 0), '#ffffff', { upK: .8 })); }
      Gx.palmT = tmerge(tr); Gx.palmC = tmerge(fr); }
    // banana
    { const tr = [tpart(new THREE.CylinderGeometry(.13, .19, 2.4, 8), TRS(0, 1.2, 0), '#93a356')], lv = [];
      for (let k = 0; k < 8; k++) { const yaw = k * 2.4, lift = 1.05 - (k % 4) * .25, L = 2 + R() * .6; lv.push(tpart(strip(6, (t, s) => { const d = t * L; return [Math.cos(lift) * d, Math.sin(lift) * d - .5 * d * d / L, s * .42]; }), TRS(0, 2.3, 0, 0, yaw, 0), '#ffffff', { upK: .6 })); }
      Gx.bananaT = tmerge(tr); Gx.bananaC = tmerge(lv); }
    // bamboo clump
    { const tr = [], cr = []; for (let k = 0; k < 9; k++) { const a = k * .7, lean = .1 + (k % 3) * .06; tr.push(tpart(new THREE.CylinderGeometry(.05, .07, 10, 6), TRS(Math.cos(a) * .4 + Math.sin(a) * lean * 5, 5, Math.sin(a) * .4 - Math.cos(a) * lean * 5, Math.sin(a) * lean, 0, -Math.cos(a) * lean), '#b8c45a')); }
      cards([[1.2, 8.5, .6, 1.6], [-1, 8.8, -.8, 1.7], [.2, 9.6, 1, 1.5], [-.4, 7.4, .2, 1.6]], 4, 1.6, '#e2f0a8', cr); Gx.bambooT = tmerge(tr); Gx.bambooC = tmerge(cr); }
    // tea hedge
    { const c = new THREE.BoxGeometry(5, .85, 1.25, 6, 1, 2), p = c.attributes.position, uv = c.attributes.uv;
      for (let i = 0; i < p.count; i++) { const x = p.getX(i), y = p.getY(i) + .425, z = p.getZ(i), rx = x / 2.5, rz = z / .625, b = 1 - .3 * Math.pow(Math.abs(rx), 8) - .35 * rz * rz * (y / .85), nn = vnoise(x * 1.9 + 7, z * 2.3 + y * 1.7) * .2 + Math.cos(x * 4.2) * .05; p.setXYZ(i, x * (1 + nn * .1), y * b + nn * (y > .1 ? .9 : 0), z * (1 - .22 * (y / .85)) + nn * .7 * Math.sign(z)); uv.setXY(i, x * .8, (z + y) * .8); }
      const ci = Array.from(c.index.array), bt = c.groups[3]; ci.splice(bt.start, bt.count); c.setIndex(ci); c.clearGroups();   // nobody sees the underside
      c.computeVertexNormals(); const pr = [tpart(c, null, '#ffffff')];
      for (let k = 0; k < 9; k++) pr.push(tpart(cardUV(new THREE.PlaneGeometry(1.15, .7), ...PLANTS.hedge), TRS((R() - .5) * 4.6, .72 + R() * .1, (R() - .5) * .9, 0, R() * 3.1, 0), '#ffffff', { center: [0, -1, 0], up: .5 })); Gx.tea = tmerge(pr.slice(0, 1)); Gx.teaTop = tmerge(pr.slice(1)); }
    // plants from the photo atlas: name → pixel box in the 2048×1024 sheet, width in metres, number of crossed cards
    for (const k in PLANTS) { const [x, y, w, h, m, c] = PLANTS[k], H = m * h / w, parts = []; for (let i = 0; i < c; i++) parts.push(tpart(cardUV(new THREE.PlaneGeometry(m, H), x, y, w, h), TRS(0, H * .49, 0, 0, i * Math.PI / c + .2, 0), '#ffffff', { center: [0, -H * .4, 0], up: .4 })); Gx[k] = tmerge(parts); }
    for (const [k, w, h, sway] of [['bushy', 1.81, 2.34, .012]]) { const parts = []; for (let i = 0; i < 3; i++) parts.push(tpart(new THREE.PlaneGeometry(w, h), TRS(0, h * .48, 0, 0, i * Math.PI / 3 + .2, 0), '#ffffff', { center: [0, -h * .3, 0], up: .4 })); Gx[k] = tmerge(parts); M[k] = leafMat(KIT.tex[k], sway, a2c); }
    return { M, Gx };
  }

  class Inst {
    constructor(geo, mat, cast) { this.geo = geo; this.mat = mat; this.cast = cast; this.ch = new Map(); }
    add(key, m, color) { let a = this.ch.get(key); if (!a) this.ch.set(key, a = []); a.push(m, color); }
    build(parent) {
      const c = new THREE.Color();
      for (const a of this.ch.values()) {
        const n = a.length / 2, im = new THREE.InstancedMesh(this.geo, this.mat, n);
        for (let i = 0; i < n; i++) { im.setMatrixAt(i, a[i * 2]); if (a[i * 2 + 1] != null) im.setColorAt(i, c.set(a[i * 2 + 1])); }
        im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
        im.computeBoundingSphere(); im.castShadow = this.cast; im.receiveShadow = true; parent.add(im);
      }
    }
  }

  /* ---------- the world: road queries, terrain, scenery ---------- */
  function buildWorld(S, quality) {
    const { n, CX, CZ } = S;
    const base = Math.min(...S.H) - 2;
    const CH = Float32Array.from(S.H, h => h - base);
    const TX = new Float32Array(n), TZ = new Float32Array(n), K = new Float32Array(n);
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1); let dx = CX[b] - CX[a], dz = CZ[b] - CZ[a]; const l = Math.hypot(dx, dz) || 1; TX[i] = dx / l; TZ[i] = dz / l; }
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - 4), b = Math.min(n - 1, i + 4); const h1 = Math.atan2(TX[a], TZ[a]), h2 = Math.atan2(TX[b], TZ[b]); let d = h2 - h1; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; K[i] = d / ((b - a) * 2); }
    // spatial hash for road segments
    const CELL = 24, segMap = new Map(), key = (i, j) => (i + 4096) * 8192 + (j + 4096);
    for (let i = 0; i < n - 1; i++) { const k = key(Math.floor((CX[i] + CX[i + 1]) / 2 / CELL), Math.floor((CZ[i] + CZ[i + 1]) / 2 / CELL)); let a = segMap.get(k); if (!a) segMap.set(k, a = []); a.push(i); }
    const cand = [];
    function near(x, z, r) {   // nearest point on the centreline within r; fills cand with all hits [i,t,d2]
      cand.length = 0; const rr = r + 2, c0 = Math.floor((x - rr) / CELL), c1 = Math.floor((x + rr) / CELL), d0 = Math.floor((z - rr) / CELL), d1 = Math.floor((z + rr) / CELL);
      let bi = -1, bt = 0, bd = r * r;
      for (let ci = c0; ci <= c1; ci++) for (let cj = d0; cj <= d1; cj++) {
        const a = segMap.get(key(ci, cj)); if (!a) continue;
        for (const i of a) {
          const ax = CX[i], az = CZ[i], dx = CX[i + 1] - ax, dz = CZ[i + 1] - az, L2 = dx * dx + dz * dz || 1;
          let t = ((x - ax) * dx + (z - az) * dz) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + dx * t, pz = az + dz * t, d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (d2 < r * r) { cand.push(i, t, d2); if (d2 < bd) { bd = d2; bi = i; bt = t; } }
        }
      }
      if (bi < 0) return null;
      const ax = CX[bi], az = CZ[bi], tx = CX[bi + 1] - ax, tz = CZ[bi + 1] - az, l = Math.hypot(tx, tz) || 1;
      const px = ax + tx * bt, pz = az + tz * bt, lat = ((x - px) * (tz / l) + (z - pz) * (-tx / l));
      return { i: bi, t: bt, dist: Math.sqrt(bd), lat, h: lerp(CH[bi], CH[bi + 1], bt) };
    }
    // DEM
    const dem = S.dem; let demOff = 0;
    const cr = (p0, p1, p2, p3, t) => .5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
    function demRaw(x, z) {
      const gx = (x - dem.x0) / dem.dx, gz = (z - dem.z0) / dem.dz, i = Math.floor(gx), j = Math.floor(gz), tx = gx - i, tz = gz - j, N = dem.n;
      const at = (a, b) => dem.v[clamp(b, 0, N - 1) * N + clamp(a, 0, N - 1)];
      return cr(cr(at(i - 1, j - 1), at(i, j - 1), at(i + 1, j - 1), at(i + 2, j - 1), tx), cr(at(i - 1, j), at(i, j), at(i + 1, j), at(i + 2, j), tx), cr(at(i - 1, j + 1), at(i, j + 1), at(i + 1, j + 1), at(i + 2, j + 1), tx), cr(at(i - 1, j + 2), at(i, j + 2), at(i + 1, j + 2), at(i + 2, j + 2), tx), tz);
    }
    const hAvg = CH.reduce((s, v) => s + v, 0) / n, relief = Math.max(...CH) - Math.min(...CH);
    if (dem) { let s = 0, c = 0; for (let i = 0; i < n; i += 10) { s += CH[i] + base - demRaw(CX[i], CZ[i]); c++; } demOff = s / c; }
    const demH = dem ? (x, z) => demRaw(x, z) + demOff - base : (x, z) => hAvg + fbm(x / 700, z / 700) * (relief * .6 + 30);
    const amp = clamp((hAvg + base) / 140, .5, 3);
    const detail = (x, z) => fbm(x / 110, z / 110) * 7 * amp + vnoise(x / 23, z / 23) * 1.3;
    const legs = [];
    function terrainH(x, z) {
      const q = near(x, z, 110);
      const far = demH(x, z) + detail(x, z);
      if (!q) return far;
      // nearest point per road "leg" (different stretches of the same road, e.g. both sides of a hairpin)
      legs.length = 0;
      for (let L = 0; L < 3; L++) {
        let b = -1, bd = 1e18; for (let k = 0; k < cand.length; k += 3) if (cand[k + 2] < bd && legs.every(l => Math.abs(l[0] - cand[k]) > 25)) { bd = cand[k + 2]; b = k; }
        if (b < 0) break; legs.push([cand[b], cand[b + 1], Math.sqrt(bd)]);
      }
      let sw = 0, sh = 0;
      for (const [i, t, d] of legs) { const h = lerp(CH[i], CH[i + 1], t) - .25 - .03 * Math.max(0, d - 5); const w = 1 / Math.pow(Math.max(d - 4, .05), 3); sw += w; sh += w * h; }
      return lerp(sh / sw, far, sstep(7, 108, q.dist));
    }
    function ground(x, z, out) {   // height + surface: 0 asphalt, 1 shoulder, 2 grass. Off the tarmac this is the drawn ground itself
      const q = near(x, z, 6.4), a = q ? q.dist : 9;
      if (a <= 3.5) { out.s = 0; return q.h; }
      if (a <= 5) { out.s = 1; return q.h - .2 * (a - 3.5) / 1.5; }
      out.s = 2; const g = W.gridH ? W.gridH(x, z) : terrainH(x, z);
      return a < 6.4 ? lerp(Math.max(q.h - .2, g), g, (a - 5) / 1.4) : g;
    }
    // where the ground drops away, per index and side (bit 1 = +lat, bit 2 = −lat); short gaps filled so the rail runs on
    const side = new Uint8Array(n);
    for (const [bit, sd] of [[1, 1], [2, -1]]) {
      const f = new Uint8Array(n);
      for (let i = 0; i < n; i++) { const lx = TZ[i] * sd, lz = -TX[i] * sd, dr = d => CH[i] - terrainH(CX[i] + lx * d, CZ[i] + lz * d); f[i] = dr(11) > 1.1 || dr(18) > 2.6 ? 1 : 0; }
      let a = -1; for (let i = 0; i < n; i++) if (f[i]) { if (a >= 0 && i - a < 14) for (let k = a; k < i; k++) f[k] = 1; a = i; }
      for (let i = 0; i < n;) { let j = i; while (j < n && f[j]) j++; if (j - i >= 6) for (let k = Math.max(0, i - 3); k < Math.min(n, j + 3); k++) side[k] |= bit; i = Math.max(j, i + 1); }
    }
    const W = { n, CX, CZ, CH, TX, TZ, K, near, terrainH, ground, side, base, demH, bbox: S.bbox };
    return W;
  }

  /* ---------- scene construction ---------- */
  const WX = {
    day:     { top: '#2a66b8', gnd: '#6f7a5a', sunEl: 47, sunAz: 150, sun: '#fff0d8', sunI: 4.4, hemiI: 1.5, env: 1.0, fog: '#b4c4d6', near: 160, far: 2600, sunU: 213, sky: [1.25, 1.25], disc: 1 },
    golden:  { top: '#6a76a8', gnd: '#6d5a48', sunEl: 15, sunAz: 235, sun: '#ff9f58', sunI: 4.8, hemiI: 1.7, env: 1.3, fog: '#c99f86', near: 150, far: 2600, sunU: 236, sky: [1.35, 1.2], disc: 1 },
    mist:    { top: '#b8c4cc', gnd: '#a9b2a8', sunEl: 45, sunAz: 120, sun: '#fff8ec', sunI: 1.6, hemiI: 1.5, env: .85, fog: '#cfd4d6', near: 15, far: 330, sunU: 216, sky: [1.1, 1.1], disc: 0 },
    monsoon: { top: '#7d8a96', gnd: '#59645f', sunEl: 38, sunAz: 160, sun: '#dfe8f0', sunI: 1.1, hemiI: 1.4, env: .95, fog: '#7f8b95', near: 30, far: 600, sunU: 216, sky: [1.05, 1.15], disc: 0 }
  };

  function buildScene(S, quality) {
    const q = quality, wx = WX[G.set.wx] || WX.day;
    scene = track(new THREE.Scene());
    const fogC = new THREE.Color(wx.fog);
    scene.fog = new THREE.Fog(fogC, wx.near, wx.far);
    W3 = buildWorld(S, q);
    const { n, CX, CZ, CH, TX, TZ, K, near, terrainH } = W3;
    const rnd = mulberry(n * 13 + S.st.k);

    // sky dome: photo sky, turned so its sun sits where the light comes from, melting into the fog at the horizon
    const sunDir = new THREE.Vector3().setFromSphericalCoords(1, rad(90 - wx.sunEl), rad(wx.sunAz));
    const skyMat = track(new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { t: { value: KIT.skyTex }, rot: { value: wx.sunU / 360 - Math.atan2(sunDir.z, sunDir.x) / (2 * Math.PI) - .5 }, fogC: { value: fogC }, sunDir: { value: sunDir }, sunCol: { value: new THREE.Color(wx.sun) }, k: { value: new THREE.Vector3(wx.sky[0], wx.sky[1], wx.disc) } },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position,1.); gl_Position = p.xyww; }',
      fragmentShader: 'uniform sampler2D t; uniform float rot; uniform vec3 fogC, sunDir, sunCol, k; varying vec3 vD; void main(){ vec3 d = normalize(vD); vec2 uv = vec2(atan(d.z, d.x) / 6.2831853 + .5 + rot, clamp(asin(clamp(d.y, -1., 1.)) / 1.5707963, .002, .998)); vec3 c = pow(texture2D(t, uv).rgb, vec3(k.y)) * k.x; float s = max(dot(d, sunDir), 0.); c += sunCol * k.z * (pow(s, 1500.) * 9. + pow(s, 24.) * .25); c = mix(fogC, c, smoothstep(-.01, .16, d.y)); gl_FragColor = vec4(c, 1.); \n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n}' }));
    skyMesh = new THREE.Mesh(track(new THREE.SphereGeometry(5000, 48, 24)), skyMat); skyMesh.frustumCulled = false; skyMesh.renderOrder = -1; scene.add(skyMesh);
    // environment map from the sky for car reflections
    { const pm = new THREE.PMREMGenerator(renderer); const envScene = new THREE.Scene(); const s2 = skyMesh.clone(); s2.scale.setScalar(.01); envScene.add(s2); const g = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshBasicMaterial({ color: new THREE.Color(wx.gnd).multiplyScalar(.6) })); g.rotation.x = -Math.PI / 2; g.position.y = -2; envScene.add(g); pmremRT = pm.fromScene(envScene, .04, .1, 1000); scene.environment = pmremRT.texture; scene.environmentIntensity = wx.env; pm.dispose(); g.geometry.dispose(); g.material.dispose(); }

    hemi = new THREE.HemisphereLight(new THREE.Color(wx.top).lerp(new THREE.Color('#ffffff'), .5), new THREE.Color('#6a7350'), wx.hemiI); scene.add(hemi);
    sun = new THREE.DirectionalLight(new THREE.Color(wx.sun), wx.sunI); sun.position.copy(sunDir).multiplyScalar(200);
    sun.castShadow = true; sun.shadow.mapSize.set(q.shadow, q.shadow); const sc = sun.shadow.camera; sc.left = -45; sc.right = 45; sc.top = 45; sc.bottom = -45; sc.near = 10; sc.far = 500; sun.shadow.bias = -.0004; sun.shadow.normalBias = .03;
    scene.add(sun); scene.add(sun.target); sun.userData.dir = sunDir;

    // ---------- textures ----------
    const wet = G.set.wx === 'monsoon';
    // ground tint over the photo grass: lush in the plains, deep green forest floor, bright tea country up high
    const cLow = new THREE.Color(1.05, 1.15, .9), cMid = new THREE.Color(.8, .98, .9), cHigh = new THREE.Color(1.1, 1.3, .95), tmp = new THREE.Color();
    function landTint(x, y, z) {
      const e = y + W3.base; if (e < 600) tmp.copy(cLow).lerp(cMid, sstep(150, 600, e)); else tmp.copy(cMid).lerp(cHigh, sstep(800, 1100, e));
      return tmp.multiplyScalar(1 + fbm(x / 60, z / 60) * .35);
    }

    // ---------- road, shoulders and ground ----------
    // One continuous ground surface: a coarse grid, with every cell near the road split into ~3 m cells.
    // Fine cells share the coarse edges exactly, so there is nothing to see through, and the car drives on this same surface.
    const roadMat = makeRoad(wet), landMat = makeLand(q.low, wet);
    {
      const bb = W3.bbox, spanX = bb.x1 - bb.x0, spanZ = bb.z1 - bb.z0, step = Math.max(q.terrainStep, Math.sqrt(spanX * spanZ / q.terrainVerts));
      const nx = Math.ceil(spanX / step) + 1, nz = Math.ceil(spanZ / step) + 1, F = Math.max(3, Math.round(step / 3)), W = F + 1;
      const pos = [], dist = [], idx = [], fine = new Map();
      const vert = (x, z, y) => { const qq = near(x, z, 60), d = qq ? qq.dist : 60; pos.push(x, y == null ? terrainH(x, z) : y, z); dist.push(d); return dist.length - 1; };
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) vert(bb.x0 + i * step, bb.z0 + j * step);
      const split = (i, j) => { const c = i >= 0 && j >= 0 && i < nx - 1 && j < nz - 1 && near(bb.x0 + (i + .5) * step, bb.z0 + (j + .5) * step, 30 + step * .72); return !!c; };
      const isF = new Uint8Array(nx * nz); for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) isF[j * nx + i] = split(i, j) ? 1 : 0;
      const shared = new Map(), at = (i, j) => i >= 0 && j >= 0 && i < nx - 1 && j < nz - 1 && isF[j * nx + i];
      for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
        const k = j * nx + i;
        if (!isF[k]) { idx.push(k, k + nx, k + 1, k + 1, k + nx, k + nx + 1); continue; }
        const cell = new Uint32Array(W * W), Y = v => pos[v * 3 + 1];
        for (let b = 0; b <= F; b++) for (let a = 0; a <= F; a++) {
          let v;
          if (a % F === 0 && b % F === 0) v = (j + b / F) * nx + i + a / F;
          else {
            const id = (j * F + b) * (nx * F + 1) + i * F + a; v = shared.get(id);
            if (v == null) {
              let y = null; const u = a / F, w = b / F;   // edge against a coarse neighbour: stay on its straight edge
              if (a === 0 && !at(i - 1, j)) y = lerp(Y(k), Y(k + nx), w); else if (a === F && !at(i + 1, j)) y = lerp(Y(k + 1), Y(k + nx + 1), w);
              else if (b === 0 && !at(i, j - 1)) y = lerp(Y(k), Y(k + 1), u); else if (b === F && !at(i, j + 1)) y = lerp(Y(k + nx), Y(k + nx + 1), u);
              v = vert(bb.x0 + (i + u) * step, bb.z0 + (j + w) * step, y);
              if (a % F === 0 || b % F === 0) shared.set(id, v);
            }
          }
          cell[b * W + a] = v;
        }
        fine.set(k, cell);
        for (let b = 0; b < F; b++) for (let a = 0; a < F; a++) { const p = b * W + a; idx.push(cell[p], cell[p + W], cell[p + 1], cell[p + 1], cell[p + W], cell[p + W + 1]); }
      }
      const tri = [0, 0, 0, 0, 0, 0];
      const locate = (x, z) => {   // triangle under a point → three vertices and their weights
        const u = clamp((x - bb.x0) / step, 0, nx - 1.001), v = clamp((z - bb.z0) / step, 0, nz - 1.001), i = Math.floor(u), j = Math.floor(v), k = j * nx + i, c = fine.get(k);
        let a = u - i, b = v - j, p, r, s, t;
        if (c) { a *= F; b *= F; const ia = Math.min(F - 1, Math.floor(a)), ib = Math.min(F - 1, Math.floor(b)), o = ib * W + ia; a -= ia; b -= ib; p = c[o]; r = c[o + 1]; s = c[o + W]; t = c[o + W + 1]; } else { p = k; r = k + 1; s = k + nx; t = k + nx + 1; }
        if (a + b < 1) { tri[0] = p; tri[1] = 1 - a - b; tri[2] = r; tri[3] = a; tri[4] = s; tri[5] = b; } else { tri[0] = t; tri[1] = a + b - 1; tri[2] = s; tri[3] = 1 - a; tri[4] = r; tri[5] = 1 - b; }
        return pos[tri[0] * 3 + 1] * tri[1] + pos[tri[2] * 3 + 1] * tri[3] + pos[tri[4] * 3 + 1] * tri[5];
      };
      // keep the ground just under the tarmac and shoulders
      for (let it = 0; it < 5; it++) for (let i = 0; i < n; i++) for (const o of [0, -2, 2, -3.6, 3.6, -5, 5]) {
        const y = CH[i] - (Math.abs(o) === 5 ? .26 : .12), over = locate(CX[i] + TZ[i] * o, CZ[i] - TX[i] * o) - y; if (over <= 0) continue;
        const w = over / (tri[1] ** 2 + tri[3] ** 2 + tri[5] ** 2); for (let s = 0; s < 6; s += 2) pos[tri[s] * 3 + 1] -= w * tri[s + 1];
      }
      W3.gridH = locate; W3.gridPos = pos;
      const mesh = (p, d, id) => {
        const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(id); g.computeVertexNormals();
        const c = new Float32Array(p.length), nn = g.attributes.normal;
        for (let i = 0; i < d.length; i++) { if (nn.getY(i) < .2) { const x = nn.getX(i) || 0, z = nn.getZ(i) || 0, l = Math.hypot(x, .5, z); nn.setXYZ(i, x / l, .5 / l, z / l); } const t = landTint(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]); c[i * 3] = t.r; c[i * 3 + 1] = t.g; c[i * 3 + 2] = t.b; }
        g.setAttribute('color', new THREE.BufferAttribute(c, 3)); g.setAttribute('aRoad', new THREE.Float32BufferAttribute(d, 1)); g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(d.length * 2), 2));
        const m = new THREE.Mesh(track(g), landMat); m.receiveShadow = true; scene.add(m); return m;
      };
      mesh(pos, dist, idx).name = 'land';
      // shoulders: from the tarmac's edge down into the ground
      const lips = [];   // [index, side, foot offset, foot height, sheer?]: sheer drops get a stone wall below
      const sp = [], sd = [], si = [], rp = [], ru = [], ri = [];
      for (let i = 0; i < n; i++) {
        const lx = TZ[i], lz = -TX[i], x = CX[i], z = CZ[i], h = CH[i], v = i * 2 / 12;
        rp.push(x - lx * 3.5, h + .02, z - lz * 3.5, x + lx * 3.5, h + .02, z + lz * 3.5); ru.push(1, v, 0, v);
        for (const s of [-1, 1]) {
          for (const [o, y] of [[3.45, .012], [5, -.2]]) { sp.push(x + lx * s * o, h + y, z + lz * s * o); sd.push(o); }
          // the outer lip always reaches the ground, however far down that is, and stops short of another level of the road
          let o = 6.4; while (o > 5.2 && near(x + lx * s * o, z + lz * s * o, 4.9)) o -= .2;
          const ex = x + lx * s * o, ez = z + lz * s * o, gy = locate(ex, ez) - .3, sheer = gy < h - 1.7;
          lips.push([i, s, o, gy, sheer]);
          if (sheer) sp.push(x + lx * s * 5.12, h - .5, z + lz * s * 5.12); else sp.push(ex, Math.min(h - 1, gy), ez);
          sd.push(5);
        }
        if (i === n - 1) continue;
        const a = i * 2, b = i * 6; ri.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        for (const k of [0, 1]) { const p = b + k, r = b + 3 + k; si.push(p, p + 1, p + 6, p + 1, p + 7, p + 6, r, r + 6, r + 1, r + 1, r + 6, r + 7); }
      }
      mesh(sp, sd, si).name = 'shoulder';
      W3.faces = lips.filter((f, k) => f[4] || (lips[k - 2] && lips[k - 2][4]) || (lips[k + 2] && lips[k + 2][4]));   // one step past each end, so the wall closes against the slope
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(ru, 2)); g.setIndex(ri); g.computeVertexNormals();
      const m = new THREE.Mesh(track(g), roadMat); m.receiveShadow = true; m.name = 'road'; scene.add(m);
    }
    const landH = W3.gridH;

    // ---------- distant mountains ring ----------
    {
      const cxm = (W3.bbox.x0 + W3.bbox.x1) / 2, czm = (W3.bbox.z0 + W3.bbox.z1) / 2, R0 = Math.max(W3.bbox.x1 - W3.bbox.x0, W3.bbox.z1 - W3.bbox.z0) / 2 + 600;
      const seg = 260, pos = [], col = [], idx = [], haze = new THREE.Color(wx.fog), c2 = new THREE.Color();
      const peakBase = clamp(relief(S) + 150, 200, 1100), RR = [-400, 300, 700, 1050, 1400, 1750, 2050, 2400, 2700], NR = RR.length;
      const hAt = (x, z, r) => { const e = sstep(-300, 2000, r) * (1 - sstep(2050, 2700, r) * .6), a = fbm(x / 900 + 10, z / 900 + 10), b = Math.abs(vnoise(x / 330 + 3, z / 330)); return -90 + (90 + peakBase * (.55 + a * .75) - b * peakBase * .22) * e; };
      for (let k = 0; k <= seg; k++) {
        const a = (k % seg) / seg * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
        RR.forEach((dr, m) => {
          const r = R0 + dr, x = ca * r, z = sa * r, y = hAt(x, z, dr), nx = y - hAt(x + 60, z, dr), nz = y - hAt(x, z + 60, dr), l = Math.hypot(nx, 60, nz), lit = clamp((nx * sunDir.x + 60 * sunDir.y + nz * sunDir.z) / l, 0, 1);
          pos.push(cxm + x, y, czm + z);
          c2.set('#2c4a2a').multiply(sun.color).multiplyScalar(.35 + lit * (wx.disc ? 1.7 : .8)).multiplyScalar(1 + fbm(x / 120, z / 120) * .5).lerp(haze, clamp(.25 + (r / wx.far) * .3, 0, wx.disc ? .8 : 1)); col.push(c2.r, c2.g, c2.b);
          if (k < seg && m < NR - 1) { const b = k * NR + m; idx.push(b, b + NR, b + 1, b + 1, b + NR, b + NR + 1); }
        });
      }
      const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3)); g.setIndex(idx);
      const m = new THREE.Mesh(track(g), track(new THREE.MeshBasicMaterial({ vertexColors: true, fog: false, side: THREE.DoubleSide }))); m.position.y = Math.min(...CH) - 30; scene.add(m);
    }
    // ---------- scenery ----------
    const GE = speciesGeos(), FK = foliageKit(q), FM = FK.M, FG = FK.Gx;
    const propMat = track(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .85, flatShading: true }));
    const rockMat = track(new THREE.MeshStandardMaterial({ map: KIT.rock.map, roughness: .95 })), forest = W3.forest = new Forest(q);
    const I = {}, blockG = tmerge([tpart(new THREE.BoxGeometry(1.6, .62, .38), TRS(0, .31, 0), '#ffffff')]), blockM = track(new THREE.MeshStandardMaterial({ map: KIT.tex.concrete, vertexColors: true, color: new THREE.Color(2.2, 2.2, 2.2), roughness: .9 }));
    const V = {   // species → [trunk Inst, crown Inst]
      banana: [new Inst(FG.bananaT, FM.bark, true), new Inst(FG.bananaC, FM.banana, true)],
      bamboo: [new Inst(FG.bambooT, FM.bark, true), new Inst(FG.bambooC, FM.bushy, true)],
    };
    I.rock = new Inst(KIT.rock.geo, rockMat, true); I.tea = new Inst(FG.tea, FM.tea, false); I.teaTop = new Inst(FG.teaTop, FM.plants, false);
    for (const k in PLANTS) I[k] = new Inst(FG[k], /^g\d|reed/.test(k) ? FM.grass : FM.plants, /hydrangea|blossom|azalea|hedge|sun/.test(k));
    I.bushy = new Inst(FG.bushy, FM.bushy, true); I.railPost = new Inst(track(new THREE.BoxGeometry(.09, 1.45, .12).translate(0, .72, 0)), track(new THREE.MeshStandardMaterial({ color: '#8d9296', metalness: .6, roughness: .5 })), true);

    I.pole = new Inst(GE.pole, propMat, true);
    I.block = new Inst(blockG, blockM, true); I.post = new Inst(GE.post, propMat, false);
    const colliders = [];          // [x, z, r]
    const walls = [];              // [x1,z1,x2,z2]
    const chunk = i => Math.floor(i / 150);
    const elevAt = i => CH[i] + W3.base;
    const okSpot = (x, z, minD) => { const qq = near(x, z, minD); return !qq; };
    const near2 = (i, sd) => near(CX[i] + TZ[i] * sd * 5.3, CZ[i] - TX[i] * sd * 5.3, 4.9);   // a rail here would stand on another stretch of the road
    const tc = new THREE.Color();
    const tint = (r, h, s, l) => tc.setHSL(h + (r() - .5) * .05, s, l + (r() - .5) * .14).getHex();
    const plant = (sp, ck, m, r) => { V[sp][0].add(ck, m, null); V[sp][1].add(ck, m, tint(r, .25, .25, .82)); };
    // cut side: where the hill rises beside the road and there is room for a retaining wall
    const WALL = 6.05, cut = new Uint8Array(n);
    const spill = (i, sd) => { for (let o = 5.3; o < 6.2; o += .25) for (let d = -1; d <= 1; d += .5) if (landH(CX[i] + TZ[i] * sd * o + TX[i] * d, CZ[i] - TX[i] * sd * o + TZ[i] * d) > CH[i] + .3) return true; return false; };
    for (const [bit, sd] of [[1, 1], [2, -1]]) {
      const f = new Uint8Array(n);
      for (let i = 0; i < n; i++) { const x = CX[i] + TZ[i] * sd * 7, z = CZ[i] - TX[i] * sd * 7, rise = landH(CX[i] + TZ[i] * sd * 9.5, CZ[i] - TX[i] * sd * 9.5) - CH[i]; f[i] = rise > 1.1 && !spill(i, sd) && !near(x, z, 6.5) && !(W3.side[i] & bit) && K[i] * sd < 1 / 11 && (i < S.iStart - 4 || i > S.iStart + 4) && (i < S.iEnd - 4 || i > S.iEnd + 4) ? 1 : 0; }
      for (let i = 0; i < n;) { let j = i; while (j < n && f[j]) j++; if (j - i >= 9) for (let k = i; k < j; k++) cut[k] |= bit; i = Math.max(j, i + 1); }
    }
    const steep = (x, z) => { const y = landH(x, z); return Math.max(Math.abs(landH(x + .8, z) - y), Math.abs(landH(x, z + .8) - y)) > .95; };   // nothing grows on a sheer face
    const minB = (i, sd) => cut[i] & (sd > 0 ? 1 : 2) ? 7.2 : 5.6;   // plants start behind the wall
    // houses with tiled roofs in the villages, and tin-roofed roadside shops all the way up
    const BG = buildingGeos(), bm = (map, o) => track(new THREE.MeshStandardMaterial(Object.assign({ map, vertexColors: true, roughness: .9 }, o)));
    const concM = bm(KIT.tex.concrete, { color: new THREE.Color(1.8, 1.8, 1.8) }), plasM = bm(KIT.tex.plaster), tinM = bm(KIT.tex.tin, { roughness: .6, metalness: .25 }), tileM = bm(KIT.tex.tiles), shopM = bm(KIT.tex.shop, { roughness: .7 });
    I.hWall = new Inst(BG.hWall, plasM, true); I.hTrim = new Inst(BG.hTrim, propMat, true); I.hRoof = new Inst(BG.hRoof, tileM, true);
    I.sWall = new Inst(BG.sWall, concM, true); I.sFront = new Inst(BG.sFront, shopM, false); I.sRoof = new Inst(BG.sRoof, tinM, true); I.sTrim = new Inst(BG.sTrim, propMat, true);
    const taken = [], free = (x, z, r) => taken.every(t => (t[0] - x) ** 2 + (t[1] - z) ** 2 > (t[2] + r) ** 2);
    const SIGNS = [['ചായക്കട', 'TEA · SNACKS', '#b71c1c'], ['STORES', 'COLD DRINKS · FRUITS', '#0d47a1'], ['TYRE WORKS', 'PUNCTURE · AIR', '#f9a825'], ['SPICES', 'CARDAMOM · PEPPER · TEA', '#1b5e20'], ['ഹോട്ടൽ', 'MEALS READY', '#4a148c']];
    let shopN = 0, lastShop = -200;
    for (let i = 14; i < n - 14; i += 6) {
      const e = elevAt(i), r = rnd(), pick = i - lastShop > 110 && r < .3 ? 'shop' : i % 30 < 6 && e < 700 && r < (e < 250 ? .75 : .45) ? 'house' : null; if (!pick) continue;
      for (const sd of rnd() < .5 ? [-1, 1] : [1, -1]) {
        const shop = pick === 'shop', d = shop ? 9.6 : 14 + rnd() * 7, lx = TZ[i] * sd, lz = -TX[i] * sd, x = CX[i] + lx * d, z = CZ[i] + lz * d, bit = sd > 0 ? 1 : 2;
        const hs = [[-3, -2.6], [3, -2.6], [-3, 2.6], [3, 2.6], [0, 0]].map(([a, b]) => landH(x + TX[i] * a + lx * b, z + TZ[i] * a + lz * b)), lo = Math.min(...hs), hi = Math.max(...hs);
        if (!okSpot(x, z, shop ? 9.2 : 10) || hi - lo > (shop ? 1.5 : 2.2) || Math.abs(K[i]) > 1 / 40 || (shop && ((cut[i] | W3.side[i]) & bit)) || !free(x, z, 5) || x < W3.bbox.x0 + 20) continue;
        const ck = chunk(i), yaw = Math.atan2(-lx, -lz), y = Math.max(hi - .15, shop ? CH[i] - .3 : -1e9), m = TRS(x, y, z, 0, yaw, 0, 1);
        if (shop) {
          I.sWall.add(ck, m, ['#ffffff', '#f3e3c0', '#cfe3ea'][(rnd() * 3) | 0]); I.sFront.add(ck, m, null); I.sRoof.add(ck, m, null); I.sTrim.add(ck, m, null);
          const [t1, t2, col] = SIGNS[shopN++ % SIGNS.length], tex = canvasTex(512, 96, (c, w, h) => { c.fillStyle = col; c.fillRect(0, 0, w, h); c.strokeStyle = 'rgba(255,255,255,.7)'; c.lineWidth = 4; c.strokeRect(5, 5, w - 10, h - 10); c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.font = '700 44px "Noto Sans Malayalam",system-ui,sans-serif'; c.fillText(t1, w * .3, h / 2 + 2, w * .5); c.font = '600 22px system-ui,sans-serif'; c.fillText(t2, w * .76, h / 2 + 2, w * .42); });
          const s = new THREE.Mesh(track(new THREE.PlaneGeometry(4.6, .86)), track(new THREE.MeshLambertMaterial({ map: tex }))); s.position.set(0, 3.05, 3.42); const gr = new THREE.Group(); gr.position.set(x, y, z); gr.rotation.y = yaw; gr.add(s); scene.add(gr); lastShop = i;
        } else { I.hWall.add(ck, m, ['#f5e6c8', '#bfe0f0', '#f3c4c0', '#d8efc0', '#fff0a0', '#ffffff'][(rnd() * 6) | 0]); I.hTrim.add(ck, m, null); I.hRoof.add(ck, m, ['#c8643c', '#b5532f', '#d07a50'][(rnd() * 3) | 0]); }
        taken.push([x, z, 5]); for (const a of [-1.8, 1.8]) colliders.push(x + TX[i] * a, z + TZ[i] * a, 2.5); break;
      }
    }
    const dens = q.veg;
    for (let i = 4; i < n - 4; i += 3) {
      const lx = TZ[i], lz = -TX[i], e = elevAt(i), ck = chunk(i);
      for (const sd of [-1, 1]) {
        for (const [d0, d1, p] of [[7, 18, .6], [18, 40, .55], [40, 80, .4], [80, 150, .25]]) {
          if (rnd() > p * dens) continue;
          const d = d0 + rnd() * (d1 - d0), al = (rnd() - .5) * 6, x = CX[i] + lx * sd * d + TX[i] * al, z = CZ[i] + lz * sd * d + TZ[i] * al;
          if (!okSpot(x, z, 7.6) || steep(x, z) || !free(x, z, 2.5)) continue;
          const y = landH(x, z) - .15, r = rnd(), big = rnd() < .5 ? 'ash' : 'oak';
          let sp;
          if (e < 260) sp = r < .5 ? 'palm' : r < .82 ? big : r < .95 ? 'banana' : 'rock';
          else if (e < 900) sp = r < .5 ? big : r < .64 ? 'tall' : r < .74 ? 'bamboo' : r < .86 ? 'palm' : r < .92 ? 'banana' : 'rock';
          else sp = r < .5 ? 'tall' : r < .84 ? big : 'rock';
          const s = sp === 'rock' ? .35 + rnd() * .75 : .75 + rnd() * .55;
          if (TREE_DIM[sp]) { forest.add(sp, ck, x, y, z, rnd() * 6.3, s, tint(rnd, .24, .3, .74)); if (d < 30) colliders.push(x, z, .4 * s + .1); continue; }
          const m = TRS(x, y, z, 0, rnd() * Math.PI * 2, 0, s);
          if (sp === 'rock') I.rock.add(ck, m, null); else plant(sp, ck, m, rnd);
          if (d < 30) colliders.push(x, z, sp === 'rock' ? s * 1.15 : sp === 'bamboo' ? .8 : .35 * s + .1);
        }
      }
      // tea hedges in rows on high-range slopes
      if (e > 880) {
        const rows = q.low ? 6 : 12;
        for (const sd of [-1, 1]) for (let rI = 0; rI < rows; rI++) {
          if (rnd() < .12) continue;
          const d = 8.2 + rI * 1.85, x = CX[i] + lx * sd * d, z = CZ[i] + lz * sd * d;
          if (!okSpot(x, z, 7.4) || steep(x, z) || !free(x, z, 3)) continue;
          const y = landH(x, z) - .1; const tm = TRS(x, y, z, 0, Math.atan2(TX[i], TZ[i]) + Math.PI / 2, 0, .95 + rnd() * .15, .9 + rnd() * .3, 1), tcl = tint(rnd, .24, .25, .8); I.tea.add(ck, tm, tcl); I.teaTop.add(ck, tm, tcl);
        }
      }
      // roadside shrubs — hibiscus and bougainvillea in the lowlands, lantana up the ghats
      for (const sd of [-1, 1]) {
        if (rnd() > .75 * dens) continue;
        const d = minB(i, sd) + .3 + rnd() * 6, x = CX[i] + lx * sd * d + TX[i] * (rnd() - .5) * 4, z = CZ[i] + lz * sd * d + TZ[i] * (rnd() - .5) * 4;
        if (!okSpot(x, z, minB(i, sd)) || steep(x, z) || !free(x, z, .8)) continue;
        const r = rnd();
        if (r < .16) { forest.add('bush', ck, x, landH(x, z) - .1, z, rnd() * 6.3, .6 + rnd() * .7, tint(rnd, .24, .3, .74)); continue; }
        if (r < .34) { I.bushy.add(ck, TRS(x, landH(x, z) - .05, z, 0, rnd() * 6.3, 0, .4 + rnd() * .5), tint(rnd, .25, .3, .7)); continue; }
        // clumps of one kind, the way they grow: hibiscus colours and hydrangea by the houses, ferns and wildflowers on the ghats
        const zone = vnoise(i / 23 + sd * 9, 4.2) * .5 + .5, set = e < 300 ? ['azalea', 'hedge', 'blossom', 'sun'] : e < 1000 ? ['bigfern', 'bracken', 'blossom', 'azalea', 'hedge'] : ['hydrangea', 'bigfern', 'bracken', 'blossom'], k = set[Math.min(set.length - 1, (zone * set.length + rnd() * .8) | 0)];
        const cN = k === 'hydrangea' || k === 'hedge' || k === 'azalea' ? 1 + (rnd() < .5) : 2 + (rnd() * 2 | 0);
        for (let c = 0; c < cN; c++) { const fx = x + (rnd() - .5) * 2.4, fz = z + (rnd() - .5) * 2.4; if (okSpot(fx, fz, minB(i, sd)) && !steep(fx, fz)) I[k].add(ck, TRS(fx, landH(fx, fz) - .05, fz, 0, rnd() * 6.3, 0, .65 + rnd() * .6), tint(rnd, .22, .1, .72)); }
      }
    }
    // grass tufts along both verges
    const gPer = q.low ? 3 : 5;
    for (let i = 2; i < n - 2; i++) for (const sd of [-1, 1]) for (let k = 0; k < gPer; k++) {
      if (rnd() > .8) continue;
      const lx = TZ[i], lz = -TX[i], d = Math.max(minB(i, sd) - .3, 5.15) + rnd() * rnd() * 16, x = CX[i] + lx * sd * d + TX[i] * (rnd() - .5) * 2, z = CZ[i] + lz * sd * d + TZ[i] * (rnd() - .5) * 2;
      if (!okSpot(x, z, Math.max(5.05, minB(i, sd) - .4)) || steep(x, z) || !free(x, z, .4)) continue;
      const gz = vnoise(i / 17 + sd * 31, d / 6) + rnd() * .5, k = rnd() < .1 ? (rnd() < .5 ? 'daisy' : 'yellow') : gz > .75 ? 'reed' : gz > .35 ? 'g2' : gz > .1 ? 'g1' : gz > -.2 ? 'g0' : rnd() < .5 ? 'g3' : 'g4';
      I[k].add(chunk(i), TRS(x, landH(x, z) - .05, z, 0, rnd() * 6.3, 0, .6 + rnd() * .6, .5 + rnd() * .6, .6 + rnd() * .6), tint(rnd, .22, .25, .5));
    }
    // forest cover over the hills, beyond the roadside band
    { const bb = W3.bbox, N0 = q.low ? 9000 : 16000;
      for (let k = 0; k < N0; k++) {
        const x = lerp(bb.x0 + 40, bb.x1 - 40, rnd()), z = lerp(bb.z0 + 40, bb.z1 - 40, rnd());
        if (!okSpot(x, z, 26)) continue;
        const y = landH(x, z) - .3, e = y + W3.base, f = fbm(x / 260, z / 260);
        if (rnd() < (f < 0 ? .75 : f < .15 ? .35 : 0)) continue;                         // clearings
        const cg = Math.floor(Math.atan2(z - CZ[n >> 1], x - CX[n >> 1]) * 3 + 20);
        if (e < 300 && rnd() < .45) forest.add('palm', 'f' + cg, x, y, z, rnd() * 6.3, .9 + rnd() * .5, tint(rnd, .24, .25, .75));
        else forest.add(['oak', 'ash', 'tall'][(rnd() * 3) | 0], 'f' + cg, x, y, z, rnd() * 6.3, .85 + rnd() * .75, tint(rnd, e > 900 ? .27 : .24, .3, .66));
      }
    }
    const wires = [];
    if (elevAt(0) < 700 || elevAt(n - 1) < 700) {
      let prev = null;
      for (let i = 6; i < n - 6; i += 18) {
        if (elevAt(i) > 700) { prev = null; continue; }
        const lx = TZ[i], lz = -TX[i], x = CX[i] + lx * 6.4, z = CZ[i] + lz * 6.4;
        if (!okSpot(x, z, 5.8) || !free(x, z, .5)) { prev = null; continue; }
        const y = landH(x, z) - .2; I.pole.add(chunk(i), TRS(x, y, z, 0, Math.atan2(TX[i], TZ[i]), 0, 1), null); colliders.push(x, z, .3);
        const top = [x, y + 8.6, z]; if (prev) { for (let k = 0; k < 4; k++) { const t0 = k / 4, t1 = (k + 1) / 4, sag = t => -Math.sin(t * Math.PI) * 1.1; wires.push(lerp(prev[0], top[0], t0), lerp(prev[1], top[1], t0) + sag(t0), lerp(prev[2], top[2], t0), lerp(prev[0], top[0], t1), lerp(prev[1], top[1], t1) + sag(t1), lerp(prev[2], top[2], t1)); } }
        prev = top;
      }
      if (wires.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(wires, 3)); scene.add(new THREE.LineSegments(track(g), track(new THREE.LineBasicMaterial({ color: '#222', transparent: true, opacity: .6 })))); }
    }
    // steel guard rail wherever the ground drops away beside the road; painted parapet blocks on the tight bends
    {
      const PR = [[0, .4], [.07, .47], [.07, .53], [0, .6], [.07, .67], [.07, .73], [0, .8]], M = PR.length, p = [], id = [];
      for (const [bit, sd] of [[1, 1], [2, -1]]) {
        let last = -9;
        for (let i = 3; i < n - 3; i++) {
          const ok = k => (W3.side[k] & bit) && !near2(k, sd);
          if (!ok(i)) continue;
          const lx = TZ[i] * sd, lz = -TX[i] * sd, x = CX[i] + lx * 5.3, z = CZ[i] + lz * 5.3, y = CH[i] - .24, tight = Math.abs(K[i]) > 1 / 38;
          for (const [o, h] of PR) p.push(x - lx * o, y + h, z - lz * o);
          if (last === i - 1) {
            const a = p.length / 3 - 2 * M; for (let k = 0; k < M - 1; k++) { const q0 = a + k, q1 = a + M + k; id.push(q0, q1, q0 + 1, q0 + 1, q1, q1 + 1); }
            walls.push(CX[i - 1] + TZ[i - 1] * sd * 5.3, CZ[i - 1] - TX[i - 1] * sd * 5.3, x, z);
          }
          const yaw = Math.atan2(TX[i], TZ[i]);
          if (tight) I.block.add(chunk(i), TRS(x + lx * .3, y - .15, z + lz * .3, 0, yaw + Math.PI / 2, 0, 1.12, 1, 1), i % 2 ? '#d9ad00' : '#1b1b1b');
          else if (i % 2) I.railPost.add(chunk(i), TRS(x + lx * .06, y - .7, z + lz * .06, 0, yaw, 0, 1), null);
          last = i;
        }
      }
      if (id.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(id); g.computeVertexNormals(); const m = new THREE.Mesh(track(g), track(new THREE.MeshStandardMaterial({ color: '#b9bdc0', metalness: .6, roughness: .4, flatShading: true, side: THREE.DoubleSide }))); m.castShadow = m.receiveShadow = true; m.name = 'rail'; scene.add(m); }
    }
    // stone retaining walls and a concrete drain where the hill rises beside the road
    {
      const wp = [], wu = [], wi = [], dp = [], du = [], di = [];
      for (const [bit, sd] of [[1, 1], [2, -1]]) {
        let last = -9, run = 0;
        for (let i = 3; i < n - 3; i++) {
          if (!(cut[i] & bit)) { run = 0; continue; }
          run++;
          let left = 0; while (left < 6 && i + left < n && (cut[i + left] & bit)) left++;
          const lx = TZ[i] * sd, lz = -TX[i] * sd, h = CH[i], at = o => [CX[i] + lx * o, CZ[i] + lz * o], rise = landH(...at(8.5)) - h, H = clamp(rise * .9 + .35, .7, 2.7) * Math.min(1, run / 5, left / 5) + .12, v = i * 2;
          let y = 0, py = null;
          for (const [o, yy] of [[WALL, -.9], [WALL + .28, H], [WALL + .75, H], [WALL + .85, -.9]]) { const [x, z] = at(o); y += py == null ? 0 : Math.hypot(o - WALL - .3, yy - py) > .6 ? Math.abs(yy - py) : .5; py = yy; wp.push(x, h + yy, z); wu.push(v / 3.2, y / 3.2); }
          for (const [o, yy] of [[5.05, -.15], [5.15, -.42], [5.75, -.42], [WALL + .1, -.1]]) { const [x, z] = at(o); dp.push(x, h + yy, z); du.push(v / 2.4, o / 2.4 + yy * .3); }
          if (last === i - 1) {
            for (const [p, id] of [[wp, wi], [dp, di]]) { const b = p.length / 3 - 8; for (let k = 0; k < 3; k++) { const a = b + k, c = b + 4 + k; if (sd > 0) id.push(a, a + 1, c, a + 1, c + 1, c); else id.push(a, c, a + 1, a + 1, c, c + 1); } }
            walls.push(CX[i - 1] + TZ[i - 1] * sd * (WALL - .15), CZ[i - 1] - TX[i - 1] * sd * (WALL - .15), ...at(WALL - .15));
          }
          last = i;
        }
      }
      // the same stonework holds up the road above a sheer drop
      const seen = new Map(); W3.faces.forEach(([i, sd, o, gy, sheer]) => {
        const lx = TZ[i] * sd, lz = -TX[i] * sd, h = CH[i], b = wp.length / 3; let y = 0, py = h - .1;
        // the face stands clear of any hillside that would poke through it
        const prof = [[4.95, h - .17], [5.12, h - .1]]; for (let k = 1; k <= 5; k++) { const oo = lerp(5.12, o, k / 5); let g = gy; for (const d of [-1, -.5, 0, .5, 1]) g = Math.max(g, landH(CX[i] + lx * oo + TX[i] * d, CZ[i] + lz * oo + TZ[i] * d) + (k < 5 ? .15 : -.3)); prof.push([oo, Math.min(h - .1, Math.max(lerp(h - .1, gy, k / 5), g))]); }
        for (const [oo, yy] of prof) { wp.push(CX[i] + lx * oo, yy, CZ[i] + lz * oo); y += Math.abs(yy - py); py = yy; wu.push(i * 2 / 3.2, y / 3.2); }
        if (sheer && (!(W3.side[i] & (sd > 0 ? 1 : 2)) || near2(i, sd))) {   // no room for a rail: painted blocks along the edge instead
          I.block.add(chunk(i), TRS(CX[i] + lx * 4.8, h - .2, CZ[i] + lz * 4.8, 0, Math.atan2(TX[i], TZ[i]) + Math.PI / 2, 0, 1.12, 1, 1), i % 2 ? '#d9ad00' : '#1b1b1b');
          if (i < n - 1) walls.push(CX[i] + lx * 4.8, CZ[i] + lz * 4.8, CX[i + 1] + TZ[i + 1] * sd * 4.8, CZ[i + 1] - TX[i + 1] * sd * 4.8);
        }
        const p = seen.get((i - 1) * 2 + (sd > 0 ? 1 : 0)); seen.set(i * 2 + (sd > 0 ? 1 : 0), b);
        if (p != null) for (let k = 0; k < 6; k++) { const a = p + k, c = b + k; if (sd > 0) wi.push(a, c, a + 1, a + 1, c, c + 1); else wi.push(a, a + 1, c, a + 1, c + 1, c); }
      });
      const strip2 = (p, u, id, mat, nm) => { if (!id.length) return; const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(u, 2)); g.setIndex(id); g.computeVertexNormals(); const m = new THREE.Mesh(track(g), mat); m.receiveShadow = m.castShadow = true; m.name = nm; scene.add(m); };
      strip2(wp, wu, wi, track(new THREE.MeshStandardMaterial({ map: KIT.tex.stones, normalMap: KIT.tex.stones_n, normalScale: new THREE.Vector2(1.4, 1.4), color: new THREE.Color(1.5, 1.4, 1.35), roughness: wet ? .6 : .95, side: THREE.DoubleSide })), 'stonewall');
      strip2(dp, du, di, track(new THREE.MeshStandardMaterial({ map: KIT.tex.concrete, color: new THREE.Color(1.5, 1.45, 1.35), roughness: wet ? .5 : .95, side: THREE.DoubleSide })), 'drain');
    }
    // chevrons on the outside of tight bends
    const chevTex = canvasTex(64, 80, (g, w, h) => { g.fillStyle = '#ffd400'; g.fillRect(0, 0, w, h); g.fillStyle = '#111'; g.beginPath(); g.moveTo(w * .62, h * .15); g.lineTo(w * .3, h * .5); g.lineTo(w * .62, h * .85); g.lineTo(w * .78, h * .85); g.lineTo(w * .46, h * .5); g.lineTo(w * .78, h * .15); g.closePath(); g.fill(); g.strokeStyle = '#111'; g.lineWidth = 4; g.strokeRect(2, 2, w - 4, h - 4); });
    const chevGeo = track(new THREE.PlaneGeometry(.7, .85)), chevL = new Inst(chevGeo, track(new THREE.MeshLambertMaterial({ map: chevTex, side: THREE.DoubleSide })), false), chevR = new Inst(chevGeo, track(new THREE.MeshLambertMaterial({ map: chevTex.clone(), side: THREE.DoubleSide })), false);
    chevR.mat.map.repeat.x = -1; chevR.mat.map.wrapS = THREE.RepeatWrapping; chevR.mat.map.needsUpdate = true; track(chevR.mat.map);
    for (let i = 4; i < n - 4; i += 6) {
      const k = K[i]; if (Math.abs(k) < 1 / 50) continue;
      const sd = k > 0 ? -1 : 1, lx = TZ[i], lz = -TX[i], x = CX[i] + lx * sd * 5.9, z = CZ[i] + lz * sd * 5.9, y = CH[i];
      if (!okSpot(x, z, 5.3)) continue;
      const yaw = Math.atan2(TX[i], TZ[i]) + Math.PI;
      (k > 0 ? chevL : chevR).add(chunk(i), TRS(x, y + 1.25, z, 0, yaw, 0, 1), null);
      I.post.add(chunk(i), TRS(x, y, z, 0, yaw, 0, 1), null); colliders.push(x, z, .15);
    }
    forest.build(scene, { T: { geo: FG.palmT, mat: FM.bark }, L: { geo: FG.palmC, mat: FM.palm } }); Object.values(I).forEach(it => it.build(scene)); Object.values(V).forEach(p => p.forEach(it => it.build(scene))); chevL.build(scene); chevR.build(scene);

    // ---------- signs: km stones, hairpin boards, start / finish gantries, barriers ----------
    const signMat = (tex) => track(new THREE.MeshLambertMaterial({ map: tex }));
    const addBoard = (i, sd, off, w, h, tex, hgt) => {
      const lx = TZ[i], lz = -TX[i], x = CX[i] + lx * sd * off, z = CZ[i] + lz * sd * off, y = CH[i];
      const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = Math.atan2(TX[i], TZ[i]) + Math.PI;
      const post = new THREE.Mesh(track(new THREE.BoxGeometry(.1, hgt, .1)), track(new THREE.MeshLambertMaterial({ color: '#9e9e9e' }))); post.position.y = hgt / 2; g.add(post);
      const b = new THREE.Mesh(track(new THREE.PlaneGeometry(w, h)), signMat(tex)); b.position.set(0, hgt + h / 2 - .1, .06); b.material.side = THREE.DoubleSide; g.add(b); b.castShadow = true;
      scene.add(g); colliders.push(x, z, .2);
    };
    S.hairIdx.forEach(hp => {
      const i = clamp(hp.i - 45, 3, n - 3);
      const tex = canvasTex(256, 160, (g, w, h) => { g.fillStyle = '#ffd400'; g.fillRect(0, 0, w, h); g.strokeStyle = '#111'; g.lineWidth = 8; g.strokeRect(6, 6, w - 12, h - 12); g.fillStyle = '#111'; g.textAlign = 'center'; g.font = '700 30px system-ui,sans-serif'; g.fillText('HAIRPIN BEND', w / 2, 52); g.font = '700 64px system-ui,sans-serif'; g.fillText(String(hp.num), w / 2, 124); });
      addBoard(i, 1, 6.2, 1.3, .8, tex, 1.4);
    });
    S.kms.forEach(km => {
      const i = clamp(km.i, 3, n - 3), lx = TZ[i], lz = -TX[i], x = CX[i] + lx * 5.6, z = CZ[i] + lz * 5.6;
      const tex = canvasTex(128, 160, (g, w, h) => { g.fillStyle = '#f4f4f0'; g.fillRect(0, 0, w, h); g.fillStyle = '#f2c400'; g.fillRect(0, 0, w, h * .38); g.fillStyle = '#111'; g.textAlign = 'center'; g.font = '700 26px system-ui,sans-serif'; g.fillText(G.opts.to.name.split(',')[0].slice(0, 9).toUpperCase(), w / 2, 40); g.font = '700 54px system-ui,sans-serif'; g.fillText(String(km.left), w / 2, 118); });
      const m = new THREE.Mesh(track(new THREE.BoxGeometry(.5, .75, .2)), [0, 1, 2, 3, 4, 5].map(k => k === 4 || k === 5 ? signMat(tex) : track(new THREE.MeshLambertMaterial({ color: '#f4f4f0' }))));
      m.position.set(x, CH[i] + .3, z); m.rotation.y = Math.atan2(TX[i], TZ[i]); m.castShadow = true; scene.add(m); colliders.push(x, z, .35);
    });
    const gantry = (i, text, col) => {
      const lx = TZ[i], lz = -TX[i], g = new THREE.Group(); g.position.set(CX[i], CH[i], CZ[i]); g.rotation.y = Math.atan2(TX[i], TZ[i]);
      const pm = track(new THREE.MeshStandardMaterial({ color: '#d7d7d7', roughness: .6, metalness: .3 }));
      for (const sd of [-1, 1]) { const p = new THREE.Mesh(track(new THREE.BoxGeometry(.35, 5.6, .35)), pm); p.position.set(sd * 6.3, 2.8, 0); p.castShadow = true; g.add(p); colliders.push(CX[i] + lx * sd * 6.3, CZ[i] + lz * sd * 6.3, .35); }
      const tex = canvasTex(1024, 128, (c, w, h) => { c.fillStyle = col; c.fillRect(0, 0, w, h); if (col === '#111') { for (let k = 0; k < 64; k++) { c.fillStyle = k % 2 ? '#fff' : '#111'; c.fillRect(k * 16, h - 18, 16, 9); c.fillStyle = k % 2 ? '#111' : '#fff'; c.fillRect(k * 16, h - 9, 16, 9); } } c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.font = '700 58px "Space Grotesk",system-ui,sans-serif'; c.fillText(text, w / 2, h / 2 - 6, w - 40); });
      const ban = new THREE.Mesh(track(new THREE.BoxGeometry(12.9, 1.2, .25)), [pm, pm, pm, pm, signMat(tex), signMat(tex)]); ban.position.y = 5.2; ban.castShadow = true; g.add(ban);
      scene.add(g);
    };
    gantry(S.iStart, 'STAGE START · ' + (S.st.ref || 'KERALA'), '#0b7a3e');
    gantry(S.iEnd, 'FINISH · ' + G.opts.to.name.split(',')[0].toUpperCase(), '#111');
    // barriers at both ends of the modelled road
    for (const i of [3, n - 4]) {
      const lx = TZ[i], lz = -TX[i];
      for (let k = -5; k <= 5; k++) { const x = CX[i] + lx * k * .9, z = CZ[i] + lz * k * .9; I.block.add('end' + i, TRS(x, CH[i], z, 0, Math.atan2(TX[i], TZ[i]) + Math.PI / 2, 0, .58, 1.4, 1), k % 2 ? '#e53935' : '#ffffff'); }
      walls.push(CX[i] - lx * 6, CZ[i] - lz * 6, CX[i] + lx * 6, CZ[i] + lz * 6);
    }
    const endB = new Inst(blockG, blockM, true); endB.ch = new Map([...I.block.ch].filter(([k]) => String(k).startsWith('end'))); endB.build(scene);

    // collider hashes
    const hashOf = (arr, stride, cell) => { const m = new Map(); for (let k = 0; k < arr.length; k += stride) { const x = stride === 3 ? arr[k] : (arr[k] + arr[k + 2]) / 2, z = stride === 3 ? arr[k + 1] : (arr[k + 1] + arr[k + 3]) / 2; const kk = (Math.floor(x / cell) + 4096) * 8192 + Math.floor(z / cell) + 4096; let a = m.get(kk); if (!a) m.set(kk, a = []); a.push(k); } return m; };
    W3.colliders = colliders; W3.walls = walls; W3.colHash = hashOf(colliders, 3, 8); W3.wallHash = hashOf(walls, 4, 8);
  }
  const relief = S => Math.max(...S.H) - Math.min(...S.H);

  /* ---------- the car: R34 from Fuji Drift by Diffusion Studio (MIT), see assets/drift/CREDITS.md ---------- */
  const AXLE = { x: .74, front: 1.28, rear: -1.38, r: .327 };
  function buildCar() {
    const g = new THREE.Group(), body = KIT.car; g.add(body); body.position.set(0, 0, -.05); body.rotation.y = Math.PI;   // the model faces −z
    const wet = G.set.wx === 'monsoon', dark = G.set.wx !== 'day';
    const std = o => track(new THREE.MeshStandardMaterial(o)), phy = o => track(new THREE.MeshPhysicalMaterial(o));
    const paint = phy({ color: G.set.paint, metalness: .55, roughness: .3, clearcoat: 1, clearcoatRoughness: wet ? .02 : .04, envMapIntensity: 1.9, vertexColors: true });
    const optics = KIT.optics, lamp = (col, k) => std({ map: optics, emissiveMap: optics, emissive: col, emissiveIntensity: k, roughness: .25 });
    const headM = lamp('#f4f8ff', dark ? 3.2 : 1.1), tailM = lamp('#ff3020', 1.2), ruby = lamp('#ff3020', dark ? 1.6 : .7);
    const swap = {
      'TV2 • Bayside blue': paint, 'Brake optics': tailM, 'Ruby optics': ruby, 'Clear optics': headM,
      'Smoked glass': phy({ color: '#04070a', roughness: .04, transparent: true, opacity: .62, clearcoat: 1, envMapIntensity: 1.5 }),
      'Headlamp glass': phy({ color: '#dfe8f0', roughness: .03, transparent: true, opacity: .14, clearcoat: 1, envMapIntensity: 1.4 })
    };
    const dress = o => o.traverse(m => { if (!m.isMesh) return; m.userData.mat = m.userData.mat || m.material; const nm = m.userData.mat.name, gl = /glass/i.test(nm); m.material = swap[nm] || m.userData.mat; m.castShadow = !gl; m.receiveShadow = !gl; });
    dress(body);
    // driver, on the right as in India
    const suit = { Body: std({ color: '#15181d', roughness: .8 }), Pearl: std({ color: '#f2f2ee', roughness: .25 }), Trim: std({ color: '#c62828', roughness: .4 }), Visor: std({ color: '#05070a', roughness: .1 }) };
    KIT.driver.traverse(m => { if (m.isMesh) { const k = Object.keys(suit).find(n => (m.name + m.parent.name).includes(n)); m.material = suit[k] || suit.Body; m.castShadow = false; } });
    KIT.driver.traverse(m => { if (m.isMesh && /Helmet/.test(m.name) && !m.userData.set) { m.userData.set = 1; m.position.add(new THREE.Vector3(.36, 1.122, .194)); } });   // the helmet is modelled around its own neck joint
    body.add(KIT.driver);
    const plateTex = canvasTex(512, 128, (c, w, h) => { c.fillStyle = '#fafafa'; c.fillRect(0, 0, w, h); c.strokeStyle = '#111'; c.lineWidth = 6; c.strokeRect(5, 5, w - 10, h - 10); c.fillStyle = '#1a3f8f'; c.fillRect(14, 14, 46, h - 28); c.fillStyle = '#fff'; c.font = '700 20px system-ui,sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('IND', 37, h - 34); c.fillStyle = '#111'; c.font = '700 74px system-ui,sans-serif'; c.fillText('KL 07 VBR', w / 2 + 26, h / 2 + 4); });
    const plM = std({ map: plateTex, roughness: .5 });
    for (const [y, z, r] of PLATES) { const p = new THREE.Mesh(track(new THREE.PlaneGeometry(.5, .125)), plM); p.position.set(0, y, z); p.rotation.y = r; g.add(p); }
    // contact shadow
    const shTex = canvasTex(128, 256, (c, w, h) => { const gr = c.createRadialGradient(w / 2, h / 2, 10, w / 2, h / 2, h / 2); gr.addColorStop(0, 'rgba(0,0,0,.85)'); gr.addColorStop(.55, 'rgba(0,0,0,.55)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); c.fillStyle = gr; c.fillRect(0, 0, w, h); });
    const shadow = new THREE.Mesh(track(new THREE.PlaneGeometry(2.4, 5.3)), track(new THREE.MeshBasicMaterial({ map: shTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 })));
    shadow.rotation.x = -Math.PI / 2; shadow.position.y = .03; shadow.renderOrder = 1; g.add(shadow);
    const wheels = [];
    for (const [sx, z, front] of [[1, AXLE.front, 1], [-1, AXLE.front, 1], [1, AXLE.rear, 0], [-1, AXLE.rear, 0]]) {
      const pivot = new THREE.Group(), spin = new THREE.Group(), side = new THREE.Group(), w = KIT.wheel.clone(), b = KIT.brake.clone();
      pivot.position.set(sx * AXLE.x, AXLE.r, z); g.add(pivot); pivot.add(side, spin); spin.add(w); side.add(b);
      for (const o of [w, b]) { o.rotation.y = Math.PI; if (sx < 0) o.scale.x = -1; dress(o); }   // the source parts belong to the left side
      wheels.push({ pivot, spin, front });
    }
    // exhaust flames: nitro, and a short pop on hard upshifts
    const flameM = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(.6, 1.4, 4), transparent: true, opacity: .9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    const flames = [];
    for (const [r, l] of [[.06, .9], [.035, .5]]) { const f = new THREE.Mesh(track(new THREE.ConeGeometry(r, l, 10).translate(0, l / 2, 0)), flameM); f.rotation.x = -Math.PI / 2; f.position.set(...EXHAUST); f.visible = false; g.add(f); flames.push(f); }
    scene.add(g);
    return { g, wheels, tailM, flames, flameM, paint, headM };
  }
  const PLATES = [[.62, -2.34, Math.PI], [.34, 2.3, 0]], EXHAUST = [.5, .28, -2.3];

  /* ---------- effects: smoke/dust particles, skid marks, rain ---------- */
  function buildFX(q) {
    const N = q.low ? 220 : 420;
    const pos = new Float32Array(N * 3), size = new Float32Array(N), alpha = new Float32Array(N), color = new Float32Array(N * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1)); geo.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1)); geo.setAttribute('aColor', new THREE.BufferAttribute(color, 3)); const seed = new Float32Array(N); geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    const mat = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: { uScale: { value: 600 }, t: { value: KIT.tex.smoke } },
      vertexShader: 'attribute float aSize; attribute float aAlpha; attribute vec3 aColor; attribute float aSeed; uniform float uScale; varying float vA, vS; varying vec3 vC; void main(){ vS = aSeed; vec4 mv = modelViewMatrix*vec4(position,1.); gl_Position = projectionMatrix*mv; gl_PointSize = aSize*uScale/max(.1,-mv.z); vA=aAlpha; vC=aColor; }',
      // each puff is one of four smoke photos, turned by its own angle; sparks (seed < 0) stay round
      fragmentShader: 'uniform sampler2D t; varying float vA, vS; varying vec3 vC; void main(){ vec2 c = gl_PointCoord - .5; float a; if (vS < 0.) a = smoothstep(.5, .05, length(c)); else { float r = vS * 25., s = sin(r), k = cos(r); vec2 p = mat2(k, s, -s, k) * c * .98; if (max(abs(p.x), abs(p.y)) > .49) discard; float q = floor(vS * 4.); a = texture2D(t, (p + .5 + vec2(mod(q, 2.), floor(q / 2.))) * .5).a * 1.5 * smoothstep(.5, .3, length(c)); } a *= vA; if (a < .01) discard; gl_FragColor = vec4(vC, min(a, 1.)); }' });
    const pts = new THREE.Points(track(geo), track(mat)); pts.frustumCulled = false; scene.add(pts);
    const P = []; for (let i = 0; i < N; i++) P.push({ life: 0 });
    // skid marks ring buffer
    const SK = q.low ? 900 : 1800, skP = new Float32Array(SK * 4 * 3), skC = new Float32Array(SK * 4 * 4), skI = [];
    for (let i = 0; i < SK; i++) { const b = i * 4; skI.push(b, b + 1, b + 2, b + 2, b + 1, b + 3); }
    const skGeo = new THREE.BufferGeometry(); skGeo.setAttribute('position', new THREE.BufferAttribute(skP, 3)); skGeo.setAttribute('color', new THREE.BufferAttribute(skC, 4)); skGeo.setIndex(skI);
    const skMesh = new THREE.Mesh(track(skGeo), track(new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 })));
    skMesh.frustumCulled = false; scene.add(skMesh);
    // rain
    let rain = null;
    if (G.set.wx === 'monsoon') {
      const RN = q.low ? 900 : 1800, rp = new Float32Array(RN * 6);
      const rg = new THREE.BufferGeometry(); rg.setAttribute('position', new THREE.BufferAttribute(rp, 3));
      rain = new THREE.LineSegments(track(rg), track(new THREE.LineBasicMaterial({ color: '#c8d4de', transparent: true, opacity: .45 }))); rain.frustumCulled = false; scene.add(rain);
      rain.userData.drops = Array.from({ length: RN }, () => [Math.random() * 60 - 30, Math.random() * 30, Math.random() * 60 - 30]);
    }
    return { pts, P, pos, size, alpha, color, seed, mat, sk: { P: skP, C: skC, geo: skGeo, n: SK, head: 0, last: [null, null] }, rain };
  }
  function emit(x, y, z, vx, vy, vz, sz, grow, life, col, a) {
    const P = fx.P; let p = null; for (let k = 0; k < 8; k++) { const c = P[(fx.cur = ((fx.cur || 0) + 1) % P.length)]; if (c.life <= 0) { p = c; break; } } if (!p) return;
    Object.assign(p, { x, y, z, vx, vy, vz, sz, grow, life, max: life, r: col[0], g: col[1], b: col[2], a, s: grow ? Math.random() * .999 : -1 });
  }
  function stepFX(dt, camPos) {
    const { P, pos, size, alpha, color, seed } = fx;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.life > 0) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt; p.vx *= .97; p.vz *= .97; p.vy *= .98; p.sz += p.grow * dt; }
      if (p.life > 0) { pos[i * 3] = p.x; pos[i * 3 + 1] = p.y; pos[i * 3 + 2] = p.z; size[i] = p.sz * (p.s < 0 ? 1 : 1.35); seed[i] = p.s; const t = p.life / p.max; alpha[i] = p.a * t * Math.min(1, (1 - t) * 8); color[i * 3] = p.r; color[i * 3 + 1] = p.g; color[i * 3 + 2] = p.b; }
      else alpha[i] = 0;
    }
    const at = fx.pts.geometry.attributes; at.position.needsUpdate = at.aSize.needsUpdate = at.aAlpha.needsUpdate = at.aColor.needsUpdate = at.aSeed.needsUpdate = true;
    if (fx.rain) {
      const r = fx.rain, d = r.userData.drops, a = r.geometry.attributes.position.array, sp = 26 * dt;
      for (let i = 0; i < d.length; i++) { const p = d[i]; p[1] -= sp; if (p[1] < -2) { p[1] = 28; p[0] = Math.random() * 60 - 30; p[2] = Math.random() * 60 - 30; } const x = camPos.x + p[0], y = camPos.y + p[1] - 6, z = camPos.z + p[2]; a[i * 6] = x; a[i * 6 + 1] = y; a[i * 6 + 2] = z; a[i * 6 + 3] = x + .05; a[i * 6 + 4] = y - .7; a[i * 6 + 5] = z + .05; }
      r.geometry.attributes.position.needsUpdate = true;
    }
  }
  function skid(w, x, y, z, lx, lz, on, strength) {
    const sk = fx.sk;
    if (!on) { sk.last[w] = null; return; }
    const hw = .12, cur = [x - lx * hw, y + .03, z - lz * hw, x + lx * hw, y + .03, z + lz * hw];
    const l = sk.last[w]; sk.last[w] = cur;
    if (!l) return;
    if ((l[0] - cur[0]) ** 2 + (l[2] - cur[2]) ** 2 < .04) { sk.last[w] = l; return; }
    const q = sk.head; sk.head = (sk.head + 1) % sk.n;
    sk.P.set(l, q * 12); sk.P.set(cur, q * 12 + 6);
    const a = clamp(strength, .25, .75); for (let k = 0; k < 4; k++) sk.C.set([.06, .06, .06, a], q * 16 + k * 4);
    sk.geo.attributes.position.needsUpdate = true; sk.geo.attributes.color.needsUpdate = true;
  }

  /* ======================================================== car physics */
  const SPEC = { m: 1260, Iz: 2150, a: 1.25, b: 1.35, h: .5, rw: .33, track: 1.58, gears: [3.3, 2.1, 1.55, 1.22, 1.0, .84], final: 3.9, idle: 900, red: 7600, up: 7100, down: 3000 };
  const torque = rpm => 430 * (.72 + .28 * Math.sin(Math.PI * clamp((rpm - 900) / 7200, 0, 1)));
  const C = {};
  function resetCar(i, lat) {
    const n = W3.n; i = clamp(i, 6, n - 8);
    const yaw = Math.atan2(W3.TX[i], W3.TZ[i]);
    Object.assign(C, { x: W3.CX[i] + W3.TZ[i] * lat, z: W3.CZ[i] - W3.TX[i] * lat, yaw, vx: 0, vz: 0, r: 0, y: W3.CH[i], vy: 0, onGround: true, gPrev: W3.CH[i],
      gear: 1, rpm: SPEC.idle, shiftT: 0, ax: 0, ay: 0, steer: 0, delta: 0, thr: 0, brk: 0, hb: 0, revT: 0, rev: false,
      drift: false, nitroT: 0, nitroCD: 0, nitroOn: false, nitroLatch: false, spin: 0, slipR: 0, slipF: 0, surf: 0, idx: i, wrongT: 0, pitch: 0, roll: 0, bodyP: 0, bodyR: 0, wheelA: 0,
      px: 0, pz: 0, py: 0, pyaw: yaw, hitT: 0, slideT: 0, speed: 0, u: 0, v: 0, beta: 0, offT: 0, stuckT: 0, helped: false, safe: null });
    C.px = C.x; C.pz = C.z; C.py = C.y; C.gPrev = C.y;
    fx && (fx.sk.last = [null, null]);
  }
  const gout = { s: 0 };
  function physStep(dt, inp) {
    const S = SPEC, g = 9.81, L = S.a + S.b;
    const sy = Math.sin(C.yaw), cy = Math.cos(C.yaw);
    const fxv = sy, fzv = cy, lxv = cy, lzv = -sy;
    let u = C.vx * fxv + C.vz * fzv, v = C.vx * lxv + C.vz * lzv;
    const speed = Math.hypot(C.vx, C.vz);
    // wheel ground heights
    const ax_ = C.x + fxv * S.a, az_ = C.z + fzv * S.a, bx_ = C.x - fxv * S.b, bz_ = C.z - fzv * S.b, ht = S.track / 2;
    const hFL = W3.ground(ax_ + lxv * ht, az_ + lzv * ht, gout), sFL = gout.s;
    const hFR = W3.ground(ax_ - lxv * ht, az_ - lzv * ht, gout), sFR = gout.s;
    const hRL = W3.ground(bx_ + lxv * ht, bz_ + lzv * ht, gout), sRL = gout.s;
    const hRR = W3.ground(bx_ - lxv * ht, bz_ - lzv * ht, gout), sRR = gout.s;
    const gy = (hFL + hFR + hRL + hRR) / 4;
    // a sheer bank (say, between two levels of a hairpin) is a wall, up or down: bump back to where the car was, don't hop onto it
    const spread = Math.max(hFL, hFR, hRL, hRR) - Math.min(hFL, hFR, hRL, hRR), moved = C.safe ? Math.hypot(C.x - C.safe[0], C.z - C.safe[1]) : 9;
    if (moved < 3 && (gy - C.gPrev > Math.max(.09, moved * .75) || (spread > 1.8 && spread > C.safe[3] + 1e-4))) {
      const v0 = Math.hypot(C.vx, C.vz); C.x = C.px = C.safe[0]; C.z = C.pz = C.safe[1]; C.yaw = C.pyaw = C.safe[2]; C.vx *= -.25; C.vz *= -.25; C.r *= -.2; C.speed = v0 * .25;
      if (v0 > 1) impact(v0, C.x + Math.sin(C.yaw) * 1.6, C.z + Math.cos(C.yaw) * 1.6); return;
    }
    C.safe = [C.x, C.z, C.yaw, spread];
    // lean with the ground, smoothly and never past what a car could stand on
    const pT = clamp(Math.atan2((hFL + hFR) / 2 - (hRL + hRR) / 2, L), -.5, .5), rT = clamp(Math.atan2((hFL + hRL) / 2 - (hFR + hRR) / 2, S.track), -.5, .5), kT = Math.min(1, dt * 14);
    C.pitch += (pT - C.pitch) * kT; C.roll += (rT - C.roll) * kT;
    // the car is on whatever at least two of its wheels are on
    const surf = Math.max(Math.min(sFL, sFR), Math.min(sFL, sRL), Math.min(sFL, sRR), Math.min(sFR, sRL), Math.min(sFR, sRR), Math.min(sRL, sRR)); C.surf = surf;
    // vertical: stay on the ground. A step up lifts the car but never throws it, so a crash or a bank can't launch it;
    // over a crest it may skip a few centimetres, and extra gravity brings it straight back
    const gvel = clamp((gy - C.gPrev) / dt, -30, Math.min(2, speed * .1)); C.gPrev = gy;
    if (C.onGround) C.vy = gvel;
    C.vy -= 28 * dt; C.y += C.vy * dt;
    if (C.y <= gy) { if (!C.onGround && C.vy < -5) landing(-C.vy); C.y = gy; C.vy = gvel; C.onGround = true; } else { C.y = Math.min(C.y, gy + .6); C.onGround = C.y - gy < .08; }
    const wet = G.set.wx === 'monsoon';
    const mu = (surf === 0 ? 1.16 : surf === 1 ? .98 : .66) * (wet ? (surf === 0 ? .78 : .85) : 1);
    // steering: speed sensitive, with room to countersteer a slide
    const beta = speed > 1.5 ? Math.atan2(v, Math.abs(u)) : 0;
    let target = inp.steer;
    const dmax = .58 / (1 + speed * speed / 520) + Math.min(.45, Math.abs(beta) * .9);
    // the front tyres give most of their grip in the first few degrees, so at speed the first half of the travel is made finer
    let delta = -Math.sign(target) * Math.pow(Math.abs(target), 1 + .6 * sstep(8, 26, speed) * (1 - Math.min(1, Math.abs(beta) * 5))) * dmax;
    if (G.set.assist && speed > 5 && u > 0) { const want = clamp(beta * .9, -.55, .55); const k = 1 - Math.min(1, Math.abs(target)) * .45; delta += want * k; }
    C.delta = lerp(C.delta, delta, Math.min(1, dt * 18));
    // gearbox and engine
    const wheelRpm = Math.abs(u) / S.rw * 60 / (2 * Math.PI);
    if (C.shiftT > 0) C.shiftT -= dt;
    let ratio = S.gears[C.gear - 1] * S.final;
    let rpm = wheelRpm * ratio;
    if (!C.rev && C.shiftT <= 0) {
      if (rpm > S.up && C.gear < 6 && inp.thr > .2) { C.gear++; C.shiftT = .11; if (inp.thr > .8) C.popT = .09; shiftSound(); }
      else if (rpm < S.down && C.gear > 1) { C.gear--; C.shiftT = .1; }
    }
    ratio = S.gears[C.gear - 1] * S.final; rpm = wheelRpm * ratio;
    // reverse when stopped holding brake
    if (inp.brk > .1 && u < .8 && inp.thr < .05) C.revT += dt; else if (inp.thr > .05 || u > 2) C.revT = 0;
    C.rev = C.revT > .35 && G.state !== 'finished';
    const clutchRpm = S.idle + inp.thr * 3200;
    if (C.gear === 1 && rpm < clutchRpm) rpm = lerp(rpm, clutchRpm, .85);
    const engRpm = clamp(rpm, S.idle, S.red + 200);
    C.rpm = lerp(C.rpm, clamp(engRpm + C.spin * 1800, S.idle, S.red + 200), Math.min(1, dt * 14));
    let drive = 0;
    if (C.rev) drive = u > -9 ? -inp.brk * 4200 : 0;
    else if (C.shiftT <= 0) drive = inp.thr * torque(engRpm) * ratio * .9 / S.rw * (engRpm > S.red ? 0 : 1);
    // drift assist: no accidental power-spins in a straight line or a grip corner; once a slide is started
    // (handbrake, flick, lift-off) power is available to hold it, tapering past ~35° so it doesn't swap ends
    // C.drift: the slide was asked for with DRIFT. Braking into a bend is not asking for one
    if (inp.hb) C.drift = true; else if (C.drift && !(C.slideT > 0)) C.drift = false;
    const calm = G.set.assist && !C.drift && (inp.brk > .1 || inp.thr < .2);
    if (inp.hb) C.slideT = .9; else if (Math.abs(beta) > .17 && !calm) C.slideT = Math.max(C.slideT || 0, .35); C.slideT = Math.max(0, (C.slideT || 0) - dt);
    if (G.set.assist && drive > 0) {
      if (Math.abs(beta) > .6) drive *= clamp(1 - (Math.abs(beta) - .6) * 2, .3, 1);
    }
    const engBrake = inp.thr < .05 && !C.rev ? Math.sign(u) * (C.rpm / S.red) * 1100 : 0;
    // loads with longitudinal transfer
    const W = S.m * g * Math.cos(C.pitch);
    let Fzf = W * S.b / L - S.m * C.ax * S.h / L, Fzr = W * S.a / L + S.m * C.ax * S.h / L;
    Fzf = Math.max(Fzf, W * .15); Fzr = Math.max(Fzr, W * .15);
    const Fmf = mu * Fzf, Fmr = mu * Fzr;
    // slip angles
    const ua = Math.max(Math.abs(u), 1.2), sg = u < -.5 ? -1 : 1;
    const af = Math.atan2(v + S.a * C.r, ua) - C.delta * sg, ar = Math.atan2(v - S.b * C.r, ua);
    // four-wheel drive: the front axle helps pull while the tyres grip, and lets go in a slide so the car still drifts
    const loose = C.slideT > 0 || inp.hb, dF = drive * (C.rev ? .4 : loose ? .08 : .42), dR = drive - dF;
    // traction control: use the grip that cornering leaves over, so full gas neither spins the wheels nor pushes wide
    const left = (F, m) => Math.sqrt(Math.max(.06, 1 - Math.min(1, Math.abs(F || 0) / m) ** 2)), tc = G.set.assist && !loose;
    // ABS: each axle brakes only up to the grip that steering doesn't need, so the wheels keep rolling and the car keeps turning
    const brakeF = C.rev ? 0 : inp.brk * 19000, abs = G.set.abs !== false, still = Math.min(1, Math.abs(u) / .3);
    const turn = Math.min(1, Math.max(Math.abs(C.delta) / .16, Math.abs(af) / .16)), slip = Math.min(1, Math.abs(ar) / .14);
    const bF = Math.min(brakeF * .62, Fmf * (abs ? lerp(.96, .5, turn) : .97)), bR = Math.min(brakeF * .38, Fmr * (abs ? lerp(.86, .2, Math.max(slip, turn * (calm ? .95 : .6))) : .97));
    C.abs = abs && !C.rev && speed > 2 && brakeF > 0 && (brakeF * .62 > bF + 1 || brakeF * .38 > bR + 1);
    let Fxf = -Math.sign(u) * bF * still + (tc ? Math.min(dF, Fmf * .92 * left(C.Fyf, Fmf)) : clamp(dF, -Fmf * .9, Fmf * .9));
    let req = (tc && dR > 0 ? Math.min(dR, Fmr * .96 * left(C.Fyr, Fmr)) : dR) - engBrake - Math.sign(u) * bR * still;
    if (inp.hb && Math.abs(u) > .5) req = -Math.sign(u) * Fmr * .8;
    let Fxr = req; C.spin = 0;
    if (Math.abs(req) > Fmr) { C.spin = inp.hb ? 0 : clamp((Math.abs(req) - Fmr) / Fmr, 0, 1); Fxr = Math.sign(req) * Fmr * (.95 - C.spin * .1); }
    // lateral tyre forces
    let Fyf = -Fmf * Math.sin(1.35 * Math.atan(10.5 * af)), Fyr = -Fmr * Math.sin(1.35 * Math.atan(12.5 * ar));
    const capF = Math.sqrt(Math.max(0, Fmf * Fmf - Fxf * Fxf)), capR = Fmr * Math.sqrt(Math.max(0, 1 - (Fxr / Fmr) ** 2 * .72)) * (inp.hb ? .55 : 1);
    Fyf = clamp(Fyf, -Math.max(capF, Fmf * .2), Math.max(capF, Fmf * .2)); Fyr = clamp(Fyr, -Math.max(capR, Fmr * .18), Math.max(capR, Fmr * .18));
    C.Fyf = Fyf; C.Fyr = Fyr; C.slipF = Math.abs(af); C.slipR = Math.abs(ar);
    if (!C.onGround) { Fxf = Fxr = Fyf = Fyr = 0; }
    // nitro
    if (inp.nitro && !C.nitroLatch && C.nitroCD <= 0 && !C.nitroOn && !inp.brk) { C.nitroOn = true; C.nitroT = 2; C.nitroLatch = true; nitroSound(); }
    if (!inp.nitro) C.nitroLatch = false;
    if (C.nitroOn) { C.nitroT -= dt; if (C.nitroT <= 0 || !inp.nitro || inp.brk > .1) { C.nitroOn = false; C.nitroCD = 5; } }
    else if (C.nitroCD > 0) C.nitroCD -= dt;
    const nitroF = C.nitroOn && C.onGround ? 5200 : 0;
    // resistances
    const roll = surf === 0 ? 14 : surf === 1 ? 45 : 110;
    const bog = surf === 2 ? Math.sign(u) * S.m * clamp((Math.abs(u) - GRASS_TOP) * 1.1, 0, 7) : 0;   // soft ground: about 40 km/h is all it gives
    const drag = .42 * u * Math.abs(u) + roll * u + bog;
    const slope = S.m * g * Math.sin(C.pitch);
    const cd = Math.cos(C.delta), sd = Math.sin(C.delta);
    const Fx = Fxr + Fxf * cd - Fyf * sd - drag - slope + nitroF;
    const Fy = Fyr + Fyf * cd + Fxf * sd - (surf === 2 ? v * 180 : 0) - S.m * g * Math.sin(C.roll);
    let keep = 0, Mz = S.a * (Fyf * cd + Fxf * sd) - S.b * Fyr - C.r * (G.set.assist ? 1400 : 500) * Math.min(1, speed / 8);
    // stability control: unless a drift was asked for, hold the car to the turn the front wheels ask for
    if (G.set.assist && C.onGround && !C.drift && speed > 5 && u > 3 && (calm || !(C.slideT > 0))) {
      const rT = clamp(u * C.delta / (L + .0035 * u * u), -mu * g * .92 / speed, mu * g * .92 / speed);
      Mz += S.Iz * clamp((calm ? 9 : 5) * (rT - C.r) + (calm ? 10 : 3) * (Math.abs(beta) > .07 ? beta - Math.sign(beta) * .07 : 0), -7, 7);
    }
    // drift assist: while sliding on power, the steering sets the slide angle (full lock ≈ 32°, centred = straighten up).
    // A spring-damper on the angle does it, so a held key holds a drift and letting go ends it.
    if (G.set.assist && C.onGround && C.slideT > 0 && u > 4 && surf < 2 && (inp.thr > .2 || inp.hb)) {
      const pathRate = Fy * Math.cos(beta) / S.m / Math.max(speed, 5), k = Math.min(1, speed / 9);
      Mz += k * S.Iz * clamp(26 * (beta - inp.steer * .56) - 8 * (C.r - pathRate), -9, 9);
      // scrubbing a real slide at hairpin speed would bog the car down, so power gives some of that momentum back
      keep = S.m * 2.6 * inp.thr * clamp(Math.abs(beta) / .45, 0, 1) * clamp((9.5 - speed) / 3, 0, 1) / Math.max(speed, 3);
    }
    C.ax = lerp(C.ax, Fx / S.m, .2); C.ay = Fy / S.m;
    // no v·r / u·r terms here: velocity is kept in world axes and re-projected every step, so adding them would count the rotation twice
    u += (Fx + keep * u) / S.m * dt; v += (Fy + keep * v) / S.m * dt; C.r += Mz / S.Iz * dt;
    if (!C.onGround) C.r *= .995;
    if (speed < .6 && inp.thr < .05 && !C.rev) { u *= .9; v *= .8; C.r *= .8; if (speed < .15) { u = v = C.r = 0; } }
    if (Math.abs(u) < 3) { C.r *= .985; v *= .97; }
    C.vx = u * fxv + v * lxv; C.vz = u * fzv + v * lzv;
    C.px = C.x; C.pz = C.z; C.py = C.y; C.pyaw = C.yaw;
    C.x += C.vx * dt; C.z += C.vz * dt; C.yaw += C.r * dt;
    C.wheelA += u / AXLE.r * dt;
    // a steep bank stops the car like a wall would, instead of letting it drive up the hillside
    if (surf === 2) {
      const gu = Math.tan(C.pitch), gv = Math.tan(C.roll), gm = Math.hypot(gu, gv);
      if (gm > .38) { const ux = (fxv * gu + lxv * gv) / gm, uz = (fzv * gu + lzv * gv) / gm, up = C.vx * ux + C.vz * uz; if (up > 0) { const k = up * Math.min(1, dt * 14 * (gm - .38) / .15); C.vx -= ux * k; C.vz -= uz * k; } }
    }
    collide();
    // keep inside the world
    const bb = W3.bbox; if (C.x < bb.x0 + 60 || C.x > bb.x1 - 60 || C.z < bb.z0 + 60 || C.z > bb.z1 - 60) { C.x = clamp(C.x, bb.x0 + 60, bb.x1 - 60); C.z = clamp(C.z, bb.z0 + 60, bb.z1 - 60); C.vx *= -.3; C.vz *= -.3; }
    C.beta = beta; C.u = u; C.v = v; C.speed = Math.hypot(C.vx, C.vz);
  }
  function collide() {
    const S = SPEC, sy = Math.sin(C.yaw), cy = Math.cos(C.yaw);
    for (const off of [1.45, 0, -1.45]) {
      const px = C.x + sy * off, pz = C.z + cy * off, rr = .92;
      const test = (nx, nz, pen) => {
        if (pen <= 0) return;
        C.x += nx * pen; C.z += nz * pen;
        const rx = px - C.x, rz = pz - C.z;
        const vpx = C.vx + C.r * rz, vpz = C.vz - C.r * rx, vn = vpx * nx + vpz * nz;
        if (vn >= 0) return;
        const cr = rz * nx - rx * nz, J = -(1.3) * vn / (1 / S.m + cr * cr / S.Iz);
        C.vx += J * nx / S.m; C.vz += J * nz / S.m; C.r += J * cr / S.Iz;
        const tx = -nz, tz = nx, vt = vpx * tx + vpz * tz, ct = rz * tx - rx * tz, Jt = clamp(-vt / (1 / S.m + ct * ct / S.Iz), -.35 * J, .35 * J);
        C.vx += Jt * tx / S.m; C.vz += Jt * tz / S.m; C.r += Jt * ct / S.Iz;
        impact(-vn, px, pz);
      };
      const cx0 = Math.floor((px - 3) / 8), cx1 = Math.floor((px + 3) / 8), cz0 = Math.floor((pz - 3) / 8), cz1 = Math.floor((pz + 3) / 8);
      for (let i = cx0; i <= cx1; i++) for (let j = cz0; j <= cz1; j++) {
        const kk = (i + 4096) * 8192 + j + 4096;
        const ca = W3.colHash.get(kk); if (ca) for (const k of ca) { const ox = W3.colliders[k], oz = W3.colliders[k + 1], or = W3.colliders[k + 2]; const dx = px - ox, dz = pz - oz, d = Math.hypot(dx, dz); if (d < rr + or && d > 1e-4) test(dx / d, dz / d, rr + or - d); }
        const wa = W3.wallHash.get(kk); if (wa) for (const k of wa) {
          const x1 = W3.walls[k], z1 = W3.walls[k + 1], x2 = W3.walls[k + 2], z2 = W3.walls[k + 3], dx = x2 - x1, dz = z2 - z1, L2 = dx * dx + dz * dz || 1;
          const t = clamp(((px - x1) * dx + (pz - z1) * dz) / L2, 0, 1), qx = x1 + dx * t, qz = z1 + dz * t, ex = px - qx, ez = pz - qz, d = Math.hypot(ex, ez);
          if (d < rr && d > 1e-4) test(ex / d, ez / d, rr - d);
        }
      }
    }
  }

  /* ============================================================ input */
  let gpPrev = [];
  function readInput(dt) {
    let steerT = (keys.right ? 1 : 0) - (keys.left ? 1 : 0), thr = keys.up ? 1 : 0, brk = keys.down ? 1 : 0, hb = keys.hb ? 1 : 0, nitro = keys.nitro ? 1 : 0, analog = false;
    if (Math.abs(touchIn.steer) > .01) { steerT = touchIn.steer; analog = true; }
    thr = Math.max(thr, touchIn.gas); brk = Math.max(brk, touchIn.brake); hb = Math.max(hb, touchIn.hb); nitro = Math.max(nitro, touchIn.nitro);
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let gp = null; for (const p of pads) if (p && p.connected) { gp = p; break; }
    if (gp) {
      const ax = gp.axes[0] || 0; if (Math.abs(ax) > .1) { steerT = Math.sign(ax) * (Math.abs(ax) - .1) / .9; analog = true; }
      const bv = i => gp.buttons[i] ? (gp.buttons[i].value || (gp.buttons[i].pressed ? 1 : 0)) : 0;
      thr = Math.max(thr, bv(7)); brk = Math.max(brk, bv(6)); hb = Math.max(hb, bv(0) > .5 ? 1 : 0); nitro = Math.max(nitro, bv(5) > .5 ? 1 : 0);
      const pr = i => bv(i) > .5 && !gpPrev[i];
      if (pr(3)) cycleCam(); if (pr(9)) togglePause(); if (pr(1) && G.state === 'drive') recover();
      gpPrev = gp.buttons.map(b => b.pressed);
    }
    if (G.set.steer === 'tilt' && tilt != null && touchDevice) { steerT = clamp(tilt / 22, -1, 1); analog = true; }
    if (G.set.autogas && brk < .1 && !hb) thr = Math.max(thr, 1);
    if (analog) C.steer += (steerT - C.steer) * Math.min(1, dt * 16);
    else { const rate = steerT === 0 ? 7 : Math.sign(steerT) !== Math.sign(C.steer) && C.steer !== 0 ? 9 : 3.8; C.steer += clamp(steerT - C.steer, -rate * dt, rate * dt); }
    C.thr += clamp(thr - C.thr, -8 * dt, 6 * dt); C.brk = brk;
    return { steer: C.steer, thr: C.thr, brk, hb, nitro };
  }
  const KEY = { ArrowLeft: 'left', a: 'left', ArrowRight: 'right', d: 'right', ArrowUp: 'up', w: 'up', ArrowDown: 'down', s: 'down', ' ': 'hb', Shift: 'nitro' };
  function onKey(e) {
    if (!root || root.hidden) return;
    const down = e.type === 'keydown', k = e.key.length === 1 ? e.key.toLowerCase() : e.key, inScreen = !els.screen.hidden;
    if (KEY[k] && !inScreen) { keys[KEY[k]] = down; e.preventDefault(); }
    // a key still held from driving (handbrake over the line) must not press the button that just got focus
    if (down && inScreen && (k === ' ' || k === 'Enter') && (e.repeat || performance.now() - screenT < 500)) { e.preventDefault(); e.stopPropagation(); return; }
    if (down && !e.repeat) {
      if (k === 'Escape') { e.preventDefault(); if (G.state === 'drive' || G.state === 'paused' || G.state === 'countdown') togglePause(); else exit(); }
      else if (k === 'p' && (!inScreen || G.state === 'paused')) togglePause();
      else if (k === 'n') toggleMute();
      else if (k === 'c' && !inScreen) cycleCam();
      else if (k === 'h' && !inScreen) root.classList.toggle('nohud');
      else if (k === 'r' && !inScreen && G.state === 'drive') recover();
      else if (k === 't' && !inScreen && G.state === 'drive') begin();
      else if (k === 'Enter' && G.state === 'garage' && !(document.activeElement && document.activeElement.closest('.screen button, .screen summary, .btns button'))) { e.preventDefault(); startStage(); }
      else if (k === 'Tab' && inScreen) { const f = Array.from(root.querySelectorAll('.screen button, .screen summary, .btns button')).filter(b => b.offsetParent); const i = f.indexOf(document.activeElement); e.preventDefault(); (f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length] || f[0]).focus(); }
    }
    e.stopPropagation();
  }
  addEventListener('keydown', onKey, true); addEventListener('keyup', onKey, true);
  addEventListener('blur', () => { if (root && !root.hidden) togglePause(true); });
  function cycleCam() { const order = ['chase', 'near', 'hood']; G.set.cam = order[(order.indexOf(G.set.cam) + 1) % order.length]; save(); if (G.state === 'drive') toast({ chase: 'Chase camera', near: 'Close chase', hood: 'Bonnet camera' }[G.set.cam]); }
  // mistakes cost time, so crashing is never the quick way down
  function penalty(s, why) { G.t += s; G.pen += s; toast(`${why} · +${s} s`, 'bad'); }
  function recover() {   // back on the tarmac, rolling, at the cost of the combo
    const i = Math.max(6, C.idx - 3), cd = Math.max(C.nitroCD, C.nitroOn ? 5 : 0); resetCar(i, 1.75);
    C.nitroCD = cd; C.vx = W3.TX[i] * 6; C.vz = W3.TZ[i] * 6; C.speed = C.u = 6; cam.init = false;
    breakCombo(true); if (G.state === 'drive') { G.resets++; penalty(3, 'Back on the road'); }
  }
  const resetHint = touchDevice ? 'Tap ↺ to get back on the road' : 'Press R to get back on the road';
  function helpIfStuck(dt, inp) {
    if (C.speed < 1.2 && (inp.thr > .3 || inp.brk > .3)) C.stuckT += dt; else if (C.speed > 3) C.stuckT = 0;
    if (C.surf === 2) C.offT += dt; else { C.offT = 0; C.helped = false; }
    if (C.offT > .6 && SC.pend > 0) breakCombo(true);
    if (C.offT > 1.5 && !C.helped) { C.helped = true; toast(resetHint, 'bad'); }
    if (C.stuckT > 1.6 || C.offT > 5) recover();
  }

  /* ============================================================ ghost
     Your best run on each stage, replayed as a see-through car. Before there is one, a car at bronze pace drives the centreline. */
  const GH = { rec: [], run: null, at: null, k: 0, obj: null, own: false };
  const GW = 6;   // numbers per sample: time, x, z, y (cm / hundredths of a second), heading (mrad), road index
  const ghostKey = () => bestKey().replace('d3-best', 'd3-ghost');
  function buildGhost() {
    const g = new THREE.Group(); g.visible = false; scene.add(g); GH.obj = g;
    // the car's own shell, drawn once into depth only and then once in light blue, so you see its surface and not its insides
    const depth = track(new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true })), body = new THREE.Group(); body.rotation.y = Math.PI; body.position.z = -.05; g.add(body);
    GH.fill = track(new THREE.MeshStandardMaterial({ color: '#0a4a66', emissive: '#1fb4ff', emissiveIntensity: .55, roughness: .35, metalness: .2, transparent: true }));
    KIT.car.updateMatrixWorld(true); const inv = new THREE.Matrix4().copy(KIT.car.matrixWorld).invert();
    KIT.car.traverse(m => {
      if (!m.isMesh || m.userData.mat && !/Bayside|Smoked glass/.test(m.userData.mat.name)) return;
      for (const [mat, ro] of [[depth, 5], [GH.fill, 6]]) { const c = new THREE.Mesh(m.geometry, mat); c.matrixAutoUpdate = false; c.matrix.multiplyMatrices(inv, m.matrixWorld); c.renderOrder = ro; body.add(c); }
    });
  }
  function paceRun(total) {   // the medal's own speed profile, from the start line lights to the finish
    const a = G.S.iStart - 14, v = speedProfile(a, G.S.iEnd), out = []; let sum = 0; for (const x of v) sum += 2 / Math.max(x, 3);
    let t = 0; for (let i = 0; i < v.length; i++) { const j = a + i; if (i % 3 === 0 || i === v.length - 1) out.push(Math.round(t * 100), ...[W3.CX[j] + W3.TZ[j] * 1.75, W3.CZ[j] - W3.TX[j] * 1.75, W3.CH[j]].map(q => Math.round(q * 100)), Math.round(Math.atan2(W3.TX[j], W3.TZ[j]) * 1000), j); t += 2 / Math.max(v[i], 3) * total / sum; }
    return out;
  }
  function loadGhost() {
    const o = store.get(ghostKey(), null); GH.own = !!(o && o.n === W3.n && o.d && o.d.length > GW * 4);
    GH.run = GH.own ? o.d : paceRun(G.tg.time[2]); GH.rec = []; GH.k = 0;
    // when the ghost first reached each point of the road, for the live gap
    GH.at = new Float32Array(W3.n).fill(-1); let hi = -1;
    for (let k = 0; k < GH.run.length; k += GW) { const i = GH.run[k + 5], t = GH.run[k] / 100; if (i <= hi) continue; const t0 = hi < 0 ? t : GH.at[hi]; for (let j = Math.max(0, hi < 0 ? i : hi + 1); j <= i; j++) GH.at[j] = hi < 0 ? t : lerp(t0, t, (j - hi) / (i - hi)); hi = i; }
  }
  function recordGhost(end) {
    const r = GH.rec, t = Math.round(G.t * 100); if (!end && r.length && t - r[r.length - GW] < 20) return;
    r.push(t, Math.round(C.x * 100), Math.round(C.z * 100), Math.round(C.y * 100), Math.round(C.yaw * 1000), C.idx);
  }
  function saveGhost() {
    const key = ghostKey(), old = store.get('d3-ghosts', []).filter(k => k !== key);
    while (old.length > 11) { try { localStorage.removeItem(old.shift()); } catch (_) { break; } }   // keep the twelve newest
    store.set(key, { n: W3.n, d: GH.rec }); store.set('d3-ghosts', old.concat(key));
  }
  function updateGhost(x, y, z) {
    const o = GH.obj, r = GH.run; if (!o) return; o.visible = false;
    if (!r || G.set.ghost === false || (G.state !== 'drive' && G.state !== 'countdown')) return;
    const t = G.state === 'drive' ? G.t * 100 : 0, m = r.length / GW;
    while (GH.k < m - 2 && r[(GH.k + 1) * GW] <= t) GH.k++;
    const a = GH.k * GW, b = a + GW, f = clamp((t - r[a]) / Math.max(1, r[b] - r[a]), 0, 1); if (t > r[(m - 1) * GW]) return;
    const gx = lerp(r[a + 1], r[b + 1], f) / 100, gz = lerp(r[a + 2], r[b + 2], f) / 100, d = Math.hypot(gx - x, gz - z);
    const fade = sstep(2.5, 9, d) * (1 - sstep(180, 260, d)); if (fade < .02) return;   // never in the way
    let dy = (r[b + 4] - r[a + 4]) / 1000; dy -= Math.round(dy / (2 * Math.PI)) * 2 * Math.PI;
    const up = lerp(r[a + 3], r[b + 3], f) / 100, yaw = r[a + 4] / 1000 + dy * f, sy = Math.sin(yaw), cy = Math.cos(yaw);
    o.position.set(gx, up + .02, gz); o.rotation.set(-Math.atan2(W3.ground(gx + sy * 1.2, gz + cy * 1.2, gout) - W3.ground(gx - sy * 1.2, gz - cy * 1.2, gout), 2.4), yaw, 0, 'YXZ');
    GH.fill.opacity = .55 * fade; o.visible = true;
  }
  const ghostGap = () => { const t = GH.at && GH.at[C.idx]; return t >= 0 && G.set.ghost !== false && G.state === 'drive' && G.t > 2 ? G.t - t : null; };

  /* ============================================================ audio */
  const AU = {};
  function audioInit() {
    if (AU.ac) { AU.ac.state === 'suspended' && AU.ac.resume(); return; }
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)(); AU.ac = ac;
      AU.master = ac.createGain(); AU.master.gain.value = muted ? 0 : .85; AU.master.connect(ac.destination);
      const mkOsc = (type, g) => { const o = ac.createOscillator(); o.type = type; const gn = ac.createGain(); gn.gain.value = g; o.connect(gn); o.start(); return [o, gn]; };
      const [o1, g1] = mkOsc('sawtooth', .5), [o2, g2] = mkOsc('square', .25), [o3, g3] = mkOsc('sawtooth', .18);
      AU.o = [o1, o2, o3]; AU.lp = ac.createBiquadFilter(); AU.lp.type = 'lowpass'; AU.lp.Q.value = 4;
      [g1, g2, g3].forEach(g => g.connect(AU.lp)); AU.eng = ac.createGain(); AU.eng.gain.value = 0; AU.lp.connect(AU.eng); AU.eng.connect(AU.master);
      const buf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate), d = buf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; AU.buf = buf;
      const nz = (type, f, q) => { const s = ac.createBufferSource(); s.buffer = buf; s.loop = true; const fl = ac.createBiquadFilter(); fl.type = type; fl.frequency.value = f; fl.Q.value = q || 1; const g = ac.createGain(); g.gain.value = 0; s.connect(fl); fl.connect(g); g.connect(AU.master); s.start(); return { g, fl }; };
      AU.sq = nz('bandpass', 1500, 6); AU.wind = nz('lowpass', 600); AU.rum = nz('lowpass', 180); AU.rain = nz('highpass', 3000); AU.nos = nz('bandpass', 900, 1.5);
      const [tw, twg] = mkOsc('sine', 0); AU.turbo = tw; twg.connect(AU.master); AU.turboG = twg;
    } catch (_) { AU.ac = null; }
  }
  function audioUpdate(active) {
    if (!AU.ac) return; const t = AU.ac.currentTime, r = clamp((C.rpm - SPEC.idle) / (SPEC.red - SPEC.idle), 0, 1.05), on = active ? 1 : 0;
    const f = 32 + r * 210;
    AU.o[0].frequency.setTargetAtTime(f, t, .02); AU.o[1].frequency.setTargetAtTime(f * .5, t, .02); AU.o[2].frequency.setTargetAtTime(f * 1.5, t, .02);
    AU.lp.frequency.setTargetAtTime(300 + r * 1800 + C.thr * 900, t, .04);
    AU.eng.gain.setTargetAtTime(on * (.05 + C.thr * .06 + r * .03) * (C.shiftT > 0 ? .35 : 1), t, .03);
    const slide = C.onGround && C.surf === 0 ? clamp(Math.max(C.slipR - .14, C.spin * .4, (C.hb || 0) * .2) * 1.2, 0, 1) : 0;
    AU.sq.g.gain.setTargetAtTime(on * slide * .16, t, .05); AU.sq.fl.frequency.setTargetAtTime(1300 + slide * 600, t, .1);
    AU.wind.g.gain.setTargetAtTime(on * clamp((C.speed / 45) ** 2 * .1, 0, .14), t, .2);
    AU.rum.g.gain.setTargetAtTime(on * (C.surf > 0 && C.speed > 2 ? .22 : 0), t, .05);
    AU.rain.g.gain.setTargetAtTime(on * (G.set.wx === 'monsoon' ? .05 : 0), t, .3);
    AU.nos.g.gain.setTargetAtTime(on * (C.nitroOn ? .12 : 0), t, .05);
    AU.turbo.frequency.setTargetAtTime(2400 + r * 2600, t, .05); AU.turboG.gain.setTargetAtTime(on * C.thr * r * .012, t, .1);
  }
  function blip(freq, dur, vol, type) { if (!AU.ac || muted) return; const ac = AU.ac, t = ac.currentTime, o = ac.createOscillator(), g = ac.createGain(); o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t); o.frequency.exponentialRampToValueAtTime(freq * .5, t + dur); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + dur); o.connect(g); g.connect(AU.master); o.start(t); o.stop(t + dur + .05); }
  function thud(vol, dur, f) { if (!AU.ac || muted) return; const ac = AU.ac, t = ac.currentTime, s = ac.createBufferSource(); s.buffer = AU.buf; const fl = ac.createBiquadFilter(); fl.type = 'lowpass'; fl.frequency.value = f || 500; const g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(.001, t + dur); s.connect(fl); fl.connect(g); g.connect(AU.master); s.start(t); s.stop(t + dur + .05); }
  const shiftSound = () => thud(.05, .08, 300);
  const nitroSound = () => thud(.25, .5, 2500);
  function toggleMute() { muted = !muted; store.set('d3-muted', muted); if (AU.master) AU.master.gain.value = muted ? 0 : .85; root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪'; }

  /* ======================================================== scoring */
  const SC = {};
  function resetScore() { Object.assign(SC, { total: 0, pend: 0, mult: 1, dir: 0, dirM: 0, lastSlide: -9, sMax: 0, best: 0, combos: 0, lastSwitch: -9, t: 0 }); }
  function breakCombo(lose) {
    if (SC.pend > 0) { if (lose) toast('Combo lost', 'bad'); else { const v = Math.round(SC.pend * SC.mult); SC.total += v; SC.best = Math.max(SC.best, v); SC.combos++; if (v >= 50) toast(`+${v.toLocaleString()} drift`, 'good'); } }
    SC.pend = 0; SC.mult = 1; SC.dir = 0; SC.dirM = 0;
  }
  function scoreStep(dt) {
    SC.t += dt;
    const s = C.idx * 2, ds = Math.max(0, s - SC.sMax); SC.sMax = Math.max(SC.sMax, s);
    const ang = Math.abs(C.beta || 0) * 180 / Math.PI, sliding = C.onGround && C.speed > 6 && C.u > 0 && ang >= 12 && ang < 65 && C.surf === 0 && (C.drift || W3.bendy[C.idx]);   // a wobble on a straight is not a drift
    if (sliding) {
      const d = Math.sign(C.beta);
      if (SC.dir && d !== SC.dir) { if (SC.dirM >= 8 && SC.t - SC.lastSlide < 2) { SC.mult = Math.min(3, SC.mult + .5); toast(`Switch! ×${SC.mult}`, 'good'); } SC.dirM = 0; }
      SC.dir = d; SC.dirM += C.speed * dt;
      SC.pend += ds * (1 + C.speed / 15) * clamp(ang / 18, .66, 3);
      SC.lastSlide = SC.t;
    } else if (SC.pend > 0 && SC.t - SC.lastSlide > 2) breakCombo(false);
  }
  function impact(v, x, z) {
    if (v > 2.5 && SC.t - (C.hitT || -9) > .4) {
      C.hitT = SC.t; thud(clamp(v / 12, .15, .7), .35, 700);
      for (let k = 0; k < 14; k++) emit(x, C.y + .5, z, (Math.random() - .5) * 6, Math.random() * 4, (Math.random() - .5) * 6, .08, 0, .4, [1, .75, .3], 1);
      if (v > 4) { breakCombo(true); if (G.state === 'drive') penalty(1, 'Hit'); }
      if (touchDevice && navigator.vibrate) try { navigator.vibrate(v > 4 ? 70 : 25); } catch (_) {}
      shake = Math.min(1, v / 14);
    }
  }
  function landing(v) { thud(clamp(v / 15, .1, .5), .25, 260); shake = Math.min(1, v / 12); }

  /* ============================================================ camera */
  const cam = { pos: null, look: null, init: false };
  let shake = 0;
  function updateCamera(dt, x, y, z, yaw) {
    const fwd = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    const sp = C.speed || 0;
    let dir = fwd.clone();
    if (sp > 2 && (C.u || 0) > 0) { const vel = new THREE.Vector3(C.vx, 0, C.vz).normalize(); dir.lerp(vel, clamp(sp / 10, 0, 1) * .6).normalize(); }
    const mode = G.set.cam;
    let desired, look;
    if (mode === 'hood') {
      desired = new THREE.Vector3(x, y + 1.18, z).addScaledVector(fwd, .2);
      look = desired.clone().addScaledVector(fwd, 10); look.y -= .6;
      cam.pos = desired; cam.look = look;
    } else {
      const near = mode === 'near', dist = (near ? 4.8 : 6.6) + sp * .025 + clamp(C.ax, -4, 6) * .05, hgt = near ? 1.45 : 1.85;
      desired = new THREE.Vector3(x, y + hgt, z).addScaledVector(dir, -dist);
      look = new THREE.Vector3(x, y + (near ? .95 : 1.1), z).addScaledVector(dir, 3.5);
      if (!cam.init || !cam.pos) { cam.pos = desired.clone(); cam.look = look.clone(); cam.init = true; }
      const kH = 1 - Math.exp(-dt * 7), kV = 1 - Math.exp(-dt * 5);
      cam.pos.x += (desired.x - cam.pos.x) * kH; cam.pos.z += (desired.z - cam.pos.z) * kH; cam.pos.y += (desired.y - cam.pos.y) * kV;
      cam.look.lerp(look, 1 - Math.exp(-dt * 12));
      // a bank behind the car: come in closer rather than climb over it
      let hx = cam.pos.x, hz = cam.pos.z, f = 1; while (f > .45 && W3.ground(lerp(x, hx, f), lerp(z, hz, f), gout) > y + 1.5) f -= .08;
      if (f < 1) { cam.pos.x = lerp(x, hx, f); cam.pos.z = lerp(z, hz, f); }
      const gh = W3.ground(cam.pos.x, cam.pos.z, gout) + .8; if (cam.pos.y < gh) cam.pos.y = gh;
    }
    camera.position.copy(cam.pos);
    if (shake > 0 && !reduceMotion) { camera.position.x += (Math.random() - .5) * shake * .25; camera.position.y += (Math.random() - .5) * shake * .2; shake = Math.max(0, shake - dt * 2.5); }
    if (!reduceMotion && sp > 30) camera.position.y += (Math.random() - .5) * (sp - 30) * .0025;
    camera.lookAt(cam.look);
    const hfov = (mode === 'hood' ? 78 : 70) + clamp(sp * .22, 0, 14) + (C.nitroOn ? 6 : 0);
    const asp = camera.aspect, vfov = 2 * Math.atan(Math.tan(rad(hfov) / 2) / asp) * 180 / Math.PI;
    camera.fov = lerp(camera.fov, clamp(vfov, 45, 100), Math.min(1, dt * 4)); camera.updateProjectionMatrix();
    skyMesh.position.copy(camera.position);
    sun.position.set(x, y, z).addScaledVector(sun.userData.dir, 200); sun.target.position.set(x, y, z);
    carObj.g.visible = mode !== 'hood';
  }

  /* ============================================================ loop */
  const DT = 1 / 120; let acc = 0, lastT = 0, hudT = 0, spT = 0;
  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(.1, (t - lastT) / 1000 || 0); lastT = t;
    if (!scene || !renderer || G.state === 'loading') return;   // the car isn't placed yet while a stage is being built
    const live = G.state === 'drive' || G.state === 'countdown' || G.state === 'finished';
    if (live) {
      if (G.state === 'countdown') { G.cd -= dt; lightsUI(); if (G.cd <= 0) { G.state = 'drive'; G.t = 0; els.lights.classList.remove('on'); root.classList.remove('cdn'); toast('GO!', 'good'); blip(880, .3, .15, 'square'); } }
      acc += dt;
      let steps = 0;
      while (acc >= DT && steps < 12) {
        const inp = readInput(DT);
        if (G.state === 'countdown') { inp.brk = 0; inp.nitro = 0; inp.hb = 0; const revv = inp.thr; inp.thr = 0; physStep(DT, inp); C.vx = C.vz = C.r = 0; C.x = C.px; C.z = C.pz; C.yaw = C.pyaw; C.revT = 0; C.rpm = lerp(C.rpm, SPEC.idle + revv * 5200, .08); acc -= DT; steps++; continue; }
        if (G.state === 'finished') { inp.thr = 0; inp.brk = Math.min(1, (performance.now() - G.finT) / 1500); inp.nitro = 0; inp.hb = 0; }
        physStep(DT, inp); trackProgress(DT);
        if (G.state === 'drive') { G.t += DT; scoreStep(DT); helpIfStuck(DT, inp); recordGhost(); }
        acc -= DT; steps++;
      }
      if (steps === 12) acc = 0;
    }
    const a = live ? clamp(acc / DT, 0, 1) : 1;
    const x = lerp(C.px, C.x, a), z = lerp(C.pz, C.z, a), y = lerp(C.py, C.y, a), yaw = C.pyaw + (C.yaw - C.pyaw) * a;
    updateCar(dt, x, y, z, yaw, live); updateGhost(x, y, z);
    updateCamera(dt, x, y, z, yaw);
    stepFX(live ? dt : 0, camera.position);
    WIND.value += dt; W3 && W3.forest && W3.forest.update(x, y, z, dt); pace(dt, live);
    if (post) post.render(scene, camera, t * .001); else renderer.render(scene, camera);
    if (live) { audioUpdate(G.state !== 'countdown' || true); if (t - hudT > 66) { hudT = t; hud(); } if (t - spT > 33) { spT = t; speedo(); } }
    else audioUpdate(false);
    if (G.state === 'finished' && !G.endShown && performance.now() - G.finT > 2600) { G.endShown = true; showEnd(); }
  }
  function updateCar(dt, x, y, z, yaw, live) {
    const o = carObj, sy = Math.sin(yaw), cy = Math.cos(yaw);
    // body motion: pitch/roll from ground + load transfer
    C.bodyP = lerp(C.bodyP || 0, clamp(-C.ax * .006, -.05, .05), Math.min(1, dt * 6));
    C.bodyR = lerp(C.bodyR || 0, clamp(C.ay * .007, -.06, .06), Math.min(1, dt * 6));
    o.g.position.set(x, y, z);
    o.g.rotation.set(-(C.pitch + C.bodyP), yaw, C.roll + C.bodyR, 'YXZ');
    o.wheels.forEach(w => { w.spin.rotation.x = C.wheelA; if (w.front) w.pivot.rotation.y = C.delta; });
    o.tailM.emissiveIntensity = C.brk > .1 || C.hb ? 7 : 1.2;
    const pop = C.popT > 0; if (pop) C.popT -= dt;
    o.flames.forEach((f, i) => { f.visible = C.nitroOn || (pop && i === 0); if (f.visible) f.scale.set(1, (pop && !C.nitroOn ? .35 : .8) + Math.random() * .5, 1); });
    o.flameM.color.setRGB(...(C.nitroOn ? [.6, 1.4, 4] : [4, 1.6, .4]));
    if (!live || dt <= 0) return;
    // smoke, dust, skid marks from the rear tyres
    const lx = cy, lz = -sy, rx = x - sy * 1.38, rz = z - cy * 1.38;
    const sliding = C.onGround && C.speed > 3 && (C.slipR > .17 || C.spin > .15 || (C.hb && C.speed > 4));
    for (const [w, sd] of [[0, 1], [1, -1]]) {
      const wx = rx + lx * sd * .74, wz = rz + lz * sd * .74;
      const onAsphalt = C.surf === 0;
      skid(w, wx, y, wz, lx, lz, sliding && onAsphalt, Math.max(C.slipR, C.spin));
      if (sliding && onAsphalt && Math.random() < .8) emit(wx, y + .25, wz, -C.vx * .15 + (Math.random() - .5), .6 + Math.random() * .6, -C.vz * .15 + (Math.random() - .5), .6, 1.7, 1.1 + Math.random() * .6, G.set.wx === 'monsoon' ? [.62, .66, .7] : [.88, .88, .88], G.set.wx === 'monsoon' ? .09 : .2);
      if (C.surf > 0 && C.speed > 4 && Math.random() < .55) emit(wx, y + .2, wz, -C.vx * .2 + (Math.random() - .5) * 2, .8 + Math.random(), -C.vz * .2 + (Math.random() - .5) * 2, .5, 1.6, .9, [.6, .45, .32], clamp(C.speed / 45, .12, .34));
      if (G.set.wx === 'monsoon' && C.speed > 8 && Math.random() < .45) emit(wx, y + .1, wz, C.vx * .25 + (Math.random() - .5), .25 + Math.random() * .5, C.vz * .25 + (Math.random() - .5), .25, 1.3, .45, [.6, .64, .68], clamp((C.speed - 8) / 90, .04, .16));
    }
    if (C.nitroOn) for (let k = 0; k < 2; k++) emit(x - sy * 2.6 + lx * EXHAUST[0], y + EXHAUST[1], z - cy * 2.6 + lz * EXHAUST[0], -sy * 6, .2, -cy * 6, .25, .5, .18, [.5, .75, 1], .7);
  }
  function trackProgress(dt) {
    const n = W3.n; let bi = C.idx, bd = 1e18;
    for (let i = Math.max(0, C.idx - 40); i < Math.min(n, C.idx + 40); i++) { const d = (W3.CX[i] - C.x) ** 2 + (W3.CZ[i] - C.z) ** 2; if (d < bd) { bd = d; bi = i; } }
    C.idx = bi;
    if (bd > 900 && G.state === 'drive') { recover(); return; }   // over 30 m from the road: no cutting across hairpins, no being lost
    const tdot = C.vx * W3.TX[bi] + C.vz * W3.TZ[bi];
    if (tdot < -2 && G.state === 'drive') { C.wrongT += dt; if (C.wrongT > 3 && C.wrongT - dt <= 3) toast('Wrong way! ' + resetHint, 'bad'); } else C.wrongT = 0;
    if (G.state === 'drive' && bi >= G.S.iEnd && tdot > 0) finish();
  }

  /* ============================================================ HUD */
  function toast(text, cls) {
    if (!els.toasts) return; const p = document.createElement('div'); p.className = 'toast ' + (cls || ''); p.textContent = text;
    els.toasts.appendChild(p); while (els.toasts.children.length > 3) els.toasts.firstChild.remove(); setTimeout(() => p.remove(), 1650);
  }
  function lightsUI() { const l = els.lights.children, c = G.cd; els.lights.classList.add('on'); for (let k = 0; k < 3; k++) l[k].className = c < 3 - k ? 'r' : ''; if (c <= 0) for (const e of l) e.className = 'g'; if (Math.ceil(c) !== G.lastCd) { G.lastCd = Math.ceil(c); if (c > 0 && c < 3) blip(440, .15, .12, 'square'); } }
  function hud() {
    const S = G.S, frac = clamp((C.idx - S.iStart) / (S.iEnd - S.iStart), 0, 1), stKm = S.st.km;
    els.prog.style.width = (frac * 100).toFixed(1) + '%';
    els.km.textContent = `${(frac * stKm).toFixed(2)} / ${stKm.toFixed(1)} km · route km ${(S.kmFrom + frac * stKm).toFixed(1)}`;
    els.clock.textContent = fmt(G.state === 'countdown' ? 0 : G.t);
    const mt = medalT(G.t), nd = G.tg.drift.filter(x => x > SC.total).pop();
    els.sub.textContent = mt < 0 ? 'Past bronze time' : `${MEDALS[mt][0]} under ${fmt(G.tg.time[mt]).replace('.00', '')}`;
    els.tot.textContent = `Drift ${SC.total.toLocaleString()}${nd ? ` / ${nd.toLocaleString()} ${MEDALS[G.tg.drift.indexOf(nd)][0]}` : ' 🥇'}`;
    const gp = ghostGap(); els.gap.textContent = gp == null ? '' : `${GH.own ? 'Your best' : 'Bronze pace'} ${gp < 0 ? '−' : '+'}${Math.abs(gp).toFixed(1)} s`; els.gap.className = 'gap ' + (gp < 0 ? 'up' : 'dn');
    const ang = Math.abs(C.beta || 0) * 180 / Math.PI;
    const on = SC.pend > 0; els.drift.classList.toggle('on', on);
    if (on) { els.dpts.textContent = Math.round(SC.pend * SC.mult).toLocaleString(); els.dmul.textContent = '×' + SC.mult; els.dang.textContent = `${Math.round(ang)}° ${SC.dir > 0 ? '◀' : SC.dir < 0 ? '▶' : ''}`; els.dbar.style.width = clamp(ang / 60, 0, 1) * 100 + '%'; }
    mini();
    const no = root.querySelector('.pedals .no'); no && no.classList.toggle('cd', C.nitroCD > 0 || C.nitroOn);
  }
  let miniBase = null, miniF = null;
  function buildMini() {
    const n = W3.n, Sz = miniCv.width, pad = 18; let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let i = 0; i < n; i++) { x0 = Math.min(x0, W3.CX[i]); x1 = Math.max(x1, W3.CX[i]); z0 = Math.min(z0, W3.CZ[i]); z1 = Math.max(z1, W3.CZ[i]); }
    const s = (Sz - pad * 2) / Math.max(x1 - x0, z1 - z0, 1), ox = (Sz - (x1 - x0) * s) / 2, oz = (Sz - (z1 - z0) * s) / 2;
    miniF = (x, z) => [ox + (x - x0) * s, oz + (z - z0) * s];
    miniBase = document.createElement('canvas'); miniBase.width = miniBase.height = Sz;
    const m = miniBase.getContext('2d'); m.lineCap = m.lineJoin = 'round';
    const path = (i0, i1) => { m.beginPath(); for (let i = i0; i <= i1; i += 2) { const [x, y] = miniF(W3.CX[i], W3.CZ[i]); i === i0 ? m.moveTo(x, y) : m.lineTo(x, y); } m.stroke(); };
    m.strokeStyle = 'rgba(255,255,255,.25)'; m.lineWidth = 8; path(0, n - 1);
    m.strokeStyle = G.opts.color || '#00ff41'; m.lineWidth = 4; path(G.S.iStart, G.S.iEnd);
    const [sx, sy] = miniF(W3.CX[G.S.iStart], W3.CZ[G.S.iStart]), [ex, ey] = miniF(W3.CX[G.S.iEnd], W3.CZ[G.S.iEnd]);
    m.fillStyle = '#00e676'; m.beginPath(); m.arc(sx, sy, 7, 0, 7); m.fill(); m.fillStyle = '#fff'; m.beginPath(); m.arc(ex, ey, 7, 0, 7); m.fill();
  }
  function mini() {
    if (!miniBase) return; const m = miniCtx; m.clearRect(0, 0, miniCv.width, miniCv.height); m.drawImage(miniBase, 0, 0);
    const [x, y] = miniF(C.x, C.z); m.save(); m.translate(x, y); m.rotate(-C.yaw + Math.PI); m.fillStyle = '#ff1744'; m.strokeStyle = '#fff'; m.lineWidth = 3; m.beginPath(); m.moveTo(0, -12); m.lineTo(8, 9); m.lineTo(-8, 9); m.closePath(); m.fill(); m.stroke(); m.restore();
  }
  function speedo() {
    const c = spCtx, S = spCv.width, cx = S / 2, cy = S / 2, R = S * .42, kmh = Math.round((C.speed || 0) * 3.6);
    c.clearRect(0, 0, S, S);
    c.fillStyle = 'rgba(0,0,0,.45)'; c.beginPath(); c.arc(cx, cy, R + 14, 0, 7); c.fill();
    const a0 = Math.PI * .75, a1 = Math.PI * 2.25, rr = clamp(C.rpm / 8000, 0, 1);
    c.lineCap = 'round'; c.lineWidth = 14; c.strokeStyle = 'rgba(255,255,255,.15)'; c.beginPath(); c.arc(cx, cy, R, a0, a1); c.stroke();
    c.strokeStyle = C.rpm > SPEC.up ? '#ff1744' : C.rpm > 6000 ? '#ffd740' : '#00e676'; c.beginPath(); c.arc(cx, cy, R, a0, lerp(a0, a1, rr)); c.stroke();
    c.lineWidth = 3; c.strokeStyle = 'rgba(255,255,255,.6)';
    for (let k = 0; k <= 8; k++) { const a = lerp(a0, a1, k / 8); c.strokeStyle = k >= 7.5 ? '#ff1744' : 'rgba(255,255,255,.6)'; c.beginPath(); c.moveTo(cx + Math.cos(a) * (R - 22), cy + Math.sin(a) * (R - 22)); c.lineTo(cx + Math.cos(a) * (R - 12), cy + Math.sin(a) * (R - 12)); c.stroke(); }
    c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.font = `700 ${S * .24}px 'Space Grotesk',system-ui,sans-serif`; c.fillText(String(kmh), cx, cy - S * .02);
    c.font = `${S * .07}px 'JetBrains Mono',monospace`; c.fillStyle = '#9fe'; c.fillText('km/h', cx, cy + S * .13);
    c.font = `700 ${S * .11}px 'Space Grotesk',system-ui,sans-serif`; c.fillStyle = '#00ff41'; c.fillText(C.rev ? 'R' : kmh < 1 && C.thr < .05 ? 'N' : String(C.gear), cx, cy - S * .25);
    if (C.abs) { c.font = `700 ${S * .075}px 'JetBrains Mono',monospace`; c.fillStyle = '#ffab00'; c.fillText('ABS', cx + S * .19, cy - S * .22); }
    // nitro bottle
    const nw = S * .36, nx = cx - nw / 2, ny = cy + S * .27, nf = C.nitroOn ? C.nitroT / 2 : C.nitroCD > 0 ? 1 - C.nitroCD / 5 : 1;
    c.fillStyle = 'rgba(255,255,255,.15)'; c.fillRect(nx, ny, nw, 8); c.fillStyle = C.nitroOn ? '#40c4ff' : C.nitroCD > 0 ? '#546e7a' : '#ffab00'; c.fillRect(nx, ny, nw * nf, 8);
  }

  /* ============================================================ screens */
  let screenT = 0;
  function screen(html) { screenT = performance.now(); els.screen.innerHTML = html; els.screen.hidden = !html; const f = els.screen.querySelector('[data-focus]') || els.screen.querySelector('button'); f && f.focus({ preventScroll: true }); }
  // "best3": times from before mistakes cost seconds aren't comparable
  const bestKey = (i = G.stageK) => `d3-best3-${G.opts.label}-${G.R.stages[i].k}`;
  const bestOf = i => store.get(bestKey(i), {}) || {};
  const isSprint = i => G.R.stages[i].k === 'sprint';
  const stName = (i = G.stageK) => isSprint(i) ? 'Sprint' : `Stage ${G.R.stages[i].k + 1}`;

  /* medals: targets come from the road itself. Time = a cornering-limited run along the centreline;
     drift = points for sliding a share of its bends. */
  const MEDALS = [['🥇', 'Gold'], ['🥈', 'Silver'], ['🥉', 'Bronze']];
  function speedProfile(a, b) {   // cornering-limited speed at each 2 m of road, with room to speed up and brake
    const m = b - a + 1, v = new Float32Array(m), wet = G.set.wx === 'monsoon' ? .8 : 1;
    for (let i = 0; i < m; i++) v[i] = Math.min(29, Math.sqrt(5.4 * wet / Math.max(Math.abs(W3.K[a + i]), 1e-4)));
    v[0] = Math.min(v[0], 8); for (let i = 1; i < m; i++) v[i] = Math.min(v[i], Math.sqrt(v[i - 1] ** 2 + 2 * 2.3 * 2));
    for (let i = m - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * 5 * 2));
    return v;
  }
  function stageTargets() {
    const a = G.S.iStart, b = G.S.iEnd, v = speedProfile(a, b); let bend = 0;
    W3.bendy = new Uint8Array(W3.n);   // where a slide counts as a drift: bends, and a little either side of them
    for (let i = 0; i < W3.n; i++) { const k = Math.abs(W3.K[i]); if (k > 1 / 70 && i >= a && i <= b) bend += 2; if (k > 1 / 90) for (let j = Math.max(0, i - 8); j <= Math.min(W3.n - 1, i + 8); j++) W3.bendy[j] = 1; }
    let t = 0; for (const x of v) t += 2 / Math.max(x, 3);
    const p = Math.max(200, bend * 1.25), r50 = x => Math.max(50, Math.round(x / 50) * 50);
    return { time: [t, t * 1.2, t * 1.5].map(Math.ceil), drift: [p * 2.1, p, p * .4].map(r50) };
  }
  const medalT = t => { const m = G.tg.time.findIndex(x => t <= x); return m === 0 && G.resets ? 1 : m; },   // gold is for a run that stayed on the road
     medalD = d => G.tg.drift.findIndex(x => d >= x);

  function drawThumb(cv, st) {
    const c = cv.getContext('2d'), S = cv.width, pts = st.thumb; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    const k = Math.cos(rad(pts[0].lat));
    pts.forEach(p => { x0 = Math.min(x0, p.lng * k); x1 = Math.max(x1, p.lng * k); y0 = Math.min(y0, p.lat); y1 = Math.max(y1, p.lat); });
    const s = (S - 16) / Math.max(x1 - x0, y1 - y0, 1e-6), ox = (S - (x1 - x0) * s) / 2, oy = (S - (y1 - y0) * s) / 2;
    c.clearRect(0, 0, S, S);
    if (st.elev) { const lo = Math.min(...st.elev), hi = Math.max(...st.elev); c.fillStyle = 'rgba(0,255,65,.12)'; c.beginPath(); c.moveTo(0, S); st.elev.forEach((e, i) => c.lineTo(i / (st.elev.length - 1) * S, S - 6 - (e - lo) / Math.max(hi - lo, 30) * S * .35)); c.lineTo(S, S); c.fill(); }
    c.strokeStyle = G.opts.color || '#00ff41'; c.lineWidth = 3; c.lineJoin = 'round'; c.beginPath();
    pts.forEach((p, i) => { const x = ox + (p.lng * k - x0) * s, y = S - (oy + (p.lat - y0) * s); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.stroke();
  }
  function showGarage() {
    G.state = 'garage';
    const R = G.R, set = G.set, seg = (key, val, label) => `<button type="button" data-set="${key}" data-val="${val}" aria-pressed="${String(set[key]) === String(val)}">${label}</button>`;
    const tog = (key, label) => `<button type="button" data-set="${key}" data-val="${!set[key]}" aria-pressed="${!!set[key]}">${set[key] ? '✓ ' : ''}${label}</button>`;
    const twistMax = Math.max(...R.stages.map(s => s.twist));
    const dots = v => { const k = clamp(Math.round(v / twistMax * 5), 1, 5); return '●'.repeat(k) + '○'.repeat(5 - k); };
    const card = i => { const s = R.stages[i], b = bestOf(i), sp = isSprint(i); return `<button type="button" class="stg${sp ? ' spr' : ''}" data-stage="${i}" aria-pressed="${i === G.stageK}"><canvas width="116" height="116" aria-hidden="true"></canvas><b>${stName(i)}${sp ? '<em>Start here</em>' : i === R.best ? '<em>Twistiest</em>' : ''}</b><span>${sp ? `The twistiest ${s.km.toFixed(1)} km of the whole road · from km ${(s.s0 / 1000).toFixed(1)}` : `km ${(s.s0 / 1000).toFixed(0)}–${(s.s1 / 1000).toFixed(0)}`} · ${s.hairpins ? s.hairpins + ' hairpin' + (s.hairpins > 1 ? 's' : '') + ' · ' : ''}${R.prof && s.climb >= 5 ? '▲ ' + Math.round(s.climb) + ' m · ' : ''}twist ${dots(s.twist)}</span><span>${escH([s.ref, s.road].filter(Boolean).join(' · '))}${b.time ? ` · best ${fmt(b.time)} · ${(b.drift || 0).toLocaleString()} pts` : ''}</span></button>`; };
    const full = R.stages.map((_, i) => i).filter(i => !isSprint(i)), hasSprint = full.length < R.stages.length;
    screen(`<div class="panel">
      <div class="eb">Ghat Drift · a road I've driven, in 3D</div>
      <h2>${escH(G.opts.label)}</h2>
      ${hasSprint ? card(0) : ''}
      ${touchDevice ? `<p class="how">Slide your <b>left thumb</b> anywhere on the left to steer${set.autogas ? '. The car accelerates by itself' : ' and hold <b>GAS</b>'}. For hairpins: steer in, tap <b>DRIFT</b>, and <b>keep steering in</b> to hold the slide.</p>`
        : `<p class="how"><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows to drive. For hairpins: steer in, tap <kbd>Space</kbd>, and <b>keep steering in on the gas</b> to hold the slide.</p>`}
      <details data-more="moreOpen"${!hasSprint || G.moreOpen || !isSprint(G.stageK) ? ' open' : ''}><summary>Full stages · all ${Math.round(R.D / 1000)} km in ${full.length} part${full.length > 1 ? 's' : ''}</summary>
      <div class="stages">${full.map(card).join('')}</div></details>
      <details data-more="optsOpen"${G.optsOpen ? ' open' : ''}><summary>Weather, paint, camera &amp; controls</summary>
      <div class="opts">
        <span>Weather</span><span class="seg">${seg('wx', 'day', '☀ Day')}${seg('wx', 'golden', '🌅 Golden hour')}${seg('wx', 'mist', '🌫 Mist')}${seg('wx', 'monsoon', '🌧 Monsoon')}</span>
        <span>Paint</span><span class="paint">${PAINTS.map(([c, nme]) => `<button type="button" data-paint="${c}" aria-label="${nme}" title="${nme}" aria-pressed="${set.paint === c}" style="background:${c}"></button>`).join('')}</span>
        <span>Camera</span><span class="seg">${seg('cam', 'chase', 'Chase')}${seg('cam', 'near', 'Close')}${seg('cam', 'hood', 'Bonnet')}</span>
        <span>Assists</span><span class="seg">${tog('assist', 'Drift help')}${tog('abs', 'ABS')}${tog('autogas', 'Auto-gas')}${tog('ghost', 'Ghost car')}</span>
        ${touchDevice ? `<span>Steering</span><span class="seg">${seg('steer', 'pad', 'Thumb pad')}${seg('steer', 'tilt', 'Tilt phone')}</span><span>Screen</span><span class="seg">${tog('full', 'Full screen, sideways')}</span>` : ''}
      </div>
      ${touchDevice ? '' : `<div class="keys"><span><kbd>Space</kbd> handbrake</span><span><kbd>Shift</kbd> nitro</span><span><kbd>R</kbd> back on the road</span><span><kbd>T</kbd> restart</span><span><kbd>P</kbd> pause</span><span><kbd>C</kbd> camera</span><span><kbd>N</kbd> sound</span><span><kbd>H</kbd> hide HUD</span><span>🎮 gamepad</span></div>`}
      </details>
      <p class="small">Slide on tarmac to score. Swap direction within 2 s for up to ×3. Hitting something, leaving the road or resetting loses the combo.</p>
      <p class="small">A hard hit adds 1 s and being put back on the road adds 3 s. Gold needs a run without being put back. Beat the see-through car: it's your own best run, or bronze pace until you have one.</p>
      <p class="small">Road geometry © OpenStreetMap contributors via OSRM · elevation: AWS Terrain Tiles / Open-Meteo · inspired by Fuji Drift. Car, stone walls, plants, roofs and many textures: Fuji Drift © Diffusion Studio (MIT). Skies and rocks: Poly Haven (CC0). Trees: EZ-Tree (MIT). <a href="assets/drift/CREDITS.md" target="_blank" rel="noopener">Full credits</a>. Scenery is generated, not a photo of the real place.</p>
      <div class="row stick"><button class="go" type="button" data-act="go" data-focus>Drive ▶</button><button class="ghost" type="button" data-act="exit">Back to map</button></div>
    </div>`);
    const sc = els.screen;
    sc.querySelectorAll('.stg').forEach(b => drawThumb(b.querySelector('canvas'), R.stages[+b.dataset.stage]));
    sc.querySelectorAll('details').forEach(d => d.ontoggle = () => { G[d.dataset.more] = d.open; });
    const goL = () => { sc.querySelector('[data-act="go"]').textContent = `Drive ${isSprint(G.stageK) ? 'the sprint' : 'stage ' + (G.R.stages[G.stageK].k + 1)} ▶`; }; goL();
    sc.querySelectorAll('.stg').forEach(b => b.onclick = () => { G.stageK = +b.dataset.stage; sc.querySelectorAll('.stg').forEach(x => x.setAttribute('aria-pressed', String(x === b))); goL(); });
    sc.querySelectorAll('[data-paint]').forEach(b => b.onclick = () => { G.set.paint = b.dataset.paint; save(); sc.querySelectorAll('[data-paint]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); });
    sc.querySelectorAll('[data-set]').forEach(b => b.onclick = async () => {
      const key = b.dataset.set; let val = b.dataset.val; if (val === 'true' || val === 'false') val = val === 'true';
      if (key === 'steer' && val === 'tilt' && window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') { try { if (await DeviceOrientationEvent.requestPermission() !== 'granted') return; } catch (_) { return; } }
      G.set[key] = val; save(); const y = sc.scrollTop, ly = sc.querySelector('.stages').scrollTop; showGarage(); sc.scrollTop = y; sc.querySelector('.stages').scrollTop = ly; const f = sc.querySelector(`[data-set="${key}"][aria-pressed="true"], [data-set="${key}"]`); f && f.focus({ preventScroll: true });
    });
    sc.querySelector('[data-act="go"]').onclick = startStage;
    sc.querySelector('[data-act="exit"]').onclick = exit;
  }

  /* ---------- post: HDR target → bloom pyramid → ACES + grade + vignette ---------- */
  let post = null;
  const GRADE = {
    day:     { sat: 1.14, con: 1.05, tint: [1.02, 1.0, .97], vig: .32, bloom: .55, expo: 1.0 },
    golden:  { sat: 1.18, con: 1.07, tint: [1.07, .99, .9], vig: .4, bloom: .8, expo: 1.02 },
    mist:    { sat: .94, con: .97, tint: [1.0, 1.0, 1.02], vig: .25, bloom: .45, expo: 1.03 },
    monsoon: { sat: .9, con: 1.04, tint: [.95, .99, 1.04], vig: .38, bloom: .5, expo: .98 }
  };
  function buildPost(q) {
    const HF = THREE.HalfFloatType, main = new THREE.WebGLRenderTarget(4, 4, { type: HF, samples: 4 });
    const L = q.low ? 3 : 5, lv = [];
    for (let i = 0; i < L; i++) lv.push([0, 1].map(() => new THREE.WebGLRenderTarget(4, 4, { type: HF, depthBuffer: false })));
    const vs = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }';
    const sm = (u, fs) => new THREE.ShaderMaterial({ uniforms: u, vertexShader: vs, fragmentShader: fs, depthTest: false, depthWrite: false, toneMapped: false });
    const bright = sm({ t: { value: null }, th: { value: 1.1 } }, 'uniform sampler2D t; uniform float th; varying vec2 vUv; void main(){ vec3 c = texture2D(t, vUv).rgb; float l = max(c.r, max(c.g, c.b)); float k = smoothstep(th, th * 1.6, l); gl_FragColor = vec4(min(c * k, vec3(30.)), 1.); }');
    const blur = sm({ t: { value: null }, d: { value: new THREE.Vector2() } }, 'uniform sampler2D t; uniform vec2 d; varying vec2 vUv; void main(){ vec3 c = texture2D(t, vUv).rgb * .2270270; c += (texture2D(t, vUv + d * 1.3846154).rgb + texture2D(t, vUv - d * 1.3846154).rgb) * .3162162; c += (texture2D(t, vUv + d * 3.2307692).rgb + texture2D(t, vUv - d * 3.2307692).rgb) * .0702703; gl_FragColor = vec4(c, 1.); }');
    const bt = i => ({ value: lv[Math.min(i, L - 1)][0].texture });
    const comp = sm({ t: { value: main.texture }, b0: bt(0), b1: bt(1), b2: bt(2), b3: bt(3), b4: bt(4), nb: { value: L }, bloom: { value: .6 }, expo: { value: 1 }, sat: { value: 1.1 }, con: { value: 1.04 }, vig: { value: .3 }, tint: { value: new THREE.Vector3(1, 1, 1) }, time: { value: 0 }, flash: { value: 0 }, spd: { value: 0 } }, `
      uniform sampler2D t, b0, b1, b2, b3, b4; uniform int nb; uniform float bloom, expo, sat, con, vig, time, flash, spd; uniform vec3 tint; varying vec2 vUv;
      vec3 RRT(vec3 v){ vec3 a = v * (v + .0245786) - .000090537; vec3 b = v * (.983729 * v + .4329510) + .238081; return a / b; }
      vec3 aces(vec3 c){ const mat3 I = mat3(.59719, .07600, .02840, .35458, .90834, .13383, .04823, .01566, .83777); const mat3 O = mat3(1.60475, -.10208, -.00327, -.53108, 1.10813, -.07276, -.07367, -.00605, 1.07602); return clamp(O * RRT(I * c), 0., 1.); }
      vec3 srgb(vec3 c){ return mix(c * 12.92, 1.055 * pow(c, vec3(1. / 2.4)) - .055, step(.0031308, c)); }
      void main(){
        vec3 c = texture2D(t, vUv).rgb;
        vec2 rd = vUv - vec2(.5, .46); float rb = spd * smoothstep(.26, .75, length(rd)) * .03;   // speed blur towards the edges of the screen
        if (rb > .001) { float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715)))); for (int i = 0; i < 6; i++) c += texture2D(t, vUv - rd * rb * (float(i) + jit) / 6.).rgb; c /= 7.; }
        vec3 bl = texture2D(b0, vUv).rgb * .32 + texture2D(b1, vUv).rgb * .26 + texture2D(b2, vUv).rgb * .2;
        if (nb > 3) bl += texture2D(b3, vUv).rgb * .14 + texture2D(b4, vUv).rgb * .1;
        c += bl * bloom;
        c *= tint;
        c = srgb(aces(c * expo / .6));
        float l = dot(c, vec3(.2126, .7152, .0722)); c = mix(vec3(l), c, sat);
        c = (c - .5) * con + .5;
        vec2 q = vUv - .5; c *= 1. - vig * dot(q, q) * 1.7;
        c = mix(c, vec3(1.), flash);
        c += (fract(sin(dot(vUv * 913.7 + time, vec2(12.9898, 78.233))) * 43758.5453) - .5) / 255.;
        gl_FragColor = vec4(clamp(c, 0., 1.), 1.);
      }`);
    const qs = new THREE.Scene(), oc = new THREE.Camera(), quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), comp); quad.frustumCulled = false; qs.add(quad);
    const pass = (mat, target) => { quad.material = mat; renderer.setRenderTarget(target); renderer.render(qs, oc); };
    return {
      comp,
      grade(k) { const G0 = GRADE[k] || GRADE.day, u = comp.uniforms; u.sat.value = G0.sat; u.con.value = G0.con; u.vig.value = G0.vig; u.bloom.value = G0.bloom; u.expo.value = G0.expo; u.tint.value.set(...G0.tint); },
      setSize(w, h) { main.setSize(w, h); lv.forEach((p, i) => { const s = 2 << i; p.forEach(rt => rt.setSize(Math.max(1, Math.round(w / s)), Math.max(1, Math.round(h / s)))); }); },
      render(sc, cam, t) {
        renderer.setRenderTarget(main); renderer.render(sc, cam);
        bright.uniforms.t.value = main.texture; pass(bright, lv[0][0]);
        let src = lv[0][0].texture;
        for (let i = 0; i < L; i++) {
          const [A, B] = lv[i];
          blur.uniforms.t.value = src; blur.uniforms.d.value.set(1 / A.width, 0); pass(blur, B);
          blur.uniforms.t.value = B.texture; blur.uniforms.d.value.set(0, 1 / A.height); pass(blur, A);
          src = A.texture;
        }
        comp.uniforms.time.value = t % 100; comp.uniforms.spd.value = reduceMotion ? 0 : clamp(((C.speed || 0) - 14) / 30, 0, 1) + (C.nitroOn ? .35 : 0); pass(comp, null);
      }
    };
  }

  function quality() {
    const low = touchDevice || (navigator.hardwareConcurrency || 8) <= 4;
    return low ? { low: true, shadow: 1024, terrainStep: 18, terrainVerts: 26000, veg: .55, dpr: Math.min(devicePixelRatio || 1, 1.6), aa: false }
               : { low: false, shadow: 2048, terrainStep: 10, terrainVerts: 70000, veg: 1, dpr: Math.min(devicePixelRatio || 1, 1.75), aa: true };
  }
  // keep the frame rate up: draw fewer pixels when frames run slow, more again when there is room
  const pc = { t: 0, n: 0, good: 0, max: 0 };
  function pace(dt, live) {
    if (!live || dt <= 0 || dt >= .1 || document.hidden) return;
    pc.t += dt; pc.n++; if (pc.t < 1.5) return;
    const ms = pc.t / pc.n * 1000, d0 = renderer.getPixelRatio(), top = Math.min(devicePixelRatio || 1, G.q.low ? 2 : 1.75); pc.t = pc.n = 0;
    let d = d0;
    if (ms > 24 && d0 <= .85 && W3.forest) W3.forest.R = Math.max(18, W3.forest.R * .8);   // already at the lowest resolution: fewer full tree models
    if (ms > 24) { d = Math.max(.8, d0 * (ms > 34 ? .8 : .9)); pc.max = d0 - .05; pc.good = 0; }
    else if (ms < 17.5 && ++pc.good >= 3) { d = Math.min(top, pc.max || top, d0 + .15); pc.good = 0; }
    if (Math.abs(d - d0) > .02) { renderer.setPixelRatio(d); resize(); }
  }
  function disposeWorld() {
    if (scene) scene.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => { m.map && m.map.dispose(); m.dispose(); }); });
    disposables.forEach(d => d.dispose && d.dispose()); disposables.length = 0;
    pmremRT && pmremRT.dispose(); pmremRT = null; scene = null; W3 = null; carObj = null; fx = null; miniBase = null; GH.obj = GH.run = GH.at = null;
  }
  // phones: full screen in landscape while driving, and keep the screen awake. All optional, so failures are ignored
  let wake = null;
  function goFull() {
    if (!touchDevice || G.set.full === false) return;
    const so = window.screen.orientation, lock = () => { try { const p = so && so.lock && so.lock('landscape'); p && p.catch(() => {}); } catch (_) {} };
    if (document.fullscreenElement) return lock();
    try { const p = root.requestFullscreen && root.requestFullscreen({ navigationUI: 'hide' }); p && p.then(lock, () => {}); } catch (_) {}
  }
  const awake = on => { try { if (on && !wake && navigator.wakeLock) navigator.wakeLock.request('screen').then(w => { wake = w; w.addEventListener('release', () => { wake = null; }); }, () => {}); else if (!on && wake) wake.release().catch(() => {}); } catch (_) {} };
  async function startStage() {
    goFull(); G.state = 'loading';
    screen(`<div class="loading" role="status"><i></i><span data-e2="msg">Building the ${isSprint(G.stageK) ? 'sprint' : 'stage'}…</span></div>`);
    const say = m => { const e = els.screen.querySelector('[data-e2="msg"]'); e && (e.textContent = m); };
    try {
      const S = await stageData(G.R, G.stageK, say);
      if (root.hidden) return;
      say('Loading the car, trees and sky…'); const [, sky] = await Promise.all([loadKit(), loadSky(G.set.wx in WX ? G.set.wx : 'day')]);
      if (root.hidden) return;
      KIT.skyTex = sky; say('Planting coconut trees and laying tarmac…'); await sleep(30);
      disposeWorld();
      const q = quality(); G.q = q;
      renderer.setPixelRatio(q.dpr); resize();
      G.S = S; buildScene(S, q); G.tg = stageTargets(); post && post.grade(G.set.wx); carObj = buildCar(); buildGhost(); fx = buildFX(q); buildMini();
      els.ttl.textContent = `${G.opts.label} · ${stName()}`;
      els.road.innerHTML = S.st.ref || S.st.road ? `${S.st.ref ? `<span class="ref">${escH(S.st.ref)}</span>` : ''}<span>${escH(S.st.road || '')}</span>` : '';
      say('Warming up the engine…'); await renderer.compileAsync(scene, camera);
      if (root.hidden) return;
      begin();
      if (!S.elevOk) toast('No hill data right now, so this one is flatter', 'bad');
    } catch (e) {
      console.error(e);
      screen(`<div class="panel sm"><div class="eb">Road closed</div><h2>Couldn't build this stage</h2><p>One of the map services didn't answer (${escH(e.message || e)}). Try again in a moment.</p><div class="row"><button class="go" type="button" data-act="retry" data-focus>Try again</button><button class="ghost" type="button" data-act="back">Pick another stage</button></div></div>`);
      els.screen.querySelector('[data-act="retry"]').onclick = startStage; els.screen.querySelector('[data-act="back"]').onclick = showGarage;
    }
  }
  function begin() {
    audioInit(); awake(true); screen(''); root.focus({ preventScroll: true });
    resetCar(G.S.iStart - 14, 1.75); resetScore(); cam.init = false; acc = 0;
    if (fx) { fx.P.forEach(p => p.life = 0); fx.sk.C.fill(0); fx.sk.geo.attributes.color.needsUpdate = true; }
    loadGhost(); G.t = G.pen = G.resets = 0; G.cd = 3.2; G.lastCd = 4; G.state = 'countdown'; G.endShown = false; root.classList.add('cdn');
    Object.keys(keys).forEach(k => keys[k] = false);
  }
  function finish() {
    recordGhost(true); G.state = 'finished'; G.finT = performance.now(); breakCombo(false);
    toast('Stage complete!', 'good'); [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => blip(f, .3, .1, 'triangle'), i * 110));
  }
  function showEnd() {
    G.state = 'end';
    const prev = bestOf(), t = G.t, d = SC.total, pbT = !prev.time || t < prev.time, pbD = !prev.drift || d > prev.drift;
    store.set(bestKey(), { time: pbT ? t : prev.time, drift: pbD ? d : prev.drift });
    if (pbT) saveGhost();
    const mt = medalT(t), md = medalD(d), first = !prev.time;
    const upT = mt < 0 ? 2 : mt - 1, upD = md < 0 ? 2 : md - 1;   // next medal up
    const goal = upD >= 0 ? `${(G.tg.drift[upD] - d).toLocaleString()} more drift points for ${MEDALS[upD][1].toLowerCase()} ${MEDALS[upD][0]}` : '';
    const goalT = upT >= 0 && t > G.tg.time[upT] ? `${(t - G.tg.time[upT]).toFixed(1)} s quicker for ${MEDALS[upT][1].toLowerCase()} ${MEDALS[upT][0]}` : '';
    const nextK = G.stageK + 1 < G.R.stages.length ? G.stageK + 1 : null;
    screen(`<div class="panel sm">
      <div class="eb">${stName()} complete · ${escH(G.opts.label)}</div>
      <h2>${first ? 'You made it!' : pbT || pbD ? 'New personal best!' : 'So close. Again?'}</h2>
      <div class="res"><div><b>${mt >= 0 ? MEDALS[mt][0] + ' ' : ''}${fmt(t)}</b><span>time${pbT && !first ? ' ★ best' : ''}</span></div><div><b>${md >= 0 ? MEDALS[md][0] + ' ' : ''}${d.toLocaleString()}</b><span>drift points${pbD && !first ? ' ★ best' : ''}</span></div><div><b>${SC.best.toLocaleString()}</b><span>best combo</span></div></div>
      ${G.pen ? `<p>Includes ${G.pen} s of penalties${G.resets && t <= G.tg.time[0] ? '. Gold needs a run without being put back on the road' : ''}.</p>` : ''}
      ${goal || goalT ? `<p class="pb">Next: ${[goalT, goal].filter(Boolean).join(', or ')}.</p>` : '<p class="pb">Double gold. Nothing left to prove on this one.</p>'}
      <p>${prev.time ? `Previous best: ${fmt(prev.time)} · ${(prev.drift || 0).toLocaleString()} pts` : 'First run on this stage.'} ${G.S.st.km.toFixed(1)} km of real ${escH(G.S.st.ref || 'road')}${G.S.st.hairpins ? `, ${G.S.st.hairpins} hairpin${G.S.st.hairpins > 1 ? 's' : ''}` : ''}.</p>
      <div class="row"><button class="go" type="button" data-act="again" data-focus>Retry ↻</button>${nextK != null ? `<button class="ghost" type="button" data-act="next">${isSprint(G.stageK) ? 'Full stages' : 'Next stage'} ▶</button>` : ''}<button class="ghost" type="button" data-act="garage">${isSprint(G.stageK) ? 'Options' : 'Stages'}</button><button class="ghost" type="button" data-act="exit">Exit</button></div>
    </div>`);
    const sc = els.screen;
    sc.querySelector('[data-act="again"]').onclick = begin;
    const nx = sc.querySelector('[data-act="next"]'); nx && (nx.onclick = () => { if (isSprint(G.stageK)) { G.stageK = G.R.best; G.moreOpen = true; showGarage(); } else { G.stageK = nextK; startStage(); } });
    sc.querySelector('[data-act="garage"]').onclick = showGarage;
    sc.querySelector('[data-act="exit"]').onclick = () => exit();
  }
  function togglePause(force) {
    if (G.state === 'paused' && force !== true) { G.state = G.prev; awake(true); screen(''); root.focus({ preventScroll: true }); lastT = performance.now(); return; }
    if (G.state !== 'drive' && G.state !== 'countdown') return;
    G.prev = G.state; G.state = 'paused'; Object.keys(keys).forEach(k => keys[k] = false); Object.keys(touchIn).forEach(k => touchIn[k] = 0);
    screen(`<div class="panel sm" style="text-align:center"><div class="eb">Paused · ${fmt(G.t)}</div><h2>Chai break ☕</h2>
      <div class="row" style="justify-content:center"><button class="go" type="button" data-act="resume" data-focus>Resume</button><button class="ghost" type="button" data-act="restart">Restart</button><button class="ghost" type="button" data-act="garage">Stages &amp; options</button><button class="ghost" type="button" data-act="exit">Exit</button></div></div>`);
    const sc = els.screen;
    sc.querySelector('[data-act="resume"]').onclick = () => togglePause();
    sc.querySelector('[data-act="restart"]').onclick = begin;
    sc.querySelector('[data-act="garage"]').onclick = showGarage;
    sc.querySelector('[data-act="exit"]').onclick = () => exit();
  }

  function resize() {
    if (!renderer || !root || root.hidden) return;
    renderer.setSize(innerWidth, innerHeight, false);
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
    if (post) { const v = renderer.getDrawingBufferSize(new THREE.Vector2()); post.setSize(v.x, v.y); }
    if (fx) fx.mat.uniforms.uScale.value = innerHeight * renderer.getPixelRatio() / (2 * Math.tan(rad(camera.fov) / 2));
  }

  /* ========================================================= lifecycle */
  async function start(opts) {
    buildDOM();
    G.opts = opts; root.hidden = false; document.documentElement.style.overflow = 'hidden';
    root.classList.toggle('tilt', G.set.steer === 'tilt' && touchDevice);
    root.querySelector('[data-a="mute"]').textContent = muted ? '♪̸' : '♪';
    screen(`<div class="loading" role="status"><i></i><span data-e2="msg">Starting the engine…</span></div>`);
    const say = m => { const e = els.screen.querySelector('[data-e2="msg"]'); e && (e.textContent = m); };
    try {
      if (!supported()) { screen(`<div class="panel sm"><div class="eb">Couldn't start</div><h2>This browser can't draw 3D</h2><p>The game needs WebGL. Try the latest Chrome, or turn on hardware acceleration in the browser's settings.</p><div class="row"><button class="ghost" type="button" data-act="exit" data-focus>Back</button></div></div>`); els.screen.querySelector('[data-act="exit"]').onclick = () => exit(); return; }
      await loadThree();
      if (!renderer) {
        const q = quality();
        const gl2 = (() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch (_) { return false; } })();
        renderer = new THREE.WebGLRenderer({ canvas: glc, antialias: !gl2 && q.aa, powerPreference: 'high-performance' });
        renderer.debug.checkShaderErrors = /[?&]dgdebug\b/.test(location.search);   // the check stalls phones while shaders compile
        renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1;
        renderer.setPixelRatio(q.dpr);
        if (renderer.capabilities.isWebGL2) { try { post = buildPost(q); renderer.toneMapping = THREE.NoToneMapping; } catch (e) { post = null; } }
        camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, .1, 12000);
      }
      resize();
      cancelAnimationFrame(raf); lastT = performance.now(); raf = requestAnimationFrame(frame);
      if (!G.R || G.R.label !== opts.label) { G.R = await analyseRoute(opts, say); G.R.label = opts.label; G.stageK = 0; }
      if (root.hidden) return;
      showGarage();
    } catch (e) {
      console.error(e);
      screen(`<div class="panel sm"><div class="eb">Couldn't start</div><h2>The 3D game didn't load</h2><p>${escH(e.message || String(e))}. Check your connection.</p><div class="row"><button class="go" type="button" data-act="retry" data-focus>Try again</button><button class="ghost" type="button" data-act="exit">Back</button></div></div>`);
      els.screen.querySelector('[data-act="retry"]').onclick = () => start(opts);
      els.screen.querySelector('[data-act="exit"]').onclick = () => exit();
    }
  }
  function exit(silent) {
    if (!root || root.hidden) return;
    root.hidden = true; G.state = 'idle'; cancelAnimationFrame(raf); awake(false); if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
    Object.keys(keys).forEach(k => keys[k] = false); Object.keys(touchIn).forEach(k => touchIn[k] = 0);
    disposeWorld(); if (renderer) { renderer.renderLists.dispose(); }
    if (AU.ac) { audioUpdate(false); setTimeout(() => AU.ac && AU.ac.suspend && AU.ac.suspend(), 250); }
    document.documentElement.style.overflow = G.opts && G.opts.keepScrollLock ? 'hidden' : '';
    if (silent !== true) { const cb = G.opts && G.opts.onExit; cb && cb(); }
  }
  function supported() { try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch (_) { return false; } }

  window.Drift3D = { start, exit, get active() { return !!root && !root.hidden; } };
  if (/[?&]dgdebug\b/.test(location.search)) window.__d3 = { G, C, SC, get W3() { return W3; }, get scene() { return scene; }, get renderer() { return renderer; }, get camera() { return camera; }, get post() { return post; }, keys, touchIn };
})();
