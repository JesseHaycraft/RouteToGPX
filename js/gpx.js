// Builds a GPX 1.1 document Windy's uploader can read.

import { densify } from './geo.js';

const esc = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const num = (n) => n.toFixed(5);

/**
 * @param {object} o
 * @param {string} o.name      shown as the track / route name
 * @param {object[]} o.points  decoded route points ({id, lat, lon, filed, name?})
 * @param {'trk'|'rte'} o.lineType
 * @param {'filed'|'all'|'none'} o.labels  which points also get a named <wpt> marker
 */
export function buildGpx({ name, points, lineType = 'trk', labels = 'filed' }) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="RouteToGPX" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${esc(name)}</name><time>${new Date().toISOString()}</time></metadata>`,
  ];

  if (labels !== 'none') {
    for (const p of points) {
      if (labels === 'filed' && !p.filed) continue;
      const desc = p.name ? `<desc>${esc(p.name)}</desc>` : '';
      out.push(`  <wpt lat="${num(p.lat)}" lon="${num(p.lon)}"><name>${esc(p.id)}</name>${desc}</wpt>`);
    }
  }

  if (lineType === 'rte') {
    out.push('  <rte>', `    <name>${esc(name)}</name>`);
    for (const p of points) {
      out.push(`    <rtept lat="${num(p.lat)}" lon="${num(p.lon)}"><name>${esc(p.id)}</name></rtept>`);
    }
    out.push('  </rte>');
  } else {
    out.push('  <trk>', `    <name>${esc(name)}</name>`, '    <trkseg>');
    for (const p of densify(points)) {
      out.push(`      <trkpt lat="${num(p.lat)}" lon="${num(p.lon)}"/>`);
    }
    out.push('    </trkseg>', '  </trk>');
  }

  out.push('</gpx>', '');
  return out.join('\n');
}
