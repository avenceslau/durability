function initRadio() {
  const {
    params,
    room,
    colors,
    summary,
    part,
    change,
    label,
    step,
    pulse,
    playback,
  } = window.createInstrument();

  let time = 0;
  const { ink, deep, paper, wash, green, mint, orange, amber, steel } = colors;

  type Signal = {
    message: string;
    start: number;
    end: number;
    color: string;
    seq?: number;
    inbound?: boolean;
  };

  function sequence(long: boolean) {
    const writes = long
      ? [940, 3010, 4520, 6030, 7540, 9050]
      : [940, 3010, 4720, 11650];

    const reconnect = long ? 10650 : 6320;

    const live: Signal[] = writes.map((at, index) => ({
      start: at + 210,
      end: at + 1060,
      message: `#${45 + index}`,
      seq: 45 + index,
      color: ink,
    }));

    const b: Signal[] = [
      live[0],
      {
        start: reconnect + 180,
        end: reconnect + 1250,
        message: 'SINCE 45',
        inbound: true,
        color: ink,
      },
    ];

    if (long) {
      b.push({
        start: reconnect + 1650,
        end: reconnect + 2660,
        message: 'RESYNC',
        color: orange,
      });
    } else {
      b.push(
        {
          start: reconnect + 2100,
          end: reconnect + 2980,
          message: '#46',
          seq: 46,
          color: green,
        },
        {
          start: reconnect + 3610,
          end: reconnect + 4460,
          message: '#47',
          seq: 47,
          color: green,
        },
        live[3]
      );
    }

    return {
      writes,
      reconnect,
      long,
      a: live,
      b,
      duration: reconnect + (long ? 4100 : 7050),
    };
  }

  let plan = sequence(params.has('long'));

  function stateAt(t: number) {
    const since = t - plan.reconnect;
    const head = 44 + plan.writes.filter((at) => at <= t).length;
    const writing = plan.writes.find((at) => t >= at - 690 && t < at + 800);
    const write = writing === undefined ? Infinity : t - writing;

    const next =
      writing === undefined ? head : plan.writes.indexOf(writing) + 45;

    const indexing = write < 0;
    const reading = !plan.long && since >= 1380 && since < 4460;

    const seeking =
      reading && (since < 1970 || (since >= 2980 && since < 3500));

    const offset = plan.long
      ? 0
      : step(since, 1440, 1900) - step(since, 3040, 3430);

    const position = indexing
      ? next - 1 + step(write, -610, -90)
      : head - offset;

    const active = reading && since < 2980 ? 46 : head;
    let action = 'REST';

    if (indexing) {
      action = 'INDEX';
    } else if (write < 560) {
      action = 'WRITE';
    } else if (reading) {
      action = seeking ? 'SEEK' : 'READ';
    } else if (plan.long && since >= 1380) {
      action = 'GAP';
    }

    return { head, active, action, position, since, write, indexing, seeking };
  }

  type State = ReturnType<typeof stateAt>;

  function drum(state: State) {
    const { head, position, write, action, indexing, seeking, since } = state;
    const angle = (44 - position) * 45;
    change('rotor', 'transform', `rotate(${angle})`);
    change('tuner', 'transform', `rotate(${angle})`);
    const trim = write >= 0 && write < 680;
    const showErased = trim || (plan.long && head === 50);
    const gap = action === 'GAP';
    const eraseLift = 1 - step(write, -90, 0) + step(write, 230, 380);
    let lift = step(write, -690, -610) - step(write, -90, 0);

    if (!plan.long) {
      lift +=
        step(since, 1380, 1440) -
        step(since, 1900, 1970) +
        step(since, 2980, 3040) -
        step(since, 3430, 3500);
    }

    change('pickup', 'transform', `translate(${lift * 14} 0)`);
    change('eraser', 'transform', `translate(${eraseLift * 14} 0)`);
    const read = action === 'READ';
    const inkColor = read ? green : action === 'GAP' ? orange : ink;
    part('pickupPoint').style.fill = indexing || seeking ? paper : inkColor;
    part('eraserPoint').style.fill = trim ? orange : paper;
    part('headplate').style.fill = read
      ? mint
      : action === 'GAP'
        ? amber
        : wash;
    part('action').style.fill = read || action === 'GAP' ? inkColor : deep;
    part('trimPanel').style.fill = showErased ? amber : paper;
    part('trimmed').style.fill = showErased ? orange : deep;
    label('trimLabel', gap ? 'MISSING' : showErased ? 'ERASED' : 'ERASE');
    label(
      'trimmed',
      showErased ? '#' + (head - 4) : indexing ? '#' + (head - 3) : '—'
    );
    label('action', action);
    label('window', `#${head - 3} – #${head}`);

    for (let i = 0; i < 8; i++) {
      const seq = head - ((head - 44 - i + 16) % 8);
      const retained = seq > head - 4;

      const selected =
        retained && state.active === seq && !indexing && !seeking;

      const erased = showErased && seq === head - 4;
      const outgoing = indexing && seq === head - 3;
      const cell = part('sector' + i);
      let fill = retained ? wash : 'url(#section)';
      let color = deep;

      if (selected) {
        fill = read ? mint : steel;
        color = read ? green : deep;
      } else if (erased || outgoing) {
        fill = amber;
        color = orange;
      }

      cell.style.fill = fill;
      cell.style.stroke = selected || erased || outgoing ? color : ink;
      cell.style.strokeWidth = selected ? '2.5' : '1.1';
      label('record' + i, retained ? '#' + seq : erased ? '×' : '');
      part('record' + i).style.fill = color;
      change('type' + i, 'transform', `rotate(${-angle - i * 45})`);
    }
  }

  function valves() {
    const transmitting = [...plan.a, ...plan.b].filter(
      (signal) => !signal.inbound
    );

    const power = Math.max(
      ...transmitting.map((signal) => pulse(time, signal.start, 410))
    );

    for (const glow of room.querySelectorAll<SVGElement>('.aura')) {
      glow.style.opacity = String(0.19 + power * 0.81);
    }

    for (const filament of room.querySelectorAll<SVGElement>('.heater')) {
      filament.style.strokeWidth = String(2.4 + power * 3.1);
    }
  }

  function transmission(id: string, signals: Signal[], disconnected: number) {
    const signal = signals.find(
      (item) => time >= item.start - 190 && time < item.end + 145
    );

    const color = signal?.color ?? ink;
    const packet = part('frame' + id);
    const start = signal?.start ?? 0;
    const end = signal?.end ?? 1;
    const inbound = signal?.inbound ?? false;
    const progress = step(time, start, end);
    const travel = inbound ? 1 - progress : progress;
    const air = !!signal && time >= start && time < end;

    const launch = inbound
      ? 1 - step(time, end, end + 130)
      : step(time, start - 105, start);

    const power = signal
      ? inbound
        ? step(time, end - 90, end) * (1 - step(time, end + 100, end + 145))
        : step(time, start - 105, start) *
          (1 - step(time, start + 45, start + 310))
      : 0;

    const wire = part('line' + id);
    wire.style.opacity = String(power);
    wire.style.stroke = color;
    change(
      'line' + id,
      'stroke-dasharray',
      inbound ? `0 ${launch} 1 1` : `${launch} 1`
    );
    part('mouth' + id).style.fill = power > 0.3 ? color : paper;
    const width = signal && signal.message.length > 3 ? 94 : 58;
    const half = width / 2;
    const size = air ? step(Math.min(progress, 1 - progress), 0, 0.12) : 0;
    const x = 23 + 172 * travel + size * (0.5 - travel) * (width - 30);
    packet.style.opacity = air ? '1' : '0';
    packet.setAttribute('transform', `translate(${x} 0) scale(${size})`);
    packet.querySelector('text')!.textContent = signal?.message ?? '';
    const tag = part('tag' + id);
    tag.setAttribute(
      'd',
      `M${-half} -15H${half - 5}L${half + 5} 0L${half - 5} 15H${-half}Z`
    );
    tag.setAttribute('transform', inbound ? 'scale(-1 1)' : 'scale(1 1)');
    tag.style.fill = color;
    tag.style.stroke = color;
    Array.from(part('waves' + id).children).forEach((wave, index) => {
      const height = 21 + (inbound ? 8 - index : index) * 4.5;
      const left = 34 + index * 17;
      const strength = air ? pulse(travel, (index + 0.5) / 9, 0.36) : 0;
      const bow = inbound ? -19 : 19;
      wave.setAttribute(
        'd',
        `M${left} ${-height}q${bow} ${height} 0 ${2 * height}`
      );
      wave.setAttribute(
        'opacity',
        String((1 - disconnected) * (0.12 + 0.88 * strength))
      );
      wave.setAttribute('stroke-width', String(0.9 + strength * 2.7));
      wave.setAttribute('stroke', color);
    });
  }

  function receiverState(id: string, state: State) {
    const second = id === 'B';
    const { since } = state;
    const signals = second ? plan.b : plan.a;

    const disconnected = second
      ? step(time, 2310, 2760) - step(since, -190, 175)
      : 0;

    const arrival = signals
      .filter((signal) => !signal.inbound)
      .findLast((signal) => signal.end <= time);

    const elapsed = arrival ? time - arrival.end : Infinity;

    const received =
      signals.findLast((signal) => signal.seq && signal.end <= time)?.seq ?? 44;

    const offline = second && time >= 2310 && since < 0;
    const resync = second && plan.long && since >= 2660;
    const joining = second && since >= 0 && since < (plan.long ? 2660 : 1380);
    const replay = second && !plan.long && since >= 1380 && since < 4460;
    let status = 'LIVE';

    if (offline) {
      status = 'OFFLINE';
    } else if (resync) {
      status = 'RESYNC';
    } else if (joining) {
      status = 'REJOIN';
    } else if (replay) {
      status = 'REPLAY';
    }

    const strike = step(elapsed, 0, 85) - step(elapsed, 85, 330);
    const warning = offline || resync;
    const lamp = warning ? orange : joining ? ink : green;
    const angle = -23 - 57 * disconnected + (resync ? -40 : 88) * strike;
    change('needle' + id, 'transform', `rotate(${angle})`);
    change('knob' + id, 'transform', `rotate(${-106 * disconnected})`);
    change('antenna' + id, 'transform', `rotate(${-108 * disconnected})`);
    part('dial' + id).style.fill = warning
      ? amber
      : strike > 0.08
        ? mint
        : paper;
    part('display' + id).style.fill = warning
      ? amber
      : strike > 0.08
        ? mint
        : paper;
    part('seen' + id).style.fill = warning
      ? orange
      : strike > 0.08
        ? green
        : deep;
    label('seen' + id, '#' + received);
    label('label' + id, 'CLIENT ' + id + ' · ' + status);
    part('lamp' + id).style.fill = lamp;
    part('lamp' + id).style.stroke = lamp;
    part('status' + id).style.stroke = lamp;
    part('status' + id).style.fill = warning ? amber : joining ? wash : mint;
    part('label' + id).style.fill = lamp;
    transmission(id, signals, disconnected);

    return received;
  }

  function explain(state: State) {
    const { since, head } = state;

    if (time < 2310) {
      return [
        'LIVE',
        'Store the event, then send it to both clients.',
        'The right head records #45. The left head erases #41, keeping the newest four events.',
      ];
    }

    if (since < 0) {
      return [
        'OFFLINE',
        'B disconnects. A keeps receiving events.',
        `B last saw #45. ${head >= 50 ? 'The oldest retained event is now #47. B needs #46.' : 'The server keeps the newest four events, even while B is away.'}`,
      ];
    }

    if (since < 1380) {
      return [
        'RETURN',
        'B reconnects and asks for everything after #45.',
        'B sends its last sequence number with the subscription. The first event it needs is #46.',
      ];
    }

    if (plan.long) {
      return [
        'GAP',
        '#46 is gone. B must reload a snapshot.',
        'The retained events start at #47. The server reports a gap instead of sending a partial replay.',
      ];
    }

    if (since < 4460) {
      return [
        'REPLAY',
        'Only B receives the two missed events.',
        `The drum steps back to #46, then reads #47. A stays at #47.`,
      ];
    }

    if (since < 5330) {
      return [
        'CAUGHT UP',
        'Both clients now have #47.',
        'Replay left the retained events intact. The next live event goes to both clients.',
      ];
    }

    return [
      'LIVE',
      'Both clients receive #48 live.',
      'The server stores #48 once. The two subscribers continue from the same point.',
    ];
  }

  function render(milliseconds: number) {
    time = Math.min(plan.duration, Math.max(0, milliseconds));
    const state = stateAt(time);
    drum(state);
    valves();
    const a = receiverState('A', state);
    const b = receiverState('B', state);
    summary.textContent = a === b ? `A + B  ·  #${a}` : `A #${a}  /  B #${b}`;

    return explain(state);
  }

  const player = playback(render, () => player.select(plan.duration, 0, false));

  function selectGap(long: boolean) {
    plan = sequence(long);
    document
      .querySelector('#short')!
      .setAttribute('aria-pressed', String(!long));
    document.querySelector('#long')!.setAttribute('aria-pressed', String(long));
  }

  document.querySelector<HTMLButtonElement>('#return')!.onclick = () =>
    player.select(plan.duration, plan.reconnect);
  document.querySelector<HTMLButtonElement>('#short')!.onclick = () => {
    selectGap(false);
    player.select(plan.duration);
  };

  document.querySelector<HTMLButtonElement>('#long')!.onclick = () => {
    selectGap(true);
    player.select(plan.duration);
  };

  selectGap(plan.long);
  player.init(plan.duration);
}

initRadio();
