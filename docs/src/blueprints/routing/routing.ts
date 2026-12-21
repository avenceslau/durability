(function initRouting() {
  // The shared blueprint clock scales animation timestamps after the diagram loads.
  const requestFrame = window.requestAnimationFrame.bind(window);
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const params = new URLSearchParams(location.search);
  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const playbackSpeed = document.querySelector<HTMLSelectElement>('#speed')!;
  const heading = document.querySelector('#routing h2')!;

  const views = document.querySelectorAll<HTMLButtonElement>(
    '#routing [data-view]'
  );

  const bands = Array.from(
    document.querySelectorAll<SVGCircleElement>('#rt-big-svg [data-angle]')
  );

  const tracks = bands.map((band) => band.r.baseVal.value);
  const angles = bands.map((band) => Number(band.dataset.angle));

  const ink = 'var(--ink)';
  const blue = 'var(--wash)';
  const paper = 'var(--paper)';
  const steel = 'var(--steel)';
  const deep = 'var(--deep)';
  const green = 'var(--ok)';
  const mint = 'var(--ok-tint)';
  const warn = 'var(--warn)';
  const warm = 'var(--warm)';
  const faint = 'var(--ink-soft)';

  function part(id: string) {
    const element = document.getElementById(id);

    if (!element) {
      throw new Error(`Missing part ${id}`);
    }

    return element;
  }

  function attr(id: string, key: string, value: string | number) {
    const element = part(id);

    if (element.getAttribute(key) !== String(value)) {
      element.setAttribute(key, String(value));
    }
  }

  function label(id: string, value: string) {
    const element = part(id);

    if (element.textContent !== value) {
      element.textContent = value;
    }
  }

  function move(id: string, x: number, y: number) {
    attr(id, 'transform', `translate(${x} ${y})`);
  }

  function opacity(id: string, value: number) {
    attr(id, 'opacity', value);
  }

  function color(id: string, value: string) {
    part(id).style.fill = value;
  }

  function stroke(id: string, value: string) {
    part(id).style.stroke = value;
  }

  function step(time: number, start: number, end: number) {
    const t = Math.max(0, Math.min(1, (time - start) / (end - start)));

    return t * t * (3 - 2 * t);
  }

  function windowAt(t: number, start: number, end: number, fade: number) {
    return step(t, start, start + fade) - step(t, end, end + fade);
  }

  function head(angle: number) {
    const rad = (angle * Math.PI) / 180;

    return { x: 360 + 178 * Math.cos(rad), y: 160 + 178 * Math.sin(rad) };
  }

  const parked = 69.5;

  const formatLoad = (load: number) => String(load).padStart(2, '0');
  const limit = 8;

  // Map the three playback speeds onto the same mechanical positions.
  const phases = [
    0, 1.55, 2.65, 3.8, 5.25, 6.65, 10.4, 11.18, 13.45, 14.4, 16.9, 18.8,
  ];

  const selectionSeconds = [
    0, 0.18, 0.78, 1.42, 1.78, 2.38, 3.74, 4, 5.16, 5.67, 6.2, 6.5,
  ];

  const widthSeconds = [
    0, 0.1, 0.38, 0.72, 0.86, 1.32, 2.16, 2.39, 3.16, 3.38, 4, 4.25,
  ];

  const burstSeconds = [
    0, 0.04, 0.16, 0.27, 0.32, 0.63, 1.16, 1.38, 1.93, 2.01, 2.06, 2.1,
  ];

  const selectionDuration = selectionSeconds.at(-1)!;
  const widthDuration = widthSeconds.at(-1)!;
  const burstDuration = burstSeconds.at(-1)!;
  const burstStart = 2 * widthDuration;
  const coolingStart = 15.55;
  const lastStart = 17.3;
  const initialLoads = [7, 2, 5];
  let adaptive = !params.has('timeout') && params.get('view') !== 'selection';

  function interpolate(value: number, from: number[], to: number[]) {
    const right = from.findIndex((boundary) => boundary > value);

    if (right < 0) {
      return to.at(-1)!;
    }

    if (!right) {
      return to[0];
    }

    const fraction =
      (value - from[right - 1]) / (from[right] - from[right - 1]);

    return to[right - 1] + fraction * (to[right] - to[right - 1]);
  }

  let samples = [0, 2];
  let timeout = params.has('timeout');
  let time = 0;
  let frame = 0;
  let lastFrame = 0;
  let playing = false;
  const ribbon = document.querySelector<SVGPathElement>('#hd-return-path')!;
  const returnLength = ribbon.getTotalLength();

  // Wall time is expanded for the three pushes inside the one-second resize cooldown.
  const widthBatches = [
    { start: 0, draws: [0, 0], items: 'ABC', clockMs: 0 },
    { start: widthDuration, draws: [0, 1], items: 'DEF', clockMs: 1200 },
    { start: burstStart, draws: [0, 2], items: 'GH', clockMs: 1350 },
    {
      start: burstStart + burstDuration,
      draws: [0, 1],
      items: 'IJ',
      clockMs: 1600,
    },
    {
      start: burstStart + 2 * burstDuration,
      draws: [1, 0],
      items: 'KL',
      clockMs: 1850,
    },
    { start: lastStart, draws: [0, 2], items: 'M', clockMs: 62850 },
  ];

  function choose(pair: number[], loads: (number | null)[]) {
    const [left, right] = pair;
    const first = loads[left];
    const second = loads[right];

    if (first === null || second === null) {
      return first === null ? left : right;
    }

    return first <= second ? left : right;
  }

  function widthPlan() {
    let width = 1;
    let lastResize = -Infinity;
    let previousLoad: number | null = null;
    let previous = 0;
    const loads = [7, 6, 4];
    const observations: (number | null)[] = [7, null, null];

    return widthBatches.map((batch, index) => {
      const quiet = index === widthBatches.length - 1;

      if (quiet) {
        loads[0] = 0;
        observations.fill(null);
        previousLoad = null;
      }

      const before = observations.slice();
      const existing = loads.slice();
      const target = choose(batch.draws, before);
      const after = loads[target] + batch.items.length;
      const age = batch.clockMs - lastResize;
      const eligible = width;

      if (after > limit && age >= 1000) {
        width++;
      } else if (quiet && after < limit / 4 && age >= 60000 && width > 1) {
        width--;
      }

      if (eligible !== width) {
        lastResize = batch.clockMs;
      }

      const burst = index >= 2 && !quiet;

      const planned = {
        ...batch,
        id: 51 + index,
        target,
        previous,
        before,
        existing,
        after,
        eligible,
        change: width - eligible,
        previousLoad,
        burst,
        quiet,
        timing: burst ? burstSeconds : widthSeconds,
      };

      loads[target] = after;
      observations[target] = after;
      previousLoad = after;
      previous = target;

      return planned;
    });
  }

  const widening = widthPlan();

  function selectionBatch(cycle: number) {
    const before = initialLoads.slice();
    const previous = choose(samples, before);

    if (cycle) {
      before[previous] += 3;
    }

    const target = choose(samples, before);

    return {
      id: 42 + cycle,
      start: cycle * selectionDuration,
      draws: samples,
      items: cycle ? 'DEF' : 'ABC',
      target,
      previous,
      before,
      existing: before,
      after: before[target] + 3,
      eligible: 3,
      change: 0,
      previousLoad: null,
      burst: false,
      quiet: false,
      timing: selectionSeconds,
    };
  }

  function snapshot() {
    const cycle = adaptive
      ? widening.findLastIndex((batch) => batch.start <= time)
      : Number(!timeout && time >= selectionDuration);

    const batch = adaptive ? widening[cycle] : selectionBatch(cycle);

    const {
      start,
      target,
      before,
      existing,
      after,
      draws,
      previous,
      eligible,
      change,
      items,
    } = batch;

    const elapsed = (time * 1000 - start * 1000) / 1000;
    const t = interpolate(elapsed, batch.timing, phases);
    const count = items.length;
    const cooled = adaptive && time >= coolingStart && time < lastStart;
    const arrived = t >= 10.4;
    const received = t >= 13.45 && !timeout;
    const uncertain = timeout && arrived;
    const cache = before.slice();
    const actual = existing.slice();

    if (arrived && !uncertain) {
      actual[target] = after;
    }

    if (received) {
      cache[target] = after;
    }

    const quietSeconds = cooled
      ? Math.min(61, Math.floor((time - coolingStart) * 39))
      : 0;

    if (cooled) {
      actual[0] = Math.max(0, after - Math.floor(quietSeconds / 3));

      if (quietSeconds >= 60) {
        cache.fill(null);
      }
    }

    const aperture = eligible + change * step(t, 14.4, 16.9);
    const width = eligible + (t >= 16.9 ? change : 0);
    const locked = t >= 3.8 && !cooled;
    const revealed = cooled || t < 1.55 ? [] : draws.slice(0, t < 2.65 ? 1 : 2);
    const previousAngle = cycle ? angles[previous] : parked;
    const swing = (angles[target] - previousAngle) * step(t, 5.25, 6.55);

    const retreat = timeout
      ? (parked - angles[target]) * step(t, 11, 12.25)
      : 0;

    const angle = previousAngle + swing + retreat;

    const deliveries = batch.burst
      ? widening.filter(
          (entry) => entry.burst && time >= entry.start + burstSeconds[6]
        )
      : [];

    return {
      ...batch,
      adaptive,
      cycle,
      t,
      count,
      cache,
      actual,
      revealed,
      locked,
      arrived,
      received,
      uncertain,
      aperture,
      width,
      cooled,
      quietSeconds,
      angle,
      deliveries,
    };
  }

  type State = ReturnType<typeof snapshot>;

  function explain(state: State): [string, string, string] {
    const {
      cycle,
      t,
      target,
      previous,
      before,
      after,
      draws,
      cooled,
      quietSeconds,
      eligible,
    } = state;

    if (cooled) {
      return [
        '+ ' + quietSeconds + 's',
        'S0 drains. The gate stays open.',
        'A minute passes. Time alone never changes the width.',
      ];
    }

    if (state.burst) {
      const why = [
        'No saved reading for S2, so the Worker tries it.',
        'S1 has 9 pending versus 10 on S0.',
        'S0 has 10 pending versus 11 on S1.',
      ][cycle - 2];

      return [
        'PUSH',
        `Route ${state.items.split('').join(' + ')} to S${target}.`,
        why + ' Each new push picks one shard.',
      ];
    }

    if (adaptive && !state.arrived) {
      if (cycle === 0) {
        return [
          'PUSH',
          'Only S0 is eligible.',
          'Three messages go to S0. Watch the load come back.',
        ];
      }

      if (cycle === 1) {
        return [
          'PUSH',
          'S1 gets the next batch.',
          'The Worker has no reading for S1, so it tries that shard.',
        ];
      }

      return [
        'PUSH',
        'One more push after the idle window.',
        'Both readings expired. The first draw, S0, wins.',
      ];
    }

    if (adaptive) {
      if (state.quiet) {
        return [
          'NARROW',
          'One pending. Close one track.',
          'Both in-flight counts are zero. S2 keeps its six deliveries, including batch #53.',
        ];
      }

      return [
        'WIDEN',
        `S${target} reports ${after} pending. Open S${eligible}.`,
        `${after} exceeds the limit of 8. The next push can use another shard.`,
      ];
    }

    const [left, right] = draws;

    if (t < 3.8) {
      return [
        'DRAW',
        cycle ? 'Same two draws, fresh readings.' : 'Sample two shards.',
        cycle
          ? `The first push changed S${previous}’s cached load to ${before[previous]}.`
          : 'The Worker compares local observations, not live polls.',
      ];
    }

    if (!state.arrived) {
      const excluded = before.findIndex(
        (value, index) =>
          !draws.includes(index) && value !== null && value < before[target]!
      );

      const reason =
        excluded >= 0
          ? `S${excluded} is lighter but wasn’t drawn. The batch stays together.`
          : `${state.items.split('').join(', ')} travel together in a single call.`;

      return [
        'CHOOSE',
        left === right
          ? `Both draws picked S${left}.`
          : `${before[left]} vs ${before[right]} → S${target} wins.`,
        reason,
      ];
    }

    if (timeout) {
      return [
        'TIMEOUT',
        'No reply. No automatic reroute.',
        `S${target} may already have accepted the batch. The caller throws.`,
      ];
    }

    if (!state.received) {
      return [
        'RETURN',
        `S${target} reports ${after} pending.`,
        `The Worker still shows ${before[target]} until the reply arrives.`,
      ];
    }

    if (!cycle) {
      return [
        'CACHE',
        `S${target}: ${before[target]} → ${after}.`,
        'Now compare the same pair again.',
      ];
    }

    return [
      'RESULT',
      previous !== target
        ? `Same pair. Different winner: S${target}.`
        : `Same pair. S${target} still wins.`,
      'Adaptive routing does not guarantee affinity.',
    ];
  }

  function drawGate(state: State) {
    const { aperture, width, t, after, cooled, quietSeconds } = state;
    part('hd-track-gate').style.transform =
      `translateY(${-4 - (aperture - 1) * 25}px)`;
    attr('gateDrive', 'transform', `rotate(${(aperture - 1) * 101})`);
    label('hd-gate-w', `W = ${width}`);
    label('gateLabel', `ELIGIBLE · ${width}`);
    opacity('sampleAssembly', Number(!adaptive));
    opacity('widthAssembly', Number(adaptive));

    if (!adaptive) {
      return;
    }

    const initial = state.previousLoad ?? 0;
    const reading = state.received ? after : state.previousLoad;
    const fade = cooled ? 1 - step(time, coolingStart + 1.53, lastStart) : 1;
    const gauge = (initial + (after - initial) * step(t, 13.45, 14.26)) * fade;
    attr('needle', 'transform', `rotate(${-120 + gauge * 15})`);

    const expired =
      (cooled && quietSeconds >= 60) || (state.quiet && !state.received);

    const unknown = expired || reading === null;
    label('gaugeValue', unknown ? '—' : formatLoad(reading));
    color('gaugePanel', unknown ? paper : reading > limit ? warm : mint);

    let decision = 'WAIT FOR REPLY';
    let reason = 'COMPARE ON RETURN';

    if (cooled) {
      decision = `+${quietSeconds}s`;
      reason = 'NO PUSH · NO RESIZE';
    } else if (state.burst) {
      decision = 'WIDTH HELD';
      reason = '1s COOLDOWN';
    } else if (expired) {
      decision = 'NO FRESH LOAD';
      reason = 'SAMPLES EXPIRED';
    } else if (reading !== null) {
      decision = reading > limit ? `${reading} > 8` : `${reading} < 2`;
      reason = reading > limit ? 'HIGH BACKLOG' : 'QUIET · BOTH IDLE';
    }

    label('pDecision', decision);
    color(
      'pDecision',
      cooled || unknown ? deep : reading > limit ? warn : green
    );
    label('pReason', reason);
  }

  function drawShard(state: State, index: number) {
    const {
      aperture,
      t,
      locked,
      target,
      revealed,
      uncertain,
      received,
      cache,
      actual,
      existing,
      cooled,
      arrived,
      width,
    } = state;

    const winner = locked && index === target;
    const sampled = revealed.includes(index);
    const eligible = index < width;
    const open = Math.min(1, Math.max(0, aperture - index));
    const value = uncertain && winner ? '?' : formatLoad(actual[index]);
    const written = winner && arrived;
    const tone = uncertain ? warn : green;
    const delivery = state.deliveries.find((entry) => entry.target === index);
    let caption = state.adaptive ? 'ELIGIBLE' : 'READY';

    if (delivery) {
      caption = `#${delivery.id} · +${delivery.items.length}`;
    } else if (!eligible) {
      caption = 'EXCLUDED';
    } else if (written) {
      caption = uncertain ? 'UNKNOWN' : 'ACCEPTED';
    } else if (winner) {
      caption = 'CHOSEN';
    } else if (sampled) {
      caption = 'SAMPLED';
    } else if (!state.adaptive && revealed.length === 2) {
      caption = 'NOT DRAWN';
    }

    label('pPending' + index, value);
    label('pStatus' + index, caption);
    part('terminal' + index).classList.toggle('inactive', !eligible);

    const background = sampled ? blue : paper;
    const active = winner || delivery;
    color('pStation' + index, active ? (uncertain ? warm : mint) : background);
    color('pStatus' + index, active ? tone : sampled ? ink : 'var(--muted)');
    stroke('pStation' + index, winner ? tone : eligible ? ink : faint);
    color('pPoint' + index, winner ? tone : ink);
    stroke('pLeader' + index, winner ? tone : faint);
    stroke(
      'hd-band-' + index,
      winner ? (uncertain ? warm : mint) : sampled ? steel : blue
    );
    color('hd-cbg-' + index, winner ? mint : background);
    stroke('hd-cbg-' + index, winner ? green : sampled ? ink : faint);

    const observed = cache[index];
    label('hd-cnum-' + index, observed === null ? '—' : formatLoad(observed));
    color('hd-cbar-' + index, received && winner ? green : ink);
    attr('hd-cbar-' + index, 'width', (observed ?? 0) * 3.35);
    opacity('hd-crow-' + index, 0.36 + open * 0.64);
    stroke('hd-cal-' + index, sampled ? (winner ? tone : ink) : 'transparent');

    const amount = cooled
      ? actual[index]
      : existing[index] +
        (written && !uncertain ? state.count * step(t, 10.4, 10.85) : 0);

    attr('hd-arc-' + index, 'stroke-dasharray', `${amount * 6.8} 110`);
    stroke('hd-arc-' + index, written ? tone : ink);

    const intensity = sampled || !revealed.length ? 1 : 0.4;
    const visibility = eligible ? intensity : 0.24;
    opacity(
      'hd-arc-' + index,
      amount <= 0 ? 0 : uncertain && winner ? 0.12 : visibility
    );
    opacity('hd-ticks-' + index, open);
    attr('cover' + index, 'stroke-dasharray', `${(1 - open) * 100} 105`);

    const badge = part('hd-tlbl-' + index);
    const plate = part('plate' + index);
    plate.style.fill = winner ? green : sampled ? ink : paper;
    badge.style.fill = winner || sampled ? paper : deep;
    const uncovered = step(open, 0.76, 0.98);
    opacity('hd-tlbl-' + index, uncovered);
    plate.style.opacity = String(uncovered);
  }

  function drawSelection(state: State) {
    const { draws, revealed, locked, target, before } = state;
    label('pDecision', locked ? `USE SHARD ${target}` : 'COMPARE');
    color('pDecision', locked ? green : deep);
    label('pReason', locked ? 'ONE INVOCATION' : 'TWO RANDOM DRAWS');

    for (const [index, sample] of draws.entries()) {
      const shown = revealed.length > index;
      const winner = locked && sample === target;
      label('pCandidate' + index, shown ? 'S' + sample : '—');
      label('pReading' + index, shown ? formatLoad(before[sample]!) : '—');
      color('pReading' + index, winner ? green : deep);
      color('pChoice' + index, winner ? mint : shown ? blue : paper);
      stroke('pChoice' + index, winner ? green : ink);
    }
  }

  function drawPackets(state: State) {
    const { angle, t, draws, target, after, before, count, cooled } = state;
    const tip = head(angle);
    label('inputSize', cooled ? 'NO PUSH' : `#${state.id} · ${count} MSG`);

    for (let index = 0; index < 3; index++) {
      opacity('item' + index, Number(index < count));
      label('itemLabel' + index, state.items[index] ?? '');
    }

    opacity('pInput', cooled ? 0 : 1 - step(t, 6.6, 6.95));

    const enter = step(t, 6.65, 7.24);
    const distance = step(t, 7.24, 7.93);
    const onto = step(t, 7.93, 10.4);
    const from = 31 + (count - 1) * 17.5;
    move(
      'pWrite',
      from + (300 - from) * enter + 60 * distance + (tip.x - 360) * onto,
      88 + 72 * distance + (tip.y - 160) * onto
    );
    label(
      'pWriteText',
      state.burst
        ? `#${state.id} · ${state.items}`
        : state.items.split('').join(' · ')
    );
    opacity('pWrite', windowAt(t, 6.63, 10.4, 0.2));

    const readStart = t >= 2.65 ? 2.65 : 1.55;
    const selected = draws[t >= 2.65 ? 1 : 0];
    const read = step(t, readStart, readStart + 0.95);
    move('pSample', 272, 250 - 104 * read);
    label('pSampleText', `S${selected} · ${before[selected] ?? '?'}`);
    opacity(
      'pSample',
      state.burst ? 0 : windowAt(t, readStart, readStart + 0.8, 0.13)
    );

    const retreat = step(t, 11.05, 12.09);
    const point = ribbon.getPointAtLength(returnLength * step(t, 12.09, 12.9));
    const row = step(t, 12.9, 13.45);
    move(
      'pReply',
      t < 12.09 ? tip.x + (360 - tip.x) * retreat : point.x - 21 * row,
      t < 12.09
        ? tip.y + (160 - tip.y) * retreat
        : point.y + row * (28 + 24 * target)
    );
    label('pReplyText', `S${target} · ${after}`);
    opacity('pReply', timeout ? 0 : windowAt(t, 11.05, 13.45, 0.16));
  }

  function drawMarks(state: State) {
    const speed = 55;
    attr('hd-platter-spin', 'transform', `rotate(${time * speed} 584 232)`);

    const batches = state.adaptive
      ? widening
      : [selectionBatch(0), selectionBatch(1)];

    let marker = 0;

    for (const batch of batches) {
      const { target, timing } = batch;
      const tip = head(angles[target]);

      for (let index = 0; index < batch.items.length; index++) {
        const stamp =
          batch.start +
          interpolate(
            10.4 + index * (batch.burst ? 0.73 : 0.45),
            phases,
            timing
          );

        const rad =
          Math.atan2(tip.y - 232, tip.x - 584) -
          (stamp * speed * Math.PI) / 180;

        const mark = 'mark' + marker++;
        attr(mark, 'cx', 584 + tracks[target] * Math.cos(rad));
        attr(mark, 'cy', 232 + tracks[target] * Math.sin(rad));

        const drained =
          state.adaptive && target === 0 && !batch.quiet
            ? step(time, coolingStart, coolingStart + 1.05)
            : 0;

        opacity(
          mark,
          timeout ? 0 : step(time, stamp, stamp + 0.06) * (1 - drained)
        );
      }
    }

    for (; marker < 13; marker++) {
      opacity('mark' + marker, 0);
    }
  }

  function draw(state: State) {
    const {
      t,
      angle,
      revealed,
      locked,
      draws,
      target,
      received,
      uncertain,
      after,
      id,
      cooled,
      width,
    } = state;

    attr('hd-arm-group', 'transform', `rotate(${angle} 360 160)`);
    color('hd-head-tip', uncertain ? warn : t >= 6.5 ? green : ink);
    attr('hd-head-tip', 'r', t >= 6.5 ? 5 : 3.4);
    label('hd-park-lbl', uncertain ? 'TIMEOUT' : 'PARK');

    const pair = `S${draws[0]} vs ${revealed.length > 1 ? 'S' + draws[1] : '?'}`;
    label(
      'hd-pow2-tag',
      locked ? `${pair} → S${target}` : revealed.length ? pair : 'SELECT 2'
    );
    color('hd-pow2-tag', locked ? green : deep);
    label(
      'pCacheNote',
      cooled
        ? 'AGING'
        : received
          ? 'UPDATED'
          : uncertain
            ? 'UNCHANGED'
            : 'LOCAL ONLY'
    );

    if (!adaptive) {
      drawSelection(state);
    }

    drawGate(state);
    tracks.forEach((_, index) => drawShard(state, index));
    drawPackets(state);
    drawMarks(state);

    let action = locked ? 'ONE TARGET' : `${width} ELIGIBLE`;
    let effect = 'ONE TRACK PER SHARD';
    let receipt = `PUSH #${id} · ${state.items.split('').join(' + ')}`;

    if (uncertain) {
      action = 'NO REPLY';
      effect = 'NO SECOND TRY';
      receipt = 'OUTCOME UNKNOWN';
    } else if (cooled) {
      action = 'DRAINING';
      effect = 'WIDTH UNCHANGED';
      receipt = 'IDLE · NO NEW CALLS';
    } else if (received) {
      action = adaptive ? `WIDTH · ${width}` : 'CACHE UPDATED';
      effect = `S${target} · ${state.before[target] ?? '—'} → ${after}`;
      receipt = `#${id} · ACCEPTED BY S${target}`;
    } else if (t >= 6.65) {
      action = state.arrived ? 'LOAD RETURNING' : 'WRITING…';

      if (state.arrived) {
        effect = 'WORKER STILL WAITS';
      }

      receipt = `#${id} → S${target}`;
    }

    label('pAction', action);
    color('pAction', uncertain ? warn : t >= 6.65 ? green : deep);
    label('pEffect', effect);
    label('pReceipt', receipt);
  }

  function score(state: State) {
    if (state.deliveries.length) {
      return state.deliveries
        .map((batch) => `#${batch.id} → S${batch.target}`)
        .join('   ·   ');
    }

    if (state.adaptive) {
      return `ELIGIBLE · ${state.width} SHARD${state.width === 1 ? '' : 'S'}`;
    }

    if (state.uncertain) {
      return 'CALLER TIMED OUT';
    }

    if (state.received) {
      return `S${state.target} · ${state.before[state.target]} → ${state.after}`;
    }

    return state.locked
      ? `ONE BATCH → S${state.target}`
      : `ONE BATCH · ${state.items.split('').join(' + ')}`;
  }

  let duration = 0;

  function render(seconds: number) {
    time = Math.max(0, Math.min(seconds, duration));
    const state = snapshot();
    const [phase, title, note] = explain(state);
    label('now', state.cooled ? phase : `#${state.id} · ${phase}`);

    if (heading.textContent !== title) {
      heading.textContent = title;
    }

    label('note', note);
    label('score', score(state));
    label('time', time.toFixed(1) + 's');
    slider.value = String(Math.round(time * 1000));
    slider.setAttribute(
      'aria-valuetext',
      `${time.toFixed(1)} seconds: ${title}`
    );
    draw(state);
  }

  function pause() {
    playing = false;
    cancelFrame(frame);
    play.setAttribute('aria-pressed', 'false');
    play.textContent = time >= duration ? '↺ Replay' : '▶ Play';
  }

  function tick(stamp: number) {
    const delta = lastFrame ? Math.min((stamp - lastFrame) / 1000, 0.08) : 0;
    lastFrame = stamp;
    render(time + delta * Number(playbackSpeed.value));

    if (time >= duration) {
      pause();

      return;
    }

    frame = requestFrame(tick);
  }

  function playTimeline() {
    cancelFrame(frame);

    if (time >= duration) {
      render(0);
    }

    lastFrame = 0;
    playing = true;
    play.setAttribute('aria-pressed', 'true');
    play.textContent = 'Ⅱ Pause';
    frame = requestFrame(tick);
  }

  function run(at = 0, paused = false) {
    duration = adaptive
      ? lastStart + widthDuration
      : timeout
        ? selectionDuration
        : selectionDuration * 2;
    label('end', duration.toFixed(1) + 's');
    slider.max = String(Math.round(duration * 1000));

    render(at);

    if (paused || reduced.matches || time >= duration) {
      pause();
    } else {
      playTimeline();
    }
  }

  function updateView() {
    for (const button of views) {
      const selected =
        button.dataset.view === (adaptive ? 'width' : 'selection');

      button.setAttribute('aria-pressed', String(selected));
    }

    part('burst').hidden = !adaptive;
    label('draw', adaptive ? 'Widen' : 'Draw a new pair');
    label('lose', adaptive ? 'Narrow' : 'Simulate timeout');
    label(
      'assumptions',
      adaptive
        ? 'One Worker · Soft limit 8 (default 1,000) · Burst shown in slow motion · Idle time compressed'
        : 'Warm Worker · Three shards · Equal timing pressure · One delivery per message'
    );
  }

  function updateUrl() {
    if (window.parent !== window) {
      return;
    }

    const url = new URL(location.href);
    url.searchParams.set('view', adaptive ? 'width' : 'selection');
    url.searchParams.delete('t');

    if (timeout) {
      url.searchParams.set('timeout', '1');
    } else {
      url.searchParams.delete('timeout');
    }

    history.replaceState(null, '', url);
  }

  const widthSteps = widening
    .flatMap((batch) => {
      const positions = batch.burst ? [0, 5, 6, 8] : [0, 3, 5, 6, 8, 9, 10];

      return positions.map((index) => batch.start + batch.timing[index]);
    })
    .concat(coolingStart)
    .sort((left, right) => left - right);

  const selectionSteps = [0, 1, 2, 3, 5, 6, 8].map(
    (index) => selectionSeconds[index]
  );

  const bothSteps = [
    ...selectionSteps,
    ...selectionSteps.map((position) => position + selectionDuration),
  ];

  for (const button of views) {
    button.onclick = () => {
      adaptive = button.dataset.view === 'width';
      timeout = false;
      updateView();
      updateUrl();
      run();
    };
  }

  play.onclick = () => (playing ? pause() : playTimeline());
  slider.oninput = () => {
    render(Number(slider.value) / 1000);
    pause();
  };

  part('reset').onclick = () => {
    timeout = false;
    samples = [0, 2];
    updateUrl();
    run(0, true);
  };

  part('draw').onclick = () => {
    if (adaptive) {
      run(1.95);

      return;
    }

    samples = [Math.floor(Math.random() * 3), Math.floor(Math.random() * 3)];
    timeout = false;
    updateUrl();
    run();
  };

  part('lose').onclick = () => {
    if (adaptive) {
      run(lastStart + 1.85);

      return;
    }

    timeout = true;
    updateUrl();
    run();
  };

  part('burst').onclick = () => run(burstStart - 0.33);
  part('next').onclick = () => {
    const steps = adaptive ? widthSteps : timeout ? selectionSteps : bothSteps;
    render(steps.find((position) => position > time + 0.05) ?? duration);
    pause();
  };

  document.addEventListener('keydown', (event) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target instanceof HTMLSelectElement ||
      event.target instanceof HTMLInputElement
    ) {
      return;
    }

    if (event.key === ',' || event.key === '.') {
      event.preventDefault();
      render(time + (event.key === '.' ? 1 : -1) / 60);
      pause();
    }
  });

  if (params.has('dark') && !params.has('theme') && window.parent === window) {
    const url = new URL(location.href);
    url.searchParams.set('theme', 'cyanotype');
    history.replaceState(null, '', url);
  }

  updateView();
  const requested = Number(params.get('t'));
  run(Number.isFinite(requested) ? requested : 0, params.has('paused'));
})();
