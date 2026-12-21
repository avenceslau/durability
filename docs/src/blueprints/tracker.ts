window.initPlate = function initPlate() {
  const plate = document.querySelector('.plate')!;
  const diagram = plate.querySelector('svg')!;
  const tracks = diagram.querySelectorAll<SVGPathElement>('[data-track]');
  const stations = diagram.querySelectorAll('[data-station]');
  const phases = plate.querySelectorAll('.phase-pill');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const glideMs = 740;
  const turnMs = 1800;
  const scan = diagram.querySelector('[data-scan]')!;
  const animation = window.blueprintCapsules;

  function displayStation(index: number, states: string[]) {
    phases.forEach((phase, step) => {
      phase.classList.toggle('active', step === index);
    });
    stations.forEach((station, step) => {
      station
        .querySelector('.readout')!
        .classList.toggle('fill-ok', step <= index);
    });
    stations[index].querySelector('[data-state]')!.textContent = states[index];
  }

  function clearScene() {
    animation.clearCapsules(diagram);

    for (const motion of diagram.getAnimations({ subtree: true })) {
      motion.cancel();
    }

    for (const label of diagram.querySelectorAll('[data-state]')) {
      label.textContent = '—';
    }
  }

  function advance(index: number, states: string[]) {
    displayStation(index, states);

    if (reduced) {
      if (tracks[index]) {
        advance(index + 1, states);
      }

      return;
    }

    if (index === 1) {
      scan.animate({ transform: ['rotate(0deg)', 'rotate(360deg)'] }, turnMs);
    }

    if (!tracks[index]) {
      return;
    }

    const destination = index + 1;
    animation.glideCapsule(diagram, tracks[index], {
      label: `0${destination + 1}`,
      duration: glideMs,
      onDone: () => advance(destination, states),
    });
  }

  for (const button of plate.querySelectorAll<HTMLButtonElement>(
    '[data-states]'
  )) {
    button.onclick = () => {
      clearScene();
      plate.querySelector('[role="status"]')!.textContent =
        button.dataset.note!;
      advance(0, JSON.parse(button.dataset.states!));
    };
  }
};
