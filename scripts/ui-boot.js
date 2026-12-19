// Test-only module table + native right-sidebar host shim. Runs the real client
// bundle against the real React/ReactDOM shipped with DSH. The fake host records
// tab-type registrations and exposes explicit render controls; it does not
// pretend to be the real DSH window.
(function () {
  var defs = window.__defs || [];
  var chunks = new Map();
  var drive = null;
  for (var i = 0; i < defs.length; i++) {
    var d = defs[i];
    if (d.chunk) chunks.set(d.chunk, d);
    if (d.id === 'dsh-codrive') drive = d;
  }
  if (!drive) throw new Error('dsh-codrive bundle was not registered');
  var values = new Map();
  var aliases = {
    react: 'client.react.js',
    'react/jsx-runtime': 'client.react-jsx-runtime.js',
    'react-dom': 'client.react-dom.js',
    'react-dom/client': 'client.react-dom-client.js',
  };
  function loadChunk(name) {
    if (values.has(name)) return values.get(name);
    var def = chunks.get(name);
    if (!def) throw new Error('missing vendor chunk ' + name);
    var req = function (spec) {
      if (spec.indexOf('./') === 0) return loadChunk(spec.slice(2));
      if (aliases[spec]) return loadChunk(aliases[spec]);
      throw new Error('unknown vendor module ' + spec);
    };
    var exported = def.factory(req);
    values.set(name, exported);
    return exported;
  }
  var React = loadChunk('client.react.js');
  var ReactDOM = loadChunk('client.react-dom-client.js');
  var plugin = drive.factory(function (spec) {
    if (spec === 'react') return React;
    if (spec === 'react-dom') return loadChunk('client.react-dom.js');
    throw new Error('unknown client dependency ' + spec);
  });

  var registrations = new Map();
  var tabTypes = new Map();
  var cleanups = [];
  var openedCalls = [];
  // Controlled stand-in for DSH's public InputState/InputActions. Drafts are
  // keyed by session and subscribers behave like useInput selectors.
  var nativeInputs = new Map();
  function inputRow(sessionId) {
    if (!nativeInputs.has(sessionId)) {
      nativeInputs.set(sessionId, { state: { draft: '', draftRev: 0, phase: 'plain', queue: [] }, listeners: new Set(), actions: null });
    }
    var row = nativeInputs.get(sessionId);
    function publish(patch) {
      row.state = Object.assign({}, row.state, patch);
      row.listeners.forEach(function (listener) { try { listener(); } catch (e) {} });
      if (window.__ui.nativeElement && window.__ui.entrySession === sessionId) window.__ui.nativeElement.textContent = row.state.draft;
    }
    if (!row.actions) row.actions = {
      setDraft: function (text) {
        var next = typeof text === 'string' ? text : '';
        if (row.state.draft === next) return;
        publish({ draft: next, draftRev: (row.state.draftRev || 0) + 1 });
      },
      persistDraft: function () {},
      submit: function () {
        if (row.state.phase !== 'plain' && row.state.phase !== 'idle') return;
        var text = row.state.draft;
        if (!text || !text.trim()) return;
        // Mirror the host contract: accepted native submission locks the
        // composer, then clears the draft and bumps draftRev. Keep the send
        // state visible for a tick so a slow model reply cannot mistake this
        // accepted message for an unchanged composer.
        openedCalls.push({ submitted: sessionId, text: text });
        publish({ phase: 'sending' });
        setTimeout(function () {
          if (row.state.phase !== 'sending') return;
          publish({ draft: '', draftRev: (row.state.draftRev || 0) + 1, phase: 'plain' });
        }, 0);
      },
    };
    return row;
  }
  var services = {
    sidebarRightTabs: {
      register: function (def) {
        if (!def || !def.id || !def.kind) throw new Error('invalid native tab definition');
        if (tabTypes.has(def.kind)) throw new Error('duplicate native tab kind ' + def.kind);
        tabTypes.set(def.kind, def);
        return function () { if (tabTypes.get(def.kind) === def) tabTypes.delete(def.kind); };
      },
    },
    sidebarRight: {
      openTabIn: function (sessionId, kind, options) {
        openedCalls.push({ sessionId: sessionId, kind: kind, options: options || null });
      },
    },
  };
  var ctx = {
    slots: {
      inject: function (_name, fn) { return fn(); },
      register: function (def, component) {
        if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) throw new Error('invalid slot component');
        var key = def.name + ':' + (def.key || def.id || '');
        if (registrations.has(key)) throw new Error('duplicate slot registration ' + key);
        registrations.set(key, { def: def, component: component });
        return function () { if (registrations.get(key) && registrations.get(key).def === def) registrations.delete(key); };
      },
    },
    get: function (name) { return services[name]; },
    inject: function (deps, fn) {
      for (var i = 0; i < deps.length; i++) if (!services[deps[i]]) return function () {};
      fn(ctx);
      return function () {};
    },
    effect: function (fn, _label) {
      var dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return function () { if (typeof dispose === 'function') dispose(); };
    },
  };
  plugin.apply(ctx);

  var KIND = 'codrive';
  var TAB_ID = 'dsh-codrive:codrive';
  var nativeState = { sessionId: null, visible: true };
  var entryState = { sessionId: null, useInput: null, inputActions: null };

  function entryRegistration() {
    var found = registrations.get('conversation.input.left:codrive:entry');
    if (!found) throw new Error('composer entry was not registered');
    return found;
  }
  function nativeRegistration() {
    var found = registrations.get('sidebar.right.pane.tab:' + TAB_ID);
    if (!found) throw new Error('native right-sidebar body was not registered');
    return found;
  }
  function renderNative() {
    if (!nativeState.sessionId) {
      window.__ui.nativeRoot.render(null);
      return;
    }
    var reg = nativeRegistration();
    var bag = typeof reg.def.inject === 'function' ? reg.def.inject(nativeState.sessionId) : { sessionId: nativeState.sessionId };
    var props = Object.assign({}, bag, {
      useTabInfo: function () { return { tab: { id: 'tab-ui', kind: KIND, visible: nativeState.visible } }; },
    });
    window.__ui.nativeRoot.render(React.createElement(reg.component, props));
  }
  function disposeAll() {
    for (var j = cleanups.length - 1; j >= 0; j--) {
      try { cleanups[j](); } catch {}
    }
    cleanups.length = 0;
    registrations.clear();
    tabTypes.clear();
  }

  window.__ui = {
    React: React,
    ReactDOM: ReactDOM,
    plugin: plugin,
    ctx: ctx,
    entryRoot: null,
    nativeRoot: null,
    settingsRoot: null,
    nativeState: nativeState,
    get registrations() { return registrations; },
    get tabTypes() { return tabTypes; },
    get openedCalls() { return openedCalls; },
    entrySession: null,
    nativeElement: null,
    get nativeInputs() { return nativeInputs; },
    setNativeDraft: function (sessionId, text) {
      var row = inputRow(sessionId);
      row.actions.setDraft(text);
    },
    get settingsRegistration() { return registrations.get('settings.section:dsh-codrive'); },
    mountEntry: function (sessionId) {
      if (!this.entryRoot) this.entryRoot = ReactDOM.createRoot(document.getElementById('root'));
      var reg = entryRegistration();
      var bag = typeof reg.def.inject === 'function' ? reg.def.inject(sessionId) : {};
      this.entrySession = sessionId;
      this.nativeElement = document.getElementById('native-input');
      var row = inputRow(sessionId);
      this.nativeElement.textContent = row.state.draft;
      entryState.useInput = function useInput(selector) {
        var pair = React.useState(0);
        var setTick = pair[1];
        React.useEffect(function () {
          var listener = function () { setTick(function (n) { return n + 1; }); };
          row.listeners.add(listener);
          return function () { row.listeners.delete(listener); };
        }, [row]);
        return typeof selector === 'function' ? selector(row.state) : row.state;
      };
      this.entryRoot.render(React.createElement(reg.component, Object.assign({}, bag, { sessionId: sessionId, useInput: entryState.useInput, inputActions: row.actions, useTabInfo: function () { return { tab: { id: 'entry-ui', kind: 'entry', visible: true } }; } })));
    },
    unmountEntry: function () { if (this.entryRoot) { this.entryRoot.unmount(); this.entryRoot = null; } },
    showTab: function (sessionId) {
      nativeState.sessionId = sessionId;
      nativeState.visible = true;
      if (!this.nativeRoot) this.nativeRoot = ReactDOM.createRoot(document.getElementById('native-root'));
      renderNative();
    },
    setVisible: function (visible) { nativeState.visible = !!visible; renderNative(); },
    closeTab: function () {
      nativeState.sessionId = null;
      nativeState.visible = true;
      renderNative();
    },
    unmountNative: function () { if (this.nativeRoot) { this.nativeRoot.unmount(); this.nativeRoot = null; } },
    mountSettings: function () {
      var reg = this.settingsRegistration;
      if (!reg) throw new Error('native settings section was not registered');
      var host = document.getElementById('settings-root');
      host.style.display = 'block';
      if (!this.settingsRoot) this.settingsRoot = ReactDOM.createRoot(host);
      var bag = typeof reg.def.inject === 'function' ? reg.def.inject() : {};
      this.settingsRoot.render(React.createElement(reg.component, bag));
    },
    unmountSettings: function () {
      if (this.settingsRoot) { this.settingsRoot.unmount(); this.settingsRoot = null; }
      document.getElementById('settings-root').style.display = 'none';
    },
    disposeAll: disposeAll,
  };
  window.__ui.mountEntry('sess-ui');
  window.__uiReady = true;
})();
