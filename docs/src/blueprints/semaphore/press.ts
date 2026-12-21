import { repeat, screw } from '../instruments/parts';

export const dimensions = {
  crankX: -12,
  driveX: 108,
  axis: 62,
  crankPitch: 34,
  drivePitch: 17,
  toolRod: 61,
  steamRod: 99,
  pinionRadius: 14,
};

const {
  crankX,
  driveX,
  axis,
  crankPitch,
  drivePitch,
  toolRod,
  steamRod,
  pinionRadius,
} = dimensions;

const rackPitch = (2 * Math.PI * pinionRadius) / 14;
const angle = Math.asin((crankPitch - drivePitch) / (driveX - crankX));
const upperX = crankX + Math.sin(angle) * crankPitch;
const endX = driveX + Math.sin(angle) * drivePitch;
const upperY = Math.cos(angle) * crankPitch;
const endY = Math.cos(angle) * drivePitch;
const driveBelt = `M${upperX} ${-upperY}L${endX} ${-endY}A${drivePitch} ${drivePitch} 0 0 1 ${endX} ${endY}L${upperX} ${upperY}A${crankPitch} ${crankPitch} 0 1 1 ${upperX} ${-upperY}Z`;

function flywheel(id: string, x: number, r: number) {
  return `<g transform="translate(${x} ${axis})">
    <g id="${id}">
      <circle r="${r}" class="casing"/><circle r="${r - 4}" class="etched"/><circle r="${r - 10}" class="wash"/>
      ${repeat(48, (i) => `<path class="etch" d="M0 -${r - 1}v${i % 6 ? 2 : 4}" transform="rotate(${i * 7.5})"/>`)}
      ${repeat(
        8,
        (i) => `<g transform="rotate(${45 * i})">
        <path class="inlay" d="M-5 -16L${-(r - 15) * 0.29} ${15 - r}Q0 ${9 - r} ${(r - 15) * 0.29} ${15 - r}L5 -16Z"/>
        <circle cy="${6 - r}" r="2.3" class="steel"/>
      </g>`
      )}
      <circle r="15" class="glass"/><circle r="11" class="etched"/>
      ${screw(0, 0)}
    </g>
  </g>`;
}

function rod(id: string, length: number) {
  return `<g id="${id}">
    <path d="M-7 0H7L5 12V${length - 12}L7 ${length}H-7L-5 ${length - 12}V12Z" class="joint"/>
    <path d="M0 10V${length - 10}" class="fine"/>
    ${[0, length].map((y) => `<circle cy="${y}" r="9" class="glass"/>${screw(0, y)}`).join('')}
  </g>`;
}

function casting() {
  return `<path d="M-70 201V49Q-70 1 -12 1Q42 1 42 49V194H72V212H-85V201Z" class="etched"/>
    <path d="M-62 201V48Q-62 9 -12 9Q34 9 34 48V201Z" class="glass"/>
    <path d="M-47 194V52Q-47 30 -12 30Q15 30 15 52V194Z"/>
    <path class="etched" d="M47 196L88 56H123L160 196Z"/>
    <path class="wash" d="M60 196L92 66H118L149 196Z"/>
    <path d="M29 65L86 35M32 79L90 49" class="heavy"/>
    <path d="M-62 124H37V141H-62Z" class="steel"/>
    <rect x="-52" y="122" width="79" height="79" rx="8" class="wash"/>
    <path d="M-50 150H24V196H-50Z" class="etched"/>
    <path d="M-44 157H20V192H-44Z" class="glass"/>
    ${[-52, 28].map((x) => `<rect class="etched" x="${x - 4}" y="106" width="8" height="48" rx="2"/>`).join('')}
    <path d="M-56 196H31V211H-56Z" class="etched"/>
    <path d="M-58 155V195M34 155V195" class="heavy"/>
    ${[-58, 30].map((x) => `<path class="fine" d="M${x} 83V113"/>${screw(x, 110)}`).join('')}`;
}

function hopper(id: string) {
  return `<path class="etched" d="M-184 195V65H-84V195Z"/>
    <path d="M-175 80H-97V194H-175Z"/>
    <path class="glass" d="M-182 80H-174V196H-182ZM-99 80H-91V196H-99Z"/>
    <path class="wash" d="M-189 62H-82V78H-189Z"/>
    ${screw(-180, 70)}${screw(-91, 70)}
    <text class="tiny" x="-135" y="74">QUEUE</text>
    <path class="line" d="M-136 86V110l-6 -6m6 6 6 -6"/>
    <clipPath id="${id}ShelfSlot"><rect x="-177" y="146" width="79" height="8"/></clipPath>
    <g clip-path="url(#${id}ShelfSlot)">
      ${[-1, 1]
        .map(
          (side) => `<g id="${id}Shelf${side}">
        <rect x="${side === 1 ? -137 : -177}" y="147" width="40" height="6" class="joint"/>
        <path class="fine" d="M${side === 1 ? -133 : -173} 150h32"/>
      </g>`
        )
        .join('')}
    </g>
    <path d="M-181 155H-169V194H-181Z" class="etched"/>
    <path class="wash" d="M-186 193H-55V207H-186Z"/>
    <g id="${id}Feed">
      <rect id="${id}PushRod" x="-185" y="171" width="15" height="8" class="glass"/><rect id="${id}Pusher" x="-176" y="159" width="7" height="32" class="joint"/>
    </g>
    <clipPath id="${id}GateSlot"><rect x="-99" y="84" width="23" height="114"/></clipPath>
    <g clip-path="url(#${id}GateSlot)"><g id="${id}Gate">
      <path d="M-95 137H-83V194L-89 198L-95 194Z" class="steel"/>
      <path d="M-89 149V191" class="line"/>
      <path class="joint" d="M-87 92H-83V191H-87Z"/>
      ${repeat(15, (i) => `<path class="steel" transform="translate(-84 ${112 + (i - 2.5) * rackPitch})" d="M0 -2L4 -1V1L0 2Z"/>`)}
    </g></g>
    <rect x="-102" y="81" width="18" height="65" rx="3" class="etched"/>
    <rect x="-99" y="85" width="12" height="55" class="glass"/>
    <path id="${id}Spring" class="line"/>
    <rect id="${id}Pin" x="-99" y="134" width="17" height="8" class="joint"/>
    <g transform="translate(-68 112)">
      <g id="${id}Pinion">
        ${repeat(14, (i) => `<path class="joint" d="M-12 -2L-16 -1V1L-12 2Z" transform="rotate(${(i * 360) / 14})"/>`)}
        <circle r="12" class="glass"/>
        ${repeat(5, (i) => `<circle cy="-8" r="2.3" class="steel" transform="rotate(${72 * i})"/>`)}
        ${screw(0, 0)}
      </g>
    </g>`;
}

function billet(id: string, job: string) {
  return `<g id="${id}${job}">
    <path d="M-33 -15L-27 -21H27L33 -15V15L27 21H-27L-33 15Z" class="joint"/>
    <rect x="-28" y="-16" width="56" height="32" rx="5" id="${id}${job}Face"/>
    <path class="fine" d="M-21 -10V10M21 -10V10"/>
    <text y="6" class="jobId" id="${id}${job}Text">${job}</text>
    <g id="${id}${job}Punch">${[-22, 22].map((x) => `<circle cx="${x}" r="4.3" class="active"/><circle cx="${x}" r="2.1" class="white"/>`).join('')}</g>
  </g>`;
}

function cylinder(id: string) {
  return `<path d="M180 31V181H142" class="outline" stroke-width="13"/>
    <path d="M180 31V181H142" class="outline" stroke="var(--paper)" stroke-width="10"/>
    <path id="${id}Supply" d="M180 31V181H142" class="wire" pathLength="1"/>
    <path d="M180 140H142" class="outline" stroke-width="12"/>
    <path d="M180 140H142" class="outline" stroke="var(--paper)" stroke-width="9"/>
    <path id="${id}Inlet" d="M180 140H142" class="wire"/>
    <path id="${id}Steam" d="M180 31V181H142" class="glint" stroke-dasharray="5 8"/>
    <rect x="170" y="25" width="20" height="10" rx="2" class="etched"/>
    <rect x="64" y="125" width="88" height="72" class="etched"/>
    <rect x="76" y="128" width="64" height="65" class="glass"/>
    <rect x="77" y="133" id="${id}Upper" width="62" height="0" class="fluid"/>
    <rect x="77" y="144" width="62" height="44" id="${id}Pressure" stroke="none" fill="var(--ok)" opacity=".24"/>
    <path d="M59 123H157V133H59ZM59 189H157V199H59Z" class="glass"/>
    ${[68, 148].map((x) => screw(x, 128) + screw(x, 194)).join('')}
    <g id="${id}Piston"><rect x="76" y="-6" width="64" height="12" class="joint"/><path class="fine" d="M78 0H138"/></g>
    <g transform="translate(180 114)"><circle r="15" class="etched"/><circle r="11"/>
      <g id="${id}Valve"><path d="M-11 -3H11V3H-11Z" class="solid"/>${screw(0, 0)}</g>
    </g>`;
}

export function machine(id: string, client: string) {
  return `<g>
    ${casting()}${hopper(id)}${cylinder(id)}
    ${flywheel(id + 'Wheel', driveX, 55)}${flywheel(id + 'Crank', crankX, 41)}
    <g transform="translate(0 ${axis})">
      <path class="belt" d="${driveBelt}"/>
      <path id="${id}Belt" class="seam" d="${driveBelt}"/>
    </g>
    <g id="${id}Tool">
      <rect x="-31" y="-17" width="38" height="21" class="glass" rx="2"/>
      <path d="M-39 -14H15V1H-39Z" class="glass"/>
      ${repeat(8, (i) => `<path class="line" d="M${-35 + i * 6} -12v10"/>`)}
      <rect x="-42" y="1" width="60" height="6" class="joint"/>
      <path d="M-34 2V6M8 2V6" class="fine"/>
    </g>
    ${rod(id + 'Conrod', steamRod)}${rod(id + 'Link', toolRod)}
    <g transform="translate(${driveX} ${axis})">
      <circle r="14" class="etched"/>
      <circle r="9" id="${id}Hub"/>
      ${screw(0, 0)}
    </g>
    <g transform="translate(-91 42)">
      <path class="glass" d="M-68 -7H27L40 6H-68Z"/>
      <g id="${id}Jaw"><path class="joint" d="M-50 -14H-18V-8H-10V8H-18V14H-50Z"/>
        <path d="M-42 -12V12M-36 -12V12M-30 -12V12" class="line"/></g>
      <path class="steel" d="M-1 -14H16V14H-1V9H-10V-9H-1Z"/>
      <circle r="6" cx="7" id="${id}Lamp"/>
      <path d="M-4 14V43H4V14Z" class="glass"/>
    </g>
    <path d="M-75 50A7 7 0 0 1 -61 50V112A7 7 0 0 1 -75 112Z" class="outline" stroke-width="2.75"/>
    <path id="${id}GateBelt" d="M-75 50A7 7 0 0 1 -61 50V112A7 7 0 0 1 -75 112Z" class="dash"/>
    <g transform="translate(-68 50)"><g id="${id}Gear"><circle r="7" class="wash"/>${screw(0, 0)}</g></g>
    <clipPath id="${id}Bay"><rect x="-177" y="84" width="203" height="112"/></clipPath>
    <g clip-path="url(#${id}Bay)">${billet(id, client + '1')}${client === 'B' ? billet(id, 'B2') : ''}</g>
    <rect x="-188" y="196" width="371" height="13" rx="3" class="glass"/>
    <rect x="-181" y="208" width="358" height="8" class="etched"/>
    <rect x="-46" y="196" width="68" height="12" class="engraving"/>
    ${[-1, 1].map((side) => `<rect x="${side === 1 ? -12 : -46}" id="${id}Door${side}" y="196" width="34" height="12" class="glass"/>`).join('')}
    ${[-173, -109, -58, 34, 98, 165].map((x) => screw(x, 202)).join('')}
    <g transform="translate(-12 152)" id="${id}Impact"><path class="pulse" d="M-39 4L-48 1M-36 0L-44 -9M39 4L48 1M36 0L44 -9"/></g>
  </g>`;
}
