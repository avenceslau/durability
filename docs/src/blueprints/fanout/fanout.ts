function initFanout() {
  const ink = 'var(--ink)';
  const blue = 'var(--wash)';
  const steel = 'var(--steel)';
  const green = 'var(--ok)';
  const mint = 'var(--ok-tint)';
  const amber = 'var(--warn)';
  const warm = 'var(--warm)';
  const paper = 'var(--paper)';

  const drawing = document.querySelector<SVGSVGElement>('#station')!;
  // Capture real timestamps before the shared blueprint runtime scales its clock.
  const requestFrame = window.requestAnimationFrame.bind(window);

  const targets = Array.from(
    drawing.querySelectorAll<SVGGElement>('[data-target]'),
    (line) => ({
      id: line.id,
      title: line.dataset.target!,
      outlet: Number(line.dataset.outlet),
      delay: Number(line.dataset.delay),
      body: line.querySelector<SVGPathElement>('.capsule-body')!,
    })
  );

  type Target = (typeof targets)[number];

  const parts = new Map(
    Array.from(drawing.querySelectorAll<SVGElement>('[id]'), (node) => [
      node.id,
      node,
    ])
  );

  function part(id: string) {
    const node = parts.get(id);

    if (!node) {
      throw new Error('Part missing: ' + id);
    }

    return node;
  }

  function change(id: string, attribute: string, value: string | number) {
    const node = part(id);

    if (node.getAttribute(attribute) !== String(value)) {
      node.setAttribute(attribute, String(value));
    }
  }

  function label(id: string, value: string) {
    if (part(id).textContent !== value) {
      part(id).textContent = value;
    }
  }

  function step(time: number, start: number, end: number) {
    const x = Math.min(1, Math.max(0, (time - start) / (end - start)));

    return x * x * (3 - 2 * x);
  }

  function pulse(time: number, start: number, end: number, fade: number) {
    return step(time, start, start + fade) - step(time, end, end + fade);
  }

  function turn(id: string, angle: number) {
    change(id, 'transform', `rotate(${angle})`);
  }

  function move(id: string, x: number, y: number) {
    change(id, 'transform', `translate(${x} ${y})`);
  }

  const paths = new Map(
    Array.from(
      drawing.querySelectorAll<SVGPathElement>('.axis,.return'),
      (path) => [path.id, { path, length: path.getTotalLength() }]
    )
  );

  function travel(id: string, track: string, fraction: number) {
    const { path, length } = paths.get(track)!;
    const point = path.getPointAtLength(length * fraction);
    move(id, point.x, point.y);
  }

  function positionOnTube(path: SVGPathElement, distance: number) {
    const a = path.getPointAtLength(distance - 1);
    const b = path.getPointAtLength(distance + 1);
    const angle = Math.atan2(b.y - a.y, b.x - a.x);

    return { point: path.getPointAtLength(distance), angle };
  }

  function drawCapsule(target: Target, center: number, lift: number) {
    const { id, body: path } = target;
    const offset = center + barrelStart - 265;
    const centerline = positionOnTube(path, offset);
    move(id + 'Capsule', 0, lift);
    change(id + 'Body', 'stroke-dasharray', '44 1500');
    change(id + 'Body', 'stroke-dashoffset', 22 - offset);
    change(
      id + 'Number',
      'transform',
      `translate(${centerline.point.x} ${centerline.point.y}) rotate(${(centerline.angle * 180) / Math.PI})`
    );

    const bands = [offset - 22, offset + 22].map((distance) => {
      const { point, angle } = positionOnTube(path, distance);
      const x = 10 * Math.sin(angle);
      const y = 10 * Math.cos(angle);

      return `M${point.x + x} ${point.y - y}L${point.x - x} ${point.y + y}`;
    });

    change(id + 'Bands', 'd', bands.join(''));
  }

  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const restart = document.querySelector<HTMLButtonElement>('#reset')!;
  const retry = document.querySelector<HTMLButtonElement>('#retry')!;

  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-failure]')
  );

  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const timeField = document.querySelector('#elapsed')!;
  const endLabel = document.querySelector('#end')!;
  const heading = document.querySelector('#fanout h2')!;
  const description = document.querySelector('#note')!;
  const phase = document.querySelector('#phase')!;
  const params = new URLSearchParams(location.search);
  const speed = document.querySelector<HTMLSelectElement>('#speed')!;

  if (['0.25', '0.5', '1', '1.5'].includes(params.get('speed') ?? '')) {
    speed.value = params.get('speed')!;
  }

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const accepted = 2.24;
  const dispatch = 4.55;
  const backoffEnd = 13.6;
  const retryAt = 17.95;
  const retrySteamAt = 17.1;
  const reloadLead = 0.84;
  const launchLead = 0.31;
  const ramStroke = 50;
  const seatTime = 0.12;
  const tubeExhaust = 1.48;
  const ramExhaust = 1.91;
  const valveShut = 2.1;
  const barrelStart = 326;
  const railStart = 460;
  const pressureOverlap = 6;
  const capsuleRadius = 34;

  function steamOffset(exhaustAt: number) {
    return 62 * (Math.abs(time - exhaustAt) - exhaustAt);
  }

  function feed(name: string, fraction: number, exhaustAt: number) {
    change(
      name + 'Front',
      'stroke-dasharray',
      Math.max(0, fraction) * 100 + ' 110'
    );
    change(name + 'Flow', 'stroke-dashoffset', steamOffset(exhaustAt));
  }

  function steamSupply() {
    const lastArrival = dispatch + targets.at(-1)!.delay + deliveryTime;
    const releaseMain = lastArrival + valveShut;
    const releaseRetry = retryAt + deliveryTime + valveShut;
    const riserFraction = failed ? (459 - failed.outlet) / (459 - 177) : 0;
    const releaseOutlet = releaseRetry + 0.18 + 0.56 * riserFraction;
    const releaseTimer = releaseOutlet + 0.44;
    const releaseIntake = releaseTimer + 0.88;

    const initial =
      step(time, 0.04, 0.44) -
      step(time, releaseMain + 0.9, releaseMain + 1.12);

    const retrySteam = failed
      ? step(time, backoffEnd, 13.93) -
        step(time, releaseIntake, releaseIntake + 0.24)
      : 0;

    const selector = failed
      ? pulse(time, backoffEnd - 0.28, releaseIntake + 0.24, 0.4)
      : 0;

    const direction = (selector * Math.PI) / 2;
    change(
      'selector',
      'd',
      `M0 -12V-3Q0 0 ${-4 * Math.sin(direction)} ${4 * Math.cos(direction)}L${-12 * Math.sin(direction)} ${12 * Math.cos(direction)}`
    );
    part('selector').style.stroke = initial || retrySteam ? ink : 'var(--hair)';
    feed(
      'inlet',
      initial + retrySteam,
      time < backoffEnd ? lastArrival : retryAt + deliveryTime
    );
    feed(
      'mainFeed',
      ((413 - 61) / (459 - 61)) *
        (step(time, 0.44, 1.58) - step(time, releaseMain, releaseMain + 0.9)),
      lastArrival
    );
    feed(
      'retryFeed',
      failed
        ? step(time, 13.93, 15.18) - step(time, releaseTimer, releaseIntake)
        : 0,
      releaseTimer
    );
    feed(
      'pressureTap',
      failed ? pulse(time, 14.38, releaseTimer + 0.41, 0.19) : 0,
      releaseTimer
    );
    feed(
      'retryOutlet',
      failed
        ? step(time, 15.35, 16.08) - step(time, releaseOutlet, releaseTimer)
        : 0,
      releaseOutlet
    );
    turn(
      'retryValve',
      failed
        ? 90 *
            (step(time, 15.84, 16.08) -
              step(time, releaseOutlet, releaseOutlet + 0.22))
        : 0
    );
    feed(
      'retryRiser',
      riserFraction *
        (step(time, 16.08, retrySteamAt) -
          step(time, releaseRetry, releaseOutlet)),
      releaseRetry
    );
    change(
      'timerLight',
      'opacity',
      failed ? pulse(time, 15.08, releaseTimer, 0.27) : 0
    );
    turn('drive', 96 * pulse(time, 1.52, 3.04, 0.64));

    const pressure =
      step(time, 0.62, 1.32) -
      step(time, releaseMain, releaseMain + 1) +
      (failed
        ? step(time, 14.48, 14.97) - step(time, releaseTimer, releaseIntake)
        : 0);

    turn('needle', -118 + pressure * (188 + 3 * Math.sin(time * 8)));
  }

  const deliveryTime = 3.65;
  const returnTime = 2.3;
  const clearDelay = 0.62;
  let duration = 0;
  let time = 0;
  let playing = false;
  let frame = 0;
  let last = 0;
  let failed: Target | undefined;

  function choose(id: string) {
    failed =
      id === 'none'
        ? undefined
        : (targets.find((target) => target.id === id) ?? targets.at(-1));
    duration =
      (failed ? retryAt : dispatch + targets.at(-1)!.delay) +
      deliveryTime +
      returnTime +
      clearDelay +
      2.7;
    slider.max = String(Math.round(duration * 1000));
    endLabel.textContent = duration.toFixed(1) + 's';
    retry.disabled = !failed;
    buttons.forEach((button) =>
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.failure === (failed?.id ?? 'none'))
      )
    );

    for (const target of targets) {
      change(target.id + 'Receiver', 'aria-pressed', String(target === failed));
    }
  }

  function deliveryAt(target: Target) {
    const jammed = target === failed;
    const firstLaunch = dispatch + target.delay;
    const retrying = jammed && time >= retryAt - reloadLead;
    const launch = retrying ? retryAt : firstLaunch;
    const arrival = launch + deliveryTime;
    const returned = arrival + returnTime;
    const failure = jammed && !retrying;
    const settled = !failure && time >= returned;
    const received = time >= arrival;

    const attempts =
      Number(time >= firstLaunch - launchLead) +
      Number(jammed && time >= retryAt - launchLead);

    const color = settled ? green : failure && received ? amber : ink;

    return {
      jammed,
      retrying,
      launch,
      arrival,
      returned,
      failure,
      settled,
      received,
      attempts,
      color,
    };
  }

  type Delivery = ReturnType<typeof deliveryAt>;

  function showDelivery(id: string, delivery: Delivery) {
    const { settled, failure, received, retrying, attempts, returned, color } =
      delivery;

    const launched = time >= delivery.launch - launchLead;
    let ticket = time >= accepted ? 'READY' : '—';
    let receiver = retrying ? 'RESTORED' : 'READY';
    let state = launched ? 'working' : 'ready';

    if (launched) {
      ticket = 'IN FLIGHT';
    }

    if (failure) {
      state = 'jam';
      receiver = received ? 'JAMMED' : 'FAIL ONCE';
    }

    if (received) {
      ticket = failure ? 'RETRY' : 'AWAIT ACK';
      receiver = failure ? 'JAMMED' : 'ACK SENT';
    }

    if (failure && time >= returned) {
      ticket = time < backoffEnd ? 'BACKOFF' : 'DUE';
    }

    if (settled) {
      state = 'done';
      receiver = 'RECEIVED';
      ticket = 'ACKED';
    }

    part(id + 'Receiver').dataset.flag = state;
    label(id + 'State', receiver);
    label(id + 'Count', `TRY 0${attempts}`);
    label(id + 'Status', ticket);
    part(id + 'Status').style.fill = color;
    part(id + 'Lamp').style.fill = time < accepted ? paper : color;
  }

  function drawPiston(id: string, delivery: Delivery) {
    const { launch, arrival, retrying, settled, returned } = delivery;

    const gateOpen =
      step(time, launch - 0.48, launch - 0.11) -
      step(time, arrival + tubeExhaust, arrival + ramExhaust);

    const release = settled ? step(time, returned, returned + 0.34) : 0;

    move(id + 'Pin', 0, -32 * gateOpen - 25 * release);
    part(id + 'Pin').style.fill = settled ? mint : steel;
    const exhaustAt = arrival + seatTime;
    const chamberEmpty = arrival + tubeExhaust;

    const push =
      step(time, launch - 0.3, launch + 0.06) -
      step(time, chamberEmpty, arrival + ramExhaust);

    const steamStart = retrying ? retrySteamAt : launch - 0.93;

    const valve =
      step(time, steamStart - 0.12, steamStart + 0.13) -
      step(time, arrival + ramExhaust, arrival + valveShut);

    const steam =
      step(time, steamStart, launch - launchLead) -
      step(time, chamberEmpty + 0.2, arrival + ramExhaust);

    turn(id + 'Valve', 90 * (1 - valve));
    part(id + 'Valve').style.stroke = settled ? green : ink;
    const ramLength = 68 + ramStroke * push;
    change(id + 'Steam', 'width', ramLength * steam);
    change(id + 'SteamDots', 'd', `M0 0H${ramLength * steam}`);
    change(id + 'SteamDots', 'stroke-dashoffset', steamOffset(exhaustAt));
    move(id + 'Ram', ramStroke * push, 0);

    return ramStroke * push;
  }

  function drawTube(target: Target, delivery: Delivery, behindPiston: number) {
    const { id, outlet } = target;
    const { launch, arrival, retrying } = delivery;
    const exhaustAt = arrival + seatTime;
    const chamberEmpty = arrival + tubeExhaust;
    const loading = step(time, accepted, accepted + 0.82);
    const reloading = step(time, retryAt - reloadLead, retryAt - launchLead);
    const firstCopy = step(time, accepted + 0.12, accepted + 0.97);
    const visible = retrying ? reloading : firstCopy;
    change(
      id + 'Capsule',
      'opacity',
      visible * (1 - step(time, arrival + 0.07, arrival + 0.32))
    );
    const railLength = paths.get(id + 'Rail')!.length;
    const barrelLength = railStart - barrelStart;
    const copy = retrying ? reloading : loading;
    const origin = 309 + 67 * copy - barrelStart;
    const seated = barrelLength + railLength + 99;

    const travelFraction = Math.min(
      1,
      Math.max(0, (time - launch + launchLead) / (deliveryTime + launchLead))
    );

    const center =
      origin + (seated - origin) * (1 - Math.pow(1 - travelFraction, 1.6));

    drawCapsule(target, center, retrying ? 0 : (295 - outlet) * (1 - copy));
    const tail = Math.max(0, center - capsuleRadius + pressureOverlap);
    const reach = step(time, launch - launchLead, launch - 0.2);
    const retreat = step(time, exhaustAt, chamberEmpty);
    const front = tail * reach * (1 - retreat) + ramStroke * retreat;

    const vapor = Math.max(0, front - behindPiston);
    change(id + 'RailTrace', 'stroke-dashoffset', -behindPiston);
    change(
      id + 'RailTrace',
      'stroke-dasharray',
      `${time >= chamberEmpty ? 0 : vapor} 1200`
    );
    change(id + 'Vapor', 'stroke-dashoffset', steamOffset(exhaustAt));
  }

  function drawReceiver(id: string, delivery: Delivery) {
    const { arrival, returned, received, settled, color, failure, jammed } =
      delivery;

    const response = id + 'Response';
    const reverse = step(time, arrival + 0.43, returned);

    const compression =
      step(time, arrival - 0.36, arrival) -
      step(time, arrival + 0.12, arrival + 0.43);

    const lever = jammed ? step(time, retryAt - 1.42, retryAt - 0.85) : 1;
    turn(id + 'Lever', -50 + 100 * lever);
    move(id + 'Buffer', 22 * compression, 0);
    const start = 122 + 22 * compression;
    const halfPitch = (176 - start) / 14;
    change(
      id + 'Spring',
      'd',
      `M${start} 0v-10${`l${halfPitch} 20l${halfPitch} -20`.repeat(7)}v10`
    );
    change(id + 'Return', 'stroke', received ? color : ink);
    change(id + 'Return', 'opacity', received && !settled ? 1 : 0.4);
    change(
      id + 'Code',
      'opacity',
      failure ? pulse(time, arrival + 0.36, returned + 0.2, 0.19) : 0
    );
    travel(response, id + 'Return', reverse);
    change(
      response,
      'opacity',
      pulse(time, arrival + 0.37, returned - 0.12, 0.17)
    );
    part(response).querySelector('rect')!.style.stroke = color;
    part(response).querySelector('rect')!.style.fill = failure ? warm : mint;
    const result = part(response).querySelector('text')!;
    result.style.fill = color;
    result.textContent = failure ? 'RETRY' : 'ACK';
  }

  function drawTarget(target: Target) {
    const delivery = deliveryAt(target);
    showDelivery(target.id, delivery);
    const piston = drawPiston(target.id, delivery);
    drawTube(target, delivery, piston);
    drawReceiver(target.id, delivery);

    return delivery.settled;
  }

  function narrate(remaining: number): [string, string, string] {
    if (time < accepted) {
      return [
        '01 / ACCEPT',
        'One message enters the station.',
        'Order #42 needs to reach a consumer, an archive and a webhook.',
      ];
    }

    if (time < dispatch - launchLead) {
      return [
        '02 / COMMIT',
        'One message, three delivery tickets.',
        'One transaction records the message and all three obligations. Enqueue has succeeded; nobody has received it yet.',
      ];
    }

    if (remaining === 0) {
      return [
        '06 / CLEAR',
        'All three targets have acknowledged #42.',
        'The final acknowledgement releases the manifest. The same key can now register new work.',
      ];
    }

    if (!failed && time >= dispatch + deliveryTime) {
      return [
        '04 / SETTLE',
        'Each receiver acknowledges independently.',
        'Each green acknowledgement releases one ticket. The manifest stays until the last reply arrives.',
      ];
    }

    if (!failed || time < dispatch + deliveryTime + failed.delay) {
      return [
        '03 / SEND',
        'Every target has its own delivery.',
        'The capsules carry the same message. Each line has its own attempt count and returns its own acknowledgement.',
      ];
    }

    if (time < 12.15) {
      return [
        '04 / SETTLE',
        `${failed.title} needs a retry.`,
        'Follow the return lines. Each green acknowledgement clears only its own ticket. The orange ticket stays open.',
      ];
    }

    if (time < backoffEnd) {
      return [
        '05 / WAIT',
        'Two lines are finished. One remains open.',
        `The manifest stays registered during backoff. Only the ${failed.title.toLowerCase()} line will receive another attempt.`,
      ];
    }

    if (time < retryAt - launchLead) {
      return [
        '05 / WAKE',
        'The scheduler supplies steam again.',
        `Follow the second pulse through the retry valve. Only the ${failed.title.toLowerCase()} piston receives pressure.`,
      ];
    }

    return [
      '05 / RETRY',
      `Resend #42 only to ${failed.title.toLowerCase()}.`,
      'The other two receivers stay idle at 01. The retry uses the same delivery ID so the receiver can deduplicate repeated effects.',
    ];
  }

  function render(seconds: number) {
    time = Math.max(0, Math.min(duration, seconds));

    const waiting = failed
      ? step(
          time,
          dispatch + failed.delay + deliveryTime + returnTime,
          backoffEnd
        ) - step(time, 15.2, 15.74)
      : 0;

    let remaining = targets.length;

    for (const target of targets) {
      if (drawTarget(target)) {
        remaining--;
      }
    }

    const registered = time >= accepted && remaining > 0;

    const received = failed
      ? dispatch + deliveryTime + failed.delay + returnTime
      : 0;

    const backoff = failed && time >= received && time < backoffEnd;
    steamSupply();
    turn('delayHand', -118 + 236 * waiting);
    label('manifest', registered ? '#42 · ACTIVE' : 'EMPTY');
    part('manifestPlate').style.fill = registered ? blue : paper;
    label(
      'open',
      registered ? `${remaining} OPEN` : time < accepted ? '0 OPEN' : 'CLEARED'
    );
    part('open').style.fill = remaining ? ink : green;
    label(
      'retryLabel',
      backoff
        ? 'BACKOFF · WAIT'
        : failed && time >= backoffEnd && time < retryAt
          ? 'RETRY · STEAM IN'
          : failed && time >= retryAt && remaining
            ? 'RETRY · 02'
            : 'BACKOFF · IDLE'
    );
    part('retryLabel').style.fill = backoff ? amber : ink;
    const intake = step(time, 0.16, 1.78);
    change('inputCapsule', 'opacity', 1 - step(time, 1.06, 1.78));
    move('inputCapsule', 93 + 167 * intake, 295);
    const [stamp, title, note] = narrate(remaining);

    if (heading.textContent !== title) {
      phase.textContent = stamp;
      heading.textContent = title;
      description.textContent = note;
    }

    timeField.textContent = time.toFixed(1).padStart(4, '0') + 's';
    slider.value = String(Math.round(time * 1000));
    slider.setAttribute(
      'aria-valuetext',
      `${time.toFixed(1)} seconds: ${title}`
    );
  }

  function pause() {
    playing = false;
    play.setAttribute('aria-pressed', 'false');
    cancelAnimationFrame(frame);
    play.textContent = time >= duration ? '↺ Replay' : '▶ Play';
  }

  function tick(stamp: number) {
    const delta = last ? Math.min((stamp - last) / 1000, 0.08) : 0;
    last = stamp;
    render(time + delta * Number(speed.value));

    if (time >= duration) {
      pause();

      return;
    }

    frame = requestFrame(tick);
  }

  function playTimeline() {
    if (time >= duration) {
      render(0);
    }

    cancelAnimationFrame(frame);
    last = 0;
    playing = true;
    play.setAttribute('aria-pressed', 'true');
    play.textContent = 'Ⅱ Pause';
    frame = requestFrame(tick);
  }

  function replay(id: string) {
    choose(id);
    render(0);

    if (reduced.matches) {
      pause();
    } else {
      playTimeline();
    }
  }

  play.onclick = () => (playing ? pause() : playTimeline());
  restart.onclick = () => {
    render(0);
    pause();
  };

  retry.onclick = () => {
    render(backoffEnd - 0.95);
    playTimeline();
  };

  slider.oninput = () => {
    render(Number(slider.value) / 1000);
    pause();
  };

  for (const button of buttons) {
    button.onclick = () => replay(button.dataset.failure!);
  }

  for (const target of targets) {
    part(target.id + 'Receiver').addEventListener('click', () =>
      replay(target.id)
    );
  }

  document.addEventListener('keydown', (event) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.target instanceof HTMLSelectElement
    ) {
      return;
    }

    if (event.key === ',' || event.key === '.') {
      event.preventDefault();
      render(time + (event.key === '.' ? 1 : -1) / 60);
      pause();
    }
  });
  choose(params.get('fail') ?? 'webhook');
  const initial = Number(params.get('t'));
  render(Number.isFinite(initial) ? initial : 0);

  if (reduced.matches || params.has('paused') || time >= duration) {
    pause();
  } else {
    playTimeline();
  }
}

initFanout();
