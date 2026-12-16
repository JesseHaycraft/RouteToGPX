// Great-circle helpers. Distances are nautical miles, angles are degrees.

const R_NM = 3440.065;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function normLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

export function distanceNm(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Point at a true bearing and distance from a start point.
export function destinationPoint(from, bearingDeg, distNm) {
  const d = distNm / R_NM;
  const b = rad(bearingDeg);
  const lat1 = rad(from.lat);
  const lon1 = rad(from.lon);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b)
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(b) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2)
    );
  return { lat: deg(lat2), lon: normLon(deg(lon2)) };
}

// Point a fraction f (0..1) of the way along the great circle from a to b.
function intermediate(a, b, f) {
  const lat1 = rad(a.lat), lon1 = rad(a.lon);
  const lat2 = rad(b.lat), lon2 = rad(b.lon);
  const d = distanceNm(a, b) / R_NM;
  if (d === 0) return { lat: a.lat, lon: a.lon };
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
  const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
  const z = A * Math.sin(lat1) + B * Math.sin(lat2);
  return { lat: deg(Math.atan2(z, Math.sqrt(x * x + y * y))), lon: deg(Math.atan2(y, x)) };
}

// Adds points along each leg so a long leg draws as a great-circle curve
// instead of a straight line on a Mercator map. Returns [{lat, lon}].
export function densify(points, stepNm = 25) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (i > 0) {
      const prev = points[i - 1];
      const n = Math.floor(distanceNm(prev, p) / stepNm);
      for (let k = 1; k <= n; k++) {
        const f = k / (n + 1);
        out.push(intermediate(prev, p, f));
      }
    }
    out.push({ lat: p.lat, lon: p.lon });
  }
  return out;
}

// Parses one coordinate typed by a person: "15.25", "-81.5", "N15 30.5",
// "81°35'15\"W", "1530N", "08135W". Returns a signed decimal or null.
export function parseCoordPart(text, isLat) {
  if (text == null) return null;
  let s = String(text).trim().toUpperCase();
  if (!s) return null;
  const hemi = (s.match(/[NSEW]/) || [])[0];
  if (hemi && (isLat ? !/[NS]/.test(hemi) : !/[EW]/.test(hemi))) return null;
  const negative = /^\s*-/.test(s) || hemi === 'S' || hemi === 'W';
  s = s.replace(/[NSEW]/g, ' ').replace(/[°'"′″:,]/g, ' ').replace(/-/g, ' ').trim();
  let parts = s.split(/\s+/).filter(Boolean);
  if (!parts.length || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;

  // Compact DDMM / DDDMM / DDMMSS forms such as 1530N or 0813515W.
  if (parts.length === 1 && hemi && !parts[0].includes('.')) {
    const d = isLat ? 2 : 3;
    const raw = parts[0];
    if (raw.length === d + 2 || raw.length === d + 4) {
      parts = [raw.slice(0, d), raw.slice(d, d + 2), raw.slice(d + 2) || '0'];
    }
  }
  const [d, m = 0, sec = 0] = parts.map(Number);
  if (m >= 60 || sec >= 60 || parts.length > 3) return null;
  const v = d + m / 60 + sec / 3600;
  if (v > (isLat ? 90 : 180)) return null;
  return negative ? -v : v;
}
