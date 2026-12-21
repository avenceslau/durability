import { readFileSync } from 'node:fs';
import { createCardRenderer, type CardNode } from '@cloudflare/nimbus-docs/og';
import { root } from 'astro:config/server';
import { docsOrigin } from '../../site';

const width = 1200;
const height = 630;
const directory = new URL('src/pages/og/', root);
const mark = readFileSync(new URL('public/favicon.svg', root), 'base64');
const host = new URL(docsOrigin).hostname;

const renderer = await createCardRenderer({
  width,
  height,
  fonts: [
    {
      name: 'Inter',
      source: new URL('_fonts/inter-500.woff', directory),
      weight: 500,
    },
    {
      name: 'Inter',
      source: new URL('_fonts/inter-700.woff', directory),
      weight: 700,
    },
    {
      name: 'Mono',
      source: new URL('_fonts/jetbrains-mono-600.woff', directory),
      weight: 600,
    },
  ],
  emoji: 'strip',
});

function block(
  style: Record<string, string | number>,
  children: CardNode[] | string
): CardNode {
  return {
    type: 'div',
    props: { style: { display: 'flex', ...style }, children },
  };
}

function image(src: string, w: number, h: number): CardNode {
  return { type: 'img', props: { src, width: w, height: h } };
}

const ticks = Array.from(
  { length: 101 },
  (_, index) =>
    `M${index * 1.6} 0v${index % 10 === 0 ? 8 : index % 5 === 0 ? 5 : 3}`
).join('');

const paper = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <defs>
    <radialGradient id="blue" cx="82%" cy="23%" r="113%">
      <stop stop-color="#184d9b"/><stop offset=".51" stop-color="#0a3477"/><stop offset="1" stop-color="#062459"/>
    </radialGradient>
    <pattern id="grid" x="34" y="26" width="120" height="120" patternUnits="userSpaceOnUse">
      <path d="M.5 0V120M24.5 0V120M48.5 0V120M72.5 0V120M96.5 0V120M0 .5H120M0 24.5H120M0 48.5H120M0 72.5H120M0 96.5H120" stroke="#b1d6ff" stroke-opacity=".075"/>
      <path d="M.5 0V120M0 .5H120" stroke="#b1d6ff" stroke-opacity=".075"/>
    </pattern>
  </defs>
  <rect width="1200" height="630" fill="url(#blue)"/>
  <rect width="1200" height="630" fill="url(#grid)"/>
  <path d="M26 38h18m-9 -9v18M1156 38h18m-9 -9v18M26 592h18m-9 -9v18M1156 592h18m-9 -9v18" stroke="#dcefff" stroke-opacity=".75" stroke-width="1.5"/>
  <path transform="translate(78 559)" d="${ticks}" stroke="#b5dcff"/>
</svg>`;

const background = image(
  `data:image/svg+xml;base64,${Buffer.from(paper).toString('base64')}`,
  width,
  height
);

const logo = block(
  {
    position: 'absolute',
    left: 74,
    top: 58,
    width: 230,
    height: 70,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f8faff',
    borderRadius: 4,
    fontFamily: 'Inter',
    fontSize: 43,
    fontWeight: 700,
    letterSpacing: '-0.061em',
    color: '#0a2459',
  },
  [
    image(`data:image/svg+xml;base64,${mark}`, 37, 37),
    block({ marginLeft: -2 }, 'urability'),
  ]
);

export type Card = {
  title: string;
  section?: string;
  description?: string;
  illustration: string;
};

export const homeCard: Card = {
  title: 'Durable work. Your objects.',
  description:
    'Retries, alarms and realtime sync for Cloudflare Durable Objects.',
  illustration: 'alarms',
};

export async function renderCard({
  title,
  description,
  section,
  illustration,
}: Card) {
  const art = readFileSync(
    new URL(`_art/${illustration}.png`, directory),
    'base64'
  );

  const story: CardNode[] = [];

  if (section) {
    story.push(
      block(
        {
          fontFamily: 'Mono',
          fontWeight: 600,
          fontSize: 20,
          letterSpacing: '0.065em',
          color: '#b5dcff',
          marginBottom: 23,
          textTransform: 'uppercase',
        },
        section
      )
    );
  }

  const heading = await renderer.fit(title, {
    width: 552,
    sizes: [91, 84, 78, 72, 66, 60, 54, 48, 42],
    lines: 2,
    style: {
      fontFamily: 'Inter',
      fontWeight: 700,
      letterSpacing: '-0.061em',
      lineHeight: 1.035,
      color: '#ffffff',
    },
  });

  story.push(block({ marginLeft: -4 }, [heading.node]));

  if (description) {
    const summary = await renderer.fit(description, {
      width: 480,
      sizes: [30, 28, 26, 24],
      lines: 3,
      style: {
        fontFamily: 'Inter',
        fontWeight: 500,
        letterSpacing: '-0.023em',
        lineHeight: 1.32,
        color: '#d2e8ff',
      },
    });

    story.push(block({ marginTop: 23 }, [summary.node]));
  }

  return renderer.png(
    block({ width, height, position: 'relative', backgroundColor: '#092d69' }, [
      background,
      block({ position: 'absolute', right: 0, top: 0 }, [
        image(`data:image/png;base64,${art}`, 600, height),
      ]),
      logo,
      block(
        {
          position: 'absolute',
          left: 76,
          top: 144,
          height: 390,
          flexDirection: 'column',
          justifyContent: 'center',
        },
        story
      ),
      block(
        {
          position: 'absolute',
          left: 262,
          top: 548,
          fontFamily: 'Mono',
          fontWeight: 600,
          fontSize: 19,
          letterSpacing: '0.015em',
          color: '#d2e8ff',
        },
        host
      ),
    ])
  );
}
