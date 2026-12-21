function repeat(count: number, draw: (index: number) => string) {
  return Array.from({ length: count }, (_, index) => draw(index)).join('');
}

function bolts(...points: number[][]) {
  return points
    .map(([x, y]) => `<use href="#bolt" x="${x}" y="${y}"/>`)
    .join('');
}

const routes = {
  inlet: 'M177 222V273',
  supply: 'M177 273H385',
  raiseQuote: 'M385 273V232',
  quoteOut: 'M385 273V365',
  transfer: 'M385 273H530',
  feed: 'M530 273H655',
  raiseBooking: 'M655 273V232',
  bookingOut: 'M655 273V365',
  bypassIn: 'M177 273V371Q177 390 196 390H302',
  bypassOut: 'M465 390H477Q492 390 492 375V287Q492 273 506 273H530',
  bookingBypassIn: 'M530 273V375Q530 390 545 390H575',
  bookingBypassOut: 'M735 390H772Q791 390 791 371V273',
  release: 'M655 273H791',
  discharge: 'M791 273H868',
  commit:
    'M868 273V416Q868 440 844 440H721Q701 440 701 460V465Q701 482 684 482H661',
};

function pipe([name, route]: [string, string]) {
  return `<g id="${name}" data-pipe>
    <path d="${route}" class="pipeLine"/><path class="pipeBore" d="${route}"/><path class="pipeInner" d="${route}"/><path class="pipeCenter" d="${route}"/>
    <path class="oil" d="${route}"/>
    <mask id="${name}Limit" maskUnits="userSpaceOnUse" x="0" y="0" width="1060" height="530">
      <path d="${route}" class="oil" stroke="white"/>
    </mask>
    <path class="tracer" d="${route}" mask="url(#${name}Limit)"/>
  </g>`;
}

function union(x: number, y: number, angle = 0) {
  return `<g transform="translate(${x} ${y}) rotate(${angle})"><path class="wash" d="M-9 -12H9V12H-9Z"/><path class="hatch" d="M-5 -12H5V12H-5Z"/><path class="fine" d="M-9 -8H9M-9 8H9"/></g>`;
}

function junction(x: number) {
  return `<g transform="translate(${x} 273)"><circle r="15" class="wash"/><circle r="11"/><circle r="7" id="node${x}"/></g>`;
}

function gauge() {
  return `<g transform="translate(177 157)" id="pressureDial">
    <path d="M-19 63H19V78H-19Z" class="hatch"/><path d="M-15 78H15V85H-15Z"/>
    <circle r="77" class="hatch"/><circle r="72" class="wash"/><circle r="68"/><circle r="64" class="hair"/>
    <path d="M-55 32A64 64 0 1 1 55 32" class="fine"/>
    ${repeat(41, (i) => `<path class="${i % 5 ? 'hair' : 'line'}" transform="rotate(${-120 + 6 * i})" d="M0 -62v${i % 5 ? 6 : 11}"/>`)}
    ${repeat(5, (i) => {
      const angle = ((-120 + 60 * i) * Math.PI) / 180;

      return `<text class="engrave" x="${43 * Math.sin(angle)}" y="${4 - 43 * Math.cos(angle)}">${i * 2}</text>`;
    })}
    <path d="M-57.16 33A66 66 0 1 1 57.16 33" id="sweep" stroke-width="3" class="line"/>
    <g id="needle"><path d="M-3.5 14V-5L0 -34L3.5 -5V14Z" class="darkInk"/><path d="M0 -51L-3 -60H3Z" class="darkInk"/></g>
    <use href="#axle"/><rect x="-31" y="30" width="62" height="19" rx="3" class="wash"/>
    <text class="engrave" id="bars" y="45"></text>
  </g>`;
}

function piston(name: string, x: number, title: string) {
  return `<g transform="translate(${x} 0)" id="${name}">
    <text class="unit" y="21">${title}</text>
    <path d="M-72 77V48L-62 38H62L72 48V77Z" class="wash"/>
    <rect x="-56" y="44" width="112" height="27" rx="3"/>
    <text x="-22" y="62" class="engrave">RUNS</text>
    <rect class="darkInk" id="${name}Counter" x="9" y="47" width="42" height="21" rx="2"/>
    <svg x="10" y="47" width="40" height="20" overflow="hidden" class="sight"><g id="${name}Digits">${repeat(3, (i) => `<text class="reverse" x="20" y="${15 + i * 21}">0${i}</text>`)}</g></svg>
    ${bolts([-64, 58], [64, 58])}
    <g id="${name}Mechanism">
    <rect x="-71" y="82" width="142" height="146" class="wash"/>
    <path d="M-64 83H-58V228H-64ZM58 83H64V228H58Z" class="hatch"/>
    <rect x="-54" y="83" width="108" height="147"/>
    <rect x="-51" y="88" width="102" height="136"/>
    <rect id="${name}Oil" x="-50" y="96" width="100" height="128" class="liquid"/>
    <path id="${name}Glint" class="beam" d="M-43 95V221M-38 95V221"/>
    <g id="${name}Head">
      <rect x="-9" y="158" width="18" height="41" class="steel"/><path class="line" d="M-4 160V193"/>
      <rect x="-17" y="155" width="34" height="8" rx="2" class="wash"/>
      <path d="M-49 199H49V216H-49Z" class="hatch"/>
      <rect x="-51" y="195" width="102" height="6" rx="1" class="steel"/>
      <rect x="-51" y="214" width="102" height="6" rx="1"/>
      <rect x="-22" y="197" width="44" height="19" rx="2"/>
      <text id="${name}Work" y="211" class="engrave"></text>
    </g>
    <path id="${name}Springs" class="spring"/>
    ${[-32, 32].map((center) => `<rect x="${center - 14}" y="90" width="28" height="6" rx="1" class="wash"/>`).join('')}
    ${repeat(15, (i) => `<path d="M53 ${101 + i * 6}h${i % 5 ? -6 : -13}" class="fine"/>`)}
    ${[77, 224]
      .map(
        (
          top
        ) => `<rect x="-79" y="${top}" width="158" height="14" rx="2" class="hatch"/>
      <rect x="-59" y="${top + 3}" width="118" height="8" class="wash"/>
      ${bolts([-68, top + 7], [68, top + 7])}`
      )
      .join('')}
    <path d="M-20 240H20L14 246H-14Z" class="wash"/>
    </g>
    <g transform="translate(0 319)">
      <path d="M-9 -27L-23 -17V18L-9 27M9 -27L23 -17V18L9 27" class="line"/>
      <path d="M-8 -22L-18 -14V14L-8 22M8 -22L18 -14V14L8 22" class="fine"/>
      <path class="hatch" d="M-23 -17H-10L-5 -12H-18V15L-23 18ZM23 -17H10L5 -12H18V15L23 18Z"/>
      <path id="${name}Spring" class="line"/><circle r="9" stroke-width="2" id="${name}Ball"/><circle r="5.5" class="wash" id="${name}Core"/><path id="${name}Shine" d="M-5 0Q-5 -5 0 -5" class="hair"/>
    </g>
    <g transform="translate(0 390)">
      <rect x="-92" y="-41" width="184" height="82" rx="28" class="hatch"/>
      <rect id="${name}Halo" x="-96" y="-45" width="192" height="90" rx="32" fill="none" style="stroke:var(--ok);stroke-width:3" opacity="0"/>
      <rect x="-87" y="-36" width="174" height="72" rx="23" class="wash"/>
      <rect x="-81" y="-31" width="162" height="62" rx="18"/>
      <clipPath id="${name}Tank"><rect x="-80" y="-30" width="160" height="60" rx="17"/></clipPath>
      <g clip-path="url(#${name}Tank)"><path id="${name}Level" class="stored"/><path id="${name}Surface" class="line" style="stroke:var(--ok);stroke-width:2"/></g>
      ${repeat(7, (i) => `<path d="M-80 ${-18 + i * 6}h${i % 3 ? 7 : 13}M80 ${-18 + i * 6}h${i % 3 ? -7 : -13}" class="hair"/>`)}
      <g transform="translate(-52 0)">
        <rect x="-7" y="-44" width="14" height="12" rx="2" class="steel"/>
        <g id="${name}FloatRod">
          <rect x="-3" y="-77" width="6" height="78" rx="1" class="wash"/>
          <rect id="${name}Float" x="-11" y="-4" width="22" height="9" rx="4" class="wash"/>
        </g>
      </g>
      <g id="${name}Label"><text class="sub tankType" x="-7" y="-9">MEMO</text>
      <g transform="translate(22 -13)"><path id="${name}Shackle" class="line" d="M-3 -1V-4A3 3 0 0 1 3 -4V-1"/><rect x="-5" y="-1" width="10" height="8" rx="1" id="${name}Lock"/></g>
      <text id="${name}Value" class="value tankType" y="16"></text></g>
    </g>
  </g>`;
}

function inletValve(name: string, x: number, rodX: number) {
  const inlet = name === 'quote' ? 'M0 -31V-26' : 'M-31 0H-26';

  return `<g transform="translate(${x} 273)">
    <use href="#port"/>
    <path class="fine" d="${inlet}M31 0H26M0 26V31"/>
    <path id="${name}Bore" stroke-width="10" fill="none"/>
    <path id="${name}Arrow" d="M12 -3L16 0L12 3" stroke-width="1.5" stroke="var(--paper)" fill="none"/>
    <path id="${name}Stop" d="M-8 22H8" stroke-width="4"/>
    <g id="${name}Crank"><path class="steel" d="M25 -5H52V5H25Z"/><use href="#bolt" x="30"/></g>
  </g>
  <rect x="${rodX - 10}" y="338" width="20" height="9" rx="2" class="hatch"/>
  <g id="${name}Linkage">
    <path id="${name}Bar" class="wash" d="M${x + 8} -5H${rodX + 3}V5H${x + 8}Z"/>
    <path class="fine" d="M${x + 12} -2H${x + 54}V2H${x + 12}Z"/>
    <use id="${name}Pin" href="#axle"/>
    <use href="#bolt" x="${rodX}"/>
  </g>`;
}

export const memoization = `<defs>
  <pattern id="hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0V5" class="hair"/></pattern>
  <g id="bolt"><circle r="6"/><circle r="4" class="wash"/><path d="M-2.5 2L2.5 -2" class="pin"/></g>
  <g id="axle"><circle r="11" class="wash"/><circle r="8" class="hatch"/><use href="#bolt"/></g>
  <g id="port"><circle r="34" class="hatch"/><circle r="30"/><circle r="26" class="wash"/></g>
</defs>
<g id="memoization">
<path class="hatch" d="M77 135L142 70H255L296 29H741L789 77H909L956 124V417L920 453H742L688 507H322L268 453H119L77 411Z"/>
<path class="wash" d="M85 139L146 78H259L300 37H737L785 85H905L948 128V413L916 445H738L684 499H326L272 445H123L85 407Z"/>
<path d="M94 144L151 87H263L305 45H733L781 93H901L940 132V408L910 437H734L679 490H330L276 437H128L94 404Z"/>
<path class="hair" d="M105 151L156 100H251L281 130V225L258 248H225M766 108H887L919 140V211L895 235M506 50H534V120M505 335H535M112 321V387L146 421H215M758 420H837M918 304V389L884 419"/>
${bolts([112, 153], [117, 397], [268, 420], [273, 101], [518, 65], [768, 113], [904, 114], [920, 396], [759, 421], [518, 418])}
${Object.entries(routes).map(pipe).join('')}
${union(177, 350, 90)}${union(268, 390)}${union(269, 273)}${union(579, 273)}${union(734, 273)}${union(868, 353, 90)}
${gauge()}
${piston('quote', 385, '01 / QUOTE')}${piston('booking', 655, '02 / PICKUP')}
${[385, 655, 791].map(junction).join('')}
${inletValve('quote', 177, 333)}
${inletValve('booking', 530, 603)}
<path d="M13 273H139" class="leader"/>
<text x="13" y="264" class="left engrave">VALVE</text>
<text id="quoteState" x="13" y="291" class="left engrave"></text>
<text id="bookingState" x="571" y="256" class="engrave"></text>
<g transform="translate(868 273)" id="releaseAssembly">
  <path class="hatch" d="M-13 -87H13V-32H-13Z"/><rect x="-7" y="-112" width="14" height="86" class="wash"/>
  ${repeat(6, (i) => `<path d="M-7 ${-106 + i * 4}l14 -4" class="fine"/>`)}
  <rect x="-17" y="-86" width="34" height="9" rx="2" class="steel"/>
  <g id="lever"><path class="wash" d="M-40 -5Q-51 0 -40 5L-9 9H9L40 5Q51 0 40 -5L9 -9H-9Z"/><path d="M-39 0H-16M16 0H39" class="fine"/><use href="#axle"/></g>
  <circle r="45" class="hatch"/><circle r="40"/><circle r="34" class="wash"/>
  ${bolts([26, 26], [-26, 26], [26, -26], [-26, -26])}
  <g id="outValve"><path d="M-29 -14L29 14V-14L-29 14Z" class="wash"/><use href="#axle"/></g>
  <path id="outTurn" d="M-36 0H-10Q0 0 0 10V36" fill="none" stroke-width="8"/>
</g>
<g transform="translate(520 483)">
  <path class="hatch" d="M-177 -17L-160 -33H160L177 -17V17L160 33H-160L-177 17Z"/>
  <rect x="-168" y="-26" width="336" height="52" rx="7"/>
  ${bolts([-154, 0], [154, 0])}
  <rect id="resultPanel" x="-140" y="-19" width="280" height="38" rx="2" class="wash"/>
  <text class="stamp" id="result" y="6"></text>
</g>
<g class="callouts">
  <path d="M12 54H133L159 83M12 348H114L166 394M977 53H913L881 137M1050 354H950L913 319H681" class="leader"/>
  <text x="12" y="47" class="left engrave">PRESSURE</text><text x="12" y="69" class="left sub">LIVE WORK</text>
  <text x="12" y="341" class="left engrave">BYPASS</text><text x="12" y="364" class="left sub">READ MEMO</text>
  <text x="978" y="46" class="right engrave">COMMIT</text><text x="978" y="69" class="right sub">RELEASE</text>
  <text x="1050" y="347" class="right engrave">CHECK VALVE</text><text x="1050" y="370" class="right sub">NO BACKFLOW</text>
</g>
<g transform="translate(520 148)"><rect x="-50" y="-45" width="100" height="90" rx="5" class="hatch"/><rect x="-45" y="-40" width="90" height="80" rx="3"/>
  <text class="sub" y="-21">ORDER</text><text class="value" id="orderNumber" y="1">#42</text><path d="M-35 9H35" class="hair"/>
  <text id="attempt" y="29" class="engrave"></text>
</g>
<g id="notice" transform="translate(520 216)"><rect x="-54" y="-14" width="108" height="28" rx="3"/><text class="note" y="4"></text></g>
<g id="copy"><rect x="-26" y="-14" width="52" height="28" rx="4" class="stored"/><text class="storedText" id="copyValue" y="5">$8</text></g>
</g>`;

const jobs = [
  {
    id: 42,
    name: 'Ship',
    steps: ['Quote', 'Book'],
    values: ['$8', '#72'],
    result: 'Pickup #72',
    start: 1.2,
    save: 5.4,
    finish: 10.4,
  },
  {
    id: 43,
    name: 'Invoice',
    steps: ['Total', 'Issue'],
    values: ['$64', 'I-43'],
    result: 'Invoice I-43',
    start: 1.7,
    save: 5.8,
    finish: 18.3,
  },
  {
    id: 44,
    name: 'Email',
    steps: ['Render', 'Send'],
    values: ['PDF', 'E-44'],
    result: 'Sent E-44',
    start: 2.3,
    save: 8.5,
    finish: 14.45,
  },
] as const;

function circuit(job: (typeof jobs)[number], index: number) {
  const center = 204 + 396 * index;
  const branch = job.id;

  return `<g transform="translate(${center} 0)" id="job${branch}" data-start="${job.start}" data-save="${job.save}" data-finish="${job.finish}" data-outcome="${job.result}" data-retry="${job.id === 43}">
    <path d="M-185 138L-159 112H159L185 138V496L157 524H-157L-185 496Z" class="hatch"/>
    <path d="M-178 141L-156 119H156L178 141V493L154 517H-154L-178 493Z" class="wash"/>
    <path d="M-171 144L-153 126H153L171 144V490L151 510H-151L-171 490Z"/>
    <path d="M-153 173H154M-110 187H-52M44 187H102M-100 439H99" class="hair"/>
    ${bolts([-154, 486], [154, 486], [154, 147], [-132, 441], [132, 441])}
    <text x="-121" y="157" class="left unit">#${branch} ${job.name}</text>
    <rect data-status x="11" y="135" width="124" height="28" rx="3"/>
    <text x="73" y="154" data-phase class="engrave"></text>
    <g class="power">
      ${channel('branch', 'M-148 55V313')}
      <g transform="translate(-148 92)">
        <circle r="24" class="hatch"/><circle r="20"/>
        <path class="fine" d="M-16 0A16 16 0 0 1 16 0"/>
        ${repeat(9, (i) => `<path class="fine" transform="rotate(${i * 22.5 - 90})" d="M0 -16v4"/>`)}
        <path data-dial d="M-2 5L0 -13L2 5Z" class="darkInk"/><circle r="3"/>
        <text class="sub" x="43" y="4">0${index + 1}</text>
      </g>
      <g transform="translate(-148 218)"><rect x="-10" y="-12" width="20" height="24" class="hatch"/><rect x="-12" y="-3" width="24" height="6"/></g>
    </g>
    ${channel('firstRun', 'M-148 313H-74V282')}
    ${channel('firstSave', 'M-74 282V380')}
    ${channel('firstBypass', 'M-148 313V386Q-148 400 -134 400H-117')}
    ${channel('firstRead', 'M-32 400H-29Q-15 400 -15 386V328Q-15 313 0 313')}
    ${channel('secondRun', 'M0 313H74V282')}
    ${channel('secondSave', 'M74 282V380')}
    ${channel('secondBypass', 'M0 313V386Q0 400 14 400H30')}
    ${channel('secondRead', 'M118 400H132Q148 400 148 416V459Q148 480 126 480H112')}
    ${job.steps.map((name, step) => station(name, step, job.values[step])).join('')}
    <g transform="translate(0 480)">
      <path d="M-124 -16L-115 -25H115L124 -16V16L115 25H-115L-124 16Z" class="hatch"/>
      <rect x="-118" y="-19" width="236" height="38" rx="4" data-panel/>
      ${bolts([-105, 0], [105, 0])}
      <text class="unit" y="6" data-result></text>
    </g>
  </g>`;
}

function channel(name: string, path: string) {
  return `<g fill="none"><path d="${path}" stroke-width="12"/>
    <path d="${path}" style="stroke:var(--paper);stroke-width:9.5"/>
    <path d="${path}" class="hair" stroke-dasharray="3 4"/>
    <path d="${path}" pathLength="100" stroke-width="7" style="stroke-linecap:butt" data-tube="${name}"/>
    <circle r="2.6" data-tip="${name}" stroke="none"/>
  </g>`;
}

function station(name: string, index: number, receipt: string) {
  return `<g data-station="${index}" data-receipt="${receipt}" transform="translate(${index ? 74 : -74} 0)">
    <text class="unit" y="196" style="paint-order:stroke;stroke:var(--paper);stroke-width:6">${name.toUpperCase()}</text>
    <rect x="-41" y="203" width="82" height="25" rx="3" class="wash"/>
    <text class="sub" x="-15" y="220">RUNS</text>
    <rect data-counter x="6" y="207" width="30" height="17" rx="2" class="darkInk"/><text data-runs x="21" y="220" class="reverse"></text>
    <g data-cylinder>
      <path class="hatch" d="M-38 228H38V292H-38Z"/><rect x="-31" y="230" width="62" height="55"/>
      <path class="steel" d="M-44 226H44V234H-44ZM-44 281H44V289H-44Z"/>
      ${bolts([-38, 230], [38, 230], [-38, 285], [38, 285])}
      <rect x="-30" y="280" width="60" height="0" class="liquid" data-fluid/>
      <path data-coil class="line"/>
      <g data-piston><rect x="-30" y="269" width="60" height="10" class="hatch"/><rect x="-5" y="261" width="10" height="9" class="steel"/></g>
    </g>
    <path d="M-11 332H-5L0 337L5 332H11L6 342H-6Z" class="wash"/>
    <path data-check-spring class="line"/><circle data-ball cy="341" r="6"/>
    <rect x="-52" y="-26" width="104" height="52" rx="14" transform="translate(0 400)" class="hatch"/>
    <rect data-tank x="-48" y="378" width="96" height="44" rx="10"/>
    <text y="394" class="sub">MEMO</text><text data-amount x="3" y="414" class="unit"></text>
    <g transform="translate(-74 313)">
      <circle r="16" class="hatch"/><circle r="13"/>
      <path data-port fill="none" stroke-width="6"/>
      <path data-stop d="M-4 10H4" stroke-width="2.5"/>
      <g data-crank><rect x="13" y="-3" width="19" height="6" class="steel"/></g>
    </g>
    <path data-linkage class="line" style="stroke-width:3"/><circle data-hinge r="4"/>
    <rect data-float x="-40" width="13" height="6" rx="2"/>
    <g data-fault><rect x="-46" y="244" width="92" height="26" rx="3" class="warning"/><text class="warnText engrave" y="261">503</text></g>
  </g>`;
}

export const concurrent = `<g id="concurrent" display="none">
  <text x="22" y="27" class="left engrave">ONE DURABLE OBJECT</text>
  <text x="600" y="27" class="unit">SHARED SCHEDULER</text>
  <text x="1178" y="27" class="right engrave">THREE INDEPENDENT CALLS</text>
  ${jobs.map(circuit).join('')}
  <rect x="24" y="46" width="1152" height="18" rx="9" class="wash"/>
  <path d="M34 55H1166" pathLength="100" stroke-width="8" id="mainPressure"/>
  ${jobs.map((job, index) => `<g transform="translate(${56 + 396 * index} 55)"><circle r="14" class="hatch"/><circle r="10"/><circle r="7" id="supply${job.id}"/></g>`).join('')}
  ${repeat(3, (index) => `<g transform="translate(${350 + 396 * index} 55)"><path class="hatch" d="M-9 -12H9V12H-9Z"/><path class="line" d="M-4 -11V11M4 -11V11"/></g>`)}
</g>`;
