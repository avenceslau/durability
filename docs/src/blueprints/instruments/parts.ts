export function repeat(count: number, draw: (index: number) => string) {
  return Array.from({ length: count }, (_, index) => draw(index)).join('');
}

export function screw(x: number, y: number) {
  return `<use href="#bolt" x="${x}" y="${y}"/>`;
}

export function dialTicks(
  radius: number,
  n: number,
  major: number,
  sweep = 360,
  from = 0
) {
  return repeat(
    n,
    (i) =>
      `<path class="${i % major ? 'fine' : 'line'}" d="M0 ${-radius}v${i % major ? 5 : 10}" transform="rotate(${from + (sweep * i) / n})"/>`
  );
}

export const definitions = `<defs>
  <pattern id="section" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><path d="M0 0V4" class="fine"/></pattern>
  <pattern id="mesh" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0L6 6M0 6L6 0" class="fine"/></pattern>
  <linearGradient id="glass"><stop stop-color="var(--steel)"/><stop offset=".14" stop-color="var(--paper)"/><stop offset=".23" stop-color="var(--wash)"/><stop offset=".64" stop-color="var(--paper)"/><stop offset=".89" stop-color="var(--wash)"/><stop offset="1" stop-color="var(--steel)"/></linearGradient>
  <radialGradient id="fire"><stop stop-color="var(--ok)" stop-opacity=".6"/><stop offset="1" stop-color="var(--ok)" stop-opacity="0"/></radialGradient>
  <g id="bolt"><circle r="5.6"/><circle r="3.8" fill="var(--wash)"/><path fill="none" d="M-2.7 2L2.7 -2"/></g>
  <g id="knurl"><circle fill="url(#section)" r="18"/><circle fill="var(--wash)" r="14"/><circle r="10"/><path class="heavy" d="M-4 -5l9 9"/>${repeat(24, (i) => `<path class="fine" transform="rotate(${i * 15})" d="M0 -16v3"/>`)}</g>

  <g id="stud"><circle r="13" fill="url(#section)"/><circle r="9" fill="var(--steel)"/>${screw(0, 0)}</g>
  <g id="foot"><path fill="var(--wash)" d="M-21 0H21V6L14 12V17H-14V12L-21 6Z"/><rect x="-17" y="13" width="34" height="6" rx="2" fill="url(#section)"/></g>
</defs>`;

export function plaque(x: number, y: number, width: number, id: string) {
  return `<g transform="translate(${x} ${y})">
    <rect x="${-width / 2}" y="-17" width="${width}" height="34" rx="4" class="etched"/>
    <rect x="${4 - width / 2}" y="-13" width="${width - 8}" height="26" id="${id}Plate" rx="2"/>
    ${screw(14 - width / 2, 0)}${screw(width / 2 - 14, 0)}
    <text class="label" y="5" id="${id}"></text>
  </g>`;
}

export function bed(x: number, y: number, width: number) {
  return `<g transform="translate(${x} ${y})">
    <rect x="5" width="${width - 10}" height="25" rx="3" class="wash"/>
    <rect width="${width}" height="6" rx="2" class="steel"/>
    <rect y="20" width="${width}" height="7" rx="2" class="etched"/>
    ${repeat(Math.floor(width / 85), (i) => screw(20 + (i * (width - 40)) / Math.max(1, Math.floor(width / 85) - 1), 13))}
    <use href="#foot" x="38" y="27"/><use href="#foot" x="${width - 38}" y="27"/>
  </g>`;
}
