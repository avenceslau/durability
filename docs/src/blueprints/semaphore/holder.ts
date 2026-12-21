import { plaque, repeat, screw } from '../instruments/parts';
import { boundaryTag, pipe, port, socket, token } from './fittings';
import { machine } from './press';

const stations = [
  { id: 'A', x: 215 },
  { id: 'B', x: 620 },
  { id: 'C', x: 1025 },
];

function interlock(slot: number, x: number) {
  return `<g transform="translate(${x} 102) scale(${slot === 1 ? 1 : -1} 1)">
    <path d="M-104 -24H-48V24H-104Z" class="etched"/>
    <rect x="-97" y="-19" width="46" height="38" rx="3" class="glass"/>
    <path d="M-101 0H-63" class="fine"/>
    <path id="spring${slot}" class="linework"/>
    <g id="pawl${slot}">
      <path d="M-71 -13H-64V-6H-45L-39 0L-45 6H-64V13H-71Z" class="joint"/>
      <path class="fine" d="M-63 0H-49"/>
    </g>
    <rect x="-58" y="-12" width="8" height="24" rx="1" class="etched"/>
    <rect x="48" y="-17" width="96" height="34" class="glass"/>
    <path class="linework" d="M46 -28H116M46 28H116"/>
    ${repeat(15, (i) => `<path class="fine" d="M${51 + i * 4} -27v${i % 5 ? 4 : 8}M${51 + i * 4} 27v-${i % 5 ? 4 : 8}"/>`)}
    <g id="rack${slot}">
      <path class="joint" d="M36 -6H134V6H36Z"/>
      ${repeat(11, (i) => `<path class="line" d="M${47 + i * 6} -6l4 12"/>`)}
      <rect x="36" y="-10" width="8" height="20" id="dog${slot}"/>
    </g>
    ${[64, 99].map((pos) => `<rect x="${pos - 6}" y="-18" width="12" height="36" rx="2" class="etched"/>${screw(pos, 0)}`).join('')}
    <path class="etched" d="M-93 33H-46V44H-93ZM-93 -44H-46V-33H-93Z"/>
    ${screw(-70, 39)}${screw(-70, -39)}
  </g>`;
}

const bank = `<rect class="boundary" x="262" y="12" width="716" height="192" rx="14"/><g transform="translate(0 11)"><path d="M310 38H925L945 58V148L925 168H310L292 148V58Z" class="etched"/>
  <path d="M316 46H918L937 62V144L918 160H316L300 144V62Z" class="glass"/>
  ${[310, 926].map((x) => screw(x, 66) + screw(x, 139)).join('')}
  ${token('p1', 406, 102, 1)}${token('p2', 834, 102, 2)}
  ${interlock(1, 406)}${interlock(2, 834)}
  <g transform="translate(620 96)">
    <circle r="88" class="glass"/><circle r="82" class="etched"/><circle r="76"/>
    ${repeat(41, (i) => `<path class="${i % 10 ? 'fine' : 'line'}" d="M0 -72v${i % 10 ? 5 : 10}" transform="rotate(${i * 5 - 100})"/>`)}
    <path class="fine" d="M-69 11A70 70 0 0 1 69 11"/><text class="label" x="-55" y="13">0</text><text class="label" y="-50">1</text><text class="label" x="55" y="13">2</text>
    <g id="poolNeedle"><path class="solid" d="M-3 10L0 -47L3 10Z"/></g><use href="#stud"/>
    <path d="M-43 21L-54 32V47L-43 55H43L54 47V32L43 21Z" class="glass"/>
    <rect x="-43" y="22" width="86" height="33" rx="4" class="etched"/>
    <rect x="-39" y="26" width="78" height="25" id="totalFace"/>
    <text y="45" class="num" id="total"></text>
    ${[45, 135, 225, 315].map((a) => `<g transform="rotate(${a})">${screw(0, -82)}</g>`).join('')}
  </g>

  ${boundaryTag(409, 15, 212, 'HOLDER DO · ACME')}
  <text x="830" y="21" class="cap" id="budgetLabel">TWO SHARED PERMITS</text>
  <g id="sweep">
    <path d="M922 45V82H879" class="outline" stroke-width="10"/>
    <path d="M922 45V82H879" class="outline" stroke="var(--paper)" stroke-width="7"/>
    <path d="M922 45V82H879" class="wire" id="reclaim" pathLength="1"/>
  </g></g>`;

const lines = [
  'M292 113H154Q124 113 124 143V268',
  'M620 195V208Q620 236 592 236H557Q529 236 529 264V268',
  'M945 113H1110Q1141 113 1141 144V194Q1141 231 1104 231H967Q934 231 934 264V268',
];

function station(id: string, x: number) {
  return `<g transform="translate(${x} 308)">
    <rect id="outline${id}" class="boundary" x="-197" y="-40" width="394" height="307" rx="11"/>
    ${boundaryTag(28, -33, 201, 'CLIENT DO · ' + id + (id === 'B' ? ' ↗' : ''))}
    <path class="outline" d="M-91 -40V31" stroke-width="12"/>
    <path class="outline" d="M-91 -40V31" stroke="var(--paper)" stroke-width="9"/>
    <path class="glass" d="M-104 -5H-78V6H-104Z"/>
    <path class="wire" id="admission${id}" pathLength="1" d="M-91 -39V27"/>
    <path class="etched" d="M-97 5H-85V29H-97Z"/>
    <text class="small" x="-144" y="11">CLUTCH</text>
    <path class="fine" d="M-149 15V24"/>
    ${machine('cell' + id, id)}
    <path d="M-187 218H183V246H-187Z" class="etched"/>
    <rect x="-181" y="222" width="358" height="38" rx="4" class="glass"/>
    <text x="-110" y="246" id="client${id}" class="small"></text>
    <g transform="translate(157 -23)"><circle r="11" class="etched"/><circle id="live${id}" r="6"/></g>
    <path d="M-41 223V260" class="line"/>
    ${plaque(69, 241, 207, 'status' + id)}
  </g>`;
}

export const holderArt = `
  ${bank}
  ${stations.map(({ id, x }) => station(id, x)).join('')}
  <text class="label" x="133" y="68">A ↔ HOLDER</text>
  <text class="small" x="133" y="88">RPC</text>
  <text class="label" x="1100" y="68">C ↔ HOLDER</text>
  <text class="small" x="1100" y="88">RPC</text>
  <text class="label" x="765" y="238">B ↔ HOLDER · RPC</text>
  <text class="small-cap" x="332" y="231">↑ DEMAND · CLAIM · RELEASE</text>
  <text class="small-cap" x="332" y="250">↓ GRANT · CONFIRMATION</text>
  ${socket(262, 113)}${socket(978, 113)}${port(620, 204, 'poolPort')}
  ${stations.map(({ id, x }) => port(x - 91, 268, 'port' + id)).join('')}
  ${lines.map((route, i) => pipe('rpc' + stations[i].id, route)).join('')}
  <g id="inspectB" role="button" class="inspect" tabindex="0" aria-label="Inspect client B">
    <rect x="423" y="268" width="394" height="307" rx="11" class="border" stroke="transparent" fill="transparent"/>
  </g>`;
