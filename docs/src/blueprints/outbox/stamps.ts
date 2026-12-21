import { repeat, screw } from '../instruments/parts';

export function plaque(x: number, y: number, width: number, id: string) {
  return `<g transform="translate(${x} ${y})">
    <rect x="${-width / 2}" y="-17" width="${width}" height="34" rx="4" class="etched"/>
    <rect x="${4 - width / 2}" y="-13" width="${width - 8}" height="26" id="${id}Plate" rx="2"/>
    ${screw(14 - width / 2, 0)}${screw(width / 2 - 14, 0)}
    <text class="label" y="5" id="${id}"></text>
  </g>`;
}

export const stamps = ['Star', 'Moon', 'Leaf', 'Crown'];

export const stampDefinitions = `<defs>
  <path id="shape0" d="M0 -21L5 -7L20 -6L8 3L13 18L0 9L-13 18L-8 3L-20 -6L-5 -7Z"/>
  <path id="shape1" d="M7 -18A19 19 0 1 0 18 10A16 16 0 1 1 7 -18ZM10 -12L12 -7L17 -5L12 -3L10 2L8 -3L3 -5L8 -7Z"/>
  <path id="shape2" d="M-15 13Q-26 -13 18 -20Q23 19 -12 16L-17 21L-20 18L10 -11Z"/>
  <path id="shape3" d="M-20 -12L-9 -4L0 -18L9 -4L20 -12L15 10H-15ZM-15 13H15V17H-15Z"/>
  <g id="roller"><circle r="16" class="etched"/><circle r="12" class="glass"/>
    ${repeat(6, (i) => `<path class="line" d="M0 -11V-6" transform="rotate(${60 * i})"/>`)}${screw(0, 0)}</g>
</defs>`;

const scallops =
  repeat(72, (i) => {
    const angle = (i * Math.PI) / 36;
    const r = i % 2 ? 34 : 37;

    return (
      (i === 0 ? 'M' : 'L') +
      (r * Math.cos(angle)).toFixed(2) +
      ' ' +
      (r * Math.sin(angle)).toFixed(2)
    );
  }) + 'Z';

export function seal(id: string) {
  return `<g id="${id}">
    <path d="M0 31L-8 44L-15 36L-27 39L-19 20M0 31L8 44L15 36L27 39L19 20" class="steel"/>
    <path id="${id}Ink" d="${scallops}" class="solid"/>
    <circle r="30" class="sealFace"/>
    <use y="-6" class="foil" id="${id}Glyph"/>
    <text class="sealText" y="20" id="${id}Version"></text>
  </g>`;
}

export function envelope() {
  return `<rect x="-86" y="-53" width="172" height="106" rx="4" class="window"/>
    <path d="M-84 51L-22 -7H22L84 51M-83 43L-33 -5M83 43L33 -5" class="fine"/>
    <path d="M-85 -51H85L10 9Q0 17 -10 9Z" class="wash"/>
    <path class="faint" d="M-76 -51L-6 3Q0 8 6 3L76 -51"/>
    <path class="fine" d="M-71 41H-39M-71 34H-47M51 -42H70V-23H51Z"/>
    ${repeat(3, (i) => `<path class="thin" d="M43 ${-34 + i * 3}q5 -3 12 0t14 0"/>`)}`;
}

export const magazine = `<g transform="translate(125 208)">
  <path class="etched" d="M-107 -43L-98 -51H98L107 -43V43H-107Z"/>
  <rect x="-98" y="-45" width="196" height="84" class="wash"/>
  <text class="small" y="-25">STAGE · KEY B</text>
  ${stamps
    .map(
      (
        name,
        i
      ) => `<g transform="translate(${-69 + 46 * i} 9)" tabindex="0" role="button" aria-label="Stage ${name}" class="dieKey" data-design="${i}">
    <circle r="22" class="etched"/><circle r="19" class="socket" id="socket${i}"/>
    <use href="#shape${i}" transform="scale(.7)" id="key${i}" stroke="none" fill="var(--ink)"/>
  </g>`
    )
    .join('')}
  ${screw(-92, -38)}${screw(92, -38)}
  <path d="M-102 46H105" class="fine"/>
</g>
<g transform="translate(124 318)">
  ${repeat(4, (i) => `<g transform="translate(${-10 + i * 3} ${-8 + i * 3})">${envelope()}</g>`)}
  <path class="glass" d="M-100 0H-89V58H89V0H100V67H-100Z"/>
  <rect x="-78" y="20" width="156" height="31" rx="3" class="glass"/>
  <text y="40" class="small">BLANK MAIL</text>
</g>`;
