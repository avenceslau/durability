window.initPlate = function initPlate() {
  const plate = document.querySelector('.plate');
  const diagram = plate.querySelector('svg');
  const tracks = diagram.querySelectorAll('[data-track]');
  const stations = diagram.querySelectorAll('[data-station]');
  const phases = plate.querySelectorAll('.phase-pill');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const glideMs = 740;
  const turnMs = 1800;
  const slowPulseMs = 2200;
  const fastPulseMs = 1100;
  const runStation = 1;
  const pulseOpacity = [0.4, 1, 0.4, 1];
  const { __bp: animation } = window;

  function displayStation(index, states) {
    phases.forEach((phase, step) => {
      phase.classList.toggle('active', step === index);
    });
    stations.forEach((station, step) => {
      station
        .querySelector('.readout')
        .classList.toggle('fill-ok', step <= index);
    });
    stations[index].querySelector('[data-state]').textContent = states[index];
  }

  function animateStation(index) {
    for (const part of diagram.querySelectorAll(`[data-turn="${index}"]`)) {
      part.animate({ transform: ['rotate(0deg)', 'rotate(360deg)'] }, turnMs);
    }

    if (index !== runStation) {
      return;
    }

    for (const slot of diagram.querySelectorAll('[data-run]')) {
      slot.animate(
        { opacity: pulseOpacity },
        slot.dataset.run === '0' ? slowPulseMs : fastPulseMs
      );
    }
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

  function advance(index, states) {
    displayStation(index, states);

    if (reduced) {
      if (tracks[index]) {
        advance(index + 1, states);
      }

      return;
    }

    animateStation(index);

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

  for (const button of plate.querySelectorAll('[data-states]')) {
    button.onclick = () => {
      clearScene();
      plate.querySelector('[role="status"]').textContent = button.dataset.note;
      advance(0, JSON.parse(button.dataset.states));
    };
  }
};
