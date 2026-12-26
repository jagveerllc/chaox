// Another frame on the host page (not the player's parent) that tries to drive the player.
const player = parent.frames[0];
const source = 'import chaox as cx\ndef setup(sim):\n    cx.log("sibling-was-obeyed")\ndef step(sim, dt):\n    pass\n';
for (const message of [
  { chaox: 1, type: 'init', mode: 'live' },
  { chaox: 1, type: 'load', source, autoplay: true },
]) {
  player.postMessage(message, '*');
}
document.title = 'sent';
