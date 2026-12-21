import { dialTicks, screw, repeat } from '../instruments/parts';

export function coil(x: number, y: number, length: number, width: number) {
  const h = width / 2;

  return `<g transform="translate(${x} ${y})">
    <rect x="-8" y="${-h - 7}" width="${length + 16}" height="${width + 14}" class="glass"/>
    <rect x="-4" y="${-h - 4}" width="${length + 8}" height="${width + 8}" class="wash"/>
    <rect width="${length}" y="${-h}" height="${width}" class="glass"/>
    ${repeat(Math.floor(length / 4), (i) => `<path class="line" d="M${i * 4} ${-h}q6 5 0 ${width}"/>`)}
    <path d="M0 ${-width * 0.28}H${length}" class="hollow"/>
    <path class="etched" d="M-8 ${-h - 7}h6v${width + 14}h-6ZM${length + 2} ${-h - 7}h6v${width + 14}h-6Z"/>
  </g>`;
}

function valve(x: number, y: number, scale: number) {
  return `<g transform="translate(${x} ${y}) scale(${scale})">
    <path d="M-30 0V-26C-30 -48 -45 -54 -45 -91V-135Q-45 -166 -14 -173L-5 -177L0 -189L5 -177L14 -173Q45 -166 45 -135V-91C45 -54 30 -48 30 -26V0Z" class="glass"/>
    <path d="M-25 -14C-24 -60 -40 -51 -40 -100V-135Q-39 -163 -10 -169M21 -165Q40 -155 40 -138V-103C40 -56 25 -57 25 -16" class="fine"/>
    <path d="M-36 -120V-135Q-36 -149 -24 -157" class="outline" stroke="var(--paper)" stroke-width="4"/>
    <ellipse rx="44" ry="74" cy="-95" fill="url(#fire)" stroke="none" class="aura"/>
    <path d="M-20 1V-139H20V1M-29 -123H29M-29 -65H29M0 -139V-155" class="heavy"/>
    <path d="M-29 -132H-18V-58H-29ZM18 -132H29V-58H18Z" class="engraving"/>
    ${repeat(12, (i) => `<path d="M-18 ${-125 + 6 * i}l36 -3" class="fine"/>`)}
    <path class="outline heater" d="M-9 -24V-99L-1 -119L9 -99V-24" stroke="var(--ok)" stroke-width="3.6"/>
    <path d="M-16 -5V-37H16V-5M-23 -37H23M-22 -42H22M-23 -49H23" class="line"/>
    <rect x="-34" y="-22" width="68" height="24" rx="4" class="glass"/>
    ${repeat(12, (i) => `<path class="line" d="M${-28 + i * 5} -18v16"/>`)}
    <rect x="-40" y="-4" width="80" height="10" rx="2" class="etched"/>
    <rect x="-28" y="6" width="56" height="12" class="steel"/>
    ${screw(-20, 12)}${screw(20, 12)}
  </g>`;
}

export function transmitter(cutaway = false) {
  return `<path class="heavy" d="M103 122V101Q103 86 119 86H135Q147 86 147 74V48H259V119M180 72V48"/>
    <path d="M128 41h144v14H128Z" class="etched"/>
    ${coil(141, 47, 114, 24)}
    <path class="fine" d="M125 47H46V43"/><text class="label left" x="46" y="34">RF COIL</text>
    <path class="heavy" d="M102 261V405H254V264M179 251V389H315${cutaway ? 'V287H329' : 'V258H355'}"/>
    <path class="etched" d="M62 275H80V430H62ZM274 275H292V430H274Z"/>
    ${valve(103, 259, 0.75)}${valve(257, 259, 0.75)}${valve(180, 259, 1)}
    ${[103, 180, 257].map((x, i) => `<g transform="translate(${x} ${i === 1 ? 73 : 119})"><path class="glass" d="M-7 1V-5H7V1Z"/><rect x="-9" y="-6" width="18" height="4" rx="1" class="steel"/></g>`).join('')}
    <rect x="42" y="277" width="273" height="13" rx="3" class="glass"/>
    ${[55, 159, 204, 302].map((x) => screw(x, 283)).join('')}
    ${[103, 180, 257].map((x) => `<path class="etched" d="M${x - 13} 290h26v6h-26Z"/>`).join('')}
    <g transform="translate(0 354)">
      <rect x="36" y="-6" width="${cutaway ? 301 : 380}" height="12" class="glass"/>
      ${repeat(18, (i) => `<path d="M${113 + i * 7} -44h3q15 42 0 86h-3Z" class="wash"/>`)}
      <rect x="98" y="-46" width="10" height="92" class="etched"/>
      <rect x="249" y="-46" width="10" height="92" class="etched"/>
      ${screw(103, 0)}${screw(254, 0)}
      <g transform="translate(62 0)"><circle r="31" class="wash"/>${dialTicks(30, 40, 5)}<use href="#knurl" id="tuner"/></g>
      <text class="micro" x="178" y="70">TUNING BANK</text>
    </g>`;
}
