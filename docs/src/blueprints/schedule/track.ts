import { plaque, repeat, screw } from '../instruments/parts';
import { cy, exitX } from './escapement';

const inlet = `M${exitX} ${cy}L361 174.7`;
const longFork = 'Q378 176 389 190L411 217Q421 229 443 230';
const shortFork = 'L378 176L446 181';

const longRace =
  'L795 248H820A29 29 0 0 1 820 306H792L490 322H465A26 26 0 0 0 465 374H490L889 385H914';

const shortRace = 'L890 195H914';
const longPath = inlet + longFork + longRace;
const shortPath = inlet + shortFork + shortRace;

const deckA =
  'M421 250L443 251L795 269H820A8 8 0 0 1 820 285H792L490 301H465A47 47 0 0 0 465 395H490L889 406H926';

const guideA =
  'M495 212L795 227H820A50 50 0 0 1 820 327H792L490 343H465A5 5 0 0 0 465 353H490L889 364H914';

const deckB = 'M446 202L890 216H926';
const guideB = 'M446 160L890 174H914';

function rail(path: string, id: string) {
  return `<path d="${path}" class="outline" stroke-width="8"/>
    <path d="${path}" class="outline" stroke-width="5.4" stroke="var(--steel)"/>
    <path d="${path}" class="outline" transform="translate(0 -1.3)" stroke="var(--paper)" stroke-width="1.7"/>
    <path id="${id}" d="${path}" stroke-width="3" class="outline" pathLength="1"/>`;
}

function brace(x: number, height: number) {
  return `<g transform="translate(${x} 0)">
    <path d="M-10 42V${height}H10V42Z" class="etched"/>
    <path d="M-5 42V${height}H5V42Z" class="glass"/>
    <path d="M-43 440L-9 ${height - 67}H9L43 440Z" class="etched"/>
    <path d="M-30 440L0 ${height - 60}L30 440Z" class="wash"/>
    <path d="M-45 433H45V441H-45Z" class="glass"/>
    ${screw(0, 42)}${screw(0, 153)}${screw(-28, 436)}${screw(28, 436)}
  </g>`;
}

export const truss = `<path d="M376 432V171Q376 42 503 42H790Q905 42 905 171V432" class="outline" stroke-width="20"/>
    <path d="M376 432V171Q376 42 503 42H790Q905 42 905 171V432" class="outline" stroke-width="17" stroke="var(--steel)"/>
    <path d="M376 432V171Q376 42 503 42H790Q905 42 905 171V432" class="fine" stroke-dasharray="2 4"/>
    ${[376, 905]
      .map(
        (x) => `<g transform="translate(${x} 0)">
      <rect x="-16" y="150" width="32" height="13" class="glass"/>
      <path d="M-24 434L-9 357H9L24 434Z" class="etched"/>
      <path d="M-32 422H32V436H-32Z" class="glass"/>
      ${screw(0, 395)}${screw(0, 429)}
    </g>`
      )
      .join('')}
    <path d="M376 265L489 154M806 154L905 265M376 265L489 399M905 265L806 404M489 402L642 146L806 404M489 154L641 415L806 154" class="fine"/>
    ${brace(489, 401)}${brace(806, 405)}
    <path d="M630 58H657V140L643 154L630 140Z" class="glass"/>
    <use href="#stud" x="643" y="132"/>
    ${plaque(644, 41, 252, 'active')}`;

function nameplate(index: number, x: number) {
  return `<g transform="translate(${x} 107)">
    <path d="M-104 -39H104L115 -27V26L104 38H-104L-115 26V-27Z" class="etched"/>
    <rect x="-109" y="-33" width="218" height="66" rx="5" class="glass"/>
    <text class="label" x="10" y="-12">${index ? 'B · SHORT RUN' : 'A · LONG RUN'}</text>
    <circle cx="-83" cy="-16" r="10" class="etched"/><circle cx="-83" cy="-16" r="7" id="lamp${index}"/>
    <rect id="slotPlate${index}" x="-98" y="-5" width="196" height="31" rx="3"/>
    <text id="slot${index}" class="slot" y="16"></text>
  </g>`;
}

function bend(index: number, x: number, y: number, direction: number) {
  return `<g transform="translate(${x} ${y}) scale(${direction} 1)">
    <path class="glass" d="M8 -9L64 -14L72 0L64 14L8 9Z"/>
    ${screw(62, 0)}
    <circle r="12" class="etched"/><circle r="10" class="glass"/>
    <g transform="scale(.55)"><g id="idler${index}">${repeat(6, (i) => `<path class="steel" transform="rotate(${60 * i})" d="M-2 -8L-5 -16Q0 -19 5 -16L2 -8Z"/>`)}</g></g>
    ${screw(0, 0)}
  </g>`;
}

function fasteners() {
  const lines = [
    [448, 890, 202, 216],
    [443, 795, 251, 269],
    [490, 792, 343, 327],
    [490, 889, 395, 406],
  ];

  const mounts: string[] = [];

  for (const [left, right, start, finish] of lines) {
    for (const x of [489, 806]) {
      if (x < left - 2 || x > right + 15) {
        continue;
      }

      const y = start + ((x - left) * (finish - start)) / (right - left);
      mounts.push(
        `<rect x="${x - 12}" y="${y - 4}" width="24" height="14" rx="3" class="glass"/>${screw(x, y + 5)}`
      );
    }
  }

  return mounts.join('');
}

export const raceways = `${nameplate(0, 516)}${nameplate(1, 768)}
  ${bend(0, 820, 277, 1)}${bend(1, 465, 348, -1)}
  <path class="outline" d="M443 230${longRace}M446 181${shortRace}" stroke-width="39" stroke="var(--paper)" stroke-opacity=".74"/>
  <rect x="386" y="88" width="16" height="64" rx="6" class="etched"/>
  <rect x="390" y="93" width="8" height="53" rx="4" class="glass"/>
  <g id="switchRod">
    <path d="M-4 0V85H4V0Z" class="stock"/>
    <path d="M0 10V75" class="fine"/>
    ${screw(0, 0)}
  </g>
  ${rail('M299 191L378 197', 'entry')}
  ${rail(deckB, 'shortRail')}${rail(deckA, 'longRail')}${rail(guideA, 'returnRail')}
  <path d="${guideB}" class="rail"/>
  <path d="${guideB}" transform="translate(0 3)" class="fine"/>
  ${fasteners()}
  <path d="M446 202A68 68 0 0 1 421 250" class="faint"/>
  <g transform="translate(378 197)">
    <g id="fork"><path class="joint" d="M-3 -5H67Q73 -5 73 0Q73 5 67 5H-3Z"/>
      <path class="emboss" d="M12 0H63"/>${screw(63, 0)}${screw(30, 0)}
    </g><use href="#stud"/>
  </g>
  <path id="route0" d="${longPath}" stroke="none" fill="none"/>
  <path id="route1" d="${shortPath}" stroke="none" fill="none"/>
  ${[188, 240, 314, 378]
    .map(
      (y, row) =>
        `<g id="arrows${row}" transform="translate(647 ${y}) scale(${row === 2 ? -1 : 1} 1)">${repeat(3, (i) => `<path class="rail" d="M${-20 + i * 15} -5l6 5 -6 5"/>`)}</g>`
    )
    .join('')}
  <g transform="translate(424 285)"><path d="M0 15L-15 33" class="line"/><circle r="15" class="glass"/><text class="cap" y="5">A</text></g>
  <g transform="translate(866 155)"><path d="M0 12V18" class="line"/><circle r="13" class="glass"/><text class="cap" y="5">B</text></g>`;
