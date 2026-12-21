import { bed, plaque, screw } from '../instruments/parts';
import { boundaryTag, pipe, port, socket, token } from './fittings';
import { machine } from './press';

function reportCounter(x: number, id: string, caption: string) {
  return `<g transform="translate(${x} 400)">
    <rect x="-63" y="-19" width="126" height="38" rx="3" class="etched"/>
    <rect x="-60" y="-16" width="120" height="32" class="glass"/>
    <text class="small" x="-14" y="5">${caption}</text>
    <rect x="28" y="-13" width="29" height="26" rx="3" id="${id}Plate"/>
    <clipPath id="${id}Mask"><rect x="28" y="-13" width="29" height="26"/></clipPath>
    <g clip-path="url(#${id}Mask)">
      <g id="${id}Roll"><text class="num" x="42" y="7" id="${id}Before"></text>
      <text class="num" x="42" y="35" id="${id}"></text></g>
    </g>
  </g>`;
}

export const queueArt = `
  <rect x="12" y="6" width="449" height="180" rx="12" class="boundary"/>
  <path class="boundary" d="M495 6H1215Q1228 6 1228 19V547Q1228 560 1215 560H23Q10 560 10 547V304Q10 291 23 291H482V19Q482 6 495 6Z"/>
  ${boundaryTag(225, 11, 220, 'HOLDER DO · ACME ↗')}
  ${boundaryTag(677, 12, 214, 'CLIENT DO · B')}
  ${port(151, 186, 'requestHolder')}${port(399, 186, 'responseHolder')}${port(151, 291, 'requestClient')}${port(399, 291, 'responseClient')}
  <g id="inspectHolder" class="inspect" tabindex="0" role="button" aria-label="Return to the holder">
    <path d="M24 50L46 28H433L455 50V168H24Z" class="etched border"/>
    <path d="M31 55L50 35H430L448 55V160H31Z" class="glass"/>
    ${token('q1', 102, 101, 1)}${token('q2', 218, 101, 2)}
    <rect x="287" y="46" width="145" height="99" rx="6" class="wash"/>
    <text class="plateText" x="359" y="68">PERMITS</text>
    <rect x="302" y="79" width="114" height="38" rx="3" id="localPoolFace"/>
    <text class="numeral" x="359" y="105" id="localTotal"></text>
    <text class="small" x="359" y="135">CHARGED</text>
    ${screw(44, 150)}${screw(437, 150)}
  </g>
  <path class="glass" d="M52 347H438V459H52Z"/>
  <path class="etched" d="M61 355H429V450H61Z"/>
  <rect x="70" y="362" width="349" height="79" class="wash"/>
  <path class="outline" stroke-width="15" d="M22 311H108V358"/>
  <path class="outline" stroke-width="12" stroke="var(--paper)" d="M22 311H108V358"/>
  <path class="wire" id="steam" pathLength="1" d="M22 311H108V358"/>
  <path class="glint" id="steamDash" stroke-dasharray="5 8" d="M22 311H108V358"/>
  ${socket(32, 311)}
  <text x="61" y="333" class="tiny">SCHEDULER</text>
  <g transform="translate(108 358)">
    <path d="M-39 76V2H39V76" class="outline" stroke-width="7"/>
    <path d="M-39 76V2H39V76" class="outline" stroke="var(--paper)" stroke-width="4"/>
    <rect x="-27" y="-1" width="54" height="38" class="etched"/>
    <rect x="-21" y="0" width="42" height="34" class="glass"/>
    <rect id="stampPressure" x="-20" y="4" width="40" height="2" class="fluid"/>
    <g id="stamp">
      <rect x="-6" y="9" width="12" height="30" class="glass"/>
      <rect x="-20" y="4" width="40" height="9" class="joint"/>
      <path class="steel" d="M-25 45L-9 31H9L25 45V54H-25Z"/>
      <circle r="13" cy="43" class="solid"/><path d="M-6 43H6M0 37V49" class="glint"/>
    </g>
    <path class="wash" d="M-32 -6H32V4H-32Z"/>
    <path class="glass" d="M-32 74H32V84H-32Z"/>
    ${screw(-22, -1)}${screw(22, -1)}
  </g>
  <text x="281" y="376" class="small" id="report"></text>
  ${reportCounter(215, 'claims', 'CLAIMED')}
  ${reportCounter(346, 'releases', 'RELEASED')}
  <text class="small" x="282" y="434" id="grantId"></text>
  <path d="M399 348H481Q501 348 501 328V167Q501 147 521 147H635" stroke-width="12" class="outline"/>
  <path d="M399 348H481Q501 348 501 328V167Q501 147 521 147H635" stroke-width="9" stroke="var(--paper)" class="outline"/>
  <path d="M399 348H481Q501 348 501 328V167Q501 147 521 147H635" class="wire" id="trip" pathLength="1"/>
  ${socket(525, 147)}
  <use href="#stud" x="399" y="348"/>
  <rect x="488" y="236" width="26" height="11" rx="2" class="etched"/>
  <path d="M441 417H491V463H1060V414" class="outline" stroke-width="8"/>
  <path d="M441 417H491V463H1060V414" class="outline" stroke="var(--paper)" stroke-width="5"/>
  <path d="M1060 414V463H491V417H441" class="wire" id="verify" pathLength="1"/>
  <rect x="177" y="301" width="195" height="38" rx="4" class="glass"/><text class="plateText" id="function" x="275" y="325">admit(items)</text>
  <text class="label" x="275" y="219">↑ request() / sync()</text>
  <text class="label" x="275" y="265">↓ GRANT / ACK</text>
  <path class="fine" d="M212 237H247M303 237H338"/>
  <text class="cap" x="275" y="243">RPC</text>
  ${pipe('demand', 'M151 167V348')}${pipe('reply', 'M399 167V348')}
  <g transform="translate(800 20)">
    <text x="-122" y="32" class="plateText">LOCAL QUEUE · SQLite</text>
    <path d="M-122 39V48H-35" class="fine"/>
    ${plaque(230, 19, 284, 'worker')}
  </g>
  <g transform="translate(864 71) scale(1.81)">${machine('local', 'B')}</g>
  <text x="567" y="117" class="label">ADMISSION</text>
  <path d="M571 122V142H603" class="fine"/>
  <path d="M1190 116V74H1128" class="line"/>
  <text x="1115" y="79" class="small right">STEAM IN</text>
  ${bed(33, 470, 1174)}
  ${plaque(244, 521, 288, 'tail')}${plaque(618, 521, 332, 'head')}${plaque(1000, 521, 301, 'run')}`;
