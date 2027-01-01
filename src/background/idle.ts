// What goes into the page itself (its own world, not the extension's) of a tab where programs may write.

/**
 * Has the page's idle callbacks run while nobody looks at it. Chrome holds them back in a tab that has been hidden for
 * some seconds, till it is looked at. Gemini loads what its first message needs in one: sent by the extension in such a
 * tab, that message stood still, and went out whenever the user came by.
 *
 * It runs in the page, alone: nothing outside the function is there. A timer is used, which Chrome slows down in hidden
 * tabs, so that a page that asks for the next idle callback in each one does not run without a pause.
 */
export function idleWhileHidden(): void {
  const w = window as Window & { gmbIdle?: boolean };
  if (w.gmbIdle || !w.requestIdleCallback) return;
  Object.defineProperty(w, "gmbIdle", { value: true });
  const request = w.requestIdleCallback.bind(w);
  const cancel = w.cancelIdleCallback.bind(w);
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  w.requestIdleCallback = (callback, options) => {
    const id = request((deadline) => {
      clearTimeout(timers.get(id));
      timers.delete(id);
      callback(deadline);
    }, options);
    // one asked for just before the tab was hidden is held back too
    const timer = setTimeout(() => {
      timers.delete(id);
      if (!document.hidden) return;
      cancel(id);
      const end = performance.now() + 10;
      callback({ didTimeout: false, timeRemaining: () => Math.max(0, end - performance.now()) });
    }, document.hidden ? 20 : 1000);
    timers.set(id, timer);
    return id;
  };
  w.cancelIdleCallback = (id) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
    cancel(id);
  };
}

/**
 * Keeps the animation frames the page asked for, and runs them on the event `name` where nobody looks at the page: Chrome
 * runs none in a hidden tab. Gemini does without them there, but for one case: where the network broke off, it ends the
 * answer in one, and until somebody looks it goes on "writing", with all of the answer there, and takes no more messages.
 * Not by itself, as the idle callbacks: with frames, Gemini draws its answers word by word there too, and slowly.
 *
 * It runs in the page, alone: nothing outside the function is there.
 */
export function framesOnEvent(name: string): void {
  const w = window as Window & { gmbFrames?: boolean };
  if (w.gmbFrames) return;
  Object.defineProperty(w, "gmbFrames", { value: true });
  const request = w.requestAnimationFrame.bind(w);
  const cancel = w.cancelAnimationFrame.bind(w);
  const waiting = new Map<number, FrameRequestCallback>();
  w.requestAnimationFrame = (callback) => {
    const id = request((time) => {
      waiting.delete(id);
      callback(time);
    });
    waiting.set(id, callback);
    return id;
  };
  w.cancelAnimationFrame = (id) => {
    waiting.delete(id);
    cancel(id);
  };
  // one frame after the other: what a frame leads to may ask for the next. A message is not slowed down as a timer is
  const channel = new MessageChannel();
  let left = 0;
  const next = () => {
    if (!document.hidden || !waiting.size) left = 0;
    if (left <= 0) return;
    left--;
    for (const [id, callback] of [...waiting]) {
      if (!waiting.delete(id)) continue;
      cancel(id);
      try {
        callback(performance.now());
      } catch (e) {
        reportError(e);
      }
    }
    channel.port2.postMessage(0);
  };
  channel.port1.onmessage = next;
  document.addEventListener(name, () => {
    const runs = left > 0;
    left = 60;
    if (!runs) next();
  });
}
