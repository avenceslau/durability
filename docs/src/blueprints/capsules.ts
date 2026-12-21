interface Window {
  blueprintCapsules: ReturnType<typeof createCapsuleAnimation>;
}

window.blueprintCapsules = createCapsuleAnimation();

function createCapsuleAnimation() {
  type Route = SVGGeometryElement | [number, number][];

  type Position = { x: number; y: number };

  type Tone = 'ok' | 'warn' | 'ink';

  type GlideOptions = {
    label?: string;
    tone?: Tone;
    parent?: SVGElement;
    insertBefore?: SVGElement;
    duration?: number;
    delay?: number;
    reverse?: boolean;
    holdMs?: number;
    keep?: boolean;
    onStep?: (
      progress: number,
      position: Position,
      capsule: SVGGElement
    ) => void;
    onDone?: (capsule: SVGGElement) => void;
  };

  const browser: Window = window;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const activeCapsuleCancels = new WeakMap<SVGSVGElement, (() => void)[]>();

  function getCancelList(svg: SVGSVGElement) {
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

  function makeCapsule(label: string, tone: Tone) {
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
    rect.setAttribute('rx', String(cornerRadius));
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('class', 'bp-cap-txt');
    text.setAttribute('x', '0');
    text.setAttribute('y', String(textBaseline));
    text.textContent = caption;
    capsule.appendChild(rect);
    capsule.appendChild(text);

    return capsule;
  }

  function clearCapsules(svg: SVGSVGElement) {
    const list = activeCapsuleCancels.get(svg);

    if (list) {
      while (list.length) {
        const cancel = list.pop()!;
        cancel();
      }
    }

    svg
      .querySelectorAll('[data-bp-transient="true"]')
      .forEach((node) => node.remove());
  }

  function placeCapsule(capsule: SVGGElement, x: number, y: number) {
    capsule.setAttribute(
      'transform',
      `translate(${Number(x).toFixed(1)},${Number(y).toFixed(1)})`
    );
  }

  function measureRoute(pathOrPoints: Route): (fraction: number) => Position {
    if (!Array.isArray(pathOrPoints)) {
      const totalLength = pathOrPoints.getTotalLength();

      return (fraction) =>
        pathOrPoints.getPointAtLength(
          Math.max(0, Math.min(1, fraction)) * totalLength
        );
    }

    const points = pathOrPoints;
    const lengths: number[] = [];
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

  function glideCapsule(
    svg: SVGSVGElement,
    pathOrPoints: Route,
    options: GlideOptions = {}
  ) {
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
    let frameId: number | undefined;
    let delayTimer: number | undefined;
    let holdTimer: number | undefined;

    const cancel = () => {
      if (cancelled) {
        return;
      }

      cancelled = true;

      if (frameId !== undefined) {
        cancelAnimationFrame(frameId);
      }

      if (delayTimer !== undefined) {
        clearTimeout(delayTimer);
      }

      if (holdTimer !== undefined) {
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

      const tick = (now: number) => {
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
          holdTimer = browser.setTimeout(() => capsule.remove(), holdMs);
        } else {
          capsule.remove();
        }
      };

      frameId = requestAnimationFrame(tick);
    };

    if (delayMs > 0) {
      delayTimer = browser.setTimeout(startRun, delayMs);
    } else {
      startRun();
    }

    return cancel;
  }

  function flashBadge(
    svg: SVGSVGElement,
    x: number,
    y: number,
    label: string,
    tone: Tone,
    durationMs: number,
    options: { parent?: SVGElement } = {}
  ) {
    const capsule = makeCapsule(label, tone || 'warn');
    placeCapsule(capsule, x, y);
    const parent = options.parent || svg;
    parent.appendChild(capsule);
    let cancelled = false;

    const timer = browser.setTimeout(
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

  return {
    glideCapsule,
    flashBadge,
    clearCapsules,
  };
}
