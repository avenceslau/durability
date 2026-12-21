function initMicrofilm() {
  // Capture real timestamps before the shared blueprint runtime scales its clock.
  const requestFrame = window.requestAnimationFrame.bind(window);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const params = new URLSearchParams(location.search);
  const svg = document.querySelector<SVGSVGElement>('#film')!;
  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const append = document.querySelector<HTMLButtonElement>('#append')!;
  const both = document.querySelector<HTMLButtonElement>('#both')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset')!;
  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const heading = document.querySelector('#log h2')!;
  const slots = Array.from(svg.querySelectorAll<SVGGElement>('[data-offset]'));
  const oldest = Number(slots[0].dataset.offset);
  const firstFrame = Number(slots[0].dataset.center);
  const pitch = Number(slots[1].dataset.center) - firstFrame;
  const capacity = oldest + slots.length;
  const initialTail = 44;
  const firstUnread = 42;
  const readComplete = 3.48;
  const commitComplete = 1.77;

  const readers = Array.from(
    document.querySelectorAll<HTMLElement>('#log [data-reader]'),
    (group) => ({
      name: group.dataset.reader!,
      read: group.querySelector<HTMLButtonElement>('[data-read]')!,
      commit: group.querySelector<HTMLButtonElement>('[data-commit]')!,
    })
  );

  const duration = { append: 3.3, read: 4.85, commit: 2.55 };
  const effectAt = { append: 1.55, read: 2.91, commit: 1.11 };

  type Action = keyof typeof duration;

  type Reader = { next: number; copy: number | null; reads: number };

  type State = { tail: number; readers: Reader[] };

  type Scene = {
    action: Action;
    reader: number;
    offset: number;
    start: number;
    end: number;
    after: State;
  };

  const initial: State = {
    tail: initialTail,
    readers: readers.map(() => ({ next: firstUnread, copy: null, reads: 0 })),
  };

  const sequence: Scene[] = [];
  let time = 0;
  let playing = false;
  let manual = false;
  let animation = 0;
  let lastFrame = 0;

  function part(id: string) {
    const element = document.getElementById(id);

    if (!element) {
      throw new Error(`Missing microfilm part: ${id}`);
    }

    return element;
  }

  function label(id: string, text: string) {
    const field = part(id);

    if (field.textContent !== text) {
      field.textContent = text;
    }
  }

  function opacity(id: string, amount: number) {
    part(id).setAttribute('opacity', String(amount));
  }

  function step(seconds: number, from: number, until: number) {
    const fraction = Math.max(
      0,
      Math.min(1, (seconds - from) / (until - from))
    );

    return fraction * fraction * (3 - 2 * fraction);
  }

  function center(offset: number) {
    return firstFrame + (offset - oldest) * pitch;
  }

  function add(action: Action, reader = 0, hold = 0) {
    const previous = sequence.at(-1);
    const before = previous?.after ?? initial;
    const beginsAt = previous?.end ?? 0;
    const end = Number((beginsAt + duration[action] + hold).toFixed(2));

    const offset =
      action === 'append' ? before.tail : before.readers[reader].next;

    const after = structuredClone(before);
    const head = after.readers[reader];

    switch (action) {
      case 'append':
        after.tail++;
        break;
      case 'read':
        head.copy = offset;
        head.reads++;
        break;
      case 'commit':
        head.next = offset + 1;
        break;
    }

    sequence.push({ action, reader, offset, start: beginsAt, end, after });
    slider.max = String(Math.round(end * 1000));
    label('duration', `${end.toFixed(1)}s`);
  }

  function demo() {
    sequence.length = 0;
    manual = false;
    add('append');
    add('read', 0);
    add('commit', 0);
    add('read', 1, 2.15);
    add('read', 0);
    add('commit', 0);
    add('commit', 1);
  }

  function drawReader(
    index: number,
    head: Reader,
    scene: Scene,
    elapsed: number
  ) {
    const reading = scene.reader === index && scene.action === 'read';
    const committing = scene.reader === index && scene.action === 'commit';

    const position = committing
      ? scene.offset + step(elapsed, 0.45, commitComplete)
      : head.next;

    const x = center(position);
    const localX = index === 0 ? x : svg.viewBox.baseVal.width - x;

    const completedReads = reading
      ? scene.after.readers[index].reads - 1
      : head.reads;

    const turns = completedReads + (reading ? step(elapsed, 0.25, 3.54) : 0);
    const driveAngle = (position - firstUnread) * 120 + turns * 60;
    part(`drive${index}`).setAttribute('transform', `rotate(${driveAngle})`);
    part(`pinion${index}`).setAttribute(
      'transform',
      `rotate(${-10 - (driveAngle * 25) / 17})`
    );
    part(`lens${index}`).setAttribute('transform', `translate(${localX} 0)`);
    part(`cursor${index}`).setAttribute(
      'transform',
      `translate(${x} ${index === 0 ? 43 : 517})`
    );
    label(`next${index}`, `NEXT #${head.next}`);

    const exposure = reading
      ? step(elapsed, 0.1, 0.56) - step(elapsed, 3.55, 4.07)
      : 0;

    const projection = reading
      ? step(elapsed, 0.56, 1.4) - step(elapsed, 3.55, 4.07)
      : 0;

    opacity(`light${index}`, exposure);
    opacity(`beam${index}`, projection);
    opacity(`ray${index}`, exposure);
    part(`cone${index}`).setAttribute('d', `M${localX} 96L336 76V116Z`);
    const lightPath = `M0 239V96H${244 - localX}`;
    const ray = part(`ray${index}`);
    ray.setAttribute('d', lightPath);
    ray.setAttribute('stroke-dashoffset', String(-elapsed * 95));
    const pulse = part(`pulse${index}`);
    pulse.setAttribute('d', lightPath);
    pulse.setAttribute('opacity', String(exposure));
    pulse.setAttribute(
      'stroke-dashoffset',
      String(0.055 - 1.055 * step(elapsed, 0.19, effectAt.read))
    );
    part(`mirror${index}`).style.fill =
      exposure > 0.5 ? 'var(--ok)' : 'var(--wash)';

    const reveal = reading
      ? 1 -
        step(elapsed, 2.52, 2.89) +
        step(elapsed, effectAt.read, readComplete)
      : 1;

    opacity(`empty${index}`, head.copy === null ? reveal : 0);
    opacity(`screen${index}`, reveal);

    for (const slot of slots) {
      const offset = Number(slot.dataset.offset);
      part(`copy${index}-${offset}`).style.display =
        head.copy === offset ? 'inline' : 'none';
    }

    let status = 'READY';

    if (reading && elapsed < readComplete) {
      status = 'READING';
    } else if (committing && elapsed < commitComplete) {
      status = 'COMMITTING';
    } else if (head.copy !== null) {
      status = head.copy === head.next ? 'NOT COMMITTED' : 'COMMITTED';
    }

    label(`status${index}`, status);

    const statusColor =
      status === 'NOT COMMITTED' ? 'var(--warn)' : 'var(--deep)';

    part(`status${index}`).style.fill =
      status === 'COMMITTED' ? 'var(--ok)' : statusColor;
  }

  function drawFilm(scene: Scene, state: State, elapsed: number) {
    const appending = scene.action === 'append';

    const advance = appending
      ? scene.offset - initialTail + step(elapsed, 0.35, 1.98)
      : state.tail - initialTail;

    const exposure = appending
      ? step(elapsed, 0.65, 1.13) - step(elapsed, 1.76, 2.24)
      : 0;

    part('exposure').setAttribute(
      'transform',
      `translate(${center(scene.offset)} 0)`
    );
    opacity('exposure', exposure);
    label('last-record', `LAST #${state.tail - 1}`);
    const reading = scene.action === 'read' && elapsed > 0.2 && elapsed < 4;

    for (const slot of slots) {
      const offset = Number(slot.dataset.offset);
      opacity(`frame${offset}`, Number(offset < state.tail));
      opacity(`blank${offset}`, Number(offset >= state.tail));
      slot.classList.toggle('illuminated', reading && offset === scene.offset);
    }

    for (const [index, head] of state.readers.entries()) {
      part(`reel${index}`).setAttribute('transform', `rotate(${advance * 52})`);
      drawReader(index, head, scene, elapsed);
    }

    label(
      'film-summary',
      state.readers
        .map(
          (head, index) =>
            `${readers[index].name}: next #${head.next}, ${head.copy === null ? 'no copy yet' : 'last read #' + head.copy}`
        )
        .join('. ')
    );
  }

  function describe(
    scene: Scene,
    state: State,
    elapsed: number
  ): [string, string] {
    const { action, reader, offset } = scene;
    const [search, analytics] = state.readers;
    const positions = `Search points to #${search.next}. Analytics points to #${analytics.next}.`;

    if (
      action === 'read' &&
      elapsed >= readComplete &&
      search.copy === offset &&
      analytics.copy === offset
    ) {
      return [
        'Two copies. One original.',
        `Both readers hold #${offset}. ${positions}`,
      ];
    }

    if (time === scene.end) {
      if (action === 'read') {
        return [
          'Read it again, or commit.',
          `The record is still on the film. ${positions}`,
        ];
      }

      return ['The records are still there.', positions];
    }

    if (action === 'append') {
      const record = slots[offset - oldest].dataset.record!.toLowerCase();

      return [
        `Append #${offset} · ${record}.`,
        'The new record gets the next offset. Earlier records keep their numbers, and neither cursor moves.',
      ];
    }

    const name = readers[reader].name;
    const other = readers[1 - reader].name;
    const otherOffset = state.readers[1 - reader].next;

    if (action === 'commit') {
      return [
        `${name} commits → next offset #${offset + 1}.`,
        `${other} stays at #${otherOffset}. Committing doesn’t remove #${offset} from the log.`,
      ];
    }

    if (otherOffset > offset) {
      return [
        `${name} reads #${offset} independently.`,
        `${other} already moved past #${offset}. ${name} can still read the same record.`,
      ];
    }

    return [
      `${name} reads #${offset}.`,
      `The projector makes a copy. Until ${name} commits, its next offset is still #${offset}.`,
    ];
  }

  let completed = 0;

  function render(seconds: number) {
    const end = sequence.at(-1)!.end;
    time = Math.max(0, Math.min(end, seconds));
    const index = sequence.findLastIndex((scene) => scene.start <= time);
    const scene = sequence[index];
    const elapsed = time - scene.start;
    const applied = elapsed >= effectAt[scene.action];

    const state = applied
      ? scene.after
      : (sequence[index - 1]?.after ?? initial);

    drawFilm(scene, state, elapsed);
    const [title, note] = describe(scene, state, elapsed);

    if (heading.textContent !== title) {
      heading.textContent = title;
    }

    label('note', note);
    label('phase', manual ? 'MANUAL' : `0${index + 1} / 0${sequence.length}`);
    label('elapsed', time.toFixed(1).padStart(4, '0') + 's');
    slider.value = String(Math.round(time * 1000));
    slider.setAttribute(
      'aria-valuetext',
      `${time.toFixed(1)} seconds: ${title}`
    );
    const locked = manual && playing && time < end;
    append.disabled = state.tail >= capacity || locked;

    for (const [reader, head] of state.readers.entries()) {
      const controls = readers[reader];
      controls.read.disabled = head.next >= state.tail || locked;
      controls.commit.disabled =
        head.next !== head.copy ||
        locked ||
        (scene.reader === reader &&
          scene.action === 'read' &&
          elapsed < readComplete);
      const current = scene.reader === reader && time < scene.end;
      controls.read.toggleAttribute(
        'data-working',
        current && scene.action === 'read'
      );
      controls.commit.toggleAttribute(
        'data-working',
        current && scene.action === 'commit'
      );
    }

    completed = index + Number(applied);
  }

  function pause() {
    playing = false;
    cancelAnimationFrame(animation);
    play.setAttribute('aria-pressed', 'false');
    play.textContent = time >= sequence.at(-1)!.end ? '↺ Replay' : '▶ Play';
    render(time);
  }

  function tick(stamp: number) {
    const delta = lastFrame ? Math.min((stamp - lastFrame) / 1000, 0.08) : 0;
    lastFrame = stamp;
    render(time + delta);

    if (time >= sequence.at(-1)!.end) {
      pause();

      return;
    }

    animation = requestFrame(tick);
  }

  function start() {
    cancelAnimationFrame(animation);
    lastFrame = 0;
    playing = true;
    play.setAttribute('aria-pressed', 'true');
    play.textContent = 'Ⅱ Pause';
    render(time >= sequence.at(-1)!.end ? 0 : time);
    animation = requestFrame(tick);
  }

  function execute(action: Action, reader = 0) {
    sequence.length = completed;
    manual = true;
    add(action, reader);
    const scene = sequence.at(-1)!;

    if (reduced.matches) {
      time = scene.end;
      pause();
    } else {
      time = scene.start;
      start();
    }
  }

  play.onclick = () => (playing ? pause() : start());
  reset.onclick = () => {
    demo();
    time = 0;
    pause();
  };

  both.onclick = () => {
    demo();

    const sharedRead = sequence.find(
      (scene) => scene.action === 'read' && scene.reader === 1
    )!;

    time = sharedRead.start + readComplete + 0.87;
    pause();
  };

  slider.oninput = () => {
    time = Number(slider.value) / 1000;
    pause();
  };

  append.onclick = () => execute('append');
  readers.forEach((controls, index) => {
    controls.read.onclick = () => execute('read', index);
    controls.commit.onclick = () => execute('commit', index);
  });
  demo();
  const requested = Number(params.get('t'));
  render(Number.isFinite(requested) ? requested : 0);

  if (
    params.has('paused') ||
    reduced.matches ||
    time === sequence.at(-1)!.end
  ) {
    pause();
  } else {
    start();
  }
}

initMicrofilm();
