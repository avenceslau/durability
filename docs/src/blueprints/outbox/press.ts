import { bed, repeat, screw } from '../instruments/parts';
import { plaque, magazine, envelope, seal, stampDefinitions } from './stamps';
import { supply, frameCasting, ram, toggle, lock } from './linkage';

const pinchRadius = 26;
const wheelRadius = 65;
const shaftX = 730;
const shaftY = 187;
const rollY = 268 - pinchRadius;
const separation = 137;

const pitchAngle =
  Math.atan2(rollY - shaftY, separation) +
  Math.asin(
    (wheelRadius - pinchRadius) / Math.hypot(separation, rollY - shaftY)
  );

const sideX = Math.sin(pitchAngle) * wheelRadius;
const sideY = Math.cos(pitchAngle) * wheelRadius;
const rollX = separation + Math.sin(pitchAngle) * pinchRadius;
const rollTop = rollY - Math.cos(pitchAngle) * pinchRadius;
const beltProfile = `M${shaftX - rollX} ${rollTop}L${shaftX - sideX} ${shaftY - sideY}A65 65 0 0 1 ${shaftX + sideX} ${shaftY - sideY}L${shaftX + rollX} ${rollTop}A26 26 0 0 1 867 268H593A26 26 0 0 1 ${shaftX - rollX} ${rollTop}Z`;

function pinch(x: number) {
  return `<g transform="translate(${x} ${rollY})">
    <path d="M-24 0V-97Q-24 -116 0 -116Q24 -116 24 -97V0Z" class="etched"/>
    <rect x="-18" y="-105" width="36" height="104" rx="8" class="glass"/>
    <path class="joint" d="M-28 -96H28V-84H-28Z"/>
    <path class="line" d="M0 -84${repeat(15, (i) => `L${i % 2 ? 12 : -12} ${-82 + i * 3.5}`)}L0 -29"/>
    ${screw(-20, -90)}${screw(20, -90)}
    <rect x="-20" y="-32" width="40" height="35" rx="3" class="steel"/>
    <g class="pinch" data-radius="${pinchRadius}">
      <circle r="26" class="etched"/><circle r="21" class="glass"/>
      ${repeat(6, (i) => `<circle transform="rotate(${60 * i})" cy="-15" r="3" class="steel"/>`)}
      <use href="#stud"/>
    </g>
  </g>`;
}

const drive = `<g>
  <path class="etched" d="M557 116H903V145H557Z"/>
  <rect x="550" y="110" width="360" height="13" class="glass"/>
  <path class="wash" d="M579 127H882V137H579Z"/>
  <path d="M591 155L730 187L866 155" class="drive-belt"/>
  <path d="M591 155L730 187L866 155" class="glassLine"/>
  ${[593, 867].map(pinch).join('')}
  <g transform="translate(730 187)">
    <g id="flywheel" data-radius="${wheelRadius}">
      <circle r="65" class="etched"/><circle r="60" class="glass"/>
      <circle r="54" class="wash"/>
      ${repeat(8, (i) => `<g transform="rotate(${i * 45})"><path d="M-7 -26L-14 -46Q0 -53 14 -46L7 -26Z" class="engraving"/>${screw(0, -56)}</g>`)}
      <circle r="27" class="etched"/><use href="#knurl"/>
    </g>
  </g>
  ${[-1, 1]
    .map(
      (side) => `<g transform="translate(730 187) scale(${side} 1)">
    <path d="M54 -79L13 -12L-7 -19L33 -79Z" class="glass"/>
    <path d="M43 -74L11 -25" class="fine"/>
  </g>`
    )
    .join('')}
  <circle cx="730" cy="187" r="28" class="glass"/>
  <circle cx="730" cy="187" r="23"/>
  <text class="tiny" x="730" y="182">TRY</text>
  <text id="attemptNumber" class="num" x="730" y="203"></text>
  <path d="${beltProfile}" class="outline" stroke-width="3.5"/>
  <path d="${beltProfile}" class="belt-marks" id="transmission" style="stroke-width:1.5"/>
  ${plaque(730, 111, 250, 'pending')}
</g>`;

const track = `<rect x="18" y="374" width="1193" height="47" rx="7" class="etched"/>
  <rect x="25" y="378" width="1179" height="38" rx="8"/>
  ${repeat(29, (i) => `<g transform="translate(${42 + 41 * i} 395)"><use class="roll" href="#roller"/></g>`)}
  <path d="M42 376H1190a19 19 0 0 1 0 38H42a19 19 0 0 1 0 -38Z" class="outline" stroke-width="4"/>
  <path d="M42 376H1190a19 19 0 0 1 0 38H42a19 19 0 0 1 0 -38Z" id="tread" class="belt-marks"/>
  ${[64, 370, 846, 1155].map((x) => `<rect x="${x - 24}" y="421" width="48" height="16" class="glass"/>`).join('')}
  ${bed(22, 436, 1190)}
  ${plaque(716, 449, 351, 'state')}
  <text class="caption" x="127" y="505">LETTER FEED</text>
  <text class="caption" x="370" y="505">OUTBOX · ONE DIE</text>
  <text class="caption" x="716" y="505">DELIVERY →</text>
  <text class="caption" x="1067" y="505">SINK · KEY B</text>`;

function counter(x: number, id: string, caption: string) {
  return `<g transform="translate(${x} 208)">
    <rect x="-57" y="-39" width="114" height="80" rx="6" class="glass"/>
    <text class="small" y="-19">${caption}</text>
    <rect x="-45" y="-10" width="90" height="43" class="etched" rx="4"/>
    <clipPath id="${id}Clip"><rect x="-36" y="-6" width="72" height="35" rx="3"/></clipPath>
    <g clip-path="url(#${id}Clip)">
      <rect x="-36" y="-6" width="72" height="35" id="${id}Face"/>
      <g id="${id}Roll">
        <text class="count" y="20" id="${id}Old"></text>
        <text class="count" y="56" id="${id}Value"></text>
      </g>
      <path d="M-36 11H36" class="fine"/>
    </g>
    ${screw(-49, -32)}${screw(49, -32)}
  </g>`;
}

const register = `<path d="M920 374V155L957 109H1175L1212 155V374Z" class="etched"/>
  <path class="wash" d="M928 374V159L960 118H1170L1204 159V374Z"/>
  <path class="stock" d="M934 259H1197V374H934Z"/>
  <rect x="946" y="265" width="239" height="106" class="engraving"/>
  <rect x="958" y="267" width="215" height="107" rx="8"/>
  <g transform="translate(1065 321)">${seal('kept')}</g>
  ${plaque(1065, 144, 234, 'receipt')}
  ${counter(1003, 'received', 'RECEIVED')}${counter(1127, 'applied', 'APPLIED')}
  ${[935, 1195].map((x) => screw(x, 175) + screw(x, 241)).join('')}

  <g id="accepted" transform="translate(1065 321)">${repeat(12, (i) => `<path class="focus" transform="rotate(${30 * i})" d="M0 -42v-9"/>`)}</g>`;

const returnPath = 'M1065 111Q1065 73 1027 73H618';

const returns = `<path d="M1065 111Q1065 73 1027 73H562" class="outline" stroke-width="31"/>
  <path d="M1065 111Q1065 73 1027 73H562" class="outline" stroke-width="27" stroke="var(--wash)"/>
  <path d="${returnPath}" id="route" stroke="none" fill="none"/>
  <path d="M1056 111Q1056 82 1027 82H562M1074 111Q1074 64 1027 64H562" class="fine"/>
  ${repeat(9, (i) => `<path d="M${598 + i * 51} 68l-6 5 6 5" class="line"/>`)}
  ${[586, 781, 981].map((x) => `<rect x="${x - 7}" y="52" width="14" height="42" rx="3" class="etched"/>${screw(x, 58)}${screw(x, 88)}`).join('')}
  <rect x="1042" y="102" width="46" height="15" class="etched"/>
  <text x="785" y="34" class="caption">← RETURN ACKNOWLEDGEMENT</text>
  <g transform="translate(1065 111)" id="ack"><path id="capsule" class="green" d="M-34 -15H34A15 15 0 0 1 34 15H-34A15 15 0 0 1 -34 -15Z"/><path class="focus" d="M-36 -12V12M36 -12V12"/>
    <text id="ackVersion" y="5" class="label okText"></text></g>
  <g id="failure"><circle r="21" class="hot"/><path class="outline" stroke="var(--warn)" stroke-width="4" d="M-8 -8L8 8M8 -8L-8 8"/></g>`;

export const press =
  stampDefinitions +
  returns +
  frameCasting +
  supply +
  magazine +
  register +
  track +
  drive +
  `
  <g id="letter">${envelope()}${seal('impression')}
    <text class="print" x="55" y="40" id="attempt"></text>
  </g>
  <path id="coilLeft" class="heavy"/><path id="coilRight" class="heavy"/>
  <g id="contact" transform="translate(370 321)">${repeat(12, (i) => `<path class="heavy" transform="rotate(${i * 30})" d="M0 -44V-50"/>`)}</g>` +
  ram +
  toggle +
  lock;
