function initOperations() {
  const svg = document.querySelector<SVGSVGElement>('#op-big-svg')!;
  const parameters = new URLSearchParams(location.search);
  // Capture real frame timestamps before the shared blueprint runtime scales its clock.
  const requestFrame = window.requestAnimationFrame.bind(window);

  const memoStages = [
    [
      0,
      'Claim',
      'Order #42 starts its first attempt.',
      'Pressure builds on the left. Neither step has a saved result.',
    ],
    [
      2.7,
      'Quote',
      'Calculate the shipping quote.',
      'The quote piston lifts once. The $8 result still belongs to this worker.',
    ],
    [
      5.3,
      'Save $8',
      'Save the quote before booking.',
      'The $8 memo seals and turns the inlet valve. Pressure now flows through the saved quote.',
    ],
    [
      8.6,
      'Book',
      'Request a pickup.',
      'The saved $8 quote reaches the pickup valve. Booking starts, but its receipt is not yet saved.',
    ],
    [
      11.9,
      'Power loss',
      'The worker disappears mid-booking.',
      'Pressure falls to zero. The $8 memo stays sealed and holds the inlet valve in bypass.',
    ],
    [
      15.6,
      'Restart',
      'A new attempt starts from the beginning.',
      'The next alarm finds #42 still due. Pressure returns to a valve already set for reuse.',
    ],
    [
      18.2,
      'Reuse $8',
      'Read the $8 quote without recalculating it.',
      'Follow the green bypass. The quote piston stays still, its counter at 01. The memo remains in storage.',
    ],
    [
      22.7,
      'Rebook',
      'Try booking again.',
      'No receipt was saved, so booking runs a second time. Use #42 as the external idempotency key.',
    ],
    [
      25.5,
      'Save #72',
      'Save pickup receipt #72.',
      'The second valve turns. Flow passes through both memos, but order #42 is still pending.',
    ],
    [
      28.8,
      'Power loss',
      'Both memos survive a second eviction.',
      'The worker disappears before commit. Both valves stay in bypass, but order #42 is still pending.',
    ],
    [
      31.7,
      'Restart',
      'Attempt 3 starts with both valves set.',
      'The handler starts again. Neither callback needs to run this time.',
    ],
    [
      34.3,
      'Reuse $8',
      'Reuse the quote.',
      'The first bypass delivers $8 to the pickup valve. The quote counter stays at 01.',
    ],
    [
      38,
      'Reuse #72',
      'Reuse the pickup receipt too.',
      'The second bypass carries receipt #72 past the idle pickup piston. Its counter stays at 02.',
    ],
    [
      42.6,
      'Commit',
      'Commit the shipment confirmation.',
      'The current attempt stores the result and clears both temporary memos in one transaction.',
    ],
  ] as const;

  const parallelStages = [
    [
      0,
      'Start',
      'One app can run several operations at once.',
      'This Durable Object has three jobs and enough scheduler capacity to run all three. Each line is a separate call.',
    ],
    [
      3.4,
      'Overlap',
      'Each call makes its own progress.',
      'Shipping gets a quote, invoicing totals an order, and email renders a message. The pistons run independently.',
    ],
    [
      6.8,
      'Save',
      'Each job keeps its own memos.',
      'A full chamber opens a bypass on that line only. The other jobs cannot read or clear its saved value.',
    ],
    [
      10,
      'Failure',
      'Only the invoice request fails.',
      'The invoicing service is unavailable. The $64 total stays saved during backoff. Shipping and email keep running.',
    ],
    [
      13.5,
      'Retry',
      'The invoice retries without adding up the order again.',
      'Watch the center bypass carry $64 to the issue piston. Shipping has finished, and email is still in progress.',
    ],
    [
      17.3,
      'Finish',
      'Results arrive independently.',
      'Email finishes before the invoice. The issue counter reaches 02, but the total counter stays at 01.',
    ],
    [
      21.4,
      'Results',
      'Three calls, three stored results.',
      'Each call cleared its own memos at commit. Only the invoice needed a second attempt.',
    ],
  ] as const;

  const retryAt = 13.5;
  const failureAt = 10;
  const parallelDuration = 24.8;

  const commitTime = 45.24;
  const pressureColor = 'var(--ink)';
  const storedColor = 'var(--ok)';
  const warningColor = 'var(--warn)';
  const paper = 'var(--paper)';
  const darkInk = 'var(--ink-strong)';
  const mint = 'var(--ok-tint)';
  const framesPerSecond = 60;

  const parts = new Map(
    Array.from(svg.querySelectorAll<SVGElement>('[id]'), (component) => [
      component.id,
      component,
    ])
  );

  function part(id: string) {
    const node = parts.get(id);

    if (!node) {
      throw new Error(`Missing hydraulic part: ${id}`);
    }

    return node;
  }

  function attr(id: string, name: string, value: string | number) {
    const node = part(id);
    const formatted = String(value);

    if (node.getAttribute(name) !== formatted) {
      node.setAttribute(name, formatted);
    }
  }

  function show(id: string, label: string) {
    const node = part(id);

    if (node.textContent !== label) {
      node.textContent = label;
    }
  }

  function clamp(fraction: number) {
    return Math.max(0, Math.min(fraction, 1));
  }

  function smooth(fraction: number) {
    const amount = clamp(fraction);

    return amount * amount * (3 - 2 * amount);
  }

  function progress(time: number, start: number, end: number) {
    return smooth((time - start) / (end - start));
  }

  function interval(time: number, start: number, end: number, fade: number) {
    return (
      progress(time, start, start + fade) - progress(time, end, end + fade)
    );
  }

  const tubes = Object.fromEntries(
    Array.from(svg.querySelectorAll<SVGGElement>('[data-pipe]'), (group) => {
      const name = group.id;
      const oil = group.querySelector<SVGPathElement>('.oil')!;
      const tracer = group.querySelector<SVGPathElement>('.tracer')!;
      const stroke = group.querySelector<SVGPathElement>('mask path')!;

      return [name, { oil, tracer, stroke, length: oil.getTotalLength() }];
    })
  );

  function fillTube(
    name: string,
    time: number,
    fraction: number,
    color = pressureColor,
    moving = true
  ) {
    const { oil, tracer, stroke, length } = tubes[name];
    const level = clamp(fraction) * length;
    const dash = `${level.toFixed(2)} ${length + 1}`;

    if (oil.dataset.front !== dash) {
      oil.dataset.front = dash;
      oil.style.strokeDasharray = dash;
      stroke.style.strokeDasharray = dash;
    }

    oil.style.stroke = color;
    tracer.style.display = level > 1 && moving ? '' : 'none';

    if (moving && level > 1) {
      tracer.style.strokeDashoffset = String(-time * 52);
    }
  }

  function spring(
    centerX: number,
    top: number,
    bottom: number,
    turns: number,
    radius: number
  ) {
    const pitch = (bottom - top) / turns;

    return `M${centerX} ${top}L${centerX + radius} ${top}${`l${-2 * radius} ${pitch / 2} ${2 * radius} ${pitch / 2}`.repeat(turns)}H${centerX}`;
  }

  function strokeHeight(
    time: number,
    start: number,
    returnAt: number,
    fallTime: number
  ) {
    const lift = progress(time, start, start + 1.24);
    const cushion = interval(time, start + 0.88, start + 1.22, 0.23) * 0.028;
    const drop = progress(time, returnAt, returnAt + fallTime);

    return lift + cushion - drop;
  }

  function drawCylinder(
    name: string,
    stroke: number,
    rotations: number,
    callbackValue: string
  ) {
    const lift = stroke * 61;
    const surface = 220 - lift;
    attr(`${name}Head`, 'transform', `translate(0 ${-lift})`);
    attr(`${name}Oil`, 'y', surface);
    attr(`${name}Oil`, 'height', 224 - surface);
    attr(`${name}Oil`, 'opacity', clamp(stroke * 7));
    attr(`${name}Glint`, 'd', `M-43 ${surface + 1}V222M-38 ${surface + 1}V222`);
    attr(
      `${name}Springs`,
      'd',
      spring(-32, 96, 195 - lift, 10, 12) + spring(32, 96, 195 - lift, 10, 12)
    );
    attr(`${name}Digits`, 'transform', `translate(0 ${-21 * rotations})`);
    show(`${name}Work`, callbackValue);
  }

  function setValve(name: string, travel: number) {
    const angle = 74 - 50 * travel;
    const radians = (angle * Math.PI) / 180;
    const pinX = (name === 'quote' ? 177 : 530) + 52 * Math.cos(radians);
    const pinY = 273 + 52 * Math.sin(radians);
    const routed = travel > 0.5;
    const color = routed ? storedColor : pressureColor;
    attr(`${name}Crank`, 'transform', `rotate(${angle})`);
    attr(`${name}Linkage`, 'transform', `translate(0 ${pinY})`);
    attr(`${name}Pin`, 'x', pinX);
    attr(`${name}FloatRod`, 'transform', `translate(0 ${pinY + 77 - 390})`);
    part(`${name}Bar`).style.stroke = color;
    part(`${name}Bar`).style.fill = routed ? mint : paper;
    part(`${name}Float`).style.fill = color;
    attr(`${name}Stop`, 'transform', `rotate(${-90 * travel})`);
    const turn = (travel * Math.PI) / 2;
    const outletX = 21 * Math.cos(turn);
    const outletY = 21 * Math.sin(turn);
    const inlet = name === 'quote' ? 'M0 -23V-7' : 'M-23 0H-7';
    attr(
      `${name}Bore`,
      'd',
      `${inlet}Q0 0 ${outletX * 0.36} ${outletY * 0.36}L${outletX} ${outletY}`
    );
    attr(`${name}Arrow`, 'transform', `rotate(${90 * travel})`);
    part(`${name}Bore`).style.stroke = color;
    part(`${name}Stop`).style.stroke = color;
    part(`${name}State`).style.fill = color;
    show(`${name}State`, routed ? '↓ SKIP' : '→ RUN');
  }

  function drawMemo(
    name: string,
    time: number,
    start: number,
    receipt: string
  ) {
    const open =
      progress(time, start + 0.14, start + 0.47) -
      progress(time, start + 1.64, start + 1.96);

    const bounce = interval(time, start + 1.93, start + 2.03, 0.1);
    const ballY = -5 + open * 12 + 1.35 * bounce;

    const filled =
      progress(time, start + 0.48, start + 1.81) -
      progress(time, commitTime, commitTime + 0.69);

    const sealTime = start + 1.94;
    const locked = time >= sealTime && time < commitTime;
    const latch = progress(time, sealTime, sealTime + 0.64);
    const release = progress(time, commitTime, commitTime + 0.69);
    setValve(name, latch - release);
    const level = 32 - 64 * filled;
    const ripple = 7 * Math.sin(Math.PI * filled) * Math.sin(time * 8);
    const surface = `M-83 ${level}q41 ${ripple} 83 0t83 0`;
    const color = locked ? storedColor : pressureColor;
    attr(`${name}Ball`, 'cy', ballY);
    attr(`${name}Core`, 'cy', ballY);
    const lockPulse = interval(time, start + 1.87, start + 2.17, 0.23);

    const readPulse =
      name === 'quote'
        ? interval(time, 19.5, 20.33, 0.4) + interval(time, 35.6, 36.43, 0.4)
        : interval(time, 39, 39.76, 0.4);

    attr(`${name}Halo`, 'opacity', 0.8 * (lockPulse + readPulse));
    attr(`${name}Shine`, 'transform', `translate(0 ${ballY})`);
    attr(`${name}Spring`, 'd', spring(0, ballY + 9, 21, 3, 7));
    part(`${name}Ball`).style.fill = locked ? mint : paper;
    part(`${name}Core`).style.fill = locked
      ? storedColor
      : open > 0.05
        ? pressureColor
        : 'var(--tint-1)';
    part(`${name}Core`).style.stroke = locked ? storedColor : pressureColor;
    part(`${name}Ball`).style.stroke = color;
    attr(`${name}Level`, 'd', `${surface}V40H-83Z`);
    attr(`${name}Surface`, 'd', surface);
    part(`${name}Level`).style.fill = locked ? mint : 'var(--tint-1)';
    part(`${name}Level`).style.stroke = color;
    part(`${name}Surface`).style.stroke = color;
    part(`${name}Value`).style.fill = locked ? storedColor : darkInk;
    part(`${name}Value`).style.stroke = locked ? mint : paper;
    attr(
      `${name}Shackle`,
      'transform',
      locked ? 'translate(0 0)' : 'translate(0 -3) rotate(-23 -3 0)'
    );
    part(`${name}Shackle`).style.stroke = color;
    part(`${name}Lock`).style.fill = locked ? storedColor : paper;
    part(`${name}Lock`).style.stroke = color;
    show(
      `${name}Value`,
      locked ? receipt : filled > 0 && time < commitTime ? 'SAVING' : 'EMPTY'
    );
  }

  function announce(
    text: string,
    color: string,
    fill: string,
    visibility: number
  ) {
    const badge = part('notice');
    const badgePlate = badge.querySelector('rect')!;
    const badgeLabel = badge.querySelector('text')!;
    attr('notice', 'opacity', visibility);

    if (badgeLabel.textContent !== text) {
      badgeLabel.textContent = text;
      badgeLabel.style.fill = color;
      badgePlate.style.stroke = color;
      badgePlate.style.fill = fill;
    }
  }

  function drawPressure(pressure: number, rebound: number) {
    const needle = pressure * 174 + rebound * 8 - 120;
    attr('needle', 'transform', `rotate(${needle})`);
    attr('sweep', 'stroke-dasharray', `${Math.max(0, pressure) * 200.4} 300`);
    show('bars', `${Math.round(pressure * 58) / 10} BAR`);
  }

  function drawResult(committed: boolean) {
    show('result', committed ? '#42  ·  $8  ·  #72' : '#42  ·  PENDING');
    part('result').style.fill = committed ? storedColor : darkInk;
    part('resultPanel').style.fill = committed ? mint : 'var(--tint-1)';
    part('resultPanel').style.stroke = committed ? storedColor : pressureColor;
  }

  function drawMemoization(time: number) {
    const firstPulse = progress(time, 0.22, 1.3) - progress(time, 11.9, 12.58);
    const third = time >= 31.7;
    const retryTime = third ? time - 16.1 : time;

    const secondPulse =
      progress(time, 15.9, 17.1) - progress(time, 28.8, 29.48);

    const thirdPulse =
      progress(time, 32, 33.2) - progress(time, commitTime, commitTime + 0.91);

    const pressure = firstPulse + secondPulse + thirdPulse;

    const rebound =
      interval(time, 1.12, 1.38, 0.2) + interval(retryTime, 16.9, 17.16, 0.2);

    drawPressure(pressure, rebound);

    const expired =
      (time >= 11.9 && time < 15.6) || (time >= 28.8 && time < 31.7);

    const off =
      interval(time, 12.32, 15.58, 0.47) + interval(time, 29.22, 31.68, 0.47);

    attr('pressureDial', 'opacity', 1 - off * 0.4);
    attr('releaseAssembly', 'opacity', 1 - off * 0.6);
    attr('quoteMechanism', 'opacity', 1 - off * 0.64);
    attr('bookingMechanism', 'opacity', 1 - off * 0.64);
    const committed = time >= commitTime;
    const reading = retryTime >= 18.2 && time < (third ? 38 : 22.7);
    const quoteReused = reading || (third && time >= 38 && !committed);
    const readingBooking = time >= 38 && !committed;
    const outlet = progress(time, 43.32, 43.94);
    const sealed = progress(time, commitTime + 0.02, commitTime + 0.68);
    attr(
      'lever',
      'transform',
      `translate(0 -115) rotate(${-58 * (outlet - sealed)})`
    );
    attr('outValve', 'transform', `rotate(${90 * (outlet - sealed)})`);
    attr('outTurn', 'opacity', interval(time, 43.86, commitTime + 0.16, 0.16));
    const firstAttempt = time < 15.6;
    const loss = firstAttempt ? 11.9 : 28.8;
    const drain = third ? sealed : progress(time, loss + 0.12, loss + 0.62);

    const quoteIn = firstAttempt
      ? progress(time, 7.67, 8.44)
      : progress(retryTime, 17.38, 19.65);

    const quoteOut = firstAttempt
      ? progress(time, 8.44, 9.23)
      : progress(retryTime, 20.56, 21.94);

    const supply = progress(time, 1.2, 2.38) - progress(time, 7.24, 7.67);

    const booking =
      progress(time, 9.23, 9.82) -
      progress(time, 12.04, 12.24) +
      progress(time, 21.94, 22.58) -
      progress(time, 27.44, 27.87);

    const quoteSave = progress(time, 5.3, 5.8) - progress(time, 7.2, 7.7);
    const bookingSave = progress(time, 25.5, 26) - progress(time, 27.4, 27.9);

    const inlet = firstAttempt
      ? progress(time, 0.78, 1.2)
      : progress(retryTime, 16.69, 17.38);

    fillTube('inlet', time, inlet - drain);
    fillTube('supply', time, supply, pressureColor, time < 5.3);
    fillTube(
      'raiseQuote',
      time,
      progress(time, 2.38, 2.7) - progress(time, 6.65, 7.12)
    );
    fillTube('quoteOut', time, quoteSave);
    fillTube('transfer', time, 0);
    const carryingQuote = firstAttempt ? time < 9.82 : time < 22.58;
    fillTube(
      'feed',
      time,
      booking,
      carryingQuote ? storedColor : pressureColor,
      time < 25.5
    );
    fillTube(
      'raiseBooking',
      time,
      progress(time, 9.82, 10.14) -
        progress(time, 11.91, 12.08) +
        progress(time, 22.58, 22.94) -
        progress(time, 26.78, 27.29)
    );
    fillTube('bookingOut', time, bookingSave);
    fillTube(
      'bypassIn',
      time,
      quoteIn - drain,
      firstAttempt || quoteIn === 1 ? storedColor : pressureColor
    );
    fillTube('bypassOut', time, quoteOut - drain, storedColor);

    const receiptIn =
      (third ? progress(time, 38, 39.12) : progress(time, 27.87, 28.28)) -
      drain;

    const receiptOut =
      (third
        ? progress(time, 39.84, 41.6)
        : progress(Math.min(time, 28.8), 28.28, 28.98)) - drain;

    const discharge = progress(time, 42.6, 43.35) - sealed;
    fillTube('bookingBypassIn', time, receiptIn, storedColor);
    fillTube('bookingBypassOut', time, receiptOut, storedColor);
    fillTube('release', time, 0);
    fillTube('discharge', time, discharge, storedColor);
    fillTube(
      'commit',
      time,
      progress(time, 43.92, commitTime) - sealed,
      committed ? storedColor : pressureColor
    );
    part('node791').style.fill =
      receiptOut > 0.94 || discharge > 0.01 ? storedColor : paper;
    part('node385').style.fill =
      supply > 0.97 || quoteSave > 0.1 ? pressureColor : paper;
    part('node655').style.fill =
      booking > 0.95 || bookingSave > 0.1 ? pressureColor : paper;
    const firstBooking = strokeHeight(time, 10.14, 11.9, 0.65);
    part('quoteCounter').style.fill = quoteReused ? storedColor : pressureColor;
    part('quoteCounter').style.stroke = quoteReused
      ? storedColor
      : pressureColor;
    part('bookingCounter').style.fill = readingBooking
      ? storedColor
      : pressureColor;
    part('bookingCounter').style.stroke = readingBooking
      ? storedColor
      : pressureColor;
    const lastBooking = strokeHeight(time, 22.94, 25.76, 1.5);
    drawCylinder(
      'quote',
      strokeHeight(time, 2.7, 5.56, 1.5),
      progress(time, 2.7, 3.06),
      time > 4.05 && time < 7.24 ? '$8' : ''
    );
    drawCylinder(
      'booking',
      firstBooking + lastBooking,
      progress(time, 10.14, 10.49) + progress(time, 22.94, 23.29),
      time > 24.34 && time < 27.44 ? '#72' : ''
    );
    drawMemo('quote', time, 5.3, '$8');
    drawMemo('booking', time, 25.5, '#72');
    const attempt = third ? 3 : time >= 15.6 ? 2 : 1;

    const state = committed
      ? 'COMPLETE'
      : expired
        ? 'OFFLINE'
        : 'TRY 0' + attempt;

    show('attempt', state);
    mode.textContent = committed
      ? 'COMPLETE'
      : expired
        ? 'EVICTED'
        : 'ATTEMPT ' + attempt;
    mode.style.color = committed
      ? storedColor
      : expired
        ? warningColor
        : darkInk;
    part('attempt').style.fill = committed
      ? storedColor
      : expired
        ? warningColor
        : darkInk;
    drawResult(committed);
    const carryingReceipt = readingBooking || (time >= 28.28 && time < 31.7);

    const route = carryingReceipt
      ? tubes.bookingBypassOut
      : quoteOut < 1 || third
        ? tubes.bypassOut
        : tubes.feed;

    const distance = carryingReceipt
      ? receiptOut
      : route === tubes.bypassOut
        ? quoteOut
        : booking;

    const point = route.oil.getPointAtLength(route.length * clamp(distance));

    const quoteVisible = firstAttempt
      ? interval(time, 8.42, 9.65, 0.16)
      : interval(retryTime, 20.49, third ? 21.72 : 22.37, 0.2);

    const receiptVisible = third
      ? interval(time, 39.81, 41.55, 0.2)
      : interval(time, 28.28, 28.72, 0.1);

    show('copyValue', carryingReceipt ? '#72' : '$8');
    attr('copy', 'transform', `translate(${point.x} ${point.y})`);
    attr('copy', 'opacity', carryingReceipt ? receiptVisible : quoteVisible);

    if (expired) {
      announce(
        'POWER LOST',
        warningColor,
        'var(--warn-tint)',
        interval(time, 11.9, 15.34, 0.22) + interval(time, 28.8, 31.43, 0.22)
      );
    } else if (readingBooking) {
      announce(
        'REUSE #72',
        storedColor,
        mint,
        interval(time, 39.12, 42.34, 0.25)
      );
    } else if (reading) {
      announce(
        'REUSE $8',
        storedColor,
        mint,
        interval(retryTime, 19.65, third ? 21.63 : 22.44, 0.25)
      );
    } else if (committed) {
      announce(
        'COMMITTED',
        storedColor,
        mint,
        progress(time, commitTime, commitTime + 0.42)
      );
    } else if ((time > 7.23 && time < 8.6) || (time > 27.43 && time < 28.8)) {
      const lockedAt = time < 10 ? 7.23 : 27.43;
      announce(
        'VALVE SET',
        storedColor,
        mint,
        interval(time, lockedAt + 0.36, lockedAt + 1, 0.18)
      );
    } else {
      attr('notice', 'opacity', 0);
    }
  }

  function prepareLine(line: SVGGElement) {
    const startsAt = Number(line.dataset.start);
    const firstSave = Number(line.dataset.save);
    const secondSave = Number(line.dataset.finish);
    const supplyLamp = part('supply' + line.id.slice(3));
    const phase = line.querySelector<SVGElement>('[data-phase]')!;
    const status = line.querySelector<SVGElement>('[data-status]')!;
    const result = line.querySelector<SVGElement>('[data-result]')!;
    const panel = line.querySelector<SVGElement>('[data-panel]')!;
    const dial = line.querySelector<SVGElement>('[data-dial]')!;

    const paths = new Map(
      Array.from(
        line.querySelectorAll<SVGPathElement>('[data-tube]'),
        (path) => {
          const name = path.dataset.tube!;

          const tip = line.querySelector<SVGCircleElement>(
            `[data-tip="${name}"]`
          )!;

          return [name, { path, tip, length: path.getTotalLength() }];
        }
      )
    );

    const stations = Array.from(
      line.querySelectorAll<SVGGElement>('[data-station]'),
      (group) => {
        return {
          receipt: group.dataset.receipt!,
          piston: group.querySelector<SVGElement>('[data-piston]')!,
          fluid: group.querySelector<SVGElement>('[data-fluid]')!,
          coil: group.querySelector<SVGElement>('[data-coil]')!,
          runs: group.querySelector<SVGElement>('[data-runs]')!,
          counter: group.querySelector<SVGElement>('[data-counter]')!,
          fault: group.querySelector<SVGElement>('[data-fault]')!,
          cylinder: group.querySelector<SVGElement>('[data-cylinder]')!,
          ball: group.querySelector<SVGElement>('[data-ball]')!,
          checkSpring: group.querySelector<SVGElement>('[data-check-spring]')!,
          tank: group.querySelector<SVGElement>('[data-tank]')!,
          amount: group.querySelector<SVGElement>('[data-amount]')!,
          crank: group.querySelector<SVGElement>('[data-crank]')!,
          linkage: group.querySelector<SVGElement>('[data-linkage]')!,
          hinge: group.querySelector<SVGElement>('[data-hinge]')!,
          float: group.querySelector<SVGElement>('[data-float]')!,
          stop: group.querySelector<SVGElement>('[data-stop]')!,
          port: group.querySelector<SVGElement>('[data-port]')!,
        };
      }
    );

    const retries = line.dataset.retry === 'true';
    const attemptEnd = Number((secondSave + 3.1).toFixed(2));
    const secondStepAt = firstSave + 3.35;
    const retryWork = retryAt + 2.6;

    function flow(name: string, time: number, fraction: number, color: string) {
      const { path, tip, length } = paths.get(name)!;
      const level = clamp(fraction);
      path.setAttribute('stroke-dasharray', `${100 * level} 110`);
      path.style.stroke = color;
      tip.style.opacity = level > 0.02 ? '1' : '0';

      const point = path.getPointAtLength(
        length * (level < 1 ? level : ((time * 100) / length) % 1)
      );

      tip.setAttribute('cx', String(point.x));
      tip.setAttribute('cy', String(point.y));
      tip.style.fill = level < 1 ? color : paper;
    }

    return function renderLine(time: number) {
      const started = time >= startsAt;
      const completed = time >= attemptEnd;
      const waiting = retries && time >= failureAt && time < retryAt;
      const retry = retries && time >= retryAt;
      const active = started && !waiting && !completed;

      const color = completed
        ? storedColor
        : waiting
          ? warningColor
          : pressureColor;

      const release = progress(time, attemptEnd, attemptEnd + 0.54);
      const outage = retries ? interval(time, failureAt, retryAt, 0.55) : 0;
      const disconnect = outage + release;
      const supply = progress(time, startsAt, startsAt + 0.72) - disconnect;
      supplyLamp.style.fill = active ? pressureColor : paper;
      dial.setAttribute('transform', `rotate(${-78 + 145 * supply})`);
      phase.textContent = completed
        ? 'COMPLETE'
        : waiting
          ? 'BACKOFF'
          : retry
            ? 'TRY 02'
            : started
              ? 'TRY 01'
              : 'QUEUED';
      phase.style.fill = color;
      status.style.stroke = color;
      status.style.fill = waiting
        ? 'var(--warn-tint)'
        : completed
          ? mint
          : paper;
      result.textContent = completed
        ? line.dataset.outcome!
        : waiting
          ? 'Retry scheduled'
          : 'Pending';
      result.style.fill = color;
      panel.style.fill = completed ? mint : paper;
      panel.style.stroke = color;
      flow('branch', time, supply, pressureColor);
      stations.forEach((unit, index) => {
        const first = index === 0;
        const saving = first ? firstSave : secondSave;
        const begins = first ? startsAt + 1.18 : secondStepAt;
        const saved = time >= saving + 1.25 && !completed;
        const secondTry = !first && retry && time >= retryWork;
        const failed = !first && waiting;
        const open = progress(time, saving + 1.25, saving + 1.65) - release;
        const rise = progress(time, begins, begins + 0.8);

        const repeatStroke =
          !first && retries
            ? progress(time, retryWork, retryWork + 0.9) -
              progress(time, failureAt, failureAt + 0.45)
            : 0;

        const travel =
          26 *
          clamp(rise + repeatStroke - progress(time, saving, saving + 1.12));

        unit.piston.setAttribute('transform', `translate(0 ${-travel})`);
        unit.fluid.setAttribute('height', String(travel));
        unit.fluid.setAttribute('y', String(280 - travel));
        unit.coil.setAttribute(
          'd',
          spring(-17, 235, 269 - travel, 5, 8) +
            spring(17, 235, 269 - travel, 5, 8)
        );
        unit.runs.textContent = secondTry ? '02' : time >= begins ? '01' : '00';
        unit.counter.style.fill =
          first && retry && !completed ? storedColor : pressureColor;
        unit.fault.style.opacity = failed ? '1' : '0';
        unit.cylinder.style.opacity = waiting ? '.33' : '1';
        const stroke = interval(time, saving + 0.1, saving + 0.94, 0.26);
        unit.ball.setAttribute('cy', String(341 + stroke * 7));
        unit.checkSpring.setAttribute(
          'd',
          spring(0, 347 + stroke * 7, 369, 4, 6)
        );
        unit.ball.style.fill = saved ? storedColor : paper;
        const ink = saved ? storedColor : pressureColor;
        unit.tank.style.fill = saved ? mint : paper;
        unit.tank.style.stroke = ink;
        unit.amount.style.fill = ink;
        unit.amount.textContent = saved
          ? unit.receipt
          : time >= saving && time < saving + 1.25
            ? '•••'
            : '—';
        const radians = ((75 - 53 * open) * Math.PI) / 180;
        const hingeX = -74 + 32 * Math.cos(radians);
        const hingeY = 313 + 32 * Math.sin(radians);
        unit.crank.setAttribute('transform', `rotate(${75 - 53 * open})`);
        unit.linkage.setAttribute(
          'd',
          `M${hingeX} ${hingeY}H-34V${hingeY + 63}`
        );
        unit.linkage.style.stroke = ink;
        unit.hinge.setAttribute('cx', String(hingeX));
        unit.hinge.setAttribute('cy', String(hingeY));
        unit.float.setAttribute('y', String(hingeY + 60));
        unit.float.style.fill = ink;
        unit.stop.setAttribute('transform', `rotate(${-90 * open})`);
        unit.port.setAttribute(
          'd',
          `${first ? 'M0 -11' : 'M-11 0'}L0 0L${11 * Math.cos((open * Math.PI) / 2)} ${11 * Math.sin((open * Math.PI) / 2)}`
        );
        unit.port.style.stroke = ink;
        const prefix = first ? 'first' : 'second';

        const input = first
          ? progress(time, begins - 0.46, begins)
          : progress(time, secondStepAt - 0.46, secondStepAt) +
            (retries
              ? progress(time, retryWork - 0.46, retryWork) -
                progress(time, failureAt, failureAt + 0.45)
              : 0);

        flow(
          prefix + 'Run',
          time,
          input - progress(time, saving + 1.25, saving + 1.58),
          pressureColor
        );
        flow(
          prefix + 'Save',
          time,
          interval(time, saving, saving + 1.25, 0.39),
          pressureColor
        );
        const bypassAt = first && retry ? retryAt + 0.72 : saving + 1.58;
        const drain = first && !retry ? disconnect : release;
        flow(
          prefix + 'Bypass',
          time,
          progress(time, bypassAt, bypassAt + 0.5) - drain,
          storedColor
        );
        flow(
          prefix + 'Read',
          time,
          progress(time, bypassAt + 0.5, first ? bypassAt + 1.31 : attemptEnd) -
            drain,
          storedColor
        );
      });

      return active;
    };
  }

  const parallelLines = Array.from(
    svg.querySelectorAll<SVGGElement>('[data-outcome]'),
    prepareLine
  );

  function drawParallel(time: number) {
    let working = 0;

    for (const render of parallelLines) {
      if (render(time)) {
        working++;
      }
    }

    attr(
      'mainPressure',
      'stroke-dasharray',
      `${100 * progress(time, 0, 1.1)} 110`
    );
    mode.textContent = `${working} / 3 RUNNING`;
    mode.style.color = time >= 21.4 ? storedColor : darkInk;
  }

  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const speed = document.querySelector<HTMLSelectElement>('#speed')!;
  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const elapsed = document.querySelector<HTMLElement>('#elapsed')!;
  const navigation = document.querySelector<HTMLElement>('#operation-steps')!;
  const mode = document.querySelector<HTMLElement>('#operation-mode')!;
  const indexLabel = document.querySelector<HTMLElement>('#operation-index')!;
  const title = document.querySelector<HTMLElement>('#operation-title')!;
  const description = document.querySelector<HTMLElement>('#operation-detail')!;
  const single = document.querySelector<HTMLButtonElement>('#single')!;
  const concurrent = document.querySelector<HTMLButtonElement>('#parallel')!;
  const power = document.querySelector<HTMLButtonElement>('#cut')!;
  const reuse = document.querySelector<HTMLButtonElement>('#reuse')!;
  const both = document.querySelector<HTMLButtonElement>('#both')!;
  const previous = document.querySelector<HTMLButtonElement>('#previous')!;
  const next = document.querySelector<HTMLButtonElement>('#next')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset')!;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let position = 0;
  let frame = 0;
  let previousTime = 0;
  let currentStage = -1;
  let playing = false;
  let parallelStudy = false;
  let stages: typeof memoStages | typeof parallelStages = memoStages;
  let duration = 48.2;

  function update(seconds: number) {
    position = Math.min(duration, Math.max(0, seconds));
    const stage = stages.findLastIndex(([start]) => position >= start);

    if (currentStage !== stage) {
      currentStage = stage;
      const [, label, heading, detail] = stages[stage];
      title.textContent = heading;
      description.textContent = detail;
      Array.from(navigation.children).forEach((button, i) =>
        button.setAttribute('aria-current', String(i === stage))
      );
      indexLabel.textContent = `${String(stage + 1).padStart(2, '0')} / ${stages.length} · ${label.toUpperCase()}`;
      previous.disabled = stage === 0;
      next.disabled = stage === stages.length - 1;
    }

    if (parallelStudy) {
      drawParallel(position);
    } else {
      drawMemoization(position);
    }

    slider.value = String(Math.round(position * 1000));
    elapsed.textContent = position.toFixed(2).padStart(5, '0');
    slider.setAttribute(
      'aria-valuetext',
      `${position.toFixed(1)} seconds: ${stages[stage][1]}`
    );
  }

  function pause() {
    playing = false;
    cancelAnimationFrame(frame);
    play.textContent = position === duration ? '↺ Replay' : '▶ Play';
    play.setAttribute('aria-pressed', 'false');
  }

  function tick(now: number) {
    if (previousTime) {
      const delta = Math.min((now - previousTime) / 1000, 0.08);
      update(position + delta * Number(speed.value));
    }

    previousTime = now;

    if (position >= duration) {
      pause();

      return;
    }

    frame = requestFrame(tick);
  }

  function playTimeline() {
    if (position >= duration) {
      update(0);
    }

    cancelAnimationFrame(frame);
    playing = true;
    previousTime = 0;
    play.textContent = 'Ⅱ Pause';
    play.setAttribute('aria-pressed', 'true');
    frame = requestFrame(tick);
  }

  function seek(seconds: number) {
    update(seconds);
    pause();
  }

  function jump(stage: number) {
    if (!stages[stage]) {
      return;
    }

    if (playing) {
      update(stages[stage][0]);
      previousTime = 0;
    } else {
      seek((stages[stage + 1]?.[0] ?? duration) - 0.36);
    }
  }

  function selectDrawing(parallel: boolean, seconds = 0) {
    parallelStudy = parallel;
    currentStage = -1;
    stages = parallel ? parallelStages : memoStages;
    duration = parallel ? parallelDuration : 48.2;
    single.setAttribute('aria-pressed', String(!parallel));
    concurrent.setAttribute('aria-pressed', String(parallel));
    attr('memoization', 'display', parallel ? 'none' : 'inline');
    attr('concurrent', 'display', parallel ? 'inline' : 'none');
    svg.setAttribute('viewBox', parallel ? '0 0 1200 540' : '0 0 1060 530');
    svg.setAttribute(
      'aria-label',
      parallel
        ? 'Shipping, invoicing and email run concurrently. Only the invoice retries.'
        : 'Two hydraulic pistons for order 42. Each saved result sets a bypass so the next attempt skips that step.'
    );
    slider.max = String(duration * 1000);
    document.querySelector('#duration')!.textContent = duration.toFixed(2);
    power.textContent = parallel ? 'Invoice fails' : 'Power loss';
    reuse.textContent = parallel ? 'Watch retry' : 'Skip quote';
    both.textContent = parallel ? 'See results' : 'Skip both';
    navigation.replaceChildren(
      ...stages.map(([, label], i) => {
        const button = document.createElement('button');
        button.type = 'button';
        const number = document.createElement('small');
        number.textContent = String(i + 1).padStart(2, '0');
        button.append(number, label);
        button.onclick = () => jump(i);

        return button;
      })
    );
    seek(seconds);

    if (
      !parameters.has('paused') &&
      !reducedMotion.matches &&
      position < duration
    ) {
      playTimeline();
    }
  }

  play.onclick = () => (playing ? pause() : playTimeline());
  previous.onclick = () => jump(currentStage - 1);
  next.onclick = () => jump(currentStage + 1);
  reset.onclick = () => {
    speed.value = '1';
    seek(0);
  };

  slider.oninput = () => seek(Number(slider.value) / 1000);
  power.onclick = () => {
    update(parallelStudy ? 8.85 : 11.45);
    playTimeline();
  };

  reuse.onclick = () => {
    update(parallelStudy ? 12.85 : 17.92);
    playTimeline();
  };

  both.onclick = () => {
    update(parallelStudy ? 20.5 : 27.15);
    playTimeline();
  };

  function switchView(parallel: boolean) {
    if (parallel === parallelStudy) {
      return;
    }

    selectDrawing(parallel);

    if (window.parent !== window) {
      window.parent.postMessage(
        { type: 'blueprint-operations-view', parallel },
        location.origin
      );

      return;
    }

    const url = new URL(location.href);
    url.searchParams.delete('t');

    if (parallel) {
      url.searchParams.set('parallel', '1');
    } else {
      url.searchParams.delete('parallel');
    }

    history.replaceState(null, '', url);
  }

  single.onclick = () => switchView(false);
  concurrent.onclick = () => switchView(true);
  document.addEventListener('keydown', (event) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target instanceof HTMLSelectElement
    ) {
      return;
    }

    if (event.key === ',' || event.key === '.') {
      event.preventDefault();
      seek(position + (event.key === '.' ? 1 : -1) / framesPerSecond);
    }
  });

  const requested = Number(parameters.get('t'));
  selectDrawing(
    parameters.has('parallel'),
    Number.isFinite(requested) ? requested : 0
  );
}

initOperations();
