export const readers = ['Search', 'Analytics'] as const;
const records = ['OPEN', 'ITEM', 'PAID', 'PACK', 'SHIP', 'SCAN'];
const oldest = 40;
const offsets = records.map((_, index) => oldest + index);
const firstFrameX = 306;
const framePitch = 86;

function filmX(offset: number) {
  return firstFrameX + (offset - oldest) * framePitch;
}

function repeat(n: number, draw: (i: number) => string) {
  return Array.from({ length: n }, (_, i) => draw(i)).join('');
}

function use(id: string, x = 0, y = 0) {
  return `<use href="#${id}" x="${x}" y="${y}"/>`;
}

function bolts(...points: number[][]) {
  return points.map(([x, y]) => use('bolt', x, y)).join('');
}

function gear(radius: number, teeth: number, spokes: number) {
  const width = (Math.PI * radius) / teeth;

  return `${repeat(teeth, (i) => `<path class="wash" d="M${-width * 0.7} 1l${width * 0.24} -6h${width * 0.92}l${width * 0.24} 6Z" transform="rotate(${(i * 360) / teeth}) translate(0 ${-radius})"/>`)}
  <circle r="${radius}" class="wash"/><circle r="${radius - 4}" class="hatch"/><circle r="${radius - 9}"/>
  ${repeat(spokes, (i) => `<path class="steel" transform="rotate(${(360 * i) / spokes})" d="M-3 ${9 - radius}H3L5 -7H-5Z"/>`)}${use('hub')}`;
}

const defs = `<defs>
  <pattern id="film-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><path d="M0 0V5" class="fine"/></pattern>
  <pattern id="mesh" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0L6 6M0 6L6 0" class="fine"/></pattern>
  <linearGradient id="rays"><stop stop-color="var(--ok)" stop-opacity=".05"/><stop offset=".8" stop-color="var(--ok)" stop-opacity=".23"/><stop offset="1" stop-color="var(--ok)" stop-opacity=".4"/></linearGradient>
  <g id="bolt"><circle r="6"/><circle r="4" class="wash"/><path class="line" d="M-3 2L3 -2"/></g>
  <g id="hub"><circle r="14" class="hatch"/><circle r="10" class="wash"/>${use('bolt')}</g>
  <g id="roller"><circle r="22" class="wash"/><circle r="19" class="hatch"/><circle r="15"/>${repeat(6, (i) => `<path class="line" d="M0 -15V15" transform="rotate(${i * 30})"/>`)}${use('bolt')}</g>
  <g id="open"><path class="etch" d="M-15 -9H-4L0 -5H15V12H-15ZM-15 -2H15"/></g>
  <g id="item"><path class="etch" d="M-16 -12H-11L-6 6H11L15 -7H-9M-2 -7V5M7 -7V5M-7 0H12"/><circle class="etch" cx="-4" cy="11" r="2"/><circle class="etch" cx="10" cy="11" r="2"/></g>
  <g id="paid"><circle class="etch" r="14"/><circle class="etch" r="11"/><path class="etch" d="M-6 0L-2 5L7 -5" style="stroke-width:2.7"/></g>
  <g id="pack"><path class="etch" d="M-14 -7L0 -14L14 -7V7L0 14L-14 7ZM-14 -7L0 0L14 -7M0 0V14M-7 -10L7 -3V3"/></g>
  <g id="ship"><path class="etch" d="M-17 7V-10H4V7H-17ZM4 -5H11L17 2V7H4M10 -4V2H17"/><circle cx="-10" cy="10" r="3" class="etch"/><circle cx="11" cy="10" r="3" class="etch"/></g>
  <g id="scan"><path class="etch" d="M-14 -4V-12H-6M6 -12H14V-4M14 4V12H6M-6 12H-14V4M-16 0H16M-8 -7V7M-2 -7V7M3 -7V7M8 -7V7"/></g>
</defs>`;

function icon(offset: number, x: number, y: number, scale = 1) {
  return `<g transform="translate(${x} ${y})scale(${scale})">${use(records[offset - oldest].toLowerCase())}</g>`;
}

function slip(offset: number) {
  return `<g class="proof"><path d="M-76 -24H76V24H-76Z" class="spot"/><path class="etched" d="M-26 -21V21" stroke-dasharray="2 4"/>${icon(offset, -51, 0, 1.15)}<text class="type cap" x="22" y="-3">#${offset}</text><text x="22" y="15" class="type">${records[offset - oldest]}</text></g>`;
}

function copies(id: string) {
  return offsets
    .map(
      (offset) => `<g id="${id}-${offset}" display="none">${slip(offset)}</g>`
    )
    .join('');
}

function housing(
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number
) {
  const surround = (inset: number) => {
    const left = x + inset,
      right = x + width - inset,
      top = y + inset,
      bottom = y + height - inset;

    const corner = cut - inset * 0.55;

    return `M${left + corner} ${top}H${right - corner}L${right} ${top + corner}V${bottom - corner}L${right - corner} ${bottom}H${left + corner}L${left} ${bottom - corner}V${top + corner}Z`;
  };

  return `<path d="${surround(0)}" class="hatch"/><path d="${surround(7)}" class="wash"/><path d="${surround(14)}"/>`;
}

function reel() {
  return `<circle r="108" class="hatch"/><circle r="103"/><circle r="98" class="wash"/>
    ${repeat(
      6,
      (
        i
      ) => `<g transform="rotate(${60 * i})"><path d="M-36 -76Q-37 -83 -26 -87Q0 -96 26 -87Q37 -83 36 -76L14 -35Q0 -28 -14 -35Z"/>
      ${repeat(6, (j) => {
        const r = 46 + j * 6;
        const w = 18 + j * 2.7;

        return `<path d="M${-w} ${-r}Q0 ${-r - 7} ${w} ${-r}" class="fine"/>`;
      })}
      <g transform="rotate(30)"><path class="line" d="M-3 -86L-6 -30M3 -86L6 -30"/>${use('bolt', 0, -93)}</g></g>`
    )}
    <circle r="31" class="hatch"/><circle r="26"/><path class="steel" d="M-6 -20H6V-11L15 -6L22 -11L26 1L18 6V13L7 20L0 15L-7 20L-18 13V6L-26 1L-22 -11L-15 -6L-6 -11Z"/>${use('hub')}`;
}

function lens(index: number) {
  const turn = index ? 'translate(1200 560) rotate(180)' : '';
  const name = index ? 'B' : 'A';
  const screenX = index ? 1046 : 154;
  const screenY = index ? 464 : 96;

  return `<g transform="${turn}">
    <path d="M246 38H948V44H246ZM253 149H943V158H253Z" class="hatch"/>
    <path d="M254 141H940V148H254Z" class="wash"/>
    ${repeat(68, (i) => `<path class="fine" d="M${260 + i * 10} 142l-3 5"/>`)}
    <g transform="translate(936 95)"><g id="drive${index}">${gear(41, 25, 5)}</g></g>
    <g transform="translate(1004 128)"><g id="pinion${index}">${gear(28, 17, 5)}</g></g>
    <g transform="translate(-30 0)">
    <path class="wash" d="M267 49L330 71H351V121H330L267 143Z"/>
    ${repeat(10, (i) => `<path d="M${270 + i * 6} ${52 + i * 2}V${140 - i * 2}" class="line" />`)}
    <ellipse cx="350" cy="96" rx="8" ry="25" class="steel"/><ellipse cx="360" cy="96" rx="8" ry="26"/>
    </g>
    <g id="beam${index}" opacity="0"><path d="M224 56L324 96L224 136Z" class="beam"/>
      <path id="cone${index}" class="beam"/>
    </g>
    <g id="lens${index}">
      <rect x="-28" y="35" width="56" height="15" class="hatch"/><rect x="-28" y="141" width="56" height="17" class="hatch"/>
      <path class="wash" d="M-22 50H22V67L32 80V115L22 126V141H-22V127L-30 118V77L-22 69Z"/>
      <circle cy="96" r="24" class="hatch"/><circle cy="96" r="19"/>
      <path id="mirror${index}" d="M-14 82L14 110L12 113L-17 84Z" class="steel"/>
      <path class="wash" d="M-17 158H17V177L27 185V193H-27V185L-17 177Z"/>
      ${repeat(4, (i) => `<path class="thin" d="M-17 ${161 + i * 5}H17"/>`)}
      <ellipse cy="194" rx="28" ry="4" class="steel"/>
      <path d="M-23 199L-31 216H31L23 199Z" class="spot" id="light${index}" opacity="0"/>
      <path d="M-7 205H7L0 215Z" class="solid"/>
      <path id="ray${index}" class="ray" opacity="0"/>
      <path id="pulse${index}" class="light-pulse" pathLength="1" stroke-dasharray=".055 2" opacity="0"/>
    </g>
    <g transform="translate(154 96)"><path class="hatch" d="M-104 -55L-87 -72H87L104 -55V55L87 72H-87L-104 55Z"/>
      <rect x="-97" y="-65" width="194" height="130" rx="14"/><rect x="-86" y="-33" width="172" height="68" rx="8" class="wash"/>
      ${bolts([-86, -50], [86, -50], [-86, 50], [86, 50])}</g>
  </g>
  <g transform="translate(${screenX} ${screenY})"><text y="-44" class="cap">${name} / ${readers[index].toUpperCase()}</text>
    <text class="sub" y="5" id="empty${index}">NO FRAME</text>
    <g id="screen${index}">${copies('copy' + index)}</g>
    <text y="55" id="status${index}" class="micro"></text></g>
  <g id="cursor${index}"><rect x="-55" y="-14" width="110" height="28" rx="3"/><text class="cap" y="5" id="next${index}"></text></g>`;
}

export const microfilm =
  defs +
  `${housing(24, 156, 1152, 248, 44)}
  <path class="wash" d="M139 218H1061V342H139Z"/>
  <path class="line" d="M140 236H1060M140 324H1060"/>
  ${repeat(68, (i) => `<rect x="${150 + i * 13}" y="222" width="8" height="9" rx="1"/><rect x="${150 + i * 13}" y="329" width="8" height="9" rx="1"/>`)}
  ${offsets
    .map(
      (
        offset
      ) => `<g data-offset="${offset}" data-record="${records[offset - oldest]}" data-center="${filmX(offset)}" transform="translate(${filmX(offset)} 280)"><rect x="-40" y="-40" width="80" height="80" class="axis"/><text id="blank${offset}" y="5" class="sub">BLANK</text>
    <g id="frame${offset}"><rect class="face" x="-40" y="-40" width="80" height="80" rx="2"/>
    <path class="thin" d="M-35 -30v-5h7M35 -30v-5h-7M-35 30v5h7M35 30v5h-7"/>
    <text y="-21" class="cap type">#${offset}</text>${icon(offset, 0, 1, 1.08)}<text class="cap type" y="32">${records[offset - oldest]}</text></g></g>`
    )
    .join('')}
  <g transform="translate(${filmX(oldest + records.length)} 280)">
    <rect x="-40" y="-40" width="80" height="80" class="axis"/>
    <text class="sub" y="5">END</text>
  </g>
  <rect x="864" y="240" width="61" height="80" class="mesh"/>
  <g id="exposure" opacity="0"><rect x="-40" y="240" width="80" height="80" class="spot"/><path d="M-39 236V224H39V236M-39 324V336H39V324" class="heavy"/></g>
  ${[141, 1059].map((x, i) => `<g transform="translate(${x} 280)"><g id="reel${i}">${reel()}</g></g>`).join('')}
  ${[256, 944].map((x) => [208, 352].map((y) => use('roller', x, y)).join('')).join('')}
  ${bolts([48, 188], [48, 372], [1152, 188], [1152, 372])}
  ${lens(0)}${lens(1)}
  <path d="M1144 58H1013L984 94M50 486H167L208 448" class="leader"/>
  <text x="1144" y="50" class="right cap">EXPOSURE</text><text x="1144" y="77" class="right sub" id="last-record"></text>
  <text x="50" y="478" class="left cap">MASTER FILM</text><text x="50" y="504" class="left sub">RETAINED LOG</text>`;
