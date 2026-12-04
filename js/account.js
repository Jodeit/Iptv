// Account sign-in (Google): every browser signed into the same account gets the same profiles.
//
// The server keeps the account's list of profile tokens (see proxy/accounts.js). Here we keep that list and
// this device's profiles in step: profiles made or linked on this device are added to the account, and the
// account's profiles appear on this device. Profile data itself still syncs through Profiles as before.
//
// In Chrome, Google's automatic sign-in (FedCM) signs you in without a click once you've agreed the first time.

const GSI = 'https://accounts.google.com/gsi/client';

const read = (k, d) => { try { const v = localStorage.getItem(`o3xr.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(`o3xr.${k}`, JSON.stringify(v)); } catch { /* full or blocked */ } };
const remove = (k) => { try { localStorage.removeItem(`o3xr.${k}`); } catch { /* ignore */ } };

// Google blocks sign-in inside app WebViews (the Android TV and Quest apps); those link through a phone instead.
export const signInSupported = (ua = navigator.userAgent) => !/TunerTV|TunerQuest|; wv\)/.test(ua);

export class Account {
  // profiles: the Profiles instance. onChange(): sign-in state or account changed. onError(message).
  constructor({ apiBase, profiles, onChange = () => {}, onError = () => {}, onLog }) {
    this.apiBase = apiBase;
    this.profiles = profiles;
    this.onChange = onChange;
    this.onError = onError;
    this.onLog = onLog;
    this.clientId = null;
    this.busy = null;
    this.timer = 0;
    this.lastRefresh = 0;
    // Pick up profiles added on other devices (a TV can sit open for days)
    if (typeof document === 'undefined') return; // tests
    addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - this.lastRefresh > 5 * 60 * 1000) this.refresh();
    });
    setInterval(() => { if (document.visibilityState === 'visible') this.refresh(); }, 30 * 60 * 1000);
  }

  get session() { return read('session', null); }
  get info() { return read('account', null); } // { email, name, picture, profiles: [{ token, name }] }
  get signedIn() { return !!this.session; }
  get available() { return !!this.clientId && signInSupported(); }

  async api(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (this.session) headers.authorization = `Bearer ${this.session}`;
    const res = await fetch(new URL(path, this.apiBase()), { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, ok: res.ok, data };
  }

  // Ask the server whether sign-in is set up, load Google's script, and sign in silently where we can.
  async init() {
    try {
      const r = await this.api('auth/config');
      this.clientId = r.ok ? r.data?.google || null : null;
    } catch { this.clientId = null; }
    if (this.signedIn) this.refresh();
    if (!this.available) { this.onChange(); return; }
    await this.loadGsi();
    this.onChange();
    // Automatic sign-in, unless this device was signed out on purpose
    if (!this.signedIn && !read('signedOut', false)) {
      try { window.google.accounts.id.prompt(); } catch { /* blocked or dismissed */ }
    }
  }

  loadGsi() {
    if (window.google?.accounts?.id) return Promise.resolve(this.setupGsi());
    return new Promise((ok) => {
      const s = document.createElement('script');
      s.src = GSI;
      s.async = true;
      s.onload = () => { this.setupGsi(); ok(); };
      s.onerror = () => { this.clientId = null; ok(); };
      document.head.append(s);
    });
  }

  setupGsi() {
    window.google.accounts.id.initialize({
      client_id: this.clientId,
      callback: (r) => this.signInWithGoogle(r.credential),
      auto_select: true,
      use_fedcm_for_prompt: true,
      use_fedcm_for_button: true,
      itp_support: true,
      cancel_on_tap_outside: true,
      context: 'signin',
    });
  }

  // Google's own "Sign in with Google" button, drawn into `el`.
  renderButton(el) {
    if (!this.available || !window.google?.accounts?.id || !el) return;
    el.innerHTML = '';
    window.google.accounts.id.renderButton(el, { type: 'standard', theme: 'filled_black', shape: 'pill', text: 'signin_with', size: 'large' });
  }

  async signInWithGoogle(credential) {
    try {
      const r = await this.api('auth/google', { method: 'POST', body: { credential } });
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      write('session', r.data.session);
      write('account', r.data.account);
      remove('signedOut');
      this.onLog?.('sync', 'Signed in', { profiles: r.data.account.profiles?.length || 0 });
      await this.reconcile(r.data.account);
    } catch (err) {
      this.onError(err.message);
    }
    this.onChange();
  }

  signOut() {
    remove('session');
    remove('account');
    write('signedOut', true);
    try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* ignore */ }
    this.onChange();
  }

  // A TV linked by a signed-in phone gets its own session that way (see Profiles.tvWait).
  async adoptSession(session) {
    if (!session) return;
    write('session', session);
    remove('signedOut');
    await this.refresh();
  }

  // Fetch the account and bring this device in step with it.
  async refresh() {
    if (!this.signedIn) return;
    this.lastRefresh = Date.now();
    try {
      const r = await this.api('account');
      if (r.status === 401) { remove('session'); remove('account'); this.onChange(); return; }
      if (!r.ok) return;
      write('account', { ...this.info, ...r.data });
      await this.reconcile(r.data);
      this.onChange();
    } catch { /* offline: try again next time */ }
  }

  // The profile list on this device changed: send any new ones to the account (debounced).
  localChanged() {
    if (!this.signedIn) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reconcile(this.info), 800);
  }

  // Union of the account's and this device's profiles, minus any removed from this device on purpose.
  reconcile(acct) {
    if (this.busy) return this.busy.then(() => this.reconcile(this.info));
    this.busy = (async () => {
      const skip = new Set(read('accountSkip', []));
      const remote = new Map((acct?.profiles || []).map((p) => [p.token, p]));
      const local = this.profiles.list();
      const localTokens = new Set(local.map((p) => p.token));

      const add = local.filter((p) => !remote.has(p.token)).map((p) => ({ token: p.token, name: p.name }));
      if (add.length) {
        const r = await this.api('account/profiles', { method: 'POST', body: { add } });
        if (r.ok) write('account', { ...this.info, ...r.data });
      }
      const stale = [];
      for (const p of remote.values()) {
        if (localTokens.has(p.token) || skip.has(p.token)) continue;
        try {
          await this.profiles.join(p.token, p.name, { activate: !this.profiles.active() });
        } catch {
          stale.push(p.token); // deleted on another device
        }
      }
      if (stale.length) {
        const r = await this.api('account/profiles', { method: 'POST', body: { remove: stale } });
        if (r.ok) write('account', { ...this.info, ...r.data });
      }
    })().catch(() => {}).finally(() => { this.busy = null; });
    return this.busy;
  }

  // "Remove from this device": don't bring it back on the next sign-in here.
  skip(token) {
    write('accountSkip', [...new Set([...read('accountSkip', []), token])]);
  }

  // "Delete everywhere": take it off the account too.
  async forget(token) {
    if (!this.signedIn) return;
    const r = await this.api('account/profiles', { method: 'POST', body: { remove: [token] } });
    if (r.ok) write('account', { ...this.info, ...r.data });
  }
}
