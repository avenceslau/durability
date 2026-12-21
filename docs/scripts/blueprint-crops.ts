import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

// Capture just the illustration layer. Normal site builds don't need a browser.
const crops = [
  [
    'alarms',
    0,
    'translate(1110 179) rotate(-46) scale(1.635) translate(-440 -263)',
  ],
  [
    'operations',
    7.2,
    'translate(1098 299) rotate(-25) scale(1.548) translate(-335 -228)',
  ],
  [
    'semaphore-queue',
    4.2,
    'translate(1106 315) rotate(-29) scale(2.551) translate(0 -85)',
  ],
  [
    'socket',
    4.2,
    'translate(1086 333) rotate(-22) scale(1.635) translate(-300 -234)',
  ],
  [
    'log',
    6.5,
    'translate(898 310) rotate(-36) scale(1.7985) translate(-141 -280)',
  ],
  [
    'schedule',
    7.4,
    'translate(1003 242) rotate(-3) scale(1.7985) translate(-173 -170)',
  ],
  [
    'outbox',
    2.12,
    'translate(986 304) rotate(-6) scale(1.46) translate(-212 -210)',
  ],
  [
    'scheduler',
    8,
    'translate(1051 319) rotate(-17) scale(1.93) translate(-640 -125)',
  ],
  [
    'fanout',
    7.1,
    'translate(985 317) rotate(-14) scale(1.42) translate(-247 -251)',
  ],
  [
    'client',
    3,
    'translate(1010 304) rotate(-17) scale(1.86) translate(-652 -178)',
  ],
  [
    'tracker',
    0,
    'translate(973 307) rotate(-12) scale(2.84) translate(-480 -172)',
  ],
  [
    'topology',
    0,
    'translate(996 318) rotate(-14) scale(3.55) translate(-500 -125)',
  ],
  [
    'tiered-cache',
    0,
    'translate(975 322) rotate(-16) scale(2.76) translate(-599 -219)',
  ],
  [
    'semaphore',
    4.2,
    'translate(923 305) rotate(-21) scale(2.87) translate(-620 -107)',
  ],
  [
    'routing',
    10,
    'translate(1004 330) rotate(-18) scale(1.8) translate(-532 -228)',
  ],
] as const;

const output = new URL('../src/pages/og/_art/', import.meta.url);

const mono = await readFile(
  new URL(
    '../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
    import.meta.url
  ),
  'base64'
);

await mkdir(output, { recursive: true });

const browser = await chromium.launch();

try {
  const context = await browser.newContext({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
  });

  await context.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());

    if (origin !== 'http://docs.local') {
      return route.abort();
    }

    const file = pathname.endsWith('/') ? pathname + 'index.html' : pathname;

    return route.fulfill({
      path: fileURLToPath(new URL('../dist' + file, import.meta.url)),
    });
  });

  await Promise.all(
    crops.map(async ([name, time, placement]) => {
      const page = await context.newPage();
      await page.goto(`http://docs.local/blueprints/${name}/?paused&t=${time}`);
      await page.addStyleTag({
        content: `
      @font-face { font-family: Mono; font-weight: 100 900; src: url(data:font/woff2;base64,${mono}) }
      html, body, .plate { background: transparent !important; box-shadow:none !important; }
      .detail-diagram-wrap .plate > svg {
        position:fixed; inset:0; width:1200px !important; height:630px !important; max-height:none !important;
        margin:0 !important; mask-image:linear-gradient(90deg,transparent 51%,black 62%);
        --ink:#dcefff; --ink-strong:var(--ink); --ink-soft:var(--ink); --deep:var(--ink); --muted:var(--ink);
        --paper:#0c3679; --paper-elev:var(--paper); --tint-1:#14458b; --tint-2:#124a9c; --tint-3:#225ca9;
        --steel:var(--tint-3); --wash:var(--tint-1); --warm:var(--tint-2); --ok:var(--ink);
        --ok-tint:var(--tint-1); --warn:var(--ink); --warn-tint:var(--tint-2); --font-mono:Mono; --mono:Mono;
      }
      svg text {font-family:Mono !important}
      svg * { animation:none !important; transition:none !important }
    `,
      });
      await page.evaluate(
        async ({ slug, transform }) => {
          const wrap = document.querySelector<HTMLElement>(
            '.detail-diagram-wrap'
          )!;

          const plate = wrap.querySelector<HTMLElement>('.plate')!;
          const svg = plate.querySelector<SVGSVGElement>(':scope > svg')!;
          document.head.append(...document.body.querySelectorAll('style'));
          document.body.replaceChildren(wrap);
          wrap.replaceChildren(plate);
          plate.replaceChildren(svg);
          plate.style.border = 'none';
          const defs = svg.querySelectorAll(':scope > defs');
          svg
            .querySelectorAll(
              '.labels,.callouts,.ticket,.leader,.hd-leader,.bp-grid-field,title,desc'
            )
            .forEach((el) => el.remove());

          const lettering = {
            alarms: '.hour',
            operations: '#bars,.unit,.engrave:not(.left),.reverse',
            'semaphore-queue': '.jobId',
            socket: '.number,#trimLabel,#trimmed,#action',
            log: '.type',
            schedule: '.clock-number,#clock,.ball-number',
            outbox: '.sealText',
            scheduler: '#boiler text:not(.left,.right)',
            fanout: '#manifest,#open,.inverse,.label',
            routing: '[id^="hd-tlbl-"],.headBadge text',
            client: '#status,#backoff,.cap,.label',
            tracker: '[data-state]',
            topology: '#tp-lamp-board text',
            'tiered-cache': '#tc-tier-3 text,#tc-origin-btn text',
            semaphore: '.label,.num,.boundaryTitle,[id^="p1"],[id^="p2"]',
          };

          for (const text of svg.querySelectorAll('text')) {
            if (!text.matches(lettering[slug])) {
              text.remove();
            }
          }

          const art = document.createElementNS(svg.namespaceURI, 'g');

          if (slug === 'alarms') {
            const bridge =
              svg.querySelector('.gear')!.parentElement!.parentElement!;

            for (const node of Array.from(bridge.children)) {
              if (!node.querySelector('.gear') && !node.matches('path,use')) {
                node.remove();
              }
            }

            art.append(bridge);
          } else if (slug === 'semaphore-queue') {
            const press = svg
              .querySelector('#localCrank')!
              .closest('[transform*="scale(1.81)"]')!;

            press.removeAttribute('transform');
            art.id = 'queueArt';
            art.append(press);
          } else if (slug === 'schedule') {
            art.append(
              svg.querySelector('#indexWheel')!.parentElement!,
              svg.querySelector('#ratchet')!.parentElement!,
              ...svg.querySelectorAll('#nextBall,#third,#reserve')
            );
          } else if (slug === 'topology') {
            art.append(svg.querySelector('#tp-lamp-board')!);
          } else if (slug === 'tiered-cache') {
            art.append(
              ...svg.querySelectorAll(
                '#tc-tier-3,#tc-pipe-l3-orig,#tc-origin-btn'
              )
            );
          } else if (slug === 'semaphore') {
            art.id = 'holderArt';

            const bank =
              svg.querySelector('#poolNeedle')!.parentElement!.parentElement!;

            bank.querySelector('.boundaryTitle')?.parentElement?.remove();
            art.append(bank);
          } else if (slug === 'scheduler') {
            svg.querySelectorAll('[id^="permit"]').forEach((el) => el.remove());
            art.append(svg.querySelector('#boiler')!);
          } else {
            svg
              .querySelectorAll(
                '#concurrent,#quoteState,#bookingState,.callout,.notice,.proof,#lens0,#lens1,[id^="cursor"],[id^="beam"]'
              )
              .forEach((el) => el.remove());
            art.append(...svg.children);
          }

          art.setAttribute('transform', transform);
          svg.setAttribute('viewBox', '0 0 1200 630');
          svg.replaceChildren(...defs, art);
          await document.fonts.ready;
        },
        { slug: name, transform: placement }
      );

      const capture = await page.screenshot({
        clip: { x: 600, y: 0, width: 600, height: 630 },
        omitBackground: true,
      });

      await page.close();
      await sharp(capture)
        .resize(600, 630)
        .png({ palette: true, colours: 192, dither: 0 })
        .toFile(fileURLToPath(new URL(name + '.png', output)));
    })
  );
} finally {
  await browser.close();
}
