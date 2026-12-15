window.initPlate = function initPlate() {
  const plate = document.querySelector('.plate');
  const diagram = plate.querySelector('svg');
  const parkedAngle = { renew: -50, sweep: -90, expire: -140 };
  const pins = [...diagram.querySelectorAll('[data-name]')];

  const releases = Object.fromEntries(
    [...diagram.querySelectorAll('[data-release]')].map((release) => [
      release.dataset.release,
      release,
    ])
  );

  const phases = plate.querySelectorAll('.phase-pill');
  const move = plate.querySelector('#move-renew');
  const run = plate.querySelector('#run-next');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const hoursPerDay = 24;
  const minutesPerHour = 60;
  const fullTurn = 360;
  const degreesPerHour = fullTurn / 12;
  const bottomOfDialHours = 6;
  const lateRenewalHours = 10;
  const replacementGapHours = 3;
  const soleReplacementHours = 2;
  const phase = { schedule: 0, strike: 1, settle: 2 };

  const dwellMs = {
    match: 270,
    firstMatch: 280,
    secondMatch: 320,
    firstRelease: 380,
    turn: 430,
    align: 470,
    block: 490,
    load: 520,
    strike: 540,
    evict: 580,
    retry: 610,
    replace: 660,
    bothRunning: 700,
  };

  const startHour = 8;

  const initial = Object.fromEntries(
    pins.map(({ dataset }) => [dataset.name, Number(dataset.hour)])
  );

  const pending = { ...initial };

  const keys = Object.fromEntries(
    Object.entries(releases).map(([name, release]) => [
      name,
      release.querySelector('[data-copy]').textContent,
    ])
  );

  let now = startHour;
  let sequence = Promise.resolve();

  const clockFieldDigits = 2;

  function timeAt(hour, minutes = 0) {
    return `${String(hour % hoursPerDay).padStart(clockFieldDigits, '0')}:${String(minutes).padStart(clockFieldDigits, '0')}`;
  }

  function turnToNext() {
    const previous = now;
    now = pending[nextName()];
    setPins();

    const clock = diagram.querySelector('[data-now]');

    const rotation = diagram
      .querySelector('.drum')
      .getAnimations()
      .find((motion) => motion.transitionProperty === 'transform');

    function tick() {
      const progress = rotation?.effect.getComputedTiming().progress ?? 1;
      const elapsed = Math.floor((now - previous) * minutesPerHour * progress);
      const hour = previous + Math.floor(elapsed / minutesPerHour);
      const day = Math.floor(hour / hoursPerDay) + 1;
      clock.textContent = `DAY ${day} · ${timeAt(hour, elapsed % minutesPerHour)}`;

      if (progress < 1 && diagram.isConnected) {
        requestAnimationFrame(tick);
      }
    }

    tick();

    return dwellMs.turn;
  }

  function nextName() {
    return Object.keys(pending).sort((a, b) => pending[a] - pending[b])[0];
  }

  function schedule(name, hour) {
    pending[name] = hour;
    const key = keys[name];
    keys[name] = key[0] + (Number(key.slice(1)) + 1);
    setRelease(name, '', 'waiting', 'WAITING FOR BELL');
  }

  function setRelease(name, state, status, lock) {
    const release = releases[name];
    release.setAttribute('class', state);
    release.querySelector('[data-handler]').textContent = `${name}() ${status}`;
    release.querySelector('[data-lock]').textContent = lock;
  }

  function equivalentAngleAtOrBelow(target, current) {
    const turns = Math.ceil((target - current) / fullTurn);

    return target - turns * fullTurn;
  }

  function renderPin(pin, due) {
    const name = pin.dataset.name;
    const hour = pending[name];
    releases[name].querySelector('[data-key]').textContent = hour
      ? `KEY ${keys[name]}`
      : '—';
    pin.classList.toggle('idle', !hour);
    pin.classList.toggle('next', due.includes(name));
    pin.classList.toggle(
      'above',
      (name === 'renew' && hour - now === bottomOfDialHours) ||
        (name === 'sweep' && hour && hour === pending.expire)
    );

    const current = Number.parseFloat(pin.style.getPropertyValue('--angle'));
    const target = hour ? (hour - now) * degreesPerHour : parkedAngle[name];
    pin.style.setProperty(
      '--angle',
      `${equivalentAngleAtOrBelow(target, current)}deg`
    );

    if (!hour) {
      setRelease(name, '', 'done', 'PIN RETRACTED');
      pin.querySelector('[data-time]').textContent = 'IDLE';
    } else {
      pin.querySelector('[data-time]').textContent = timeAt(hour);
    }
  }

  function setPins() {
    const next = nextName();

    const due = Object.keys(pending).filter(
      (name) => pending[name] === pending[next]
    );

    for (const pin of pins) {
      renderPin(pin, due);
    }

    const reminders = pins.flatMap(({ dataset }) => {
      const hour = pending[dataset.name];

      return hour ? [`${dataset.name} at ${timeAt(hour)}`] : [];
    });

    diagram.style.setProperty(
      '--turn',
      `${(startHour - now) * degreesPerHour}deg`
    );
    diagram.querySelector('[data-wake]').textContent = next
      ? timeAt(pending[next])
      : 'OFF';
    diagram.querySelector('[data-source]').textContent = next
      ? `NEXT · ${next}`
      : 'ALL IDLE';

    if (due.length === 2) {
      diagram.querySelector('[data-source]').textContent = 'TWO PINS';
    }

    diagram.querySelector('#alarm-summary').textContent = reminders.length
      ? `${reminders.join(', ')}. Next: ${due.join(' and ')}.`
      : 'No pending reminders. The alarm is off.';
    run.disabled = due.length !== 1;
    diagram
      .querySelector('#strike')
      .setAttribute('aria-disabled', String(run.disabled));
  }

  function renderPhase(activePhase, note, outcome, striking = false) {
    phases.forEach((pill, index) =>
      pill.classList.toggle('active', index === activePhase)
    );
    diagram.classList.toggle('striking', striking);
    diagram.querySelector('[data-result]').textContent = outcome;
    plate.querySelector('[role="status"]').textContent = note;
  }

  function play(...steps) {
    if (!nextName()) {
      steps.unshift(loadReminders);
    }

    for (const name of Object.keys(pending)) {
      setRelease(name, '', 'waiting', 'WAITING FOR BELL');
    }

    async function advance() {
      if (!diagram.isConnected || steps.length === 0) {
        return;
      }

      const step = steps.shift();
      const minimumMs = step();

      if (reduced.matches) {
        return advance();
      }

      const motions = diagram
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished);

      if (minimumMs) {
        motions.push(new Promise((resolve) => setTimeout(resolve, minimumMs)));
      }

      await Promise.allSettled(motions);

      return advance();
    }

    return advance();
  }

  function loadReminders() {
    for (const [name, hour] of Object.entries(initial)) {
      schedule(name, now + hour - startHour);
    }

    setPins();
    renderPhase(
      phase.schedule,
      `The object sets three new reminders. The next renewal is at ${timeAt(pending.renew)}. Each name gets a fresh key.`,
      'Three new reminders'
    );

    return dwellMs.load;
  }

  function moveRenew() {
    const earlier = pending.renew === now + lateRenewalHours;
    const hour = earlier ? now + 1 : now + lateRenewalHours;
    const from = pending.renew;
    schedule('renew', hour);
    setPins();
    const next = nextName();

    const action = from
      ? `Move renew from ${timeAt(from)} to ${timeAt(hour)}.`
      : `Set renew for ${timeAt(hour)}.`;

    renderPhase(
      phase.schedule,
      `${action} The same bell now wakes for ${next} at ${timeAt(pending[next])}.`,
      `Renewal set · ${keys.renew}`
    );
  }

  function startHandler(name) {
    releases[name].querySelector('[data-copy]').textContent = keys[name];
    setRelease(name, 'loaded', `running · ${keys[name]}`, 'HANDLER HAS KEY');
  }

  function renderKeyMatch(name, note, outcome) {
    setRelease(name, 'matched', `done · ${keys[name]}`, 'MATCH · RELEASE');
    renderPhase(phase.settle, note, outcome);
  }

  function runClock(example) {
    const name = nextName() ?? 'renew';
    let key;

    function turn() {
      key = keys[name];
      renderPhase(
        phase.strike,
        `The wheel carries ${name} to the lever at ${timeAt(pending[name])}.`,
        `First pin · ${name}`
      );

      return turnToNext();
    }

    function strike() {
      diagram.querySelector('[data-source]').textContent = `DUE · ${name}`;
      startHandler(name);
      renderPhase(
        phase.strike,
        `${timeAt(now)}: the bell rings. ${name} takes a copy of ${key}. Its row stays in SQLite until settlement.`,
        `${name} still pending`,
        true
      );

      return dwellMs.strike;
    }

    function match() {
      renderKeyMatch(
        name,
        `${name} succeeded. Its key fits because the stored generation is still the one it started with.`,
        `${key} fits`
      );

      return dwellMs.match;
    }

    function release() {
      delete pending[name];
      setPins();
      const next = nextName();

      const outcome = next
        ? `Next: ${next} at ${timeAt(pending[next])}.`
        : 'All three pins are idle. The alarm is cleared.';

      const retryNote = example === 'evict' ? `The retry reused ${key}. ` : '';
      renderPhase(
        phase.settle,
        `${retryNote}${name} succeeded. Its pin retracts and its row is deleted. ${outcome}`,
        `${name} row deleted`
      );
    }

    function replace() {
      const later = Object.values(pending).filter((hour) => hour > now);

      const replacement = later.length
        ? Math.max(...later) + replacementGapHours
        : now + soleReplacementHours;

      schedule(name, replacement);
      setPins();
      setRelease(name, 'loaded changed', `running · ${key}`, 'LOCK CHANGED');
      renderPhase(
        phase.settle,
        `While ${name} runs, a new call moves its pin to ${timeAt(replacement)}. The lock changes to ${keys[name]}, but the handler still holds ${key}.`,
        'Same pin · new generation'
      );

      return dwellMs.replace;
    }

    function block() {
      setRelease(name, 'blocked', `done · ${key}`, 'MISMATCH · BLOCKED');
      renderPhase(
        phase.settle,
        `${key} no longer fits. The old handler cannot delete the new ${name} reminder at ${timeAt(pending[name])}.`,
        `${key} ≠ ${keys[name]} · replacement kept`
      );

      return dwellMs.block;
    }

    function evict() {
      setRelease(name, 'evicted', 'evicted', 'LIVE COPY LOST');
      renderPhase(
        phase.strike,
        `The receiver got the request, but the object was evicted before ${name} settled. The live copy of ${key} drops away. The pin stays put.`,
        `Stored key · ${key}`
      );

      return dwellMs.evict;
    }

    function retry() {
      setRelease(name, 'loaded', `retrying · ${key}`, 'SAME KEY · RETRY');
      renderPhase(
        phase.strike,
        `The physical alarm wakes a new instance. It retries ${name} with ${key}. The receiver must deduplicate the repeated request by that key.`,
        `Stored key · ${key}`,
        true
      );

      return dwellMs.retry;
    }

    if (example === 'replace') {
      return play(turn, strike, replace, block);
    }

    if (example === 'evict') {
      return play(turn, strike, evict, retry, match, release);
    }

    return play(turn, strike, match, release);
  }

  function runTogether() {
    const next = nextName() ?? 'renew';
    const first = next === 'renew' ? 'renew' : 'sweep';
    const second = 'expire';

    return play(
      () => {
        const due = pending[nextName()];
        const joining = pending[first] === due ? second : first;

        if (pending[joining] !== due) {
          schedule(joining, due);
        }

        setPins();
        renderPhase(
          phase.schedule,
          `Set ${joining} for ${timeAt(due)} too. The two pins line up on separate tracks. Only one physical alarm is set.`,
          '2 pins due · 1 bell'
        );

        return dwellMs.align;
      },
      turnToNext,
      () => {
        startHandler(first);
        startHandler(second);
        renderPhase(
          phase.strike,
          `One wake finds two due names. With two free permits, ${first} and ${second} can run at the same time. Each has its own key.`,
          '1 wake · 2 handlers',
          true
        );

        return dwellMs.bothRunning;
      },
      () => {
        renderKeyMatch(
          first,
          `${first} finishes first. ${keys[first]} unlocks only its pin. ${second} is still running with ${keys[second]}.`,
          `${second} still running`
        );

        return dwellMs.firstMatch;
      },
      () => {
        delete pending[first];
        setPins();
        diagram.querySelector('[data-source]').textContent = `DUE · ${second}`;
        renderPhase(
          phase.settle,
          `${first} has cleared. ${second} is still running, so its pin stays in place.`,
          `${second} still running`
        );

        return dwellMs.firstRelease;
      },
      () => {
        renderKeyMatch(
          second,
          `${second} now succeeds. Its own key releases the second pin without another bell strike.`,
          `${second} finishing`
        );

        return dwellMs.secondMatch;
      },
      () => {
        delete pending[second];
        setPins();
        const remaining = nextName();

        const outcome = remaining
          ? `${remaining} is next at ${timeAt(pending[remaining])}.`
          : 'No reminders remain.';

        renderPhase(
          phase.settle,
          `One wake ran two handlers. Two pins retracted. ${outcome}`,
          '1 wake · 2 pins retracted'
        );
      }
    );
  }

  function enqueue(action) {
    sequence = sequence.then(() => diagram.isConnected && action());

    return sequence;
  }

  move.onclick = () => enqueue(() => play(moveRenew));
  run.onclick = () => enqueue(() => nextName() && runClock());
  plate.querySelector('[data-name="renew"] .tag').onclick = () => move.click();
  plate.querySelector('#strike').onclick = () => run.click();
  plate.querySelector('#together').onclick = () => enqueue(runTogether);
  plate.querySelector('#replace-running').onclick = () =>
    enqueue(() => runClock('replace'));
  plate.querySelector('#evict').onclick = () =>
    enqueue(() => runClock('evict'));
};
