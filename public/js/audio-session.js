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
