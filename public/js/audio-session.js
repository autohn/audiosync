// Tells iOS what the page does with sound. 'playback' plays even with the silent switch on,
// but refuses the microphone, which needs 'play-and-record'.

let microphones = 0;

function apply() {
  try {
    if (navigator.audioSession) navigator.audioSession.type = microphones ? 'play-and-record' : 'playback';
  } catch {
    // not supported
  }
}

export const claimPlayback = apply;

/** Call before asking for the microphone. Returns the function to call when done with it. */
export function claimMicrophone() {
  microphones++;
  apply();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    microphones--;
    apply();
  };
}

/**
 * Chrome moves a context whose output stays all zeros for a few seconds off the sound card onto
 * a timer. In a minimized window that timer ticks every 15.6 ms for 10 ms of sound: the context
 * runs at two thirds of real time, so captured music rushes and drags for every listener. A
 * level far below hearing (−140 dBFS) keeps the sound card, and so the real clock.
 */
export function keepOutputDevice(ctx) {
  const floor = ctx.createConstantSource();
  floor.offset.value = 1e-7;
  floor.connect(ctx.destination);
  floor.start();
}
