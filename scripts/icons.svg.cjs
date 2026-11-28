// Source artwork for the app icon and the menu-bar glyph, as SVG strings.
// Rendered to PNG/ICNS by scripts/render-icons.cjs (run with Electron).
//
// Concept: two overlapping chevrons ("launch / go", a prompt moving forward) and a green
// status light (something is running). Filled, overlapping shapes with varied opacity, per
// the HIG app-icon guidance; no text, no UI replica.

/** macOS-style continuous-corner squircle (superellipse) path, centred in a 1024 canvas. */
function squircle(cx, cy, half, n = 5, steps = 360) {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const x = cx + half * Math.sign(c) * Math.abs(c) ** (2 / n);
    const y = cy + half * Math.sign(s) * Math.abs(s) ** (2 / n);
    pts.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return `M${pts.join('L')}Z`;
}

// Chevron geometry shared by the app icon and the tray glyph (1024 units).
const DX = 44; // optical centring
const back = `M${276 + DX},318 L${470 + DX},512 L${276 + DX},706`;
const front = `M${436 + DX},318 L${630 + DX},512 L${436 + DX},706`;

function appIcon() {
  const shape = squircle(512, 512, 412);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#4F8BFF"/>
      <stop offset="0.55" stop-color="#2F5BF0"/>
      <stop offset="1" stop-color="#2733B8"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.28" r="0.75">
      <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="chev" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FFFFFF"/>
      <stop offset="1" stop-color="#E3EAFF"/>
    </linearGradient>
    <radialGradient id="led" cx="0.38" cy="0.32" r="0.75">
      <stop offset="0" stop-color="#7CF5B0"/>
      <stop offset="1" stop-color="#22C96E"/>
    </radialGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="12" stdDeviation="14" flood-color="#000" flood-opacity="0.30"/>
    </filter>
    <filter id="soft" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="10" stdDeviation="16" flood-color="#0B1666" flood-opacity="0.35"/>
    </filter>
    <filter id="ledglow" x="-100%" y="-100%" width="300%" height="300%">
      <feGaussianBlur stdDeviation="18"/>
    </filter>
    <clipPath id="clip"><path d="${shape}"/></clipPath>
  </defs>
  <path d="${shape}" fill="url(#bg)" filter="url(#shadow)"/>
  <g clip-path="url(#clip)">
    <rect width="1024" height="1024" fill="url(#glow)"/>
    <g fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="118" filter="url(#soft)">
      <path d="${back}" stroke="#FFFFFF" stroke-opacity="0.38"/>
      <path d="${front}" stroke="url(#chev)"/>
    </g>
    <circle cx="${742 + DX}" cy="300" r="70" fill="#2BE07F" opacity="0.35" filter="url(#ledglow)"/>
    <circle cx="${742 + DX}" cy="300" r="58" fill="url(#led)"/>
    <circle cx="${742 + DX}" cy="300" r="58" fill="none" stroke="#FFFFFF" stroke-opacity="0.9" stroke-width="10"/>
    <path d="${shape}" fill="none" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="5"/>
  </g>
</svg>`;
}

/**
 * Menu-bar template glyph (black + alpha only; macOS tints it). Drawn in an 18x18 box.
 * active: status light filled (apps running); idle: hollow ring.
 */
function trayGlyph(active) {
  // Drawn on its own 18-unit grid (a scaled-down app icon is too thin at menu-bar size).
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">
  <g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.1">
    <path d="M2.6,4.4 L7,9 L2.6,13.6" stroke-opacity="0.45"/>
    <path d="M7.6,4.4 L12,9 L7.6,13.6"/>
  </g>
  ${active ? '<circle cx="15.2" cy="4" r="2.2" fill="#000"/>' : '<circle cx="15.2" cy="4" r="1.7" fill="none" stroke="#000" stroke-width="1.1"/>'}
</svg>`;
}

/** Menu status lights. */
function dot(color) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
  <circle cx="8" cy="8" r="4.25" fill="${color}"/>
  <circle cx="8" cy="8" r="4.25" fill="none" stroke="#000" stroke-opacity="0.12" stroke-width="0.6"/>
</svg>`;
}

module.exports = { appIcon, trayGlyph, dot };
