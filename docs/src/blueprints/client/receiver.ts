import { bed, dialTicks, repeat, screw } from '../instruments/parts';
import { coil, transmitter } from '../socket/transmitter';

const station = `<g transform="translate(0 26) scale(.8)">${transmitter(true)}</g>
  <path class="glass" d="M242 313H279V427H242Z"/>
  <path class="etched" d="M246 313H253V427H246ZM268 313H275V427H268Z"/>
  <path class="heavy" d="M260 337V270H287"/><use href="#stud" x="260" y="310"/>
  <g transform="translate(264 270)">
    ${coil(-8, 0, 26, 26)}
    <path d="M18 -12Q38 -20 56 -48V48Q38 20 18 12Z" class="glass"/>
    <path class="fine" d="M20 -6Q39 -10 56 -26M20 6Q39 10 56 26"/>
    <ellipse cx="56" rx="8" ry="48" class="etched"/><ellipse cx="56" rx="4" ry="40" id="mouth"/>
  </g>
  <rect x="39" y="367" width="206" height="59" rx="6" class="etched"/>
  <rect x="44" y="372" width="196" height="49" rx="5" id="ledger"/>
  <text class="label left" x="58" y="401">SAVED ITEMS</text>
  <rect x="167" y="379" width="61" height="35" rx="3"/>
  <text class="count" id="saved" x="198" y="405"></text>
  ${bed(19, 426, 275)}
  <text x="158" y="501" class="title">DURABLE OBJECT</text>`;

const casework = `<path d="M488 438V146Q488 37 602 37H1098Q1210 37 1210 146V438Z" class="etched"/>
  <path d="M496 431V146Q496 45 602 45H1098Q1202 45 1202 146V431Z" class="wash"/>
  <path d="M509 431V149Q509 58 603 58H1096Q1189 58 1189 149V431Z"/>
  ${[503, 1195].map((x) => [151, 220, 323, 406].map((y) => screw(x, y)).join('')).join('')}
  ${[631, 748, 940, 1060].map((x) => screw(x, 51)).join('')}
  ${bed(476, 435, 747)}
  <path class="glass" d="M736 43V31L752 15H946L962 31V43Z"/>
  <text x="849" y="35" class="label">B · BROWSER TAB</text>
  <text x="849" y="505" class="title">SOCKET CLIENT · RECEIVER B</text>`;

const meter = `<g transform="translate(634 182)">
  <path d="M-101 0A101 101 0 0 1 101 0Z" class="etched"/>
  <path d="M-95 0A95 95 0 0 1 95 0Z" class="glass"/>
  ${dialTicks(90, 51, 5, 183.6, -90)}
  <path d="M-74 -6A75 75 0 0 1 -47 -58" stroke="var(--warn)" class="outline" stroke-width="4"/>
  <path d="M47 -58A75 75 0 0 1 74 -6" stroke="var(--ok)" class="outline" stroke-width="4"/>
  <text class="label" y="-49">LINK</text>
  <path d="M-4 0L0 -81L4 0Z" class="solid" id="needle"/>
  <use href="#stud"/>
  <rect x="-93" y="16" width="186" height="30" rx="5" id="linkLight"/>
  <text id="status" y="36" class="cap"></text>
  <g transform="translate(-171 88)">
    <path class="etched" d="M0 -7H30V7H0Z"/>
    <g id="aerial"><rect x="-5" y="-87" width="10" height="87" class="glass"/>
      <rect x="-3" y="-111" width="6" height="24" class="steel"/>
      ${repeat(6, (i) => `<rect x="-10" y="${-49 + i * 7}" width="20" height="5" rx="2.5" class="wash"/>`)}
      <circle cy="-111" r="7" class="glass"/>
    </g>
    <circle r="18" class="etched"/><use href="#stud"/>
  </g>
</g>`;

const clock = `<g transform="translate(841 150) scale(.93)">
  <circle r="85" class="etched"/><circle r="79" class="glass"/><circle r="74"/>
  ${dialTicks(71, 60, 5)}
  <path d="M0 -54A54 54 0 1 1 -.05 -54" pathLength="1" class="outline" stroke-width="5" id="arc"/>
  <g id="escapement">
    ${repeat(18, (i) => `<path class="steel" transform="rotate(${20 * i})" d="M-4 -46V-36H4V-46Z"/>`)}
    <circle class="wash" r="39"/><circle class="etched" r="32"/>
    ${repeat(6, (i) => `<g transform="rotate(${i * 60})"><circle cy="-23" r="8"/></g>`)}
  </g>
  <path d="M0 -65L-4 -37V8H4V-37Z" class="solid" id="hand"/>
  <use href="#stud"/>
  <path class="steel" d="M-88 68H88V98H-88Z"/>
  <rect x="-83" y="72" width="166" height="22" rx="2"/>
  <text class="label" y="88" id="backoff"></text>
</g>`;

const grille = `<g transform="translate(1051 154)">
  <rect x="-99" y="-71" width="198" height="129" rx="35" class="etched"/>
  <rect x="-92" y="-64" width="184" height="115" rx="31" class="engraving"/>
  ${repeat(13, (i) => `<rect x="${-81 + i * 13}" y="${-36 - Math.min(i, 12 - i, 2) * 10}" width="6" height="${59 + Math.min(i, 12 - i, 2) * 20}" rx="3" class="glass"/>`)}
  <circle r="34" class="wash"/><circle r="27" class="etched"/><use href="#knurl" id="tuning"/>
  <path class="fine" d="M-86 77H-38M38 77H86"/><text class="micro" y="81">RPC</text>
</g>`;

function ticket(x: number, id: string, method: string) {
  return `<g transform="translate(${x} 366)">
    <rect x="-143" y="-44" width="286" height="96" rx="8" class="glass"/>
    <rect x="-129" y="-39" width="258" height="86" class="etched"/>
    <rect x="-85" y="-13" width="170" height="33" rx="4" class="wash"/><text class="label muted" y="8">EMPTY</text>
    <g id="paper${id}">
      <path d="M-118 -38H118V43H-118Z"/>
      ${repeat(6, (i) => `<circle cx="-110" cy="${-30 + i * 13}" r="2.5" class="steel"/><circle cx="110" cy="${-30 + i * 13}" r="2.5" class="steel"/>`)}
      <text class="num" y="-10">0${id} · ${method}</text>
      <rect id="plate${id}" x="-99" y="-1" width="198" height="35" rx="2"/>
      <text id="result${id}" y="22" class="cap"></text>
    </g>
    ${screw(-135, -29)}${screw(135, -29)}${screw(-135, 36)}${screw(135, 36)}
    <rect x="-133" y="-52" width="266" height="12" class="etched"/>
    ${[-122, 122].map((offset) => `<g transform="translate(${offset} -45)"><use href="#stud" id="wheel${id}${offset < 0 ? 'L' : 'R'}"/></g>`).join('')}
  </g>`;
}

const rail = `<rect x="490" y="248" width="683" height="44" rx="12" class="etched"/>
  <rect x="484" y="253" width="683" height="34" rx="9"/>
  <g id="flow">${repeat(28, (i) => `<path class="fine" d="M${501 + i * 24} 264l-6 6 6 6"/>`)}</g>
  ${[680, 1018].map((x) => `<g transform="translate(${x} 270)"><rect x="-10" y="17" width="20" height="28" class="steel"/><use href="#stud" y="22"/></g>`).join('')}
  <g transform="translate(558 270)">
    <rect x="-16" y="-35" width="32" height="13" class="glass"/>
    <rect x="-16" y="22" width="32" height="13" class="glass"/>
    <clipPath id="gateOpening"><rect x="-14" y="-22" width="28" height="44"/></clipPath>
    <g clip-path="url(#gateOpening)">
    <path class="hot" id="upper" d="M-12 -22H12V-9L5 0H-5L-12 -9Z"/>
    <path class="hot" id="lower" d="M-12 22H12V9L5 0H-5L-12 9Z"/>
    </g>${screw(0, -29)}${screw(0, 29)}
  </g>`;

export const receiver =
  station +
  casework +
  meter +
  clock +
  grille +
  rail +
  ticket(680, '1', 'save()') +
  ticket(1018, '2', 'list()') +
  `
  <g id="waves">${repeat(7, () => `<path class="line"/>`)}</g>
  <g id="frame">
    <path id="border" d="M-42 -16H35L47 0L35 16H-42Z"/>
    <text class="badge" y="5" id="message"></text>
  </g>
  <g id="lost" transform="translate(385 270)"><circle r="20" class="hot"/><path class="outline" stroke="var(--warn)" stroke-width="4" d="M-7 -7L7 7M7 -7L-7 7"/></g>`;
