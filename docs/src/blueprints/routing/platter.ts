import { repeat } from '../instruments/parts';

const radii = [74, 99, 124];
const spindleDistance = Math.hypot(224, 72);

const angles = radii.map(
  (radius) =>
    Math.atan2(72, 224) +
    Math.acos(
      (spindleDistance ** 2 + 178 ** 2 - radius ** 2) /
        (2 * spindleDistance * 178)
    )
);

const tracks = repeat(3, (index) => {
  const radius = radii[index];

  return `
    <circle cx="584" cy="232" r="${radius}" fill="none" stroke="var(--wash)" stroke-width="21" id="hd-band-${index}" data-angle="${(angles[index] * 180) / Math.PI}"/>
    <circle cx="584" cy="232" r="${radius + 11}" class="hd-track-bg" id="hd-ring-${index}"/>
    <circle id="cover${index}" cx="584" cy="232" r="${radius}" pathLength="100" stroke="url(#cobalt-hatch-fine)" stroke-width="21" fill="none" transform="rotate(-90 584 232)"/>
  `;
});

const ticks = repeat(3, (index) => {
  const marks = repeat(
    60,
    (tick) =>
      `<path class="hd-fine" d="M584 ${232 - radii[index] - 4}v${tick % 5 === 0 ? 8 : 4}" transform="rotate(${6 * tick} 584 232)"/>`
  );

  return `<g id="hd-ticks-${index}">${marks}</g>`;
});

const arcs = repeat(
  3,
  (
    index
  ) => `<circle cx="584" cy="232" r="${radii[index] + 7.5}" fill="none" stroke="var(--ink)" stroke-width="3.6" stroke-linecap="round"
 transform="rotate(-76 584 232)" id="hd-arc-${index}" pathLength="100"/>`
);

const calipers = repeat(3, (index) => {
  const radius = radii[index];
  const angle = angles[index];

  const contact = Math.atan2(
    178 * Math.sin(angle) - 72,
    178 * Math.cos(angle) - 224
  );

  const point = (radians: number) =>
    `${584 + radius * Math.cos(radians)} ${232 + radius * Math.sin(radians)}`;

  return `<path id="hd-cal-${index}" fill="none" stroke="transparent" stroke-width="3.2" stroke-linecap="round"
    d="M${point(contact - 0.24)}A${radius} ${radius} 0 0 1 ${point(contact + 0.24)}"/>`;
});

const badges = repeat(3, (index) => {
  const y = [150, 125, 98][index];

  return `<rect id="plate${index}" x="571" y="${y}" width="26" height="14" rx="2" class="hd-cavity"/>
    <text x="584" y="${y + 10.5}" id="hd-tlbl-${index}">S${index}</text>`;
});

const cacheRows = repeat(
  3,
  (index) => `
    <g id="hd-crow-${index}" transform="translate(0, ${index * 24})">
      <rect x="0" y="0" width="104" height="20" rx="2.5" fill="var(--paper)" stroke="var(--ink-faint)" stroke-width="1" id="hd-cbg-${index}"/>
      <g id="hd-cpill-${index}">
        <rect x="2.5" y="2.5" width="21" height="15" rx="2" class="bp-pill-box"/>
        <text x="13" y="10.2" class="bp-pill-txt" id="hd-clbl-${index}">S${index}</text>
      </g>
      <rect x="27" y="6" width="45" height="9" rx="1.5" fill="var(--tint-1)" stroke="var(--ink-faint)" stroke-width="0.7"/>
      <rect x="27" y="6" width="0" height="9" rx="1.5" fill="var(--ink)" id="hd-cbar-${index}"/>
      <text x="100" y="13.5" text-anchor="end" class="hd-num" id="hd-cnum-${index}">—</text>
    </g>
`
);

function carriage(id: string, width: number) {
  return `<g class="headBadge" id="${id}"><rect x="${-width / 2}" y="-11" width="${width}" height="22" rx="4" stroke="var(--paper)" stroke-width="1.5" fill="var(--ink)"/><text y="4" id="${id}Text" text-anchor="middle"></text></g>`;
}

const choiceWindows = repeat(
  2,
  (index) => `<g transform="translate(92 ${228 + index * 61})">
    <path d="M-78 -17L-69 -25H69L78 -17V17L69 25H-69L-78 17Z" class="hd-hatch"/>
    <rect id="pChoice${index}" x="-73" y="-20" width="146" height="40" class="case" rx="4"/>
    <text class="engraved" x="-63" y="-4">DRAW ${index ? 'B' : 'A'}</text>
    <text x="-63" y="13" class="strong" id="pCandidate${index}">—</text>
    <path d="M-2 -15V15" class="hd-fine"/><text x="32" y="7" class="dial" text-anchor="middle" id="pReading${index}">—</text>
    <path d="M79 0H93" class="hd-fine"/>
  </g>`
);

const stations = repeat(3, (index) => {
  const radius = radii[index];
  const angle = (index - 1) * 0.84;
  const x = 584 + radius * Math.cos(angle);
  const y = 232 + radius * Math.sin(angle);
  const anchor = 145 + index * 87;

  return `<path d="M${x} ${y}H759L793 ${anchor}H809" class="guide" id="pLeader${index}"/>
      <circle id="pPoint${index}" cx="${x}" cy="${y}" r="3" stroke="var(--paper)" fill="var(--ink)"/>
      <g transform="translate(887 ${anchor})" id="terminal${index}"><rect x="-78" y="-31" width="156" height="62" rx="5" class="hd-hatch"/>
      <rect x="-73" y="-26" width="146" height="52" rx="3" class="case" id="pStation${index}"/>
      <text x="-62" y="-6" class="strong">SHARD ${index}</text><text x="-62" y="14" class="engraved" id="pStatus${index}">IDLE</text>
      <rect x="22" y="-18" width="44" height="36" rx="3" class="hd-part"/><text class="dial" x="44" y="7" id="pPending${index}" text-anchor="middle"></text></g>`;
});

const widthDial = `<g id="widthAssembly">
    <text class="strong" x="16" y="144">RETURNED LOAD</text>
    <text class="engraved" x="16" y="160">SOFT LIMIT · 8</text>
    <g transform="translate(93 247)">
      <circle r="72" class="hd-hatch"/><circle r="66" class="hd-housing"/><circle r="61" class="hd-cavity"/>
      <path d="M0 -56A56 56 0 0 1 48.5 28" stroke="var(--warn)" stroke-width="4" fill="none"/>
      <path d="M-48.5 28A56 56 0 0 1 -53.7 16" stroke="var(--ok)" stroke-width="4" fill="none"/>
      ${repeat(33, (index) => `<path class="${index % 4 ? 'hd-fine' : 'hd-line'}" transform="rotate(${-120 + index * 7.5})" d="M0 -53v${index % 4 ? 4 : 8}"/>`)}
      ${repeat(5, (index) => {
        const angle = ((index * 60 - 120) * Math.PI) / 180;

        return `<text class="tiny" text-anchor="middle" x="${37 * Math.sin(angle)}" y="${37 * -Math.cos(angle) + 3}">${index * 4}</text>`;
      })}
      <g id="needle"><path fill="var(--ink)" d="M-2 9L0 -47L2 9Z"/></g><use href="#hex-bolt"/>
      <rect id="gaugePanel" x="-26" y="21" width="52" height="23" rx="2" class="hd-part"/>
      <text id="gaugeValue" class="strong" text-anchor="middle" y="37"></text>
    </g>
    <path d="M165 247H183L203 287H246" class="guide"/>
  </g>`;

export const platter = `
<defs>
  <pattern id="cobalt-hatch-fine" width="4.5" height="4.5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="4.5" height="4.5" fill="var(--tint-2)" fill-opacity="0.55"/>
    <line x1="0" y1="0" x2="0" y2="4.5" stroke="var(--ink)" stroke-opacity="0.48" stroke-width="0.85"/>
  </pattern>
  <marker id="arr-hd" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="4.8" markerHeight="4.8" orient="auto-start-reverse">
    <path d="M 0 1.2 L 7.5 4 L 0 6.8 z" fill="var(--ink)"/>
  </marker>
  <g id="hex-bolt">
    <circle cx="0" cy="0" r="6.8" class="hd-cavity"/>
    <polygon points="0,-3.8 3.3,-1.9 3.3,1.9 0,3.8 -3.3,1.9 -3.3,-1.9" class="hd-part-hi"/>
  </g>
  <g id="hex-bolt-sm">
    <circle cx="0" cy="0" r="5.2" class="hd-cavity"/>
    <polygon points="0,-2.8 2.4,-1.4 2.4,1.4 0,2.8 -2.4,1.4 -2.4,-1.4" class="hd-part-hi"/>
  </g>
  <g id="corner-boss">
    <circle cx="0" cy="0" r="6.2" class="hd-part-deep"/>
  </g>
</defs>

<rect x="208" y="16" width="568" height="424" rx="10" class="hd-housing"/>
<path d="M 208 26 Q 208 16 218 16 L 291 16 L 275 32 L 224 32 L 224 424 L 275 424 L 291 440 L 218 440 Q 208 440 208 430 Z" class="hd-hatch"/>
<path d="M 693 16 L 766 16 Q 776 16 776 26 L 776 92 L 760 76 L 760 32 L 709 32 Z" class="hd-hatch"/>
<path d="M 776 364 L 776 430 Q 776 440 766 440 L 693 440 L 709 424 L 760 424 L 760 380 Z" class="hd-hatch"/>
<rect x="224" y="136" width="7" height="54" class="hd-part-hi"/>
<rect x="224" y="278" width="7" height="44" class="hd-part-hi"/>
<circle cx="228" cy="232" r="9" class="hd-cavity"/>
<circle cx="228" cy="232" r="3.6" class="hd-line"/>
<path d="M 208 40 L 231 16 L 247 32 Q 253 38 247 44 L 237 54 Q 231 60 225 54 Z" class="hd-cavity"/>
<use href="#corner-boss" x="229" y="36"/>
<path d="M 776 40 L 753 16 L 737 32 Q 731 38 737 44 L 747 54 Q 753 60 759 54 Z" class="hd-cavity"/>
<use href="#corner-boss" x="755" y="36"/>
<path d="M 208 416 L 231 440 L 247 424 Q 253 418 247 412 L 237 402 Q 231 396 225 402 Z" class="hd-cavity"/>
<use href="#corner-boss" x="229" y="420"/>
<path d="M 776 416 L 753 440 L 737 424 Q 731 418 737 412 L 747 402 Q 753 396 759 402 Z" class="hd-cavity"/>
<use href="#corner-boss" x="755" y="420"/>
<path d="M 459 16 L 501 16 L 501 36 Q 501 46 480 46 Q 459 46 459 36 Z" class="hd-cavity"/>
<use href="#corner-boss" x="480" y="30"/>
<path d="M 459 440 L 501 440 L 501 420 Q 501 410 480 410 Q 459 410 459 420 Z" class="hd-cavity"/>
<use href="#corner-boss" x="480" y="426"/>
<path d="M 255 56 L 291 28 L 453 28 L 453 42 Q 453 52 480 52 Q 507 52 507 42 L 507 28 L 705 28 L 759 82 L 759 374 L 705 428 L 507 428 L 507 414 Q 507 404 480 404 Q 453 404 453 414 L 453 428 L 291 428 L 255 396 L 241 378 L 241 254 L 247 248 L 247 216 L 241 210 L 241 74 Z" class="hd-cavity"/>
<path d="M 261 61 L 294 34 L 447 34 M 513 34 L 702 34 L 753 85 L 753 371 L 702 422 L 513 422 M 447 422 L 294 422 L 261 392" class="hd-fine"/>
<path d="M 418 120 A 181 180 3 0 1 460 72" class="hd-line"/>
<path d="M 703 388 L 733 362 A 11 6 3 0 1 740 376 L 713 400" class="hd-part"/>
<circle cx="737" cy="368" r="4.8" class="hd-cavity"/>
<rect x="760" y="194" width="6" height="18" class="hd-cavity"/>
<g id="hd-intake-port">
  <line x1="144" y1="88" x2="258.5" y2="88" class="hd-line" marker-end="url(#arr-hd)"/>
  <rect x="192" y="72" width="48" height="32" rx="3" class="hd-part-hi"/>
  <rect x="196" y="76" width="40" height="24" rx="2" class="hd-cavity"/>
  <path d="M 205 83 L 210 88 L 205 93 M 214 83 L 219 88 L 214 93 M 223 83 L 228 88 L 223 93" class="hd-fine"/>
</g>

<circle cx="584" cy="232" r="171" class="hd-part"/>
<circle cx="584" cy="232" r="166" class="hd-cavity"/>
<circle cx="584" cy="232" r="162" class="hd-fine"/>
${tracks}
<g id="hd-platter-spin">
  ${ticks}
  <g id="routeMarks">${repeat(13, (index) => `<circle id="mark${index}" class="write-mark" r="3.5" opacity="0"/>`)}</g>
</g>
${arcs}
<g id="hd-calipers">${calipers}</g>

<g text-anchor="middle" class="hd-micro">
  ${badges}
</g>

<clipPath id="hd-gate-clip"><rect x="552" y="38" width="64" height="130"/></clipPath>
<rect x="576" y="36" width="16" height="10" rx="1.5" class="hd-part-hi"/>
<g clip-path="url(#hd-gate-clip)">
  <g id="hd-track-gate" style="transform: translateY(-53px);">
    <rect x="565" y="-38" width="38" height="172" rx="2" class="hd-part"/>
    <rect x="565" y="-38" width="38" height="172" rx="2" class="hd-hatch"/>
    <line x1="584" y1="-38" x2="584" y2="128" class="hd-fine"/>
    <rect x="563" y="130" width="42" height="18" rx="3" fill="var(--ink)" stroke="var(--ink)"/>
    <text x="584" y="142.5" text-anchor="middle" style="font-family:var(--font-mono); font-weight:700; font-size:9px; letter-spacing:0.06em; fill:var(--on-ink);" id="hd-gate-w">3 ON</text>
  </g>
</g>

<circle cx="584" cy="232" r="58" class="hd-cavity"/>
<circle cx="584" cy="232" r="54" class="hd-fine"/>
<circle cx="584" cy="232" r="40" class="hd-fine" stroke-dasharray="24 14 18 12"/>
<circle cx="584" cy="232" r="29" class="hd-part"/>
<use href="#hex-bolt-sm" x="550" y="212"/>
<use href="#hex-bolt-sm" x="618" y="212"/>
<use href="#hex-bolt-sm" x="584" y="271"/>
<circle cx="584" cy="232" r="16.5" class="hd-cavity"/>
<circle cx="584" cy="232" r="4" class="hd-part-deep"/>
<circle cx="332" cy="206" r="32" class="hd-part"/>
<circle cx="332" cy="206" r="2.2" class="hd-cavity"/>
<g id="hd-cache-read-bus">
  <rect x="266" y="150" width="12" height="102" class="hd-part"/>
  <line x1="272" y1="250" x2="272" y2="166.5" class="hd-bus" marker-end="url(#arr-hd)"/>
</g>

<text x="0" y="0" transform="translate(259 206) rotate(-90)" text-anchor="middle" class="hd-micro" style="font-size:6.8px; letter-spacing:0.08em; opacity:0.85;">COMPARE ▲</text>
<text x="0" y="0" transform="translate(373 244) rotate(90)" text-anchor="middle" class="hd-micro" style="font-size:6.4px; letter-spacing:0.08em; fill:var(--ok);">LOAD REPLY ▶</text>
<g id="hd-load-return-bus">
  <path d="M 360 160 L 360 196 C 360 218 336 210 336 232 L 336 254" fill="none" stroke="var(--tint-2)" stroke-width="8" stroke-linecap="round"/>
  <path d="M 360 160 L 360 196 C 360 218 336 210 336 232 L 336 254" class="hd-bus-ok" id="hd-return-path"/>
  <polygon points="333,241.5 339,241.5 336,247.5" fill="var(--ok)" id="hd-return-arrow"/>
</g>

<path d="M 248 164 L 248 134 Q 248 106 262 84 L 268 74 L 260 60 Q 256 46 272 40 L 290 40 L 300 52 L 306 66 Q 336 58 368 62 L 378 40 L 410 40 L 410 54 L 422 54 L 422 72 L 404 72 L 404 86 L 392 98 L 384 118 L 360 116 L 344 132 L 322 146 L 302 164 Z" class="hd-part"/>
<path d="M 256 154 L 256 132 Q 256 112 268 92" class="hd-fine"/>
<use href="#hex-bolt" x="282" y="56"/>
<circle cx="386" cy="48" r="3.2" class="hd-part-deep"/>
<circle cx="338" cy="70" r="2.2" class="hd-cavity"/>
<circle cx="360" cy="68" r="3.0" class="hd-part-deep"/>
<circle cx="266" cy="126" r="2.4" class="hd-cavity"/>
<circle cx="260" cy="144" r="2.8" class="hd-part-deep"/>
<rect x="272" y="80" width="112" height="24" rx="3" class="hd-cavity" id="hd-pow2-box"/>
<text x="328" y="95.5" text-anchor="middle" class="hd-micro" style="font-size:10px" id="hd-pow2-tag">SELECT 2</text>
<path d="M 248 260 Q 248 248 260 248 L 356 248 Q 368 248 368 260 L 368 388 Q 368 400 356 400 L 272 400 L 248 376 Z" class="hd-part"/>
<use href="#hex-bolt-sm" x="260" y="260"/>
<use href="#hex-bolt-sm" x="356" y="388"/>
<text x="269" y="263" class="hd-micro" style="font-size:8.5px; opacity:0.8;" id="hd-cache-hdr">LAST OBSERVED</text>
<g id="hd-cache-rows" transform="translate(256, 272)">
  ${cacheRows}
  <text x="2" y="84" class="engraved" id="pCacheNote">3 SHARDS</text>
</g>

<text x="264" y="381" class="hd-micro" style="font-size:7px; opacity:0.78;">WORKER MEMORY</text>
<text x="264" y="390" class="hd-micro" style="font-size:7px; opacity:0.78;">LAST SEEN · NOT LIVE</text>
<rect class="hd-cavity" x="500" y="401" width="185" height="24" rx="3"/>
<text class="engraved" x="592.5" y="416.5" text-anchor="middle" id="pReceipt"></text>
<g id="hd-park-ramp">
  <path d="M 400 414 L 400 378 L 410 328 L 413.4 325.8 L 419.5 332.8 Q 424.5 335.2 427.8 330.2 L 428.4 320.2 L 437 324 L 450 350 L 450 414 Z" class="hd-part-deep"/>
  <path d="M 405 380 L 415 336" class="hd-fine"/>
  <path d="M 413.4 325.8 L 419.5 332.8 Q 424.5 335.2 427.8 330.2 L 428.4 320.2" fill="none" stroke="var(--ink)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" id="hd-park-notch"/>
  <text x="422" y="380" text-anchor="middle" class="hd-micro" style="font-size:7.5px; opacity:0.72;" id="hd-park-lbl">PARK</text>
  <use href="#hex-bolt-sm" x="438" y="398"/>
</g>

<g id="hd-arm-group" transform="rotate(30.96 360 160)">
  <path d="M 342 140 L 388 144 L 496 153 L 505 156 L 538 160 L 505 164 L 496 167 L 388 176 L 342 180 Q 332 160 342 140 Z" class="hd-cavity"/>
  <line x1="388" y1="151" x2="492" y2="157" class="hd-fine"/>
  <line x1="388" y1="169" x2="492" y2="163" class="hd-fine"/>
  <circle cx="388" cy="154" r="2.2" class="hd-part-hi"/>
  <circle cx="396" cy="160" r="2.6" class="hd-part-hi"/>
  <circle cx="388" cy="166" r="2.2" class="hd-part-hi"/>
  <circle cx="404" cy="160" r="1.9" class="hd-part-hi"/>
  <circle cx="498" cy="160" r="7.5" class="hd-part"/>
  <circle cx="498" cy="160" r="3.4" class="hd-cavity"/>
  <polygon points="508,155 538,160 508,165" class="hd-part-hi"/>
  <circle cx="514" cy="158" r="1.1" fill="var(--ink)"/>
  <circle cx="514" cy="162" r="1.1" fill="var(--ink)"/>
  <circle cx="538" cy="160" r="3.4" fill="var(--ink)" id="hd-head-tip"/>
</g>

<circle cx="360" cy="160" r="18" class="hd-cavity"/>
<circle cx="360" cy="160" r="13" class="hd-part-hi"/>
<circle cx="360" cy="160" r="7.5" class="hd-cavity"/>
<circle cx="360" cy="160" r="3.6" class="hd-part-deep"/>
<g id="annotations">
    <text x="16" y="56" class="strong">ONE PUSH</text><text class="engraved" x="16" y="71" id="inputSize">3 MESSAGES</text>
    <g id="pInput">${repeat(3, (index) => `<g id="item${index}"><rect class="hd-part-hi" x="${16 + index * 35}" y="78" width="31" height="21" rx="3"/><text id="itemLabel${index}" x="${31 + index * 35}" y="93" text-anchor="middle">${'ABC'[index]}</text></g>`)}</g>
    <path class="hd-line" d="M122 88H145"/>
    <g id="sampleAssembly"><text x="16" y="164" class="strong">TWO CHOICES</text><text x="16" y="180" class="engraved">CACHED BACKLOG</text>
    ${choiceWindows}<path d="M186 228V289M186 258H221L248 282" class="guide"/>
    </g>${widthDial}
    <text x="16" y="349" id="pDecision" class="strong"></text><text x="16" y="365" id="pReason" class="engraved"></text>
    <text x="16" y="405" class="engraved">CALLER · WORKER</text><path d="M16 412H166" class="hd-fine"/>
    <text x="810" y="65" class="strong">SHARD LOAD</text><text x="810" y="81" class="engraved">PENDING DELIVERIES</text>
    ${stations}
    <text x="811" y="387" class="strong" id="pAction"></text><text x="811" y="406" class="engraved" id="pEffect"></text>
    <g id="gateAssembly">
      <path d="M553 29H615V75H553Z" class="hd-hatch"/>
      <rect x="559" y="33" width="50" height="38" rx="4" class="hd-cavity"/>
      <g transform="translate(584 51)"><g id="gateDrive">
        ${repeat(14, (index) => `<path class="hd-part-hi" transform="rotate(${(index * 360) / 14})" d="M-2 -13L-1.6 -17H1.6L2 -13Z"/>`)}
        <circle r="13" class="hd-part-hi"/><circle r="10" class="hd-cavity"/>
        <path d="M0 -10V10M-10 0H10" class="hd-heavy"/><circle r="4" class="hd-part-deep"/>
      </g></g>
      <path class="guide" d="M615 51H629"/><rect x="629" y="40" width="93" height="22" rx="3" class="case"/>
      <text x="675" y="55" text-anchor="middle" class="engraved" id="gateLabel"></text>
    </g>

    ${carriage('pSample', 55)}${carriage('pWrite', 75)}${carriage('pReply', 66)}
</g>`;
