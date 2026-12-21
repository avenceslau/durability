import { bed, dialTicks, repeat, screw } from '../instruments/parts';
import { coil, transmitter } from './transmitter';

function recordingDrum() {
  return `<g transform="translate(501 254)">
    <path class="etched" d="M-84 174L-40 28H40L84 174Z"/>
    <circle r="166" class="wash"/><circle r="161" class="etched"/><circle r="153"/>
    <g id="rotor">
      ${dialTicks(151, 144, 6)}
      ${repeat(
        8,
        (index) => `<g transform="rotate(${index * 45})">
        <path id="sector${index}" d="M78 -31L127 -51.5A137 137 0 0 1 127 51.5L78 31A84 84 0 0 0 78 -31Z"/>
        <path class="fine" d="M85 -26L125 -38M85 26L125 38"/>
        <g transform="translate(110 0)">
          <circle r="25" class="fine"/>
          <g id="type${index}"><text class="number" id="record${index}" y="6"></text></g>
        </g>
        <path class="wash" d="M77 -37L134 -57L135 -55L78 -35Z"/>
      </g>`
      )}
      <circle r="81" class="glass"/><circle r="75" class="wash"/>
      ${repeat(8, (i) => `<g transform="rotate(${22.5 + i * 45})"><path d="M-9 -33L-17 -56Q0 -67 17 -56L9 -33Q0 -38 -9 -33Z" class="etched"/>${screw(0, -71)}</g>`)}
      <circle r="29" class="etched"/><circle r="23" class="steel"/><use href="#knurl"/>
    </g>
    ${repeat(8, (i) => `<g transform="rotate(${22.5 + 45 * i})">${screw(0, -157)}</g>`)}
  </g>
  <path class="leader" d="M407 48H595"/><text x="501" y="38" class="title">RECORDING DRUM</text>
  <text x="501" y="69" id="window" class="cap"></text>
  <path class="wash" d="M295 278V128H308V278ZM690 143H719V428H690Z"/>
  <path class="etched" d="M296 135H306V226H296Z"/>
  <path class="etched" d="M693 154H699V428H693ZM710 154H716V428H710Z"/>
  <path class="glass" d="M681 403H728V428H681Z"/>
  ${screw(691, 416)}${screw(718, 416)}
  <g transform="translate(501 254)">
    ${['pickup', 'eraser']
      .map(
        (name, i) => `<g transform="scale(${i ? -1 : 1} 1)">
      <rect x="177" y="-23" width="45" height="46" class="etched" rx="5"/>
      <rect x="171" y="-14" width="56" height="28" rx="2" class="glass"/>
      <g id="${name}">
        <path d="M137 0L160 -10H206V10H160Z" class="steel"/>
        <path d="M137 0L157 -9V9Z" id="${name}Point"/>
        ${repeat(4, (n) => `<path d="M${165 + n * 4} -8v16" class="thin"/>`)}
      </g>
      <rect x="185" y="-15" width="38" height="30" class="glass" rx="2"/>
      <path class="etched" d="M185 -12H189V12H185ZM220 -12H223V12H220Z"/>
      <use href="#stud" x="204"/>
    </g>`
      )
      .join('')}
  </g>
  <rect x="661" y="289" width="88" height="28" rx="4" id="headplate"/>
  <text x="705" y="308" class="label" id="action"></text>
  <rect x="271" y="88" width="76" height="47" rx="5" id="trimPanel"/>
  <text x="309" y="105" class="micro" id="trimLabel">ERASE</text>
  <text x="309" y="126" class="num" id="trimmed"></text>`;
}

function receiver(id: string, y: number) {
  return `<g transform="translate(0 ${y})">
    <g transform="translate(963 0)">
      <path d="M0 -4H24V4H0Z" class="etched"/>
      <g id="antenna${id}">
        <rect x="-3" y="-46" width="6" height="45" class="glass"/>
        <path class="heavy" d="M0 -46V-69"/><circle cy="-69" r="4" class="steel"/>
        ${repeat(3, (n) => `<rect x="-7" y="${-15 - n * 6}" width="14" height="4" rx="2" class="glass"/>`)}
      </g>
      <use href="#stud"/>
    </g>
    <path d="M985 78V-41Q985 -80 1024 -80H1166Q1205 -80 1205 -41V78Z" class="etched"/>
    <path d="M992 72V-41Q992 -73 1024 -73H1166Q1198 -73 1198 -41V72Z" class="wash"/>
    <rect x="1001" y="-63" width="188" height="127" rx="20"/>
    <path id="dial${id}" class="dial-face" d="M1014 -9A53 53 0 0 1 1120 -9Z"/>
    <g transform="translate(1067 -9)">
      ${dialTicks(48, 31, 5, 186, -90)}
      <path d="M-34 -3A34 34 0 0 1 34 -3" class="fine"/>
      <path d="M-33 -5A33 33 0 0 1 -21 -26" class="outline" stroke="var(--warn)" stroke-width="2.5"/>
      <path d="M21 -26A33 33 0 0 1 33 -5" class="outline" stroke="var(--ok)" stroke-width="2.5"/>
      <path id="needle${id}" d="M-2 0L0 -39L2 0Z" class="solid"/>
      ${screw(0, 0)}
    </g>
    <rect x="1129" y="-53" width="47" height="107" rx="20" class="engraving"/>
    <g id="grille${id}">${repeat(5, (i) => `<rect x="${1134 + i * 8}" y="${-32 - Math.min(i, 4 - i) * 6}" width="5" height="${66 + Math.min(i, 4 - i) * 12}" rx="2.5" class="glass"/>`)}</g>
    <g transform="translate(1030 31)"><use href="#knurl" id="knob${id}"/><path class="line" d="M-21 -10A23 23 0 0 1 21 -10"/></g>
    <rect x="1052" y="8" width="71" height="45" rx="4" class="etched"/>
    <rect x="1056" y="12" width="63" height="37" rx="2" id="display${id}"/>
    <text class="count" id="seen${id}" x="1088" y="39"></text>
    <path class="steel" d="M977 75H1213V83H977Z"/>
    <path class="etched" d="M994 83H1029V91H994ZM1161 83H1196V91H1161Z"/>
    ${screw(1000, 64)}${screw(1190, 64)}
    <g transform="translate(1095 -95)">
      <path class="glass" d="M-91 -17H91L105 -3V17H-105V-3Z"/>
      <rect x="-98" y="-11" width="196" height="27" rx="5" id="status${id}"/>
      <circle cx="-86" cy="2" r="7"/><circle cx="-86" cy="2" r="4.2" id="lamp${id}"/>
      <text class="label" x="8" y="7" id="label${id}"></text>
    </g>
  </g>`;
}

function horn(id: string, y: number) {
  const route = `M705 ${y === 142 ? 230 : 319}V${y}H759`;

  return `<path d="${route}" class="outline" stroke-width="8"/>
    <path d="${route}" class="glassLine" style="stroke-width:5.5"/>
    <path d="${route}" id="line${id}" class="feed" pathLength="1"/>
    <g transform="translate(768 ${y})">
      <use href="#stud" x="-63"/>
      ${coil(-38, 0, 20, 12)}
      <path d="M-13 -12Q6 -16 23 -42V42Q6 16 -13 12Z" class="glass"/>
      <path d="M-13 -7Q7 -9 23 -20M-13 7Q7 9 23 20" class="fine"/>
      <ellipse cx="23" rx="6" ry="42" class="etched"/>
      <ellipse id="mouth${id}" cx="23" rx="3" ry="36"/>
      <rect x="-17" y="-15" width="9" height="30" class="steel"/>
      <g id="waves${id}">${repeat(9, (n) => `<path d="M${37 + n * 16} -32q16 32 0 64" class="line"/>`)}</g>
      <g id="frame${id}">
        <path id="tag${id}"/><text class="badge" y="5"></text>
      </g>
    </g>
    ${receiver(id, y)}`;
}

export const radio =
  `<g transform="translate(-22 0)">${transmitter()}</g>` +
  bed(19, 428, 736) +
  recordingDrum() +
  horn('A', 142) +
  horn('B', 382) +
  `
  <text class="title" x="383" y="500">DURABLE OBJECT · RADIO TRANSMITTER</text>
  <text x="1095" y="506" class="title">RECEIVERS</text>`;
