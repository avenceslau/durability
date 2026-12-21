interface Window {
  initPlate(): void;
}

(function () {
  const browser: Window = window;
  const STORAGE_KEY = 'durability-blueprint-theme';
  const EMBED_PARAMS = new URLSearchParams(window.location.search);
  const IS_EMBED = EMBED_PARAMS.get('embed') === '1';

  if (IS_EMBED) {
    document.documentElement.dataset.embed = 'true';
  }

  // Autoplay pauses use real time even when the drawing runs on a slower clock.
  const wallTime = performance.now.bind(performance);
  const rawSetTimeout = browser.setTimeout.bind(browser);
  const rawClearTimeout = browser.clearTimeout.bind(browser);
  const rawSetInterval = browser.setInterval.bind(browser);
  const requestFrame = window.requestAnimationFrame.bind(window);

  const SLOW_FACTOR = 2.5;
  const INTERVAL_SLOW_FACTOR = 1.4;
  const pageTimeouts = new Set<number>();
  const pageIntervals = new Set<number>();
  const pageFrames = new Set<number>();
  const startMs = wallTime();
  const scaledNow = () => startMs + (wallTime() - startMs) / SLOW_FACTOR;

  performance.now = scaledNow;
  window.requestAnimationFrame = function (callback) {
    const id = requestFrame(() => {
      pageFrames.delete(id);
      callback(scaledNow());
    });

    pageFrames.add(id);

    return id;
  };

  function scaledDelayMs(milliseconds: number | undefined, factor: number) {
    if (milliseconds === undefined || milliseconds <= 0) {
      return milliseconds;
    }

    return Math.round(milliseconds * factor);
  }

  browser.setTimeout = function (callback, milliseconds, ...args) {
    const delayMs = scaledDelayMs(milliseconds, SLOW_FACTOR);

    if (!(callback instanceof Function)) {
      return rawSetTimeout(callback, delayMs, ...args);
    }

    const id = rawSetTimeout(() => {
      pageTimeouts.delete(id);

      return callback.apply(window, args);
    }, delayMs);

    pageTimeouts.add(id);

    return id;
  };

  browser.setInterval = function (callback, milliseconds, ...args) {
    const delayMs = scaledDelayMs(milliseconds, INTERVAL_SLOW_FACTOR);
    const id = rawSetInterval(callback, delayMs, ...args);
    pageIntervals.add(id);

    return id;
  };

  function cancelPageTimers() {
    pageTimeouts.forEach((id) => rawClearTimeout(id));
    pageIntervals.forEach((id) => clearInterval(id));
    pageFrames.forEach((id) => cancelAnimationFrame(id));
    pageTimeouts.clear();
    pageIntervals.clear();
    pageFrames.clear();
  }

  const diagram = document.querySelector<HTMLElement>('.detail-diagram-wrap')!;
  const pristineHtml = diagram.innerHTML;

  function applyTheme(mode: string, atomic: boolean) {
    const isCyanotype = mode === 'cyanotype';

    if (atomic) {
      document.documentElement.classList.add('theme-switching');
    }

    document.documentElement.classList.toggle('cyanotype', isCyanotype);
    document.body.classList.toggle('cyanotype', isCyanotype);
    document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
      button.setAttribute('aria-pressed', String(isCyanotype));
      button.setAttribute(
        'aria-label',
        isCyanotype
          ? 'Switch to Paper mode'
          : 'Switch to Inverse Cyanotype mode'
      );
      button.removeAttribute('title');
    });

    if (atomic) {
      void document.documentElement.offsetHeight;
      document.documentElement.classList.remove('theme-switching');
    }
  }

  function notifyParent(
    payload:
      | { type: 'blueprint-nav'; direction: number }
      | { type: 'blueprint-close' }
      | { type: 'blueprint-open'; slug: string }
  ) {
    if (!IS_EMBED || window.parent === window) {
      return;
    }

    window.parent.postMessage(payload, window.location.origin);
  }

  function resolveInitialTheme() {
    const requestedTheme = EMBED_PARAMS.get('theme');

    if (requestedTheme === 'cyanotype' || requestedTheme === 'paper') {
      return requestedTheme;
    }

    try {
      const saved = localStorage.getItem(STORAGE_KEY);

      if (saved === 'cyanotype' || saved === 'paper') {
        return saved;
      }
    } catch (error) {
      console.debug('Blueprint theme storage unavailable', error);
    }

    return matchMedia('(prefers-color-scheme: dark)').matches
      ? 'cyanotype'
      : 'paper';
  }

  function toggleBlueprintTheme() {
    const next = document.documentElement.classList.contains('cyanotype')
      ? 'paper'
      : 'cyanotype';

    if (!IS_EMBED) {
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch (error) {
        console.debug('Could not save blueprint theme', error);
      }
    }

    applyTheme(next, true);
  }

  function initThemeControls() {
    applyTheme(resolveInitialTheme(), false);
    document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
      button.addEventListener('click', toggleBlueprintTheme);
    });
  }

  const scenarioDelayMs = 8000;
  const initialDelayMs = 900;
  const resumeDelayMs = 1400;
  const readingPauseMs = 1350;
  const motionPauseMs = 480;

  function scenarioControls() {
    const toggle = diagram.querySelector<HTMLButtonElement>(
      '[data-autoplay-toggle]'
    )!;

    const step = diagram.querySelector('[data-autoplay-step]')!;
    const controls = diagram.querySelector('.plate-controls')!;
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', 'Scenarios');
    const buttons = [...controls.querySelectorAll('button')];

    const sequence = diagram.dataset.autoplaySeq!.split(',').map((id) => {
      const button = document.getElementById(id.trim());

      if (!(button instanceof HTMLButtonElement)) {
        throw new Error(`Missing blueprint scenario button: ${id}`);
      }

      return button;
    });

    for (const button of buttons) {
      button.classList.remove('primary');
    }

    function render(
      playing: boolean,
      active: HTMLButtonElement | null,
      index: number
    ) {
      toggle.textContent = playing ? 'Autoplay: ON' : 'Autoplay: PAUSED';
      toggle.setAttribute('aria-pressed', String(playing));
      toggle.classList.toggle('is-active', playing);
      step.textContent = `SCENARIO ${index + 1} / ${sequence.length}`;
      step.classList.toggle('is-hidden', !active);

      for (const button of buttons) {
        button.classList.toggle('is-playing', button === active);

        if (button === active) {
          button.setAttribute('aria-current', 'true');
        } else {
          button.removeAttribute('aria-current');
        }
      }
    }

    return { toggle, sequence, buttons, render };
  }

  function initAutoplayDirector(startPaused: boolean) {
    const { toggle, sequence, buttons, render } = scenarioControls();

    const reducedMotion = matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;

    let playing = !reducedMotion && !startPaused;
    let nextIndex = 0;
    let timer: number | undefined;
    let currentMotion: Promise<unknown> | null = null;
    let isAutoplayClick = false;

    function scheduleNext(delayMs: number) {
      rawClearTimeout(timer);

      if (playing && !document.hidden) {
        timer = rawSetTimeout(playNext, delayMs);
      }
    }

    async function playNext() {
      const button = sequence[nextIndex];
      render(true, button, nextIndex);
      nextIndex = (nextIndex + 1) % sequence.length;
      let motion: unknown;
      isAutoplayClick = true;

      try {
        if (button.onclick) {
          motion = button.onclick(new PointerEvent('click'));
        } else {
          button.click();
        }
      } finally {
        isAutoplayClick = false;
      }

      if (!(motion instanceof Promise)) {
        scheduleNext(scenarioDelayMs);

        return;
      }

      currentMotion = motion;
      await motion;

      if (motion === currentMotion) {
        currentMotion = null;
        scheduleNext(reducedMotion ? readingPauseMs : motionPauseMs);
      }
    }

    function pause(button: HTMLButtonElement | null = null) {
      playing = false;
      rawClearTimeout(timer);
      currentMotion = null;
      const index = button ? sequence.indexOf(button) : -1;

      if (index >= 0) {
        nextIndex = (index + 1) % sequence.length;
      }

      render(
        false,
        button,
        index < 0 && button ? buttons.indexOf(button) : index
      );
    }

    function togglePlayback() {
      if (playing) {
        pause();

        return;
      }

      playing = true;
      playNext();
    }

    function handleManualClick(event: MouseEvent) {
      if (isAutoplayClick || !(event.target instanceof Element)) {
        return;
      }

      const button = event.target.closest<HTMLButtonElement>(
        '.plate-controls button'
      );

      if (button || event.target.closest('.pn-clickable, .bp-click-pill')) {
        pause(button);
      }
    }

    function onVisibility() {
      if (!currentMotion) {
        scheduleNext(resumeDelayMs);
      }
    }

    toggle.addEventListener('click', togglePlayback);
    diagram.addEventListener('click', handleManualClick, true);
    document.addEventListener('visibilitychange', onVisibility);
    render(playing, null, 0);
    scheduleNext(initialDelayMs);

    return () => {
      playing = false;
      rawClearTimeout(timer);
      diagram.removeEventListener('click', handleManualClick, true);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  let destroyDirector: (() => void) | null = null;

  function addPlateButton(
    parent: Element,
    className: string,
    onClick: () => void
  ) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.addEventListener('click', onClick);
    parent.appendChild(button);

    return button;
  }

  function mountPlate(startPaused: boolean) {
    window.initPlate();
    diagram
      .querySelector('.plate-head .live-note')
      ?.setAttribute('role', 'status');
    destroyDirector = initAutoplayDirector(startPaused);

    const bar = diagram.querySelector('.autoplay-bar')!;
    const reset = addPlateButton(bar, 'btn ghost reset-btn', resetPlate);
    reset.setAttribute('data-plate-reset', '');
    reset.setAttribute('aria-label', 'Reset diagram to its idle state');
    reset.textContent = '↺ Reset';

    mountExpandControls(bar);
  }

  function mountExpandControls(bar: Element) {
    const expand = addPlateButton(bar, 'btn ghost expand-btn', () =>
      setExpanded(!plateExpanded)
    );

    expand.setAttribute('data-plate-expand', '');

    const plate = diagram.querySelector('.plate')!;
    const hint = addPlateButton(plate, 'expand-hint', () => setExpanded(true));
    hint.textContent = '⤢ Tap to expand';
    syncExpandUi();
    initSvgGrid();
  }

  function resetPlate() {
    if (destroyDirector) {
      destroyDirector();
    }

    cancelPageTimers();
    diagram.innerHTML = pristineHtml;
    mountPlate(true);
    diagram
      .querySelector<HTMLButtonElement>('[data-plate-reset]')!
      .focus({ preventScroll: true });
  }

  const narrowScreen = matchMedia('(max-width: 900px)');
  let plateExpanded = false;

  function syncExpandUi() {
    const plate = diagram.querySelector('.plate');

    if (plate) {
      plate.classList.toggle('is-expanded', plateExpanded);
    }

    document.documentElement.classList.toggle('plate-open', plateExpanded);
    document.querySelectorAll('[data-plate-expand]').forEach((button) => {
      button.textContent = plateExpanded ? '✕ Close' : '⤢ Expand';
      button.setAttribute('aria-pressed', String(plateExpanded));
      button.setAttribute(
        'aria-label',
        plateExpanded
          ? 'Close full-screen diagram'
          : 'Expand diagram to full screen'
      );
    });
  }

  async function setExpanded(on: boolean) {
    if (on === plateExpanded) {
      return;
    }

    plateExpanded = on;
    syncExpandUi();

    // Where the platform allows it (Android/Chrome), go truly full-screen + landscape;
    // otherwise the CSS rotates the plate to fill a portrait phone.
    try {
      if (
        on &&
        !IS_EMBED &&
        document.documentElement.requestFullscreen &&
        !document.fullscreenElement &&
        narrowScreen.matches
      ) {
        await document.documentElement.requestFullscreen({
          navigationUI: 'hide',
        });
        await screen.orientation?.lock?.('landscape');
      } else if (!on && document.fullscreenElement && document.exitFullscreen) {
        screen.orientation?.unlock?.();
        await document.exitFullscreen();
      }
    } catch (error) {
      console.debug('Using CSS full-screen layout', error);
    }
  }

  function initExpandMode() {
    // On a phone the inline diagram is too small to hit targets, so a tap on it opens the big view
    // (document-level capture runs before the autoplay director's listener on the wrap)
    document.addEventListener(
      'click',
      (event) => {
        if (
          plateExpanded ||
          !narrowScreen.matches ||
          event.detail === 0 ||
          !(event.target instanceof Element)
        ) {
          return;
        }

        const svg = event.target.closest('.detail-diagram-wrap .plate > svg');

        if (
          !svg ||
          event.target.closest('a, [data-timeline] [role="button"]')
        ) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        setExpanded(true);
      },
      true
    );
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && plateExpanded) {
        event.preventDefault();
        setExpanded(false);
      }
    });
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && plateExpanded) {
        plateExpanded = false;
        syncExpandUi();
      }
    });
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function navigateBlueprint(event: KeyboardEvent) {
    const direction = event.key === 'ArrowLeft' ? -1 : 1;

    if (IS_EMBED) {
      event.preventDefault();
      notifyParent({ type: 'blueprint-nav', direction });

      return;
    }

    const { prevHref, nextHref } = document.documentElement.dataset;
    const href = direction < 0 ? prevHref : nextHref;

    if (href) {
      window.location.href = href;
    }
  }

  function initKeyboardShortcuts() {
    document.addEventListener('keydown', (event) => {
      if (
        !(event.target instanceof Element) ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }

      if (
        event.target.matches('svg [role="button"]') &&
        (event.key === 'Enter' || event.key === ' ')
      ) {
        event.preventDefault();
        event.target.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        return;
      }

      if (
        event.target.matches('input, textarea, select') ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }

      if (event.key === 'Escape' && IS_EMBED && !plateExpanded) {
        event.preventDefault();
        notifyParent({ type: 'blueprint-close' });

        return;
      }

      if (event.key === 'i' || event.key === 'I') {
        toggleBlueprintTheme();

        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        navigateBlueprint(event);

        return;
      }

      if (event.code === 'Space' || event.key === ' ') {
        if (event.target.matches('button, a')) {
          return;
        }

        event.preventDefault();
        diagram
          .querySelector<HTMLButtonElement>('[data-autoplay-toggle]')!
          .click();
      }
    });
  }

  // Keep the dots in SVG units so they scale with the drawing. On small screens
  // skip alternate dots to prevent the grid from becoming a solid tint.
  const minPitchPx = 4.5;
  const defaultPitch = 8;
  const radiusDecimalPlaces = 3;
  let gridObserver: ResizeObserver | null = null;

  function initSvgGrid() {
    gridObserver?.disconnect();

    const svg = document.querySelector<SVGSVGElement>(
      '.detail-diagram-wrap .plate > svg[data-grid]'
    );

    if (!svg) {
      return;
    }

    const plate = svg.parentElement!;
    plate.classList.add('has-svg-grid');
    const pitch = Number(svg.dataset.grid) || defaultPitch;
    let defs = svg.querySelector(':scope > defs');

    if (!defs) {
      defs = document.createElementNS(SVG_NS, 'defs');
      svg.prepend(defs);
    }

    let pattern = svg.querySelector('#bp-grid-pat');

    if (!pattern) {
      pattern = document.createElementNS(SVG_NS, 'pattern');
      pattern.id = 'bp-grid-pat';
      pattern.setAttribute('patternUnits', 'userSpaceOnUse');
      pattern.appendChild(document.createElementNS(SVG_NS, 'circle'));
      defs.appendChild(pattern);
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('class', 'bp-grid-field');
      const gridMarginSvgUnits = 4000;

      const gridSpan =
        2 * gridMarginSvgUnits +
        Math.max(svg.viewBox.baseVal.width, svg.viewBox.baseVal.height);

      rect.setAttribute('x', String(-gridMarginSvgUnits));
      rect.setAttribute('y', String(-gridMarginSvgUnits));
      rect.setAttribute('width', String(gridSpan));
      rect.setAttribute('height', String(gridSpan));
      rect.setAttribute('fill', 'url(#bp-grid-pat)');
      rect.setAttribute('pointer-events', 'none');
      defs.after(rect);
    }

    const dot = pattern.querySelector('circle')!;
    const viewBox = svg.viewBox.baseVal;

    const fit = (width: number, height: number) => {
      if (!width || !height || !viewBox.width) {
        return;
      }

      const scale = Math.min(width / viewBox.width, height / viewBox.height);
      const step = pitch * scale >= minPitchPx ? pitch : pitch * 2;
      const half = step / 2;
      pattern.setAttribute('x', String(-half));
      pattern.setAttribute('y', String(-half));
      pattern.setAttribute('width', String(step));
      pattern.setAttribute('height', String(step));
      dot.setAttribute('cx', String(half));
      dot.setAttribute('cy', String(half));
      dot.setAttribute('r', (1 / scale).toFixed(radiusDecimalPlaces));
      svg.setAttribute('data-grid-step', String(step));
    };

    gridObserver = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      fit(width, height);
    });
    gridObserver.observe(svg);
    fit(svg.clientWidth, svg.clientHeight);
  }

  function boot() {
    initThemeControls();

    if (IS_EMBED) {
      for (const link of diagram.querySelectorAll<HTMLAnchorElement>(
        'a[data-blueprint]'
      )) {
        link.addEventListener('click', (event) => {
          event.preventDefault();
          notifyParent({
            type: 'blueprint-open',
            slug: link.dataset.blueprint!,
          });
        });
      }
    }

    if (diagram.hasAttribute('data-timeline')) {
      mountExpandControls(diagram.querySelector('.autoplay-bar')!);
    } else {
      mountPlate(false);
    }

    initKeyboardShortcuts();
    initExpandMode();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
