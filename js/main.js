import { NavData } from './navdata.js';
import { decodeRoute } from './route.js';
import { buildGpx } from './gpx.js';
import { looksLikeFpl, parseFpl } from './fpl.js';
import { densify, distanceNm, parseCoordPart } from './geo.js';

const EXAMPLE = {
  route: 'XOPLI UG448 IKBIX PEAKY ORL CRG VIYAP JROSS Q135 ELMSZ CHIEZ Q161 KALDA Q108 SIE CAMRN5',
  origin: '',
  destination: 'KJFK',
};

const $ = (id) => document.getElementById(id);
const el = {
  route: $('route'), origin: $('origin'), destination: $('destination'),
  labels: $('labels'), lineType: $('lineType'),
  download: $('download'), example: $('example'),
  openFile: $('openFile'), fileInput: $('fileInput'),
  summary: $('summary'), issues: $('issues'),
  pasteBox: $('pasteBox'), pasteText: $('pasteText'), pasteApply: $('pasteApply'),
  customBox: $('customBox'), customList: $('customList'),
  tbody: document.querySelector('#waypoints tbody'),
  dataInfo: $('dataInfo'), mapNote: $('mapNote'),
};

const nav = new NavData();
let ready = false;
let result = { points: [], issues: [], unknownFixes: [] };
let runId = 0;

// ---------------------------------------------------------------- saved state

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  },
};

const custom = new Map(Object.entries(store.get('rtg.custom', {})));
const saveCustom = () => store.set('rtg.custom', Object.fromEntries(custom));

function restoreInputs() {
  const saved = store.get('rtg.inputs', {});
  el.route.value = saved.route || '';
  el.origin.value = saved.origin || '';
  el.destination.value = saved.destination || '';
  if (saved.labels) el.labels.value = saved.labels;
  if (saved.lineType) el.lineType.value = saved.lineType;
}
function saveInputs() {
  store.set('rtg.inputs', {
    route: el.route.value, origin: el.origin.value, destination: el.destination.value,
    labels: el.labels.value, lineType: el.lineType.value,
  });
}

// ---------------------------------------------------------------- flight plan files

// The last .fpl opened: { text, points, missing }. Its points are used as they are while
// the route box still holds the text it filled in.
let plan = store.get('rtg.plan', null);

// Returns an error message, or '' if the file was read.
function importPlan(text) {
  try {
    const { points, missing } = parseFpl(text);
    plan = { text: points.map((p) => p.id).join(' '), points, missing };
    store.set('rtg.plan', plan);
    el.route.value = plan.text;
    el.origin.value = el.destination.value = '';
    return '';
  } catch (err) {
    return err.message;
  }
}

async function openPlanFile(file) {
  if (!file) return;
  update(importPlan(await file.text()));
}

const planInUse = () => plan && el.route.value === plan.text && !el.origin.value.trim() && !el.destination.value.trim();

function planResult() {
  const issues = [{ level: 'info', text: 'Every position comes from the flight plan file.' }];
  if (plan.missing.length) issues.push({ level: 'warn', text: `The file has no position for ${plan.missing.join(', ')}, so it's left out of the line.` });
  return { points: plan.points, issues, unknownFixes: [] };
}

// Fixes the person typed in, plus any from the last flight plan file that the nav data doesn't have.
function ownFixes() {
  const own = new Map();
  for (const p of plan ? plan.points : []) {
    if (p.kind === 'fix' && !nav.fixes.has(p.id) && !nav.navaids.has(p.id) && !nav.airports.has(p.id)) own.set(p.id, p);
  }
  for (const [id, c] of custom) own.set(id, c);
  return own;
}

// ---------------------------------------------------------------- map

let map = null, layer = null;
function initMap() {
  if (!window.L) { el.mapNote.hidden = false; return; }
  map = L.map('map', { worldCopyJump: true }).setView([37, -92], 4);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 12,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  layer = L.layerGroup().addTo(map);
  // The map box grows and shrinks with the panel beside it.
  new ResizeObserver(() => map.invalidateSize({ animate: false })).observe($('map'));
}

function drawMap(points) {
  if (!map) return;
  map.invalidateSize({ animate: false });
  layer.clearLayers();
  if (!points.length) return;
  const line = densify(points).map((p) => [p.lat, p.lon]);
  L.polyline(line, { color: '#c2188f', weight: 3, opacity: 0.95 }).addTo(layer);
  for (const p of points) {
    const marker = L.circleMarker([p.lat, p.lon], {
      radius: p.filed ? 4.5 : 3, weight: 1.5, color: '#ffffff', fillColor: p.filed ? '#c2188f' : '#7b8aa0', fillOpacity: 1,
    }).addTo(layer);
    if (p.filed) marker.bindTooltip(p.id, { permanent: true, direction: 'top', offset: [0, -4], className: 'wp-label' });
    else marker.bindTooltip(p.id, { direction: 'top', className: 'wp-label' });
  }
  map.fitBounds(L.latLngBounds(line), { padding: [28, 28], maxZoom: 9, animate: false });
}

// ---------------------------------------------------------------- rendering

const TYPE_LABEL = { apt: 'Airport', fix: 'Fix', coord: 'Lat/long', custom: 'Your fix' };
const fmt = (n) => Math.round(n).toLocaleString('en-US');

function node(tag, props = {}, children = []) {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) n.append(c);
  return n;
}

function renderTable(points) {
  el.tbody.replaceChildren();
  if (!points.length) {
    el.tbody.append(node('tr', { className: 'empty' }, node('td', { colSpan: 8, textContent: 'Waypoints will be listed here.' })));
    return;
  }
  let total = 0;
  points.forEach((p, i) => {
    const leg = i ? distanceNm(points[i - 1], p) : 0;
    total += leg;
    const idCell = node('td', { className: 'id', textContent: p.id });
    if (p.name) idCell.append(node('span', { className: 'sub', textContent: p.name }));
    if (p.src === 'old') idCell.append(node('span', { className: 'tag', textContent: '2013 data', title: 'From older open data; position may be out of date' }));
    if (p.src === 'extra') idCell.append(node('span', { className: 'tag', textContent: p.from, title: 'Not from the FAA data; check its position' }));
    el.tbody.append(node('tr', { className: p.filed ? '' : 'along' }, [
      node('td', { className: 'n', textContent: String(i + 1) }),
      idCell,
      node('td', { textContent: p.kind === 'nav' ? p.type : TYPE_LABEL[p.kind] || '' }),
      node('td', { textContent: p.via || '' }),
      node('td', { className: 'n', textContent: p.lat.toFixed(4) }),
      node('td', { className: 'n', textContent: p.lon.toFixed(4) }),
      node('td', { className: 'n', textContent: i ? fmt(leg) : '' }),
      node('td', { className: 'n', textContent: i ? fmt(total) : '' }),
    ]));
  });
}

// Opens OpenNav's search for a fix in a new tab. Their search only accepts a posted form, so a plain link won't do.
function openNavLookup(id) {
  return node('form', { className: 'lookup', method: 'post', action: 'https://opennav.com/search', target: '_blank', rel: 'noopener' }, [
    node('input', { type: 'hidden', name: 'q', value: id }),
    node('button', { type: 'submit', className: 'link', textContent: `Look up ${id} on OpenNav` }),
  ]);
}

function renderIssues() {
  el.issues.replaceChildren();
  for (const id of result.unknownFixes) {
    const lat = node('input', { type: 'text', placeholder: 'Latitude', ariaLabel: `${id} latitude`, autocomplete: 'off' });
    const lon = node('input', { type: 'text', placeholder: 'Longitude', ariaLabel: `${id} longitude`, autocomplete: 'off' });
    const hint = node('span', { className: 'hint', textContent: 'Decimal (15.25, -81.5) or degrees and minutes (N15 15.0, W081 30.0).' });
    const form = node('form', { className: 'fixform' }, [lat, lon, node('button', { type: 'submit', textContent: 'Add' }), hint]);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const la = parseCoordPart(lat.value, true), lo = parseCoordPart(lon.value, false);
      if (la == null || lo == null) {
        hint.textContent = la == null ? "That latitude doesn't look right — try 15.25 or N15 15.0." : "That longitude doesn't look right — try -81.5 or W081 30.0.";
        (la == null ? lat : lon).focus();
        return;
      }
      custom.set(id, { lat: la, lon: lo });
      saveCustom();
      update();
    });
    const item = node('li', { className: 'issue error' }, [
      node('strong', { textContent: id }),
      " isn't in the nav data, so it's left out of the line. Add its position to include it:",
      form,
    ]);
    if (/^[A-Z]{2,5}$/.test(id)) item.append(openNavLookup(id));
    el.issues.append(item);
  }
  for (const issue of result.issues) {
    el.issues.append(node('li', { className: `issue ${issue.level}`, textContent: issue.text }));
  }
  el.pasteBox.hidden = result.unknownFixes.length === 0;
}

function renderCustom() {
  el.customList.replaceChildren();
  for (const [id, c] of custom) {
    const remove = node('button', { type: 'button', textContent: '×', title: `Forget ${id}`, ariaLabel: `Forget ${id}` });
    remove.addEventListener('click', () => { custom.delete(id); saveCustom(); update(); });
    el.customList.append(node('li', {}, [`${id} ${c.lat.toFixed(4)}, ${c.lon.toFixed(4)}`, remove]));
  }
  el.customBox.hidden = custom.size === 0;
}

function renderSummary() {
  const pts = result.points;
  el.summary.classList.toggle('idle', pts.length < 2);
  if (!el.route.value.trim() && pts.length < 2) {
    el.summary.textContent = 'Paste a route above to get started.';
  } else if (pts.length < 2) {
    el.summary.textContent = 'Need at least two known points to draw a line.';
  } else {
    let total = 0;
    for (let i = 1; i < pts.length; i++) total += distanceNm(pts[i - 1], pts[i]);
    el.summary.textContent = `${pts[0].id} → ${pts[pts.length - 1].id} · ${pts.length} waypoints · ${fmt(total)} NM`;
  }
  el.download.disabled = pts.length < 2;
}

// ---------------------------------------------------------------- decode

async function update(fileError = '') {
  if (!ready) return;
  let unreadable = false; // a pasted flight plan that can't be parsed
  if (looksLikeFpl(el.route.value)) {
    fileError = importPlan(el.route.value);
    unreadable = Boolean(fileError);
  }
  saveInputs();
  const id = ++runId;
  const input = { route: el.route.value, origin: el.origin.value, destination: el.destination.value };
  const own = ownFixes();
  let r = unreadable ? { points: [], issues: [], unknownFixes: [] } : planInUse() ? planResult() : decodeRoute(input, nav, own);
  if (r.wantsFallback && !nav.fallbackLoaded) {
    try {
      await nav.loadFallback();
      if (id !== runId) return; // a newer edit superseded this one
      r = decodeRoute(input, nav, own);
    } catch (err) {
      r.issues.push({ level: 'info', text: "Couldn't load the extra worldwide fix list, so only FAA and OurAirports data was searched." });
    }
  }
  if (fileError) r.issues.unshift({ level: 'error', text: fileError });
  result = r;
  renderSummary();
  renderIssues();
  renderCustom();
  renderTable(r.points);
  drawMap(r.points);
}

let timer = 0;
const updateSoon = () => { clearTimeout(timer); timer = setTimeout(() => update(), 200); };

// ---------------------------------------------------------------- actions

function download() {
  const pts = result.points;
  if (pts.length < 2) return;
  const first = pts[0].id, last = pts[pts.length - 1].id;
  const gpx = buildGpx({ name: `${first} to ${last}`, points: pts, lineType: el.lineType.value, labels: el.labels.value });
  const url = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
  const a = node('a', { href: url, download: `${first}-${last}`.replace(/[^A-Za-z0-9-]+/g, '_') + '.gpx' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Accepts rows copied from FlightAware's decoded route table, or "NAME lat lon" lines.
function applyPastedFixes() {
  const wanted = new Set(result.unknownFixes);
  let added = 0;
  for (const line of el.pasteText.value.toUpperCase().split(/\r?\n/)) {
    const cells = line.split(/[\s,;]+/).filter(Boolean);
    const name = cells.find((c) => wanted.has(c));
    const nums = cells.filter((c) => /^-?\d{1,3}\.\d+$/.test(c)).map(Number);
    if (!name || nums.length < 2 || Math.abs(nums[0]) > 90 || Math.abs(nums[1]) > 180) continue;
    custom.set(name, { lat: nums[0], lon: nums[1] });
    added++;
  }
  if (added) {
    el.pasteText.value = '';
    saveCustom();
    update();
  } else {
    el.pasteText.focus();
    el.pasteText.placeholder = `No rows matched ${[...wanted].join(', ')}. Each line needs the fix name plus decimal latitude and longitude.`;
    el.pasteText.value = '';
  }
}

// ---------------------------------------------------------------- start

restoreInputs();
initMap();
renderTable([]);
renderCustom();

el.openFile.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', () => {
  openPlanFile(el.fileInput.files[0]);
  el.fileInput.value = ''; // so the same file can be picked again
});
el.route.addEventListener('paste', (ev) => {
  const file = ev.clipboardData && ev.clipboardData.files[0];
  if (file) { ev.preventDefault(); openPlanFile(file); }
});
for (const input of [el.route, el.origin, el.destination]) input.addEventListener('input', updateSoon);
el.labels.addEventListener('change', saveInputs);
el.lineType.addEventListener('change', saveInputs);
el.download.addEventListener('click', download);
el.pasteApply.addEventListener('click', applyPastedFixes);
el.example.addEventListener('click', () => {
  el.route.value = EXAMPLE.route;
  el.origin.value = EXAMPLE.origin;
  el.destination.value = EXAMPLE.destination;
  update();
});

nav.load().then(
  () => {
    ready = true;
    el.dataInfo.textContent = `Navigation data: FAA cycle effective ${nav.meta.cycle}, refreshed automatically every 28 days.`;
    update();
  },
  (err) => {
    console.error(err);
    el.summary.textContent = "Couldn't load the navigation data. Reload the page to try again.";
    el.dataInfo.textContent = 'Navigation data: failed to load.';
  }
);
