// Turns a route string ("XOPLI UG448 IKBIX PEAKY ORL ... SIE CAMRN5") into an
// ordered list of points with coordinates, expanding airways, SIDs and STARs.

import { distanceNm, destinationPoint, parseCoordPart } from './geo.js';

const SKIP_WORDS = new Set(['DCT', 'DIRECT', 'SID', 'STAR', 'IFR', 'VFR']);
const SPEED_LEVEL = /^[NKM]\d{3,4}[FASM]\d{3,4}$/; // N0450F350
// What can follow a point after a slash: N0454F270, M076, F250, N0440VFR, or a delay such as D0+10.
const POINT_SUFFIX = /\/(?:[NKM]\d{3,4}(?:[FASM]\d{3,4}|VFR)?|[FASM]\d{3,4}|D\d+(?:\+\d+)?)$/;
const AIRWAY_LIKE = /^[A-Z]{1,3}\d{1,4}[A-Z]?$/;   // J53, Q135, UG448, V44
const PROC_LIKE = /^([A-Z]{3,6})(\d)$/;            // CAMRN5, DEEZZ6
const FIX_RADIAL_DIST = /^([A-Z]{2,5})(\d{3})(\d{3})$/; // SIE067029

// ---------------------------------------------------------------- coordinates

function dms(d, m, s) {
  return Number(d) + Number(m || 0) / 60 + Number(s || 0) / 3600;
}

// Lat/long written as a single route token. Returns {lat, lon} or null.
export function parseCoordToken(tok) {
  let m;
  // 43.00°N/53.00°W, 43°30'N/53°15'W
  if (/[°º]/.test(tok)) {
    const parts = tok.replace(/º/g, '°').split(/[\/,]/);
    const lat = parseCoordPart(parts[0], true);
    const lon = parseCoordPart(parts[1], false);
    return parts.length === 2 && lat != null && lon != null ? check(lat, lon) : null;
  }
  // 46N078W, 4620N07805W, 3407N/11830W, 340730N/1183015W
  if ((m = tok.match(/^(\d{2})(\d{2})?(\d{2})?([NS])\/?(\d{3})(\d{2})?(\d{2})?([EW])$/))) {
    return check(sign(dms(m[1], m[2], m[3]), m[4]), sign(dms(m[5], m[6], m[7]), m[8]));
  }
  // N34W118, N3407W11830
  if ((m = tok.match(/^([NS])(\d{2})(\d{2})?(\d{2})?\/?([EW])(\d{3})(\d{2})?(\d{2})?$/))) {
    return check(sign(dms(m[2], m[3], m[4]), m[1]), sign(dms(m[6], m[7], m[8]), m[5]));
  }
  // 34.12N/118.5W
  if ((m = tok.match(/^(\d{1,2}(?:\.\d+)?)([NS])[\/,]?(\d{1,3}(?:\.\d+)?)([EW])$/))) {
    return check(sign(Number(m[1]), m[2]), sign(Number(m[3]), m[4]));
  }
  // 34.12/-118.5
  if ((m = tok.match(/^(-?\d{1,2}(?:\.\d+)?)[\/,](-?\d{1,3}(?:\.\d+)?)$/))) {
    return check(Number(m[1]), Number(m[2]));
  }
  // ARINC 424 shorthand: 5050N = N50 W050, 50N60 = N50 W160
  if ((m = tok.match(/^(\d{2})(\d{2})([NESW])$/))) return arinc(+m[1], +m[2], m[3]);
  if ((m = tok.match(/^(\d{2})([NESW])(\d{2})$/))) return arinc(+m[1], 100 + +m[3], m[2]);
  return null;
}

function sign(v, hemi) {
  return hemi === 'S' || hemi === 'W' ? -v : v;
}
function check(lat, lon) {
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}
function arinc(lat, lon, letter) {
  const south = letter === 'S' || letter === 'W';
  const west = letter === 'N' || letter === 'W';
  return check(south ? -lat : lat, west ? -lon : lon);
}

// ---------------------------------------------------------------- tokens

export function tokenize(text) {
  const out = [];
  for (let raw of String(text || '').toUpperCase().split(/\s+/)) {
    raw = raw.replace(/^[,;]+|[,;]+$/g, '');
    if (!raw) continue;
    // Speed, level and delay don't move the line, so drop them before reading the point.
    while (POINT_SUFFIX.test(raw)) raw = raw.replace(POINT_SUFFIX, '');
    const coord = parseCoordToken(raw);
    // A lat/long that can't be read stays in one piece, so the page can show it as typed.
    if (coord || /^-?\d+(\.\d+)?[°º\/,]/.test(raw)) {
      out.push(coord ? { text: raw, coord } : { text: raw });
      continue;
    }
    // "KMCO..ORL.J53.CRG" uses dots as separators.
    for (const part of raw.split('/')[0].split('.')) {
      if (!part || SKIP_WORDS.has(part) || SPEED_LEVEL.test(part)) continue;
      out.push({ text: part });
    }
  }
  return out;
}

// ---------------------------------------------------------------- lookups

function dedupeByPlace(list) {
  const out = [];
  for (const c of list) {
    if (!out.some((o) => distanceNm(o, c) < 3)) out.push(c);
  }
  return out;
}

function pointCandidates(nav, custom, id, airportFirst) {
  if (custom.has(id)) {
    const c = custom.get(id);
    return [{ id, lat: c.lat, lon: c.lon, kind: 'custom', src: 'custom' }];
  }
  const navs = nav.navaids.get(id) || [];
  const fixes = nav.fixes.get(id) || [];
  const apts = nav.airports.get(id) || [];
  let list;
  if (airportFirst) list = apts.length ? apts : [...navs, ...fixes];
  else list = navs.length || fixes.length ? [...navs, ...fixes] : apts;
  if (!list.length && nav.fallbackLoaded) list = nav.fallbackFixes.get(id) || [];
  return dedupeByPlace(list);
}

function airwayName(nav, tok) {
  if (nav.hasAirway(tok)) return tok;
  // Upper airways (UG448) usually overlie the lower airway of the same number (G448).
  if (tok.length > 2 && tok[0] === 'U' && nav.hasAirway(tok.slice(1))) return tok.slice(1);
  return null;
}

function findProcedures(nav, tok) {
  if (nav.procedures.has(tok)) return { procs: nav.procedures.get(tok), name: tok };
  const m = tok.match(PROC_LIKE);
  if (!m) return null;
  // The route may quote last cycle's revision number (CAMRN4 vs CAMRN5).
  for (let n = 1; n <= 9; n++) {
    const alt = m[1] + n;
    if (nav.procedures.has(alt)) return { procs: nav.procedures.get(alt), name: alt };
  }
  return null;
}

// Describes a bare {id, lat, lon} point from an airway or procedure.
function describe(nav, p, src) {
  const navaid = (nav.navaids.get(p.id) || []).find((n) => distanceNm(n, p) < 3);
  if (navaid) return { ...navaid, lat: p.lat, lon: p.lon, src };
  return { id: p.id, lat: p.lat, lon: p.lon, kind: 'fix', src };
}

// ---------------------------------------------------------------- airways

function pathOnChains(chains, a, b) {
  const graph = new Map(); // id -> { pt, next: Set<id> }
  const node = (p) => {
    let n = graph.get(p.id);
    if (!n) graph.set(p.id, (n = { pt: p, next: new Set() }));
    return n;
  };
  for (const chain of chains) {
    for (let i = 0; i < chain.length; i++) {
      const n = node(chain[i]);
      if (i > 0) {
        n.next.add(chain[i - 1].id);
        node(chain[i - 1]).next.add(chain[i].id);
      }
    }
  }
  // Match by name, or by position if the fix has been renamed since the data was made.
  const locate = (p) => {
    const byId = graph.get(p.id);
    if (byId && distanceNm(byId.pt, p) < 30) return p.id;
    let best = null, bestD = 3;
    for (const [id, n] of graph) {
      const d = distanceNm(n.pt, p);
      if (d < bestD) { best = id; bestD = d; }
    }
    return best;
  };
  const start = locate(a), end = locate(b);
  if (!start || !end || start === end) return null;

  const cameFrom = new Map([[start, null]]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    if (cur === end) break;
    for (const nx of graph.get(cur).next) {
      if (!cameFrom.has(nx)) { cameFrom.set(nx, cur); queue.push(nx); }
    }
  }
  if (!cameFrom.has(end)) return null;
  const path = [];
  for (let id = cameFrom.get(end); id && id !== start; id = cameFrom.get(id)) path.unshift(graph.get(id).pt);
  return path; // intermediate points only
}

function expandAirway(nav, name, a, b) {
  const primary = nav.airways.get(name);
  if (primary) {
    const pts = pathOnChains(primary, a, b);
    if (pts) return { pts, src: 'faa' };
  }
  const fallback = nav.fallbackAirways.get(name);
  if (fallback) {
    const pts = pathOnChains(fallback, a, b);
    if (pts) return { pts, src: 'old' };
  }
  return null;
}

// ---------------------------------------------------------------- SIDs / STARs

const indexOfId = (route, id) => route.pts.findIndex((p) => p.id === id);

function pickBody(bodies, apt) {
  let best = null, bestScore = -1;
  for (const b of bodies) {
    const hits = apt ? b.assoc.filter((x) => x === apt || x.startsWith(apt + '/')).length : 0;
    const score = hits * 1000 + b.assoc.length;
    if (score > bestScore) { best = b; bestScore = score; }
  }
  return best;
}

function pickProcedure(procs, type, apt, fixId) {
  const list = procs.filter((p) => p.type === type);
  return (
    (apt && list.find((p) => p.airports.includes(apt))) ||
    (fixId && list.find((p) => p.routes.some((r) => indexOfId(r, fixId) >= 0))) ||
    list[0]
  );
}

// STAR: enter at entryId (a transition's first fix, or a fix on the common route) and fly to the end.
function expandStar(proc, entryId, apt) {
  const bodies = proc.routes.filter((r) => r.kind === 'B');
  const trans = proc.routes.filter((r) => r.kind === 'T');
  const viaTransition = (t, from) => {
    const head = t.pts.slice(from);
    const join = head[head.length - 1].id;
    const body = pickBody(bodies.filter((b) => indexOfId(b, join) >= 0), apt);
    return body ? head.concat(body.pts.slice(indexOfId(body, join) + 1)) : head;
  };
  if (entryId) {
    let t = trans.find((r) => r.pts[0].id === entryId);
    if (t) return { pts: viaTransition(t, 0), joined: true };
    const withEntry = bodies.filter((b) => indexOfId(b, entryId) >= 0);
    if (withEntry.length) {
      const b = pickBody(withEntry, apt);
      return { pts: b.pts.slice(indexOfId(b, entryId)), joined: true };
    }
    t = trans.find((r) => indexOfId(r, entryId) > 0);
    if (t) return { pts: viaTransition(t, indexOfId(t, entryId)), joined: true };
  }
  const b = pickBody(bodies, apt);
  return { pts: b ? b.pts.slice() : [], joined: false };
}

// SID: fly the departure from its start out to exitId (a transition's last fix, or a fix on the common route).
function expandSid(proc, exitId, apt) {
  const bodies = proc.routes.filter((r) => r.kind === 'B');
  const trans = proc.routes.filter((r) => r.kind === 'T');
  const viaTransition = (t, to) => {
    const tail = t.pts.slice(0, to + 1);
    const join = tail[0].id;
    const body = pickBody(bodies.filter((b) => indexOfId(b, join) >= 0), apt);
    return body ? body.pts.slice(0, indexOfId(body, join)).concat(tail) : tail;
  };
  if (exitId) {
    let t = trans.find((r) => r.pts[r.pts.length - 1].id === exitId);
    if (t) return { pts: viaTransition(t, t.pts.length - 1), joined: true };
    const withExit = bodies.filter((b) => indexOfId(b, exitId) >= 0);
    if (withExit.length) {
      const b = pickBody(withExit, apt);
      return { pts: b.pts.slice(0, indexOfId(b, exitId) + 1), joined: true };
    }
    t = trans.find((r) => indexOfId(r, exitId) >= 0);
    if (t) return { pts: viaTransition(t, indexOfId(t, exitId)), joined: true };
  }
  const b = pickBody(bodies, apt);
  return { pts: b ? b.pts.slice() : [], joined: false };
}

// ---------------------------------------------------------------- decode

/**
 * @param {{origin?: string, route: string, destination?: string}} input
 * @param {import('./navdata.js').NavData} nav
 * @param {Map<string, {lat:number, lon:number}>} custom  fixes the user typed in
 * @returns {{points: object[], issues: object[], unknownFixes: string[], wantsFallback: boolean}}
 */
export function decodeRoute(input, nav, custom = new Map()) {
  const issues = [];
  const unknownFixes = [];
  let wantsFallback = false;
  const note = (level, text) => issues.push({ level, text });

  // 1. Classify every token.
  const tokens = tokenize(input.route);
  const els = [];
  const endpoint = (text, role) => {
    const id = String(text || '').trim().toUpperCase();
    if (!id) return;
    const cands = pointCandidates(nav, custom, id, true);
    if (cands.length) els.push({ type: 'point', token: id, cands, role });
    else note('error', `${role === 'origin' ? 'Departure' : 'Destination'} airport ${id} isn't in the nav data — left out.`);
  };

  endpoint(input.origin, 'origin');
  tokens.forEach((t, i) => {
    const tok = t.text;
    const middle = i > 0 && i < tokens.length - 1;
    if (t.coord) {
      els.push({ type: 'point', token: tok, cands: [{ id: tok, ...t.coord, kind: 'coord', src: 'coord' }] });
      return;
    }
    if (!custom.has(tok)) {
      const awy = middle && AIRWAY_LIKE.test(tok) ? airwayName(nav, tok) : null;
      if (awy) { els.push({ type: 'airway', token: tok, name: awy }); return; }
      const found = findProcedures(nav, tok);
      if (found) { els.push({ type: 'proc', token: tok, ...found }); return; }
    }
    const cands = pointCandidates(nav, custom, tok, false);
    if (cands.length) { els.push({ type: 'point', token: tok, cands }); return; }

    const frd = tok.match(FIX_RADIAL_DIST);
    if (frd) {
      const base = pointCandidates(nav, custom, frd[1], false);
      if (base.length) {
        els.push({ type: 'point', token: tok, cands: base, frd: { radial: +frd[2], dist: +frd[3] } });
        return;
      }
    }
    if (AIRWAY_LIKE.test(tok)) els.push({ type: 'unknownAirway', token: tok });
    else if (PROC_LIKE.test(tok)) els.push({ type: 'unknownProc', token: tok });
    else els.push({ type: 'unknownFix', token: tok });
  });
  endpoint(input.destination, 'destination');

  // 2. Pick the right candidate where a name exists in more than one place:
  //    the one closest to its nearest already-known neighbour in the route.
  const points = els.filter((e) => e.type === 'point');
  for (const e of points) if (e.cands.length === 1) e.pt = e.cands[0];
  points.forEach((e, i) => {
    if (e.pt) return;
    let ref = null;
    for (let d = 1; d < points.length && !ref; d++) {
      ref = (points[i - d] && points[i - d].pt) || (points[i + d] && points[i + d].pt) || null;
    }
    e.pt = ref
      ? e.cands.reduce((best, c) => (distanceNm(c, ref) < distanceNm(best, ref) ? c : best))
      : e.cands[0];
  });
  for (const e of points) {
    if (!e.frd) continue;
    const bearing = e.frd.radial + (e.pt.magvar || 0);
    e.pt = { id: e.token, ...destinationPoint(e.pt, bearing, e.frd.dist), kind: 'coord', src: 'coord' };
  }

  // Airports at the ends tell us which runway-specific SID/STAR branch to use.
  const firstPt = points[0] && points[0].pt;
  const lastPt = points.length ? points[points.length - 1].pt : null;
  const originApt = firstPt && firstPt.kind === 'apt' ? firstPt.lid || firstPt.id : null;
  const destApt = lastPt && lastPt.kind === 'apt' ? lastPt.lid || lastPt.id : null;

  // 3. Walk the route and expand airways and procedures.
  const out = [];
  const push = (pt, extra) => {
    const last = out[out.length - 1];
    if (last && distanceNm(last, pt) < 0.5) {
      if (extra.filed && !last.filed) Object.assign(last, pt, extra); // the filed fix wins over a procedure's copy
      return;
    }
    out.push({ ...pt, ...extra });
  };
  const resolved = (e) => (e && e.type === 'point' ? e.pt : null);

  els.forEach((e, i) => {
    const prev = resolved(els[i - 1]);
    const next = resolved(els[i + 1]);
    switch (e.type) {
      case 'point':
        push(e.pt, { filed: true });
        break;

      case 'airway': {
        if (!prev || !next) {
          note('warn', `${e.token}: needs a known fix on both sides to follow the airway — skipped.`);
          break;
        }
        const path = expandAirway(nav, e.name, prev, next);
        if (!path) {
          if (!nav.fallbackLoaded) wantsFallback = true;
          note('warn', `${e.token}: couldn't find ${prev.id} → ${next.id} on this airway — drawn as a direct leg.`);
          break;
        }
        if (e.name !== e.token) note('info', `${e.token} isn't in the nav data; followed ${e.name} instead.`);
        if (path.src === 'old') note('info', `${e.token} comes from 2013 open data — its fixes may have changed.`);
        for (const p of path.pts) push(describe(nav, p, path.src), { filed: false, via: e.token });
        break;
      }

      case 'unknownAirway':
        if (!nav.fallbackLoaded) wantsFallback = true;
        note('warn', prev && next
          ? `Airway ${e.token} isn't in the nav data — ${prev.id} → ${next.id} drawn as a direct leg.`
          : `Airway ${e.token} isn't in the nav data — skipped.`);
        break;

      case 'proc': {
        const hasSid = e.procs.some((p) => p.type === 'D');
        const hasStar = e.procs.some((p) => p.type === 'S');
        const atStart = out.every((p) => p.kind === 'apt');
        const asSid = hasSid && (atStart || !hasStar);
        const label = asSid ? 'departure' : 'arrival';
        const anchor = asSid ? next : prev;
        const apt = asSid ? originApt : destApt;
        const proc = pickProcedure(e.procs, asSid ? 'D' : 'S', apt, anchor && anchor.id);
        const result = asSid ? expandSid(proc, anchor && anchor.id, apt) : expandStar(proc, anchor && anchor.id, apt);
        if (e.name !== e.token) note('info', `${e.token} isn't in the current data; used ${e.name} instead.`);
        if (!result.pts.length) {
          note('info', `${e.name} ${label} has no fixed route in the data — skipped.`);
          break;
        }
        if (!result.joined && anchor) {
          note('info', `${anchor.id} isn't on the ${e.name} ${label}; added its main route.`);
        }
        for (const p of result.pts) push(describe(nav, p, 'faa'), { filed: false, via: e.name });
        break;
      }

      case 'unknownProc':
        note('warn', `${e.token} looks like a SID/STAR that isn't in the FAA data — skipped.`);
        break;

      case 'unknownFix':
        if (!nav.fallbackLoaded) wantsFallback = true;
        unknownFixes.push(e.token);
        break;
    }
  });

  for (const p of out) {
    if (p.src === 'old' && !p.via) note('info', `${p.id} comes from 2013 open data — check its position.`);
    if (p.src === 'extra') note('info', `${p.id} isn't in the FAA data; its position comes from ${p.from} — check it.`);
  }
  for (let i = 1; i < out.length; i++) {
    const d = distanceNm(out[i - 1], out[i]);
    if (d > 2000) note('info', `${out[i - 1].id} → ${out[i].id} is ${Math.round(d).toLocaleString()} NM — check both fixes are the ones you meant.`);
  }

  return { points: out, issues, unknownFixes: [...new Set(unknownFixes)], wantsFallback };
}
