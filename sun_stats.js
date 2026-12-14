// sun_stats.js – "Sun Statistics" mode: how many hours of direct sun each spot
// in the current map view gets, averaged over a date range and limited to a
// time-of-day window. Loaded after terrain_app.js and shares its globals; uses
// shadowToken / shadowWorker so Cancel and mode switching work unchanged.

const STATS_MAX_DAYS     = 24;    // sample days spread over the period (the sun's path changes slowly)
const STATS_STEP_MIN     = 10;    // time step within a day
const STATS_MARGIN_M     = 30000; // terrain this far outside the view can still cast shade into it
const STATS_OUT_SIZE     = 560;   // longest edge of the computed grid (px)
const STATS_ALPHA        = 170;
const STATS_COLORS = [            // 0 h … maximum possible
    [ 26,  20,  70], [ 91,  42, 134], [184,  56,  95], [238, 129,  48], [253, 224,  71],
];

let statsResult = null; // { hours, width, height, bounds, maxHours, totalDays }

function toDateValue(d) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDateValue(value) {
    const [y, m, d] = value.split('-').map(Number);
    return y ? new Date(y, m - 1, d) : null;
}

function applyStatsPreset(key) {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth();
    const ranges = {
        today:  [new Date(y, m, now.getDate()), new Date(y, m, now.getDate())],
        month:  [new Date(y, m, 1), new Date(y, m + 1, 0)],
        summer: [new Date(y, 5, 1), new Date(y, 7, 31)],
        winter: [new Date(y, 11, 1), new Date(y + 1, 2, 0)],
        year:   [new Date(y, 0, 1), new Date(y, 11, 31)],
    };
    if (!ranges[key]) return; // "custom" keeps whatever is in the fields
    document.getElementById('stats-from').value = toDateValue(ranges[key][0]);
    document.getElementById('stats-to').value = toDateValue(ranges[key][1]);
}
window.applyStatsPreset = applyStatsPreset;

function onStatsDateEdited() {
    document.getElementById('stats-preset').value = 'custom';
}
window.onStatsDateEdited = onStatsDateEdited;

// Sun positions (at the view's centre) for the chosen period and time window.
// Returns null if the inputs don't describe a usable period.
function sampleSun(centre) {
    let from = parseDateValue(document.getElementById('stats-from').value);
    let to   = parseDateValue(document.getElementById('stats-to').value);
    if (!from || !to) return null;
    if (to < from) [from, to] = [to, from];

    const startHour = Number(document.getElementById('stats-time-from').value);
    const endHour   = Number(document.getElementById('stats-time-to').value);
    if (endHour <= startHour) return null;

    const totalDays = Math.round((to - from) / 86400000) + 1;
    const days = Math.min(totalDays, STATS_MAX_DAYS);

    const azimuth = [], tanAlt = [];
    for (let i = 0; i < days; i++) {
        const offset = Math.floor((i + 0.5) * totalDays / days);
        // Middle of each step; the Date constructor handles DST.
        for (let min = startHour * 60 + STATS_STEP_MIN / 2; min < endHour * 60; min += STATS_STEP_MIN) {
            const when = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, 0, min);
            const pos = SunCalc.getPosition(when, centre.lat, centre.lng);
            if (pos.altitude <= 0) continue;
            azimuth.push((pos.azimuth * 180 / Math.PI + 540) % 360); // compass, 0 = north
            tanAlt.push(Math.tan(pos.altitude));
        }
    }
    return { azimuth, tanAlt, days, totalDays };
}

function getStatsTileRange(bounds) {
    const latMargin = STATS_MARGIN_M / 111320;
    const lonMargin = latMargin / Math.cos(bounds.getCenter().lat * Math.PI / 180);
    const tl = _latLonToTile(bounds.getNorth() + latMargin, bounds.getWest() - lonMargin);
    const br = _latLonToTile(bounds.getSouth() - latMargin, bounds.getEast() + lonMargin);
    return clampToSwitzerland({
        xtMin: Math.floor(tl.x), xtMax: Math.floor(br.x),
        ytMin: Math.floor(tl.y), ytMax: Math.floor(br.y),
    });
}

async function computeSunStats() {
    if (!tilesReady || currentMode !== 'stats') return;

    const bounds = map.getBounds();
    const sun = sampleSun(map.getCenter());
    if (!sun) { setStatus('statsBadInput', null, 0); return; }

    stopComputations();
    map.closePopup(); // its numbers belong to the previous result
    const myToken = ++shadowToken;
    overlaySuppressed = false;
    document.getElementById('btn-cancel').style.display = 'block';

    const fail = (key, params) => {
        setStatus(key, params, 0);
        document.getElementById('btn-cancel').style.display = 'none';
    };

    const { xtMin, xtMax, ytMin, ytMax } = getStatsTileRange(bounds);
    let mosaic;
    try {
        mosaic = await loadMosaic(xtMin, xtMax, ytMin, ytMax, (done, total) => {
            if (myToken === shadowToken) setStatus('loadingTiles', { done, total }, (done / total) * 20);
        });
    } catch (err) {
        if (myToken === shadowToken) fail('errorLoadingTiles', { message: err.message });
        return;
    }
    if (myToken !== shadowToken) return;

    setStatus('computingSunStats', null, 20);

    shadowWorker = new Worker('sunstats_worker.js');
    shadowWorker.onerror = err => {
        if (myToken === shadowToken) fail('workerFatalError', { message: err.message || err });
    };
    shadowWorker.onmessage = e => {
        if (myToken !== shadowToken) return;
        const d = e.data;
        if (d.type === 'progress') {
            setStatus('computingSunStats', null, 20 + d.percent * 0.8);
        } else if (d.type === 'result') {
            const hoursPerSample = STATS_STEP_MIN / 60 / sun.days;
            const hours = new Float32Array(d.buffer);
            for (let i = 0; i < hours.length; i++)
                if (hours[i] >= 0) hours[i] *= hoursPerSample;
            statsResult = { hours, width: d.width, height: d.height, bounds: d.bounds,
                            maxHours: sun.tanAlt.length * hoursPerSample, totalDays: sun.totalDays };
            renderStatsOverlay();
            setStatus('doneSunStats', { days: sun.totalDays }, 100);
            document.getElementById('btn-cancel').style.display = 'none';
        } else if (d.type === 'error') {
            fail('workerError', { message: d.message });
        }
    };
    shadowWorker.postMessage(
        {
            elev: mosaic.elev.buffer, pw: mosaic.pw, ph: mosaic.ph,
            xtMin, ytMin, subsample: mosaic.subsample,
            viewBounds: {
                lat_min: bounds.getSouth(), lat_max: bounds.getNorth(),
                lon_min: bounds.getWest(),  lon_max: bounds.getEast(),
            },
            outSize: STATS_OUT_SIZE, maxDistM: STATS_MARGIN_M,
            azimuth: sun.azimuth, tanAlt: sun.tanAlt,
        },
        [mosaic.elev.buffer]
    );
}
window.computeSunStats = computeSunStats;

function statsColor(fraction) {
    const x = Math.max(0, Math.min(1, fraction)) * (STATS_COLORS.length - 1);
    const i = Math.min(STATS_COLORS.length - 2, Math.floor(x));
    return STATS_COLORS[i].map((v, c) => v + (STATS_COLORS[i + 1][c] - v) * (x - i));
}

function renderStatsOverlay() {
    if (!statsResult || currentMode !== 'stats') return;
    const { hours, width, height, bounds, maxHours } = statsResult;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < hours.length; i++) {
        if (hours[i] < 0) continue; // outside the elevation data
        const [r, g, b] = statsColor(maxHours ? hours[i] / maxHours : 0);
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = STATS_ALPHA;
    }
    applyResult({ buffer: rgba.buffer, width, height, bounds });
    showMapLegend('stats');
}

function formatHours(h) {
    return h.toLocaleString(lang === 'de' ? 'de-CH' : 'en-GB', { maximumFractionDigits: 1 });
}

function statsLegendHtml() {
    const stops = STATS_COLORS.map(c => `rgb(${c.join(',')})`).join(',');
    return `<div class="stats-legend"><span>${t('legendStats')}</span>` +
        `<div class="stats-legend-bar" style="background:linear-gradient(to right,${stops})"></div>` +
        `<div class="stats-legend-ends"><span>0 h</span><span>${formatHours(statsResult.maxHours)} h</span></div></div>`;
}

// Map click in stats mode: read the value under the cursor.
function showStatsAt(latlng) {
    if (!statsResult || !overlayLayer) return;
    const { hours, width, height, bounds, totalDays } = statsResult;
    // Rows are evenly spaced in Web Mercator, matching how Leaflet stretches the image.
    const mercY = lat => Math.asinh(Math.tan(lat * Math.PI / 180));
    const col = Math.floor((latlng.lng - bounds.west) / (bounds.east - bounds.west) * width);
    const row = Math.floor((mercY(bounds.north) - mercY(latlng.lat)) /
                           (mercY(bounds.north) - mercY(bounds.south)) * height);
    if (col < 0 || col >= width || row < 0 || row >= height) return;
    const value = hours[row * width + col];
    if (value < 0) return;
    L.popup()
        .setLatLng(latlng)
        .setContent(t('statsPopup', { perDay: formatHours(value), total: Math.round(value * totalDays) }))
        .openOn(map);
}

// Called by setMode() when switching into this mode.
function enterStatsMode() {
    if (statsResult && !overlaySuppressed) renderStatsOverlay();
}

function applyStatsTranslations() {
    const text = (id, key) => { document.getElementById(id).textContent = t(key); };
    text('label-stats-period', 'statsPeriodLabel');
    text('label-stats-from', 'statsFrom');
    text('label-stats-to', 'statsTo');
    text('label-stats-time', 'statsTimeLabel');
    text('label-stats-time-from', 'statsFrom');
    text('label-stats-time-to', 'statsTo');
    text('stats-hint', 'statsHint');
    text('btn-stats', 'statsCompute');
    for (const option of document.getElementById('stats-preset').options)
        option.textContent = t('statsPreset_' + option.value);
}

for (let h = 0; h <= 24; h++) {
    if (h < 24) document.getElementById('stats-time-from').add(new Option(`${pad2(h)}:00`, h));
    if (h > 0)  document.getElementById('stats-time-to').add(new Option(`${pad2(h)}:00`, h));
}
document.getElementById('stats-time-to').value = 24;
document.getElementById('stats-preset').value = 'month';
applyStatsPreset('month');
applyStatsTranslations();
