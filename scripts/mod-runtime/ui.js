// The side-pane view of a ported Claude Code mod: draws the panes the sidecar sends
// over SSE, posts clicks back, and reports whether the person can see it.
(() => {
  const $ = (id) => document.getElementById(id);
  const { draw } = window.PorterDraw;
  const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
  const search = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
    ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
    : location.search;
  const params = new URLSearchParams(search);
  const token = (typeof cfg?.token === 'string' && cfg.token) || params.get('token') || '';
  const raw = (typeof cfg?.conversationId === 'string' && cfg.conversationId) || params.get('conversationId') || '';
  // A frame with no id, or _new, belongs to a conversation that doesn't exist yet (live).
  const conv = raw && raw !== '_new' ? raw : '';
  const isRemoteHost = cfg?.remoteHost === true || params.get('remoteHost') === '1' || params.get('remoteHost') === 'true';
  const doFetch = typeof window.sidecar?.fetch === 'function' ? window.sidecar.fetch : fetch;
  const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': token };
  const post = async (path, body, extraHeaders) => {
    const reqHeaders = extraHeaders ? { ...headers, ...extraHeaders } : headers;
    const r = await doFetch(path, { method: 'POST', headers: reqHeaders, body: JSON.stringify({ conv, ...body }) });
    let data = {};
    try {
      data = (await r?.json?.()) ?? {};
    } catch {
      data = {};
    }
    if (r?.ok === false || (typeof r?.status === 'number' && r.status >= 400)) {
      throw new Error(data?.error || `HTTP ${r?.status ?? 'error'}`);
    }
    return data;
  };
  let state = { panes: [], strips: [], commands: [], status: null };
  let active = null;
  let viewId = null;
  // False while a host that embeds this view (Hangar) says it's hidden.
  let hostVisible = true;

  // From the parent frame only. theme-change carries themeType (light/dark);
  // sidecar-visibility is Hangar saying whether it shows this frame.
  window.addEventListener('message', (e) => {
    const parentOrigin = location.ancestorOrigins?.[0];
    if (e.source !== window.parent || !e.origin || e.origin === 'null' || (parentOrigin && parentOrigin !== 'null' && e.origin !== parentOrigin)) return;
    if (e.data?.type === 'theme-change') {
      const p = e.data.payload ?? {};
      const t = p.themeType ?? p.theme;
      if (typeof t === 'string' && /dark|light/i.test(t)) {
        const mode = /light/i.test(t) ? 'light' : 'dark';
        document.documentElement.dataset.theme = mode;
        document.documentElement.setAttribute?.('data-newux-theme', mode);
      }
      const vars = p.cssVariables;
      if (vars && typeof vars === 'object' && document.documentElement.style?.setProperty) {
        for (const [k, v] of Object.entries(vars)) {
          if (k.startsWith('--') && typeof v === 'string' && !/[;{}]/.test(v)) {
            document.documentElement.style.setProperty(k, v);
          }
        }
      }
      if (!vars?.['--app-font-scale'] && document.documentElement.style?.setProperty) {
        const px = Number.parseFloat(p.fontSize ?? vars?.['--vscode-font-size'] ?? '');
        if (Number.isFinite(px) && px > 0) {
          document.documentElement.style.setProperty('--app-font-scale', (px / 14).toFixed(4));
        }
      }
    } else if (e.data?.type === 'sidecar-visibility' && typeof e.data.payload?.visible === 'boolean') {
      hostVisible = e.data.payload.visible;
      report();
    }
  });

  function toast(text) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 6000);
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
  let usePoll = false;
  let pollNudge = () => {};
  let clearPollTimer = () => {};
  const status = (text) => { $('status').textContent = text ?? ''; };
  const act = (cb, ...args) => post('/api/action', { cb: cb.$cb, args }).then((r) => {
    if (r.error) toast(r.error);
    if (usePoll) pollNudge();
  }).catch((err) => toast(err?.message || 'Action failed.'));
  const note = (className, textContent) => Object.assign(document.createElement('div'), { className, textContent });

  // Hidden copies (another conversation's frame, Hangar's embedded views) must not
  // count as a placed pane: report visibilityState plus IntersectionObserver, and
  // Hangar's word, since it can hide its own view with CSS the observer can't see.
  let inViewport = false;
  let reported = null;
  const isVisible = () => hostVisible && document.visibilityState === 'visible' && inViewport;
  function report() {
    const visible = isVisible();
    if (viewId === null || visible === reported) return;
    const wasHidden = reported === false;
    reported = visible;
    post('/api/visibility', { view: viewId, visible }).catch(() => {});
    if (usePoll) {
      if (visible) {
        if (wasHidden) pollNudge();
      } else {
        clearPollTimer();
      }
    }
  }
  new IntersectionObserver((entries) => { inViewport = entries.at(-1).isIntersecting; report(); }).observe(document.documentElement);
  document.addEventListener('visibilitychange', report);

  // One button per command, with a labeled argument field; argumentHint is help text.
  function commandBar() {
    const bar = $('commands');
    bar.replaceChildren();
    (state.commands ?? []).forEach((c, i) => {
      const wrap = document.createElement('span');
      wrap.className = 'cmd';
      const btn = document.createElement('button');
      btn.className = 'el';
      btn.textContent = `/${c.name}`;
      btn.title = c.description ?? '';
      const input = document.createElement('input');
      input.id = `cmd-arg-${i}`;
      const label = Object.assign(document.createElement('label'), { htmlFor: input.id, textContent: 'Arguments' });
      wrap.append(btn, label, input);
      if (c.argumentHint) {
        const help = Object.assign(document.createElement('span'), { id: `cmd-help-${i}`, className: 'help', textContent: `/${c.name} ${c.argumentHint}` });
        input.setAttribute('aria-describedby', help.id);
        wrap.append(help);
      }
      const run = () => post('/api/command', { command: c.name, args: input.value }).then(() => {
        input.value = '';
        if (usePoll) pollNudge();
      }).catch((err) => toast(err?.message || 'Command failed.'));
      btn.onclick = run;
      input.onkeydown = (e) => { if (e.key === 'Enter') run(); };
      bar.appendChild(wrap);
    });
    bar.hidden = !(state.commands ?? []).length;
  }

  function renderAll() {
    commandBar();
    $('strips').replaceChildren(...(state.strips ?? []).map((s) => { const d = document.createElement('div'); d.appendChild(draw(s.tree, act)); return d; }));
    const panes = state.panes ?? [];
    if (!panes.some((p) => p.id === active)) active = panes.at(-1)?.id ?? null;
    const tabs = $('tabs');
    tabs.replaceChildren();
    for (const p of panes) {
      const b = document.createElement('button');
      b.className = p.id === active ? 'on' : '';
      b.textContent = p.title;
      b.onclick = () => { active = p.id; renderAll(); };
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = ' ×';
      x.title = 'Close this pane';
      x.onclick = (e) => {
        e.stopPropagation();
        post('/api/close', { id: p.id }).then(() => { if (usePoll) pollNudge(); }).catch((err) => toast(err?.message || 'Close failed.'));
      };
      b.appendChild(x);
      tabs.appendChild(b);
    }
    tabs.hidden = panes.length === 0;
    const pane = panes.find((p) => p.id === active);
    const main = $('pane');
    if (!pane) return main.replaceChildren(note('empty', 'No pane is open. Use a command above, or ask the agent.'));
    if (pane.error) return main.replaceChildren(note('error', pane.error));
    main.replaceChildren(pane.tree ? draw(pane.tree, act) : note('empty', '(empty)'));
  }

  // Hotkeys of the active pane's buttons, when no field has focus; modifier chords forward to host when SDK preload is absent.
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const target = e.target || document.activeElement;
    const editable = Boolean(
      target &&
        (/^(?:INPUT|SELECT|TEXTAREA)$/i.test(target.tagName || '') ||
          target.isContentEditable ||
          target.getAttribute?.('role') === 'textbox')
    );
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        editable &&
        /^(?:a|c|x|v|z|y|enter)$/i.test(String(e.key || ''))
      ) {
        return;
      }
      if (window.parent && window.parent !== window && (!window.sidecar || window.sidecar.__fallback)) {
        window.parent.postMessage?.({
          type: 'sidecar-key-event',
          payload: {
            eventType: 'keydown',
            key: String(e.key || ''),
            code: String(e.code || ''),
            ctrlKey: Boolean(e.ctrlKey),
            metaKey: Boolean(e.metaKey),
            shiftKey: Boolean(e.shiftKey),
            altKey: Boolean(e.altKey),
            repeat: Boolean(e.repeat),
          },
        }, '*');
      }
      return;
    }
    if (editable) return;
    const btn = $('pane').querySelector(`button[data-hotkey="${CSS.escape(e.key)}"]`);
    if (btn) { e.preventDefault(); btn.click(); }
  });

  if (!conv) {
    $('pane').replaceChildren(note('empty', 'No conversation yet. Start one, then reopen this pane.'));
    return;
  }
  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') { document.title = msg.mod; viewId = msg.view; reported = null; report(); }
    else if (msg.type === 'state') { state = msg; status(msg.status); renderAll(); }
    else if (msg.type === 'status') status(msg.text);
    else if (msg.type === 'toast') toast(msg.text);
    else if (msg.type === 'copy') toast((await copy(msg.text)) ? 'Copied.' : 'Could not copy.');
    else if (msg.type === 'fill') toast((await copy(msg.text)) ? 'Copied. Paste it into the prompt box.' : 'Could not copy the text for the prompt box.');
  }

  const clientId = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let events = null;
  let eventsThrew = false;
  if (typeof EventSource === 'function') {
    try {
      events = new EventSource(`/api/events?token=${encodeURIComponent(token)}&conv=${encodeURIComponent(conv)}&clientId=${encodeURIComponent(clientId)}`);
    } catch {
      events = null;
      eventsThrew = true;
    }
  }
  if (!events || events.readyState === 2) {
    try { events?.close?.(); } catch {}
    usePoll = true;
    let pollBusy = false;
    let pollQueued = false;
    let pollTimer = null;
    const pollIntervalMs = isRemoteHost ? 2500 : 800;
    clearPollTimer = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      pollQueued = false;
    };
    const schedulePoll = (ms) => {
      if (pollTimer !== null) clearTimeout(pollTimer);
      pollTimer = setTimeout(() => { pollTimer = null; return pollOnce(); }, ms);
    };
    const pollOnce = async () => {
      if (pollBusy) {
        pollQueued = true;
        return;
      }
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      pollBusy = true;
      pollQueued = false;
      try {
        const r = await post('/api/poll', { view: viewId }, { 'X-Sidecar-Background-Poll': '1' });
        for (const msg of r?.messages ?? []) await handleMessage(msg);
      } catch {
        status('Disconnected from the sidecar. Retrying…');
      } finally {
        pollBusy = false;
        const shouldContinue = viewId === null || isVisible();
        if (pollQueued && shouldContinue) {
          pollQueued = false;
          schedulePoll(0);
        } else {
          pollQueued = false;
          if (shouldContinue) schedulePoll(pollIntervalMs);
        }
      }
    };
    pollNudge = () => {
      if (viewId !== null && !isVisible()) return;
      if (pollBusy) pollQueued = true;
      else schedulePoll(0);
    };
    if (eventsThrew) schedulePoll(50);
    else pollOnce();
  } else {
    events.onmessage = (e) => handleMessage(JSON.parse(e.data));
    events.onerror = () => status('Disconnected from the sidecar. Retrying…');
    events.addEventListener?.('sse_lease_expired', () => {
      try { events?.close?.(); } catch {}
      status('Session moved to a newer tab.');
    });
    window.addEventListener?.('pagehide', () => {
      try { events?.close?.(); } catch {}
      try {
        doFetch('/api/events/close', {
          method: 'POST',
          headers,
          body: JSON.stringify({ conv, clientId }),
          keepalive: true,
        }).catch?.(() => {});
      } catch {}
    });
  }

  // The workspace is the conversation's cwd until a hook reports it.
  (async () => {
    try {
      const uris = await window.sidecar?.getWorkspaceUris?.();
      const first = Array.isArray(uris) ? uris[0] : null;
      const cwd = first ? decodeURIComponent(new URL(first).pathname).replace(/^\/([A-Za-z]:)/, '$1') : '';
      await post('/api/view', { cwd });
      if (usePoll) pollNudge();
    } catch {}
  })();
})();
