import { bed, repeat, screw } from '../instruments/parts';
import { gradients, marble, escapeWheel, steamDrive } from './escapement';
import { truss, raceways } from './track';

const leverX = 940;
const leverLength = 46;
const contactRadius = 8;
const feedPin = 20;
const ticketCenter = 1046;
const deliveryHeight = -24;
const finishHeights = [385, 195];

function platen(index: number) {
  return `<g transform="translate(${leverX} ${-leverLength})">
    <path d="M-11 -7L43 -47H64V-22L8 10H-10Z" class="etched"/>
    <path d="M-7 -4L45 -39H54V-28L5 5Z" class="glass"/>
    <path d="M-23 0A23 23 0 0 1 7 -22" class="fine"/>
    <path d="M-29 1A29 29 0 0 1 6 -29" class="fine"/>
    <g id="catch${index}" data-length="${leverLength}" data-radius="${contactRadius}">
      <path d="M-8 0L-6 44H6L8 0Z" class="joint"/>
      <path class="line" d="M0 10V40"/>
      <circle r="${contactRadius}" cy="${leverLength}" class="steel"/>${screw(0, leverLength)}
    </g>
    <use href="#stud"/>
    <g id="push${index}">
      <rect x="0" y="17" width="64" height="10" class="glass"/>
      <rect x="-7" y="7" width="14" height="20" rx="6" class="etched"/>
      <rect x="-4" y="10" width="8" height="14" rx="4"/>
      <rect x="60" y="9" width="6" height="26" rx="2" class="steel"/>
    </g>
    <g id="pin${index}" data-offset="${feedPin}">${screw(0, feedPin)}</g>
  </g>`;
}

function chute(index: number) {
  return `<path d="M935 19V54Q935 61 944 61H976Q983 61 983 54V19Z" class="wash"/>
    <path class="fine" d="M940 25V55H978V25"/>
    <path class="faint" d="M948 34l11 9 10 -9"/>
    <clipPath id="drain${index}"><rect x="0" y="-500" width="1000" height="534"/></clipPath>
    <path d="M913 19H933L935 26V43H928V29H913Z" class="glass"/>
    <path class="glass" d="M979 13H987V50H979Z"/>`;
}

function outcome(index: number) {
  return `<g transform="translate(0 ${finishHeights[index]})">
    <path d="M983 25V-98L1004 -119H1190L1213 -96V26Z" class="etched"/>
    <path d="M990 18V-93L1010 -112H1184L1206 -92V19Z" class="wash"/>
    <rect x="1004" y="-104" width="188" height="53" rx="4" id="case${index}"/>
    <text class="cap" x="1098" y="-82" id="report${index}"></text>
    <text class="small" x="1098" y="-62" id="attempt${index}"></text>
    <path d="M987 -44H1207V14H987Z" class="engraving"/>
    <rect x="987" y="-42" width="214" height="36" class="glass"/>
    <path d="M1003 -37H1188M1003 -11H1188" class="fine"/>
    ${[0, 1, 2].map((n) => `<path class="fine" d="M${1085 + 16 * n} -29l5 5 -5 5"/>`).join('')}
    ${repeat(
      7,
      (i) => `<g transform="translate(${1018 + i * 26} 2)">
      <circle r="10" class="glass"/><g class="roller${index}">
      ${repeat(3, (j) => `<path class="fine" transform="rotate(${j * 60})" d="M0 -9V9"/>`)}${screw(0, 0)}</g>
    </g>`
    )}
    <rect x="981" y="-40" width="17" height="32" rx="3" class="etched"/>
    ${platen(index)}
    ${chute(index)}
    <g id="stock${index}" data-x="${ticketCenter}" data-y="${deliveryHeight}" transform="translate(${ticketCenter} ${deliveryHeight})">
      <path d="M-40 -16H40V-5Q32 0 40 5V16H-40V5Q-32 0 -40 -5Z"/>
      <path class="faint" d="M-29 -14V14M29 -14V14"/>
      <path class="fine" d="M-18 -4H18M-18 3H8"/>
    </g>
    <g id="ticket${index}">
      <path id="stub${index}" d="M-40 -16H40V-5Q32 0 40 5V16H-40V5Q-32 0 -40 -5Z" class="green"/>
      <path d="M-29 -14V14M29 -14V14" class="fine" stroke-dasharray="2 3"/>
      <text class="ticket-time" id="ticketTime${index}" y="5"></text>
    </g>
    <rect x="1192" y="-46" width="13" height="60" class="etched"/>
    <g transform="translate(1200 -24)">
      <circle r="15" class="glass"/><circle r="11" id="light${index}"/>
      <path d="M-5 0L-1 5L6 -4" class="hollow" id="check${index}"/>
      <path d="M-5 -5L5 5M-5 5L5 -5" class="hollow" id="cross${index}"/>
    </g>
    ${screw(997, -80)}${screw(1199, -80)}${screw(997, 2)}
    <path d="M985 18H1215V29H985Z" class="glass"/>
    ${screw(1000, 23)}${screw(1198, 23)}
  </g>`;
}

function cup(index: number) {
  return `<g transform="translate(957 ${finishHeights[index]})">
    <path d="M-26 37H28L20 60H-18Z" class="etched"/>
    <path d="M-29 33H31V43H-29Z" class="steel"/>
    ${screw(-20, 38)}${screw(22, 38)}
  </g>`;
}

export const schedule = `${gradients}
  <path d="M1040 97V445M1151 97V445" stroke-width="12" class="outline"/>
  <path d="M1040 97V445M1151 97V445" stroke-width="9" class="steelLine"/>
  ${bed(22, 440, 1190)}${truss}${escapeWheel}${steamDrive}${raceways}
  <text x="1096" y="40" class="title">onOutcome()</text>
  <path class="fine" d="M996 51H1196"/>
  ${outcome(1)}${outcome(0)}
  <text class="caption" x="173" y="508">TICK CURSOR</text>
  <text class="caption" x="646" y="508">GRAVITY RACEWAYS</text>
  <text class="caption" x="1088" y="508">OUTCOME DELIVERY</text>
  ${finishHeights.map((y, index) => `<g transform="translate(0 ${y})" clip-path="url(#drain${index})"><g transform="translate(0 ${-y})">${marble('run' + index)}</g></g>${cup(index)}`).join('')}`;
