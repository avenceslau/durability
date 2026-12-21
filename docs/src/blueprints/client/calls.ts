function initReceiver() {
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
  const { ink, deep, paper, wash, green, mint, orange, amber } = colors;
  const duration = 12800;
  let timeout = params.has('timeout');
  const drop = 3350;
  const second = 4700;
  const expires = 6820;
  const opening = 7230;
  const online = 7860;
  const delivered = 11700;

  function explain() {
    if (time < 570) {
      return [
        'READY',
        'Receiver B has a live connection.',
        'The browser is about to send save(). Watch the item counter on the left and the two call slips on the right.',
      ];
    }

    if (time < 2150) {
      return [
        'SEND',
        'Receiver B sends a save() call.',
        'Call 01 has left the browser. The client keeps a pending promise while it waits for the reply.',
      ];
    }

    if (time < drop) {
      return [
        'SAVED',
        'The object saves the item.',
        'The server has made the change, but the reply still has to get back to B.',
      ];
    }

    if (time < second) {
      return [
        'DROP',
        'The reply is lost. The client rejects call 01.',
        'SocketConnectionLostError means the outcome is unknown to B. Retrying could repeat the change.',
      ];
    }

    if (timeout && time >= expires) {
      return [
        'TIMEOUT',
        time < online
          ? 'The waiting call expires before the link reopens.'
          : 'The radio reconnects with nothing to send.',
        'Call 02 hit its local deadline. It rejected with SocketTimeoutError without ever reaching the object.',
      ];
    }

    if (time < online) {
      return [
        'WAIT',
        'A new list() call waits behind the closed gate.',
        timeout
          ? 'The timeout for this call is shorter than the wait for a connection.'
          : 'Call 02 is still unsent. It can wait in this tab while the client backs off and reconnects.',
      ];
    }

    if (time < delivered) {
      return [
        'REOPEN',
        'Only the unsent call leaves the radio.',
        'B sends list() for the first time. It does not repeat save(). The server still has one item.',
      ];
    }

    return [
      'RESULT',
      'One saved item. No duplicate call.',
      'The list() result shows the current state. The original save() promise is still rejected.',
    ];
  }

  function receipt(
    id: string,
    at: number,
    state: string,
    color: string,
    fill: string
  ) {
    const amount = step(time, at - 320, at);
    change('paper' + id, 'opacity', amount);
    change('paper' + id, 'transform', `translate(0 ${-10 * (1 - amount)})`);
    change('wheel' + id + 'L', 'transform', `rotate(${amount * 160})`);
    change('wheel' + id + 'R', 'transform', `rotate(${-amount * 160})`);
    part('plate' + id).style.fill = fill;
    part('plate' + id).style.stroke = color;
    part('result' + id).style.fill = color;
    label('result' + id, state);
  }

  function calls() {
    if (time < drop) {
      receipt('1', 0, time < 570 ? 'READY' : 'SENT · WAITING', deep, wash);
    } else {
      receipt('1', 0, 'LOST · UNKNOWN', orange, amber);
    }

    if (timeout && time >= expires) {
      receipt('2', second, 'TIMED OUT', orange, amber);
    } else if (time < online) {
      receipt('2', second, 'UNSENT', deep, wash);
    } else if (time < delivered) {
      receipt('2', second, 'SENT · WAITING', deep, wash);
    } else {
      receipt('2', second, 'RESULT · 1 ITEM', green, mint);
    }
  }

  function mechanism() {
    const off = time >= drop && time < online;
    const folded = step(time, drop, drop + 470) - step(time, opening, online);

    const gate =
      step(time, drop, drop + 250) - step(time, online, online + 215);

    const wound = step(time, drop, drop + 260);

    const remaining =
      wound -
      Math.min(1, Math.max(0, (time - drop - 260) / (opening - drop - 260)));

    const hit = timeout
      ? 0
      : step(time, delivered, delivered + 80) -
        step(time, delivered + 80, delivered + 320);

    change('aerial', 'transform', `rotate(${-113 * folded})`);
    change('needle', 'transform', `rotate(${33 - 104 * folded + 27 * hit})`);
    change('tuning', 'transform', `rotate(${135 * folded})`);
    change('upper', 'transform', `translate(0 ${-20 * (1 - gate)})`);
    change('lower', 'transform', `translate(0 ${20 * (1 - gate)})`);
    change('hand', 'transform', `rotate(${-310 * remaining})`);
    change('escapement', 'transform', `rotate(${310 * remaining})`);
    change('arc', 'stroke-dasharray', `${(remaining * 310) / 360} 1`);
    part('arc').style.stroke = orange;
    part('linkLight').style.fill = off ? amber : mint;
    part('linkLight').style.stroke = off ? orange : green;
    part('status').style.fill = off ? orange : green;
    label(
      'status',
      off ? (time < opening ? 'DISCONNECTED' : 'CONNECTING') : 'CONNECTED'
    );
    label(
      'backoff',
      off ? (time < opening ? 'BACKOFF' : 'OPENING') : 'TIMER · IDLE'
    );
    label('saved', time >= 2150 ? '01' : '00');
    part('ledger').style.fill = time >= 2150 ? mint : paper;
  }

  function signal() {
    const first = time < second;
    const reply = first ? time >= 2740 : time >= 10060;
    const begin = first ? (reply ? 2740 : 570) : reply ? 10060 : online;
    const end = first ? (reply ? drop : 2150) : reply ? delivered : 9660;
    const visible = time >= begin && time < end && (first || !timeout);
    const progress = step(time, begin, end);
    const origin = first ? 680 : 1018;
    let x = origin + (320 - origin) * progress;

    if (reply) {
      x = 320 + ((first ? 385 : origin) - 320) * progress;
    } else if (!first && time >= second && time < online) {
      x = 1018 - 396 * step(time, second, second + 970);
    } else if (!first) {
      x = 622 - 302 * step(time, online + 215, end);
    }

    const queued = time >= second && time < (timeout ? expires : online);
    const color = reply ? green : ink;
    const air = visible && x >= 320 && x <= 463;

    const lost =
      step(time, drop, drop + 70) - step(time, drop + 620, drop + 920);

    change('lost', 'opacity', lost);
    change(
      'lost',
      'transform',
      `translate(385 ${270 - 58 * step(time, drop, drop + 275)})`
    );
    change('frame', 'opacity', Number(visible || queued));
    change('frame', 'transform', `translate(${x} 270)`);
    change(
      'flow',
      'transform',
      visible && reply ? 'translate(1650 0) scale(-1 1)' : 'translate(0 0)'
    );
    change('border', 'transform', reply ? 'scale(1 1)' : 'scale(-1 1)');
    part('border').style.fill = color;
    part('border').style.stroke = color;
    label(
      'message',
      first ? (reply ? 'OK' : '01 SAVE') : reply ? '1 ITEM' : '02 LIST'
    );
    part('mouth').style.fill = air ? color : paper;

    for (const [index, wave] of Array.from(part('waves').children).entries()) {
      const pos = 340 + index * 17;
      const spread = 22 + (reply ? index : 6 - index) * 5;
      const intensity = air ? pulse(x, pos, 59) : 0;
      wave.setAttribute(
        'd',
        `M${pos} ${270 - spread}q${reply ? 15 : -15} ${spread} 0 ${spread * 2}`
      );
      wave.setAttribute('stroke', color);
      wave.setAttribute(
        'opacity',
        String(time >= drop && time < online ? 0 : 0.15 + 0.85 * intensity)
      );
      wave.setAttribute('stroke-width', String(1 + 2 * intensity));
    }

    const power =
      pulse(time, 2150, 380) +
      pulse(time, 2740, 360) +
      (timeout ? 0 : pulse(time, 9660, 420) + pulse(time, 10060, 360));

    for (const glow of room.querySelectorAll<SVGElement>('.aura')) {
      glow.style.opacity = String(0.17 + 0.83 * power);
    }
  }

  function render(milliseconds: number) {
    time = Math.min(duration, Math.max(0, milliseconds));
    mechanism();
    calls();
    signal();

    summary.textContent = `CALLS SENT · ${Number(time >= 570) + Number(!timeout && time >= online)}`;

    return explain();
  }

  const player = playback(render, () => player.select(duration, 0, false));

  function scenario(expire: boolean) {
    timeout = expire;
    document
      .querySelector('#reconnect')!
      .setAttribute('aria-pressed', String(!expire));
    document
      .querySelector('#timeout')!
      .setAttribute('aria-pressed', String(expire));
  }

  document.querySelector<HTMLButtonElement>('#drop')!.onclick = () =>
    player.select(duration, drop);
  document.querySelector<HTMLButtonElement>('#reconnect')!.onclick = () => {
    scenario(false);
    player.select(duration);
  };

  document.querySelector<HTMLButtonElement>('#timeout')!.onclick = () => {
    scenario(true);
    player.select(duration);
  };

  scenario(timeout);
  player.init(duration);
}

initReceiver();
