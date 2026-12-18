(function () {
  const STORAGE_KEY = 'durability-blueprint-theme';
  const EMBED_PARAMS = new URLSearchParams(window.location.search);
  const IS_EMBED = EMBED_PARAMS.get('embed') === '1';
  if (IS_EMBED) {
    document.documentElement.dataset.embed = 'true';
  }

  // Preserve real wall-clock primitives for UI controls & uniform Autoplay cadence
  const wallTime = performance.now.bind(performance);
  const rawSetTimeout = window.setTimeout.bind(window);
  const rawClearTimeout = window.clearTimeout.bind(window);
  const rawSetInterval = window.setInterval.bind(window);
  const requestFrame = window.requestAnimationFrame.bind(window);

  const SLOW_FACTOR = 2.5;
  const INTERVAL_SLOW_FACTOR = 1.4;
  const pageTimeouts = new Set();
  const pageIntervals = new Set();
  const pageFrames = new Set();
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

  function scaledDelayMs(milliseconds, factor) {
    if (typeof milliseconds !== 'number' || milliseconds <= 0) {
      return milliseconds;
    }

    return Math.round(milliseconds * factor);
  }

  window.setTimeout = function (callback, milliseconds, ...args) {
    const delayMs = scaledDelayMs(milliseconds, SLOW_FACTOR);
    if (typeof callback !== 'function') {
      return rawSetTimeout(callback, delayMs, ...args);
    }
    const id = rawSetTimeout(
      function () {
        pageTimeouts.delete(id);
        return callback.apply(this, arguments);
      },
      delayMs,
      ...args
    );
    pageTimeouts.add(id);
    return id;
  };
  window.setInterval = function (callback, milliseconds, ...args) {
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

  const diagram = document.querySelector('.detail-diagram-wrap');
  const pristineHtml = diagram.innerHTML;

  function applyTheme(mode, atomic) {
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

  function notifyParent(payload) {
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
    const toggle = diagram.querySelector('[data-autoplay-toggle]');
    const step = diagram.querySelector('[data-autoplay-step]');
    const controls = diagram.querySelector('.plate-controls');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', 'Scenarios');
    const buttons = [...controls.querySelectorAll('button')];
    const sequence = diagram.dataset.autoplaySeq
      .split(',')
      .map((id) => document.getElementById(id.trim()));
    for (const button of buttons) {
      button.classList.remove('primary');
    }

    function render(playing, active, index) {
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

  function initAutoplayDirector(startPaused) {
    const { toggle, sequence, buttons, render } = scenarioControls();
    const reducedMotion = matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;
    let playing = !reducedMotion && !startPaused;
    let nextIndex = 0;
    let timer;
    let currentMotion;
    let isAutoplayClick = false;

    function scheduleNext(delayMs) {
      rawClearTimeout(timer);
      if (playing && !document.hidden) {
        timer = rawSetTimeout(playNext, delayMs);
      }
    }

    function playNext() {
      const button = sequence[nextIndex];
      render(true, button, nextIndex);
      nextIndex = (nextIndex + 1) % sequence.length;
      let motion;
      isAutoplayClick = true;
      try {
        if (button.onclick) {
          motion = button.onclick(new MouseEvent('click'));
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
      motion.then(() => {
        if (motion === currentMotion) {
          currentMotion = null;
          scheduleNext(reducedMotion ? readingPauseMs : motionPauseMs);
        }
      });
    }

    function pause(button = null) {
      playing = false;
      rawClearTimeout(timer);
      currentMotion = null;
      const index = sequence.indexOf(button);
      if (index >= 0) {
        nextIndex = (index + 1) % sequence.length;
      }
      render(false, button, index < 0 ? buttons.indexOf(button) : index);
    }

    function togglePlayback() {
      if (playing) {
        pause();
        return;
      }
      playing = true;
      playNext();
    }

    function handleManualClick(event) {
      if (isAutoplayClick) {
        return;
      }

      const button = event.target.closest('.plate-controls button');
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
  let destroyDirector = null;

  function addPlateButton(parent, className, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.addEventListener('click', onClick);
    parent.appendChild(button);

    return button;
  }

  function mountPlate(startPaused) {
    window.initPlate();
    diagram
      .querySelector('.plate-head .live-note')
      ?.setAttribute('role', 'status');
    destroyDirector = initAutoplayDirector(startPaused);

    const bar = diagram.querySelector('.autoplay-bar');
    const reset = addPlateButton(bar, 'btn ghost reset-btn', resetPlate);
    reset.setAttribute('data-plate-reset', '');
    reset.setAttribute('aria-label', 'Reset diagram to its idle state');
    reset.textContent = '↺ Reset';

    const expand = addPlateButton(bar, 'btn ghost expand-btn', () =>
      setExpanded(!plateExpanded)
    );
    expand.setAttribute('data-plate-expand', '');

    const plate = diagram.querySelector('.plate');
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
    diagram.querySelector('[data-plate-reset]').focus({ preventScroll: true });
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

  async function setExpanded(on) {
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
        if (plateExpanded || !narrowScreen.matches || event.detail === 0) {
          return;
        }
        const svg = event.target.closest('.detail-diagram-wrap .plate > svg');
        if (!svg) {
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
  const activeCapsuleCancels = new WeakMap();

  function getCancelList(svg) {
    let list = activeCapsuleCancels.get(svg);
    if (!list) {
      list = [];
      activeCapsuleCancels.set(svg, list);
    }
    return list;
  }

  const minCapsuleWidthSvgUnits = 26;
  const characterWidth = 5.6;
  const cornerRadius = 3;
  const textBaseline = 0.3;
  const horizontalPadding = 12;
  const capsuleHeight = 15;
  const defaultGlideMs = 700;
  const defaultBadgeMs = 900;

  function makeCapsule(label, tone) {
    const capsule = document.createElementNS(SVG_NS, 'g');
    const toneClass =
      tone === 'ok' ? ' bp-cap-ok' : tone === 'warn' ? ' bp-cap-warn' : '';
    capsule.setAttribute('class', 'bp-capsule' + toneClass);
    capsule.setAttribute('data-bp-transient', 'true');
    const caption = String(label || '');
    const width = Math.max(
      minCapsuleWidthSvgUnits,
      Math.round(caption.length * characterWidth + horizontalPadding)
    );
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('class', 'bp-cap-bg');
    rect.setAttribute('x', String(-width / 2));
    rect.setAttribute('y', String(-capsuleHeight / 2));
    rect.setAttribute('width', String(width));
    rect.setAttribute('height', String(capsuleHeight));
    rect.setAttribute('rx', cornerRadius);
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('class', 'bp-cap-txt');
    text.setAttribute('x', '0');
    text.setAttribute('y', textBaseline);
    text.textContent = caption;
    capsule.appendChild(rect);
    capsule.appendChild(text);
    return capsule;
  }

  function clearCapsules(svg) {
    if (!svg) {
      return;
    }
    const list = activeCapsuleCancels.get(svg);
    if (list) {
      while (list.length) {
        const cancel = list.pop();
        cancel();
      }
    }
    svg
      .querySelectorAll('[data-bp-transient="true"]')
      .forEach((node) => node.remove());
  }

  function placeCapsule(capsule, x, y) {
    capsule.setAttribute(
      'transform',
      `translate(${Number(x).toFixed(1)},${Number(y).toFixed(1)})`
    );
  }

  function measureRoute(pathOrPoints) {
    if (!Array.isArray(pathOrPoints)) {
      const totalLength = pathOrPoints.getTotalLength();
      return (fraction) =>
        pathOrPoints.getPointAtLength(
          Math.max(0, Math.min(1, fraction)) * totalLength
        );
    }

    const points = pathOrPoints;
    const lengths = [];
    let totalLength = 0;
    for (let index = 1; index < points.length; index++) {
      const distance = Math.hypot(
        points[index][0] - points[index - 1][0],
        points[index][1] - points[index - 1][1]
      );
      lengths.push(distance);
      totalLength += distance;
    }
    totalLength = totalLength || 1;
    return (fraction) => {
      let target = Math.max(0, Math.min(1, fraction)) * totalLength;
      for (let index = 0; index < lengths.length; index++) {
        if (target <= lengths[index] || index === lengths.length - 1) {
          const segmentProgress =
            lengths[index] > 0 ? target / lengths[index] : 0;
          return {
            x:
              points[index][0] +
              (points[index + 1][0] - points[index][0]) * segmentProgress,
            y:
              points[index][1] +
              (points[index + 1][1] - points[index][1]) * segmentProgress,
          };
        }
        target -= lengths[index];
      }
      return { x: points[0][0], y: points[0][1] };
    };
  }

  function glideCapsule(svg, pathOrPoints, options = {}) {
    const durationMs = options.duration ?? defaultGlideMs;
    const delayMs = options.delay ?? 0;
    const reverse = !!options.reverse;
    const holdMs = options.holdMs ?? 0;
    const keep = !!options.keep;
    const capsule = makeCapsule(options.label || '', options.tone || 'ink');
    capsule.setAttribute('opacity', '0');

    const parent = options.parent || svg;
    if (options.insertBefore && options.insertBefore.parentNode === parent) {
      parent.insertBefore(capsule, options.insertBefore);
    } else {
      parent.appendChild(capsule);
    }

    const pointAt = measureRoute(pathOrPoints);

    let cancelled = false;
    let frameId = null;
    let delayTimer = null;
    let holdTimer = null;

    const cancel = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      if (frameId != null) {
        cancelAnimationFrame(frameId);
      }
      if (delayTimer != null) {
        clearTimeout(delayTimer);
      }
      if (holdTimer != null) {
        clearTimeout(holdTimer);
      }
      capsule.remove();
    };
    getCancelList(svg).push(cancel);

    const startRun = () => {
      if (cancelled) {
        return;
      }
      const glideStartMs = performance.now();
      const first = pointAt(reverse ? 1 : 0);
      placeCapsule(capsule, first.x, first.y);
      capsule.setAttribute('opacity', '1');

      const tick = (now) => {
        if (cancelled) {
          return;
        }
        const progress = Math.min(
          1,
          Math.max(0, (now - glideStartMs) / durationMs)
        );
        const midpoint = 0.5;
        const distanceToEnd = Math.min(progress, 1 - progress);
        const easedDistance = (distanceToEnd * distanceToEnd) / midpoint;
        const eased = progress < midpoint ? easedDistance : 1 - easedDistance;
        const fraction = reverse ? 1 - eased : eased;
        const point = pointAt(fraction);
        placeCapsule(capsule, point.x, point.y);
        options.onStep?.(progress, point, capsule);
        if (progress < 1) {
          frameId = requestAnimationFrame(tick);
          return;
        }
        options.onDone?.(capsule);
        if (keep || cancelled) {
          return;
        }
        if (holdMs > 0) {
          holdTimer = setTimeout(() => capsule.remove(), holdMs);
        } else {
          capsule.remove();
        }
      };
      frameId = requestAnimationFrame(tick);
    };

    if (delayMs > 0) {
      delayTimer = setTimeout(startRun, delayMs);
    } else {
      startRun();
    }
    return cancel;
  }

  function flashBadge(svg, x, y, label, tone, durationMs, options = {}) {
    const capsule = makeCapsule(label, tone || 'warn');
    placeCapsule(capsule, x, y);
    const parent = options.parent || svg;
    parent.appendChild(capsule);
    let cancelled = false;
    const timer = setTimeout(
      () => capsule.remove(),
      durationMs || defaultBadgeMs
    );
    const cancel = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      clearTimeout(timer);
      capsule.remove();
    };
    getCancelList(svg).push(cancel);
    return cancel;
  }

  window.__bp = {
    glideCapsule,
    flashBadge,
    clearCapsules,
  };

  function navigateBlueprint(event) {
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
        event.target.isContentEditable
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
        diagram.querySelector('[data-autoplay-toggle]').click();
      }
    });
  }

  // Keep the dots in SVG units so they scale with the drawing. On small screens
  // skip alternate dots to prevent the grid from becoming a solid tint.
  const minPitchPx = 4.5;
  const defaultPitch = 8;
  const radiusDecimalPlaces = 3;
  let gridObserver = null;

  function initSvgGrid() {
    gridObserver?.disconnect();
    const svg = document.querySelector(
      '.detail-diagram-wrap .plate > svg[data-grid]'
    );
    if (!svg) {
      return;
    }
    const plate = svg.parentElement;
    plate.classList.add('has-svg-grid');
    const pitch = +svg.getAttribute('data-grid') || defaultPitch;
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
      rect.setAttribute('x', -gridMarginSvgUnits);
      rect.setAttribute('y', -gridMarginSvgUnits);
      rect.setAttribute('width', gridSpan);
      rect.setAttribute('height', gridSpan);
      rect.setAttribute('fill', 'url(#bp-grid-pat)');
      rect.setAttribute('pointer-events', 'none');
      defs.after(rect);
    }
    const dot = pattern.firstChild;
    const viewBox = svg.viewBox.baseVal;
    function fit(width, height) {
      if (!width || !height || !viewBox.width) {
        return;
      }
      const scale = Math.min(width / viewBox.width, height / viewBox.height);
      const step = pitch * scale >= minPitchPx ? pitch : pitch * 2;
      const half = step / 2;
      pattern.setAttribute('x', -half);
      pattern.setAttribute('y', -half);
      pattern.setAttribute('width', step);
      pattern.setAttribute('height', step);
      dot.setAttribute('cx', half);
      dot.setAttribute('cy', half);
      dot.setAttribute('r', (1 / scale).toFixed(radiusDecimalPlaces));
      svg.setAttribute('data-grid-step', step);
    }
    gridObserver = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      fit(width, height);
    });
    gridObserver.observe(svg);
    fit(svg.clientWidth, svg.clientHeight);
  }

  function boot() {
    initThemeControls();
    mountPlate(false);
    initKeyboardShortcuts();
    initExpandMode();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
