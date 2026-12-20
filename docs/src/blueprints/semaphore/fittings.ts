import { repeat, screw } from '../instruments/parts';

export function boundaryTag(
  x: number,
  y: number,
  width: number,
  title: string
) {
  return `<g transform="translate(${x} ${y})">
    <rect x="${-width / 2}" y="-14" width="${width}" height="28" rx="3" class="solid"/>
    <text class="boundaryTitle" y="5">${title}</text>
  </g>`;
}

export function port(x: number, y: number, id: string) {
  return `<g transform="translate(${x} ${y})"><rect id="${id}" class="glass" x="-14" y="-6" width="28" height="12" rx="2"/>${screw(-10, 0)}${screw(10, 0)}</g>`;
}

export function pipe(id: string, path: string) {
  return `<path class="outline" stroke-width="16" d="${path}"/>
    <path class="outline" stroke-width="13" stroke="var(--paper)" d="${path}"/>
    <path class="fine" d="${path}" stroke-dasharray="3 6"/>
    <path class="wire" id="${id}Flow" d="${path}" pathLength="1"/>
    <g transform="translate(0 0)" id="${id}Loss"><circle r="17" class="hot"/><path d="M-6 -6L6 6M-6 6L6 -6" class="outline" stroke="var(--warn)" stroke-width="3"/></g>
    <g id="${id}Packet">
      <path d="M-36 -14H36A14 14 0 0 1 36 14H-36A14 14 0 0 1 -36 -14Z" id="${id}Tag"/>
      <path class="glint" d="M-41 -11V11M41 -11V11"/>
      <text y="5" class="packet" id="${id}Text"></text>
    </g>`;
}

export function socket(x: number, y: number) {
  return `<g transform="translate(${x} ${y})"><rect x="-8" y="-17" width="16" height="34" rx="2" class="etched"/>${screw(0, -11)}${screw(0, 11)}</g>`;
}

export function token(id: string, x: number, y: number, slot: number) {
  return `<g transform="translate(${x} ${y})">
    <circle r="40" class="etched"/><circle r="37" class="glass"/><circle r="33" class="wash"/><circle r="35" pathLength="1" transform="rotate(-90)" class="outline" stroke="var(--warn)" stroke-width="4" id="${id}Timer"/>
    <g id="${id}Wheel">
      ${repeat(24, (i) => `<path d="M0 -32v${i % 3 ? 4 : 8}" class="${i % 3 ? 'fine' : 'line'}" transform="rotate(${15 * i})"/>`)}
      <path d="M-6 -32H6L0 -24Z" class="solid"/>
    </g>
    <circle r="23" id="${id}Disc"/><text x="0" y="6" class="num" id="${id}Owner"></text>
    <text y="-45" class="small" id="${id}Grant">SLOT ${slot}</text>
    <text y="54" class="small" id="${id}State"></text>
  </g>`;
}
