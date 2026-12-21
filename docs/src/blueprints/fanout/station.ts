export const targets = [
  {
    id: 'consumer',
    title: 'Consumer',
    method: 'Worker RPC',
    outlet: 177,
    receiver: 90,
    bend: 561,
    delay: 0,
  },
  {
    id: 'archive',
    title: 'Archive',
    method: 'Object storage',
    outlet: 295,
    receiver: 295,
    bend: 673,
    delay: 0.39,
  },
  {
    id: 'webhook',
    title: 'Webhook',
    method: 'HTTP endpoint',
    outlet: 413,
    receiver: 500,
    bend: 739,
    delay: 0.78,
  },
] as const;

function repeat(total: number, draw: (index: number) => string) {
  return Array.from({ length: total }, (_, index) => draw(index)).join('');
}

function bolts(...points: number[][]) {
  return points
    .map(([x, y]) => `<use href="#bolt" x="${x}" y="${y}"/>`)
    .join('');
}

const defs = `<defs>
  <pattern id="section" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><path d="M0 0V5" class="fine"/></pattern>
  <g id="bolt"><circle r="6"/><circle r="4" class="wash"/><path class="linework" d="M-2.7 2L2.7 -2"/></g>
  <g id="ferrule"><rect x="-8" y="-22" width="16" height="44" rx="3" class="wash"/><rect x="-4" y="-23" width="8" height="46" rx="2" class="hatch"/><path class="fine" d="M-8 -16H8M-8 16H8"/></g>
  <g id="packet"><rect x="-34" y="-12" width="68" height="24" rx="12" class="solid"/><path class="glint" d="M-23 -10V10M23 -10V10"/><text y="5" style="fill:var(--paper);stroke:none;text-anchor:middle;font:bold 15px var(--mono)">#42</text></g>
  <g id="wheel"><circle r="31" class="hatch"/><circle r="27"/><circle r="24" class="fine"/>${repeat(6, (i) => `<path class="steel" transform="rotate(${i * 60})" d="M-3 -26H3L5 -8H-5Z"/>`)}<circle r="10" class="wash"/>${bolts([0, 0])}<circle cy="-19" r="3" class="solid"/></g>
</defs>`;

function tube(id: string, d: string) {
  return `<path d="${d}" class="pipe"/><path d="${d}" class="bore"/><path d="${d}" class="lining"/><path id="${id}" d="${d}" class="axis"/>`;
}

function gauge(name: string, x: number, y: number, title: string) {
  return `<g transform="translate(${x} ${y})">
    <circle r="56" class="hatch"/><circle r="51" class="wash"/><circle r="46"/>
    ${repeat(31, (tick) => `<path d="M0 -43v${tick % 5 ? 4 : 9}" transform="rotate(${tick * 8 - 120})" class="${tick % 5 ? 'hair' : 'line'}"/>`)}
    <text class="label" y="27">${title}</text><g id="${name}"><path d="M-3 8L0 -36L3 8Z" class="solid"/></g>
    ${bolts([0, 0])}
  </g>`;
}

function steamPipe(name: string, path: string) {
  return `<g fill="none" stroke-linecap="butt">
    ${
      name === 'retryRiser'
        ? ''
        : `<path d="${path}" stroke-width="16"/>
    <path d="${path}" stroke-width="13" style="stroke:var(--paper)"/>
    <path d="${path}" stroke-width="9" style="stroke:var(--wash)"/>`
    }
    <mask maskUnits="userSpaceOnUse" id="${name}Limit" x="0" y="0" width="1230" height="590">
      <path d="${path}" id="${name}Front" stroke="white" stroke-width="12" pathLength="100" stroke-dasharray="0 110"/>
    </mask>
    <g mask="url(#${name}Limit)">
      <path d="${path}" stroke-width="10"/>
      <path id="${name}Flow" d="${path}" style="stroke:var(--paper)" stroke-width="2.5" stroke-dasharray="4 10"/>
    </g>
  </g>`;
}

const source = `<g>
  <path class="hatch" d="M59 117L91 85H222V512H93L59 478Z"/>
  <path d="M67 120L94 93H213V504H96L67 475Z" class="wash"/>
  <path class="fine" d="M80 233H167L196 211M81 352H138L186 380"/>
  ${bolts([81, 120], [82, 475])}
  <a id="feedLink" href="/blueprints/scheduler/" data-blueprint="scheduler" aria-label="Open Scheduler blueprint">
    <rect x="10" y="13" width="194" height="58" fill="transparent" stroke="none"/>
    <path class="leader" d="M18 45H192L229 25"/>
    <text x="18" y="36" class="left cap">STEAM IN ↗</text><text x="18" y="63" class="left sub">SCHEDULER</text>
  </a>
  ${tube('input', 'M28 295H309')}
  <path d="M14 268H27L43 277V313L27 322H14Z" class="hatch"/>
  <use href="#ferrule" x="67" y="295"/>
  <text class="left cap" x="23" y="257">ENQUEUE</text><text class="left sub" x="23" y="343">MESSAGE #42</text>
  <g id="inputCapsule"><use href="#packet"/></g>
  <path class="hatch" d="M210 114L248 58H422L465 101V493L426 540H251L210 495Z"/>
  <path class="wash" d="M219 117L253 67H418L456 106V489L422 531H254L219 491Z"/>
  <path d="M228 120L257 75H414L447 110V485L418 522H259L228 487Z"/>
  ${steamPipe('inlet', 'M248 14V61')}
  ${steamPipe('retryFeed', 'M248 61H221Q206 61 206 76V414Q206 430 190 430H183')}
  ${steamPipe('pressureTap', 'M206 165H182')}
  ${steamPipe('retryOutlet', 'M139 479V491Q139 499 149 499H221Q248 499 248 472V459')}
  ${steamPipe('mainFeed', 'M248 61V459')}
  ${steamPipe('retryRiser', 'M248 459V177')}
  <path class="hatch" d="M234 25H262V34H234ZM195 257H217V266H195ZM195 325H217V334H195Z"/>
  <g transform="translate(248 61)"><circle r="16" class="hatch"/><circle r="13"/><path id="selector" d="M0 -12V12" class="line" stroke-width="7"/></g>
  ${gauge('needle', 139, 166, 'BAR')}${gauge('delayHand', 139, 430, 'RETRY')}
  <circle id="timerLight" cx="139" cy="430" r="52" stroke-width="4" fill="none" style="stroke:var(--ink)" opacity="0"/>
  <g transform="translate(248 111)"><g id="drive"><use href="#wheel"/></g></g>
  <g transform="translate(248 458)"><circle r="15" class="hatch"/><circle r="11"/><g id="retryValve"><path d="M-9 -5L9 5V-5L-9 5Z" class="steel"/><path d="M-13 0H13" class="heavy"/></g></g>
  <path class="hatch" d="M277 26H416L441 51V110H274V29Z"/>
  <rect x="282" y="34" width="151" height="68" rx="4"/>
  <text x="358" y="54" class="label">MANIFEST</text>
  <rect x="289" y="62" width="137" height="31" rx="3" id="manifestPlate"/>
  <text x="357" y="83" id="manifest"></text>
  <path d="M281 117V475M288 117V475" class="fine"/>
  ${bolts([234, 484], [428, 484], [274, 510], [406, 510])}
  <rect x="270" y="477" width="144" height="36" rx="4"/><text x="342" y="500" class="cap" id="open"></text>
  <path class="steel" d="M248 540H428V549H248Z"/>
  <path class="leader" d="M252 559H164L147 530V506"/><text x="260" y="565" class="cap left" id="retryLabel">BACKOFF · IDLE</text>
</g>`;

function route(target: (typeof targets)[number], index: number) {
  const { outlet: y, receiver: end, bend: x, id, title, method } = target;
  const sign = Math.sign(end - y);
  const radius = 33;

  const tubePath = sign
    ? `H${x - radius}Q${x} ${y} ${x} ${y + radius * sign}V${end - radius * sign}Q${x} ${end} ${x + radius} ${end}H955`
    : `H955`;

  const outbound = `M460 ${y}${tubePath}`;
  const pressurePath = `M326 ${y}${tubePath}H1073`;
  const back = x - 51 * sign;

  const inbound = sign
    ? `M957 ${end + 51}H${back + radius}Q${back} ${end + 51} ${back} ${end + 51 - radius * sign}V${y + 38 + radius * sign}Q${back} ${y + 38} ${back - radius} ${y + 38}H447`
    : `M957 ${end + 51}H447`;

  return `<g id="${id}" data-target="${title}" data-outlet="${y}" data-delay="${target.delay}">
    <path class="return" id="${id}Return" d="${inbound}"/>
    ${tube(id + 'Rail', outbound)}
    ${[491, 881, 938].map((point, i) => `<use href="#ferrule" x="${point}" y="${i ? end : y}"/>`).join('')}
    <g transform="translate(249 ${y})">

      <path d="M17 -46L28 -55H184L207 -32V38L192 53H31L17 39Z" class="hatch"/>
      <rect x="22" y="-48" width="178" height="94" rx="5"/>
      <text x="32" y="-29" class="left label">0${index + 1} / ${title.toUpperCase()}</text>
      <rect x="31" y="-19" width="168" height="38" class="wash" rx="16"/>
      <path class="fine" d="M43 0H190"/>
      <path d="M0 -8H68V8H0Z" class="wash"/>
      <rect id="${id}Steam" x="-1" y="-5" width="0" height="10" class="solid"/>
      <path id="${id}SteamDots" d="M0 0H68" class="glint" stroke-dasharray="3 9"/>
      <g transform="translate(-1 0)"><circle r="15" class="hatch"/><circle r="12"/><g id="${id}Valve"><path d="M-9 -5L9 5V-5L-9 5Z" class="wash"/><path d="M-13 0H13" class="heavy"/></g></g>
      <rect id="${id}Pin" x="175" y="-18" width="12" height="35" class="steel" rx="2"/>
      <circle id="${id}Lamp" cx="35" cy="32" r="6"/><text class="label left" x="48" y="37" id="${id}Status"></text>
      <rect x="186" y="-25" width="26" height="50" rx="4" class="hatch"/>
      <rect x="191" y="-16" width="24" height="32" class="wash"/>
      ${bolts([164, -34], [183, 32])}
    </g>
    <g class="receiver" id="${id}Receiver" transform="translate(962 ${end})" role="button" tabindex="0" aria-label="Jam ${title.toLowerCase()} once">
      <path class="hatch" d="M0 -53L18 -69H193L222 -42V47L201 69H10L0 59Z"/>
      <path class="case" d="M7 -49L21 -61H191L215 -38V43L196 62H14L7 55Z"/>
      <path d="M-19 -22H6L18 -14V14L6 22H-19Z" class="wash"/>
      <rect x="12" y="-25" width="192" height="50" rx="20" class="wash"/>
      <path d="M-15 -16H160M-15 16H160" class="thin"/>
      <text x="24" y="-37" class="n left">${title}</text>
      <text x="194" y="-38" class="right label" id="${id}Count">TRY 00</text>
      <g id="${id}Buffer"><path class="hatch" d="M111 -17H122V17H111Z"/><path d="M122 -5H186V5H122Z" class="steel"/></g>
      <path class="linework" id="${id}Spring"/>
      <circle r="11" cx="187" class="hatch"/>${bolts([187, 0], [11, -42], [205, 42])}
      <circle class="lamp" r="7" cx="25" cy="44"/><text class="state left" x="40" y="49" id="${id}State"></text>
      <g transform="translate(154 43)"><g id="${id}Lever"><path class="handle" d="M-4 0L-3 -23H3L4 0Z"/><circle class="handle" cy="-23" r="6"/></g></g>
      ${bolts([154, 43])}
      <path d="M0 51H-16" class="heavy"/>
      <text class="caption sub right" x="222" y="88">${method.toUpperCase()}</text>
    </g>
    <g pointer-events="none">
    <mask id="${id}Plume" maskUnits="userSpaceOnUse" x="0" y="0" width="1230" height="590">
      <path d="${pressurePath}" id="${id}RailTrace" stroke="white" fill="none" stroke-width="24" stroke-linecap="butt"/>
    </mask>
    <g mask="url(#${id}Plume)" fill="none" stroke-linecap="butt">
      <path d="${pressurePath}" stroke-width="21" opacity=".5"/>
      <path d="${pressurePath}" id="${id}Vapor" class="glint" stroke-dasharray="6 12"/>
    </g>
    <g transform="translate(317 ${y})"><g id="${id}Ram"><rect y="-15" width="9" height="30" class="hatch"/></g></g>
    <g id="${id}Capsule">
      <path d="M265 ${y}${tubePath}H1110" class="capsule-body" id="${id}Body" stroke-width="24" fill="none" stroke-linecap="round"/>
      <path id="${id}Bands" class="glint"/>
      <text id="${id}Number" y="5" class="inverse">#42</text>
    </g>
    <g id="${id}Response"><rect x="-28" y="-12" width="56" height="24" rx="4"/><text y="5" class="cap">ACK</text></g>
    <g id="${id}Code"><rect x="978" y="${end - 12}" width="82" height="24" rx="4" class="hot"/><text x="1019" y="${end + 5}" style="fill:var(--warn)">RETRY</text></g>
    </g>
  </g>`;
}

export const station = defs + source + targets.map(route).join('');
