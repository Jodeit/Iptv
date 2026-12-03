import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBackToMenu } from '../js/back-nav.js';

// A stand-in for the browser's history: a stack of states, Back fires popstate with the new top.
function fakeWindow() {
  const listeners = [];
  const stack = [null];
  let i = 0;
  const pop = () => { for (const f of listeners) f({ state: stack[i] }); };
  const history = {
    get state() { return stack[i]; },
    get length() { return stack.length; },
    pushState(s) { stack.length = i + 1; stack.push(s); i++; },
    back() { if (i > 0) { i--; pop(); } },
    forward() { if (i < stack.length - 1) { i++; pop(); } },
  };
  return { history, addEventListener: (t, f) => t === 'popstate' && listeners.push(f), setInterval: () => 0, at: () => i };
}

test('Back while watching opens the menu and stays on the page', () => {
  const win = fakeWindow();
  let watching = false, menus = 0;
  const sync = installBackToMenu({ watching: () => watching, toMenu: () => { menus++; watching = false; }, win });
  sync();
  assert.equal(win.history.length, 1); // nothing pushed while browsing
  watching = true; sync();
  assert.equal(win.at(), 1);
  win.history.back();
  assert.equal(menus, 1);
  assert.equal(win.at(), 0); // still on the app's own entry, not the previous site
  sync();
  assert.equal(win.at(), 0); // nothing pushed back while the menu is up
});

test('closing the picture another way takes the extra entry off', () => {
  const win = fakeWindow();
  let watching = true, menus = 0;
  const sync = installBackToMenu({ watching: () => watching, toMenu: () => menus++, win });
  sync();
  assert.equal(win.at(), 1);
  watching = false; sync(); // the guide was opened with a click
  assert.equal(win.at(), 0);
  assert.equal(menus, 0); // our own Back does not open anything
  watching = true; sync();
  assert.equal(win.at(), 1); // watching again: one entry, not two
  assert.equal(win.history.length, 2);
});
