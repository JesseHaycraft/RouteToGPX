// Reads a Garmin .fpl flight plan (the format ForeFlight exports). The file carries
// the position of every point, so nothing has to be looked up in the nav data.

export const looksLikeFpl = (text) => /<flight-plan[\s>]/i.test(text);

const all = (parent, tag) => [...parent.getElementsByTagNameNS('*', tag)];
const textOf = (parent, tag) => {
  const n = all(parent, tag)[0];
  return n ? n.textContent.trim() : '';
};

function toPoint(id, type, lat, lon) {
  const base = { id, lat, lon, src: 'file', filed: true };
  if (type === 'AIRPORT') return { ...base, kind: 'apt' };
  if (type === 'VOR' || type === 'NDB') return { ...base, kind: 'nav', type };
  return { ...base, kind: type.startsWith('USER') ? 'coord' : 'fix' };
}

/** Returns the route's points in order. Throws an Error with a readable message if the file can't be used. */
export function parseFpl(text) {
  const doc = new DOMParser().parseFromString(text.trim(), 'application/xml');
  if (all(doc, 'parsererror').length || !all(doc, 'flight-plan').length) {
    throw new Error("That doesn't look like a complete .fpl flight plan.");
  }

  // Two places can share a name, so match on name, type and country before name alone.
  const exact = new Map(), byName = new Map(), inOrder = [];
  for (const w of all(doc, 'waypoint')) {
    const id = textOf(w, 'identifier').toUpperCase().replace(/\s+/g, '_');
    const type = textOf(w, 'type').toUpperCase();
    const latText = textOf(w, 'lat'), lonText = textOf(w, 'lon');
    const lat = Number(latText), lon = Number(lonText);
    if (!id || !latText || !lonText || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) continue;
    const p = toPoint(id, type, lat, lon);
    exact.set([id, type, textOf(w, 'country-code')].join('|'), p);
    if (!byName.has(id)) byName.set(id, p);
    inOrder.push(p);
  }

  const route = all(doc, 'route')[0];
  const legs = route ? all(route, 'route-point') : [];
  const missing = [];
  const points = !legs.length ? inOrder : legs.map((r) => {
    const id = textOf(r, 'waypoint-identifier').toUpperCase().replace(/\s+/g, '_');
    const key = [id, textOf(r, 'waypoint-type').toUpperCase(), textOf(r, 'waypoint-country-code')].join('|');
    const p = exact.get(key) || byName.get(id);
    if (!p) missing.push(id || '(unnamed)');
    return p;
  }).filter(Boolean);

  if (points.length < 2) throw new Error("That flight plan doesn't have two points with positions.");
  return { points, missing };
}
