// Loads the compact text files in /data and indexes them for lookups.
// File formats are produced by tools/build-navdata.ps1.

function add(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function lines(text) {
  return text.split(/\r?\n/).filter(Boolean);
}

function parsePointList(text) {
  // "ID,lat,lon;ID,lat,lon"
  return text.split(';').map((p) => {
    const [id, lat, lon] = p.split(',');
    return { id, lat: +lat, lon: +lon };
  });
}

async function fetchText(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

export class NavData {
  constructor() {
    this.meta = { cycle: 'unknown' };
    this.fixes = new Map();      // id -> [{id, lat, lon, kind:'fix', src}]
    this.navaids = new Map();    // id -> [{id, lat, lon, kind:'nav', type, name, magvar, src}]
    this.airports = new Map();   // ICAO or local/IATA code -> [{id, lat, lon, kind:'apt', name, lid, src}]
    this.airways = new Map();    // name -> [chain]; chain = [{id, lat, lon}]
    this.procedures = new Map(); // name -> [{type:'S'|'D', name, airports:[], routes:[{kind, assoc:[], pts}]}]
    this.fallbackFixes = new Map();
    this.fallbackAirways = new Map();
    this.fallbackLoaded = false;
    this._fallbackPromise = null;
  }

  async load(base = 'data/') {
    this.base = base;
    try {
      this.meta = await (await fetch(`${base}meta.json`, { cache: 'no-cache' })).json();
    } catch {
      /* meta is informational only */
    }
    const v = `?v=${encodeURIComponent(this.meta.cycle + (this.meta.built || ''))}`;
    this._v = v;
    const [fixes, navaids, airports, airways, procedures] = await Promise.all(
      ['fixes', 'navaids', 'airports', 'airways', 'procedures'].map((n) => fetchText(`${base}${n}.txt${v}`))
    );

    for (const line of lines(fixes)) {
      const [id, lat, lon] = line.split(',');
      add(this.fixes, id, { id, lat: +lat, lon: +lon, kind: 'fix', src: 'faa' });
    }
    for (const line of lines(navaids)) {
      const [id, lat, lon, type, name, magvar, src] = line.split(',');
      add(this.navaids, id, {
        id, lat: +lat, lon: +lon, kind: 'nav', type, name,
        magvar: magvar === '' ? null : +magvar,
        src: src === 'F' ? 'faa' : 'ourairports',
      });
    }
    for (const line of lines(airports)) {
      const [icao, alt, lat, lon, name, src] = line.split(',');
      const apt = {
        id: icao || alt, lat: +lat, lon: +lon, kind: 'apt', name,
        lid: alt, src: src === 'F' ? 'faa' : 'ourairports',
      };
      if (icao) add(this.airports, icao, apt);
      if (alt && alt !== icao) add(this.airports, alt, apt);
    }
    for (const line of lines(airways)) {
      const bar = line.indexOf('|');
      add(this.airways, line.slice(0, bar), parsePointList(line.slice(bar + 1)));
    }
    for (const line of lines(procedures)) {
      const [type, name, apts, ...routeFields] = line.split('\t');
      const routes = routeFields.map((f) => {
        const [kind, assoc, pts] = f.split('~');
        return { kind, assoc: assoc ? assoc.split(' ') : [], pts: parsePointList(pts) };
      });
      add(this.procedures, name, { type, name, airports: apts ? apts.split(' ') : [], routes });
    }
  }

  // The 2013 open worldwide data and the hand-kept extra fixes are only fetched when a route needs them.
  loadFallback() {
    if (!this._fallbackPromise) {
      this._fallbackPromise = (async () => {
        const [extra, fixes, airways] = await Promise.all([
          fetchText(`${this.base}extra-fixes.txt`, { cache: 'no-cache' }),
          fetchText(`${this.base}fallback-fixes.txt${this._v}`),
          fetchText(`${this.base}fallback-airways.txt${this._v}`),
        ]);
        for (const line of lines(extra)) {
          const [id, lat, lon, from] = line.split(',');
          add(this.fallbackFixes, id, { id, lat: +lat, lon: +lon, kind: 'fix', src: 'extra', from });
        }
        for (const line of lines(fixes)) {
          const [id, lat, lon] = line.split(',');
          add(this.fallbackFixes, id, { id, lat: +lat, lon: +lon, kind: 'fix', src: 'old' });
        }
        for (const line of lines(airways)) {
          const bar = line.indexOf('|');
          add(this.fallbackAirways, line.slice(0, bar), parsePointList(line.slice(bar + 1)));
        }
        this.fallbackLoaded = true;
      })().catch((err) => {
        this._fallbackPromise = null;
        throw err;
      });
    }
    return this._fallbackPromise;
  }

  hasAirway(name) {
    return this.airways.has(name) || this.fallbackAirways.has(name);
  }
}
