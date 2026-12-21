function initPress() {
  const {
    params,
    room,
    colors,
    summary,
    part,
    change,
    label,
    step,
    tone,
    playback,
  } = window.createInstrument();

  const { ink, deep, paper, wash, green, mint, orange, amber } = colors;
  const steam = document.querySelector<HTMLButtonElement>('#steam')!;

  const stageButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#stage button')
  );

  const stamps = stageButtons.map((button) => button.textContent!.trim());
  const toggleLength = Number(part('upperLink').dataset.length);
  const couplingLength = Number(part('pistonLink').dataset.length);

  const pinchRadius = Number(
    room.querySelector<SVGGElement>('.pinch')!.dataset.radius
  );

  const wheelRadius = Number(part('flywheel').dataset.radius);
  let time = 0;

  function plate(id: string, value: string, fill: string) {
    label(id, value);
    part(id + 'Plate').style.fill = fill;
  }

  type Revision = { at: number; version: number; design: number };

  type Attempt = { start: number; copy: Revision; lost: boolean };

  const strike = 1160;
  const lifted = 1830;
  const delivered = 3080;
  const returned = 4720;
  const backoff = 1040;
  const replyStarts = 3440;
  const docked = returned - 245;
  const lostAt = (replyStarts + docked) / 2;
  const blank = { at: 0, version: 40, design: 0 };
  const star = { at: 120, version: 41, design: 0 };
  const moon = { at: 3190, version: 42, design: 1 };

  let mode = params.has('race')
    ? 'race'
    : params.has('burst')
      ? 'burst'
      : 'loss';

  let orders: Revision[] = [];
  let runs: Attempt[] = [];
  let manual = false;
  let held = false;
  let duration = 0;
  let due = Infinity;
  const tube = room.querySelector<SVGPathElement>('#route')!;
  const routeLength = tube.getTotalLength();

  function snapshot() {
    const current = orders.findLast((order) => order.at <= time) ?? blank;
    const started = runs.filter((run) => run.start <= time);
    const run = started.at(-1);
    const elapsed = run ? time - run.start : Infinity;
    const copy = run?.copy;
    const active = elapsed < returned;
    const arrived = started.filter((item) => item.start + delivered <= time);
    const applied = new Set(arrived.map((item) => item.copy.version)).size;
    const remote = arrived.at(-1)?.copy;

    const ack = started.findLast(
      (item) => !item.lost && time >= item.start + returned
    );

    const pending = current.version !== (ack?.copy.version ?? 40);
    const same = copy?.version === current.version;

    const duplicate =
      arrived.length > 1 && arrived.at(-2)?.copy.version === remote?.version;

    const lost = run?.lost && elapsed >= lostAt;

    const attempt = started.filter(
      (item) => item.copy.version === copy?.version
    ).length;

    return {
      current,
      run,
      copy,
      active,
      elapsed,
      applied,
      remote,
      pending,
      same,
      duplicate,
      lost,
      attempt,
      received: arrived.length,
      sent: started.length,
    };
  }

  type State = ReturnType<typeof snapshot>;

  function setSeal(name: string, order: Revision) {
    change(name + 'Glyph', 'href', '#shape' + order.design);
    label(name + 'Version', 'v' + order.version);
  }

  function press(state: State) {
    const { elapsed, copy, current, pending, run } = state;
    const open = step(elapsed, 0, 290) - step(elapsed, 1740, 2100);
    const pressure = step(elapsed, 170, 690) - step(elapsed, 1380, lifted);
    const stroke = step(elapsed, 760, strike) - step(elapsed, 1370, lifted);
    lowerStamp(stroke, pressure);
    change('valve', 'transform', `rotate(${90 * (1 - open)})`);
    change('inlet', 'opacity', Number(open > 0));
    change('inlet', 'stroke-dasharray', `${open} 1`);
    change('flow', 'opacity', Number(open > 0.97));
    change('flow', 'stroke-dashoffset', -time * 0.08);
    label('power', open > 0 ? 'PSI' : held ? 'HOLD' : 'OFF');
    part('power').style.fill = open > 0 ? green : deep;
    const lastLift = (run?.start ?? -lifted) + lifted;

    const replacing =
      current.at >= (run?.start ?? Infinity) &&
      copy?.version !== current.version;

    const mounted = copy && elapsed < lifted ? copy : current;
    const stagedAt = replacing ? Math.max(current.at, lastLift) : mounted.at;
    const load = step(time - stagedAt, 0, 280);
    const release = pending ? 0 : step(elapsed, returned, returned + 330);
    const travel = current === blank ? 1 : 1 - load + release;
    const home = 56 + 46 * mounted.design;
    const y = 15 * travel - 28 * Math.sin(Math.PI * travel);
    change(
      'die',
      'transform',
      `translate(${(home - 370) * travel} ${y}) scale(${1 - 0.51 * travel})`
    );
    change('die', 'opacity', current === blank ? 0 : 1 - step(travel, 0.88, 1));
    setSeal('die', mounted);

    for (const jaw of ['leftJaw', 'rightJaw']) {
      change(jaw, 'transform', `translate(${12 * Math.min(1, travel * 2)} 0)`);
    }

    for (let i = 0; i < stamps.length; i++) {
      const selected = pending && current.design === i;
      part('socket' + i).style.fill = selected ? ink : paper;
      change('key' + i, 'fill', selected ? paper : ink);
    }
  }

  function sendLetter(state: State) {
    const { elapsed, copy, remote, duplicate, attempt } = state;
    const feed = step(elapsed, 100, 700);
    const dispatch = step(elapsed, 1910, delivered);
    const x = 124 + 246 * feed + 695 * dispatch;
    const visible = !!copy && elapsed >= 100 && elapsed < delivered;
    change('letter', 'opacity', Number(visible));
    change('letter', 'transform', `translate(${x} 321)`);
    change('impression', 'opacity', Number(elapsed >= strike));

    if (copy) {
      setSeal('impression', copy);
      label('attempt', 'TRY ' + attempt);
    }

    moveConveyor(copy ? x : 124, state.sent);
    updateCounters(state);

    if (remote) {
      setSeal('kept', remote);
      part('keptInk').style.fill = green;
      part('keptInk').style.stroke = green;
    }

    change('kept', 'opacity', Number(!!remote));

    if (!remote) {
      plate('receipt', 'AWAITING MAIL', paper);
    } else if (duplicate) {
      plate('receipt', `v${remote.version} · ALREADY APPLIED`, mint);
    } else {
      plate('receipt', `ACCEPTED · v${remote.version}`, mint);
    }
  }

  function acknowledgement(state: State) {
    const { copy, run, elapsed, lost, pending, current, same, active } = state;
    const progress = step(elapsed, replyStarts, docked);
    const distance = routeLength * progress;
    const point = tube.getPointAtLength(distance);
    releaseLatch(state, point);
    label('ackVersion', `ACK v${copy?.version}`);
    change(
      'failure',
      'opacity',
      lost ? 1 - step(elapsed, returned, returned + 350) : 0
    );
    const loss = tube.getPointAtLength(routeLength * 0.5);
    change('failure', 'transform', `translate(${loss.x} ${loss.y})`);
    const stamp = stamps[current.design].toUpperCase();

    const mounted =
      active && !same && elapsed < lifted
        ? 'NEXT'
        : time - current.at < 250
          ? 'FITTING'
          : 'CLAMPED';

    plate(
      'pending',
      pending ? `${mounted} · ${stamp} · v${current.version}` : 'OUTBOX EMPTY',
      pending ? wash : mint
    );
    label('attemptNumber', copy ? String(state.attempt).padStart(2, '0') : '—');
    let status = 'READY TO STAGE';

    if (active && copy) {
      status = `v${copy.version} · PUBLISHING`;

      if (elapsed >= strike) {
        status = `v${copy.version} · WAITING FOR ACK`;
      }

      if (!same) {
        status = `v${copy.version} IN FLIGHT · v${current.version} PENDING`;
      }

      if (lost) {
        status = 'ACK LOST · WAIT FOR TIMEOUT';
      }
    } else if (
      run &&
      elapsed < returned + 1500 &&
      current.at <= run.start + returned
    ) {
      status = run.lost
        ? 'TIMEOUT · RETRY BACKOFF'
        : same
          ? 'MATCH · RELEASE STAMP'
          : `ACK v${run.copy.version} ≠ v${current.version} · KEEP`;
    } else if (pending) {
      status = held ? 'WAITING FOR STEAM' : 'READY TO STAMP';
    }

    label('state', status);
    part('state').style.fill = lost ? orange : !pending && run ? green : deep;
    part('statePlate').style.fill =
      lost || (!same && run && !active) ? amber : pending ? wash : mint;
  }

  const toDegrees = 180 / Math.PI;

  function lowerStamp(stroke: number, pressure: number) {
    const ramY = 202 + 119 * stroke;
    const pivotY = 32;
    const halfSpan = (ramY - 52 - pivotY) / 2;
    const kneeX = 370 - Math.sqrt(toggleLength ** 2 - halfSpan ** 2);
    const kneeY = pivotY + halfSpan;
    const wristX = kneeX - Math.sqrt(couplingLength ** 2 - (kneeY - 120) ** 2);
    const couplingAngle = Math.asin((kneeY - 120) / couplingLength) * toDegrees;
    const lowerAngle = Math.asin(halfSpan / toggleLength) * toDegrees;
    change('ram', 'transform', `translate(370 ${ramY})`);
    change('crossPin', 'transform', `translate(370 ${ramY - 52})`);
    change('steamRod', 'transform', `translate(${wristX} 120)`);
    change('wrist', 'transform', `translate(${wristX} 120)`);
    change(
      'pistonLink',
      'transform',
      `translate(${wristX} 120) rotate(${couplingAngle})`
    );
    change('knee', 'transform', `translate(${kneeX} ${kneeY})`);
    change(
      'upperLink',
      'transform',
      `translate(370 32) rotate(${180 - lowerAngle})`
    );
    change(
      'lowerLink',
      'transform',
      `translate(${kneeX} ${kneeY}) rotate(${lowerAngle})`
    );
    change('chamber', 'width', wristX - 131 - 66);
    change('chamber', 'opacity', pressure * 0.32);
    change('needle', 'transform', `rotate(${-112 + 207 * pressure})`);
    change('exhaust', 'opacity', stroke * (1 - pressure) * 1.8);
    change('exhaust', 'stroke-dasharray', '7 4');
    change('exhaust', 'stroke-dashoffset', -time * 0.04);
    const springTop = ramY + 15;

    for (const [id, x] of [
      ['coilLeft', 263],
      ['coilRight', 478],
    ] as const) {
      const coils = Array.from(
        { length: 21 },
        (_, i) =>
          `L${x + (i % 2 ? -9 : 9)} ${springTop + ((345 - springTop) * (i + 1)) / 22}`
      ).join('');

      change(id, 'd', `M${x} ${springTop}${coils}L${x} 345`);
    }
  }

  const rollers = room.querySelectorAll('.roll');
  const pinches = room.querySelectorAll('.pinch');

  function moveConveyor(x: number, sent: number) {
    const travel = Math.max(0, sent - 1) * 941 + x - 124;
    const angle = travel * toDegrees;

    for (const roller of rollers) {
      roller.setAttribute('transform', `rotate(${angle / 16})`);
    }

    for (const roller of pinches) {
      roller.setAttribute('transform', `rotate(${-angle / pinchRadius})`);
    }

    change('flywheel', 'transform', `rotate(${-angle / wheelRadius})`);
    change('transmission', 'stroke-dashoffset', travel);
    change('tread', 'stroke-dashoffset', -travel);
  }

  function updateCounters(state: State) {
    const { received, applied, duplicate, elapsed } = state;
    const roll = step(elapsed, delivered, delivered + 275);

    const contact =
      step(elapsed, strike, strike + 55) -
      step(elapsed, strike + 55, strike + 185);

    const light =
      step(elapsed, delivered, delivered + 60) -
      step(elapsed, delivered + 100, delivered + 295);

    change('contact', 'opacity', contact);
    change('accepted', 'opacity', duplicate ? 0 : light);

    for (const id of ['received', 'applied']) {
      const count = id === 'received' ? received : applied;

      const increment =
        elapsed >= delivered && count > 0 && !(duplicate && id === 'applied');

      label(id + 'Old', String(increment ? count - 1 : count).padStart(2, '0'));
      label(id + 'Value', String(count).padStart(2, '0'));
      change(
        id + 'Roll',
        'transform',
        `translate(0 ${increment ? -36 * roll : 0})`
      );
      part(id + 'Face').style.fill = increment && roll < 1 ? mint : paper;
    }
  }

  function releaseLatch(state: State, point: DOMPoint) {
    const { elapsed, copy, lost, same } = state;
    const present = !!copy && !lost && elapsed >= replyStarts;
    const check = present && elapsed >= docked;
    const deadline = (state.run?.start ?? 0) + returned;

    const matched =
      state.copy?.version ===
      orders.findLast((edit) => edit.at <= deadline)?.version;

    const unlock =
      check && matched
        ? step(elapsed, docked, returned) -
          step(elapsed, returned + 330, returned + 620)
        : 0;

    const angle = -19 * unlock;
    const offset = Math.sin(angle / toDegrees);
    const fade = 1 - step(elapsed, returned, returned + 250);
    change('lever', 'transform', `rotate(${angle})`);
    change('leverPins', 'transform', `rotate(${angle})`);
    change('boltSlide', 'transform', `translate(${-58 * offset} 0)`);
    change('plunger', 'transform', `translate(${60 * offset} 0)`);
    const size = step(elapsed, replyStarts, replyStarts + 155);
    change(
      'ack',
      'transform',
      `translate(${point.x + 60 * offset} ${point.y}) scale(${size})`
    );
    change('ack', 'opacity', present ? fade : 0);
    change('feedback', 'opacity', check ? fade : 0);
    change(
      'feedback',
      'stroke-dasharray',
      `${step(elapsed, docked, returned)} 1`
    );
    const lower = -58 * offset;
    const upper = 60 * offset;
    const cosine = Math.cos(angle / toDegrees);
    change(
      'feedback',
      'd',
      `M${upper + 44} -60H${upper}V${-60 * cosine}L${lower} ${58 * cosine}V58H${lower - 66}`
    );
    part('feedback').style.stroke = same ? green : orange;
    part('capsule').style.fill = check && !same ? amber : mint;
    part('capsule').style.stroke = check && !same ? orange : green;
    part('ackVersion').style.fill = check && !same ? orange : green;
  }

  function soundEvents(before: number, now: number) {
    const run = runs.findLast((item) => item.start <= now);

    if (!run) {
      return;
    }

    const crossed = (event: number) =>
      before < run.start + event && now >= run.start + event;

    if (crossed(strike)) {
      tone(105, 0.24, 0.14);
      tone(520, 0.28, 0.035);
    }

    if (crossed(lifted)) {
      tone(660, 0.1, 0.035);
    }

    if (crossed(delivered)) {
      tone(380, 0.13, 0.08);
    }

    if (!run.lost && crossed(docked)) {
      tone(740, 0.15, 0.04);
    }

    if (
      crossed(returned) &&
      !run.lost &&
      orders.findLast((edit) => edit.at <= run.start + returned)?.version ===
        run.copy.version
    ) {
      tone(1060, 0.7, 0.052);
      tone(2310, 0.36, 0.012);
    }
  }

  function describe(state: State) {
    const {
      active,
      current,
      copy,
      run,
      pending,
      lost,
      duplicate,
      same,
      elapsed,
    } = state;

    if (active && copy) {
      if (held) {
        return [
          'HOLD',
          'This letter finishes on its current permit.',
          'The Scheduler will not start the next attempt until you release steam.',
        ];
      }

      if (lost) {
        return [
          'NO ACK',
          'The letter arrived. Its reply did not.',
          'The sink has applied the seal once. The publisher waits for its deadline, with the stamp still in the press.',
        ];
      }

      if (!same && elapsed < lifted) {
        return [
          'CHANGE',
          'The press is finishing an earlier impression.',
          `v${current.version} is pending. The press will fit the new stamp when it lifts.`,
        ];
      }

      if (!same) {
        return [
          'REPLACE',
          `A new stamp replaces v${copy.version}.`,
          `The first letter keeps its original seal. Only an acknowledgement matching v${current.version} can release the new stamp.`,
        ];
      }

      if (elapsed >= delivered) {
        return duplicate
          ? [
              'DUPLICATE',
              'Two letters, one change.',
              'The sink recognises key B and the same version. It skips the duplicate but still returns success.',
            ]
          : [
              'RECEIVE',
              'The sink applies the seal.',
              'The stamp stays in the press until publication returns successfully.',
            ];
      }

      if (state.attempt > 1) {
        return [
          'RETRY',
          'Fresh letter. Same stamp.',
          'The Scheduler grants a new permit after backoff. The version stays the same because nothing new was staged.',
        ];
      }

      if (elapsed >= strike) {
        return [
          'SEND',
          'Send the impression. Keep the stamp.',
          'The letter carries a copy. Until a matching acknowledgement arrives, the outbox still owes this publication.',
        ];
      }

      return [
        'STAMP',
        `Scheduler steam drives the v${copy.version} stamp.`,
        'A fresh envelope slides into position. The die and the letter will carry the same shape and version.',
      ];
    }

    if (
      run &&
      elapsed < returned + 1500 &&
      current.at <= run.start + returned
    ) {
      if (run.lost) {
        return [
          'BACKOFF',
          'Timeout. The stamp stays clamped.',
          held
            ? 'The next run will wait for steam.'
            : 'After backoff the Scheduler will give the press another turn.',
        ];
      }

      if (!same) {
        return [
          'KEEP',
          `The old reply cannot clear v${current.version}.`,
          `The press keeps the new stamp. It will publish v${current.version} on the next run.`,
        ];
      }

      return [
        'MATCH',
        'A matching reply releases the stamp.',
        duplicate
          ? 'The press made two impressions. The sink applied this version only once.'
          : 'The outbox is empty. The sink keeps the latest seal.',
      ];
    }

    if (held) {
      return [
        'HOLD',
        'Choose a stamp, then release steam.',
        'Each shape replaces the pending stamp for key B. Only the final one will leave the press.',
      ];
    }

    if (manual) {
      return pending
        ? [
            'STAGE',
            'One stamp is waiting.',
            'Stage another shape now to replace it, or let the Scheduler run.',
          ]
        : ['READY', 'The press is ready.', 'Pick a die to stage a change.'];
    }

    if (mode === 'burst') {
      return [
        'STAGE',
        'Three designs compete for one slot.',
        'Each new shape replaces the previous one. Only the last one will be stamped onto a letter.',
      ];
    }

    return [
      'STAGE',
      'One pending stamp for key B.',
      mode === 'race'
        ? 'A different shape will be staged while the first letter travels.'
        : 'Watch the same die survive a lost acknowledgement.',
    ];
  }

  function render(ms: number) {
    time = ms;
    let state = snapshot();

    if (manual && !held && state.pending && !state.active && time >= due) {
      runs.push({ start: time, copy: state.current, lost: false });
      due = time + returned + backoff;
      state = snapshot();
    }

    sendLetter(state);
    press(state);
    acknowledgement(state);

    summary.textContent = manual
      ? `${state.current.version - 40} staged · ${state.sent} ${state.sent === 1 ? 'run' : 'runs'}`
      : '';

    for (const [index, button] of stageButtons.entries()) {
      button.setAttribute(
        'aria-pressed',
        String(state.pending && state.current.design === index)
      );
    }

    if (
      manual &&
      time - (orders.at(-1)?.at ?? -1000) > 300 &&
      state.elapsed >= returned + 1950 &&
      (held || !state.pending)
    ) {
      player.pause();
    }

    return describe(state);
  }

  function controls() {
    steam.setAttribute('aria-pressed', String(held));
    steam.textContent = held ? 'Release steam' : 'Hold steam';
    change('steamControl', 'aria-label', steam.textContent);

    for (const name of ['loss', 'race', 'burst']) {
      document
        .querySelector('#' + name)!
        .setAttribute('aria-pressed', String(!manual && mode === name));
    }
  }

  function demonstration(name: string) {
    manual = false;
    held = false;
    mode = name;
    orders = [star];
    runs = [{ start: 960, copy: star, lost: name === 'loss' }];

    if (name === 'race') {
      orders.push(moon);
      runs.push({ start: 6720, copy: moon, lost: false });
    }

    if (name === 'loss') {
      runs.push({ start: 6720, copy: star, lost: false });
    }

    if (name === 'burst') {
      orders.push(
        { at: 990, version: 42, design: 2 },
        { at: 1830, version: 43, design: 3 }
      );
      runs = [{ start: 2620, copy: orders[2], lost: false }];
    }

    duration = runs.at(-1)!.start + returned + 1170;
    controls();
  }

  function operate() {
    if (!manual) {
      orders = orders.filter((order) => order.at <= time);
      runs = runs.filter((run) => run.start <= time);
      const previous = runs.at(-1);
      due = Math.max(
        time + 1600,
        previous ? previous.start + returned + backoff : 0
      );
      manual = true;
    }

    controls();
  }

  function stage(design: number) {
    operate();
    orders.push({ at: time, version: 41 + orders.length, design });

    if (due < time && !snapshot().active) {
      due = time + 1600;
    }

    player.select(Infinity, time, true);
  }

  steam.onclick = () => {
    held = !held;
    operate();

    if (!held) {
      const previous = runs.at(-1);
      due = Math.max(
        time + 120,
        previous ? previous.start + returned + backoff : 0
      );
    }

    player.select(Infinity, time, true);
  };

  const player = playback(
    render,
    () => {
      demonstration(mode);
      player.select(duration, 0, false);
    },
    soundEvents
  );

  stageButtons.forEach((button, index) => {
    button.onclick = () => stage(index);
  });

  for (const die of room.querySelectorAll<SVGElement>('.dieKey')) {
    const activate = () => {
      if (die.id === 'steamControl') {
        steam.click();

        return;
      }

      stage(Number(die.dataset.design));
    };

    die.addEventListener('click', activate);
  }

  for (const name of ['loss', 'race', 'burst']) {
    document.querySelector<HTMLButtonElement>('#' + name)!.onclick = () => {
      demonstration(name);
      player.select(duration);
    };
  }

  demonstration(mode);
  player.init(duration);

  if (params.has('held')) {
    held = true;
    operate();
    player.select(Infinity, time, false);
  }
}

initPress();
