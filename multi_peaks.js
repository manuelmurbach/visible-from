// multi_peaks.js – "Multiple Peaks" mode: pick several points and see from
// where how many of them are visible. Loaded after terrain_app.js and shares
// its globals. Uses the same viewshed worker (and vsToken / viewshedWorker /
// heightTimer) as the single-peak mode, so only one of the two ever runs and
// Cancel works for both.

const MULTI_MAX_POINTS = 5;
// RGBA per "number of visible points" – gets darker as the count goes up.
const MULTI_COLORS = [
    [242, 194,   0, 170],
    [232, 113,  10, 195],
    [196,  22,  28, 210],
    [142,  28, 142, 220],
    [ 29,  42, 138, 230],
];

let multiPeaks    = [];   // { lat, lon, name, officialElev, elevOverride, autoElev, marker }
let multiResult   = null; // { counts, width, height, bounds, total }
let multiMinCount = 1;    // only paint places that see at least this many

function addMultiPeak({ lat, lon, name, officialElev = null, elevOverride = null, autoElev = null }) {
    if (multiPeaks.some(p => p.lat === lat && p.lon === lon)) return;
    if (multiPeaks.length >= MULTI_MAX_POINTS) {
        setStatus('multiFull', { max: MULTI_MAX_POINTS }, null);
        return;
    }
    const marker = L.marker([lat, lon]);
    if (currentMode === 'multi') marker.addTo(map);
    multiPeaks.push({ lat, lon, name: name || `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
                      officialElev, elevOverride, autoElev: officialElev ?? autoElev, marker });
    multiChanged();
}

function removeMultiPeak(index) {
    map.removeLayer(multiPeaks[index].marker);
    multiPeaks.splice(index, 1);
    multiChanged();
}

function clearMultiPeaks() {
    multiPeaks.forEach(p => map.removeLayer(p.marker));
    multiPeaks = [];
    multiMinCount = 1;
    multiChanged();
}
window.clearMultiPeaks = clearMultiPeaks;

function selectMultiPreset(key) {
    const peak = PEAK_PRESETS[key];
    document.getElementById('multi-select').value = '';
    if (peak) addMultiPeak({ lat: peak.lat, lon: peak.lon, name: peak.name, officialElev: peak.elev });
}
window.selectMultiPreset = selectMultiPreset;

// Any change to the set of points or their heights lands here.
function multiChanged() {
    abandonInFlightViewshed(); // also drops a pending recompute
    overlaySuppressed = false;
    multiResult = null;
    multiMinCount = Math.max(1, Math.min(multiMinCount, multiPeaks.length));
    renderMultiList();
    if (multiPeaks.length === 0) {
        clearOverlay();
        setStatus('idle', null, 0);
        return;
    }
    heightTimer = setTimeout(computeMulti, HEIGHT_RECOMPUTE_DELAY_MS);
}

function setMultiHeight(index, metres) {
    multiPeaks[index].elevOverride =
        metres == null ? null : Math.min(HEIGHT_MAX_M, Math.max(0, Math.round(metres)));
    multiChanged();
}

function markerIcon(n) {
    return L.divIcon({ className: 'multi-marker', html: String(n), iconSize: [24, 24], iconAnchor: [12, 12] });
}

function renderMultiList() {
    const list = document.getElementById('multi-list');
    list.textContent = '';

    const el = (tag, props) => Object.assign(document.createElement(tag), props);
    const button = (text, title, onclick, disabled = false) => {
        const b = el('button', { type: 'button', textContent: text, title, onclick, disabled });
        b.setAttribute('aria-label', title);
        return b;
    };

    multiPeaks.forEach((p, i) => {
        p.marker.setIcon(markerIcon(i + 1));
        const h = p.elevOverride ?? p.autoElev;

        const head = el('div', { className: 'multi-head' });
        head.append(
            el('span', { className: 'multi-num', textContent: i + 1 }),
            el('span', { className: 'multi-name', textContent: p.name }),
            button('×', t('multiRemove'), () => removeMultiPeak(i)));

        const input = el('input', {
            type: 'text', inputMode: 'numeric', autocomplete: 'off',
            value: h == null ? '' : h + ' m', placeholder: t('detectedOnCompute'), disabled: h == null,
        });
        input.setAttribute('aria-label', `${t('heightLabel')} (${p.name})`);
        input.onfocus = () => input.select();
        input.onkeydown = e => { if (e.key === 'Enter') input.blur(); };
        input.onchange = () => {
            const metres = parseHeight(input.value);
            if (metres != null && metres !== h) setMultiHeight(i, metres);
            else renderMultiList();
        };

        const row = el('div', { className: 'height-row' });
        row.append(
            button('−', t('heightLower', { step: HEIGHT_STEP_M }), () => setMultiHeight(i, h - HEIGHT_STEP_M), h == null),
            input,
            button('+', t('heightRaise', { step: HEIGHT_STEP_M }), () => setMultiHeight(i, h + HEIGHT_STEP_M), h == null));
        if (p.elevOverride != null) row.append(button('↺', t('heightReset'), () => setMultiHeight(i, null)));

        const item = el('div', { className: 'multi-item' });
        item.append(head, row);
        list.append(item);
    });

    document.getElementById('multi-clear').hidden = multiPeaks.length === 0;

    // "Show places that see at least N" – only meaningful from two points on.
    const filter = document.getElementById('multi-filter');
    filter.textContent = '';
    document.getElementById('multi-filter-wrap').hidden = multiPeaks.length < 2;
    for (let n = 1; n <= multiPeaks.length; n++) {
        const b = button('≥ ' + n, t('multiAtLeast', { n }), () => {
            multiMinCount = n;
            overlaySuppressed = false;
            renderMultiList();
            renderMultiOverlay();
        });
        b.classList.toggle('active', n === multiMinCount);
        filter.append(b);
    }
}

function renderMultiOverlay() {
    if (!multiResult || currentMode !== 'multi') return;
    const { counts, width, height, bounds } = multiResult;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < counts.length; i++)
        if (counts[i] >= multiMinCount) rgba.set(MULTI_COLORS[counts[i] - 1], i * 4);
    applyResult({ buffer: rgba.buffer, width, height, bounds });
    showMapLegend('multi');
}

function multiLegendHtml() {
    const total = multiResult ? multiResult.total : multiPeaks.length;
    let chips = '';
    for (let n = multiMinCount; n <= total; n++) {
        const [r, g, b] = MULTI_COLORS[n - 1];
        chips += `<span class="map-legend-swatch" style="background:rgb(${r},${g},${b})"></span><span>${n}</span>`;
    }
    return `<span>${t('legendMulti')}</span>${chips}`;
}

async function computeMulti() {
    if (!tilesReady || currentMode !== 'multi' || multiPeaks.length === 0) return;

    const myToken = ++vsToken;
    const peaks = multiPeaks.slice();

    document.getElementById('btn-cancel').style.display = 'block';
    setStatus('startingViewshed', null, 0);

    // One common mosaic covering every point's range, so the per-point
    // visibility grids line up cell for cell.
    const ranges = peaks.map(p => getViewshedTileRange(p.lat, p.lon));
    const xtMin = Math.min(...ranges.map(r => r.xtMin)), xtMax = Math.max(...ranges.map(r => r.xtMax));
    const ytMin = Math.min(...ranges.map(r => r.ytMin)), ytMax = Math.max(...ranges.map(r => r.ytMax));

    const fail = (key, params) => {
        setStatus(key, params, 0);
        document.getElementById('btn-cancel').style.display = 'none';
    };

    let mosaic;
    try {
        mosaic = await loadMosaic(xtMin, xtMax, ytMin, ytMax, (done, total) => {
            if (myToken === vsToken) setStatus('loadingTiles', { done, total }, (done / total) * 30);
        });
    } catch (err) {
        if (myToken === vsToken) fail('errorLoadingTiles', { message: err.message });
        return;
    }
    if (myToken !== vsToken) return;

    setStatus('tilesLoadedComputingViewshed', null, 30);

    if (viewshedWorker) viewshedWorker.terminate();
    viewshedWorker = new Worker('viewshed_worker.js');
    viewshedWorker.onerror = err => {
        if (myToken === vsToken) fail('workerFatalError', { message: err.message || err });
    };
    viewshedWorker.onmessage = e => {
        if (myToken !== vsToken) return;
        const d = e.data;
        if (d.type === 'progress') {
            setStatus(d.key, null, 30 + d.percent * 0.7);
        } else if (d.type === 'multiResult') {
            peaks.forEach((p, i) => { p.autoElev = p.officialElev ?? Math.round(d.autoElevs[i]); });
            multiResult = { counts: new Uint8Array(d.buffer), width: d.width, height: d.height,
                            bounds: d.bounds, total: peaks.length };
            // Don't rebuild the list under someone who is typing in it.
            if (!document.getElementById('multi-list').contains(document.activeElement)) renderMultiList();
            renderMultiOverlay();
            setStatus('doneMulti', null, 100);
            document.getElementById('btn-cancel').style.display = 'none';
        } else if (d.type === 'error') {
            fail('workerError', { message: d.message });
        }
    };
    viewshedWorker.postMessage(
        {
            elev: mosaic.elev.buffer, pw: mosaic.pw, ph: mosaic.ph,
            xtMin, ytMin, xtMax, ytMax,
            peaks: peaks.map(p => ({ lat: p.lat, lon: p.lon, elevOverride: p.elevOverride ?? p.officialElev })),
            subsample: mosaic.subsample, outSize: CONFIG.outSize,
        },
        [mosaic.elev.buffer]
    );
}

// Called by setMode() on every switch.
function enterMultiMode() {
    multiPeaks.forEach(p => p.marker.addTo(map));
    // Start with whatever was selected in single-peak mode.
    if (multiPeaks.length === 0 && selectedPeak) {
        addMultiPeak(selectedPeak);
        return;
    }
    renderMultiList();
    if (multiPeaks.length && !overlaySuppressed) {
        if (multiResult) renderMultiOverlay();
        else computeMulti();
    }
}

function leaveMultiMode() {
    multiPeaks.forEach(p => map.removeLayer(p.marker));
}

function applyMultiTranslations() {
    document.getElementById('label-multi').textContent = t('multiLabel', { max: MULTI_MAX_POINTS });
    document.getElementById('multi-select-placeholder').textContent = t('choosePeak');
    document.getElementById('label-multi-filter').textContent = t('multiFilterLabel');
    document.getElementById('multi-clear').textContent = t('multiClear');
    renderMultiList();
}

// Offer the same preset peaks as the single-peak dropdown.
for (const [key, peak] of Object.entries(PEAK_PRESETS))
    document.getElementById('multi-select').add(new Option(peak.name, key));
applyMultiTranslations();
