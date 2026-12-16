/*
 * Nysse bus countdown — Tampere
 *
 * Data:
 *   data/lines.json, data/stops.json  (built from the Nysse static GTFS by build_data.py)
 *   https://data.itsfactory.fi/journeys/api/1/stop-monitoring?stops=<stopId>
 *   (ITS Factory Journeys API, open, no API key, CORS enabled)
 *
 * The live predictions are re-fetched every 30 s; the big countdown is
 * re-computed every second from the predicted arrival times.
 */
(() => {
  'use strict';

  const API_BASE = 'https://data.itsfactory.fi/journeys/api/1';
  const POLL_MS = 30_000;
  const TICK_MS = 1_000;
  const UPCOMING_LIMIT = 4; // how many "next buses" to list after the big one
  const NOW_THRESHOLD_MS = 30_000; // bus closer than this (or at stop) => "NOW"
  const DEFAULT_LINE = '1';
  const DEFAULT_STOP = '0805'; // Keskustori A
  const TZ = 'Europe/Helsinki';

  const clockFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  const clockSecFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: TZ });

  const els = {
    clock: document.getElementById('clock'),
    refreshBtn: document.getElementById('refresh-btn'),
    lineSelect: document.getElementById('line-select'),
    stopSelect: document.getElementById('stop-select'),
    lineBadge: document.getElementById('line-badge'),
    routeDesc: document.getElementById('route-desc'),
    stopTitle: document.getElementById('stop-title'),
    countdown: document.getElementById('countdown'),
    countdownNumber: document.getElementById('countdown-number'),
    countdownUnit: document.getElementById('countdown-unit'),
    eta: document.getElementById('eta'),
    next: document.getElementById('next'),
    nextList: document.getElementById('next-list'),
    status: document.getElementById('status'),
  };

  const state = {
    lines: [],
    linesById: new Map(),
    stops: {},
    lineId: null,
    stopId: null,
    arrivals: [], // normalized upcoming arrivals for the selected line+stop
    fetchedAt: 0, // ms timestamp of the last successful fetch
    loading: false,
    error: null,
    seq: 0, // request sequence so late responses can be ignored
    controller: null,
  };

  let pollTimer = null;
  let tickTimer = null;

  /* ------------------------------------------------------------------ */
  /* boot                                                                */
  /* ------------------------------------------------------------------ */

  async function init() {
    try {
      const [lines, stops] = await Promise.all([fetchJson('data/lines.json'), fetchJson('data/stops.json')]);
      state.lines = lines;
      state.stops = stops;
      for (const line of lines) state.linesById.set(line.id, line);
    } catch (err) {
      els.status.classList.add('is-error');
      els.status.textContent = 'Could not load the line and stop lists. Serve this folder over HTTP (see README).';
      return;
    }

    renderLineOptions();
    restoreSelection();
    tickTimer = window.setInterval(tick, TICK_MS);
    tick();

    els.lineSelect.addEventListener('change', onLineChange);
    els.stopSelect.addEventListener('change', onStopChange);
    els.refreshBtn.addEventListener('click', () => {
      if (state.lineId && state.stopId) refresh();
    });

    // Coming back to the tab / app: refresh immediately instead of waiting.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.lineId && state.stopId) refresh();
    });
    window.addEventListener('online', () => {
      if (state.lineId && state.stopId) refresh();
    });

    registerServiceWorker();
  }

  // Offline app shell (installable PWA). Requires HTTPS or localhost.
  // Note: init() is async, so the window "load" event may have fired already.
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    const register = () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        /* The app works fine without it; it just won't open offline. */
      });
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }

  function fetchJson(url) {
    return fetch(url, { cache: 'no-cache' }).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.json();
    });
  }

  /* ------------------------------------------------------------------ */
  /* selectors                                                           */
  /* ------------------------------------------------------------------ */

  function renderLineOptions() {
    const frag = document.createDocumentFragment();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select a line…';
    frag.appendChild(placeholder);
    for (const line of state.lines) {
      const opt = document.createElement('option');
      opt.value = line.id;
      opt.textContent = line.description ? `${line.id} · ${line.description}` : line.id;
      frag.appendChild(opt);
    }
    els.lineSelect.replaceChildren(frag);
  }

  function renderStopOptions(lineId, preselectId) {
    const line = state.linesById.get(lineId);
    if (!line || !line.stops.length) {
      disableStopSelect('No stops for this line');
      return;
    }
    const stops = line.stops
      .map((id) => ({ id, name: (state.stops[id] && state.stops[id].name) || id }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fi'));

    const frag = document.createDocumentFragment();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = `Select a stop (${stops.length} on line ${line.id})…`;
    frag.appendChild(placeholder);

    for (const stop of stops) {
      const opt = document.createElement('option');
      opt.value = stop.id;
      opt.textContent = stop.name;
      frag.appendChild(opt);
    }
    els.stopSelect.replaceChildren(frag);
    els.stopSelect.disabled = false;
    els.stopSelect.value = preselectId && stops.some((s) => s.id === preselectId) ? preselectId : '';
  }

  function disableStopSelect(label) {
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = label;
    els.stopSelect.replaceChildren(placeholder);
    els.stopSelect.disabled = true;
  }

  function restoreSelection() {
    const params = new URLSearchParams(window.location.search);
    let lineId = params.get('line');
    let stopId = params.get('stop');

    const lineFromUrl = lineId ? state.linesById.get(lineId) : null;
    if (!lineFromUrl) {
      // No (valid) line in the URL: start on a busy city-centre example.
      const fallback = state.linesById.get(DEFAULT_LINE) || state.lines[0];
      lineId = fallback ? fallback.id : null;
      stopId = lineId === DEFAULT_LINE && fallback && fallback.stops.includes(DEFAULT_STOP) ? DEFAULT_STOP : null;
    }

    if (!lineId) {
      disableStopSelect('Select a line first');
      renderAll();
      return;
    }

    state.lineId = lineId;
    els.lineSelect.value = lineId;

    const line = state.linesById.get(lineId);
    const validStop = stopId && line.stops.includes(stopId) ? stopId : null;
    renderStopOptions(lineId, validStop);
    state.stopId = validStop;
    syncUrl();

    if (validStop) startWatch();
    else renderAll();
  }

  function onLineChange() {
    const lineId = els.lineSelect.value || null;
    state.lineId = lineId;
    state.stopId = null;
    stopWatch();
    state.arrivals = [];
    state.fetchedAt = 0;
    state.error = null;

    if (lineId) renderStopOptions(lineId, null);
    else disableStopSelect('Select a line first');

    syncUrl();
    renderAll();
  }

  function onStopChange() {
    const stopId = els.stopSelect.value || null;
    state.stopId = stopId;
    stopWatch();
    state.arrivals = [];
    state.fetchedAt = 0;
    state.error = null;

    syncUrl();
    if (state.lineId && stopId) startWatch();
    else renderAll();
  }

  function syncUrl() {
    try {
      const url = new URL(window.location.href);
      if (state.lineId) url.searchParams.set('line', state.lineId);
      else url.searchParams.delete('line');
      if (state.stopId) url.searchParams.set('stop', state.stopId);
      else url.searchParams.delete('stop');
      window.history.replaceState(null, '', url);
    } catch (_err) {
      /* history API can be unavailable on file:// — selection still works */
    }
  }

  /* ------------------------------------------------------------------ */
  /* live data                                                           */
  /* ------------------------------------------------------------------ */

  function startWatch() {
    stopWatch();
    renderAll();
    refresh();
    pollTimer = window.setInterval(refresh, POLL_MS);
  }

  function stopWatch() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (state.controller) {
      state.controller.abort();
      state.controller = null;
    }
    state.seq += 1; // ignore responses still in flight
    state.loading = false;
  }

  async function refresh() {
    const { lineId, stopId } = state;
    if (!lineId || !stopId) return;

    const seq = ++state.seq;
    if (state.controller) state.controller.abort();
    const controller = new AbortController();
    state.controller = controller;
    state.loading = true;
    renderStatus();

    try {
      const res = await fetch(`${API_BASE}/stop-monitoring?stops=${encodeURIComponent(stopId)}`, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (seq !== state.seq) return; // a newer request or selection superseded this one

      state.arrivals = normalizeArrivals(extractEntries(payload, stopId), state.linesById.get(lineId));
      state.fetchedAt = Date.now();
      state.error = null;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (seq !== state.seq) return;
      state.error = (err && err.message) || 'Network error';
    } finally {
      if (seq === state.seq) {
        state.loading = false;
        renderAll();
      }
    }
  }

  function extractEntries(payload, stopId) {
    const body = payload && payload.body;
    if (!body) return [];
    if (Array.isArray(body)) return []; // body is [] when nothing is running
    if (Array.isArray(body[stopId])) return body[stopId];
    // Defensive: some responses wrap the lists differently — collect any arrays.
    return Object.values(body)
      .filter(Array.isArray)
      .flat();
  }

  function normalizeArrivals(entries, line) {
    const out = [];
    const seen = new Set();
    const lineId = line ? line.id : '';
    const headsigns = (line && line.headsigns) || {};

    for (const entry of entries) {
      if (!entry || entry.lineRef !== lineId) continue;
      const call = entry.call || {};
      const status = String(call.arrivalStatus || call.departureStatus || '');
      if (/cancel/i.test(status)) continue;

      const arrivalStr =
        call.expectedArrivalTime || call.expectedDepartureTime || call.aimedArrivalTime || call.aimedDepartureTime;
      if (!arrivalStr) continue;
      const arrival = new Date(arrivalStr).getTime();
      if (!Number.isFinite(arrival)) continue;

      const departureStr = call.expectedDepartureTime || call.aimedDepartureTime || arrivalStr;
      const departureRaw = new Date(departureStr).getTime();
      const departure = Number.isFinite(departureRaw) ? departureRaw : arrival;

      const key = `${entry.vehicleRef || ''}|${arrivalStr}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // Prefer the bus's headsign for its direction (what the vehicle display
      // shows). SIRI's destinationShortName is only the pattern's last stop,
      // which for loop-like routes can be misleading — keep it as fallback.
      const direction = entry.directionRef != null ? String(entry.directionRef) : '';
      const destId = entry.destinationShortName;
      const destStopName = (destId && state.stops[destId] && state.stops[destId].name) || '';
      const destination = headsigns[direction] || destStopName;

      out.push({
        line: entry.lineRef,
        arrival,
        departure,
        destination,
        atStop: Boolean(call.vehicleAtStop),
        status,
      });
    }

    out.sort((a, b) => a.arrival - b.arrival || a.departure - b.departure);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* rendering                                                           */
  /* ------------------------------------------------------------------ */

  function tick() {
    const now = Date.now();
    els.clock.textContent = clockFmt.format(new Date(now));
    els.clock.dateTime = new Date(now).toISOString();
    renderCountdown(now);
    renderStatus();
  }

  function renderAll() {
    const line = state.lineId ? state.linesById.get(state.lineId) : null;
    const stop = state.stopId ? state.stops[state.stopId] : null;

    if (line) {
      els.lineBadge.hidden = false;
      els.lineBadge.textContent = line.id;
      els.lineBadge.style.background = line.color;
      els.lineBadge.style.color = readableTextColor(line.color);
      els.routeDesc.textContent = line.description || '';
    } else {
      els.lineBadge.hidden = true;
      els.lineBadge.textContent = '';
      els.lineBadge.removeAttribute('style');
      els.routeDesc.textContent = '';
    }

    if (stop) els.stopTitle.textContent = stop.name;
    else if (line) els.stopTitle.textContent = 'Now pick a stop';
    else els.stopTitle.textContent = 'Pick a line and a stop';

    renderStatus();
    renderCountdown(Date.now());
  }

  function renderCountdown(now) {
    if (!state.lineId || !state.stopId) {
      setCountdown('--', 'min', { now: false, empty: true });
      els.eta.dataset.state = 'idle';
      els.eta.textContent = state.lineId
        ? 'Now choose a stop served by this line.'
        : 'Choose a bus line and a stop to see when the next bus arrives.';
      els.next.hidden = true;
      els.nextList.replaceChildren();
      return;
    }

    const upcoming = upcomingArrivals(now);

    if (!upcoming.length) {
      const firstLoad = state.loading && !state.fetchedAt;
      setCountdown(firstLoad ? '··' : '--', firstLoad ? '' : 'min', { now: false, empty: true });
      els.eta.dataset.state = 'idle';
      if (state.error && !state.fetchedAt) {
        els.eta.textContent = 'Live departures are not reachable right now. Retrying automatically…';
      } else if (firstLoad) {
        els.eta.textContent = 'Loading departures…';
      } else if (!state.fetchedAt) {
        els.eta.textContent = 'Loading departures…';
      } else {
        const stopName = (state.stops[state.stopId] && state.stops[state.stopId].name) || 'this stop';
        els.eta.textContent = `No upcoming bus for line ${state.lineId} at ${stopName} right now. The line may not be running at this hour.`;
      }
      els.next.hidden = true;
      els.nextList.replaceChildren();
      return;
    }

    const primary = upcoming[0];
    const remaining = primary.arrival - now;
    const isNow = primary.atStop || remaining <= NOW_THRESHOLD_MS;

    if (isNow) {
      setCountdown('NOW', '', { now: true, empty: false });
    } else {
      setCountdown(String(Math.max(1, Math.ceil(remaining / 60_000))), 'min', { now: false, empty: false });
    }

    els.eta.dataset.state = 'live';
    const parts = [];
    if (isNow) parts.push('Bus is at the stop');
    else parts.push(`Arrives ${clockFmt.format(new Date(primary.arrival))}`);
    if (primary.destination) parts.push(`→ ${primary.destination}`);
    if (!isNow && /delayed/i.test(primary.status)) parts.push('delayed');
    els.eta.textContent = parts.join(' · ');

    const rest = upcoming.slice(1, 1 + UPCOMING_LIMIT);
    if (!rest.length) {
      els.next.hidden = true;
      els.nextList.replaceChildren();
      return;
    }

    const rows = rest.map((arrival) => {
      const left = arrival.arrival - now;
      const nowRow = arrival.atStop || left <= NOW_THRESHOLD_MS;
      const li = document.createElement('li');

      const minEl = document.createElement('span');
      minEl.className = 'next-min';
      minEl.textContent = nowRow ? 'NOW' : `${Math.max(1, Math.ceil(left / 60_000))} min`;

      const timeEl = document.createElement('span');
      timeEl.className = 'next-time';
      timeEl.textContent = clockFmt.format(new Date(arrival.arrival));

      const destEl = document.createElement('span');
      destEl.className = 'next-dest';
      destEl.textContent = arrival.destination ? `→ ${arrival.destination}` : '';

      li.append(minEl, timeEl, destEl);
      return li;
    });

    els.next.hidden = false;
    els.nextList.replaceChildren(...rows);
  }

  function setCountdown(number, unit, { now, empty }) {
    if (els.countdownNumber.textContent !== number) els.countdownNumber.textContent = number;
    if (els.countdownUnit.textContent !== unit) els.countdownUnit.textContent = unit;
    els.countdown.classList.toggle('is-now', Boolean(now));
    els.countdown.classList.toggle('is-empty', Boolean(empty));
  }

  function renderStatus() {
    els.status.classList.remove('is-error', 'is-warn');
    updateRefreshButton();

    if (!state.lineId || !state.stopId) {
      els.status.textContent = 'Live timetable data: Nysse / ITS Factory · updates every 30 s';
      return;
    }

    if (state.error) {
      if (state.fetchedAt) {
        els.status.classList.add('is-warn');
        els.status.textContent = `Live data unavailable (${state.error}) — showing the ${clockSecFmt.format(new Date(state.fetchedAt))} update, retrying every 30 s.`;
      } else {
        els.status.classList.add('is-error');
        els.status.textContent = `Live data unavailable (${state.error}) — retrying every 30 s…`;
      }
      return;
    }

    if (!state.fetchedAt) {
      els.status.textContent = state.loading ? 'Loading live departures…' : 'Waiting for live data…';
      return;
    }

    const age = Date.now() - state.fetchedAt;
    if (age > POLL_MS * 2.5) {
      els.status.classList.add('is-warn');
      els.status.textContent = `Last live update ${clockSecFmt.format(new Date(state.fetchedAt))} — connection seems slow, retrying…`;
    } else {
      els.status.textContent = `Live · updated ${clockSecFmt.format(new Date(state.fetchedAt))} · refreshes every 30 s`;
    }
  }

  function updateRefreshButton() {
    const canRefresh = Boolean(state.lineId && state.stopId) && !state.loading;
    els.refreshBtn.disabled = !canRefresh;
    els.refreshBtn.classList.toggle('is-loading', state.loading);
    els.refreshBtn.setAttribute('aria-busy', state.loading ? 'true' : 'false');
  }

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

  // Arrivals still relevant right now: future ones, plus buses standing at the stop.
  function upcomingArrivals(now) {
    return state.arrivals.filter((arrival) => {
      if (arrival.atStop) return arrival.departure >= now - NOW_THRESHOLD_MS;
      return arrival.arrival >= now - 15_000; // small grace for clock skew
    });
  }

  function readableTextColor(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return '#ffffff';
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    const channel = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    return luminance > 0.45 ? '#0b1220' : '#ffffff';
  }

  init();
})();
