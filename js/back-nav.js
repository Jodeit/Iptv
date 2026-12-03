// The browser's Back button while watching: back to the menu (guide, posters or the Tuner home), not to the
// site you came from. While the picture fills the page there is one extra history entry on top; Back pops it and
// opens the menu. When the menu comes back some other way (a click, Escape) the entry is taken off again, so the
// next Back leaves the app as before.
//
//   watching()  true while the picture is what you see (something playing, no menu over it)
//   toMenu()    open the menu over the picture

const KEY = 'tunerWatching';

export function installBackToMenu({ watching, toMenu, win = globalThis, every = 400 }) {
  const { history } = win;
  let onTop = history.state?.[KEY] === true; // a reload keeps the entry
  let ignore = 0; // pops we caused ourselves
  const sync = () => {
    const w = watching();
    if (w && !onTop) {
      history.pushState({ ...(history.state || {}), [KEY]: true }, '');
      onTop = true;
    } else if (!w && onTop && history.state?.[KEY]) {
      onTop = false;
      ignore++;
      history.back();
    }
  };
  win.addEventListener('popstate', (e) => {
    if (ignore) { ignore--; return; }
    if (e.state?.[KEY]) { onTop = true; return; } // Forward onto it: sync takes it off again if nothing is playing
    if (!onTop) return;
    onTop = false;
    if (watching()) toMenu();
  });
  win.setInterval(sync, every);
  return sync;
}
