import { plaque, repeat, screw } from '../instruments/parts';

const cx = 173;
export const cy = 170;
const wheelRadius = 126;
export const exitX = cx + wheelRadius;
const turn = Math.PI * 2;

export const gradients = `<defs>
  ${['var(--ink)', 'var(--ok)', 'var(--ink)'].map((color, index) => `<radialGradient id="glaze${index}" cx=".28" cy=".2" r=".79"><stop stop-color="var(--paper)"/><stop offset=".25" stop-color="${color}" stop-opacity=".73"/><stop offset=".66" stop-color="${color}"/><stop offset="1" stop-color="${color}"/></radialGradient>`).join('')}
  <g id="clamp"><rect x="-7" y="-10" width="14" height="20" rx="2" fill="url(#section)"/>${screw(0, 0)}</g>
</defs>`;

export function marble(id: string) {
  return `<g id="${id}">
    <circle r="18" fill="url(#glaze0)" id="${id}Rim"/>
    <g id="${id}Spin">
      <path d="M-15 -1A15 15 0 0 1 4 -14M15 1A15 15 0 0 1 -4 14" class="glint"/>
      <path d="M-2 12H2V18H-2Z" fill="var(--paper)" stroke="none"/>
      <circle r="2.6" cy="-15" class="glass"/>
    </g>
    <circle r="11.7" stroke="none"/>
    <text class="ball-number" y="5" id="${id}Text"></text>
  </g>`;
}

const gearDistance = Math.hypot(298 - cx, 345 - cy);
const pitch = gearDistance / 66;
const meshAngle = (Math.atan2(345 - cy, 298 - cx) * 360) / turn;

function gear(teeth: number) {
  const radius = teeth * pitch;
  const shoulder = Math.PI * pitch * 0.61;
  const tip = Math.PI * pitch * 0.29;

  return `<circle r="${radius - 5}" class="steel"/>${repeat(teeth, (i) => `<path d="M${radius - 6} ${-shoulder}L${radius + 5} ${-tip}V${tip}L${radius - 6} ${shoulder}Z" class="glass" transform="rotate(${(i * 360) / teeth})"/>`)}`;
}

const pilotLine =
  'M77 386V433Q77 453 97 453H355Q376 453 376 432V91Q376 68 354 68Q340 68 340 83';

const gateSupply = `<path class="outline" stroke-width="13" d="${pilotLine}"/>
  <path class="outline" stroke-width="10" stroke="var(--paper)" d="${pilotLine}"/>
  <path class="outline" stroke-width="7" stroke="var(--ok)" id="pilot" pathLength="1" d="${pilotLine}"/>
  <path class="glint" id="pilotFlow" stroke-dasharray="4 10" d="${pilotLine}"/>
  ${[120, 310, 409].map((y) => `<rect class="etched" x="363" y="${y}" width="26" height="9"/>`).join('')}`;

export const escapeWheel = `<g transform="translate(${cx} ${cy})">
    <path d="M-94 261L-69 83H69L94 261Z" class="glass"/>
    <path d="M-84 261L-62 123H62L84 261Z" class="etched"/>
    <g transform="rotate(${meshAngle})"><g id="clockGear">${gear(48)}</g></g><circle r="151" class="glass"/><circle r="147" class="etched"/>
    <circle r="141" class="wash"/>
    <g id="indexWheel" data-cx="${cx}" data-cy="${cy}" data-radius="${wheelRadius}">
      ${repeat(
        8,
        (i) => `<g transform="rotate(${i * 45})">
        <path class="glass" d="M-45 -111L-32 -137L-18 -143H18L33 -133L43 -115L28 -69H-26Z"/>
        <circle cy="-126" r="23" class="etched"/><circle cy="-126" r="20" class="wash"/><path d="M-16 -128A16 16 0 0 1 16 -128" class="fine"/>
        <path class="line" d="M-29 -118L-19 -95H19L29 -118"/>
        ${screw(0, -95)}
      </g>`
      )}
    </g>
    ${repeat(8, (i) => `<g transform="rotate(${22.5 + 45 * i})">${screw(0, -146)}</g>`)}
    <circle r="98" class="etched"/><circle r="94" class="glass"/><circle r="90"/>
    ${repeat(60, (i) => `<path d="M0 -87v${i % 5 === 0 ? 10 : 4}" class="${i % 5 === 0 ? 'heavy' : 'line'}" transform="rotate(${6 * i})"/>`)}
    ${repeat(12, (i) => `<text class="clock-number" x="${66 * Math.sin((turn * i) / 12)}" y="${5 - 66 * Math.cos((turn * i) / 12)}">${i * 5}</text>`)}
    <circle r="50" class="glass"/><circle r="45" class="etched"/>
    <path d="M-43 -17H43V18H-43Z"/>
    <g id="sweep"><path d="M-5 -54L0 -85L5 -54Z" class="solid"/><circle r="3" cy="-56" class="wash"/></g>
    <text class="time" y="8" id="clock"></text>
    <text class="smallCaps" y="33">UTC</text><text class="microPlate" y="-25">MASTER</text>
    <path d="M136 -32H162V32H136Q157 0 136 -32Z" class="glass"/>
    <path class="fine" d="M126 -23L155 -12M126 23L155 12"/>
  </g>
  ${marble('nextBall')}${marble('reserve')}${marble('third')}
  ${gateSupply}
  <g transform="translate(340 170)">
    <rect x="-14" y="-89" width="28" height="65" rx="3" class="etched"/><rect x="-10" y="-83" width="20" height="57" class="glass"/>
    <rect id="gatePressure" x="-9" y="-81" width="18" height="0" stroke="none" fill="var(--ok)"/><g id="release"><rect x="-5" y="-34" width="10" height="52" rx="4" class="joint"/><rect x="-10" y="-37" width="20" height="8" class="steel"/></g>
    <rect x="-14" y="-30" width="28" height="9" class="etched"/><path id="gateSpring" class="line" transform="translate(-340 -170)"/>
  </g>`;

export const steamDrive = `<path d="M22 386H94" class="outline" stroke-width="18"/>
  <path d="M22 386H94" class="outline" stroke="var(--paper)" stroke-width="15"/>
  <path id="steam" d="M22 386H94" class="outline" stroke="var(--ok)" stroke-width="10" pathLength="1"/>
  <path id="flow" d="M22 386H94" class="glint" stroke-dasharray="5 9"/>
  <rect x="18" y="370" width="12" height="32" class="etched"/>
  <g transform="translate(58 386)" id="inlet" tabindex="0" role="button" aria-label="Hold Scheduler steam through three ticks"><title>Simulate a late wake</title><circle r="18" class="glass"/><g id="valve"><path class="solid" d="M-14 -4H14V4H-14Z"/>${screw(0, 0)}</g></g>
  <rect x="89" y="355" width="127" height="63" rx="5" class="etched"/>
  <rect x="94" y="366" width="116" height="40" class="glass"/>
  <rect x="95" y="367" height="38" stroke="none" id="pressure" fill="var(--ok)" opacity=".3"/>
  <g id="drive"><path class="glass" d="M0 380H156V392H0Z"/><rect y="366" width="14" height="40" class="joint"/><path d="M5 366V406M10 366V406" class="thin"/></g>
  ${[89, 215].map((x) => `<rect x="${x - 6}" y="352" width="12" height="68" class="glass"/>${screw(x, 359)}${screw(x, 413)}`).join('')}
  <g transform="translate(298 345)">
    <g transform="rotate(${meshAngle + 10})"><g id="driveGear">${gear(18)}</g></g><circle r="51" class="etched"/><circle r="45" class="glass"/>
    <g id="ratchet">${repeat(12, (i) => `<path d="M0 -41L16 -28L12 -22L0 -26Z" class="steel" transform="rotate(${i * 30})"/>`)}<circle r="26"/>${repeat(6, (i) => `<circle r="5" cy="-18" class="etched" transform="rotate(${i * 60})"/>`)}</g>
    <g id="yoke"><rect x="-10" y="10" width="20" height="44" rx="5" class="glass"/><rect x="-5" y="15" width="10" height="32" rx="5" class="etched"/></g><g id="pawl"><path class="joint" d="M-7 0V43H7V0Z"/><use href="#stud" y="41"/></g>
    <use href="#stud"/>
  </g>
  ${plaque(157, 337, 150, 'next')}
  <path class="fine" d="M9 335H66M17 335V354H58V364"/>
  <text class="dialText" x="38" y="307">FROM</text>
  <text class="dialText" x="38" y="326">SCHEDULER</text>
  <rect x="94" y="419" width="139" height="20" class="glass"/><text id="supplyState" class="small" x="163" y="434"></text>`;
