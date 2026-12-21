function initSemaphore() {
  const { params, room, colors, part, change, label, step, tone, playback } =
    window.createInstrument();

  const { ink, deep, paper, wash, green, mint, orange, amber, steel } = colors;
  const holderArt = part('holderArt');
  const queueArt = part('queueArt');
  const holder = document.getElementById('holder')!;
  const queue = document.getElementById('queue')!;

  const {
    crankX,
    driveX,
    axis,
    crankPitch,
    toolRod,
    steamRod,
    pinionRadius,
  }: typeof import('./press.ts').dimensions = JSON.parse(
    holderArt.dataset.dimensions!
  );

  const turn = 2 * Math.PI;
  const crankRadius = 24;
  const driveRadius = 20;
  const seat = -136;
  const floor = 196;
  const faceHeight = 42;
  const gateLift = 46;

  function repeat(count: number, render: (index: number) => string) {
    return Array.from({ length: count }, (_, index) => render(index)).join('');
  }

  function plate(id: string, value: string, color: string) {
    label(id, value);
    part(id + 'Plate').style.fill = color;
  }

  function rotate(id: string, degrees: number) {
    change(id, 'transform', `rotate(${degrees})`);
  }

  function createGrant(
    job: string,
    id: number,
    slot: number,
    at: number,
    finish: number,
    release = finish
  ) {
    return {
      job,
      id,
      slot,
      at,
      finish,
      release,
      arrival: at + 610,
      claim: at + 1230,
      confirmed: at + 1820,
      freed: release + 600,
    };
  }

  type Grant = ReturnType<typeof createGrant>;

  type Transfer = {
    client: string;
    from: number;
    until: number;
    caption: string;
    reply: boolean;
    color: string;
  };

  const firstRound = 1130;
  const grantLostAt = firstRound + 350;
  const secondRound = 5800;
  const expiry = 4400;

  function plan(mode: string) {
    const lost = mode === 'lost';
    const missed = mode === 'miss';
    const a = createGrant('A1', 1, 1, firstRound, 4860);

    const b = lost
      ? createGrant('B1', 3, 2, 4720, 8590)
      : createGrant('B1', 2, 2, firstRound, 6300, missed ? 8030 : 6300);

    const c = createGrant(
      'C1',
      lost ? 4 : 3,
      1,
      secondRound,
      lost ? 11890 : 11030
    );

    const next = createGrant(
      'B2',
      lost ? 5 : 4,
      2,
      lost ? 9450 : missed ? 8900 : 7750,
      lost ? 12930 : missed ? 12400 : 11400
    );

    const grants = [a, b, c, next];
    const transfers: Transfer[] = [];

    function send(
      client: string,
      from: number,
      until: number,
      caption: string,
      reply = false,
      color = ink
    ) {
      transfers.push({
        client,
        from,
        until,
        caption,
        reply,
        color,
      });
    }

    send('C', 100, 695, 'ASK · 1');
    send('B', 200, 795, 'ASK · 2');
    send('A', 320, 915, 'ASK · 1');
    send('C', firstRound, firstRound + 610, 'LIMIT', true, orange);

    if (lost) {
      send('B', firstRound, grantLostAt, 'G2 ×', true, orange);
      send('B', 4030, 4650, 'ASK · 2');
      send('C', 3950, 4570, 'ASK · 1');
      send('C', 4720, 5080, 'LIMIT', true, orange);
    } else {
      send('B', 4950, 5530, 'ASK · 1');
      send('B', secondRound, 6270, 'LIMIT', true, orange);
    }

    send('C', 5100, 5680, 'ASK · 1');
    const askAgain = Math.max(b.freed + 10, next.at - 790);
    send('B', askAgain, next.at - 35, 'ASK · 1');

    for (const entry of grants) {
      const client = entry.job[0];
      send(client, entry.at, entry.arrival, 'G' + entry.id + ' · 1', true);
      send(client, entry.arrival + 150, entry.claim, 'CLAIM 1');
      send(client, entry.claim + 35, entry.confirmed, 'CONFIRM', true, green);
      send(client, entry.release + 150, entry.freed, 'FREE 1', false, green);
    }

    const dropped = lost
      ? {
          ...createGrant('B1', 2, 2, firstRound, expiry),
          freed: expiry,
          claim: Infinity,
        }
      : null;

    const charges = dropped ? [dropped, ...grants] : grants;

    return {
      a,
      b,
      c,
      next,
      askAgain,
      grants,
      charges,
      transfers,
      missed,
      lost,
      end: next.freed + 700,
    };
  }

  const initialMode = params.has('lost')
    ? 'lost'
    : params.has('miss')
      ? 'miss'
      : 'fair';

  let shop = plan(initialMode);
  let time = 0;

  let closeup = params.has('view')
    ? params.get('view') === 'queue'
    : queueArt.getAttribute('display') !== 'none';

  function tokenState(id: string, slot: number) {
    const grant = shop.charges.find(
      (item) => item.slot === slot && time >= item.at && time < item.freed
    );

    const rotations = shop.charges
      .filter((item) => item.slot === slot)
      .reduce(
        (sum, item) =>
          sum +
          step(time, item.at, item.at + 300) +
          step(time, item.freed, item.freed + 300),
        0
      );

    rotate(id + 'Wheel', rotations * 90);
    const claimed = grant && time >= grant.claim;

    if (!closeup) {
      const held = shop.charges.filter((item) => item.slot === slot);
      let heldAmount = 0;
      let claimedAmount = 0;

      for (const entry of held) {
        const release = step(time, entry.freed, entry.freed + 230);
        heldAmount += step(time, entry.at, entry.at + 230) - release;

        if (Number.isFinite(entry.claim)) {
          claimedAmount += step(time, entry.claim, entry.claim + 195) - release;
        }
      }

      const slide = 18 * (heldAmount - 1);
      change('pawl' + slot, 'transform', `translate(${slide} 0)`);

      const spring = repeat(
        8,
        (i) => `L${-97 + ((26 + slide) * (i + 1)) / 9} ${i % 2 ? 8 : -8}`
      );

      change('spring' + slot, 'd', `M-97 0${spring}L${-71 + slide} 0`);
      change(
        'rack' + slot,
        'transform',
        `translate(${22 * (1 - claimedAmount)} 0)`
      );
      part('dog' + slot).style.fill = claimed ? green : steel;
    }

    const expiring =
      shop.lost && slot === 2 && time >= grantLostAt && time < expiry;

    change(id + 'Timer', 'opacity', Number(expiring));
    change(
      id + 'Timer',
      'stroke-dasharray',
      `${Math.max(0, (expiry - time) / (expiry - grantLostAt))} 1`
    );
    label(id + 'Owner', grant ? grant.job[0] : '—');
    label(id + 'Grant', grant ? 'GRANT ' + grant.id : 'SLOT ' + slot);
    label(id + 'State', !grant ? 'FREE' : claimed ? 'CLAIMED' : 'RESERVED');
    part(id + 'Disc').style.fill = !grant ? paper : claimed ? mint : wash;
    part(id + 'Disc').style.stroke = claimed ? green : ink;
    part(id + 'Owner').style.fill = claimed ? green : deep;
  }

  function currentB() {
    return time >= shop.askAgain ? shop.next : shop.b;
  }

  function jobStatus(entry: Grant) {
    if (time < entry.arrival) {
      return 'QUEUED';
    }

    if (time < entry.confirmed) {
      return 'CLAIMING';
    }

    if (time < entry.finish) {
      return 'ADMITTED';
    }

    if (time < entry.release) {
      return 'HOOK MISSED';
    }

    return time < entry.freed ? 'RELEASING' : 'RELEASED';
  }

  function traffic(id: string, transfer: Transfer | undefined) {
    const path = part(id + 'Flow');
    const packet = part(id + 'Packet');

    const missing =
      shop.lost &&
      (id === 'rpcB' || id === 'reply') &&
      time >= grantLostAt &&
      time < 2280;

    change(id + 'Loss', 'opacity', missing ? 1 - step(time, 1960, 2280) : 0);

    if (missing && path instanceof SVGPathElement) {
      const middle = path.getPointAtLength(path.getTotalLength() / 2);
      change(id + 'Loss', 'transform', `translate(${middle.x} ${middle.y})`);
    }

    packet.style.opacity = transfer ? '1' : '0';
    path.style.opacity = packet.style.opacity;

    if (!transfer || !(path instanceof SVGPathElement)) {
      return;
    }

    const { from, until, reply, color, caption } = transfer;
    const fraction = step(time, from, until);
    const position = reply ? fraction : 1 - fraction;
    const length = path.getTotalLength();
    const lost = caption === 'G2 ×';
    const x = lost ? position * 0.5 : position;
    const { x: pointX, y } = path.getPointAtLength(x * length);
    const scale = step(Math.min(fraction, 1 - fraction), 0, 0.16);
    change(
      id + 'Packet',
      'transform',
      `translate(${pointX} ${y}) scale(${scale})`
    );
    change(id + 'Flow', 'stroke-dasharray', reply ? `${x} 1` : `0 ${x} 1 1`);
    path.style.stroke = color;
    const tag = part(id + 'Tag');
    tag.style.fill = color;
    tag.style.stroke = color;
    label(id + 'Text', (reply ? '↓ ' : '↑ ') + caption);
  }

  const radiansToDegrees = 180 / Math.PI;

  function driveLink(
    id: string,
    x: number,
    radius: number,
    length: number,
    angle: number
  ) {
    const offset = radius * Math.sin(angle);
    const height = axis - radius * Math.cos(angle);
    const rise = Math.sqrt(length * length - offset * offset);
    const tilt = Math.atan2(offset, rise) * radiansToDegrees;
    change(
      id,
      'transform',
      `translate(${x + offset} ${height}) rotate(${tilt})`
    );

    return height + rise;
  }

  const couplingTime = 155;
  const gateTime = 375;
  const workStarts = 775;
  const workEnds = 270;
  const feedDistance = crankX - seat;
  const pressTravel = turn * crankPitch;

  function machineCycle(entry: Grant) {
    const begin = entry.confirmed;
    const advance = step(time, begin + gateTime, begin + 740);
    const work = step(time, begin + workStarts, entry.finish - workEnds);
    const eject = step(time, entry.finish - 165, entry.finish);

    const clutch =
      step(time, begin, begin + couplingTime) -
      step(time, entry.finish - 190, entry.finish);

    const lift =
      step(time, begin + couplingTime, begin + gateTime) -
      step(time, begin + 965, begin + 1165);

    const feed = advance - step(time, begin + 750, begin + 955);

    const shelf =
      entry === shop.b
        ? step(time, begin + 950, begin + 1160) -
          step(time, begin + 1450, begin + 1610)
        : 0;

    const jaws =
      step(time, entry.finish - 265, entry.finish - 165) -
      step(time, entry.finish, entry.finish + 165);

    const behind =
      entry === shop.next
        ? 1 - step(time, shop.b.confirmed + 1160, shop.b.confirmed + 1450)
        : 0;

    const x = seat + feedDistance * advance;
    const y = floor - faceHeight / 2 - 49 * behind + faceHeight * eject;

    return {
      work,
      clutch,
      lift,
      feed,
      shelf,
      jaws,
      x,
      y,
    };
  }

  function moveGate(
    id: string,
    gate: number,
    feed: number,
    shelf: number,
    jaws: number
  ) {
    const shift = -gateLift * gate;
    const angle = (-shift / pinionRadius) * radiansToDegrees;
    rotate(id + 'Pinion', angle);
    rotate(id + 'Gear', angle);
    change(id + 'GateBelt', 'stroke-dashoffset', shift / 2);
    change(id + 'Gate', 'transform', `translate(0 ${shift})`);
    change(id + 'Pin', 'transform', `translate(0 ${shift})`);
    change(id + 'PushRod', 'width', 16 + feed * feedDistance);
    change(id + 'Pusher', 'transform', `translate(${feed * feedDistance} 0)`);

    for (const side of [-1, 1]) {
      change(
        id + 'Shelf' + side,
        'transform',
        `translate(${side * shelf * 40} 0)`
      );
      change(
        id + 'Door' + side,
        'transform',
        `translate(${side * jaws * 34} 0)`
      );
    }

    const spring = repeat(
      12,
      (i) => `L${-93 + (i % 2 ? 4 : -4)} ${85 + ((49 + shift) * (i + 1)) / 13}`
    );

    change(id + 'Spring', 'd', `M-93 85${spring}L-93 ${134 + shift}`);
  }

  function showMachine(id: string, entries: Grant[]) {
    let progress = 0;
    let gate = 0;
    let feed = 0;
    let shelf = 0;
    let coupled = 0;
    let flash = 0;
    let jaws = 0;

    for (const entry of entries) {
      const cycle = machineCycle(entry);
      const job = id + entry.job;
      change(job, 'transform', `translate(${cycle.x} ${cycle.y})`);
      change(job, 'opacity', Number(time < entry.finish));
      const admitted = time >= entry.confirmed;
      const claiming = time >= entry.arrival && !admitted;
      part(job + 'Face').style.fill = admitted
        ? mint
        : claiming
          ? steel
          : paper;
      part(job + 'Text').style.fill = admitted ? green : deep;
      change(job + 'Punch', 'opacity', Number(cycle.work >= 0.5));
      progress += cycle.work;
      gate += cycle.lift;
      feed += cycle.feed;
      shelf += cycle.shelf;
      coupled += cycle.clutch;
      jaws += cycle.jaws;
      flash += step(cycle.work, 0.47, 0.5) - step(cycle.work, 0.5, 0.61);
    }

    rotate(id + 'Crank', 360 * progress);
    rotate(id + 'Wheel', 720 * progress);
    change(id + 'Belt', 'stroke-dashoffset', -progress * pressTravel);

    const top = driveLink(
      id + 'Link',
      crankX,
      crankRadius,
      toolRod,
      progress * turn
    );

    const piston = driveLink(
      id + 'Conrod',
      driveX,
      driveRadius,
      steamRod,
      2 * progress * turn
    );

    change(id + 'Piston', 'transform', `translate(0 ${piston})`);
    change(id + 'Tool', 'transform', `translate(0 ${top})`);
    const downstroke = 0.5 + 0.5 * Math.tanh(5 * Math.sin(2 * progress * turn));
    change(id + 'Upper', 'height', piston - 139);
    change(id + 'Upper', 'opacity', coupled * downstroke * 0.43);
    change(id + 'Inlet', 'opacity', coupled * downstroke);
    change(id + 'Pressure', 'y', piston + 6);
    change(id + 'Pressure', 'height', 183 - piston);
    change(id + 'Pressure', 'opacity', coupled * (1 - downstroke) * 0.43);
    change(id + 'Supply', 'stroke-dasharray', `${coupled} 1`);
    change(id + 'Supply', 'opacity', coupled);
    change(id + 'Steam', 'opacity', coupled);
    change(id + 'Steam', 'stroke-dashoffset', -time * 0.07);
    rotate(id + 'Valve', 90 * coupled);
    moveGate(id, gate, feed, shelf, jaws);
    change(id + 'Jaw', 'transform', `translate(${-21 * (1 - coupled)} 0)`);
    part(id + 'Lamp').style.fill = coupled > 0.95 ? green : paper;
    part(id + 'Hub').style.fill = coupled > 0.95 ? mint : paper;
    change(id + 'Impact', 'opacity', flash);
  }

  function showHolder() {
    const lost = shop.lost && time >= grantLostAt && time < expiry;
    const sweep = shop.lost && time >= expiry - 600 && time < expiry + 300;
    change('sweep', 'opacity', Number(shop.lost));
    label(
      'budgetLabel',
      lost ? 'CLAIM DEADLINE' : sweep ? 'ALARM · RECLAIM' : 'TWO SHARED PERMITS'
    );
    change('reclaim', 'opacity', Number(sweep));
    change(
      'reclaim',
      'stroke-dasharray',
      `${step(time, expiry - 600, expiry)} 1`
    );

    for (const id of ['A', 'B', 'C']) {
      const entry = id === 'B' ? currentB() : id === 'A' ? shop.a : shop.c;
      const entries = shop.grants.filter((item) => item.job[0] === id);

      const message = shop.transfers.find(
        (item) => item.client === id && item.from <= time && time < item.until
      );

      traffic('rpc' + id, message);

      const crossing =
        message && time > message.from + 40 && time < message.until - 40;

      part('port' + id).style.fill = crossing ? message.color : paper;
      part('port' + id).style.stroke = crossing ? message.color : ink;

      if (id === 'B') {
        part('poolPort').style.fill = crossing ? message.color : paper;
      }

      showMachine('cell' + id, entries);
      const waiting = entries.find((item) => time < item.arrival);
      const age = waiting ? shop.grants.indexOf(waiting) + 1 : 0;

      const running = entries.find(
        (item) => time >= item.confirmed && time < item.finish
      );

      const engaging = entries.reduce(
        (amount, job) =>
          amount +
          step(time, job.confirmed, job.confirmed + couplingTime) -
          step(time, job.confirmed + 275, job.confirmed + 490),
        0
      );

      change('admission' + id, 'stroke-dasharray', `${engaging} 1`);
      change('admission' + id, 'opacity', Number(engaging > 0));
      part('live' + id).style.fill = running ? green : paper;
      const blocked = entry === shop.c && time >= 1740 && time < secondRound;
      const missing = lost && id === 'B';
      const status = jobStatus(entry);
      let action = status;

      if (running) {
        action = `${entry.job} · ENGAGED`;
      } else if (missing) {
        action = 'GRANT REPLY LOST';
      } else if (blocked) {
        action = 'LIMIT · LOCKED';
      } else if (time >= entry.at && time < entry.arrival) {
        action = `G${entry.id} · GRANTED`;
      } else if (status === 'QUEUED' || status === 'CLAIMING') {
        action = `${entry.job} · ${status}`;
      }

      const fill =
        missing || blocked || status === 'HOOK MISSED'
          ? amber
          : running
            ? mint
            : paper;

      plate('status' + id, action, fill);

      const detail = age
        ? `OLDEST #0${age}`
        : running
          ? 'RUNNING'
          : status === 'CLAIMING'
            ? 'WAIT FOR ACK'
            : 'NO DEMAND';

      label('client' + id, detail);
    }
  }

  function reportCount(name: string, known: boolean, at: number) {
    const reported = known && time >= at;
    label(name + 'Before', known ? '0' : '—');
    label(name, '1');
    change(
      name + 'Roll',
      'transform',
      `translate(0 ${reported ? -28 * step(time, at, at + 145) : 0})`
    );
    part(name + 'Plate').style.fill = reported ? mint : paper;
  }

  function showQueue() {
    const { b, next } = shop;
    const entry = currentB();
    const lost = shop.lost && time >= grantLostAt && time < expiry;

    const active = shop.transfers.filter(
      (item) => item.client === 'B' && time >= item.from && time < item.until
    );

    traffic(
      'demand',
      active.find((item) => !item.reply)
    );
    traffic(
      'reply',
      active.find((item) => item.reply)
    );

    for (const [index, name] of ['request', 'response'].entries()) {
      const packet = active.find((item) => item.reply === Boolean(index));

      for (const end of ['Client', 'Holder']) {
        const port = part(name + end);
        port.style.fill = packet ? packet.color : paper;
        port.style.stroke = packet ? packet.color : ink;
      }
    }

    showMachine('local', [b, next]);
    const claiming = time >= entry.arrival && time < entry.confirmed;
    const reporting = time >= entry.release && time < entry.freed;
    const checking = time >= entry.finish && time < entry.release;
    const known = time >= entry.arrival && time < entry.freed;
    const syncing = reporting || claiming;
    reportCount('claims', known, entry.arrival);
    reportCount('releases', known, entry.release);
    label('report', syncing ? 'OUTBOX · SENDING' : 'OUTBOX · IDLE');
    part('report').style.fill = syncing ? green : deep;
    label(
      'grantId',
      known
        ? `GRANT G${entry.id} · ${entry.job}`
        : lost
          ? 'NO GRANT RECEIVED'
          : 'COUNTS PER GRANT'
    );
    const start = reporting ? entry.release : entry.arrival;

    const pressure =
      active.some((item) => !item.reply) || claiming || reporting || checking;

    change('steam', 'opacity', Number(pressure));
    change('steamDash', 'opacity', Number(pressure));
    change('steamDash', 'stroke-dashoffset', -time * 0.08);
    change('verify', 'opacity', Number(checking));
    change(
      'verify',
      'stroke-dasharray',
      `${step(time, b.release - 1000, b.release)} 1`
    );
    const requesting = active.some((item) => item.caption.startsWith('ASK'));

    const activeJob = [b, next].find(
      (item) => time >= item.confirmed && time < item.finish
    );

    let status = 'WAITING';

    if (time >= next.freed) {
      status = 'IDLE';
    } else if (checking) {
      status = 'finished(ids)';
    } else if (requesting) {
      status = 'request()';
    } else if (syncing) {
      status = 'sync()';
    } else if (activeJob) {
      status = 'admit(items)';
    }

    label('function', status);

    const press =
      step(time, start, start + 140) - step(time, start + 170, start + 390);

    change('stamp', 'transform', `translate(0 ${18 * press})`);
    change('stampPressure', 'height', 18 * press);
    change('stampPressure', 'opacity', 0.38 * press);
    const admitAt = activeJob?.confirmed ?? 0;
    const admit = step(time, admitAt, admitAt + couplingTime);
    change('trip', 'stroke-dasharray', `${admit} 1`);
    change(
      'trip',
      'opacity',
      activeJob ? 1 - step(time, admitAt + couplingTime, admitAt + 550) : 0
    );
    const atHead = time < b.confirmed ? b : next;
    const queued = time < atHead.confirmed;
    plate(
      'head',
      queued ? `${atHead.job} · ${jobStatus(atHead)}` : 'QUEUE EMPTY',
      queued ? wash : paper
    );
    plate(
      'tail',
      time < b.confirmed
        ? 'B2 · QUEUED'
        : time < b.confirmed + 1450
          ? 'B2 · ADVANCING'
          : 'TAIL EMPTY',
      time < b.confirmed + 1450 ? wash : paper
    );
    const missed = time >= b.finish && time < b.release;

    const state = activeJob
      ? activeJob.job + ' · ADMITTED'
      : missed
        ? 'B1 · STILL CHARGED'
        : time >= next.finish
          ? 'B2 · FINISHED'
          : time >= b.finish
            ? 'B1 · FINISHED'
            : 'IDLE';

    plate('run', state, missed ? amber : activeJob ? mint : paper);
    plate(
      'worker',
      activeJob
        ? 'CLUTCH ENGAGED'
        : lost
          ? 'REPLY LOST'
          : claiming
            ? 'AWAIT CONFIRMATION'
            : 'CLUTCH OPEN',
      activeJob ? mint : lost ? amber : paper
    );
  }

  function drawPool() {
    const charged = shop.charges.filter(
      (item) => item.at <= time && time < item.freed
    ).length;

    const dial = shop.charges.reduce(
      (amount, item) =>
        amount +
        step(time, item.at, item.at + 300) -
        step(time, item.freed, item.freed + 300),
      0
    );

    const text = charged + ' / 2';

    if (closeup) {
      label('localTotal', text);
      part('localPoolFace').style.fill = charged === 2 ? steel : paper;
    } else {
      rotate('poolNeedle', -104 + 104 * dial);
      label('total', text);
      part('totalFace').style.fill = charged === 2 ? steel : paper;
    }

    tokenState(closeup ? 'q1' : 'p1', 1);
    tokenState(closeup ? 'q2' : 'p2', 2);

    const active = shop.grants.filter(
      (item) => item.confirmed <= time && time < item.finish
    ).length;

    label('summary', `${charged} CHARGED · ${active} RUNNING`);
  }

  function describe() {
    const { b, next, lost, missed } = shop;

    if (time < firstRound) {
      return closeup
        ? [
            'REQUEST',
            'Two jobs are queued inside client DO B.',
            'B keeps the jobs in its own SQLite table. Its request sends demand and the oldest enqueue time to a different DO.',
          ]
        : [
            'ROUND',
            'Three client DOs share two permits.',
            'C asks first. A1 and B1 have waited longer, so their clients win this round. The jobs stay in their own DOs.',
          ];
    }

    if (lost && time < b.at) {
      if (time >= expiry) {
        return [
          'SWEEP',
          'The holder reclaims the unclaimed permit.',
          'The Scheduler alarm returns slot 2. B still has its original jobs and asks again.',
        ];
      }

      return [
        'LOST',
        'B’s grant reply never arrives.',
        'The holder still charges slot 2. B cannot claim the grant or start B1. Unclaimed capacity expires after the grant window.',
      ];
    }

    if (time < b.arrival) {
      return [
        'RESERVE',
        lost ? 'B gets a fresh grant.' : 'A and B reserve the entire pool.',
        'A grant counts against the pool before the reply arrives. B1 stays behind the gate until the holder confirms the claim.',
      ];
    }

    if (time >= b.claim && time < b.confirmed) {
      return [
        'SYNC',
        'Claim recorded. B is still waiting.',
        'The holder has charged the permit. B cannot admit B1 until the confirmation crosses back into its DO.',
      ];
    }

    if (time < b.confirmed) {
      return [
        'CLAIM',
        'B1 claims its grant. The gate stays shut.',
        'B stores the claim and stages its report in one local transaction. Its Outbox sends the count to the holder over RPC.',
      ];
    }

    if (missed && time >= b.finish && time < b.release) {
      return [
        'MISSED',
        'B1 has finished but still holds its permit.',
        'The completion hook was missed. The queue checks the operation’s durable result with finished(ids).',
      ];
    }

    if (time >= b.release && time < b.freed) {
      return [
        'RELEASE',
        missed ? 'The check finds B1 finished.' : 'B reports that B1 finished.',
        'The Outbox reports 1 claimed and 1 released for this grant. Only the holder can free the slot.',
      ];
    }

    if (lost && time >= b.confirmed && time < b.confirmed + 1050) {
      return [
        'RECOVER',
        'B1 starts on the replacement grant.',
        'The expired grant never admitted a job. B1 kept its place in the local queue.',
      ];
    }

    if (time < shop.a.finish) {
      return [
        'ADMIT',
        closeup
          ? 'B1 feeds into the press. B2 is next.'
          : 'Two presses start. C must wait.',
        closeup
          ? 'The holder confirmed B1. Its admission is recorded before the queue calls admit().'
          : 'B2 and C1 remain queued on their clients. No third job can be admitted while both slots are charged.',
      ];
    }

    if (time < secondRound) {
      return [
        'FREE',
        'A finishes and reports one release.',
        'C asks again. Its oldest job predates B2, so C is next. The holder does not keep a waiting job list.',
      ];
    }

    if (time >= b.freed && time < next.at) {
      return [
        'REQUEST',
        'B asks again for B2.',
        'B2 stayed in the local queue. A fresh request carries its demand and original enqueue time.',
      ];
    }

    if (time < next.at) {
      return [
        'HANDOFF',
        'C gets the capacity A freed.',
        'B2 waits for capacity. Once B1’s release is processed, B can request the remaining slot.',
      ];
    }

    if (time < next.confirmed) {
      return [
        'CLAIM',
        'Now B2 has its own grant.',
        'The holder reserves capacity. B then records the local claim and waits for the holder’s confirmation.',
      ];
    }

    if (time >= next.finish && time < next.freed) {
      return [
        'RELEASE',
        'B2 has finished. Its release is on the way.',
        'The slot stays charged until the holder applies the cumulative report.',
      ];
    }

    if (time < next.freed) {
      return [
        'ADMIT',
        'The clutch engages for B2.',
        'C1 and B2 may overlap. The holder accounts for their releases under separate grants.',
      ];
    }

    return [
      'FREE',
      'All four jobs finished. Both slots are free.',
      'The budget belonged to the account, not to an individual queue. Each queue kept its own waiting jobs.',
    ];
  }

  function draw(ms: number): string[] {
    time = Math.min(shop.end, Math.max(0, ms));
    drawPool();

    if (closeup) {
      showQueue();
    } else {
      showHolder();
    }

    return describe();
  }

  function soundMotion(before: number, now: number) {
    const crossed = (at: number) => before < at && now >= at;

    for (const entry of shop.grants) {
      if (closeup && entry.job[0] !== 'B') {
        continue;
      }

      if (crossed(entry.confirmed + couplingTime)) {
        tone(560, 0.19, 0.05);
      }

      if (
        crossed((entry.confirmed + workStarts + entry.finish - workEnds) / 2)
      ) {
        tone(132, 0.3, 0.14);
      }

      if (crossed(entry.freed)) {
        tone(1030, 0.32, 0.025);
      }
    }

    if (shop.lost && crossed(expiry)) {
      tone(355, 0.28, 0.08);
    }
  }

  const player = playback(
    draw,
    () => player.select(shop.end, 0, false),
    soundMotion
  );

  function nextEvent() {
    const { b, next, lost, missed } = shop;

    const events = [
      firstRound + 275,
      b.arrival + 330,
      b.claim + 300,
      b.confirmed + 220,
      b.confirmed + 740,
      (b.confirmed + workStarts + b.finish - workEnds) / 2,
      b.finish + 295,
      b.freed + 50,
      secondRound + 280,
      next.at + 300,
      next.confirmed + 240,
      next.finish + 300,
      shop.end,
    ];

    if (lost) {
      events.push(1840, expiry + 130, b.at + 300);
    }

    if (missed) {
      events.push(b.release - 310, b.release + 350);
    }

    const nextTime = events
      .sort((left, right) => left - right)
      .find((event) => event > time + 40);

    player.select(shop.end, nextTime ?? 0, false);
  }

  document.querySelector<HTMLButtonElement>('#step')!.onclick = nextEvent;

  const scenarios = ['fair', 'lost', 'miss'];

  function markScenario(mode: string) {
    for (const id of scenarios) {
      document
        .getElementById(id)!
        .setAttribute('aria-pressed', String(mode === id));
    }
  }

  for (const id of scenarios) {
    document.getElementById(id)!.onclick = () => {
      shop = plan(id);
      markScenario(id);
      player.select(shop.end);
    };
  }

  function showView() {
    change('holderArt', 'display', closeup ? 'none' : 'inline');
    change('queueArt', 'display', closeup ? 'inline' : 'none');
    holder.setAttribute('aria-pressed', String(!closeup));
    queue.setAttribute('aria-pressed', String(closeup));
    const active = closeup ? queueArt : holderArt;
    room.setAttribute('aria-label', active.dataset.description!);
  }

  function switchView(insideB: boolean) {
    closeup = insideB;
    showView();
    player.select(shop.end, time, player.playing);

    if (window.parent !== window) {
      window.parent.postMessage(
        { type: 'blueprint-semaphore-view', queue: insideB },
        location.origin
      );

      return;
    }

    const url = new URL(location.href);
    url.searchParams.set('view', insideB ? 'queue' : 'holder');
    history.replaceState(null, '', url);
  }

  holder.onclick = () => switchView(false);
  queue.onclick = () => switchView(true);

  for (const control of [part('inspectB'), part('inspectHolder')]) {
    const activate = () => {
      switchView(control.id === 'inspectB');
      part(closeup ? 'inspectHolder' : 'inspectB').focus({
        preventScroll: true,
      });
    };

    control.addEventListener('click', activate);
  }

  markScenario(initialMode);
  showView();
  player.init(shop.end);
}

initSemaphore();
