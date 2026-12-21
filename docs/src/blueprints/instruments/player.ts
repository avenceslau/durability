window.createInstrument = createInstrument;

function createInstrument() {
  const requestFrame = window.requestAnimationFrame.bind(window);
  const params = new URLSearchParams(location.search);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const room = document.querySelector<SVGSVGElement>('#room')!;
  const play = document.querySelector<HTMLButtonElement>('#play')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset')!;
  const speed = document.querySelector<HTMLSelectElement>('#speed')!;
  const slider = document.querySelector<HTMLInputElement>('#scrub')!;
  const heading = document.querySelector('h2')!;
  const summary = document.querySelector('#summary')!;

  const parts = new Map(
    Array.from(room.querySelectorAll<SVGElement>('[id]'), (node) => [
      node.id,
      node,
    ])
  );

  const colors = {
    ink: 'var(--ink)',
    deep: 'var(--deep)',
    paper: 'var(--paper)',
    wash: 'var(--wash)',
    green: 'var(--ok)',
    mint: 'var(--ok-tint)',
    orange: 'var(--warn)',
    amber: 'var(--warm)',
    steel: 'var(--steel)',
  };

  function part(id: string) {
    return parts.get(id)!;
  }

  function change(id: string, attribute: string, value: string | number) {
    const node = part(id);

    if (node.getAttribute(attribute) !== String(value)) {
      node.setAttribute(attribute, String(value));
    }
  }

  function label(id: string, value: string) {
    const node = document.getElementById(id)!;

    if (node.textContent !== value) {
      node.textContent = value;
    }
  }

  function step(time: number, start: number, end: number) {
    const value = Math.max(0, Math.min(1, (time - start) / (end - start)));

    return value * value * (3 - 2 * value);
  }

  function pulse(time: number, center: number, width: number) {
    return 1 - step(Math.abs(time - center), 0, width);
  }

  const sound = document.querySelector<HTMLButtonElement>('#sound');
  let audio: AudioContext | undefined;
  let audible = false;

  if (sound) {
    sound.onclick = async () => {
      audio ??= new AudioContext();
      await audio.resume();
      audible = !audible;
      sound.setAttribute('aria-pressed', String(audible));
      sound.textContent = audible ? 'Sound on' : 'Sound off';
    };
  }

  function tone(frequency: number, seconds: number, volume = 0.066) {
    if (!audio || !audible) {
      return;
    }

    const now = audio.currentTime;
    const gain = audio.createGain();
    const note = audio.createOscillator();
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + seconds);
    note.frequency.value = frequency;
    note.connect(gain);
    gain.connect(audio.destination);
    note.start(now);
    note.stop(now + seconds);
  }

  function playback(
    draw: (ms: number) => string[],
    restart: () => void,
    onAdvance?: (before: number, after: number) => void
  ) {
    let position = 0;
    let duration = 0;
    let frame = 0;
    let last = 0;
    let playing = false;

    function render(ms: number) {
      position = Math.max(0, Math.min(ms, duration));
      const [phase, title, detail] = draw(position);

      if (heading.textContent !== title) {
        heading.textContent = title;
      }

      label('phase', phase);
      label('note', detail);
      label('elapsed', (position / 1000).toFixed(1) + 's');
      slider.value = String(Math.round(position));
      slider.setAttribute(
        'aria-valuetext',
        `${(position / 1000).toFixed(1)} seconds: ${title}`
      );
    }

    function pause() {
      cancelAnimationFrame(frame);
      playing = false;
      play.setAttribute('aria-pressed', 'false');
      play.textContent = position >= duration ? '↺ Replay' : '▶ Play';
    }

    function tick(stamp: number) {
      const delta = last ? Math.min(stamp - last, 80) : 0;
      const before = position;
      last = stamp;
      render(position + delta * Number(speed.value));
      onAdvance?.(before, position);

      if (position >= duration) {
        pause();
      } else if (playing) {
        frame = requestFrame(tick);
      }
    }

    function start() {
      cancelAnimationFrame(frame);
      last = 0;
      playing = true;
      play.setAttribute('aria-pressed', 'true');
      play.textContent = 'Ⅱ Pause';
      frame = requestFrame(tick);
    }

    function select(end: number, from = 0, autoplay = !reduced) {
      duration = end;
      const manual = !Number.isFinite(end);
      slider.closest('.timeline')!.toggleAttribute('hidden', manual);

      if (!manual) {
        slider.max = String(end);
        label('duration', (end / 1000).toFixed(1) + 's');
      }

      render(from);

      if (autoplay && position < duration) {
        start();
      } else {
        pause();
      }
    }

    function init(end: number) {
      const requested = Number(params.get('t'));
      const from = Number.isFinite(requested) ? requested * 1000 : 0;
      select(end, from, !params.has('paused') && !reduced);
    }

    play.onclick = () => {
      if (playing) {
        pause();

        return;
      }

      if (position >= duration) {
        render(0);
      }

      start();
    };

    reset.onclick = restart;
    slider.oninput = () => {
      position = Number(slider.value);
      pause();
      render(position);
    };

    return {
      select,
      init,
      pause,
      get playing() {
        return playing;
      },
    };
  }

  return {
    params,
    room,
    colors,
    summary,
    part,
    change,
    label,
    step,
    pulse,
    tone,
    playback,
  };
}
