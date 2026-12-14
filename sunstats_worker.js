// sunstats_worker.js
// Counts, for every spot in the map view, how many of the given sun positions
// are not hidden by terrain. Instead of casting one shadow map per point in
// time, it determines each spot's horizon per compass direction once and then
// compares all sun positions in that direction against it.

importScripts('dem_math.js');

const AZ_BIN_DEG = 4;

self.onmessage = function (e) {
    const {
        elev: elevBuf, pw, ph, xtMin, ytMin, subsample,
        viewBounds, outSize, maxDistM, azimuth, tanAlt
    } = e.data;

    try {
        const elev = new Int16Array(elevBuf);
        let maxElev = -Infinity;
        for (let i = 0; i < elev.length; i++)
            if (elev[i] > maxElev) maxElev = elev[i];

        const centralLat = (viewBounds.lat_min + viewBounds.lat_max) / 2;
        const pxM = pixelMetres(centralLat) * subsample;

        // Group the sun positions by direction, each group sorted by altitude.
        const groups = new Map();
        for (let i = 0; i < azimuth.length; i++) {
            const bin = Math.floor(azimuth[i] / AZ_BIN_DEG);
            if (!groups.has(bin)) groups.set(bin, []);
            groups.get(bin).push(tanAlt[i]);
        }
        const bins = Array.from(groups, ([bin, alts]) => {
            const az = (bin + 0.5) * AZ_BIN_DEG * Math.PI / 180;
            return {
                dCol: Math.sin(az) / pxM,  // mosaic cells per metre
                dRow: -Math.cos(az) / pxM,
                alts: Float64Array.from(alts).sort(),
            };
        });

        // Ray distances: every cell close by, sparser far away.
        const dists = [], curvature = [];
        for (let d = pxM; d <= maxDistM; d += Math.max(pxM, d * 0.05)) {
            dists.push(d);
            curvature.push((d * d) / (2 * R_EFF));
        }

        // Output grid: columns even in longitude, rows even in Web Mercator y
        // (which is how Leaflet stretches an image overlay).
        const mercY = lat => Math.asinh(Math.tan(lat * Math.PI / 180));
        const yNorth = mercY(viewBounds.lat_max), ySouth = mercY(viewBounds.lat_min);
        const xSpan = (viewBounds.lon_max - viewBounds.lon_min) * Math.PI / 180;
        const aspect = xSpan / (yNorth - ySouth);
        const outW = aspect >= 1 ? outSize : Math.max(1, Math.round(outSize * aspect));
        const outH = aspect >= 1 ? Math.max(1, Math.round(outSize / aspect)) : outSize;

        const counts = new Float32Array(outW * outH).fill(-1); // -1 = no data

        for (let or = 0; or < outH; or++) {
            const y = yNorth - (or + 0.5) / outH * (yNorth - ySouth);
            const lat = Math.atan(Math.sinh(y)) * 180 / Math.PI;

            for (let oc = 0; oc < outW; oc++) {
                const lon = viewBounds.lon_min + (oc + 0.5) / outW * (viewBounds.lon_max - viewBounds.lon_min);
                const px = latLonToMosaicPixel(lat, lon, xtMin, ytMin);
                const col0 = px.col / subsample, row0 = px.row / subsample;
                if (col0 < 0 || col0 >= pw || row0 < 0 || row0 >= ph) continue;

                const h0 = bilinear(elev, col0, row0, pw, ph);
                let count = 0;

                for (let b = 0; b < bins.length; b++) {
                    const { dCol, dRow, alts } = bins[b];
                    const lowest = alts[0], highest = alts[alts.length - 1];
                    let horizon = -Infinity; // as tan(angle)

                    for (let s = 0; s < dists.length; s++) {
                        const d = dists[s];
                        // Nothing this far out or further can still matter.
                        if ((maxElev - h0) / d <= Math.max(horizon, lowest)) break;
                        const qCol = col0 + d * dCol, qRow = row0 + d * dRow;
                        if (qCol < 0 || qCol >= pw || qRow < 0 || qRow >= ph) break;
                        const slope = (bilinear(elev, qCol, qRow, pw, ph) - curvature[s] - h0) / d;
                        if (slope > horizon) {
                            horizon = slope;
                            if (horizon >= highest) break; // sun never clears it
                        }
                    }

                    // Sun positions above the horizon (binary search).
                    let lo = 0, hi = alts.length;
                    while (lo < hi) {
                        const mid = (lo + hi) >> 1;
                        if (alts[mid] > horizon) hi = mid; else lo = mid + 1;
                    }
                    count += alts.length - lo;
                }
                counts[or * outW + oc] = count;
            }

            if ((or & 0x7) === 0)
                self.postMessage({ type: 'progress', percent: (or / outH) * 98 });
        }

        const bounds = {
            north: viewBounds.lat_max, south: viewBounds.lat_min,
            west:  viewBounds.lon_min, east:  viewBounds.lon_max
        };
        self.postMessage(
            { type: 'result', buffer: counts.buffer, width: outW, height: outH, bounds },
            [counts.buffer]
        );
    } catch (err) {
        console.error('[sunstats] fatal:', err);
        self.postMessage({ type: 'error', message: err.message });
    }
};
