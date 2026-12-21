function initScheduler() {
  const ink = 'var(--ink)';
  const paper = 'var(--paper)';
  const green = 'var(--ok)';
  const mint = 'var(--ok-tint)';
  const svg = document.querySelector<SVGSVGElement>('#room')!;
  // The other blueprints scale timestamps in site.js; the scrubber uses real seconds.
  const requestFrame = window.requestAnimationFrame.bind(window);
  const stations = Array.from(svg.querySelectorAll<SVGGElement>('.station'));

  const capacityButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-limit]')
  );

  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset')!;
  const handoff = document.querySelector<HTMLButtonElement>('#handoff')!;
  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const heading = document.querySelector<HTMLElement>('#scheduler h2')!;
  const description = document.querySelector<HTMLElement>('#scheduler-note')!;
  const timer = document.querySelector<HTMLElement>('#elapsed')!;
  const now = document.querySelector<HTMLElement>('#now')!;
  const endLabel = document.querySelector<HTMLElement>('#end')!;
  const flames = Array.from(svg.querySelectorAll<SVGPathElement>('.flame'));
  const bubbles = Array.from(svg.querySelectorAll<SVGCircleElement>('.bubble'));
  const fumes = Array.from(svg.querySelectorAll<SVGPathElement>('#smoke path'));
  const params = new URLSearchParams(location.search);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const wakeTime = 1.4;
  const steamArrival = 0.67;
  const valveTravel = 0.24;
  const handoffDelay = 0.85;
  const finalHold = 3.1;
  const firstPermit = 3.3;
  const openingInterval = 0.27;
  let permits = 2;
  let duration = 0;
  let time = 0;
  let frame = 0;
  let last = 0;
  let playing = false;

  type Job = {
    station: SVGGElement;
    start: number;
    end: number;
    permit: number;
    runtime: number;
    valvePosition: number;
  };

  let jobs: Job[] = [];

  const parts = new Map(
    Array.from(svg.querySelectorAll<SVGElement>('[id]'), (node) => [
      node.id,
      node,
    ])
  );

  function part(name: string) {
    const node = parts.get(name);

    if (!node) {
      throw Error(`Missing part: ${name}`);
    }

    return node;
  }

  function attr(name: string, field: string, value: string | number) {
    const target = part(name);

    if (target.getAttribute(field) !== String(value)) {
      target.setAttribute(field, String(value));
    }
  }

  function text(name: string, value: string) {
    if (part(name).textContent !== value) {
      part(name).textContent = value;
    }
  }

  function setTurn(name: string, angle: number) {
    attr(name, 'transform', `rotate(${angle})`);
  }

  function step(t: number, start: number, end: number) {
    const x = Math.min(1, Math.max(0, (t - start) / (end - start)));

    return x * x * (3 - 2 * x);
  }

  function pulse(t: number, from: number, until: number, fade: number) {
    return step(t, from, from + fade) - step(t, until, until + fade);
  }

  function steam(id: string, amount: number, t: number) {
    attr(id + '-front', 'stroke-dasharray', `${Math.max(0, amount) * 100} 110`);
    attr(id + '-dash', 'stroke-dashoffset', -t * 58);
  }

  function operation(name: string) {
    const invoicing = name === 'invoice';
    const prefix = name + '-';
    const scope = part(name);
    const titles = scope.querySelectorAll('.unit');
    titles[0].textContent = invoicing ? 'TOTAL' : 'QUOTE';
    titles[1].textContent = invoicing ? 'ISSUE' : 'BOOK';
    text(prefix + 'orderNumber', invoicing ? '#43' : '#42');
    const result = invoicing ? 'Invoice I-43' : 'Pickup #72';
    const values = invoicing ? ['$64', 'I-43'] : ['$8', '#72'];

    const pipes = new Map(
      Array.from(
        scope.querySelectorAll<SVGGElement>('[data-pipe]'),
        (group) => {
          const oil = group.querySelector<SVGPathElement>('.oil')!;
          oil.setAttribute('pathLength', '100');

          return [group.id.slice(prefix.length), oil];
        }
      )
    );

    function flow(key: string, level: number, color = ink) {
      const path = pipes.get(key)!;
      path.setAttribute('stroke-dasharray', `${Math.max(0, level) * 100} 105`);
      path.style.stroke = color;
    }

    return function drawOperation(progress: number) {
      const done = step(progress, 0.95, 1);
      const lift = step(progress, 0, 0.1) - done;
      flow('inlet', lift);
      flow('supply', pulse(progress, 0.04, 0.3, 0.06));
      flow('raiseQuote', pulse(progress, 0.1, 0.25, 0.04));
      flow('quoteOut', pulse(progress, 0.23, 0.3, 0.04));
      flow('transfer', 0);
      flow('feed', pulse(progress, 0.42, 0.64, 0.06));
      flow('raiseBooking', pulse(progress, 0.46, 0.58, 0.04));
      flow('bookingOut', pulse(progress, 0.56, 0.64, 0.05));
      flow('bypassIn', step(progress, 0.31, 0.38) - done, green);
      flow('bypassOut', step(progress, 0.38, 0.43) - done, green);
      flow('bookingBypassIn', step(progress, 0.65, 0.71) - done, green);
      flow('bookingBypassOut', step(progress, 0.71, 0.79) - done, green);
      flow('release', 0);
      flow('discharge', step(progress, 0.79, 0.84) - done, green);
      flow('commit', step(progress, 0.84, 0.95) - done, green);
      setTurn(prefix + 'needle', -118 + 176 * lift);
      text(prefix + 'bars', `${Math.round(lift * 6)} BAR`);
      const valve = pulse(progress, 0.79, 0.95, 0.05);
      setTurn(prefix + 'outValve', valve * 90);
      attr(
        prefix + 'lever',
        'transform',
        `translate(0 -115) rotate(${-55 * valve})`
      );
      attr(prefix + 'outTurn', 'opacity', valve);
      text(
        prefix + 'attempt',
        progress >= 1 ? 'DONE' : progress > 0 ? 'TRY 1' : 'READY'
      );
      text(prefix + 'result', progress >= 1 ? result : 'PENDING');
      part(prefix + 'resultPanel').style.fill =
        progress >= 1 ? mint : 'var(--wash)';

      for (const [index, unit] of ['quote', 'booking'].entries()) {
        const id = prefix + unit;
        const begins = index ? 0.5 : 0.13;
        const stroke = pulse(progress, begins, begins + 0.09, 0.08);
        attr(id + 'Head', 'transform', `translate(0 ${-60 * stroke})`);
        attr(
          id + 'Digits',
          'transform',
          `translate(0 ${progress >= begins ? -21 : 0})`
        );
        attr(id + 'Oil', 'y', 220 - 60 * stroke);
        attr(id + 'Oil', 'height', 60 * stroke);
        const pitch = (98 - 60 * stroke) / 18;
        attr(
          id + 'Springs',
          'd',
          [-33, 31]
            .map((x) => `M${x - 11} 96${`l22 ${pitch}l-22 ${pitch}`.repeat(9)}`)
            .join('')
        );
        attr(id + 'Ball', 'cy', -5);
        attr(id + 'Core', 'cy', -5);
        attr(id + 'Spring', 'd', 'M-6 5l12 3 -12 3 12 3 -12 3 12 3');
        const saveAt = index ? 0.64 : 0.3;
        const saved = step(progress, saveAt, saveAt + 0.045) - done;
        attr(id + 'Level', 'd', `M-82 ${31 - 62 * saved}H82V31H-82Z`);
        text(id + 'Value', saved > 0.6 ? values[index] : '—');
        part(id + 'Value').style.fill = saved > 0.6 ? green : ink;
        const angle = 74 - 50 * saved;
        const offsetY = 273 + 52 * Math.sin((angle * Math.PI) / 180);
        setTurn(id + 'Crank', angle);
        attr(
          id + 'Pin',
          'x',
          (index ? 530 : 177) + 52 * Math.cos((angle * Math.PI) / 180)
        );
        attr(id + 'Linkage', 'transform', `translate(0 ${offsetY})`);
        attr(
          id + 'FloatRod',
          'transform',
          `translate(0 ${offsetY + 77 - 390})`
        );
        setTurn(id + 'Stop', -90 * saved);
        setTurn(id + 'Arrow', 90 * saved);
        attr(
          id + 'Bore',
          'd',
          `${index ? 'M-23 0' : 'M0 -23'}L0 0L${21 * Math.cos((saved * Math.PI) / 2)} ${21 * Math.sin((saved * Math.PI) / 2)}`
        );
        part(id + 'Bore').style.stroke = saved > 0.5 ? green : ink;
      }
    };
  }

  const ship = operation('ship');
  const invoice = operation('invoice');

  const clock = part('clock');
  const find = (selector: string) => clock.querySelector<SVGElement>(selector)!;
  const pins = Array.from(clock.querySelectorAll<SVGGElement>('[data-name]'));
  const renew = find('[data-release="renew"]');
  const key = find('[data-release="renew"] .key');

  function ring(progress: number) {
    const turn = step(time, 0, wakeTime);
    const rotation = -30 * turn;
    const running = progress > 0 && progress < 0.84;
    const released = progress >= 0.84;

    const wake =
      time < wakeTime ? '09:00' : time < firstPermit ? 'WAKE' : '09:00 · FIRED';

    text('alarmTime', released ? '12:00 · NEXT' : wake);
    const impact = step(progress, 0, 0.052) - step(progress, 0.052, 0.106);
    clock.style.setProperty('--turn', rotation + 'deg');

    for (const pin of pins) {
      const isRenewal = pin.dataset.name === 'renew';
      const angle = (Number(pin.dataset.hour) - 8) * 30 + rotation;
      const retreat = isRenewal ? 50 * step(progress, 0.84, 0.98) : 0;
      pin.style.setProperty('--angle', angle - retreat + 'deg');

      if (isRenewal) {
        pin.classList.toggle('idle', released);
        pin.classList.toggle('next', !released);
        pin.querySelector('[data-time]')!.textContent = released
          ? 'IDLE'
          : '09:00';
      } else {
        pin.classList.toggle('next', released && pin.dataset.name === 'sweep');
      }
    }

    find('.hammer').style.setProperty('--hammer-swing', -9 * impact + 'deg');
    find('.bell').setAttribute(
      'transform',
      `rotate(${progress > 0.052 ? Math.sin((progress - 0.052) * 65) * 5 * Math.exp(-(progress - 0.052) * 12) : 0} 823 78)`
    );
    find('.ring').style.opacity = String(pulse(progress, 0.052, 0.22, 0.05));
    const minute = Math.floor(turn * 60);
    find('[data-now]').textContent =
      turn < 1 ? '08:' + String(minute).padStart(2, '0') : '09:00';
    find('[data-wake]').textContent = released ? '12:00' : '09:00';
    find('[data-source]').textContent = released
      ? 'NEXT · sweep'
      : turn >= 1
        ? 'DUE · renew'
        : 'NEXT · renew';
    find('[data-result]').textContent = released
      ? 'RENEWED'
      : running
        ? 'RUNNING'
        : '3 PINS SET';
    key.style.opacity = String(pulse(progress, 0.07, 0.84, 0.07));
    key.style.transform = `translateX(${72 * step(progress, 0.68, 0.8)}px)`;
    renew.querySelector('[data-handler]')!.textContent =
      'renew() ' + (released ? 'done' : running ? 'running' : 'waiting');
    renew.querySelector('[data-key]')!.textContent = released ? '—' : 'KEY K1';
    renew.querySelector('[data-lock]')!.textContent = released
      ? 'PIN RELEASED'
      : progress > 0.74
        ? 'MATCH'
        : running
          ? 'HANDLER HAS KEY'
          : 'WAITING FOR BELL';
  }

  function plan(count: number) {
    permits = count;

    const available = Array.from(
      { length: count },
      (_, index) => firstPermit + index * openingInterval
    );

    jobs = stations.map((station) => {
      const runtime = Number(station.dataset.runtime);
      const start = Math.min(...available);
      const permit = available.indexOf(start);
      const end = start + runtime;
      available[permit] = end + handoffDelay;

      const line = svg.querySelector<SVGPathElement>(
        '#' + station.id + 'Pipe-front'
      )!;

      const distanceToValve = 50;
      const valvePosition = distanceToValve / line.getTotalLength();

      return { start, end, permit, station, runtime, valvePosition };
    });
    duration = Math.max(...available) - handoffDelay + finalHold;
    slider.max = String(Math.round(duration * 1000));
    handoff.disabled = permits === 3;
    endLabel.textContent = duration.toFixed(1) + 's';
    capacityButtons.forEach((button, index) => {
      button.setAttribute(
        'aria-pressed',
        String(Number(button.dataset.limit) === count)
      );
      part('permit' + index).style.opacity = index < permits ? '1' : '.2';
    });
  }

  function drawBoiler(finished: number, active: Job[]) {
    const power = pulse(time, 1.52, finished, 0.82);
    const heat = pulse(time, 1.31, finished, 0.4);
    const wake = pulse(time, 1.37, 2.1, 0.22);
    const drain = step(time, finished + 0.14, finished + 1.1);
    attr('whistle', 'opacity', wake);
    attr('smoke', 'opacity', heat);
    setTurn('needle', -116 + power * (165 + 3 * Math.sin(time * 5)));
    const wave = power * Math.sin(time * 7) * 4;
    const surface = `M543 153q28 ${wave} 56 0t56 0t56 0t56 0`;
    attr('water', 'd', surface + 'V198H543Z');
    attr('level', 'd', surface);
    flames.forEach((flame, i) => {
      const height = heat * (0.9 + 0.26 * Math.sin(10 * time + i * 3));
      flame.setAttribute(
        'transform',
        `translate(${-22 + i * 11} 18) scale(.91 ${height})`
      );
    });
    bubbles.forEach((bubble, i) => {
      const offset = (time * (0.54 + 0.1 * (i % 3)) + 0.29 * i) % 1;
      bubble.setAttribute('cy', String(191 - offset * 39));
      bubble.style.opacity = String(heat * Math.sin(Math.PI * offset) * 0.82);
    });
    fumes.forEach((fume, i) => {
      const phase = (time * 0.95 + i / 3) % 1;
      fume.setAttribute(
        'transform',
        `translate(${4 * Math.sin(time * 4 + i)} ${-10 * phase})`
      );
      fume.style.opacity = String(Math.sin(phase * Math.PI) * 0.74);
    });

    text('busy', `${active.length} / ${permits} IN USE`);
    capacityButtons.forEach((_, index) => {
      const taken = active.some((job) => job.permit === index);
      const slot = part('permit' + index);
      slot.querySelectorAll('circle')[1].style.fill = taken ? ink : paper;
      slot.querySelector('text')!.style.fill = taken ? paper : ink;
    });
    steam('source', step(time, 1.7, 2.17) - drain, time);
    steam('west', step(time, 2.17, 3.04) - drain, time);
    steam('east', step(time, 2.17, 3.04) - drain, time);

    return drain;
  }

  function drawStation(job: Job, waiting: number, drain: number) {
    const { station, start, end, permit, runtime } = job;
    const name = station.id;

    const progress = Math.min(
      1,
      Math.max(
        0,
        (time - start - steamArrival) / (runtime - steamArrival - valveTravel)
      )
    );

    const running = time >= start && time < end;
    const complete = time >= end;

    const phase = complete
      ? 'done'
      : running
        ? 'running'
        : waiting
          ? 'waiting'
          : 'idle';

    if (station.dataset.phase !== phase) {
      station.dataset.phase = phase;
      station.querySelector<SVGGElement>('.machine')!.style.opacity = running
        ? '1'
        : complete
          ? '.84'
          : '.6';
    }

    const clockBranch = name === 'clock';

    const intake = clockBranch
      ? step(time, 2.17, 2.43)
      : step(time, 3.04, 3.26);

    const closing = step(time, end - valveTravel, end);
    const admission = step(time, start, start + valveTravel) - closing;

    const delivery =
      step(time, start + valveTravel / 2, start + steamArrival) - closing;

    const branch =
      job.valvePosition * (intake - drain) + (1 - job.valvePosition) * delivery;

    steam(name + 'Pipe', branch, time);
    setTurn(name + 'Valve', 90 * admission);

    const message = complete
      ? 'DONE ✓'
      : running
        ? `PERMIT 0${permit + 1}`
        : waiting
          ? `WAIT · ${waiting}`
          : 'DUE 09:00';

    text(name + 'Status', message);

    if (clockBranch) {
      ring(progress);
      attr('clockDrive', 'opacity', running ? '1' : '.7');
      part('clockDrive').querySelector('path')!.style.fill =
        delivery >= 0.98 ? ink : paper;
    } else if (name === 'ship') {
      ship(progress);
    } else {
      invoice(progress);
    }
  }

  function caption(finished: number) {
    if (time < wakeTime) {
      return [
        'Three jobs are due at 09:00.',
        'Two operations and one named alarm share the scheduler inside one Durable Object.',
      ];
    }

    if (time < 4.2) {
      return [
        'One alarm wakes the object.',
        'Steam reaches all three branches. A machine needs a free permit before its valve can open.',
      ];
    }

    if (time >= finished) {
      return [
        'All three jobs are complete.',
        'Every permit is free. The same alarm is now set for noon. Change the permit count to compare the same jobs.',
      ];
    }

    const [shipping, renewal, invoicing] = jobs;

    if (permits === 3) {
      return time < invoicing.end
        ? [
            'All three machines run together.',
            'With three permits, the same three jobs can start without waiting.',
          ]
        : [
            'Each machine finishes independently.',
            'Each completed job releases its own permit.',
          ];
    }

    if (time < shipping.end) {
      return permits === 1
        ? [
            'One machine runs. Two wait.',
            'Shipping holds the only permit. Renewal is next, then invoicing.',
          ]
        : [
            'Two machines run. One waits.',
            'Shipping and renewal hold both permits. The invoice is due, but its steam valve stays closed.',
          ];
    }

    if (permits === 1 && time < renewal.end) {
      return [
        'Renewal takes the free permit.',
        'Shipping hands permit 01 to renewal. Invoicing stays in the queue.',
      ];
    }

    if (permits === 2 && time >= renewal.end) {
      return [
        'Only invoicing is still running.',
        'Renewal has released permit 02. The invoice keeps permit 01 until it finishes.',
      ];
    }

    return [
      'No second wake is needed.',
      permits === 1
        ? 'Renewal hands permit 01 to invoicing.'
        : 'Shipping hands permit 01 to invoicing. Renewal keeps permit 02.',
    ];
  }

  function render(seconds: number) {
    time = Math.max(0, Math.min(duration, seconds));
    const finished = duration - finalHold;
    const active = jobs.filter((job) => time >= job.start && time < job.end);

    const queued = jobs
      .slice(permits)
      .filter((job) => job.start > time && time >= wakeTime);

    const drain = drawBoiler(finished, active);

    for (const job of jobs) {
      drawStation(job, queued.indexOf(job) + 1, drain);
    }

    const [title, note] = caption(finished);

    if (heading.textContent !== title) {
      heading.textContent = title;
    }

    if (description.textContent !== note) {
      description.textContent = note;
    }

    now.textContent = find('[data-now]').textContent;
    timer.textContent = time.toFixed(1).padStart(4, '0') + 's';
    slider.value = String(Math.round(time * 1000));
    slider.setAttribute('aria-valuetext', timer.textContent + ' · ' + title);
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
    render(time + delta);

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

  play.onclick = () => (playing ? pause() : playTimeline());

  reset.onclick = () => {
    render(0);
    pause();
  };

  handoff.onclick = () => {
    render(jobs[0].end - 1.42);
    playTimeline();
  };

  slider.oninput = () => {
    render(Number(slider.value) / 1000);
    pause();
  };

  for (const button of capacityButtons) {
    button.onclick = () => {
      plan(Number(button.dataset.limit));
      render(0);

      if (reduced.matches) {
        pause();
      } else {
        playTimeline();
      }
    };
  }

  const requested = Number(params.get('permits'));
  plan([1, 2, 3].includes(requested) ? requested : 2);
  const initial = Number(params.get('t'));
  render(Number.isFinite(initial) ? initial : 0);

  if (reduced.matches || params.has('paused')) {
    pause();
  } else {
    playTimeline();
  }
}

initScheduler();
