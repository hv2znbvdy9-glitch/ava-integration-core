# AVA Orbit Observatory

AVA Orbit is a local browser application for browsing CelesTrak's public satellite-station catalogue and inspecting SGP4 positions. It binds only to `127.0.0.1`; it does not require administrator privileges or an API key.

## Start

From the repository root, run:

```sh
npm ci
npm run orbit:start
```

Open <http://127.0.0.1:4173>. On Windows, double-click `scripts\START_AVA_ORBIT.cmd`; it opens a local server window and the browser. Node.js is required.

## Data and propagation

The bundled ISS record is a dated reference OMM sample converted from the satellite.js README example. Its element epoch is `2019-06-05T12:12:57.999Z`; its original retrieval timestamp is not recorded, and it is not represented as a current CelesTrak snapshot. Use **Refresh catalogue** to make one manual request to CelesTrak's public `stations` group. A browser can attempt a refresh only once every two hours. Failed or invalid refreshes leave the last usable snapshot unchanged. The limit is held by the local server for the lifetime of that server process.

Propagation is refused when the selected UTC time is more than seven days from the element epoch. This is a conservative age gate, not a guarantee of prediction accuracy. The orbit line is an approximate one-period ground track.

CSV exports include the selected time, element epoch, source, source URL, retrieval timestamp and SHA-256 hash of the exact catalogue snapshot used, plus the propagated coordinates and speed.

## Views and network

The 2D ground-track view is rendered locally. The optional 3D globe loads CesiumJS 1.146 from Cesium's official release CDN; WebGL availability depends on the browser and graphics environment. Catalogue refreshes contact CelesTrak only when manually requested. No analytics, account data, or user profile information are collected.

Run the local automated checks with `npm test`.
