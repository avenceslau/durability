import { memoization } from '../operations/drawings';

function repeat(count: number, draw: (index: number) => string) {
  return Array.from({ length: count }, (_, index) => draw(index)).join('');
}

export function screw(x: number, y: number) {
  return `<use href="#steam-bolt" x="${x}" y="${y}"/>`;
}

export function flange(x: number, y: number, angle = 0) {
  return `<g transform="translate(${x} ${y}) rotate(${angle})"><path class="wash" d="M-14 -7H14V7H-14Z"/><rect class="hatch" x="-16" y="-3" width="32" height="6"/><path class="thin" d="M-11 -7V7M11 -7V7"/></g>`;
}

export function pipe(id: string, d: string) {
  return `<g fill="none"><path d="${d}" stroke-width="18"/><path d="${d}" stroke-width="15" style="stroke:var(--paper)"/><path d="${d}" class="pipeCenter"/><mask id="m-${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="1280" height="648"><path id="${id}-front" d="${d}" stroke="white" stroke-width="13" stroke-linecap="butt" pathLength="100"/></mask><g mask="url(#m-${id})"><path d="${d}" stroke-width="11"/><path d="${d}" class="glint" id="${id}-dash" stroke-dasharray="5 13"/></g></g>`;
}

const defs = `<defs><pattern id="steam-hatch" patternUnits="userSpaceOnUse" width="5" height="5" patternTransform="rotate(45)"><path class="hair" d="M0 0V5"/></pattern><g id="steam-bolt"><circle r="6"/><circle r="4" class="wash"/><path class="line" d="M-2 2L2 -2"/></g><g id="coupler"><circle r="15" class="hatch"/><circle r="11" class="wash"/><circle r="7"/></g></defs>`;

const boiler = `<g id="boiler">
  <path class="leader" d="M187 109H350L431 151H475M809 124H870L928 89H1102"/>
  <text class="cap left" x="187" y="100">ONE PHYSICAL ALARM</text>
  <text class="left readout" x="187" y="139" id="alarmTime">09:00</text>
  <text class="right cap" x="1102" y="80">SHARED PERMITS</text>
  <g transform="translate(1004 121)">${repeat(3, (i) => `<g transform="translate(${i * 40} 0)" id="permit${i}"><circle r="17" class="hatch"/><circle r="13"/><text y="5" class="cap">${i + 1}</text></g>`)}</g>
  <text class="right sub" x="1102" y="165" id="busy"></text>
  <path class="steel" d="M474 96V57H506V96Z"/><rect x="468" y="53" width="44" height="9" class="hatch"/>
  <path d="M473 42V23Q490 4 507 23V42Z" class="wash"/><path d="M469 39H511V46H469ZM484 46H496V53H484Z"/>
  <g id="whistle" class="heavy" style="stroke:var(--ok)"><path d="M463 19Q451 31 463 43M454 12Q437 31 454 50M517 19Q529 31 517 43M526 12Q543 31 526 50"/></g>
  <path d="M592 88V57C592 5 688 5 688 57V88Z" class="hatch"/><path d="M598 88V57C598 13 682 13 682 57V88Z" class="wash"/>
  <rect x="587" y="61" width="106" height="12" rx="3" class="steel"/>${screw(601, 67)}${screw(679, 67)}
  <path d="M769 94L764 46H811L805 94Z" class="wash"/><path class="hatch" d="M759 39H816V48H759ZM764 54H811V61H764Z"/>
  <g id="smoke" class="line">${repeat(3, (i) => `<path d="M${775 + i * 12} 35q6 -6 0 -12t0 -12"/>`)}</g>
  <path class="hatch" d="M469 187H509V224H453V214L469 207ZM773 187H813V207L829 214V224H773Z"/>
  <rect x="418" y="76" width="440" height="133" rx="64" class="hatch"/><rect x="425" y="82" width="426" height="121" rx="58" class="wash"/>
  <rect x="488" y="85" width="290" height="115"/>
  <path class="water" id="water"/>
  <path class="thin" id="level"/>
  ${repeat(16, (i) => `<circle class="bubble" cx="${558 + i * 12}" cy="169" r="${2 + (i % 4)}"/>`)}
  ${repeat(3, (i) => `<rect x="530" y="${157 + i * 13}" width="238" height="8" rx="3" class="wash"/><path d="M543 ${160 + i * 13}H758" class="fine"/>`)}
  ${[553, 727].map((x) => `<rect x="${x - 7}" y="76" width="14" height="133" rx="2" class="wash"/>${repeat(6, (i) => `<circle r="2.6" cx="${x}" cy="${89 + 21 * i}"/>`)}`).join('')}
  <g transform="translate(485 142)"><circle r="64" class="hatch"/><circle r="58" class="wash"/><circle r="48"/>
    ${repeat(12, (i) => `<circle r="2.5" transform="rotate(${i * 30})" cy="-53"/>`)}
    <path d="M-32 19V-6C-32 -47 32 -47 32 -6V19Z" class="hatch"/>
    ${repeat(5, () => '<path class="flame" d="M-6 0Q-10 -9 0 -17Q-1 -22 2 -32C4 -21 13 -7 6 0Z"/>')}
    ${repeat(3, (i) => `<path d="M-25 ${23 + i * 5}H25" class="heavy"/>`)}
  </g>
  <g transform="translate(790 142)"><circle r="54" class="hatch"/><circle r="49" class="wash"/><circle r="45"/>
    ${repeat(31, (i) => `<path class="${i % 5 ? 'hair' : 'line'}" d="M0 -42v${i % 5 ? 5 : 10}" transform="rotate(${i * 8 - 120})"/>`)}
    <text class="sub" y="26">BAR</text><path id="needle" d="M-3 6L0 -35L3 6Z" class="solid"/>${screw(0, 0)}
  </g>
  <rect x="568" y="100" width="144" height="49" rx="4"/><rect x="572" y="104" width="136" height="41" rx="2" class="wash"/>
  <text class="cap" x="640" y="122">SCHEDULER</text><text class="sub" x="640" y="138">STEAM SUPPLY</text>
  <path class="hatch" d="M617 199H663L651 218H629Z"/>
</g>`;

const supply =
  pipe('source', 'M640 211V260') +
  pipe('west', 'M640 260H234Q216 260 216 278') +
  pipe('east', 'M640 260H1046Q1064 260 1064 278') +
  flange(640, 231) +
  flange(384, 260, 90) +
  flange(896, 260, 90);

export const plant = defs + boiler + supply;

export function hydraulicCircuit(name: 'ship' | 'invoice') {
  return memoization
    .replaceAll('id="', `id="${name}-`)
    .replaceAll('href="#', `href="#${name}-`)
    .replaceAll('url(#', `url(#${name}-`);
}
