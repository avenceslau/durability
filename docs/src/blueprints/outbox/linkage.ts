import { repeat, screw } from '../instruments/parts';

const intakePath =
  'M18 49H115Q130 49 130 62Q130 74 115 74H54Q36 74 36 92V103Q36 120 52 120H70';

export const supply = `<text x="19" y="27" class="small left">SCHEDULER STEAM</text>
  <path class="wash" d="M26 144H208V160H26Z"/>
  <path d="${intakePath}" stroke-width="15" class="outline"/>
  <path d="${intakePath}" stroke-width="12" stroke="var(--paper)" class="outline"/>
  <path id="inlet" d="${intakePath}" pathLength="1" stroke-width="9" stroke="var(--ok)" class="outline"/>
  <path id="flow" d="${intakePath}" class="glint" stroke-dasharray="5 9"/>
  <rect x="13" y="36" width="10" height="26" rx="2" class="etched"/>
  <g transform="translate(75 49)" id="steamControl" class="dieKey" role="button" tabindex="0" aria-label="Hold steam"><title>Hold or release Scheduler steam</title>
    <circle r="17" class="stock"/><circle r="13" class="socket"/>
    <g id="valve"><path class="solid" d="M-12 -4H12V4H-12Z"/>${screw(0, 0)}</g>
  </g>
  <path class="heavy" d="M128 62H170V51H186"/>
  <g transform="translate(199 46)">
    <circle r="37" class="etched"/><circle r="32" class="glass"/><circle r="28"/>
    ${repeat(21, (i) => `<path class="${i % 5 ? 'fine' : 'line'}" d="M0 -26v${i % 5 ? 3 : 6}" transform="rotate(${i * 12 - 120})"/>`)}
    <path d="M0 5L0 -23" id="needle" class="heavy"/>
    ${screw(0, 0)}<text id="power" y="17" class="tiny"></text>
  </g>
  <rect x="61" y="86" width="144" height="68" rx="3" class="etched"/>
  <rect x="63" y="97" width="140" height="46" class="glass"/>
  <rect id="chamber" x="66" y="97" height="46" stroke="none" fill="var(--ok)"/>
  ${repeat(13, (i) => `<path d="M${73 + i * 10} 98v4M${73 + i * 10} 142v-4" class="fine"/>`)}
  <g id="steamRod">
    <rect x="-124" y="-7" width="124" height="14" class="stock"/>
    <path d="M-118 -3H-10" class="fine"/>
    <rect x="-131" y="-23" width="17" height="46" class="joint" rx="2"/>
    <path d="M-126 -22V22M-119 -22V22" class="thin"/>
  </g>
  ${[60, 196].map((x) => `<g transform="translate(${x} 120)"><rect class="stock" x="-6" y="-39" width="12" height="78" rx="2"/>${screw(0, -29)}${screw(0, 29)}</g>`).join('')}
  <rect x="191" y="107" width="13" height="26" rx="3" class="etched"/>
  <g id="exhaust" transform="translate(142 68)">
    ${repeat(3, (i) => `<path class="line" d="M${i * 8} 0q-10 -7 0 -12t0 -15"/>`)}
  </g>`;

export const frameCasting = `<path class="etched" d="M241 377V83Q241 19 307 19H429Q500 19 500 83V377H458V92Q458 58 423 58H310Q283 58 283 91V377Z"/>
  <path class="glass" d="M247 374V83Q247 26 307 26H429Q493 26 493 83V374H465V92Q465 51 423 51H310Q276 51 276 91V374Z"/>
  <path class="fine" d="M253 367V83Q253 34 307 34H428Q487 34 487 83V367"/>
  ${[263, 478]
    .map(
      (x) => `<g transform="translate(${x} 0)">
    <rect x="-14" y="145" width="28" height="207" class="stock"/>
    <rect x="-17" y="139" width="34" height="17" class="etched"/>
    <path class="steel" d="M-11 330L-27 374H27L11 330Z"/>
    <rect x="-20" y="336" width="40" height="12" class="stock"/>
    ${screw(0, 362)}${screw(0, 64)}
  </g>`
    )
    .join('')}
  <rect x="338" y="13" width="64" height="48" rx="4" class="glass"/>
  ${screw(348, 24)}${screw(392, 24)}${screw(348, 50)}${screw(392, 50)}
  <path class="fine" d="M392 76H446M392 104H446"/>
  <path class="faint" d="M264 91A122 122 0 0 0 370 154"/>
  <text x="419" y="94" class="tiny">TOGGLE</text>`;

const toggleLength = 122;
const couplingLength = 57;

function arm(id: string, length: number) {
  return `<g id="${id}" data-length="${length}">
    <path class="joint" d="M0 -12L16 -7H${length - 16}L${length} -12V12L${length - 16} 7H16L0 12Z"/>
    <rect x="17" y="-3" width="${length - 34}" height="6" rx="3" class="glass"/>
  </g>`;
}

export const toggle = `${arm('pistonLink', couplingLength)}${arm('upperLink', toggleLength)}${arm('lowerLink', toggleLength)}
  <use href="#stud" id="wrist"/><use href="#stud" id="crossPin"/>
  <g id="knee"><circle r="19" class="etched"/><use href="#stud"/></g>
  <g transform="translate(370 32)"><circle r="18" class="glass"/><use href="#stud"/></g>`;

export const ram = `<g id="ram">
    <path d="M-36 -26L-20 -59H20L36 -26Z" class="etched"/>

    <path d="M-106 -10L-63 -16L-30 -30H30L63 -16L108 -10V12L54 21H-54L-106 12Z" class="glass"/>
    <path class="fine" d="M-100 -5H100M-100 6H100"/>
    ${[-107, 108].map((x) => `<rect x="${x - 17}" y="-15" width="34" height="30" class="etched" rx="4"/><use href="#stud" x="${x}"/>`).join('')}
    <rect x="-66" y="-29" width="132" height="58" rx="5" class="etched"/>
    <circle r="44" class="glass"/><circle r="40" class="engraving"/>
    <rect x="-26" y="-12" width="52" height="24" rx="4"/><text class="micro" y="4">EMPTY</text>
    <g id="die" pointer-events="none">
      <circle r="37" class="solid"/><circle r="32" class="sealFace"/>
      ${repeat(24, (i) => `<path class="glint" transform="rotate(${i * 15})" d="M0 -35v1"/>`)}
      <use y="-6" id="dieGlyph" class="foil"/><text id="dieVersion" y="20" class="sealText"></text>
    </g>
    ${[-1, 1]
      .map(
        (
          side
        ) => `<g transform="scale(${side} 1)"><g id="${side < 0 ? 'left' : 'right'}Jaw">
      <path class="joint" d="M31 -29H67V29H31L38 15V-15Z"/>
      <path d="M36 -23H62V23H36" class="line"/>
      ${repeat(3, (i) => `<path d="M43 ${16 + i * 3}H60M43 ${-16 - i * 3}H60" class="fine"/>`)}
      <use href="#stud" x="52"/>
    </g></g>`
      )
      .join('')}
  </g>`;

export const lock = `<g transform="translate(513 133)">
    <path class="glass" d="M-39 -13H1L19 0L1 13H-39Z"/>
    <g id="lever">
      <path class="joint" d="M-11 -64H11L7 -17L13 0L7 17L11 62H-11L-7 17L-13 0L-7 -17Z"/>
      <path d="M0 -48V-20M0 19V48" class="line"/>

    </g>
    <use href="#stud"/>
    <g transform="translate(0 -60)"><g id="plunger"><path class="glass" d="M9 -6H48V6H9Z"/><rect x="-8" y="-15" width="16" height="30" rx="6" class="etched"/>
      <rect x="-4" y="-12" width="8" height="24" rx="4"/>
      <path class="steel" d="M45 -15H56V15H45Z"/></g></g>
    <g id="boltSlide"><rect x="-70" y="53" width="69" height="11" class="glass"/>
      <path class="joint" d="M-76 50H-64V69H-76Z"/>
      <rect x="-9" y="42" width="18" height="32" rx="6" class="etched"/><rect x="-5" y="46" width="10" height="24" rx="5"/>
    </g>
    <g id="leverPins">${screw(0, -60)}${screw(0, 58)}</g>
    <path class="outline" stroke-width="4" pathLength="1" id="feedback" d="M44 -60H0V58H-61"/>
  </g>`;
