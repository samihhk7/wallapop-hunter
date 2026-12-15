// Runs before Wallapop's page starts, in CompuSam's own send window only (its
// address carries cs_send=1); your own Wallapop tabs are left alone.
//
// Wallapop draws its chat box and switches its Send button on with the browser's
// animation frames, and Chrome stops those frames in a window that's covered by
// other windows. Then the box never appeared ("chat box not found") or the Send
// button stayed off. Here every frame also has a timer behind it: whichever comes
// first runs it, so the chat still draws while the window is covered.
(() => {
  if (!/[?&]cs_send=1(&|$)/.test(location.search)) return;
  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  let next = 0;
  window.requestAnimationFrame = (cb) => {
    const id = ++next;
    let frame = 0, timer = 0;
    const run = (t) => {
      if (!pending.delete(id)) return;
      caf(frame);
      clearTimeout(timer);
      cb(t);
    };
    pending.set(id, () => { caf(frame); clearTimeout(timer); });
    frame = raf(run);
    timer = setTimeout(() => run(performance.now()), 50);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const stop = pending.get(id);
    if (stop) { pending.delete(id); stop(); }
  };
})();
