function initSchedule() {
  const { params, room, colors, part, change, label, step, tone, playback } =
    window.createInstrument();

  const { ink, deep, paper, wash, green, mint, orange, amber } = colors;

  const modes = ['overlap', 'retry', 'miss'];

  const turn = Math.PI * 2;
  const wheel = part('indexWheel').dataset;
  const cx = Number(wheel.cx);
  const cy = Number(wheel.cy);
  const radius = Number(wheel.radius);
  const exitX = cx + radius;
  const ballRadius = Number(part('nextBallRim').getAttribute('r'));

  const lever = part('catch0').dataset;
  const leverLength = Number(lever.length);
  const contactRadius = Number(lever.radius);
  const feedPin = Number(part('pin0').dataset.offset);
  const strokeAngle = (46 * Math.PI) / 180;
  const feedStroke = Math.sin(strokeAngle) * feedPin;

  const stockPosition = part('stock0').dataset;
  const ticketCenter = Number(stockPosition.x);
  const deliveryHeight = Number(stockPosition.y);
  const ticketTravel = 99;

  const firstTick = 1300;
  const secondTick = 6300;
  const firstFinish = 9040;
  const secondFinish = 8120;
  const end = 11100;

  const lanes = [0, 1].map((i) => {
    const path = room.querySelector<SVGPathElement>('#route' + i)!;

    return {
      path,
      length: path.getTotalLength(),
      tick: i ? secondTick : firstTick,
      finish: i ? secondFinish : firstFinish,
      rollers: room.querySelectorAll<SVGGElement>('.roller' + i),
    };
  });

  let time = 0;
  let lead = 0;
  let mode = 'overlap';

  const leverStroke = 180;
  const firstContact = 870;
  const rejection = 880;
  const resend = 1320;
  const secondContact = 2010;
  const closeReceipt = 1070;
  const closeRetry = 2190;

  function clamped(value: number) {
    return Math.max(0, Math.min(1, value));
  }

  function displayTime(seconds: number) {
    const hour = Math.floor(seconds / 3600);
    const minute = Math.floor(seconds / 60) % 60;

    return (
      String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0')
    );
  }

  function rotate(id: string, angle: number) {
    change(id, 'transform', `rotate(${angle})`);
  }

  function move(id: string, x: number, y: number) {
    change(id, 'transform', `translate(${x} ${y})`);
  }

  function colorBall(id: string, index: number) {
    const color = index === 1 ? green : ink;
    const rim = part(id + 'Rim');

    rim.style.stroke = color;
    rim.style.fill = `url(#glaze${index})`;
    part(id + 'Text').style.fill = index === 1 ? green : deep;
  }

  function drawClock() {
    const late = mode === 'miss';
    const waking = 36150 + (time - firstTick) / 500;

    const now = late
      ? Math.min(waking, 35988 + (time + lead) * 0.075)
      : 36000 + (time - firstTick) * 0.012;

    label('clock', displayTime(now));
    rotate('sweep', (now % 60) * 6);

    const ticks = late ? [firstTick] : [firstTick, secondTick];
    const triggered = ticks.filter((tick) => time >= tick).length;
    const next = late && triggered ? 3 : triggered;
    label('next', 'NEXT · 10:0' + next);

    const movement = ticks.reduce(
      (total, tick) => total + step(time, tick - 560, tick),
      0
    );

    rotate('indexWheel', movement * 45);

    const balls = ['nextBall', 'reserve', 'third'];
    balls.forEach((id, index) => {
      const angle = ((movement - index - 1) * turn) / 8;
      const skipped = late && index > 0;

      const visible =
        index >= triggered && (!skipped || time < firstTick || index === 1);

      const opacity = index === triggered ? 1 : 0.62;
      const fade = skipped && time < firstTick ? 1 - step(time, 0, 600) : 1;
      const number = skipped && triggered ? 3 : index;

      move(id, cx + radius * Math.cos(angle), cy + radius * Math.sin(angle));
      change(id, 'opacity', visible ? opacity * fade : 0);
      label(id + 'Text', '0' + number);
      colorBall(id, Math.min(number, 2));
    });

    driveWheel(movement, late);
    switchTrack(late);
  }

  function driveWheel(movement: number, late: boolean) {
    const due = late || time < firstTick + 1100 ? firstTick : secondTick;
    const elapsed = time - due;
    const opening = step(elapsed, -250, -15) - step(elapsed, 770, 970);
    const cap = 133 - 43 * opening;

    const coil = Array.from(
      { length: 13 },
      (_, i) =>
        `L${340 + (i % 2 === 0 ? -5 : 5)} ${87 + ((cap - 87) * (i + 1)) / 14}`
    ).join('');

    change('gateSpring', 'd', `M340 87${coil}L340 ${cap}`);
    change('gatePressure', 'height', 43 * opening);
    change('gatePressure', 'y', -29 - 43 * opening);
    change('gatePressure', 'opacity', opening * 0.35);
    move('release', 0, -43 * opening);

    const steam = step(elapsed, -1060, -610) - step(elapsed, 50, 620);
    const supply = step(time, 150, 310) - step(time, 10310, 10920);
    const pilot = step(elapsed, -810, -290) - step(elapsed, 770, 1010);

    const throwAngle =
      60 - 120 * (step(elapsed, -560, 0) - step(elapsed, 100, 620));

    const pinX = 298 - 41 * Math.sin((throwAngle * Math.PI) / 180);

    rotate('ratchet', -120 * movement);
    rotate('clockGear', 45 * movement);
    rotate('driveGear', -120 * movement);
    change('pilot', 'opacity', supply * (0.32 + 0.68 * pilot));
    change('pilotFlow', 'opacity', pilot);
    change('pilotFlow', 'stroke-dashoffset', -time * 0.18);

    move('yoke', pinX - 298, 0);
    rotate('pawl', throwAngle);
    move('drive', pinX - 156, 0);
    change('pressure', 'width', pinX - 251);
    change('pressure', 'opacity', 0.35 * steam);

    change('steam', 'stroke-dasharray', `${supply} 1`);
    change('steam', 'opacity', supply);
    change('flow', 'stroke-dashoffset', -time * 0.07);
    change('flow', 'opacity', steam);
    rotate('valve', 90 * (1 - supply));
    label(
      'supplyState',
      supply < 0.1 ? 'STEAM OFF' : steam > 0.15 ? 'POWER STROKE' : 'STEAM ON'
    );
    part('supplyState').style.fill = supply < 0.1 ? deep : green;
  }

  function switchTrack(late: boolean) {
    const short = late ? 0 : step(time, secondTick - 860, secondTick - 300);

    const forkAngle =
      Math.atan2(53, 43) * (1 - short) + Math.atan2(5, 68) * short;

    rotate('fork', (forkAngle * 360) / turn);
    const pin = 378 + 30 * Math.cos(forkAngle);
    const pinHeight = 197 + 30 * Math.sin(forkAngle);
    const driveAngle = Math.asin((394 - pin) / 85);
    const driveHeight = pinHeight - 85 * Math.cos(driveAngle);
    change(
      'switchRod',
      'transform',
      `translate(394 ${driveHeight}) rotate(${(driveAngle * 360) / turn})`
    );
  }

  function runState(index: number) {
    const { path, length, tick, finish } = lanes[index];
    const enabled = mode !== 'miss' || index === 0;
    const started = enabled && time >= tick;
    const elapsed = time - finish;
    const active = started && elapsed < 0;
    const retry = mode === 'retry' && index === 1;
    const settlement = retry ? closeRetry : closeReceipt;
    const stored = started && !active && elapsed < settlement;
    const sent = elapsed >= leverStroke;
    const fraction = clamped((time - tick) / (finish - tick));

    const progress =
      fraction < 0.1 ? (fraction * fraction) / 0.19 : (fraction - 0.05) / 0.95;

    const distance = progress * length;
    const stroke = clamped(elapsed / leverStroke);
    const press = stroke * (2 - stroke) - step(elapsed, 490, 740);
    const angle = enabled ? strokeAngle * press : 0;

    return {
      index,
      path,
      length,
      distance,
      started,
      active,
      elapsed,
      angle,
      retry,
      sent,
      stored,
      settlement,
      id: '10:0' + index,
    };
  }

  type Run = ReturnType<typeof runState>;

  function ballMotion(run: Run) {
    const { index, started, elapsed, path, distance } = run;
    const name = 'run' + index;
    const point = path.getPointAtLength(distance);
    const angle = elapsed < leverStroke ? run.angle : strokeAngle;
    const height = leverLength * (1 - Math.cos(angle));
    const contact = ballRadius + contactRadius;

    const reach =
      leverLength * Math.sin(angle) +
      contact -
      Math.sqrt(contact ** 2 - height ** 2);

    const drop = clamped((elapsed - leverStroke) / 310);
    const x = point.x + reach + 6 * step(drop, 0, 1);
    const y = point.y + 65 * drop ** 2;
    move(name, x, y);
    change(name, 'opacity', Number(started && elapsed < 490));
    label(name + 'Text', '0' + index);
    colorBall(name, index);
    const spin = ((x - exitX) * 360) / (turn * ballRadius);
    rotate(name + 'Spin', spin);
  }

  function pathMotion(run: Run) {
    const { index, active, distance, length } = run;
    const color = index ? green : ink;

    if (active && distance < 80) {
      part('entry').style.stroke = color;
      change('entry', 'opacity', 0.8);
      change('entry', 'stroke-dasharray', `${clamped(distance / 79)} 1`);
    }

    const forkEnd = index ? 148 : 170;
    const progress = clamped((distance - forkEnd) / (length - forkEnd));
    const rail = index ? 'shortRail' : 'longRail';
    part(rail).style.stroke = color;
    change(rail, 'opacity', active ? 0.8 : 0);
    change(rail, 'stroke-dasharray', `${progress} 1`);

    if (!index) {
      part('returnRail').style.stroke = color;
      change('returnRail', 'opacity', active ? 0.54 : 0);
      change('returnRail', 'stroke-dasharray', `${progress} 1`);
      rotate('idler0', step(distance, 540, 680) * 270);
      rotate('idler1', step(distance, 1000, 1130) * 270);
    }
  }

  function feedTicket(run: Run) {
    const { index, elapsed, retry, angle, stored, sent } = run;
    const advance = feedPin * Math.sin(angle);

    rotate('catch' + index, (-angle * 360) / turn);
    rotate('pin' + index, (-angle * 360) / turn);
    move('push' + index, advance, 0);

    let travel = step(elapsed, leverStroke, firstContact);

    if (retry) {
      travel +=
        step(elapsed, resend, secondContact) - step(elapsed, rejection, 1160);
    }

    const fed = sent ? feedStroke : advance;
    const offset = fed + (ticketTravel - feedStroke) * travel;
    const ticket = 'ticket' + index;
    move(ticket, ticketCenter + offset, deliveryHeight);

    for (const roller of lanes[index].rollers) {
      roller.setAttribute(
        'transform',
        `rotate(${(offset * 360) / (turn * 10)})`
      );
    }

    label('ticketTime' + index, run.id);
    change(ticket, 'opacity', Number(stored));

    const reload = step(elapsed, run.settlement, run.settlement + 190);
    change(
      'stock' + index,
      'opacity',
      run.started && elapsed >= 0 ? reload : 1
    );
  }

  function showDelivery(run: Run) {
    const { index, elapsed, stored, retry, sent } = run;
    const returned = retry && elapsed >= rejection && elapsed < resend;
    const retrying = retry && elapsed >= resend;
    const stock = part('stub' + index);
    const fill = returned ? amber : mint;
    const color = returned ? orange : green;

    stock.style.fill = fill;
    stock.style.stroke = color;
    part('ticketTime' + index).style.fill = color;

    let state = 'PERSISTED';

    if (retrying) {
      state = 'RETRY · 2';
    } else if (returned) {
      state = 'BACKOFF';
    } else if (sent) {
      state = 'DELIVER · 1';
    }

    const caption = index ? 'B · OUTCOME' : 'A · OUTCOME';
    label('report' + index, stored ? run.id + ' · COMPLETE' : caption);
    label('attempt' + index, stored ? state : 'IDLE');
    part('attempt' + index).style.fill = stored ? color : deep;
    part('case' + index).style.fill = stored ? fill : paper;

    const received =
      run.started &&
      (retry
        ? elapsed >= secondContact && elapsed < 2420
        : elapsed >= firstContact && elapsed < 1300);

    part('light' + index).style.fill = received
      ? green
      : returned
        ? orange
        : paper;
    change('check' + index, 'opacity', Number(received));
    change('cross' + index, 'opacity', Number(returned));

    return Number(run.started && sent) + Number(retrying);
  }

  function drawRun(index: number) {
    const run = runState(index);
    const { active, started, id } = run;
    const color = index ? green : ink;
    const fill = index ? mint : wash;

    ballMotion(run);
    pathMotion(run);
    feedTicket(run);

    part('lamp' + index).style.fill = active ? color : paper;
    part('slotPlate' + index).style.fill = active ? fill : paper;
    part('slot' + index).style.fill = active ? color : deep;
    label('slot' + index, active ? `${id} · RUNNING` : 'FREE');

    const calls = showDelivery(run);

    return {
      active,
      started,
      calls,
    };
  }

  function explain() {
    if (mode === 'miss' && time < 0) {
      return [
        'DELAY',
        'The clock advances with the steam valve shut.',
        'Watch 10:00, 10:01 and 10:02 pass. The schedule still owes the earliest tick.',
      ];
    }

    if (mode === 'miss' && time < firstTick) {
      return [
        'LATE',
        'The object wakes at 10:02:30.',
        'Three ticks are due. The cursor still points to 10:00, the earliest missed time.',
      ];
    }

    if (time < firstTick) {
      return [
        'DUE',
        'One schedule. A tick every minute.',
        'Steam from the Scheduler drives the release wheel. A numbered ball leaves on each tick.',
      ];
    }

    if (mode === 'miss' && time < firstFinish) {
      return [
        'CATCH UP',
        'Only 10:00 runs. The cursor skips ahead to 10:03.',
        'The two other missed times collapse into this run. There is no 10:01 or 10:02 catch-up ball.',
      ];
    }

    if (time < secondTick) {
      return [
        'RUN A',
        'The 10:00 run starts. The cursor already says 10:01.',
        'Recording this run and advancing the cursor happen together. Watch the second ball while the first is still moving.',
      ];
    }

    if (time < secondFinish) {
      return [
        'OVERLAP',
        '10:01 starts without waiting for 10:00.',
        'Both slots are occupied. The shorter run can report first, even though it started a minute later.',
      ];
    }

    if (
      mode === 'retry' &&
      time >= secondFinish + rejection &&
      time < secondFinish + closeRetry
    ) {
      return [
        'RETRY',
        'Only the 10:01 outcome travels again.',
        'The rollers pull the ticket back after a failed callback. The marble never goes back onto the track.',
      ];
    }

    if (time < firstFinish) {
      return [
        'FINISH B',
        '10:01 finishes first and frees slot B.',
        'The marble trips the lever. Its ticket carries the stored outcome, while the earlier run is still rolling.',
      ];
    }

    if (time < firstFinish + closeReceipt) {
      return [
        'REPORT',
        '10:00 finishes and releases its slot.',
        'The completed run stays in storage until its outcome is acknowledged.',
      ];
    }

    if (mode === 'miss') {
      return [
        'CLEAR',
        'Three missed ticks. One run.',
        'The callback returned successfully. The run row is gone, and the next tick is 10:03.',
      ];
    }

    return [
      'CLEAR',
      mode === 'retry'
        ? 'Two runs. Three delivery attempts.'
        : 'Two ticks, two runs, both acknowledged.',
      'The run rows disappear after delivery. The clock still holds the next scheduled time, 10:02.',
    ];
  }

  function render(ms: number): string[] {
    time = ms - lead;
    drawClock();
    change('entry', 'opacity', 0);
    const long = drawRun(0);
    const short = drawRun(1);
    const busy = Number(long.active) + Number(short.active);
    label('active', `${busy} OF 2 SLOTS BUSY`);
    part('activePlate').style.fill = busy === 2 ? mint : paper;
    const runs = Number(long.started) + Number(short.started);
    const calls = long.calls + short.calls;
    label(
      'summary',
      `${runs} RUN${runs === 1 ? '' : 'S'} · ${calls} OUTCOME CALL${calls === 1 ? '' : 'S'}`
    );

    return explain();
  }

  function soundEvents(before: number, after: number) {
    const crossed = (event: number) =>
      before < event + lead && after >= event + lead;

    for (const [index, lane] of lanes.entries()) {
      if (index && mode === 'miss') {
        continue;
      }

      if (crossed(lane.tick)) {
        tone(238, 0.14);
      }

      if (crossed(lane.finish)) {
        tone(index ? 880 : 659, 0.63);
      }

      if (crossed(lane.finish + leverStroke)) {
        tone(276, 0.095);
      }

      if (crossed(lane.finish + firstContact)) {
        tone(390, 0.11);
      }
    }

    if (mode === 'retry' && crossed(secondFinish + secondContact)) {
      tone(390, 0.11);
    }

    if (mode === 'retry' && crossed(secondFinish + rejection)) {
      tone(155, 0.24);
    }
  }

  const player = playback(
    render,
    () => player.select(end + lead, 0, false),
    soundEvents
  );

  function choose(scenario: string) {
    mode = scenario;
    lead = mode === 'miss' ? 2400 : 0;

    for (const name of modes) {
      document
        .querySelector('#' + name)!
        .setAttribute('aria-pressed', String(name === mode));
    }
  }

  for (const name of modes) {
    document.querySelector<HTMLButtonElement>('#' + name)!.onclick = () => {
      choose(name);
      player.select(end + lead);
    };
  }

  document.querySelector<HTMLButtonElement>('#handoff')!.onclick = () => {
    const finish = mode === 'miss' ? firstFinish : secondFinish;
    player.select(end + lead, lead + finish - 540);
  };

  const valveControl = part('inlet');
  const miss = document.querySelector<HTMLButtonElement>('#miss')!;

  valveControl.addEventListener('click', () => miss.click());

  choose(modes.find((name) => params.has(name)) ?? 'overlap');
  player.init(end + lead);
}

initSchedule();
