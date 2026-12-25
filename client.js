// Co-drive browser entry. Plain browser JS — React comes from the DSH module table.
window.__ModuleLoader__.load({
  id: 'dsh-codrive',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    const KIND_ORDER = ['constraint', 'decision', 'contract', 'artifact', 'note'];
    const RISK_LABEL = { low: '低风险', medium: '中风险', high: '高风险' };
    // Only human edits to the displayed brief/progress carry the viewed version.
    // Flow-control RPCs (input intake, delivery, pause, ownership) are not edits to
    // that snapshot and must never fail just because collaboration moved on.
    const UI_VERSIONED_METHODS = new Set(['add_entry', 'answer', 'clear_goal', 'confirm_entry', 'confirm_goal', 'progress_review', 'restore_entry', 'restore_spec', 'retire_entry', 'retry_delivery', 'set_goal', 'set_policy', 'supersede_decision', 'update_entry']);

    // Drafts live outside Panel so Escape / closing the drawer never discards
    // unfinished typing. They are keyed by session id and never cross sessions.
    const DRAFTS = new Map();
    const LAST_TAB = new Map();
    const TAB_KEY = 'codrive.activeTab.v1';
    const COMPACT_KEY = 'codrive.compact.v1';
    const ADVANCED_TABS = ['progress', 'design', 'brief', 'inbox'];
    function readTab(sessionId) {
      try { return window.localStorage.getItem(`${TAB_KEY}:${sessionId}`) || LAST_TAB.get(sessionId) || 'flow'; } catch { return LAST_TAB.get(sessionId) || 'flow'; }
    }
    function rememberTab(sessionId, tab) {
      LAST_TAB.set(sessionId, tab);
      try { window.localStorage.setItem(`${TAB_KEY}:${sessionId}`, tab); } catch { /* storage may be disabled */ }
    }
    function readStoredFlag(key, fallback = false) {
      try { const stored = window.localStorage.getItem(key); return stored == null ? fallback : stored === '1'; } catch { return fallback; }
    }
    const EMPTY_DRAFT = Object.freeze({
      editingGoal: false,
      goalText: '',
      adding: false,
      kind: 'constraint',
      text: '',
      rationale: '',
      scope: 'shared',
      addDecision: null,
      editingId: null,
      editText: '',
      editRationale: '',
      editScope: 'shared',
      editDecision: null,
      dictTerm: '',
    });
    function getDraft(sessionId) {
      return { ...EMPTY_DRAFT, ...(DRAFTS.get(sessionId) || {}) };
    }
    function saveDraft(sessionId, patch) {
      const next = { ...getDraft(sessionId), ...patch };
      DRAFTS.set(sessionId, next);
      return next;
    }
    // The native composer and the co-drive page share one draft per session.
    // Only a thin React adapter touches DSH's public useInput/inputActions;
    // no document-wide input interception and no cross-session storage.
    const NATIVE_SYNC = new Map();
    const LAST_SESSION = { id: '' };
    function syncFor(sessionId) {
      let row = NATIVE_SYNC.get(sessionId);
      if (!row) {
        row = { actions: null, lastSource: '', lastValue: '', listeners: new Set(), enabled: false };
        NATIVE_SYNC.set(sessionId, row);
      }
      return row;
    }
    function publishDraft(sessionId, text) {
      const row = syncFor(sessionId);
      for (const listener of [...row.listeners]) {
        try { listener(text); } catch {}
      }
    }
    function fromNative(sessionId, text, actions) {
      const row = syncFor(sessionId);
      row.actions = actions || row.actions;
      const value = typeof text === 'string' ? text : '';
      if (row.lastSource === 'plugin' && value === row.lastValue) return;
      row.lastSource = 'native';
      row.lastValue = value;
      saveDraft(sessionId, { sayText: value });
      publishDraft(sessionId, value);
    }
    function toNative(sessionId, text) {
      const row = syncFor(sessionId);
      const value = typeof text === 'string' ? text : '';
      row.lastSource = 'plugin';
      row.lastValue = value;
      if (row.actions && typeof row.actions.setDraft === 'function') {
        try { row.actions.setDraft(value); } catch {}
      }
    }
    function hasAddDraft(draft) {
      return Boolean(draft.text.trim() || draft.rationale.trim());
    }

    // ───────────────────────────── API ─────────────────────────────
    // Every RPC is bounded: a stopped/restarting host must turn into an
    // actionable error, never a retry button that waits forever.
    const CDV_CALL_TIMEOUT_MS = 15000;
    async function call(sessionId, method, payload) {
      const url = new URL(`codrive/api/${method}`, document.baseURI).href;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), CDV_CALL_TIMEOUT_MS) : null;
      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...(payload || {}), sessionId }),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (error) {
        if (controller && controller.signal.aborted) throw new Error('共驾台服务响应超时，请点击「重试」');
        throw new Error('无法连接共驾台服务，请确认插件已加载');
      } finally {
        if (timer) clearTimeout(timer);
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || !data || data.ok !== true) {
        throw new Error((data && data.error) || `共驾台服务返回错误（HTTP ${response.status}）`);
      }
      return data;
    }

    // Both the sidebar and settings share this live update status. The server
    // owns the check timer/cache; this hook only reflects its result and lets
    // either surface request an immediate (forced) check.
    const CDV_UPDATE_EVENT = 'codrive:update-status';
    const CDV_UPDATE_DOWNLOADING_EVENT = 'codrive:update-downloading';
    const CDV_UPDATE_POLL_MS = 20000;
    const CDV_UPDATE_REPO = 'https://github.com/Read-More-Books/dsh-codrive';
    function useUpdateStatus() {
      const [update, setUpdate] = useState(null);
      const [updateBusy, setUpdateBusy] = useState(false);
      const [downloadBusy, setDownloadBusy] = useState(false);
      const aliveRef = useRef(true);
      const downloadBusyRef = useRef(false);
      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);
      const setDownloading = useCallback((value) => {
        downloadBusyRef.current = value;
        if (aliveRef.current) setDownloadBusy(value);
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(CDV_UPDATE_DOWNLOADING_EVENT, { detail: value }));
        }
      }, []);
      const broadcast = (next) => {
        if (aliveRef.current) setUpdate(next);
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(CDV_UPDATE_EVENT, { detail: next }));
        }
      };
      const checkUpdate = useCallback(async (force) => {
        if (force) setUpdateBusy(true);
        try {
          const data = await call(LAST_SESSION.id || '', 'update_check', { force: force === true });
          if (data && data.update) broadcast(data.update);
        } catch (e) {
          if (aliveRef.current) setUpdate((prev) => ({ ...(prev || {}), status: 'unavailable', error: (e && e.message) || String(e) }));
        } finally {
          if (force && aliveRef.current) setUpdateBusy(false);
        }
      }, []);
      const downloadUpdate = useCallback(async () => {
        if (downloadBusyRef.current) return;
        setDownloading(true);
        try {
          const data = await call(LAST_SESSION.id || '', 'update_download', {});
          if (data && data.update) broadcast(data.update);
        } catch (e) {
          const message = (e && e.message) || String(e);
          if (aliveRef.current) {
            setUpdate((prev) => ({ ...(prev || {}), status: (prev && prev.status) || 'available', download: { ok: false, version: (prev && prev.latestVersion) || '', error: message } }));
          }
        } finally {
          setDownloading(false);
        }
      }, []);
      useEffect(() => {
        checkUpdate(false);
        const timer = setInterval(() => checkUpdate(false), CDV_UPDATE_POLL_MS);
        const onBroadcast = (event) => {
          const next = event && event.detail;
          if (next && typeof next === 'object' && aliveRef.current) setUpdate(next);
        };
        const onDownloadBusy = (event) => {
          const next = Boolean(event && event.detail);
          downloadBusyRef.current = next;
          if (aliveRef.current) setDownloadBusy(next);
        };
        window.addEventListener(CDV_UPDATE_EVENT, onBroadcast);
        window.addEventListener(CDV_UPDATE_DOWNLOADING_EVENT, onDownloadBusy);
        return () => {
          clearInterval(timer);
          window.removeEventListener(CDV_UPDATE_EVENT, onBroadcast);
          window.removeEventListener(CDV_UPDATE_DOWNLOADING_EVENT, onDownloadBusy);
        };
      }, [checkUpdate]);
      return { update, updateBusy, downloadBusy, checkUpdate, downloadUpdate };
    }
    function UpdateNotice({ update, onCheck, onDownload, busy, downloadBusy, style }) {
      if (!update || update.status !== 'available') return null;
      const current = update.currentVersion || '';
      const latest = update.latestVersion || '';
      const href = update.releaseUrl || update.repoUrl || CDV_UPDATE_REPO;
      const download = update.download;
      const installed = Boolean(download && download.ok && download.installed);
      const summary = !download
        ? `发现共驾台新版本 v${latest}（当前 v${current}）。可直接下载更新。`
        : download.ok && download.installed
          ? `共驾台 v${download.version} 已下载并安装到本机。重启 DSH 后生效。`
          : download.ok
            ? `共驾台 v${download.version} 已下载，但未自动覆盖本地文件：${download.reason || '请手动处理。'}`
            : `下载更新失败：${download.error || '请稍后重试。'}`;
      return h('div', {
        className: 'cdv-banner cdv-banner-warn cdv-update-banner',
        role: 'status',
        'aria-live': 'polite',
        'data-testid': 'sidebar-update-available',
        style: style || { margin: '10px 16px 0' },
      },
        h(Icon, { name: 'info', size: 13 }),
        h('div', { className: 'cdv-grow' },
          h('div', { 'data-testid': 'sidebar-update-download-status', 'data-state': installed ? 'installed' : download ? (download.ok ? 'downloaded' : 'failed') : 'idle' }, summary),
          download && download.archivePath ? h('div', { className: 'cdv-update-path', 'data-testid': 'sidebar-update-download-path' }, '安装包：', h('code', null, download.archivePath)) : null,
        ),
        h('span', { className: 'cdv-update-actions' },
          installed
            ? h('span', { className: 'cdv-update-installed', 'data-testid': 'sidebar-update-installed' }, '已安装 · 重启 DSH 生效')
            : h('button', { type: 'button', className: 'cdv-update-download', 'data-testid': 'sidebar-update-download', disabled: busy || downloadBusy || !onDownload, onClick: () => onDownload && onDownload() }, downloadBusy ? '正在下载并安装…' : download && !download.ok ? '重试下载' : '下载更新'),
          h('a', { href, target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'sidebar-update-release' }, '查看新版'),
          h('button', { type: 'button', 'data-testid': 'sidebar-update-check', disabled: busy || downloadBusy, onClick: () => onCheck(true) }, busy ? '检查中…' : '检查更新'),
        ),
      );
    }

    // ───────────────────────────── Icons ─────────────────────────────
    function Wheel({ size = 14 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 8.6, stroke: 'currentColor', strokeWidth: 1.9 }),
        h('circle', { cx: 12, cy: 12, r: 2.3, fill: 'currentColor' }),
        h('path', {
          d: 'M12 14.3v6.1M10.1 12.9L4.1 10.6M13.9 12.9l6-2.3',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
        }),
      );
    }
    function Icon({ name, size = 14 }) {
      const paths = {
        close: ['M3.5 3.5l9 9', 'M12.5 3.5l-9 9'],
        plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
        edit: ['M10.8 2.9l2.3 2.3-7 7-2.8.5.5-2.8 7-7z'],
        check: ['M2.8 8.4l3.3 3.3 7.1-7.4'],
        send: ['M2.2 7.6l11.6-5.3-3.5 11.2-2.5-4.3-5.6-1.6z', 'M7.8 9.2l6-6.2'],
        inbox: ['M2 9.2l2-5.2h8l2 5.2v3.8H2V9.2z', 'M2 9.2h3.6l1 1.8h2.8l1-1.8H14'],
        lock: ['M4.3 7.2V5.4a3.7 3.7 0 017.4 0v1.8', 'M3.2 7.2h9.6v6H3.2z'],
        retry: ['M13 8a5 5 0 10-1.5 3.6', 'M13 3.5V8H8.5'],
        alert: ['M8 1.9l6.5 11.1h-13L8 1.9z', 'M8 6.1v3.6', 'M8 11.7v.1'],
        info: ['M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13z', 'M8 7.2V11.3', 'M8 4.7v.1'],
        pause: ['M5.5 3.5v9', 'M10.5 3.5v9'],
        settings: ['M2.3 4.2h6.2', 'M11.2 4.2h2.5', 'M2.3 11.8h2.5', 'M7.5 11.8h6.2', 'M10.3 4.2a1.6 1.6 0 100 .1', 'M5.7 11.8a1.6 1.6 0 100 .1'],
      };
      const list = paths[name] || paths.check;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { flexShrink: 0 },
        },
        list.map((d, i) => h('path', { key: i, d })),
      );
    }

    // ───────────────────────────── Helpers ─────────────────────────────
    function workspaceLabel(path) {
      const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : String(path || '当前工作区');
    }
    function workspaceTrail(path) {
      const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
      if (parts.length > 1) return `${parts[parts.length - 2]} / ${parts[parts.length - 1]}`;
      return parts[0] || '当前工作区';
    }
    function whoLabel(by) {
      if (!by) return '未知来源';
      if (by.role === 'human') return '你';
      return `Agent · ${by.name || '协作者'}`;
    }
    function isHumanOwned(item) {
      return item?.by?.role === 'human' || item?.protectedByHuman === true;
    }
    // Unconfirmed agent/parser input is a draft, not settled consensus. Keep
    // it out of the main brief so repeated automatic notes cannot bury what
    // the user has actually adopted.
    function isBriefDraft(item) {
      return item?.status === 'active' && item?.confirmation?.status === 'unconfirmed';
    }
    function fmtTime(value) {
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      const diff = Date.now() - d.getTime();
      if (diff < 0) return '刚刚';
      if (diff < 60000) return '刚刚';
      if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
      if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
      return `${d.getMonth() + 1}/${d.getDate()}`;
    }
    function fullTime(value) {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
    }

    // ───────────────────────────── Styles ─────────────────────────────
    const CSS = `
.cdv-entry-btn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-secondary,#5b6472);font:500 12.5px/1 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer;white-space:nowrap;user-select:none;transition:background .15s,color .15s,border-color .15s;}
.cdv-entry-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-entry-btn[data-open="true"]{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb);}
.cdv-entry-btn:focus-visible,.cdv-btn:focus-visible,.cdv-iconbtn:focus-visible,.cdv-tab:focus-visible,.cdv-linkbtn:focus-visible,.cdv-actionbtn:focus-visible,.cdv-chip-btn:focus-visible,.cdv-toast-action:focus-visible,.cdv-toast-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}
.cdv-badge{min-width:18px;height:18px;padding:0 5px;box-sizing:border-box;border-radius:999px;background:var(--dsw-alias-state-warn-primary,#d97706);color:#fff;font-size:12px;font-weight:700;line-height:18px;text-align:center;}
.cdv-page{position:relative;width:100%;height:100%;min-height:0;flex:1 1 auto;align-self:stretch;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font:13.5px/1.55 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}
.cdv-page[data-visible="false"]{display:none;}
.cdv-page *,.cdv-page *::before,.cdv-page *::after{box-sizing:border-box;}
.cdv-head{display:flex;align-items:center;gap:10px;padding:14px 12px 12px 16px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06));border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));}
.cdv-logo{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;flex-shrink:0;color:#fff;background:linear-gradient(135deg,#2563eb,#0d9488);box-shadow:0 3px 8px rgba(37,99,235,.28);}
.cdv-titles{flex:1;min-width:0;}
.cdv-title{font-size:16px;font-weight:700;line-height:1.3;display:flex;align-items:center;gap:6px;}
.cdv-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a94a3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px;}
.cdv-iconbtn{width:32px;height:32px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#5b6472);display:grid;place-items:center;cursor:pointer;flex-shrink:0;}
.cdv-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-tabs{display:flex;gap:4px;padding:8px 12px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));}
.cdv-tab{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:34px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#5b6472);font:500 13px/1 inherit;padding:7px 10px 9px;border-radius:8px 8px 0 0;cursor:pointer;}
.cdv-tab:hover{color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));}
.cdv-tab[data-active="true"]{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600;}
.cdv-tab[data-active="true"]::after{content:"";position:absolute;left:10px;right:10px;bottom:-1px;height:2px;border-radius:2px;background:var(--dsw-alias-brand-primary,#2563eb);}
.cdv-tab-count{min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-state-warn-primary,#d97706);color:#fff;font-size:12px;font-weight:700;line-height:19px;text-align:center;font-family:system-ui,sans-serif;}
.cdv-body{flex:1;min-height:0;overflow-y:auto;padding:16px 18px 22px;display:flex;flex-direction:column;gap:16px;scrollbar-width:thin;overscroll-behavior:contain;}
.cdv-banner{display:flex;align-items:flex-start;gap:7px;padding:9px 11px;border-radius:9px;font-size:12.5px;line-height:1.55;word-break:break-word;}
.cdv-banner-ok{color:var(--dsw-alias-state-success-primary,#15803d);background:rgba(21,128,61,.1);}
.cdv-banner-bad{color:var(--dsw-alias-state-error-primary,#dc2626);background:rgba(220,38,38,.09);}
.cdv-banner-warn{color:var(--dsw-alias-state-warn-primary,#b45309);background:rgba(217,119,6,.12);}
.cdv-banner button{margin-left:auto;border:none;background:transparent;color:inherit;text-decoration:underline;cursor:pointer;font:inherit;padding:4px 6px;min-height:28px;flex-shrink:0;}
.cdv-update-banner{flex-wrap:wrap;align-items:center;}
.cdv-update-banner .cdv-update-actions{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;}
.cdv-update-banner .cdv-update-actions a{color:inherit;font-weight:650;text-decoration:underline;cursor:pointer;white-space:nowrap;min-height:26px;display:inline-flex;align-items:center;}
.cdv-update-banner .cdv-update-actions button{margin-left:0;border:1px solid currentColor;border-radius:7px;padding:2px 8px;min-height:26px;text-decoration:none;}
.cdv-update-banner .cdv-update-actions button.cdv-update-download{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:700;padding:3px 10px;}
.cdv-update-banner .cdv-update-actions button.cdv-update-download:disabled{opacity:.62;cursor:wait;}
.cdv-update-installed{font-weight:700;color:#15803d;white-space:nowrap;}
.cdv-update-path{font-size:11px;opacity:.82;overflow-wrap:anywhere;margin-top:3px;line-height:1.45;}
.cdv-update-path code{font-size:11px;overflow-wrap:anywhere;}
.cdv-alerts{display:flex;flex-direction:column;gap:6px;padding:10px 12px 0;}
.cdv-card{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:12px;padding:12px 13px;background:var(--dsw-alias-bg-base,#fafafa);}
.cdv-eyebrow{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a94a3);letter-spacing:.03em;margin-bottom:6px;}
.cdv-eyebrow-count{font-weight:500;font-family:system-ui,sans-serif;letter-spacing:0;font-size:12px;}
.cdv-goal{border-left:3px solid var(--dsw-alias-brand-primary,#2563eb);padding:12px 13px 11px 14px;}
.cdv-goal-help{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#8a94a3);margin:-1px 0 8px;}
.cdv-goal-text{font-size:14px;line-height:1.6;white-space:pre-wrap;word-break:break-word;font-weight:500;}
.cdv-goal-empty{font-size:13px;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.cdv-spread{justify-content:space-between;}
.cdv-grow{flex:1;min-width:0;}
.cdv-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:32px;padding:0 12px;border-radius:8px;border:1px solid transparent;font:500 13px/1.2 inherit;cursor:pointer;white-space:nowrap;transition:background .15s,filter .15s,opacity .15s;}
.cdv-btn:disabled{opacity:.45;cursor:default;}
.cdv-readonly-content{display:flex;flex-direction:column;flex:1;min-height:0;width:100%;}
.cdv-readonly-content button,.cdv-readonly-content input,.cdv-readonly-content textarea,.cdv-readonly-content select{display:none!important;}
.cdv-btn-primary{background:var(--dsw-alias-button-primary-fill,#2563eb);color:var(--dsw-alias-label-primary-foreground,#ffffff);}
.cdv-btn-primary:not(:disabled):hover{filter:brightness(1.08);}
.cdv-btn-ghost{background:transparent;border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.3));color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-btn-ghost:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-btn-soft{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-btn-soft:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));}
.cdv-btn-danger-soft{background:rgba(220,38,38,.1);color:var(--dsw-alias-state-error-primary,#dc2626);}
.cdv-linkbtn{display:inline-flex;align-items:center;justify-content:center;min-height:30px;border:none;background:transparent;padding:4px 8px;color:var(--dsw-alias-label-tertiary,#8a94a3);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;border-radius:6px;}
.cdv-linkbtn:hover{color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));}
.cdv-linkbtn:disabled{opacity:.45;cursor:default;}
.cdv-linkbtn[data-danger="true"]{color:var(--dsw-alias-state-error-primary,#dc2626);}
.cdv-actionbtn{display:inline-flex;align-items:center;gap:4px;min-height:30px;padding:4px 8px;border-radius:6px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#5b6472);font:500 12.5px/1.2 inherit;cursor:pointer;}
.cdv-actionbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-actionbtn:disabled{opacity:.45;cursor:default;}
.cdv-actionbtn[data-danger="true"]:hover{color:var(--dsw-alias-state-error-primary,#dc2626);}
.cdv-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a94a3);line-height:1.45;}
.cdv-meta .who{max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.cdv-dot-sep{width:2px;height:2px;border-radius:50%;background:currentColor;opacity:.65;flex-shrink:0;}
.cdv-group{padding:4px 12px 6px;}
.cdv-group-title{display:flex;align-items:center;gap:6px;padding:7px 0 3px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a94a3);letter-spacing:.03em;}
.cdv-entry{padding:9px 0 8px;}
.cdv-entry + .cdv-entry{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));}
.cdv-entry-top{display:flex;align-items:flex-start;gap:6px;}
.cdv-id{display:inline-block;flex-shrink:0;font:600 12px/19px ui-monospace,SFMono-Regular,Consolas,monospace;padding:0 6px;height:19px;border-radius:5px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-tertiary,#8a94a3);margin-top:1px;}
.cdv-text{flex:1;min-width:0;font-size:13.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;}
.cdv-rationale{margin:4px 0 0 30px;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;word-break:break-word;}
.cdv-entry .cdv-meta{margin:5px 0 0 30px;}
.cdv-entry-actions{display:flex;align-items:center;gap:2px;margin-left:auto;}
.cdv-goal .cdv-meta{margin-left:0;margin-top:6px;}
.cdv-field{display:flex;flex-direction:column;gap:4px;}
.cdv-field-label{font-size:12px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-input,.cdv-textarea{width:100%;display:block;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:13px;padding:8px 10px;outline:none;transition:border-color .15s,box-shadow .15s;}
.cdv-input::placeholder,.cdv-textarea::placeholder{color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-input:focus,.cdv-textarea:focus{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 2px rgba(37,99,235,.16);}
.cdv-textarea{resize:vertical;min-height:68px;line-height:1.6;}
.cdv-form{display:flex;flex-direction:column;gap:9px;}
.cdv-chips{display:flex;flex-wrap:wrap;gap:5px;}
.cdv-chip-btn{min-height:30px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:transparent;color:var(--dsw-alias-label-secondary,#5b6472);font:500 12.5px/1.2 inherit;cursor:pointer;}
.cdv-chip-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-chip-btn[data-active="true"]{border-color:var(--dsw-alias-brand-primary,#2563eb);background:rgba(37,99,235,.1);color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600;}
.cdv-hint{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-project{padding:4px 0;border-bottom:1px solid rgba(127,127,127,.18);}
.cdv-project-summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:12px minmax(0,1fr);column-gap:4px;align-items:start;padding:3px 0;min-width:0;border-radius:5px;}
.cdv-project-summary::-webkit-details-marker{display:none;}
.cdv-project-summary::marker{content:"";}
.cdv-project-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}
.cdv-project-chevron{grid-column:1;grid-row:1;display:inline-flex;align-items:center;justify-content:center;width:12px;height:1.45em;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-project-chevron::before{content:"";width:0;height:0;border-top:4px solid transparent;border-bottom:4px solid transparent;border-left:5px solid currentColor;transition:transform .12s ease;}
.cdv-project[open] > .cdv-project-summary .cdv-project-chevron::before{transform:rotate(90deg);}
.cdv-projects-center{padding:1px 0;}
.cdv-projects-summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:4px;width:fit-content;max-width:100%;min-width:0;padding:2px 0;border-radius:5px;}
.cdv-projects-summary::-webkit-details-marker{display:none;}
.cdv-projects-summary::marker{content:"";}
.cdv-projects-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px;}
.cdv-projects-title{display:block;min-width:0;font-weight:700;line-height:1.45;overflow-wrap:anywhere;}
.cdv-projects-center[open] > .cdv-projects-summary .cdv-project-chevron::before{transform:rotate(90deg);}
.cdv-projects-body{display:flex;flex-direction:column;gap:4px;padding-top:4px;}
.cdv-project-name{grid-column:2;grid-row:1;display:block;font-weight:600;line-height:1.45;overflow-wrap:anywhere;}
.cdv-project-path{grid-column:2;grid-row:2;display:block;margin-top:1px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a94a3);overflow-wrap:anywhere;}
.cdv-project-status{grid-column:2;grid-row:3;display:block;margin-top:1px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-project-body{display:flex;flex-direction:column;gap:5px;padding:6px 0 4px 16px;}
.cdv-project-task{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12.5px;line-height:1.5;}
.cdv-project-task-title{min-width:0;overflow-wrap:anywhere;}
.cdv-project-task-status{flex-shrink:0;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-draft-note{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-chip{display:inline-flex;align-items:center;height:21px;padding:0 7px;border-radius:5px;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;}
.cdv-chip-brand{color:var(--dsw-alias-brand-primary,#2563eb);background:rgba(37,99,235,.12);}
.cdv-chip-neutral{color:var(--dsw-alias-label-secondary,#5b6472);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));}
.cdv-chip-human{color:var(--dsw-alias-state-success-primary,#0f766e);background:rgba(13,148,136,.12);}
.cdv-chip-auto{color:#92400e;background:rgba(245,158,11,.14);box-shadow:inset 0 0 0 1px rgba(245,158,11,.28);}
.cdv-kind-guide{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-kind-guide p{margin:0;}
.cdv-kind-guide .cdv-kind-hint{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-kind-label{font-weight:600;color:var(--dsw-alias-label-tertiary,#8a94a3);margin-right:3px;}
.cdv-chip-low{color:var(--dsw-alias-state-success-primary,#15803d);background:rgba(21,128,61,.12);}
.cdv-chip-medium{color:var(--dsw-alias-state-warn-primary,#b45309);background:rgba(217,119,6,.14);}
.cdv-chip-high{color:var(--dsw-alias-state-error-primary,#dc2626);background:rgba(220,38,38,.12);}
.cdv-qcard{display:flex;flex-direction:column;gap:9px;padding:12px 13px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:12px;background:var(--dsw-alias-bg-base,#fafafa);}
.cdv-qhead{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.cdv-qhead .cdv-meta{margin-left:auto;}
.cdv-qtitle{font-size:14.5px;font-weight:600;line-height:1.55;word-break:break-word;white-space:pre-wrap;}
.cdv-context{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;word-break:break-word;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07));}
.cdv-reco{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5b6472);padding:8px 10px;border-radius:8px;background:rgba(37,99,235,.07);border:1px solid rgba(37,99,235,.18);white-space:pre-wrap;word-break:break-word;}
.cdv-reco b{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600;margin-right:4px;}
.cdv-options{display:flex;flex-direction:column;gap:6px;}
.cdv-opt{display:flex;align-items:flex-start;gap:8px;padding:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));border-radius:10px;background:var(--dsw-alias-bg-layer-1,#ffffff);cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s;}
.cdv-opt:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.45));}
.cdv-opt:focus-within{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 2px rgba(37,99,235,.14);}
.cdv-opt[data-selected="true"]{border-color:var(--dsw-alias-brand-primary,#2563eb);background:rgba(37,99,235,.06);}
.cdv-opt input[type="radio"]{width:15px;height:15px;margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary,#2563eb);flex-shrink:0;}
.cdv-opt-body{flex:1;min-width:0;}
.cdv-opt-label{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13.5px;font-weight:600;line-height:1.5;word-break:break-word;}
.cdv-opt-id{font:600 12px/18px ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--dsw-alias-label-tertiary,#8a94a3);text-transform:uppercase;}
.cdv-opt-desc{display:block;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;word-break:break-word;margin-top:2px;}
.cdv-confirm{display:flex;flex-direction:column;gap:8px;padding:10px 11px;border-radius:10px;border:1px solid rgba(217,119,6,.45);background:rgba(217,119,6,.09);}
.cdv-confirm-title{display:flex;align-items:center;gap:6px;font-weight:600;font-size:13.5px;color:var(--dsw-alias-state-warn-primary,#b45309);}
.cdv-confirm-text{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-primary,#1f2328);word-break:break-word;}
.cdv-empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:26px 16px 22px;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-empty-icon{width:44px;height:44px;border-radius:13px;display:grid;place-items:center;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-tertiary,#8a94a3);margin-bottom:2px;}
.cdv-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-empty-desc{font-size:12.5px;line-height:1.65;max-width:300px;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-section-title{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a94a3);letter-spacing:.02em;margin-bottom:7px;}
.cdv-history-item{padding:10px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:transparent;}
.cdv-history-item + .cdv-history-item{margin-top:6px;}
.cdv-history-q{display:flex;align-items:flex-start;gap:6px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);word-break:break-word;white-space:pre-wrap;}
.cdv-history-a{margin:5px 0 0 28px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary,#1f2328);word-break:break-word;white-space:pre-wrap;}
.cdv-history-a b{font-weight:600;}
.cdv-delivery-row{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;margin:5px 0 0 28px;font-size:12px;line-height:1.5;}
.cdv-delivery{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-delivery[data-state="ok"]{color:var(--dsw-alias-state-success-primary,#15803d);}
.cdv-delivery[data-state="warn"]{color:var(--dsw-alias-state-warn-primary,#b45309);}
.cdv-delivery-error{flex-basis:100%;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a94a3);word-break:break-word;}
.cdv-revisions{margin:6px 0 0 30px;font-size:12px;line-height:1.55;}
.cdv-revisions summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,#8a94a3);padding:4px 0;min-height:28px;user-select:none;}
.cdv-revisions summary:hover{color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-revision{margin:5px 0;padding:7px 9px;border-left:2px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:0 7px 7px 0;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06));}
.cdv-revision-text{color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;word-break:break-word;}
.cdv-revisions-empty{margin:4px 0 0 0;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-archive{padding:0 4px;}
.cdv-archive > summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,#8a94a3);font-size:12.5px;font-weight:500;padding:6px 0;min-height:30px;user-select:none;list-style-position:inside;}
.cdv-archive > summary:hover{color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-draft-shelf{padding:10px 13px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));}
.cdv-draft-shelf>summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,#8a94a3);font-size:12.5px;font-weight:500;line-height:1.5;min-height:28px;list-style-position:inside;user-select:none;}
.cdv-draft-shelf>summary:hover,.cdv-draft-shelf[open]>summary{color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-draft-shelf[open]>summary{margin-bottom:5px;}
.cdv-draft-group{margin-top:10px;}
.cdv-draft-kind{display:flex;align-items:center;gap:8px;padding:5px 0 3px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-draft-group .cdv-entry{padding:8px 0;}
.cdv-archived-item{display:flex;align-items:flex-start;gap:6px;padding:8px 2px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));}
.cdv-archived-text{flex:1;min-width:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);word-break:break-word;white-space:pre-wrap;}
.cdv-activity{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:7px;}
.cdv-activity li{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-activity-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-border-l4,rgba(128,128,128,.5));margin-top:7px;flex-shrink:0;}
.cdv-activity-text{flex:1;min-width:0;word-break:break-word;overflow-wrap:anywhere;}
.cdv-activity time{flex-shrink:0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a94a3);white-space:nowrap;margin-top:0;}
.cdv-toast{display:flex;align-items:flex-start;gap:7px;padding:9px 10px 9px 12px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));font-size:12.5px;line-height:1.55;flex-shrink:0;}
.cdv-toast[data-tone="ok"]{color:var(--dsw-alias-state-success-primary,#15803d);background:rgba(21,128,61,.1);}
.cdv-toast[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,#b45309);background:rgba(217,119,6,.12);}
.cdv-toast[data-tone="bad"]{color:var(--dsw-alias-state-error-primary,#dc2626);background:rgba(220,38,38,.1);}
.cdv-toast[data-tone="info"]{color:var(--dsw-alias-brand-primary,#2563eb);background:rgba(37,99,235,.08);}
.cdv-toast > svg{margin-top:3px;}
.cdv-toast-text{flex:1;min-width:0;word-break:break-word;}
.cdv-toast-action{flex-shrink:0;min-height:28px;border:none;background:transparent;color:inherit;font:600 12.5px/1.2 inherit;cursor:pointer;text-decoration:underline;border-radius:6px;padding:4px 6px;}
.cdv-toast-close{flex-shrink:0;width:28px;height:28px;border:none;border-radius:6px;background:transparent;color:inherit;display:grid;place-items:center;cursor:pointer;opacity:.8;}
.cdv-toast-close:hover{opacity:1;background:rgba(128,128,128,.14);}
.cdv-foot{display:flex;align-items:center;justify-content:center;gap:6px;padding:8px 14px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));font-size:12px;line-height:1.45;color:var(--dsw-alias-label-tertiary,#8a94a3);text-align:center;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.04));flex-shrink:0;}
.cdv-flow{display:flex;flex-direction:column;gap:16px;min-width:0;}
.cdv-policy{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:11px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-base,#fafafa);}
.cdv-policy[data-mode="auto"]{border-color:rgba(13,148,136,.38);background:rgba(13,148,136,.07);}
.cdv-policy-copy{flex:1;min-width:170px;}
.cdv-policy-title{display:flex;align-items:center;gap:6px;font-size:13.5px;font-weight:650;line-height:1.5;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-policy-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-brand-primary,#2563eb);flex-shrink:0;}
.cdv-policy[data-mode="auto"] .cdv-policy-dot{background:#0d9488;box-shadow:0 0 0 3px rgba(13,148,136,.16);}
.cdv-policy-desc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#7b8492);margin-top:2px;}
.cdv-policy-note{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a94a3);margin-top:2px;}
.cdv-policy-confirm{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border-radius:10px;border:1px solid rgba(13,148,136,.42);background:rgba(13,148,136,.08);}
.cdv-policy-confirm-title{font-size:13.5px;font-weight:650;color:#0f766e;}
.cdv-policy-confirm-text{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-policy-confirm-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;}
.cdv-compose{padding:13px 14px;display:flex;flex-direction:column;gap:9px;}
.cdv-compose-title{display:flex;align-items:center;gap:6px;font-size:13.5px;font-weight:650;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-compose .cdv-textarea{min-height:96px;font-size:14px;line-height:1.65;}
.cdv-compose-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.cdv-compose-actions{display:flex;align-items:center;gap:8px;margin-left:auto;}
.cdv-counter{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a94a3);font-variant-numeric:tabular-nums;}
.cdv-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.cdv-section-head .cdv-section-title{margin-bottom:0;}
.cdv-lane-list{display:flex;flex-direction:column;gap:10px;}
.cdv-lane{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-left:3px solid var(--dsw-alias-border-l3,rgba(128,128,128,.4));border-radius:12px;padding:12px 13px;background:var(--dsw-alias-bg-base,#fafafa);display:flex;flex-direction:column;gap:8px;min-width:0;}
.cdv-lane[data-status="ready"]{border-left-color:#3b82f6;}
.cdv-lane[data-status="running"]{border-left-color:#0d9488;}
.cdv-lane[data-status="parked"]{border-left-color:#d97706;}
.cdv-lane[data-status="done"]{border-left-color:#16a34a;}
.cdv-lane[data-status="failed"]{border-left-color:#dc2626;}
.cdv-lane[data-status="cancelled"]{border-left-color:#9ca3af;opacity:.82;}
.cdv-lane-head{display:flex;align-items:flex-start;gap:7px;flex-wrap:wrap;}
.cdv-lane-title{flex:1;min-width:140px;font-size:14px;font-weight:650;line-height:1.55;word-break:break-word;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-lane-status{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:650;line-height:1.6;white-space:nowrap;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-lane-status[data-status="running"]{background:rgba(13,148,136,.14);color:#0f766e;}
.cdv-lane-status[data-status="ready"]{background:rgba(37,99,235,.12);color:#2563eb;}
.cdv-lane-status[data-status="parked"]{background:rgba(217,119,6,.15);color:#b45309;}
.cdv-lane-status[data-status="done"]{background:rgba(22,163,74,.13);color:#15803d;}
.cdv-lane-status[data-status="failed"]{background:rgba(220,38,38,.12);color:#dc2626;}
.cdv-lane-text{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;word-break:break-word;}
.cdv-live{display:flex;flex-wrap:wrap;align-items:center;gap:5px 7px;padding:7px 9px;border-radius:8px;background:rgba(77,107,254,.075);border:1px solid rgba(77,107,254,.18);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-live-dot{width:7px;height:7px;flex:none;border-radius:50%;background:#4d6bfe;box-shadow:0 0 0 3px rgba(77,107,254,.13);}
.cdv-live b{font-weight:650;color:#3554d1;}
.cdv-live-tool{font-size:11.5px;padding:1px 6px;border-radius:5px;background:rgba(77,107,254,.11);color:#3554d1;}
.cdv-live-elapsed{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a94a3);font-variant-numeric:tabular-nums;}
.cdv-live-usage{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a94a3);font-variant-numeric:tabular-nums;white-space:nowrap;}
.cdv-live-text{flex-basis:100%;white-space:pre-wrap;overflow-wrap:anywhere;max-height:5em;overflow:auto;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-lane-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a94a3);}
.cdv-reuse-history{margin-top:7px;padding:7px 9px;border-radius:8px;border:1px dashed rgba(96,165,250,.38);background:rgba(59,130,246,.055);font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#57606a);}
.cdv-reuse-history summary{cursor:pointer;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-reuse-round{display:flex;flex-direction:column;gap:2px;margin-top:6px;padding-top:6px;border-top:1px solid rgba(96,165,250,.18);word-break:break-word;}
.cdv-page[data-compact="true"] .cdv-reuse-history{display:none;}
.cdv-lane-output{font-size:12.5px;line-height:1.68;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;max-height:260px;overflow-y:auto;padding:9px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07));color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-lane-updates{display:flex;flex-direction:column;gap:5px;padding-top:7px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.22));}
.cdv-lane-update{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);word-break:break-word;}
.cdv-lane-update-mark{flex-shrink:0;font-size:11px;color:#0d9488;line-height:1.7;}
.cdv-lane-note{font-size:12px;line-height:1.55;color:var(--dsw-alias-state-warn-primary,#b45309);}
.cdv-queue-guide{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#7b8492);border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.035));}
.cdv-queue-guide b{font-weight:600;color:var(--dsw-alias-label-secondary,#5b6472);margin-right:6px;}
.cdv-queue-guide summary{cursor:pointer;font-weight:600;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-queue-guide[open] summary{margin-bottom:4px;}
.cdv-queue-reason{display:flex;flex-direction:column;gap:2px;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);padding:6px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.055));word-break:break-word;}
.cdv-queue-reason b{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-checkpoint{display:flex;flex-direction:column;gap:3px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5b6472);padding:7px 9px;border-left:2px solid var(--dsw-alias-brand-primary,#4d6bfe);border-radius:0 8px 8px 0;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.055));white-space:pre-wrap;overflow-wrap:anywhere;}
.cdv-checkpoint b{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);}
.cdv-lane[data-next="true"]{box-shadow:inset 3px 0 0 rgba(37,99,235,.12);}
.cdv-lane-actions{display:flex;align-items:center;gap:2px;flex-wrap:wrap;margin-top:1px;}
.cdv-lane-actions .cdv-actionbtn{min-height:32px;padding:5px 9px;}
.cdv-utterances{display:flex;flex-direction:column;gap:7px;}
.cdv-utterance{padding:9px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:transparent;}
.cdv-utterance-top{display:flex;align-items:center;gap:6px;margin-bottom:3px;}
.cdv-utterance-text{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-primary,#1f2328);white-space:pre-wrap;word-break:break-word;}
.cdv-utterance-dispatch{margin:4px 0 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-utterance-dispatch li{word-break:break-word;}
/* ── Semantic colour system: crimson = settled / confirmed; blue = coordination; purple = design; amber = waiting; green = completed; slate = paused/cancelled. ── */
.cdv-page,.cdv-settings{--cdv-certain:#e5484d;--cdv-certain-soft:rgba(229,72,77,.12);--cdv-blue:#3b82f6;--cdv-violet:#8b5cf6;--cdv-amber:#f59e0b;--cdv-green:#22c55e;--cdv-slate:#94a3b8;}
.cdv-page{background-image:radial-gradient(120% 55% at 100% 0,rgba(59,130,246,.08),transparent 55%),radial-gradient(85% 45% at 0 0,rgba(229,72,77,.07),transparent 65%);}
.cdv-head{background:linear-gradient(110deg,rgba(229,72,77,.15),rgba(139,92,246,.10) 38%,rgba(59,130,246,.12));border-bottom:1px solid rgba(139,92,246,.32);}
.cdv-logo{background:linear-gradient(140deg,#be123c 0%,#e5484d 44%,#4f46e5 100%);box-shadow:0 4px 12px rgba(229,72,77,.30);color:#fff;}
.cdv-title{background:linear-gradient(90deg,#f87171,#c4b5fd 48%,#60a5fa);-webkit-background-clip:text;background-clip:text;color:transparent;}
.cdv-tab[data-testid="tab-flow"][data-active="true"]{color:#60a5fa;}.cdv-tab[data-testid="tab-flow"][data-active="true"]::after{background:#3b82f6;}
.cdv-tab[data-testid="tab-design"][data-active="true"]{color:#a78bfa;}.cdv-tab[data-testid="tab-design"][data-active="true"]::after{background:#8b5cf6;}
.cdv-tab[data-testid="tab-brief"][data-active="true"]{color:#f87171;}.cdv-tab[data-testid="tab-brief"][data-active="true"]::after{background:#e5484d;}
.cdv-tab[data-testid="tab-inbox"][data-active="true"]{color:#fbbf24;}.cdv-tab[data-testid="tab-inbox"][data-active="true"]::after{background:#f59e0b;}
.cdv-tab-more{align-self:center;min-height:28px;margin:0 0 5px 2px;padding:4px 11px;border:1px solid rgba(96,165,250,.55);border-radius:999px;background:rgba(59,130,246,.12);color:var(--dsw-alias-brand-primary,#2563eb);font-weight:650;letter-spacing:.01em;transition:background .15s,color .15s,border-color .15s,box-shadow .15s;}
.cdv-tab-more:hover{border-color:#93c5fd;background:rgba(59,130,246,.24);color:var(--dsw-alias-label-primary,#1e3a8a);}
.cdv-tab-more[aria-expanded="true"]{border-color:#60a5fa;background:linear-gradient(135deg,#2563eb,#4f46e5);color:#fff;box-shadow:0 2px 8px rgba(37,99,235,.24);}
.cdv-tab-more[aria-expanded="true"]:hover{border-color:#bfdbfe;background:linear-gradient(135deg,#1d4ed8,#4338ca);color:#fff;}
.cdv-tab-more:focus-visible{outline-color:#60a5fa;outline-offset:2px;}
.cdv-entry-btn{border-color:rgba(96,165,250,.45);background:linear-gradient(110deg,rgba(229,72,77,.13),rgba(59,130,246,.13));color:var(--dsw-alias-label-primary,#1f2328);box-shadow:inset 0 0 0 1px rgba(255,255,255,.03);}
.cdv-entry-btn:hover{border-color:#60a5fa;background:linear-gradient(110deg,rgba(229,72,77,.22),rgba(59,130,246,.22));}
.cdv-entry-btn[data-open="true"]{border-color:#a78bfa;color:#a78bfa;box-shadow:0 0 0 2px rgba(139,92,246,.18);}
.cdv-badge{background:linear-gradient(135deg,#f59e0b,#ef4444);box-shadow:0 0 0 2px rgba(245,158,11,.18);}
.cdv-goal{border:1px solid rgba(229,72,77,.34);border-left:4px solid var(--cdv-certain);background:linear-gradient(100deg,rgba(229,72,77,.11),rgba(229,72,77,.025));}
.cdv-goal .cdv-id{color:#f87171;background:rgba(229,72,77,.14);}
.cdv-group[data-kind]{border-left:4px solid var(--kind-color,#94a3b8);background:linear-gradient(100deg,var(--kind-bg,rgba(148,163,184,.06)),transparent 72%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-group[data-kind] .cdv-group-title{color:var(--kind-color,#94a3b8);}
.cdv-group[data-kind="decision"]{--kind-color:#f87171;--kind-bg:rgba(229,72,77,.11);border-color:rgba(229,72,77,.34);border-left-color:var(--kind-color);}
.cdv-group[data-kind="constraint"]{--kind-color:#a78bfa;--kind-bg:rgba(139,92,246,.10);}
.cdv-group[data-kind="contract"]{--kind-color:#2dd4bf;--kind-bg:rgba(20,184,166,.09);}
.cdv-group[data-kind="artifact"]{--kind-color:#fbbf24;--kind-bg:rgba(245,158,11,.09);}
.cdv-group[data-kind="note"]{--kind-color:#94a3b8;--kind-bg:rgba(148,163,184,.08);}
.cdv-entry[data-kind="decision"] .cdv-id{color:#fecaca;background:rgba(220,38,38,.30);}
.cdv-entry[data-kind="constraint"] .cdv-id{color:#ddd6fe;background:rgba(124,58,237,.24);}
.cdv-entry[data-kind="contract"] .cdv-id{color:#99f6e4;background:rgba(13,148,136,.24);}
.cdv-entry[data-kind="artifact"] .cdv-id{color:#fde68a;background:rgba(217,119,6,.24);}
.cdv-chip{letter-spacing:.01em;}
.cdv-chip-human{color:#fca5a5;background:rgba(229,72,77,.16);box-shadow:inset 0 0 0 1px rgba(229,72,77,.32);}
.cdv-chip-auto{color:#fcd34d;background:rgba(245,158,11,.16);box-shadow:inset 0 0 0 1px rgba(245,158,11,.32);}
.cdv-chip-certain{color:#fecaca;background:rgba(220,38,38,.26);box-shadow:inset 0 0 0 1px rgba(248,113,113,.46);}
.cdv-chip-brand{color:#93c5fd;background:rgba(59,130,246,.16);}
.cdv-chip-low{color:#86efac;background:rgba(34,197,94,.13);}
.cdv-chip-medium{color:#fcd34d;background:rgba(245,158,11,.15);}
.cdv-chip-high{color:#fca5a5;background:rgba(220,38,38,.18);}
.cdv-chip-neutral{color:#cbd5e1;background:rgba(100,116,139,.18);}
.cdv-btn-primary{background:linear-gradient(135deg,#2563eb,#4f46e5);color:#fff;box-shadow:0 2px 8px rgba(37,99,235,.22);}
.cdv-btn-soft{background:rgba(59,130,246,.10);color:#93c5fd;border-color:rgba(59,130,246,.25);}
.cdv-btn-danger-soft{color:#fee2e2;background:linear-gradient(135deg,#b91c1c,#dc2626);box-shadow:0 2px 8px rgba(220,38,38,.20);}
.cdv-linkbtn[data-danger="true"],.cdv-actionbtn[data-danger="true"]{color:#f87171;}
.cdv-actionbtn[data-testid^="confirm-veto-"]{color:#fff;background:#b91c1c;}
.cdv-actionbtn[data-testid^="pause-"]{color:#fbbf24;background:rgba(245,158,11,.12);}
.cdv-actionbtn[data-testid^="resume-"]{color:#5eead4;background:rgba(13,148,136,.16);}
.cdv-policy{border-left:4px solid #3b82f6;background:linear-gradient(100deg,rgba(59,130,246,.09),rgba(59,130,246,.02));}
.cdv-policy[data-mode="auto"]{border-color:rgba(16,185,129,.35);border-left-color:#10b981;background:linear-gradient(100deg,rgba(16,185,129,.13),rgba(16,185,129,.025));}
.cdv-policy[data-mode="ask"] .cdv-policy-dot{background:#60a5fa;box-shadow:0 0 0 3px rgba(59,130,246,.20);}
.cdv-policy[data-mode="auto"] .cdv-policy-title{color:#6ee7b7;}
.cdv-policy-confirm{border-color:rgba(139,92,246,.48);background:linear-gradient(120deg,rgba(139,92,246,.14),rgba(229,72,77,.08));}
.cdv-policy-confirm-title{color:#c4b5fd;font-weight:700;}
.cdv-compose{border-left:4px solid #3b82f6;background:linear-gradient(180deg,rgba(59,130,246,.055),rgba(59,130,246,.015));}
.cdv-compose textarea{border-color:rgba(96,165,250,.40);}
.cdv-compose textarea:focus{border-color:#60a5fa;box-shadow:0 0 0 3px rgba(59,130,246,.22);}
.cdv-lane[data-status="ready"]{border-left-color:#3b82f6;background:linear-gradient(100deg,rgba(59,130,246,.075),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-status="running"]{border-left-color:#14b8a6;background:linear-gradient(100deg,rgba(20,184,166,.09),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-status="parked"]{border-left-color:#f59e0b;background:linear-gradient(100deg,rgba(245,158,11,.10),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-status="done"]{border-left-color:#22c55e;background:linear-gradient(100deg,rgba(34,197,94,.075),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-status="failed"]{border-left-color:#ef4444;background:linear-gradient(100deg,rgba(239,68,68,.10),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-status="cancelled"]{border-left-color:#94a3b8;background:linear-gradient(100deg,rgba(148,163,184,.09),transparent 58%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-lane[data-verified="true"]{border-color:rgba(229,72,77,.48);border-left:4px solid #e5484d;box-shadow:0 0 0 1px rgba(229,72,77,.12),0 6px 18px rgba(229,72,77,.08);}
.cdv-lane-status[data-status="running"]{color:#5eead4;background:rgba(20,184,166,.18);}
.cdv-lane-status[data-status="ready"]{color:#93c5fd;background:rgba(59,130,246,.17);}
.cdv-lane-status[data-status="parked"]{color:#fcd34d;background:rgba(245,158,11,.18);}
.cdv-lane-status[data-status="done"]{color:#86efac;background:rgba(34,197,94,.16);}
.cdv-lane-status[data-status="failed"]{color:#fca5a5;background:rgba(239,68,68,.18);}
.cdv-lane-status[data-status="cancelled"]{color:#cbd5e1;background:rgba(148,163,184,.18);}
.cdv-queue-guide{border-color:rgba(245,158,11,.32);background:rgba(245,158,11,.055);}
.cdv-queue-reason{background:rgba(59,130,246,.07);border-left:2px solid rgba(96,165,250,.42);}
.cdv-checkpoint{border-left-color:#8b5cf6;background:rgba(139,92,246,.075);}
.cdv-verification{border:1px solid rgba(229,72,77,.36);border-left:4px solid #e5484d;background:linear-gradient(100deg,rgba(229,72,77,.11),rgba(229,72,77,.025));}
.cdv-verification b{color:#fca5a5;}
.cdv-acceptance{display:flex;flex-direction:column;gap:7px;padding:9px 10px;border:1px solid rgba(96,165,250,.32);border-left:3px solid #60a5fa;border-radius:9px;background:rgba(59,130,246,.06);}
.cdv-acceptance-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;line-height:1.5;}
.cdv-acceptance-head b{font-weight:650;color:#93c5fd;}
.cdv-acceptance-count{color:#cbd5e1;font-size:11.5px;overflow-wrap:anywhere;}
.cdv-acceptance-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;}
.cdv-acceptance-item{display:flex;flex-direction:column;gap:4px;padding:8px 9px;border:1px solid rgba(148,163,184,.22);border-radius:7px;background:rgba(15,23,42,.20);}
.cdv-acceptance-item[data-status="accepted"]{border-color:rgba(34,197,94,.34);}
.cdv-acceptance-item[data-status="rejected"]{border-color:rgba(248,113,113,.45);}
.cdv-acceptance-item[data-status="stale"]{border-color:rgba(245,158,11,.48);}
.cdv-acceptance-top{display:flex;align-items:center;flex-wrap:wrap;gap:5px 7px;line-height:1.4;}
.cdv-acceptance-state{font-size:11.5px;font-weight:700;white-space:nowrap;color:#cbd5e1;}
.cdv-acceptance-item[data-status="accepted"] .cdv-acceptance-state{color:#86efac;}
.cdv-acceptance-item[data-status="rejected"] .cdv-acceptance-state{color:#fca5a5;}
.cdv-acceptance-item[data-status="stale"] .cdv-acceptance-state{color:#fcd34d;}
.cdv-acceptance-id{font:600 11.5px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;padding:1px 5px;border-radius:4px;color:#bfdbfe;background:rgba(59,130,246,.15);overflow-wrap:anywhere;}
.cdv-acceptance-req{font-size:11.5px;color:#94a3b8;overflow-wrap:anywhere;}
.cdv-acceptance-criterion{font-size:12.5px;line-height:1.6;color:#e2e8f0;white-space:pre-wrap;overflow-wrap:anywhere;}
.cdv-acceptance-evidence{display:flex;align-items:flex-start;gap:5px;font-size:12px;line-height:1.6;color:#bfdbfe;}
.cdv-acceptance-evidence-label{flex:0 0 auto;font-weight:650;color:#93c5fd;}
.cdv-acceptance-item[data-status="stale"] .cdv-acceptance-evidence-label{color:#fcd34d;}
.cdv-acceptance-evidence-text{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;}
.cdv-acceptance-meta{font-size:11px;line-height:1.55;color:#94a3b8;overflow-wrap:anywhere;}
.cdv-acceptance-note{font-size:11.5px;line-height:1.55;color:#cbd5e1;white-space:pre-wrap;overflow-wrap:anywhere;}
.cdv-acceptance-invalid{font-size:11.5px;line-height:1.6;padding:5px 7px;border-radius:5px;color:#fde68a;background:rgba(245,158,11,.12);overflow-wrap:anywhere;}
.cdv-acceptance-pending{font-size:11.5px;line-height:1.55;color:#94a3b8;}
.cdv-verification[data-status="stale"]{border-color:rgba(245,158,11,.42);border-left-color:#f59e0b;background:linear-gradient(100deg,rgba(245,158,11,.11),rgba(245,158,11,.025));}
.cdv-verification[data-status="stale"] b{color:#fcd34d;}
.cdv-lane-update-mark{color:#5eead4;}
.cdv-reco{border-color:rgba(139,92,246,.30);background:rgba(139,92,246,.08);}
.cdv-reco b{color:#c4b5fd;}
.cdv-opt[data-selected="true"]{border-color:#60a5fa;background:rgba(59,130,246,.11);box-shadow:inset 3px 0 0 #3b82f6;}
.cdv-opt input[type="radio"]{accent-color:#3b82f6;}
.cdv-qcard{border-left:4px solid #f59e0b;background:linear-gradient(100deg,rgba(245,158,11,.065),transparent 62%),var(--dsw-alias-bg-base,#fafafa);}
.cdv-confirm{border-color:rgba(245,158,11,.48);background:rgba(245,158,11,.11);}
.cdv-input:focus,.cdv-textarea:focus{border-color:#60a5fa;box-shadow:0 0 0 3px rgba(59,130,246,.20);}
.cdv-toast[data-tone="ok"]{color:#86efac;background:rgba(34,197,94,.12);}
.cdv-toast[data-tone="info"]{color:#93c5fd;background:rgba(59,130,246,.12);}
.cdv-toast[data-tone="warn"]{color:#fcd34d;background:rgba(245,158,11,.13);}
.cdv-toast[data-tone="bad"]{color:#fca5a5;background:rgba(220,38,38,.15);}
.cdv-banner-ok{color:#86efac;background:rgba(34,197,94,.11);}
.cdv-banner-warn{color:#fcd34d;background:rgba(245,158,11,.12);}
.cdv-banner-bad{color:#fca5a5;background:rgba(220,38,38,.14);}
.cdv-foot{color:#94a3b8;background:linear-gradient(90deg,rgba(229,72,77,.07),rgba(59,130,246,.07));}
.cdv-disabled{display:flex;flex-direction:column;align-items:center;gap:10px;padding:54px 22px;text-align:center;color:var(--dsw-alias-label-secondary,#cbd5e1);}
.cdv-disabled-icon{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;background:rgba(148,163,184,.14);color:#94a3b8;}
.cdv-disabled-title{font-size:15px;font-weight:700;color:var(--dsw-alias-label-primary,#e5e7eb);}
.cdv-disabled-desc{max-width:320px;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-tertiary,#94a3b8);}
.cdv-legend{display:flex;flex-wrap:wrap;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#5b6472);}
.cdv-legend span{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;border:1px solid currentColor;}
.cdv-legend .is-certain{color:#f87171;}.cdv-legend .is-doing{color:#60a5fa;}.cdv-legend .is-wait{color:#fbbf24;}.cdv-legend .is-done{color:#86efac;}.cdv-legend .is-design{color:#a78bfa;}
.cdv-settings{display:flex;flex-direction:column;gap:14px;padding:4px 2px 22px;color:inherit;font:13.5px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:720px;}
.cdv-settings *{box-sizing:border-box;}
.cdv-settings-card{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));border-left:4px solid var(--cdv-blue);border-radius:12px;padding:14px 15px;background:var(--dsw-alias-bg-layer-1,#ffffff);display:flex;flex-direction:column;gap:9px;}
.cdv-settings-card[data-tone="red"]{border-left-color:var(--cdv-certain);background:linear-gradient(110deg,rgba(229,72,77,.07),transparent 70%);}
.cdv-settings-card[data-tone="amber"]{border-left-color:var(--cdv-amber);}
.cdv-settings-card[data-tone="violet"]{border-left-color:var(--cdv-violet);}
.cdv-settings-title{font-size:14px;font-weight:700;display:flex;align-items:center;gap:7px;}
.cdv-settings-desc{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#64748b);}
.cdv-settings-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.cdv-switch{position:relative;width:44px;height:24px;border-radius:999px;border:none;padding:0;background:#64748b;cursor:pointer;transition:background .18s;flex-shrink:0;}
.cdv-switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .18s;box-shadow:0 1px 3px rgba(0,0,0,.3);}
.cdv-switch[aria-checked="true"]{background:linear-gradient(135deg,#10b981,#0d9488);}
.cdv-switch[aria-checked="true"]::after{transform:translateX(20px);}
.cdv-settings code,.cdv-workspace-path{font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;padding:2px 6px;border-radius:5px;background:rgba(139,92,246,.10);color:#a78bfa;word-break:break-all;}
.cdv-settings-warning{font-size:12px;line-height:1.65;color:#fbbf24;background:rgba(245,158,11,.09);border:1px solid rgba(245,158,11,.26);border-radius:8px;padding:8px 10px;}
.cdv-settings-ok{font-size:12.5px;color:#86efac;}
.cdv-settings-err{font-size:12.5px;color:#fca5a5;}
.cdv-settings-input{width:100%;min-height:36px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.32));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;padding:8px 10px;font:12.5px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;outline:none;}
.cdv-settings-input:focus{border-color:var(--cdv-violet);box-shadow:0 0 0 2px rgba(139,92,246,.2);}
.cdv-settings-btn{height:32px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.32));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;padding:0 12px;font:600 12.5px/1 inherit;cursor:pointer;}
.cdv-settings a.cdv-settings-btn{display:inline-flex;align-items:center;text-decoration:none;box-sizing:border-box;}
.cdv-settings-btn:hover{border-color:var(--cdv-blue);}
.cdv-settings-btn[disabled]{opacity:.5;cursor:default;}
.cdv-settings-btn[data-tone="red"]{color:#fff;background:var(--cdv-certain);border-color:transparent;}
.cdv-settings-btn[data-tone="violet"]{color:#fff;background:var(--cdv-violet);border-color:transparent;}
.cdv-settings-btn[data-tone="amber"]{color:#3b2500;background:var(--cdv-amber);border-color:transparent;}
.cdv-settings-btn[aria-pressed="true"]{outline:2px solid var(--cdv-blue);outline-offset:1px;}
.cdv-settings-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;}
.cdv-settings-badge[data-tone="red"]{color:#b91c1c;background:rgba(229,72,77,.14);}
.cdv-settings-badge[data-tone="green"]{color:#15803d;background:rgba(34,197,94,.16);}
.cdv-settings-badge[data-tone="gray"]{color:#64748b;background:rgba(148,163,184,.18);}
.cdv-settings-muted{font-size:12px;color:var(--dsw-alias-label-tertiary,#7b8794);}
.cdv-entry-group{display:inline-flex;align-items:center;gap:4px;vertical-align:middle;}

.cdv-entry-preparing{display:inline-flex;align-items:center;height:24px;padding:0 7px;border-radius:999px;background:rgba(59,130,246,.12);color:var(--dsw-alias-label-secondary,#93c5fd);font:500 11px/1 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;}
.cdv-entry-conflict{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 9px;border-radius:999px;border:1px solid rgba(248,113,113,.75);background:rgba(220,38,38,.18);color:var(--dsw-alias-label-primary,#fecaca);font:650 11px/1 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;cursor:pointer;}
.cdv-entry-conflict:hover{background:rgba(220,38,38,.28);}
.cdv-entry-conflict:focus-visible{outline:2px solid #f87171;outline-offset:2px;}
.cdv-quick-btn{padding:0 9px;min-width:0;}
.cdv-quick-btn[data-state="on"]{color:#fca5a5;border-color:rgba(248,113,113,.38);background:rgba(248,113,113,.08);}
.cdv-quick-btn[data-state="on"]:hover{color:#fff;background:rgba(220,38,38,.34);border-color:rgba(248,113,113,.65);}
.cdv-quick-btn[data-state="paused"]{color:#fde68a;border-color:rgba(245,158,11,.5);background:rgba(245,158,11,.16);font-weight:650;}
.cdv-quick-btn[data-state="off"]{color:#93c5fd;border-color:rgba(96,165,250,.5);background:rgba(59,130,246,.16);font-weight:650;}
.cdv-quick-btn:focus-visible,.cdv-head-toggle:focus-visible,.cdv-resume-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#60a5fa);outline-offset:2px;}
.cdv-head-toggle{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto;height:28px;padding:0 10px;border-radius:999px;border:1px solid rgba(148,163,184,.42);background:rgba(15,23,42,.32);color:var(--dsw-alias-label-primary,#e5e7eb);font:600 12px/1 inherit;cursor:pointer;white-space:nowrap;}
.cdv-head-toggle:hover{border-color:#fbbf24;background:rgba(245,158,11,.16);}
.cdv-head-toggle[data-state="paused"],.cdv-head-toggle[data-state="off"]{color:#93c5fd;border-color:rgba(96,165,250,.52);background:rgba(59,130,246,.15);}
.cdv-head-toggle[disabled],.cdv-resume-btn[disabled],.cdv-quick-btn[disabled]{opacity:.6;cursor:default;}
.cdv-resume-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 18px;border-radius:10px;border:1px solid rgba(96,165,250,.55);background:linear-gradient(135deg,#2563eb,#0d9488);color:#fff;font:650 13px/1 inherit;cursor:pointer;box-shadow:0 5px 18px rgba(37,99,235,.2);}
.cdv-resume-btn:hover{filter:brightness(1.08);}
.cdv-disabled-note{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#94a3b8);}
.cdv-page[data-paused="true"] .cdv-disabled-icon{background:rgba(245,158,11,.15);color:#fbbf24;}
.cdv-page[data-enabled="false"] .cdv-disabled-icon{background:rgba(148,163,184,.14);color:#94a3b8;}
.cdv-settings-advice{display:flex;align-items:flex-start;gap:9px;padding:11px 13px;border-radius:11px;color:var(--dsw-alias-label-primary,#1f2328);background:linear-gradient(100deg,rgba(59,130,246,.14),rgba(139,92,246,.09));border:1px solid rgba(96,165,250,.36);font-size:12.5px;line-height:1.75;}
.cdv-settings-advice>div{display:flex;flex-direction:column;gap:2px;}
.cdv-settings-advice b{font-weight:700;}
.cdv-settings-advice span{color:var(--dsw-alias-label-secondary,#64748b);}
.cdv-settings-card[data-tone="blue"]{border-left-color:#3b82f6;background:linear-gradient(110deg,rgba(59,130,246,.08),transparent 70%);}
.cdv-settings-card[data-tone="green"]{border-left-color:#10b981;background:linear-gradient(110deg,rgba(16,185,129,.08),transparent 70%);}
.cdv-settings-btn[data-tone="green"]{color:#fff;background:linear-gradient(135deg,#0d9488,#059669);border-color:transparent;}
.cdv-settings-badge[data-tone="blue"]{color:#93c5fd;background:rgba(59,130,246,.18);}
.cdv-settings-badge[data-tone="green"]{color:#6ee7b7;background:rgba(16,185,129,.18);}
.cdv-settings-badge[data-tone="amber"]{color:#fde68a;background:rgba(245,158,11,.18);}
.cdv-policy-choice{min-width:170px;justify-content:center;font-weight:650;}
.cdv-policy-choice[aria-pressed="false"]{opacity:1;color:var(--dsw-alias-label-primary,#cbd5e1);background:rgba(148,163,184,.12);border-color:rgba(148,163,184,.48);box-shadow:none;outline:none;}
.cdv-policy-choice[data-choice="ask"][aria-pressed="true"]{color:#fff;background:linear-gradient(135deg,#2563eb,#1d4ed8);border-color:transparent;box-shadow:0 0 0 2px rgba(96,165,250,.30);outline:none;}
.cdv-policy-choice[data-choice="auto"][aria-pressed="true"]{color:#fff;background:linear-gradient(135deg,#0d9488,#059669);border-color:transparent;box-shadow:0 0 0 2px rgba(45,212,191,.30);outline:none;}
.cdv-settings-ok[data-tone="green"]{color:#6ee7b7;}
.cdv-settings-ok[data-tone="gray"]{color:#cbd5e1;}
.cdv-banner-info{color:#93c5fd;background:rgba(59,130,246,.11);border-color:rgba(96,165,250,.30);}
@media (min-width:720px){.cdv-head{padding:16px 20px 14px;}.cdv-tabs{padding:8px 20px 0;}.cdv-body{padding:18px 20px 24px;}.cdv-foot{padding:9px 20px;}.cdv-alerts{padding:10px 20px 0;}}
@media (max-width:520px){.cdv-head{padding:12px 12px 10px;}.cdv-tabs{padding:6px 10px 0;}.cdv-body{padding:12px 12px 16px;gap:12px;}.cdv-alerts{padding:8px 12px 0;}}
.cdv-translate-btn{align-self:flex-start;margin-top:2px;color:#93c5fd;background:rgba(59,130,246,.12);border-color:rgba(96,165,250,.34);}
.cdv-translation{margin-top:5px;padding:10px 11px;border-radius:9px;border:1px solid rgba(96,165,250,.32);border-left:3px solid #60a5fa;background:rgba(59,130,246,.085);display:flex;flex-direction:column;gap:5px;}
.cdv-translation-note{font-size:11.5px;line-height:1.55;color:#93c5fd;font-weight:600;}
.cdv-translation-text{font-size:13px;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,#e5edf8);}
.cdv-postreview-notice{display:flex;flex-direction:column;gap:3px;padding:8px 10px;border:1px solid rgba(148,163,184,.28);border-left:3px solid #94a3b8;border-radius:8px;background:rgba(148,163,184,.075);}
.cdv-postreview-notice-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#cbd5e1);}
.cdv-postreview-notice-text{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#94a3b8);}
.cdv-postreview-notice-reason{font-size:11.5px;line-height:1.55;overflow-wrap:anywhere;opacity:.82;color:var(--dsw-alias-label-secondary,#94a3b8);}
.cdv-settings-select{width:auto;min-width:118px;padding-right:30px;cursor:pointer;}
.cdv-page[data-compact="true"] .cdv-lane>.cdv-lane-text,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-hint,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-queue-reason,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-acceptance,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-checkpoint,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-lane-note,
.cdv-page[data-compact="true"] .cdv-lane>.cdv-lane-updates{display:none;}
.cdv-page[data-compact="true"] .cdv-lane{padding:9px 11px;gap:5px;}
.cdv-page[data-compact="true"] .cdv-lane-output{max-height:114px;}
.cdv-page[data-compact="true"] .cdv-group .cdv-entry-actions,.cdv-page[data-compact="true"] .cdv-group .cdv-revisions,.cdv-page[data-compact="true"] .cdv-group .cdv-entry-rationale,.cdv-page[data-compact="true"] .cdv-card>.cdv-hint,.cdv-page[data-compact="true"] .cdv-utterances{display:none;}
.cdv-page[data-compact="true"] .cdv-lane>.cdv-lane-meta{display:none;}
.cdv-page[data-compact="true"] .cdv-lane:not([data-status="done"])>.cdv-lane-result{display:none;}
.cdv-page[data-compact="true"] .cdv-lane-head>.cdv-chip-neutral{display:none;}
.cdv-flow-intro{margin:0;padding:9px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.055));color:var(--dsw-alias-label-secondary,#5b6472);font-size:12px;line-height:1.65;}
.cdv-flow-intro b{color:var(--dsw-alias-label-primary,#1f2328);font-weight:650;}
.cdv-flow-questions{display:flex;flex-direction:column;gap:8px;}
.cdv-intake textarea{display:block;width:100%;box-sizing:border-box;margin:5px 0 9px;font:inherit;color:var(--dsw-alias-label-primary,#cbd5e1);background:rgba(148,163,184,.10);border:1px solid rgba(148,163,184,.38);border-radius:8px;padding:8px;resize:vertical;}
.cdv-intake-quotes{margin:8px 0 10px;padding:8px 10px;border:1px dashed rgba(139,92,246,.45);border-radius:8px;background:rgba(139,92,246,.08);}
.cdv-intake-quotes-title{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#a5b4fc);margin-bottom:4px;}
.cdv-intake-quote{margin:5px 0 0;padding:5px 8px;border-left:2px solid rgba(139,92,246,.6);white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#cbd5e1);max-height:160px;overflow:auto;}
.cdv-intake .cdv-compose-actions{justify-content:flex-end;margin-top:4px;}
.cdv-input-review{margin:0;border:1px solid rgba(96,165,250,.42);border-left:4px solid #60a5fa;border-radius:12px;padding:11px 12px;background:rgba(59,130,246,.075);display:flex;flex-direction:column;gap:7px;}
.cdv-review-jump{display:flex;align-items:center;gap:7px;width:calc(100% - 32px);margin:10px 16px 0;padding:8px 10px;border:1px solid rgba(248,113,113,.72);border-radius:10px;background:rgba(239,68,68,.15);color:inherit;font:inherit;font-size:12px;font-weight:600;line-height:1.5;cursor:pointer;text-align:left;}
.cdv-review-jump:hover{background:rgba(239,68,68,.24);}
.cdv-review-jump:focus-visible{outline:2px solid #f87171;outline-offset:2px;}
.cdv-input-review[data-status="needs_choice"]{border:2px solid rgba(248,113,113,.78);border-left:6px solid #ef4444;background:rgba(239,68,68,.10);box-shadow:0 0 0 3px rgba(239,68,68,.13);}
.cdv-conflict-alert{display:flex;flex-direction:column;gap:3px;padding:9px 11px;border-radius:8px;background:rgba(220,38,38,.16);border:1px solid rgba(248,113,113,.45);color:var(--dsw-alias-label-primary,#fee2e2);}
.cdv-conflict-alert-title{font-size:13.5px;font-weight:750;line-height:1.55;color:#fca5a5;}
.cdv-conflict-alert-hint{font-size:11.5px;line-height:1.6;opacity:.9;}
.cdv-conflict-question{font-size:13px;font-weight:650;line-height:1.65;padding:2px 0;}
.cdv-plan-difference{margin-top:4px;padding:6px 8px;border-left:3px solid #f87171;border-radius:4px;background:rgba(239,68,68,.08);font-size:12px;line-height:1.65;}
.cdv-input-review[data-status="unavailable"]{border-color:rgba(248,113,113,.45);border-left-color:#f87171;background:rgba(239,68,68,.07);}
.cdv-input-review-title{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12.5px;font-weight:650;}
.cdv-review-tag{display:inline-block;border-radius:999px;padding:1px 7px;font-size:11px;background:rgba(96,165,250,.18);color:#93c5fd;}
.cdv-review-tag[data-tone="warn"]{background:rgba(251,191,36,.18);color:#fcd34d;}
.cdv-review-tag[data-tone="bad"]{background:rgba(248,113,113,.18);color:#fca5a5;}
.cdv-review-line{font-size:12px;line-height:1.65;white-space:pre-wrap;word-break:break-word;}
.cdv-review-diff{font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#9fb0c7);}
.cdv-review-diff del{color:#fca5a5;text-decoration:line-through;}.cdv-review-diff ins{color:#86efac;text-decoration:none;}
.cdv-review-options{display:flex;flex-direction:column;gap:5px;}
.cdv-review-option{text-align:left;border:1px solid rgba(148,163,184,.34);background:rgba(148,163,184,.08);color:inherit;border-radius:8px;padding:6px 9px;cursor:pointer;font:inherit;font-size:12px;line-height:1.55;}
.cdv-review-option:hover:not(:disabled){border-color:#60a5fa;background:rgba(96,165,250,.12);}
.cdv-review-option[data-recommended="true"]{border-color:rgba(96,165,250,.65);}
.cdv-review-option[data-selected="true"]{border-color:#60a5fa;background:rgba(96,165,250,.2);box-shadow:inset 3px 0 0 #60a5fa;}
.cdv-review-option:disabled{opacity:.55;cursor:default;}
.cdv-review-option-desc{display:block;font-size:11px;opacity:.78;margin-top:2px;}
.cdv-review-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
.cdv-review-small{font-size:11px;padding:4px 9px;}
.cdv-fold-bar{display:flex;flex-wrap:wrap;gap:5px;padding:2px 0 3px;}
.cdv-fold-chip{font-size:11px;padding:3px 8px;border-radius:999px;border:1px solid rgba(148,163,184,.35);}
.cdv-evidence,.cdv-decision-record{margin-top:6px;padding:7px 9px;border-radius:8px;border:1px solid rgba(148,163,184,.25);background:rgba(148,163,184,.06);font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#9fb0c7);white-space:pre-wrap;overflow-wrap:anywhere;}
.cdv-decision-record{border-left:3px solid rgba(139,92,246,.6);}
.cdv-provenance-quote{margin-top:3px;padding-left:7px;border-left:2px solid rgba(139,92,246,.55);}
.cdv-provenance-quote b,.cdv-decision-record b{color:var(--dsw-alias-label-primary,#cbd5e1);font-weight:600;}
.cdv-evidence details{margin-top:3px;}
.cdv-evidence summary{cursor:pointer;color:#93c5fd;}
.cdv-evidence-history{margin-top:4px;padding-top:4px;border-top:1px dashed rgba(148,163,184,.28);}
.cdv-correction-item{padding:6px 8px;border-radius:8px;border:1px solid rgba(148,163,184,.24);background:rgba(148,163,184,.05);display:flex;flex-direction:column;gap:4px;}
.cdv-correction-item+.cdv-correction-item{margin-top:5px;}
.cdv-correction-item[data-decision="ignored"]{opacity:.78;background:rgba(248,113,113,.05);}
.cdv-correction-item[data-decision="pending"]{border-color:rgba(251,191,36,.45);background:rgba(251,191,36,.06);}
.cdv-correction-actions{display:flex;flex-wrap:wrap;gap:5px;align-items:center;}
.cdv-correction-actions .cdv-review-small[data-active="true"]{border-color:#60a5fa;background:rgba(96,165,250,.2);color:#bfdbfe;opacity:1;}
.cdv-correction-reason{display:block;margin-top:2px;opacity:.82;}
.cdv-signoff{padding-top:6px;border-top:1px dashed rgba(148,163,184,.28);}
.cdv-signoff[data-status="signed"]{color:#86efac;}
.cdv-signoff[data-status="auto"]{color:#93c5fd;}
.cdv-input-review-auto-log{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px dashed rgba(96,165,250,.32);border-radius:10px;background:rgba(59,130,246,.05);}
.cdv-input-review-auto-log>summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#93c5fd);line-height:1.5;}
.cdv-input-review-auto-log[open]>summary{margin-bottom:6px;}
.cdv-input-review-auto-log .cdv-input-review{padding:9px 10px;}
.cdv-signoff-text{margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,#cbd5e1);}
.cdv-signoff-history{margin-top:3px;color:var(--dsw-alias-label-secondary,#9fb0c7);}
.cdv-signoff-history summary{cursor:pointer;color:#93c5fd;}
.cdv-dictionary-card{display:flex;flex-direction:column;gap:7px;padding:10px 12px;border-style:dashed;}
.cdv-dictionary-title{font-size:12.5px;font-weight:650;}
.cdv-dictionary-chips{display:flex;flex-wrap:wrap;gap:5px;}
.cdv-dictionary-chip{display:inline-flex;align-items:center;gap:3px;padding:2px 5px 2px 8px;border-radius:999px;border:1px solid rgba(139,92,246,.45);background:rgba(139,92,246,.12);font-size:11.5px;line-height:1.6;}
.cdv-dictionary-remove{border:0;background:transparent;color:inherit;cursor:pointer;padding:0 3px;font-size:14px;line-height:1;opacity:.75;}
.cdv-dictionary-remove:hover:not(:disabled){opacity:1;color:#fca5a5;}
.cdv-dictionary-remove:disabled{opacity:.4;cursor:default;}
.cdv-dictionary-form{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
.cdv-dictionary-form .cdv-input{flex:1;min-width:150px;min-height:30px;box-sizing:border-box;border:1px solid rgba(148,163,184,.36);border-radius:8px;padding:5px 8px;background:rgba(148,163,184,.08);color:var(--dsw-alias-label-primary,#e5edf8);font:inherit;font-size:12px;}
.cdv-dictionary-form .cdv-input:focus{outline:1px solid #60a5fa;border-color:#60a5fa;}
.cdv-settings-row .cdv-dictionary-chips{margin:2px 0;}
.cdv-progress-card{display:flex;flex-direction:column;gap:8px;}
.cdv-progress-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:13px;font-weight:650;}
.cdv-progress-meta{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#9fb0c7);}
.cdv-progress-counts{display:flex;flex-wrap:wrap;gap:5px;}
.cdv-progress-count{font-size:11px;line-height:1.6;padding:1px 7px;border-radius:999px;border:1px solid rgba(148,163,184,.28);}
.cdv-progress-step{padding:9px 10px;border-radius:10px;border:1px solid rgba(148,163,184,.25);border-left-width:3px;background:rgba(148,163,184,.05);display:flex;flex-direction:column;gap:4px;}
.cdv-progress-step[data-status="verified"]{border-left-color:#22c55e;}
.cdv-progress-step[data-status="needs_review"]{border-left-color:#fbbf24;background:rgba(245,158,11,.07);}
.cdv-progress-step[data-status="blocked"]{border-left-color:#f87171;}
.cdv-progress-step[data-status="in_progress"]{border-left-color:#60a5fa;}
.cdv-progress-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-weight:600;font-size:12.5px;line-height:1.55;}
.cdv-progress-status{font-size:11px;line-height:1.6;border-radius:999px;padding:1px 7px;background:rgba(148,163,184,.15);}
.cdv-progress-status[data-status="verified"]{color:#86efac;background:rgba(34,197,94,.16);}
.cdv-progress-status[data-status="needs_review"]{color:#fcd34d;background:rgba(245,158,11,.18);}
.cdv-progress-status[data-status="blocked"]{color:#fca5a5;background:rgba(239,68,68,.16);}
.cdv-progress-status[data-status="in_progress"]{color:#93c5fd;background:rgba(59,130,246,.16);}
.cdv-progress-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:3px;}
.cdv-progress-note{font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#9fb0c7);white-space:pre-wrap;overflow-wrap:anywhere;}

`;

    // ───────────────────────────── Shared UI ─────────────────────────────
    function Flash({ flash, onDismiss }) {
      if (!flash) return null;
      const icon = flash.tone === 'ok' ? 'check' : flash.tone === 'warn' || flash.tone === 'bad' ? 'alert' : 'info';
      const runAction = () => {
        const action = flash.onAction;
        onDismiss();
        if (typeof action === 'function') action();
      };
      return h(
        'div',
        { className: 'cdv-toast', 'data-tone': flash.tone || 'info', role: flash.tone === 'bad' || flash.tone === 'warn' ? 'alert' : 'status', 'aria-live': flash.tone === 'ok' ? 'polite' : 'assertive' },
        h(Icon, { name: icon, size: 14 }),
        h('span', { className: 'cdv-toast-text' }, flash.text),
        flash.actionLabel && h('button', { type: 'button', className: 'cdv-toast-action', onClick: runAction }, flash.actionLabel),
        h('button', { type: 'button', className: 'cdv-toast-close', 'aria-label': '关闭提示', title: '关闭提示', onClick: onDismiss }, h(Icon, { name: 'close', size: 12 })),
      );
    }

    // ───────────────────────────── Brief tab ─────────────────────────────
    function BriefTab({ view, sessionId, busy, mutate, setFlash }) {
      const initial = getDraft(sessionId);
      const [editingGoal, setEditingGoal] = useState(initial.editingGoal);
      const [goalDraft, setGoalDraft] = useState(initial.goalText);
      const [adding, setAdding] = useState(initial.adding);
      const [kind, setKind] = useState(initial.kind || 'constraint');
      const [text, setText] = useState(initial.text);
      const [rationale, setRationale] = useState(initial.rationale);
      const [scope, setScope] = useState(initial.scope || 'shared');
      const [addDecision, setAddDecision] = useState(initial.addDecision || {});
      const [editingId, setEditingId] = useState(initial.editingId);
      const [editText, setEditText] = useState(initial.editText);
      const [editRationale, setEditRationale] = useState(initial.editRationale);
      const [editScope, setEditScope] = useState(initial.editScope || 'shared');
      const [editDecision, setEditDecision] = useState(initial.editDecision || {});
      const [replacing, setReplacing] = useState(null);
      const [replacementId, setReplacementId] = useState('');
      const [replacementReason, setReplacementReason] = useState('');
      const [confirmClearGoal, setConfirmClearGoal] = useState(false);
      // Historical trails are reference material, not the default view.
      const [folds, toggleFold] = useSectionFolds('brief', sessionId, ['superseded', 'activity']);
      const limits = view.limits || {};
      // One authority for every label, explanation and placeholder: the server's
      // KINDS metadata (publicState.kinds). Nothing here keeps a second copy.
      const kindMeta = (k) => view.kinds?.[k] || { label: k, hint: '', definition: '', useFor: '', notFor: '', placeholder: '' };
      const active = view.entries.filter((e) => e.status === 'active');
      const effective = active.filter((e) => !isBriefDraft(e));
      const drafts = active.filter(isBriefDraft);
      const retired = view.entries.filter((e) => e.status === 'retired');
      const supersededEntries = view.entries.filter((e) => e.status === 'superseded');
      const scopes = view.scopes || {};
      const confirmations = view.confirmationStates || {};
      const origins = view.provenanceOrigins || {};
      const foldItems = [['goal', '目标']];
      KIND_ORDER.forEach((k) => { if (effective.some((e) => e.kind === k)) foldItems.push([`kind-${k}`, kindMeta(k).label]); });
      if (supersededEntries.length) foldItems.push(['superseded', '已失效决策']);
      foldItems.push(['add', '添加共识']);
      if (view.events.length > 0) foldItems.push(['activity', '最近动态']);
      const isEmpty = !view.goal && active.length === 0;
      const draft = getDraft(sessionId);
      const addHasDraft = hasAddDraft(draft);
      const decisionBlank = (d) => !['background', 'cost', 'boundary'].some((k) => String(d?.[k] || '').trim()) && !(Array.isArray(d?.alternatives) ? d.alternatives : String(d?.alternatives || '').split('\n')).some((v) => String(v || '').trim());
      const decisionOf = (d) => {
        const value = { background: String(d?.background || '').trim(), cost: String(d?.cost || '').trim(), boundary: String(d?.boundary || '').trim(), alternatives: (Array.isArray(d?.alternatives) ? d.alternatives : String(d?.alternatives || '').split('\n')).map((v) => String(v || '').trim()).filter(Boolean) };
        return Object.fromEntries(Object.entries(value).filter(([, v]) => (Array.isArray(v) ? v.length : v)));
      };
      const decisionEqual = (a, b) => JSON.stringify(decisionOf(a)) === JSON.stringify(decisionOf(b));
      const changeDecision = (which, field, value) => {
        const next = { ...((which === 'add' ? addDecision : editDecision) || {}), [field]: value };
        if (which === 'add') {
          setAddDecision(next);
          saveDraft(sessionId, { adding: true, addDecision: next });
        } else {
          setEditDecision(next);
          saveDraft(sessionId, { editingId, editDecision: next });
        }
      };
      const goalDirty = goalDraft.trim() !== (view.goal ? view.goal.text : '');

      const startGoal = () => {
        const initialText = view.goal ? view.goal.text : '';
        setGoalDraft(initialText);
        setEditingGoal(true);
        setConfirmClearGoal(false);
        saveDraft(sessionId, { editingGoal: true, goalText: initialText });
        setFlash(null);
      };
      const changeGoal = (value) => {
        setGoalDraft(value);
        setConfirmClearGoal(false);
        saveDraft(sessionId, { editingGoal: true, goalText: value });
      };
      const discardGoal = () => {
        setEditingGoal(false);
        setGoalDraft('');
        setConfirmClearGoal(false);
        saveDraft(sessionId, { editingGoal: false, goalText: '' });
      };
      const saveGoal = async () => {
        if (!goalDraft.trim() || busy || !goalDirty) return;
        const done = await mutate('set_goal', { text: goalDraft }, 'set_goal');
        if (done) {
          setEditingGoal(false);
          setGoalDraft('');
          saveDraft(sessionId, { editingGoal: false, goalText: '' });
          setFlash({ tone: 'ok', text: '目标已保存，同工作区的成员会立即看到。' });
        }
      };
      const clearGoal = async () => {
        if (busy) return;
        if (!confirmClearGoal) {
          setConfirmClearGoal(true);
          return;
        }
        const done = await mutate('clear_goal', {}, 'clear_goal');
        if (done) {
          setEditingGoal(false);
          setGoalDraft('');
          setConfirmClearGoal(false);
          saveDraft(sessionId, { editingGoal: false, goalText: '' });
          setFlash({ tone: 'ok', text: '目标已清除，可以随时写下新的目标。' });
        }
      };

      const startAdding = () => {
        setAdding(true);
        saveDraft(sessionId, { adding: true });
        setFlash(null);
      };
      const stashAdd = () => {
        setAdding(false);
        saveDraft(sessionId, { adding: false });
      };
      const discardAdd = () => {
        setAdding(false);
        setKind('constraint');
        setText('');
        setRationale('');
        saveDraft(sessionId, { adding: false, kind: 'constraint', text: '', rationale: '' });
        setFlash({ tone: 'info', text: '未提交的草稿已丢弃。' });
      };
      const chooseKind = (next) => {
        setKind(next);
        saveDraft(sessionId, { kind: next });
      };
      const changeAddText = (value) => {
        setText(value);
        saveDraft(sessionId, { adding: true, text: value });
      };
      const changeAddRationale = (value) => {
        setRationale(value);
        saveDraft(sessionId, { adding: true, rationale: value });
      };
      const changeScope = (which, value) => {
        if (which === 'add') {
          setScope(value);
          saveDraft(sessionId, { adding: true, scope: value });
        } else {
          setEditScope(value);
          saveDraft(sessionId, { editingId, editScope: value });
        }
      };
      const scopeSelect = (which, value) => h('label', { className: 'cdv-field' },
        h('span', { className: 'cdv-field-label' }, '作用域'),
        h('select', { className: 'cdv-input', value: value || 'shared', 'aria-label': '作用域', onChange: (ev) => changeScope(which, ev.target.value) },
          Object.entries(scopes).map(([key, meta]) => h('option', { key, value: key }, `${meta.label || key}${meta.hint ? ` — ${meta.hint}` : ''}`))),
      );
      const decisionFields = (which, value) => h('fieldset', { className: 'cdv-decision-fields', style: { border: '1px solid var(--dsw-alias-border-subtle,#d9dee8)', borderRadius: 10, padding: '8px', margin: '8px 0' } },
        h('legend', { className: 'cdv-field-label' }, '决策记录 · 背景、备选与代价（可选，但建议留下便于复盘）'),
        h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, '背景 / 为什么需要决定'),
          h('textarea', { className: 'cdv-textarea', value: value?.background || '', maxLength: limits.decisionBackground || 1200, 'aria-label': '决策背景', onChange: (ev) => changeDecision(which, 'background', ev.target.value) })),
        h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, '备选方案（每行一个）'),
          h('textarea', { className: 'cdv-textarea', value: Array.isArray(value?.alternatives) ? value.alternatives.join('\n') : (value?.alternatives || ''), 'aria-label': '备选方案', placeholder: '每行一个，最多 8 项', onChange: (ev) => changeDecision(which, 'alternatives', ev.target.value) })),
        h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, '代价 / 后果'),
          h('textarea', { className: 'cdv-textarea', value: value?.cost || '', maxLength: limits.decisionCost || 1000, 'aria-label': '决策代价或后果', onChange: (ev) => changeDecision(which, 'cost', ev.target.value) })),
        h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, '适用边界（何时需要重新考虑）'),
          h('textarea', { className: 'cdv-textarea', value: value?.boundary || '', maxLength: limits.decisionBoundary || 800, 'aria-label': '决策适用边界', onChange: (ev) => changeDecision(which, 'boundary', ev.target.value) })),
      );
      const submitEntry = async () => {
        if (!text.trim() || busy) return;
        const done = await mutate('add_entry', { kind, text, rationale: rationale.trim() || undefined, scope, ...(kind === 'decision' ? { decision: decisionOf(addDecision) } : {}) }, 'add_entry');
        if (done) {
          setText('');
          setRationale('');
          setScope('shared');
          setAddDecision({});
          setAdding(false);
          saveDraft(sessionId, { adding: false, text: '', rationale: '', kind, scope: 'shared', addDecision: {} });
          setFlash({ tone: 'ok', text: `已记下这条${kindMeta(kind).label}，同工作区的成员已可见。` });
        }
      };

      const startEdit = (e) => {
        setEditingId(e.id);
        setEditText(e.text);
        setEditRationale(e.rationale || '');
        setEditScope(e.scope || 'shared');
        setEditDecision(e.decision || {});
        saveDraft(sessionId, { editingId: e.id, editText: e.text, editRationale: e.rationale || '', editScope: e.scope || 'shared', editDecision: e.decision || {} });
        setFlash(null);
      };
      const changeEditText = (value) => {
        setEditText(value);
        saveDraft(sessionId, { editingId, editText: value });
      };
      const changeEditRationale = (value) => {
        setEditRationale(value);
        saveDraft(sessionId, { editingId, editRationale: value });
      };
      const cancelEdit = () => {
        setEditingId(null);
        setEditText('');
        setEditRationale('');
        setEditScope('shared');
        setEditDecision({});
        saveDraft(sessionId, { editingId: null, editText: '', editRationale: '', editScope: 'shared', editDecision: {} });
      };
      const submitEdit = async (id) => {
        if (!editText.trim() || busy) return;
        const original = view.entries.find((it) => it.id === id);
        const done = await mutate('update_entry', { id, text: editText, rationale: editRationale.trim(), scope: editScope, ...(original?.kind === 'decision' ? { decision: decisionOf(editDecision) } : {}) }, `edit:${id}`);
        if (done) {
          setEditingId(null);
          setEditText('');
          setEditRationale('');
          setEditScope('shared');
          setEditDecision({});
          saveDraft(sessionId, { editingId: null, editText: '', editRationale: '', editScope: 'shared', editDecision: {} });
          setFlash({ tone: 'ok', text: `已修订 ${id} 并记录修订前后内容。` });
        }
      };

      const restoreEntry = async (id) => {
        const done = await mutate('restore_entry', { id }, `restore:${id}`);
        if (done) setFlash({ tone: 'ok', text: `已恢复 ${id}，它重新进入共享简报。` });
      };
      const retireEntry = async (id) => {
        const done = await mutate('retire_entry', { id }, `retire:${id}`);
        if (done) {
          setFlash({ tone: 'ok', text: `已移除 ${id}，它不再进入简报。`, actionLabel: '撤销', onAction: () => restoreEntry(id) });
        }
      };
      const confirmEntry = async (id) => {
        const done = await mutate('confirm_entry', { id }, `confirm:${id}`);
        if (done) setFlash({ tone: 'ok', text: `已确认 ${id}：文字保留自动提取来源，同时标记为你确认过的受保护内容。` });
      };
      const supersedeDecision = async (id) => {
        if (!replacementId || busy) return;
        const done = await mutate('supersede_decision', { id, replacementId, reason: replacementReason.trim() || undefined }, `supersede:${id}`);
        if (done) {
          setReplacing(null); setReplacementId(''); setReplacementReason('');
          setFlash({ tone: 'ok', text: `${id} 已标记为被 ${replacementId} 取代；历史保留在已失效决策中。` });
        }
      };
      const eventLimit = [10, 20, 30, 50].includes(Number(view.eventLimit)) ? Number(view.eventLimit) : 10;
      const events = view.events.slice(-eventLimit).reverse();

      const goalView = h(
        'div',
        { className: 'cdv-card cdv-goal' },
        h(
          'div',
          { className: 'cdv-eyebrow' },
          h('span', { 'data-testid': 'goal-title' }, view.goal?.scope === 'turn' ? '本次目标' : view.goal?.scope === 'session' ? '本会话目标' : '工作区长期目标'),
          view.goal && !editingGoal && h('button', { type: 'button', className: 'cdv-linkbtn', onClick: startGoal }, h(Icon, { name: 'edit', size: 12 }), '编辑'),
        ),
        h('div', { className: 'cdv-goal-help', 'data-testid': 'goal-help' }, view.goal?.scope === 'turn' || view.goal?.scope === 'session'
          ? '只适用于本次/本会话；它不是工作区长期方向。查看本轮步骤请看「任务进度」。'
          : '同工作区跨会话共享的长期方向，不随每条消息更新。本轮任务和步骤请看「任务进度」。'),
        editingGoal
          ? h(
              'div',
              { className: 'cdv-form' },
              h('textarea', {
                className: 'cdv-textarea',
                value: goalDraft,
                autoFocus: true,
                maxLength: limits.goal || 600,
                placeholder: '大家要长期一起完成什么？一句话写清。',
                'aria-label': '工作区目标',
                onChange: (e) => changeGoal(e.target.value),
                onKeyDown: (e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    saveGoal();
                  }
                },
              }),
              h(
                'div',
                { className: 'cdv-row' },
                h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy || !goalDraft.trim() || !goalDirty, onClick: saveGoal }, busy === 'set_goal' ? '保存中…' : '保存工作区目标'),
                h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: !!busy, onClick: discardGoal }, '放弃修改'),
                view.goal &&
                  h(
                    'button',
                    { type: 'button', className: `cdv-btn ${confirmClearGoal ? 'cdv-btn-danger-soft' : 'cdv-linkbtn'}`, style: { marginLeft: 'auto' }, disabled: !!busy, onClick: clearGoal, title: '清除后共享目标为空' },
                    busy === 'clear_goal' ? '清除中…' : confirmClearGoal ? '再点一次确认清除' : '清除工作区目标',
                  ),
              ),
              h('div', { className: 'cdv-hint cdv-draft-note' }, h(Icon, { name: 'check', size: 11 }), '草稿会自动保留，关闭面板不会丢失。'),
            )
          : view.goal
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'cdv-goal-text' }, view.goal.text),
                h(
                  'div',
                  { className: 'cdv-meta' },
                  isHumanOwned(view.goal) && h('span', { className: 'cdv-chip cdv-chip-human', title: '用户手写或确认的目标受保护，Agent 不能直接覆盖' }, '你手写 · 受保护'),
                  view.goal.autoParsed && !isHumanOwned(view.goal) && h('span', { className: 'cdv-chip cdv-chip-auto', title: '由本地请求解析器自动提取，尚未经用户确认；可以直接修订，或在下方草案处确认后归你保护。' }, '自动提取 · 未确认'),
                  h('span', { title: fullTime(view.goal.at) }, `${whoLabel(view.goal.by)} · ${fmtTime(view.goal.at)} 更新`),
                ),
                evidenceView({ ...view.goal, id: 'goal' }),
                view.goal.confirmation?.status !== 'confirmed' && h('div', { className: 'cdv-row', style: { marginTop: 6 } },
                  h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary cdv-review-small', disabled: !!busy, 'data-testid': 'goal-confirm', onClick: async () => {
                    const done = await mutate('confirm_goal', {}, 'confirm_goal');
                    if (done) setFlash({ tone: 'ok', text: '已确认目标；自动提取来源保留，目标转为受保护的用户确认内容。' });
                  } }, busy === 'confirm_goal' ? '确认中…' : '确认这个目标'),
                ),
              )
            : h(
                React.Fragment,
                null,
                h('div', { className: 'cdv-goal-empty' }, '尚未设定工作区长期目标。它应是同工作区跨会话共享的长期方向，不是当前这一问；本轮任务见「任务进度」。'),
                h('div', { className: 'cdv-row', style: { marginTop: 8 } }, h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', onClick: startGoal }, '设定工作区目标')),
              ),
      );

      function evidenceView(e) {
        const p = e.provenance || {};
        const c = e.confirmation || { status: 'unconfirmed' };
        const trace = Array.isArray(e.confirmationTrace) ? e.confirmationTrace : [];
        const actions = { migrated: '旧数据补全', confirmed: '确认', edited: '改写', ignored: '忽略', retired: '移除', restored: '恢复', superseded: '失效', reopened: '撤回忽略' };
        return h('div', { className: 'cdv-evidence', 'data-testid': `evidence-${e.id || 'goal'}` },
          h('div', { className: 'cdv-meta' },
            h('span', { className: 'cdv-chip cdv-chip-neutral' }, `${origins[p.origin] || p.origin || '来源未知'} · 来源`),
            h('span', { className: 'cdv-chip cdv-chip-neutral' }, `${confirmations[c.status] || c.status || '未确认草稿'} · 确认态`),
            h('span', null, `作用域：${scopes[e.scope || 'shared']?.label || e.scope || '共享库'}`),
            h('span', null, e.editState === 'edited' || e.editedAt || e.edits > 0 ? '已被用户改写' : '未改写'),
          ),
          p.quote && h('div', { className: 'cdv-provenance-quote' }, h('b', null, '来源引文：'), `“${p.quote}”`),
          p.parser && h('div', { className: 'cdv-hint' }, `解析器：${p.parser}${p.utteranceId ? ` · 来源 ${p.utteranceId}` : ''}${p.reviewId ? ` · 审阅 ${p.reviewId}` : ''}`),
          e.provenanceNote && h('div', { className: 'cdv-hint' }, e.provenanceNote),
          trace.length > 0 && h('details', { className: 'cdv-revisions' },
            h('summary', null, `确认与操作留痕（${trace.length}）`),
            trace.map((t, i) => h('div', { className: 'cdv-revision', key: `${t.at || 'migrated'}-${i}` },
              h('div', { className: 'cdv-meta', style: { marginLeft: 0 } }, h('b', null, actions[t.action] || t.action || '记录'), ` · ${t.at ? fullTime(t.at) : '时间未知'}`),
              h('div', { className: 'cdv-hint' }, `${whoLabel(t.by)}${t.note ? ` · ${t.note}` : ''}${Array.isArray(t.changed) && t.changed.length ? ` · 改动字段：${t.changed.join('、')}` : ''}${t.previous ? ` · 此前：${t.previous}` : ''}${t.byEntry ? ` · 被 ${t.byEntry} 取代` : ''}${t.reason ? ` · ${t.reason}` : ''}`),
            )),
          ),
        );
      }
      const decisionRecordView = (e) => {
        if (e.kind !== 'decision') return null;
        const d = e.decision || {};
        const has = d.background || d.cost || d.boundary || (Array.isArray(d.alternatives) && d.alternatives.length) || (Array.isArray(d.supersedes) && d.supersedes.length);
        if (!has) return null;
        return h('div', { className: 'cdv-decision-record', 'data-testid': `decision-record-${e.id}` },
          d.background && h('div', null, h('b', null, '背景：'), d.background),
          d.cost && h('div', null, h('b', null, '代价 / 后果：'), d.cost),
          d.boundary && h('div', null, h('b', null, '适用边界：'), d.boundary),
          Array.isArray(d.alternatives) && d.alternatives.length > 0 && h('div', null, h('b', null, '当时的备选方案：'), h('ul', null, d.alternatives.map((a, i) => h('li', { key: i }, a)))),
          Array.isArray(d.supersedes) && d.supersedes.length > 0 && h('div', null, h('b', null, '取代了：'), d.supersedes.join('、')),
        );
      };

      const entryView = (e) => {
        const editing = editingId === e.id;
        if (editing) {
          return h(
            'div',
            { className: 'cdv-card cdv-form', key: e.id },
            h('div', { className: 'cdv-eyebrow', style: { marginBottom: 0 } }, h('span', null, `修订 ${e.id} · ${kindMeta(e.kind).label}`)),
            h('textarea', {
              className: 'cdv-textarea',
              value: editText,
              autoFocus: true,
              maxLength: limits.entryText || 2000,
              'aria-label': `修订 ${e.id} 的内容`,
              onChange: (ev) => changeEditText(ev.target.value),
              onKeyDown: (ev) => {
                if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
                  ev.preventDefault();
                  submitEdit(e.id);
                }
              },
            }),
            e.kind === 'decision' && decisionFields('edit', editDecision),
            scopeSelect('edit', editScope),
            h(
              'label',
              { className: 'cdv-field' },
              h('span', { className: 'cdv-field-label' }, '理由 / 补充说明（可选）'),
              h('input', {
                className: 'cdv-input',
                value: editRationale,
                maxLength: limits.rationale || 1000,
                placeholder: '留空可清除原有理由',
                'aria-label': '修订后的理由或补充说明',
                onChange: (ev) => changeEditRationale(ev.target.value),
              }),
            ),
            h(
              'div',
              { className: 'cdv-row' },
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy || !editText.trim() || (editText === e.text && editRationale.trim() === (e.rationale || '') && (editScope || 'shared') === (e.scope || 'shared') && (e.kind !== 'decision' || decisionEqual(editDecision, e.decision))), onClick: () => submitEdit(e.id) }, busy === `edit:${e.id}` ? '保存中…' : '保存修订'),
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: !!busy, onClick: cancelEdit }, '取消'),
              h('span', { className: 'cdv-hint', style: { marginLeft: 'auto' } }, `${editText.length}/${limits.entryText || 2000}`),
            ),
            h('div', { className: 'cdv-hint cdv-draft-note' }, h(Icon, { name: 'check', size: 11 }), '旧版本会写入修订记录；草稿关闭面板也不会丢失。'),
          );
        }
        const revisions = Array.isArray(e.revisions) ? e.revisions : [];
        return h(
          'div',
          { className: 'cdv-entry', key: e.id, 'data-kind': e.kind },
          h('div', { className: 'cdv-entry-top' }, h('span', { className: 'cdv-id', title: `条目 ${e.id}` }, e.id), h('div', { className: 'cdv-text' }, e.text)),
          e.rationale && h('div', { className: 'cdv-rationale' }, e.rationale),
          decisionRecordView(e),
          evidenceView({ ...e, id: e.id }),
          e.status === 'superseded' && h('div', { className: 'cdv-decision-record', style: { borderLeft: '3px solid #d97706', paddingLeft: 8 } },
            h('b', null, `已失效：被 ${e.supersededBy || '另一条决策'} 取代`),
            e.supersededReason && h('div', null, `原因：${e.supersededReason}`),
            h('div', { className: 'cdv-hint' }, `${whoLabel(e.supersededByActor)} · ${e.supersededAt ? fullTime(e.supersededAt) : '时间未知'}`),
          ),
          h(
            'div',
            { className: 'cdv-meta' },
                isHumanOwned(e) && h('span', { className: 'cdv-chip cdv-chip-human', title: '用户手写或确认过的内容受保护，Agent 不能直接改写或移除' }, e.by?.role === 'human' ? '用户写的 · 受保护' : '用户确认的 · 受保护'),
            e.autoParsed && !isHumanOwned(e) && h('span', { className: 'cdv-chip cdv-chip-auto', title: '由本地请求解析器自动提取，尚未经用户确认；可以直接修订、移除，或在原话处确认。' }, '自动提取 · 未确认'),
            h('span', { className: 'who', title: whoLabel(e.by) }, whoLabel(e.by)),
            h('span', { className: 'cdv-dot-sep' }),
            h('span', { title: fullTime(e.at) }, fmtTime(e.at)),
            e.editedAt && h('span', { className: 'cdv-chip cdv-chip-neutral', title: fullTime(e.editedAt) }, `已修订 ${revisions.length || ''}`.trim()),
            h(
              'div',
              { className: 'cdv-entry-actions' },
              e.status === 'active' && e.confirmation?.status !== 'confirmed' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: !!busy, 'data-testid': `entry-confirm-${e.id}`, onClick: () => confirmEntry(e.id), title: '确认后保留自动来源记录，并转为受保护的用户确认内容' }, busy === `confirm:${e.id}` ? '确认中…' : '确认'),
              e.status === 'active' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: !!busy, onClick: () => startEdit(e), title: `修订 ${e.id}`, 'aria-label': `编辑 ${e.id}` }, h(Icon, { name: 'edit', size: 12 }), '编辑'),
              e.status === 'active' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: !!busy, 'data-danger': 'true', 'data-testid': `entry-ignore-${e.id}`, onClick: () => retireEntry(e.id), title: '移除后不再生效，可在提示条撤销', 'aria-label': `移除 ${e.id}` }, e.confirmation?.status === 'confirmed' ? '移除' : '忽略'),
            ),
          ),
          e.status === 'active' && e.kind === 'decision' && effective.filter((it) => it.kind === 'decision' && it.id !== e.id).length > 0 && h('div', { style: { marginTop: 6 } },
            replacing === e.id
              ? h('div', { className: 'cdv-form', 'data-testid': `supersede-form-${e.id}` },
                  h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, `取代它的新决策（使 ${e.id} 失效）`),
                    h('select', { className: 'cdv-input', value: replacementId, 'aria-label': '取代它的新决策', onChange: (ev) => setReplacementId(ev.target.value) },
                      h('option', { value: '' }, '选择生效中的决策…'),
                      effective.filter((it) => it.kind === 'decision' && it.id !== e.id).map((it) => h('option', { key: it.id, value: it.id }, `${it.id} · ${String(it.text).slice(0, 42)}`)))),
                  h('label', { className: 'cdv-field' }, h('span', { className: 'cdv-field-label' }, '取代原因 / 适用边界变化（可选）'),
                    h('input', { className: 'cdv-input', value: replacementReason, maxLength: limits.supersedeReason || 1000, onChange: (ev) => setReplacementReason(ev.target.value) })),
                  h('div', { className: 'cdv-row' },
                    h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy || !replacementId, 'data-testid': `supersede-submit-${e.id}`, onClick: () => supersedeDecision(e.id) }, busy === `supersede:${e.id}` ? '保存中…' : '确认失效链'),
                    h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: !!busy, onClick: () => { setReplacing(null); setReplacementId(''); setReplacementReason(''); } }, '取消')),
                )
              : h('button', { type: 'button', className: 'cdv-actionbtn', disabled: !!busy, 'data-testid': `supersede-open-${e.id}`, onClick: () => { setReplacing(e.id); setReplacementId(''); setReplacementReason(''); } }, '标记为被取代…'),
          ),
          e.editedAt && revisions.length > 0 &&
            h(
              'details',
              { className: 'cdv-revisions' },
              h('summary', null, `修订记录（${revisions.length}）· 查看此前版本`),
              [...revisions].reverse().map((r, i) =>
                h(
                  'div',
                  { className: 'cdv-revision', key: `${r.at}-${i}` },
                  h('div', { className: 'cdv-meta', style: { marginLeft: 0 } }, `${whoLabel(r.by)} 修改 · ${fmtTime(r.at)}`),
                  h('div', { className: 'cdv-revision-text' }, r.previous?.text || '（旧版本内容未记录）'),
                  r.previous?.rationale && h('div', { className: 'cdv-rationale', style: { margin: '3px 0 0 0' } }, `原理由：${r.previous.rationale}`),
                ),
              ),
            ),
          e.editedAt && revisions.length === 0 && h('div', { className: 'cdv-revisions-empty' }, '此前由旧版插件修订，未记录修改前后差异。'),
        );
      };

      const addBox = adding
        ? h(
            'div',
            { className: 'cdv-card cdv-form' },
            h('div', { className: 'cdv-eyebrow', style: { marginBottom: 0 } }, h('span', null, '添加共识'), addHasDraft && h('span', { className: 'cdv-draft-note', style: { fontWeight: 400 } }, '草稿已保留')),
            h(
              'div',
              { className: 'cdv-chips', role: 'group', 'aria-label': '条目类型' },
              KIND_ORDER.map((k) =>
                h('button', { key: k, type: 'button', className: 'cdv-chip-btn', 'data-active': kind === k ? 'true' : undefined, 'aria-pressed': kind === k, onClick: () => chooseKind(k) }, kindMeta(k).label),
              ),
            ),
            h(
              'div',
              { className: 'cdv-kind-guide', 'data-testid': 'kind-guide' },
              h('p', { className: 'cdv-kind-hint' }, kindMeta(kind).hint),
              kindMeta(kind).definition && h('p', null, h('span', { className: 'cdv-kind-label' }, '是什么'), kindMeta(kind).definition),
              kindMeta(kind).useFor && h('p', null, h('span', { className: 'cdv-kind-label' }, '适合放'), kindMeta(kind).useFor),
              kindMeta(kind).notFor && h('p', null, h('span', { className: 'cdv-kind-label' }, '不适合'), kindMeta(kind).notFor),
            ),
            h('textarea', {
              className: 'cdv-textarea',
              value: text,
              autoFocus: true,
              maxLength: limits.entryText || 2000,
              placeholder: kindMeta(kind).placeholder,
              'aria-label': '共识内容',
              onChange: (e) => changeAddText(e.target.value),
              onKeyDown: (e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  submitEntry();
                }
              },
            }),
            h(
              'label',
              { className: 'cdv-field' },
              h('span', { className: 'cdv-field-label' }, '理由 / 补充说明（可选）'),
              h('input', {
                className: 'cdv-input',
                value: rationale,
                maxLength: limits.rationale || 1000,
                placeholder: '为什么定下这条？写下来，后来的人更容易判断。',
                'aria-label': '理由或补充说明',
                onChange: (e) => changeAddRationale(e.target.value),
              }),
            ),
            kind === 'decision' && decisionFields('add', addDecision),
            scopeSelect('add', scope),
            h(
              'div',
              { className: 'cdv-row' },
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy || !text.trim(), onClick: submitEntry }, busy === 'add_entry' ? '保存中…' : '记下这条'),
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: !!busy, onClick: stashAdd }, '暂存并收起'),
              h('span', { className: 'cdv-hint', style: { marginLeft: 'auto' } }, `${text.length}/${limits.entryText || 2000}`),
            ),
            h('div', { className: 'cdv-hint cdv-draft-note' }, h(Icon, { name: 'check', size: 11 }), '草稿会自动保留，关闭面板不会丢失；⌘/Ctrl + Enter 可保存。'),
          )
        : addHasDraft
          ? h(
              'div',
              { className: 'cdv-row' },
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-soft', onClick: startAdding }, h(Icon, { name: 'edit', size: 13 }), `继续编辑草稿（${text.trim().length} 字）`),
              h('button', { type: 'button', className: 'cdv-linkbtn', onClick: discardAdd }, '丢弃草稿'),
            )
          : h('button', { type: 'button', className: 'cdv-btn cdv-btn-soft', style: { alignSelf: 'flex-start' }, onClick: startAdding }, h(Icon, { name: 'plus', size: 13 }), '添加一条共识');

      return h(
        React.Fragment,
        null,
        h(FoldControls, { namespace: 'brief', items: foldItems, folds, toggle: toggleFold }),
        h(FoldBlock, { namespace: 'brief', id: 'goal', folds }, goalView),
        isEmpty && !adding &&
          h(
            'div',
            { className: 'cdv-empty' },
            h('div', { className: 'cdv-empty-icon' }, h(Icon, { name: 'inbox', size: 20 })),
            h('div', { className: 'cdv-empty-title' }, '把共识放在明面上'),
            h('div', { className: 'cdv-empty-desc' }, '硬约束、已定决策、接口契约和产物索引都会自动同步给同工作区的 agent，也会成为它们的系统提示简报。'),
          ),
        KIND_ORDER.map((k) => {
          const list = effective.filter((e) => e.kind === k);
          if (!list.length) return null;
          return h(
            FoldBlock,
            { namespace: 'brief', id: `kind-${k}`, key: k, folds },
            h(
              'div',
              { className: 'cdv-card cdv-group', 'data-kind': k },
              h('div', { className: 'cdv-group-title' }, h('span', null, kindMeta(k).label), h('span', { className: 'cdv-eyebrow-count', style: { marginLeft: 'auto', fontWeight: 500 } }, list.length)),
              list.map(entryView),
            ),
          );
        }),
        supersededEntries.length > 0 && h(FoldBlock, { namespace: 'brief', id: 'superseded', folds },
          h('div', { className: 'cdv-card cdv-group', 'data-testid': 'superseded-list' },
            h('div', { className: 'cdv-group-title' }, h('span', null, '已失效决策'), h('span', { className: 'cdv-eyebrow-count', style: { marginLeft: 'auto', fontWeight: 500 } }, supersededEntries.length)),
            h('div', { className: 'cdv-hint', style: { marginBottom: 6 } }, '不再生效，但保留正文、来源和失效链，方便日后复盘。'),
            supersededEntries.map(entryView),
          ),
        ),
        h(FoldBlock, { namespace: 'brief', id: 'add', folds }, addBox),
        drafts.length > 0 && h(
          'details',
          { className: 'cdv-card cdv-draft-shelf', 'data-testid': 'brief-drafts' },
          h('summary', null, `历史草稿 · ${drafts.length} 条未确认 · 默认收起`),
          h('div', { className: 'cdv-hint' }, `这里收起了 ${drafts.length} 条尚未确认的自动或 Agent 条目。它们不代表你的决定，也不会占满主视图；需要时可展开确认、编辑或忽略。`),
          KIND_ORDER.map((k) => {
            const list = drafts.filter((e) => e.kind === k).slice().reverse();
            if (!list.length) return null;
            return h(
              'div',
              { className: 'cdv-draft-group', key: k, 'data-kind': k },
              h('div', { className: 'cdv-draft-kind' }, h('span', null, kindMeta(k).label), h('span', { className: 'cdv-eyebrow-count', style: { marginLeft: 'auto' } }, list.length)),
              list.map(entryView),
            );
          }),
        ),
        retired.length > 0 &&
          h(
            'details',
            { className: 'cdv-archive' },
            h('summary', null, `已移除的条目（${retired.length}）· 可恢复`),
            retired.map((e) =>
              h(
                'div',
                { className: 'cdv-archived-item', key: e.id },
                h(
                  'div',
                  { className: 'cdv-archived-text' },
                  h('span', { className: 'cdv-id', style: { marginRight: 5 } }, e.id),
                  e.text,
                ),
                evidenceView(e),
                h('button', { type: 'button', className: 'cdv-actionbtn', disabled: !!busy, onClick: () => restoreEntry(e.id) }, busy === `restore:${e.id}` ? '恢复中…' : '恢复'),
              ),
            ),
          ),
        events.length > 0 &&
          h(FoldBlock, { namespace: 'brief', id: 'activity', folds },
            h(
              'div',
              null,
              h('div', { className: 'cdv-section-title', 'data-testid': 'recent-activity-title' }, `最近动态 · 显示 ${events.length} / ${view.events.length} 条`),
              h(
                'ul',
                { className: 'cdv-activity' },
                events.map((ev, i) =>
                  h(
                    'li',
                    { key: `${ev.at}-${i}` },
                    h('span', { className: 'cdv-activity-dot' }),
                    h('span', { className: 'cdv-activity-text' }, ev.text),
                    h('time', { title: fullTime(ev.at) }, fmtTime(ev.at)),
                  ),
                ),
              ),
            ),
          ),
      );
    }

    // ───────────────────────────── Inbox tab ─────────────────────────────
    function QuestionCard({ q, view, busy, mutate, setFlash, queueMeta }) {
      const [selected, setSelected] = useState(null);
      const [comment, setComment] = useState('');
      const [confirming, setConfirming] = useState(false);
      const busyKey = `answer:${q.id}`;
      const answering = busy === busyKey;
      const risky = q.risk === 'high' || q.reversible !== true;
      const selectedOption = q.options.find((o) => o.id === selected) || null;
      const submit = async () => {
        if (!selected || busy) return;
        if (risky && !confirming) {
          setConfirming(true);
          return;
        }
        const done = await mutate('answer', { questionId: q.id, optionId: selected, comment: comment.trim() || undefined }, busyKey);
        if (done) {
          const name = whoLabel(q.by);
          setFlash(
            done.delivered
              ? { tone: 'ok', text: `已答复 ${q.id}。结论已写入共享简报，并进入 ${name} 的会话队列等待处理；入队不等于已被读取。` }
              : { tone: 'warn', text: `已答复 ${q.id}，结论已安全写入共享简报；但尚未送达 ${name} 的原会话。可在下方历史记录中重试送回。` },
          );
        }
      };
      return h(
        'div',
        { className: 'cdv-qcard' },
        h(
          'div',
          { className: 'cdv-qhead' },
          h('span', { className: 'cdv-id', style: { marginTop: 0, color: 'var(--dsw-alias-brand-primary,#2563eb)', background: 'rgba(37,99,235,.1)' } }, q.id),
          h('span', { className: `cdv-chip cdv-chip-${q.risk}` }, RISK_LABEL[q.risk] || q.risk),
          h('span', { className: 'cdv-chip cdv-chip-neutral' }, q.reversible ? '可逆' : '不可逆'),
          h('span', { className: 'cdv-meta' }, `${whoLabel(q.by)} 提出`),
        ),
        queueMeta && h('div', { className: 'cdv-queue-reason', 'data-testid': `question-why-${q.id}` }, h('b', null, `收件箱第 ${queueMeta.rank} 位`), h('span', null, queueMeta.reasons.join(' · '))),
        h('div', { className: 'cdv-qtitle' }, q.question),
        q.context && h('div', { className: 'cdv-context' }, q.context),
        q.rationale && h('div', { className: 'cdv-reco' }, h('b', null, q.recommended ? '提问者推荐' : '推荐理由'), q.rationale),
        h(
          'div',
          { className: 'cdv-options', role: 'radiogroup', 'aria-label': q.question },
          q.options.map((o) =>
            h(
              'label',
              { className: 'cdv-opt', 'data-selected': selected === o.id ? 'true' : undefined, key: o.id },
              h('input', {
                type: 'radio',
                name: `cdv-${view.workspace}-${q.id}`,
                value: o.id,
                checked: selected === o.id,
                disabled: answering || (confirming && selected === o.id),
                onChange: () => {
                  setSelected(o.id);
                  setConfirming(false);
                },
              }),
              h(
                'span',
                { className: 'cdv-opt-body' },
                h('span', { className: 'cdv-opt-label' }, h('span', { className: 'cdv-opt-id' }, o.id), h('span', null, o.label), o.id === q.recommended && h('span', { className: 'cdv-chip cdv-chip-brand' }, '推荐')),
                o.description && h('span', { className: 'cdv-opt-desc' }, o.description),
              ),
            ),
          ),
        ),
        h(
          'label',
          { className: 'cdv-field' },
          h('span', { className: 'cdv-field-label' }, '补充说明 / 附加条件（可选，会写进共享简报）'),
          h('textarea', {
            className: 'cdv-textarea',
            style: { minHeight: 52 },
            rows: 2,
            value: comment,
            disabled: answering,
            maxLength: (view.limits && view.limits.comment) || 1000,
            placeholder: '例如：可以按推荐方案做，但先别动线上数据',
            onChange: (e) => setComment(e.target.value),
          }),
        ),
        confirming &&
          selectedOption &&
          h(
            'div',
            { className: 'cdv-confirm', role: 'alert' },
            h('div', { className: 'cdv-confirm-title' }, h(Icon, { name: 'alert', size: 15 }), `请确认：${RISK_LABEL[q.risk] || q.risk} · ${q.reversible ? '可逆' : '不可逆'}`),
            h(
              'div',
              { className: 'cdv-confirm-text' },
              `你将选择「${selectedOption.label}」。提交后会立即把结论写入共享简报并生成已定决策${q.reversible ? '' : '，且这里没有撤回或改选入口'}。`,
              q.risk === 'high' ? ' 提问者把这项标记为高风险，请再读一遍选项说明。' : '',
            ),
            h(
              'div',
              { className: 'cdv-row' },
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy, onClick: submit }, answering ? '发送中…' : '确认提交答复'),
              h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: answering, onClick: () => setConfirming(false) }, '返回修改'),
            ),
          ),
        h(
          'div',
          { className: 'cdv-row cdv-spread' },
          h('span', { className: 'cdv-meta' }, `由 ${whoLabel(q.by)} 提出 · ${fmtTime(q.createdAt)}`),
          !confirming &&
            h(
              'button',
              { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: !!busy || !selected, onClick: submit },
              h(Icon, { name: 'send', size: 13 }),
              answering ? '发送中…' : risky && selected ? '提交答复（需确认）' : '发送答复',
            ),
        ),
      );
    }

    function InboxTab({ view, sessionId, busy, mutate, setFlash }) {
      const [folds, toggleFold] = useSectionFolds('inbox', sessionId, ['closed']);
      const queueById = Object.fromEntries((view.questionQueue || []).map((row) => [row.id, row]));
      const open = view.questions.filter((q) => q.status === 'open').sort((a, b) => (queueById[a.id]?.rank ?? 999) - (queueById[b.id]?.rank ?? 999));
      const closed = view.questions.filter((q) => q.status !== 'open').slice(-8).reverse();
      const foldItems = [];
      if (open.length > 0) foldItems.push(['open', `待决问题（${open.length}）`]);
      if (closed.length > 0) foldItems.push(['closed', `已结束（${closed.length}）`]);
      const queuePolicy = view.queuePolicy?.questions;
      const retry = async (q) => {
        const busyKey = `retry:${q.id}`;
        const done = await mutate('retry_delivery', { questionId: q.id }, busyKey);
        if (done) {
          setFlash(
            done.delivered
              ? done.alreadyQueued
                ? { tone: 'info', text: `${q.id} 已经在原会话队列中，无需重复发送。` }
                : { tone: 'ok', text: `已重新送回 ${q.id}，消息已进入 ${whoLabel(q.by)} 的会话队列等待处理。` }
              : { tone: 'warn', text: `仍未送达 ${q.id}：${done.deliveryError || '原会话暂不可用'}。结论仍安全保存在共享简报。` },
          );
        }
      };
      return h(
        React.Fragment,
        null,
        foldItems.length > 0 && h(FoldControls, { namespace: 'inbox', items: foldItems, folds, toggle: toggleFold }),
        open.length === 0
          ? h(
              'div',
              { className: 'cdv-empty' },
              h('div', { className: 'cdv-empty-icon' }, h(Icon, { name: 'inbox', size: 20 })),
              h('div', { className: 'cdv-empty-title' }, '没有待你拍板的问题'),
              h('div', { className: 'cdv-empty-desc' }, 'agent 拿不准、需要你定方向时，会带着选项和推荐出现在这里。你可以继续做自己的事，不必守着。'),
            )
          : h(
            FoldBlock,
            { namespace: 'inbox', id: 'open', folds },
            h(
              React.Fragment,
              null,
              queuePolicy && h('details', { className: 'cdv-queue-guide', 'data-testid': 'question-queue-policy' }, h('summary', null, `为什么这样排？${queuePolicy.title}`), h('div', null, queuePolicy.detail)),
              open.map((q) => h(QuestionCard, { key: `${q.id}-${q.createdAt}`, q, view, busy, mutate, setFlash, queueMeta: queueById[q.id] })),
            ),
          ),
        closed.length > 0 &&
          h(FoldBlock, { namespace: 'inbox', id: 'closed', folds },
            h(
              'div',
              null,
              h('div', { className: 'cdv-section-title' }, '已结束', h('span', { style: { fontWeight: 500 } }, closed.length)),
              closed.map((q) =>
                h(
                  'div',
                  { className: 'cdv-history-item', key: q.id },
                h('div', { className: 'cdv-history-q' }, h('span', { className: 'cdv-id' }, q.id), h('span', { className: 'cdv-grow' }, q.question)),
                q.status === 'answered'
                  ? h(
                      React.Fragment,
                      null,
                      h('div', { className: 'cdv-history-a' }, h('b', null, `你的选择：${q.answer.optionId}. ${q.answer.label}`), q.answer.comment ? `；${q.answer.comment}` : ''),
                      h(
                        'div',
                        { className: 'cdv-delivery-row' },
                        h(
                          'span',
                          { className: 'cdv-delivery', 'data-state': q.answer.delivered ? 'ok' : 'warn', title: fullTime(q.answer.deliveryUpdatedAt || q.answer.at) },
                          h(Icon, { name: q.answer.delivered ? 'check' : 'alert', size: 12 }),
                          q.answer.delivered ? `已入队 · 等待 ${whoLabel(q.by)} 处理（不等于已读）` : '尚未送达原会话 · 结论已保存',
                        ),
                        h('span', { className: 'cdv-meta' }, fmtTime(q.answer.at)),
                        !q.answer.delivered &&
                          h('button', { type: 'button', className: 'cdv-linkbtn', disabled: !!busy, onClick: () => retry(q) }, busy === `retry:${q.id}` ? '重试中…' : '重试送回'),
                        !q.answer.delivered && q.answer.deliveryError && h('span', { className: 'cdv-delivery-error' }, `原因：${q.answer.deliveryError}`),
                      ),
                    )
                  : h('div', { className: 'cdv-history-a', style: { color: 'var(--dsw-alias-label-tertiary,#8a94a3)' } }, '提问者已撤回这条请求'),
                ),
              ),
            ),
          ),
      );
    }

    // ───────────────────────────── Data + native right-sidebar page ─────────────────────────────
    // Each mounted surface owns a session-keyed feed. Switching sessions derives
    // an empty view immediately (never the previous workspace for one frame),
    // and successful mutations broadcast so the composer badge stays in sync.
    function useCodriveData(sessionId, intervalMs) {
      const key = sessionId || '';
      const blank = () => ({ key, view: null, error: '', flash: null, busy: '' });
      const [state, setState] = useState(blank);
      const mounted = useRef(true);
      const keyRef = useRef(key);
      keyRef.current = key;
      const refreshSeq = useRef(0);
      const inFlight = useRef(new Map());
      const patch = useCallback((forKey, next) => {
        setState((prev) => {
          if (!mounted.current || keyRef.current !== forKey) return prev;
          const base = prev.key === forKey ? prev : { key: forKey, view: null, error: '', flash: null, busy: '' };
          return typeof next === 'function' ? next(base) : { ...base, ...next };
        });
      }, []);
      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          refreshSeq.current += 1;
        };
      }, []);
      useEffect(() => {
        refreshSeq.current += 1;
        setState({ key, view: null, error: '', flash: null, busy: '' });
      }, [key]);

      const refresh = useCallback(async () => {
        if (!key) return null;
        const seq = ++refreshSeq.current;
        try {
          const data = await call(key, 'state');
          if (!mounted.current || keyRef.current !== key || seq !== refreshSeq.current) return null;
          patch(key, (prev) => {
            if (prev.view && JSON.stringify(prev.view) === JSON.stringify(data.state) && !prev.error) return prev;
            return { ...prev, view: data.state, error: '' };
          });
          return true;
        } catch (e) {
          if (!mounted.current || keyRef.current !== key || seq !== refreshSeq.current) return null;
          patch(key, { error: e.message || String(e) });
          return false;
        }
      }, [key, patch]);

      useEffect(() => {
        // Startup is a real connection attempt, even when DSH restored a
        // collapsed/inactive sidebar or the page is in a background window.
        // Keep polling while globally off or locally paused too: the quick
        // toggle must stay available and reflect settings changed elsewhere.
        // Once loaded, hidden pages use a slower heartbeat; a failure always
        // retries (600ms → 6s) and never depends on the user pressing Retry.
        if (!key) return undefined;
        let stopped = false;
        let timer = null;
        let failures = 0;
        let running = false;
        let followUp = false;
        const hiddenNow = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
        const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
        const schedule = (ms) => {
          clearTimer();
          if (!stopped) timer = setTimeout(() => { timer = null; tick(); }, ms);
        };
        const tick = async () => {
          if (stopped) return;
          if (running) { followUp = true; return; }
          running = true;
          clearTimer();
          const ok = await refresh();
          running = false;
          if (stopped) return;
          if (followUp) { followUp = false; schedule(0); return; }
          // A manual refresh superseded this read. Resume automatically with
          // a short normal check instead of leaving the feed without a timer.
          if (ok === null) { schedule(Math.max(1500, intervalMs)); return; }
          failures = ok ? 0 : failures + 1;
          if (!ok) { schedule(Math.min(6000, 600 * (2 ** Math.min(failures - 1, 4)))); return; }
          const away = typeof document !== 'undefined' && document.hasFocus && !document.hasFocus();
          // Hidden pages need no rapid polling after a successful read, but
          // they still check periodically. Visible/focused pages use the
          // normal interval; unfocused ones back off to at least 6 s.
          schedule(hiddenNow() ? Math.max(intervalMs, 15000) : (away ? Math.max(intervalMs, 6000) : Math.max(1500, intervalMs)));
        };
        const wake = () => {
          if (stopped || hiddenNow()) return;
          if (running) { followUp = true; return; }
          clearTimer();
          tick();
        };
        const onVisibility = () => { if (!hiddenNow()) wake(); };
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('focus', wake);
        window.addEventListener('online', wake);
        window.addEventListener('pageshow', wake);
        tick();
        return () => {
          stopped = true;
          clearTimer();
          document.removeEventListener('visibilitychange', onVisibility);
          window.removeEventListener('focus', wake);
          window.removeEventListener('online', wake);
          window.removeEventListener('pageshow', wake);
        };
      }, [key, intervalMs, refresh]);

      useEffect(() => {
        if (!key || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        const onSync = (event) => {
          const detail = event && event.detail;
          if (!detail || detail.sessionId !== key || !detail.state) return;
          refreshSeq.current += 1;
          // A mutation already patched this surface before broadcasting. Other
          // surfaces or a delayed poll may hold an equal snapshot: keep their
          // current view object so identical broadcasts do not redraw them.
          patch(key, (prev) => {
            const unchanged = prev.view && !prev.error
              && (prev.view === detail.state || JSON.stringify(prev.view) === JSON.stringify(detail.state));
            return unchanged ? prev : { ...prev, view: detail.state, error: '' };
          });
        };
        window.addEventListener('codrive:state', onSync);
        const onSettings = (event) => {
          const detail = event && event.detail;
          if (!detail || typeof detail.enabled !== 'boolean') return;
          patch(key, (prev) => (prev.view ? { ...prev, view: { ...prev.view, enabled: detail.enabled, ...(Number.isInteger(detail.eventLimit) ? { eventLimit: detail.eventLimit } : {}), ...(typeof detail.paused === 'boolean' ? { paused: detail.paused } : {}), ...(Array.isArray(detail.userDictionary) ? { userDictionary: detail.userDictionary.slice() } : {}) } } : prev));
        };
        window.addEventListener('codrive:settings', onSettings);
        return () => {
          window.removeEventListener('codrive:state', onSync);
          window.removeEventListener('codrive:settings', onSettings);
        };
      }, [key, patch]);

      const mutate = useCallback(
        async (method, payload, busyKey) => {
          const forKey = key;
          if (!forKey) return null;
          const lock = busyKey || method;
          // One submit per action, even if a click or keypress lands twice
          // before React paints the disabled button. The duplicate must stop
          // before its own post-await effects (for example native submit).
          if (inFlight.current.has(lock)) return undefined;
          const task = (async () => {
            patch(forKey, { busy: lock, flash: null });
            try {
              const expected = UI_VERSIONED_METHODS.has(method) && state.key === forKey && state.view && Number.isInteger(state.view.version)
                ? { expectedVersion: state.view.version } : {};
              const data = await call(forKey, method, { ...(payload || {}), ...(payload && payload.expectedVersion !== undefined ? {} : expected) });
              if (!mounted.current || keyRef.current !== forKey) return data;
              refreshSeq.current += 1;
              if (data.state) {
                patch(forKey, { view: data.state, error: '', busy: '' });
                try {
                  window.dispatchEvent(new CustomEvent('codrive:state', { detail: { sessionId: forKey, state: data.state } }));
                } catch {}
              } else {
                patch(forKey, { busy: '' });
              }
              return data;
            } catch (e) {
              if (mounted.current && keyRef.current === forKey) {
                patch(forKey, { busy: '', flash: { tone: 'bad', text: e.message || String(e) } });
                refresh();
              }
              return null;
            }
          })();
          inFlight.current.set(lock, task);
          try { return await task; } finally { if (inFlight.current.get(lock) === task) inFlight.current.delete(lock); }
        },
        [key, patch, state, refresh],
      );
      const setFlash = useCallback((flash) => patch(key, { flash }), [key, patch]);
      const live = state.key === key ? state : { key, view: null, error: '', flash: null, busy: '' };
      return { view: live.view, error: live.error, flash: live.flash, busy: live.busy, refresh, mutate, setFlash };
    }

    // ───────────────────────────── Collaboration tab ─────────────────────────────
    // The human types only their own words. The host-side router decides whether
    // an existing lane needs a steer, a veto, a priority change, or a new child
    // Agent. The UI never asks the human to pre-classify a sentence.
    const DISPATCH_LABELS = { create: '新建任务', reuse: '复用原员工', update: '补充 / 修正', veto: '叫停', priority: '调整优先级', clarify: '需要向用户确认', note: '主会话已记录' };
    const UTTERANCE_STATUS = {
      received: '已收到原文',
      routing: '正在理解并分派…',
      awaiting_main: '原文已送达主会话，等待理解与修订设计',
      delivery_failed: '原文已保存，但暂未送达主会话',
      needs_user: '主会话需要你确认一点信息',
      noted: '主会话已记录',
      routed: '已转达',
      fallback: '已按默认规则分派',
      failed: '分派失败',
    };
    function excerpt(value, max) {
      const s = String(value || '');
      return s.length > max ? `${s.slice(0, max)}…（完整内容见共享简报或原会话）` : s;
    }
    function fmtTokens(value) {
      const n = Math.max(0, Math.floor(Number(value) || 0));
      return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
    }
    function tokenUsageText(usage) {
      if (!usage || typeof usage !== 'object') return '';
      const input = Math.max(0, Math.floor(Number(usage.inputTokens) || 0));
      const output = Math.max(0, Math.floor(Number(usage.outputTokens) || 0));
      return input || output ? `Token 入 ${fmtTokens(input)} / 出 ${fmtTokens(output)}` : '';
    }
    function acceptanceInvalidReason(reason) {
      return reason === 'requirement_removed' ? '需求已撤回'
        : reason === 'criterion_changed' ? '验收口径已变化'
          : reason === 'requirement_changed' ? '需求内容已变化'
            : reason === 'item_changed' ? '任务验收口径已变化' : '验收依据已变化';
    }
    function acceptanceRows(lane) {
      const items = Array.isArray(lane?.acceptanceItems) ? lane.acceptanceItems : [];
      const checks = Array.isArray(lane?.verification?.checks) ? lane.verification.checks : [];
      const byId = new Map();
      for (const check of checks) if (check && typeof check.itemId === 'string') byId.set(check.itemId, check);
      const rows = items.map((item) => {
        const check = byId.get(item.id) || null;
        const status = !check ? 'pending' : check.invalidated ? 'stale' : check.verdict === 'accepted' ? 'accepted' : 'rejected';
        return { item, check, status };
      });
      const counts = { total: rows.length, accepted: 0, rejected: 0, stale: 0, pending: 0 };
      for (const row of rows) counts[row.status] += 1;
      const status = counts.stale ? 'stale' : counts.rejected ? 'rejected' : counts.total > 0 && counts.accepted === counts.total ? 'accepted' : 'pending';
      return { rows, counts, status };
    }
    function acceptanceStateLabel(status) {
      return status === 'accepted' ? '✓ 通过' : status === 'rejected' ? '✕ 退回' : status === 'stale' ? '⚠ 已失效 · 待复验' : '○ 待验收';
    }
    function acceptanceCountText(counts) {
      const parts = [`${counts.accepted}/${counts.total} 项通过`];
      if (counts.rejected) parts.push(`${counts.rejected} 项退回`);
      if (counts.stale) parts.push(`${counts.stale} 项失效待复验`);
      if (counts.pending) parts.push(`${counts.pending} 项待验收`);
      return parts.join(' · ');
    }
    function verificationHeadline(lane) {
      if (lane.verificationStatus === 'stale') return '主会话验收记录 · 旧证据已失效，待复验';
      if (lane.verificationStatus === 'accepted') return '主会话验收记录 · 通过';
      if (lane.verificationStatus === 'rejected') return '主会话验收记录 · 退回';
      return '主会话验收记录';
    }
    function renderAcceptance(lane) {
      const { rows, counts, status } = acceptanceRows(lane);
      if (!rows.length) return null;
      return h(
        'section',
        { className: 'cdv-acceptance', 'data-testid': `lane-acceptance-${lane.id}`, 'data-status': status, 'aria-label': `${lane.id} 逐项验收` },
        h('div', { className: 'cdv-acceptance-head' },
          h('b', null, '逐项验收'),
          h('span', { className: 'cdv-acceptance-count', 'data-testid': `lane-acceptance-count-${lane.id}` }, acceptanceCountText(counts)),
        ),
        h('ol', { className: 'cdv-acceptance-list' },
          rows.map(({ item, check, status: rowStatus }) => h(
            'li',
            { key: item.id, className: 'cdv-acceptance-item', 'data-status': rowStatus, 'data-testid': `acceptance-row-${lane.id}-${item.id}` },
            h('div', { className: 'cdv-acceptance-top' },
              h('span', { className: 'cdv-acceptance-state' }, acceptanceStateLabel(rowStatus)),
              h('code', { className: 'cdv-acceptance-id' }, item.id),
              h('span', { className: 'cdv-acceptance-req' }, item.requirementId ? `需求 ${item.requirementId}` : '任务级口径'),
            ),
            h('div', { className: 'cdv-acceptance-criterion' }, item.text),
            check && h('div', { className: 'cdv-acceptance-evidence', 'data-testid': `acceptance-evidence-${lane.id}-${item.id}` },
              h('span', { className: 'cdv-acceptance-evidence-label' }, check.invalidated ? '失效前的旧证据：' : '证据：'),
              h('span', { className: 'cdv-acceptance-evidence-text' }, check.evidence || '（未填写证据）'),
            ),
            check && h('div', {
              className: 'cdv-acceptance-meta',
              title: check.basis?.digest ? `验收依据指纹（SHA-256）：${check.basis.digest}` : undefined,
              'data-testid': `acceptance-meta-${lane.id}-${item.id}`,
            }, `对照 ${check.basis?.specVersion || '未知基线'} · ${whoLabel(check.checkedBy)} · ${fullTime(check.checkedAt)}${check.basis?.digest ? ` · 指纹 ${check.basis.digest.slice(0, 10)}` : ''}`),
            check?.note && h('div', { className: 'cdv-acceptance-note' }, `说明：${check.note}`),
            check?.invalidated && h('div', { className: 'cdv-acceptance-invalid', 'data-testid': `acceptance-invalid-${lane.id}-${item.id}` },
              `失效原因：${acceptanceInvalidReason(check.invalidated.reason)}。随 ${check.invalidated.bySpecVersion || '新版设计'} 变更后不再有效；原判定「${check.verdict === 'accepted' ? '通过' : '退回'}」只属于旧依据，需要重新验收。`,
            ),
            !check && h('div', { className: 'cdv-acceptance-pending' }, '尚未提交针对这一项的证据，不能算通过。'),
          )),
        ),
      );
    }
    // Only an executable plan-changing disagreement stops native submission.
    // Spelling, punctuation and wording preferences are adopted automatically;
    // their audit entries stay in the review tab instead of becoming chores.
    function reviewNeedsAttention(review) {
      if (!review || !review.id) return false;
      if (review.status !== 'needs_choice' || review.needsChoice !== true) return false;
      if (!(review.ambiguity && review.ambiguity.planImpact === true)) return false;
      if (review.signoff && ['signed', 'auto'].includes(review.signoff.status)) return false;
      return true;
    }
    // All side surfaces consume the host projection. This fallback is only for
    // older hosts: it mirrors lib/attention.js and never persists another list.
    function attentionOf(view, isMain) {
      if (view && view.attention && view.attention.schema === 1) return view.attention;
      const canAct = isMain !== false;
      const byKind = { questions: 0, inputReviews: 0, progressSteps: 0 };
      if (canAct && view) {
        const reviews = (Array.isArray(view.inputReviews) ? view.inputReviews : []).filter(reviewNeedsAttention);
        byKind.inputReviews = reviews.length;
        byKind.questions = Array.isArray(view.questions) ? view.questions.filter((q) => q && q.status === 'open').length : 0;
        byKind.progressSteps = view.progress?.status === 'active' && Array.isArray(view.progress.steps)
          ? view.progress.steps.filter((s) => s && s.status === 'needs_review').length : 0;
        const ids = reviews.map((r) => r.id);
        return { schema: 1, canAct, byKind, total: byKind.questions + byKind.inputReviews + byKind.progressSteps, reviewIds: ids };
      }
      return { schema: 1, canAct: false, byKind, total: 0, reviewIds: [] };
    }
    function reviewAutomaticallyApplied(review) {
      return Boolean(review && review.status === 'applied' && review.signoff?.status === 'auto'
        && typeof review.corrected === 'string' && review.corrected !== review.raw);
    }

    // Everything that outlives one conversation: cross-project navigation,
    // delivered artifacts, final integration state, and post-send plan review.
    // Renderer-side guard as well as the host projection: an old or malformed
    // directory row can never turn a path/goal into the workspace title.
    function cleanProjectName(value) {
      if (typeof value !== 'string') return '';
      const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || /^[A-Za-z]:/.test(name)) return '';
      return name.slice(0, 180);
    }
    function projectLabel(project) {
      const path = typeof project?.path === 'string' ? project.path : '';
      const explicit = cleanProjectName(project?.displayName) || cleanProjectName(project?.name) || cleanProjectName(project?.title);
      if (explicit) return explicit;
      const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter((part) => part && part !== '.' && part !== '..');
      return cleanProjectName(parts.at(-1)) || '工作区';
    }
    const PROJECT_TASK_STATUS = { ready: '待启动', running: '推进中', parked: '已挂起', done: '已完成', failed: '遇到错误', cancelled: '已否决' };
    function projectTaskLabel(lane) {
      if (lane?.status === 'done') {
        if (lane.verificationStatus === 'accepted') return '已完成 · 已验收';
        if (lane.verificationStatus === 'rejected') return '已完成 · 验收退回';
        if (lane.verificationStatus === 'stale') return '已完成 · 待复验';
        return '已完成 · 待验收';
      }
      return PROJECT_TASK_STATUS[lane?.status] || '未知状态';
    }
    function ProjectItem({ project, current, openSession, expanded, onToggle }) {
      const p = project || {};
      const key = String(p.key || '');
      const name = projectLabel(p);
      const path = typeof p.path === 'string' ? p.path : '';
      const lanes = Array.isArray(p.lanes) ? p.lanes.filter((lane) => lane && typeof lane === 'object') : [];
      const counts = p.counts || {};
      const total = Number.isFinite(Number(counts.total)) ? Number(counts.total) : lanes.length;
      const done = Number.isFinite(Number(counts.done)) ? Number(counts.done) : lanes.filter((lane) => lane.status === 'done').length;
      const running = Number.isFinite(Number(counts.running)) ? Number(counts.running) : lanes.filter((lane) => lane.status === 'running').length;
      const statusLine = `${current ? '当前项目 · ' : ''}${done}/${total} 个子任务完成 · ${running} 个运行中`;
      const body = expanded ? [
        lanes.length === 0
          ? h('div', { key: 'empty', className: 'cdv-hint', 'data-testid': `project-empty-${key}` }, '这个工作区还没有任务。')
          : lanes.map((lane) => h('div', { key: lane.id || lane.title, className: 'cdv-project-task', 'data-testid': `project-task-${key}-${lane.id || ''}`, 'data-status': lane.status || '' },
            h('span', { className: 'cdv-project-task-title' }, lane.title || lane.id || '未命名任务'),
            h('span', { className: 'cdv-project-task-status' }, projectTaskLabel(lane)),
          )),
        p.latest && h('div', { key: 'latest', className: 'cdv-hint' }, `最近动态：${p.latest}`),
        !current && p.primarySessionId && typeof openSession === 'function' && h('button', { key: 'open', type: 'button', className: 'cdv-actionbtn', style: { alignSelf: 'flex-start' }, 'data-testid': `project-open-${key}`, onClick: () => openSession(p.primarySessionId) }, '打开这个项目 →'),
      ] : null;
      return h('details', { className: 'cdv-project', 'data-testid': `project-${key}`, 'data-project-key': key, 'data-current': current ? 'true' : undefined, open: expanded },
        h('summary', { className: 'cdv-project-summary', 'data-testid': `project-summary-${key}`, onClick: (event) => { event.preventDefault(); onToggle(); } },
          h('span', { className: 'cdv-project-chevron', 'data-testid': `project-chevron-${key}`, 'aria-hidden': 'true' }),
          h('span', { className: 'cdv-project-name', 'data-testid': `project-title-${key}` }, name),
          path && h('span', { className: 'cdv-project-path', 'data-testid': `project-path-${key}`, title: path }, path),
          h('span', { className: 'cdv-project-status', 'data-testid': `project-counts-${key}` }, statusLine),
        ),
        // Only mount task titles after the human expands this workspace. This
        // also keeps other boards' private-looking task text out of a folded
        // panel's textContent (important for the workspace-isolation smoke).
        h('div', { className: 'cdv-project-body', 'data-testid': `project-body-${key}` }, body),
      );
    }
    function ContinuityPanel({ view, sessionId, mutate, setFlash, compact, openSession }) {
      const [title, setTitle] = useState('');
      const [ref, setRef] = useState('');
      const [evidence, setEvidence] = useState('');
      const [kind, setKind] = useState('file');
      const [saving, setSaving] = useState(false);
      const [acking, setAcking] = useState('');
      // The whole cross-project center starts folded on every mount. The
      // expanded workspaces live here, above the conditional center body, so
      // folding the center keeps each workspace's own fold state without
      // keeping its task rows mounted. Ordinary polling leaves both alone.
      const [projectsOpen, setProjectsOpen] = useState(false);
      const [openProjects, setOpenProjects] = useState(() => new Set());
      const [artifactsOpen, setArtifactsOpen] = useState(!compact);
      const toggleProject = (key) => setOpenProjects((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      });
      const conflicts = (Array.isArray(view.postReviews) ? view.postReviews : []).filter((r) => r && r.status === 'conflict' && !r.acknowledgedAt);
      const unfinished = (Array.isArray(view.postReviews) ? view.postReviews : []).filter((r) => r && ['unavailable', 'interrupted'].includes(r.status) && !r.acknowledgedAt);
      const artifacts = Array.isArray(view.artifacts) ? view.artifacts : [];
      const projects = Array.isArray(view.projects) ? view.projects : [];
      const gate = view.deliveryGate || {};
      const gateText = gate.status === 'verified' && !gate.integrationId
        ? '所有子任务已通过验收；按需集成模式下复用已有逐项证据，未另起集成员工。'
        : {
          needs_integration: '子任务已全部通过验收，主会话将直接做最终集成与验证（不占执行队列）。',
          integrating: '主会话正在做最终集成与端到端验证；完成前不算整项交付完成。',
          verified: '主会话已完成最终集成验证。以下为它记录的真实证据。',
          blocked: '主会话的最终验证未通过或存在阻塞，需要处理后再交付。',
        }[gate.status];
      const acknowledge = async (id, kind = 'conflict') => {
        if (acking) return;
        setAcking(id);
        try {
          await mutate('post_review_dismiss', { id }, `post-review:${id}`);
          setFlash(kind === 'unfinished'
            ? { tone: 'info', text: '已收起提示；原话已正常送达，后台复审未完成不会影响任务执行。' }
            : { tone: 'info', text: '已关闭提醒；原话与任务记录都保留。如方向不对，请追加说明或叫停任务。' });
        } finally { setAcking(''); }
      };
      const submitArtifact = async (event) => {
        event.preventDefault();
        if (saving || !title.trim() || !ref.trim()) return;
        setSaving(true);
        try {
          await mutate('artifact_add', { title: title.trim(), ref: ref.trim(), kind, evidence: evidence.trim() }, 'artifact_add');
          setTitle(''); setRef(''); setEvidence(''); setKind('file');
          setFlash({ tone: 'ok', text: '产物已登记到当前工作区的交付空间，并同步到跨项目目录。' });
        } finally { setSaving(false); }
      };
      if (!conflicts.length && !unfinished.length && !gateText && !projects.length && !artifacts.length && !(!compact)) return null;
      return h('section', { className: 'cdv-card', 'data-testid': 'continuity-panel', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        conflicts.map((review) => h('div', { key: review.id, role: 'alert', 'data-testid': `post-review-conflict-${review.id}`, style: { border: '2px solid #d94b4b', borderRadius: '8px', padding: '10px', background: 'rgba(217,75,75,.09)' } },
          h('div', { style: { fontWeight: 700, color: '#b42323' } }, '这条原话已送达主会话，但插件发现它和当前计划有分歧'),
          h('div', { style: { margin: '5px 0', opacity: 0.85 } }, `原话：${excerpt(review.raw, 260)}`),
          h('div', null, review.ambiguity?.question || review.alert),
          review.detail && h('div', { style: { opacity: 0.86 } }, review.detail),
          review.planDifference && h('div', { style: { marginTop: '4px' } }, h('b', null, '和计划哪里不同：'), review.planDifference),
          h('div', { className: 'cdv-compose-actions', style: { marginTop: '7px' } },
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', 'data-testid': `post-review-ack-${review.id}`, disabled: !!acking, onClick: () => acknowledge(review.id) }, acking === review.id ? '关闭中…' : '我知道了，关闭提醒'),
          ),
        )),
        unfinished.map((review) => h('div', { key: review.id, role: 'status', className: 'cdv-postreview-notice', 'data-testid': `post-review-unfinished-${review.id}`, 'data-review-status': review.status },
          h('div', { className: 'cdv-postreview-notice-title' }, '该条后台复审未完成'),
          h('div', { className: 'cdv-postreview-notice-text' }, review.status === 'interrupted'
            ? '后台复审被中断，原话已正常送达主会话；无需重发、重新确认或调整计划。'
            : '后台复审暂时不可用，原话已正常送达主会话；无需重发、重新确认或调整计划。'),
          review.error && h('div', { className: 'cdv-postreview-notice-reason' }, `原因：${excerpt(review.error, 180)}`),
          h('div', { className: 'cdv-compose-actions', style: { marginTop: '4px' } },
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-soft', 'data-testid': `post-review-unfinished-ack-${review.id}`, disabled: !!acking, onClick: () => acknowledge(review.id, 'unfinished') }, acking === review.id ? '处理中…' : '知道了，收起提示'),
          ),
        )),
        gateText && h('div', { 'data-testid': 'delivery-gate', 'data-status': gate.status, style: { padding: '8px', borderRadius: '6px', background: 'rgba(46,125,50,.09)' } }, h('b', null, '最终交付 · '), gateText,
          Array.isArray(gate.verified) && gate.verified.map((v) => h('div', { key: v.laneId, style: { marginTop: '4px' } }, `${v.title || v.laneId}：${v.summary || '已验收'}${v.evidence ? ` · 证据：${v.evidence}` : ''}`)),
          Array.isArray(gate.blocking) && gate.blocking.map((b) => h('div', { key: b.id, style: { marginTop: '4px' } }, `待处理：${b.title || b.id}（${b.status}）`)),
        ),
        h('details', { open: projectsOpen, className: 'cdv-projects-center', 'data-testid': 'projects-center' },
          h('summary', { className: 'cdv-projects-summary', 'data-testid': 'projects-center-summary', onClick: (event) => { event.preventDefault(); setProjectsOpen((value) => !value); } },
            h('span', { className: 'cdv-project-chevron', 'data-testid': 'projects-center-chevron', 'aria-hidden': 'true' }),
            h('span', { className: 'cdv-projects-title', 'data-testid': 'projects-center-title' }, `跨项目任务中心（${projects.length}）`),
          ),
          // Both layers are independent native disclosures: the center must
          // be opened before any workspace is mounted, and each workspace
          // still needs its own click before its task rows are mounted.
          projectsOpen && h('div', { className: 'cdv-projects-body', 'data-testid': 'projects-center-body' },
            projects.length === 0 ? h('div', { className: 'cdv-hint' }, '完成第一条原话解析后，这里会出现项目目录与实时任务状态。')
              : projects.map((p) => h(ProjectItem, { key: p.key, project: p, current: p.key === view.workspace, openSession, expanded: openProjects.has(String(p.key || '')), onToggle: () => toggleProject(String(p.key || '')) })),
            // Artifacts belong to this same center and are folded together
            // with it. Their own disclosure and the draft fields keep their
            // state in this mounted panel while the center is collapsed.
            h('details', { open: artifactsOpen, 'data-testid': 'artifact-space' },
              h('summary', { style: { fontWeight: 700, cursor: 'pointer' }, onClick: (event) => { event.preventDefault(); setArtifactsOpen((value) => !value); } }, `产物空间（${artifacts.length}）`),
              artifacts.length === 0 ? h('div', { className: 'cdv-hint' }, '还没有登记产物。文件、链接、commit 或报告都可以在这里交付。') : artifacts.map((a) => h('div', { key: a.id, 'data-testid': `artifact-${a.id}`, style: { padding: '5px 0' } },
                h('b', null, a.title), ` · ${a.kind}`, a.laneId ? ` · ${a.laneId}` : '',
                h('div', { className: 'cdv-hint', style: { wordBreak: 'break-all' } }, a.ref),
                a.evidence && h('div', { className: 'cdv-hint' }, `证据：${a.evidence}`),
              )),
              h('form', { 'data-testid': 'artifact-form', onSubmit: submitArtifact, style: { display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '7px' } },
                h('input', { className: 'cdv-input', 'data-testid': 'artifact-title', placeholder: '产物名称', value: title, maxLength: 180, disabled: saving, onChange: (e) => setTitle(e.target.value) }),
                h('select', { className: 'cdv-input', 'data-testid': 'artifact-kind', value: kind, disabled: saving, onChange: (e) => setKind(e.target.value) },
                  [['file', '文件'], ['link', '链接'], ['commit', 'Commit'], ['report', '报告'], ['other', '其他']].map(([v, l]) => h('option', { key: v, value: v }, l))),
                h('input', { className: 'cdv-input', 'data-testid': 'artifact-ref', placeholder: '路径、链接或 commit（必填）', value: ref, maxLength: 1600, disabled: saving, onChange: (e) => setRef(e.target.value) }),
                h('input', { className: 'cdv-input', 'data-testid': 'artifact-evidence', placeholder: '验证证据（可选）', value: evidence, maxLength: 4000, disabled: saving, onChange: (e) => setEvidence(e.target.value) }),
                h('button', { type: 'submit', className: 'cdv-btn cdv-btn-soft', 'data-testid': 'artifact-submit', disabled: saving || !title.trim() || !ref.trim() }, saving ? '正在登记…' : '登记产物'),
              ),
            ),
          ),
        ),
      );
    }

    function RequestDiagnostics({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [err, setErr] = useState('');
      useEffect(() => {
        if (!sessionId || !open) return undefined;
        let stopped = false;
        const load = () => call(sessionId, 'request_diagnostics', { limit: 12 }).then((d) => {
          if (!stopped) { setData(d); setErr(''); }
        }).catch((e) => { if (!stopped) setErr((e && e.message) || String(e)); });
        load();
        const timer = setInterval(load, 15000);
        return () => { stopped = true; clearInterval(timer); };
      }, [sessionId, open]);
      const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
      const summary = data && data.diagnostics && data.diagnostics.summary;
      const entries = (data && data.diagnostics && data.diagnostics.entries) || [];
      return h('details', { className: 'cdv-card', 'data-testid': 'request-diagnostics', style: { padding: '8px 11px', fontSize: '12px' }, open },
        h('summary', { onClick: (event) => { event.preventDefault(); setOpen((v) => !v); } }, '请求诊断（每次请求 token 与上下文构成）'),
        open && h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' } },
          err ? h('div', { className: 'cdv-hint' }, `读取诊断失败：${err}`) : null,
          summary
            ? h('div', { className: 'cdv-hint', 'data-testid': 'request-diagnostics-summary' },
              `已观测 ${summary.requests} 次请求 · 平均入 ${fmtTokens(summary.avgPromptTokens)} / 出 ${fmtTokens(summary.avgOutputTokens)} · 缓存读 ${pct(summary.cacheReadShare)} · 构成：固定 ${pct(summary.categoryShares.fixed)} / 历史 ${pct(summary.categoryShares.history)} / 账本 ${pct(summary.categoryShares.ledger)} / 文件 ${pct(summary.categoryShares.files)}${summary.estimatedCount ? ` · 含 ${summary.estimatedCount} 次估算（适配器未回报 usage）` : ''}`)
            : h('div', { className: 'cdv-hint' }, '暂无请求记录；发起一次模型调用后这里会显示。'),
          entries.map((entry) => h('div', { key: entry.id, className: 'cdv-checkpoint', 'data-testid': `request-diag-${entry.id}`, style: { fontSize: '11.5px', lineHeight: '1.55' } },
            h('b', null, `${fmtTime(entry.startedAt)} · ${entry.purpose} · ${entry.provider}/${entry.model}`),
            h('span', null, `入 ${entry.estimated ? '≈' : ''}${fmtTokens(entry.promptTokens)}${entry.cacheReadTokens ? `（缓存读 ${fmtTokens(entry.cacheReadTokens)}）` : ''} / 出 ${entry.estimated ? '≈' : ''}${fmtTokens(entry.outputTokens)} · ${entry.durationMs}ms · ${entry.status}${entry.finishReason ? `/${entry.finishReason}` : ''}`),
            h('span', null, `构成：固定 ${pct(entry.composition.shares.fixed)} · 历史 ${pct(entry.composition.shares.history)} · 账本 ${pct(entry.composition.shares.ledger)} · 文件 ${pct(entry.composition.shares.files)}（${fmtTokens(entry.composition.totalChars)} 字符）`),
            entry.error && h('span', null, `错误：${entry.error}`),
          )),
          data && data.fileBudget && h('div', { className: 'cdv-hint' }, `插件文件读取：缓存命中 ${data.fileBudget.cacheHits} / 读取 ${data.fileBudget.cacheMisses} 次 · 累计 ${Math.round(data.fileBudget.totalBytesRead / 1024)}KB`),
        ),
      );
    }

    function FlowTab({ view, sessionId, busy, mutate, flash, setFlash, draft, setDraft, refresh, compact, onCompact, openSession }) {
      const [confirmPolicy, setConfirmPolicy] = useState(false);
      const [stopId, setStopId] = useState('');
      const [intake, setIntakeState] = useState(() => getDraft(sessionId).intake || null);
      const setIntake = (next) => { setIntakeState(next); saveDraft(sessionId, { intake: next }); };
      const [intakeBusy, setIntakeBusy] = useState(false);
      const [reviewBusy, setReviewBusy] = useState('');
      // A medium-confidence ambiguity is still only a draft. Remember which
      // reading the human picked locally until they explicitly send and sign;
      // choosing a reading must not deliver a clarification ahead of the message.
      const [reviewSelections, setReviewSelections] = useState({});
      const [dictBusy, setDictBusy] = useState(false);
      const [dictTerm, setDictTermState] = useState(() => getDraft(sessionId).dictTerm || '');
      const setDictTerm = (value) => { setDictTermState(value); saveDraft(sessionId, { dictTerm: value }); };
      const userDictionary = Array.isArray(view.userDictionary) ? view.userDictionary : [];
      const [cost, setCost] = useState(null);
      const FOLD_KEY = `codrive.columns.v1:${sessionId}`;
      const [folds, setFolds] = useState(() => { try { return JSON.parse(window.localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch { return {}; } });
      const toggleFold = (key) => setFolds((prev) => { const next = { ...prev, [key]: !prev[key] }; try { window.localStorage.setItem(FOLD_KEY, JSON.stringify(next)); } catch { /* private mode */ } return next; });
      const foldBar = h('div', { className: 'cdv-fold-bar', 'data-testid': 'column-folds', 'aria-label': '逐栏折叠' },
        [['cost', '费用'], ['policy', '决策方式'], ['compose', '请求输入'], ['intake', '解析草案'], ['tasks', '任务协作'], ['utterances', '最近原话']].filter(([key]) => key !== 'intake' || Boolean(intake)).map(([key, label]) => h('button', { key, type: 'button', className: 'cdv-actionbtn cdv-fold-chip', 'data-testid': `fold-${key}`, 'aria-expanded': folds[key] ? 'false' : 'true', onClick: () => toggleFold(key) }, `${folds[key] ? '展开' : '收起'}${label}`)));
      useEffect(() => {
        if (compact) return undefined;
        let stopped = false;
        const loadCost = () => call(sessionId, 'cost_summary', {}).then((d) => { if (!stopped) setCost(d && d.cost ? d.cost : { available: false, reason: '未返回费用数据' }); }).catch(() => { if (!stopped) setCost({ available: false, reason: '暂时无法读取费用' }); });
        loadCost();
        const timer = setInterval(loadCost, 15000);
        return () => { stopped = true; clearInterval(timer); };
      }, [sessionId, view.updatedAt, compact]);
      const [translations, setTranslations] = useState({});
      const [translatingId, setTranslatingId] = useState('');
      const policy = view.policy || { mode: 'ask' };
      const auto = policy.mode === 'auto';
      const maxText = view.limits?.utterance || 4000;
      const lanes = Array.isArray(view.lanes) ? view.lanes : [];
      const utterances = Array.isArray(view.utterances) ? view.utterances : [];
      const inputReviews = Array.isArray(view.inputReviews) ? view.inputReviews : [];
      const attention = attentionOf(view, true);
      const attentionIds = new Set(attention.reviewIds || []);
      const attentionReviews = inputReviews.filter((review) => attentionIds.has(review.id));
      const autoReviews = inputReviews.filter(reviewAutomaticallyApplied).slice(0, 3);
      const statuses = view.laneStatuses || {};
      const laneQueue = view.laneQueue || { items: {}, capacities: {}, policy: view.queuePolicy?.lanes };
      const sortedLanes = lanes.slice().sort((a, b) => (Number.isInteger(a.priority) ? a.priority : 5) - (Number.isInteger(b.priority) ? b.priority : 5) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
      const questionQueueById = Object.fromEntries((view.questionQueue || []).map((row) => [row.id, row]));
      const openQuestions = (Array.isArray(view.questions) ? view.questions : []).filter((q) => q && q.status === 'open').sort((a, b) => (questionQueueById[a.id]?.rank ?? 999) - (questionQueueById[b.id]?.rank ?? 999));
      const recentUtterances = utterances.slice().reverse().slice(0, 5);
      const text = draft;
      const submitting = busy === 'utterance';
      const savingPolicy = busy === 'set_policy';
      const identity = view.identity || { role: 'main', isPrimary: true };
      const isMain = identity.role === 'main';
      const translateLane = async (lane) => {
        if (!lane.lastOutput || translatingId) return;
        if (translations[lane.id]) {
          setTranslations((prev) => { const next = { ...prev }; delete next[lane.id]; return next; });
          return;
        }
        setTranslatingId(lane.id);
        try {
          const data = await call(sessionId, 'translate', { text: lane.lastOutput });
          if (data && data.translation && data.translation.text) setTranslations((prev) => ({ ...prev, [lane.id]: data.translation.text }));
        } catch (error) {
          setFlash({ tone: 'bad', text: (error && error.message) || '翻译暂时不可用，原文不受影响。' });
        } finally {
          setTranslatingId('');
        }
      };

      const setMode = async (mode, confirm) => {
        if (!isMain) return;
        const data = await mutate('set_policy', { mode, confirm: confirm === true }, 'set_policy');
        if (!data) return;
        setConfirmPolicy(false);
        if (mode === 'auto') {
          const count = Array.isArray(data.autoResolved) ? data.autoResolved.length : 0;
          setFlash({ tone: 'ok', text: count > 0 ? `已放宽为按推荐自动放行，并顺带处理了 ${count} 个已有待决请求；之后由这份授权沿用。` : '已放宽为按推荐自动放行。需要拍板且带推荐的请求会自动采用推荐继续；随时可在设置中改回「先询问用户」。' });
        } else {
          setFlash({ tone: 'info', text: '已改回「先询问用户」。此后仅确需用户决定的事项会留在决策收件箱。' });
        }
      };

      const submit = async () => {
        const value = text.trim();
        if (!value || submitting || intakeBusy || !isMain) return;
        setIntakeBusy(true);
        try {
          const data = await call(sessionId, 'intake_analyze', { text: value, useModel: true });
          setIntake(data.intake);
          setFlash(data.intake.modelError
            ? { tone: 'warn', text: `${data.intake.modelError}；已生成可编辑的本地解析草案，原文保留。` }
            : { tone: 'info', text: '已用模型校订并生成可编辑的解析草案；尚未发送给主会话，也尚未改动任务。请检查并修改后再确认。' });
        } catch (error) {
          setFlash({ tone: 'bad', text: (error && error.message) || String(error) });
        } finally { setIntakeBusy(false); }
      };
      const confirmIntake = async () => {
        if (!intake || intakeBusy || submitting) return;
        setIntakeBusy(true);
        try {
          const originalRaw = intake.raw;
          const correctedText = typeof intake.corrected === 'string' && intake.corrected.trim() ? intake.corrected.trim() : originalRaw;
          const fields = { raw: originalRaw, corrected: correctedText, goal: intake.goal, constraints: intake.constraints, tasks: intake.tasks };
          const row = syncFor(sessionId);
          const nativeActions = row.actions;
          if (nativeActions && typeof nativeActions.submit === 'function') {
            // Record the user's edited draft locally, then let DSH submit the
            // untouched human words. The visible bubble is the original text;
            // no internal routing envelope is shown or sent as a second turn.
            // confirmed: true means the human explicitly reviewed/edited and
            // confirmed this draft, so these records become human-owned.
            const recorded = await mutate('intake_record', { ...fields, confirmed: true }, 'intake_record');
            if (!recorded) return;
            toNative(sessionId, correctedText);
            nativeActions.submit();
            setIntake(null);
            saveDraft(sessionId, { sayText: '', intake: null });
            publishDraft(sessionId, '');
            toNative(sessionId, '');
            setFlash({ tone: 'ok', text: correctedText !== originalRaw
              ? '已保存确认后的目标、硬约束与任务草案，并把模型校订稿交回 DSH 原生提交；原始原话仍保留在共驾台流水账。'
              : '已保存确认后的目标、硬约束与任务草案，并把你的原话交回 DSH 原生提交。内部解析与路由不会显示为你的消息。' });
            return;
          }
          const data = await mutate('intake_confirm', fields, 'intake_confirm');
          if (data) {
            setIntake(null);
            setDraft('');
            setFlash({ tone: data.delivered ? 'ok' : 'warn', text: data.delivered ? '已按你确认的草案保存目标、硬约束与任务索引，并把原话与草案内部送达唯一主会话。' : `草案已保存，但暂未送达主会话${data.deliveryError ? `（${data.deliveryError}）` : ''}。` });
          }
        } finally { setIntakeBusy(false); }
      };

      const dismissReview = async (review) => {
        if (!review || reviewBusy) return;
        setReviewBusy(review.id);
        try {
          const data = await mutate('intake_review_dismiss', { id: review.id }, 'intake_review');
          if (data) {
            setFlash({ tone: 'info', text: review.status === 'needs_choice'
              ? '这次暂不发送；原文仍在输入框，可继续手动修改。'
              : '已收起这条输入提示，不想再提醒的决断已跳过；消息本身不变。' });
          }
        } finally { setReviewBusy(''); }
      };

      const decideAmbiguity = async (review, optionIndex) => {
        if (!review || !review.ambiguity || reviewBusy) return;
        setReviewBusy(review.id);
        try {
          const data = await mutate('intake_review_decide', { id: review.id, option: optionIndex }, 'intake_review');
          if (data && data.delivered) {
            const option = review.ambiguity.options[optionIndex];
            setFlash({ tone: 'ok', text: `已把你的选择（${option.label}）作为澄清送达主会话；先前的消息保持，不会重发原文。` });
          }
        } finally { setReviewBusy(''); }
      };

      const sendReviewChoice = async (review, chosenText, optionIndex) => {
        if (!review || reviewBusy || intakeBusy) return;
        const chosen = typeof chosenText === 'string' && chosenText.trim() ? chosenText.trim() : review.raw;
        setReviewBusy(review.id);
        try {
          const nativeActions = syncFor(sessionId).actions;
          if (!nativeActions || typeof nativeActions.submit !== 'function') {
            setDraft(chosen);
            setFlash({ tone: 'info', text: '已把选定文本放回输入框；这台宿主没有可用的原生提交入口，请手动发送或重新解析。' });
            return;
          }
          const recorded = await mutate('intake_record', { raw: review.raw, corrected: chosen, reviewId: review.id }, 'intake_record');
          if (!recorded) return;
          toNative(sessionId, chosen);
          nativeActions.submit();
          try { toNative(sessionId, ''); } catch { /* host clears after submit */ }
          if (Number.isInteger(optionIndex) && review.ambiguity && review.ambiguity.options[optionIndex]) {
            const option = review.ambiguity.options[optionIndex];
            const decided = await mutate('intake_review_decide', { id: review.id, option: optionIndex }, 'intake_review');
            if (decided && decided.delivered) {
              setFlash({ tone: 'ok', text: `已按选定理解发送并告知主会话：${option.label}。` });
              return;
            }
          }
          setFlash({ tone: 'ok', text: chosen !== review.raw
            ? '已按模型修正稿提交你的消息；原始输入仍保留在共驾台流水账。'
            : '已按原文提交你的消息；模型提示仍可在侧边栏决定。' });
        } finally { setReviewBusy(''); }
      };

      const acknowledgeReview = async (review) => {
        if (!review || reviewBusy) return;
        setReviewBusy(review.id);
        try {
          const data = await mutate('intake_review_signoff', { id: review.id }, 'intake_review');
          if (data) setFlash({ tone: 'ok', text: '已按当前最终稿签收；没有重新发送消息。' });
        } finally { setReviewBusy(''); }
      };

      const saveDictionary = async (next, okText) => {
        if (dictBusy) return false;
        setDictBusy(true);
        try {
          const data = await call(sessionId, 'set_settings', { userDictionary: next });
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          setFlash({ tone: 'ok', text: okText });
          return true;
        } catch (error) {
          setFlash({ tone: 'bad', text: (error && error.message) || '用户词典保存失败' });
          return false;
        } finally { setDictBusy(false); }
      };
      const addDictionaryTerm = async (rawTerm) => {
        const term = String(rawTerm || '').trim();
        const maxTerms = view.limits?.dictionaryTerms || view.userDictionaryMax || 100;
        const maxLen = view.limits?.dictionaryTerm || view.userDictionaryTermMax || 40;
        if (!term) return;
        if (term.length > maxLen) { setFlash({ tone: 'warn', text: `词语太长：最多 ${maxLen} 个字符。` }); return; }
        if (userDictionary.some((word) => word.toLocaleLowerCase() === term.toLocaleLowerCase())) { setFlash({ tone: 'info', text: `“${term}” 已在用户词典中。` }); return; }
        if (userDictionary.length >= maxTerms) { setFlash({ tone: 'warn', text: `用户词典最多 ${maxTerms} 个词。` }); return; }
        if (await saveDictionary([...userDictionary, term], `已把“${term}”加入用户词典；下一次模型预审会要求保留它。`)) setDictTerm('');
      };
      const decideCorrection = async (review, correctionId, decision) => {
        if (!review || !correctionId || reviewBusy) return;
        setReviewBusy(review.id);
        try {
          const data = await mutate('intake_review_correction', { id: review.id, correctionId, decision }, `correction:${review.id}`);
          if (data) setFlash({ tone: decision === 'ignored' ? 'info' : 'ok', text: decision === 'accepted' ? '已接受这条修正；最终发送的文字会按最新选择重新合并，签收时留痕。' : decision === 'ignored' ? '已忽略这条修正；该处恢复原文，处理记录已保留。' : '已把这条修正设回待定。' });
        } finally { setReviewBusy(''); }
      };

      const claimPrimary = async () => {
        const data = await mutate('claim_primary', {}, 'claim_primary');
        if (data) setFlash({ tone: 'ok', text: '已由你在本页显式指定新的主会话；之前的原话、设计版本与任务记录全部保留。' });
      };

      const actOnLane = async (method, lane, busyKey, okText) => {
        const data = await mutate(method, { id: lane.id }, busyKey);
        if (!data) return;
        if (data.blockedBy && data.blockedBy.length) {
          setFlash({ tone: 'warn', text: `${lane.id} 还依赖 ${data.blockedBy.join('、')} 完成，暂时不能启动。其他任务不受影响。` });
          return;
        }
        setStopId('');
        setFlash({ tone: method === 'lane_veto' ? 'info' : 'ok', text: okText });
      };
      const budgetLabel = (c) => {
        if (!c) return '正在读取真实费用…';
        if (!c.available) return c.installHint ? '费用显示：未检测到 dsh-cost-meter 费用插件。可从 DSH 插件市场安装并启用 dsh-cost-meter；安装后本卡会自动联动显示真实费用，无需重装共驾台。' : `费用暂不可用：${c.reason || '未接入费用账本'}`;
        const money = (v) => `¥${(Number(v) || 0).toFixed(4)}`;
        const session = c.sessionCost == null ? '未匹配到本会话记录' : money(c.sessionCost);
        return `费用（真实账本，非估算）｜本会话 ${session} · 今日 ${money(c.todayCost)} · 今日调用 ${c.todayCalls || 0} 次`;
      };

      const renderInputReview = (review) => {
        const corrections = Array.isArray(review.corrections) ? review.corrections : [];
        const ambiguity = review.ambiguity && Array.isArray(review.ambiguity.options) && review.ambiguity.options.length ? review.ambiguity : null;
        const autoApplied = reviewAutomaticallyApplied(review) || (review.status === 'applied' && review.signoff?.status === 'auto');
        const pending = reviewNeedsAttention(review);
        const unavailable = review.status === 'unavailable';
        const awaitingSignoff = !['dismissed', 'superseded', 'applied'].includes(review.status) && !unavailable;
        const decided = review.decision;
        const localChoice = Number.isInteger(reviewSelections[review.id]) ? reviewSelections[review.id] : null;
        const chosenIndex = decided && Number.isInteger(decided.option) ? decided.option : localChoice;
        const chosenOption = ambiguity && Number.isInteger(chosenIndex) ? ambiguity.options[chosenIndex] : null;
        const sentBeforeSignoff = review.status === 'resolved' && awaitingSignoff;
        const busyReview = Boolean(reviewBusy) || intakeBusy || submitting;
        const signoff = review.signoff || null;
        const signed = Boolean(signoff && signoff.status === 'signed');
        const closed = signed || autoApplied || ['dismissed', 'superseded', 'applied'].includes(review.status);
        const locked = busyReview || closed;
        const tag = autoApplied ? '已自动采用 · 无需确认' : signed ? '已由你签收' : pending ? '需要你确认理解' : unavailable ? '模型校订不可用' : '待处理';
        const tone = pending ? 'bad' : autoApplied ? 'ok' : (unavailable ? 'bad' : undefined);
        return h('section', {
          key: review.id, className: 'cdv-input-review', 'data-testid': 'input-review', 'data-status': review.status, 'aria-label': '输入校订审核',
        },
          h('div', { className: 'cdv-input-review-title' },
            h('span', { className: 'cdv-review-tag', 'data-tone': tone }, tag),
            review.summary && h('span', null, review.summary),
            !autoApplied && h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost cdv-review-small', style: { marginLeft: 'auto' }, disabled: busyReview, onClick: () => dismissReview(review), 'data-testid': 'input-review-dismiss' }, pending ? '暂不发送' : '收起'),
          ),
          autoApplied && h('div', { className: 'cdv-review-line' }, '插件已自动处理这条消息的小问题并提交，无需你确认；原始输入仍保留在下方和共驾台流水账中。'),
          pending && h('div', { className: 'cdv-conflict-alert', role: 'alert', 'data-testid': 'input-review-conflict-alert' },
            h('div', { className: 'cdv-conflict-alert-title' }, '需要你确认：不同理解会改变执行计划'),
            h('div', { className: 'cdv-conflict-alert-hint' }, '普通错字等小问题已由插件自行处理。下面的不同理解会改变实际计划，消息尚未发送；请选择最符合你本意的理解。'),
            ambiguity?.question && h('div', { className: 'cdv-conflict-question' }, ambiguity.question),
            ambiguity?.planDifference && h('div', { className: 'cdv-plan-difference' }, h('b', null, '计划会怎么变：'), ambiguity.planDifference),
          ),
          unavailable && h('div', { className: 'cdv-review-line' }, `${review.error || '模型暂时没有返回。'} 这条消息未受阻断，已按原文继续发送。`),
          corrections.length > 0 && h('div', { className: 'cdv-review-diff' },
            h('div', { className: 'cdv-hint' }, autoApplied ? '系统自动采用以下修改；记录标为「自动」，不会冒充你的确认。' : '以下修改属于普通校订；只有计划冲突才需要你决定。'),
            corrections.map((c, i) => h('div', { key: c.id || i, className: 'cdv-correction-item', 'data-decision': c.decision || 'accepted', 'data-testid': `input-review-correction-${i}` },
              h('div', { className: 'cdv-review-diff' },
                h('del', null, c.from || '∅'), ' → ', h('ins', null, c.to || '∅'),
                c.reason && h('span', { className: 'cdv-correction-reason' }, c.reason),
              ),
              autoApplied ? h('span', { className: 'cdv-hint' }, c.decision === 'ignored' ? '自动忽略 · 保留原文' : c.decision === 'pending' ? '未采用 · 保留原文' : '系统已自动采用')
                : h('div', { className: 'cdv-correction-actions' },
                [['accepted', '接受'], ['ignored', '忽略'], ['pending', '暂缓']].map(([value, label]) => h('button', {
                  key: value, type: 'button', className: 'cdv-btn cdv-btn-ghost cdv-review-small', disabled: locked || !c.id || reviewBusy === review.id,
                  'data-active': (c.decision || 'accepted') === value ? 'true' : undefined,
                  'data-testid': `input-review-correction-${i}-${value}`,
                  onClick: () => decideCorrection(review, c.id, value),
                }, label)),
                h('span', { className: 'cdv-hint' }, c.decision === 'ignored' ? '已忽略 · 保留原文' : c.decision === 'pending' ? '暂缓 · 本次不改' : '接受建议'),
              ),
            )),
          ),
          corrections.length === 0 && !unavailable && review.corrected && review.corrected !== review.raw && h('div', { className: 'cdv-review-diff' },
            '已校订：', h('del', null, review.raw), ' → ', h('ins', null, review.corrected),
          ),
          corrections.length === 0 && !unavailable && review.corrected === review.raw && h('div', { className: 'cdv-review-diff' }, '没有发现需要自动修改的错别字。'),
          (Array.isArray(review.quotes) ? review.quotes.length : 0) > 0 && h('div', { className: 'cdv-review-line', style: { fontSize: '11px', opacity: 0.82 } },
            `已保护 ${review.quotes.length} 段引用/原话：只作背景，不参与指令、约束或任务。`),
          signoff && h('div', { className: 'cdv-review-line cdv-signoff', 'data-testid': 'input-review-signoff', 'data-status': signoff.status },
            signoff.status === 'auto'
              ? `已自动采用并提交（系统自动处理，不是你的确认）· ${fmtTime(signoff.at)}`
              : signoff.status === 'signed'
              ? `已签收 · ${signoff.choice === 'original' ? '按原文' : signoff.choice === 'edited' ? '按你编辑的稿' : '按修正稿'} · ${fmtTime(signoff.at)}`
              : signoff.status === 'declined' ? '未签收 · 你选择暂不发送/忽略，这一版不会被认定为你的确认。'
                : signoff.status === 'superseded' ? '未签收 · 已有更新的一版输入审阅，这条保留供追溯。'
                  : '待签收 · 这只是模型建议；你发送最终稿前不会算作你的确认。',
            signed && signoff.text && h('div', { className: 'cdv-signoff-text' }, `你的最终稿：${signoff.text}`),
            signed && signoff.by && signoff.by.role === 'policy' && h('div', { className: 'cdv-hint' }, '按你此前授权的决策方式自动采用；记录中保留了这次签收的依据。'),
            Array.isArray(review.signoffHistory) && review.signoffHistory.length > 0 && h('details', { className: 'cdv-signoff-history' },
              h('summary', null, `签收留痕 ${review.signoffHistory.length} 次`),
              review.signoffHistory.map((entry, index) => h('div', { key: index },
                `${fmtTime(entry.at)} · ${entry.action === 'auto_applied' ? '系统自动采用并提交' : entry.action === 'auto_retired' ? '规则升级：旧待确认草稿作废（未发送）' : entry.action === 'signed' ? '签收' : entry.action === 'declined' ? '暂不发送/忽略' : entry.action === 'superseded' ? '被新版本取代' : entry.action === 'dismissed_notice' ? '已签收后收起提示' : entry.action}`
                + (entry.choice ? ` · ${entry.choice === 'original' ? '原文' : entry.choice === 'corrected' ? '修正稿' : entry.choice === 'edited' ? '用户编辑稿' : entry.choice === 'dismissed' ? '未发送' : '未签收'}` : '')
                + (entry.by?.name ? ` · ${entry.by.name}` : '')
                + (Array.isArray(entry.corrections) && entry.corrections.length ? ` · 当时选择：${entry.corrections.map((c) => c.decision === 'ignored' ? '忽略' : c.decision === 'pending' ? '暂缓' : '接受').join('、')}` : ''),
                entry.reason && h('div', { className: 'cdv-hint' }, entry.reason),
              )),
            ),
          ),
          ambiguity && !decided && !closed && h(React.Fragment, null,
            ambiguity.detail && h('div', { className: 'cdv-review-line', style: { opacity: 0.86 } }, ambiguity.detail),
            h('div', { className: 'cdv-review-options' },
              ambiguity.options.map((option, index) => h('button', {
              key: index, type: 'button', className: 'cdv-review-option', disabled: locked || busyReview,
                'data-testid': `input-review-option-${index}`, 'data-recommended': ambiguity.recommended === index ? 'true' : undefined,
                'data-selected': localChoice === index ? 'true' : undefined, 'aria-pressed': localChoice === index ? 'true' : undefined,
                onClick: () => {
                  if (pending) {
                    sendReviewChoice(review, review.corrected || review.raw, index);
                  } else if (review.status === 'notice') {
                    setReviewSelections((prev) => ({ ...prev, [review.id]: index }));
                    setFlash({ tone: 'info', text: `已选择「${ambiguity.options[index].label}」，还没有发送；请点击下方发送按钮并签收。` });
                  } else {
                    decideAmbiguity(review, index);
                  }
                },
              }, `${ambiguity.recommended === index ? '推荐 · ' : ''}${option.label}`, option.description && h('span', { className: 'cdv-review-option-desc' }, option.description))),
            ),
          ),
          chosenOption && h('div', { className: 'cdv-review-line', 'data-testid': 'input-review-chosen' }, decided
            ? `你已选择：${chosenOption.label} · 已作为澄清告知主会话`
            : `已选理解：${chosenOption.label} · 尚未发送；请点击下方按钮发送并签收`),
          awaitingSignoff && sentBeforeSignoff && h('div', { className: 'cdv-review-actions', 'data-testid': 'input-review-ack-area' },
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary cdv-review-small', disabled: busyReview, 'data-testid': 'input-review-acknowledge', onClick: () => acknowledgeReview(review) }, '确认最终稿并签收（不重发）'),
            h('span', { className: 'cdv-hint' }, '如果这条消息已经用原生发送按钮发出，点左侧仅签收，避免重发。'),
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost cdv-review-small', disabled: busyReview, 'data-testid': 'input-review-send-corrected', onClick: () => sendReviewChoice(review, review.corrected || review.raw, chosenIndex) }, '尚未发送？按最终稿发送并签收'),
          ),
          awaitingSignoff && pending && h('div', { className: 'cdv-review-line cdv-hint' }, '请选择上面一种理解。选定后会发送该理解下的最终稿，并把差异作为澄清告知主会话；在此之前消息不会提交。'),
          awaitingSignoff && !sentBeforeSignoff && !pending && h('div', { className: 'cdv-review-actions' },
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary cdv-review-small', disabled: busyReview, 'data-testid': 'input-review-send-corrected', onClick: () => sendReviewChoice(review, review.corrected || review.raw, chosenIndex == null ? undefined : chosenIndex) }, chosenOption ? `按「${chosenOption.label}」发送并签收` : review.corrected && review.corrected !== review.raw ? '按修正稿发送并签收' : '按原文发送并签收'),
            review.corrected && review.corrected !== review.raw && h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost cdv-review-small', disabled: busyReview, 'data-testid': 'input-review-send-original', onClick: () => sendReviewChoice(review, review.raw) }, '按原文发送并签收'),
            h('span', { className: 'cdv-hint' }, '你点发送并签收前不会提交；原文仍在输入框。'),
          ),
        );
      };

      return h(
        'div',
        { className: 'cdv-flow', 'data-testid': 'codrive-flow' },
        compact && h('div', { className: 'cdv-flow-intro', 'data-testid': 'simple-flow-intro' },
          h('b', null, '直接说你要什么。'), ' 主会话会自己拆解、派活、验收；这里只看进度，以及真正需要你回答的问题。'),
        h(ContinuityPanel, { view, sessionId, mutate, setFlash, compact, openSession }),
        !compact && h(RequestDiagnostics, { sessionId }),
        !compact && foldBar,
        !compact && h(
          'div',
          { className: 'cdv-hint', 'data-testid': 'primary-status' },
          isMain
            ? `你是本工作区的唯一主会话：完整原话、活设计总览与跨任务协调只在这里；执行子 Agent 只拿各自切片。`
            : `当前身份：${identity.role === 'worker' ? '执行子会话（只读）' : '只读会话'}${identity.primary ? ` · 主会话 ${excerpt(identity.primary, 28)}` : ''}`,
        ),
        !compact && h('div', { className: 'cdv-card cdv-cost', 'data-testid': 'cost-card', 'data-folded': folds.cost === true ? 'true' : undefined, style: { display: folds.cost ? 'none' : undefined, padding: '8px 11px', fontSize: '12px', lineHeight: 1.65 } },
          budgetLabel(cost) && h('div', null, budgetLabel(cost)),
        ),
        !compact && h(
          'div',
          { className: 'cdv-policy', 'data-mode': policy.mode || 'ask', 'data-testid': 'policy-mode', style: folds.policy ? { display: 'none' } : undefined },
          h('span', { className: 'cdv-policy-dot', 'aria-hidden': true }),
          h(
            'div',
            { className: 'cdv-policy-copy' },
            h('div', { className: 'cdv-policy-title' }, auto ? '决策方式：按推荐自动放行' : '决策方式：先询问用户'),
            h('div', { className: 'cdv-policy-desc' }, auto
              ? '需要你拍板且带推荐的请求，会直接采用推荐并继续推进；没有推荐的仍留在收件箱。'
              : '只有确实需要你定方向时，Agent 才会带着选项和推荐来问你；能自行验证的它会自己完成。'),
            policy.confirmedAt && h('div', { className: 'cdv-policy-note' }, `你已授权过自动放行（${fmtTime(policy.confirmedAt)}）· 仅本工作区有效`),
          ),
          auto
            ? h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: savingPolicy || !isMain, onClick: () => setMode('ask', false), 'data-testid': 'policy-ask' }, savingPolicy ? '正在保存…' : '改回先询问用户')
            : policy.confirmedAt
              ? h('button', { type: 'button', className: 'cdv-btn cdv-btn-soft', disabled: savingPolicy || !isMain, onClick: () => setMode('auto', false), 'data-testid': 'policy-auto' }, savingPolicy ? '正在保存…' : '放宽：按推荐自动放行')
              : h('button', { type: 'button', className: 'cdv-btn cdv-btn-soft', disabled: savingPolicy || !isMain, onClick: () => setConfirmPolicy(true), 'data-testid': 'policy-request-auto' }, '放宽放行…'),
        ),
        !compact && confirmPolicy && !auto && isMain && h(
          'div',
          { className: 'cdv-policy-confirm', role: 'dialog', 'aria-label': '确认放宽决策方式', 'data-testid': 'policy-confirm' },
          h('div', { className: 'cdv-policy-confirm-title' }, '要放宽本工作区的决策方式吗？'),
          h('div', { className: 'cdv-policy-confirm-text' }, '放宽后：需要你拍板且带推荐项的请求，会按推荐自动放行并继续，不再停下来等点击。它不会替你选没有推荐的问题，也不会把已答过的再答一次。'),
          h('div', { className: 'cdv-policy-confirm-text' }, '这是一个只属于当前工作区的持久授权，下一次沿用、不用重复确认；按钮会一直保留，随时可以在设置页改回「先询问用户」。'),
          h(
            'div',
            { className: 'cdv-policy-confirm-actions' },
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: savingPolicy, onClick: () => setConfirmPolicy(false) }, '先不放宽'),
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: savingPolicy, onClick: () => setMode('auto', true), 'data-testid': 'policy-confirm-auto' }, savingPolicy ? '正在保存…' : '确认放宽，之后沿用'),
          ),
        ),
        isMain && h(React.Fragment, null,
          attentionReviews.length > 0 && h('section',
            { 'aria-label': '输入校订与审核', 'data-testid': 'input-review-list', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            attentionReviews.map(renderInputReview),
          ),
          !compact && autoReviews.length > 0 && h('details', { className: 'cdv-input-review-auto-log', 'data-testid': 'input-review-auto-log' },
            h('summary', null, `已自动处理 ${autoReviews.length} 条输入 · 无需你确认（查看留痕）`),
            autoReviews.map(renderInputReview),
          ),
          !compact && h('div', { className: 'cdv-card cdv-dictionary-card', 'data-testid': 'review-dictionary' },
            h('div', { className: 'cdv-dictionary-title' }, '用户词典 · 模型不应改动的词'),
            h('div', { className: 'cdv-hint' }, '适合放人名、项目名、产品名和自造术语。只影响后续模型预审的纠错建议，不会自动替换你的原话，也不同于共驾台的共识条目。最多 '
              + `${view.userDictionaryMax || 100} 个词，每个不超过 ${view.userDictionaryTermMax || 40} 个字符。`),
            userDictionary.length > 0 && h('div', { className: 'cdv-dictionary-chips' },
              userDictionary.map((term) => h('span', { key: term, className: 'cdv-dictionary-chip', 'data-testid': 'review-dictionary-term' }, term,
                h('button', { type: 'button', className: 'cdv-dictionary-remove', 'aria-label': `从用户词典移除 ${term}`, disabled: dictBusy,
                  onClick: () => saveDictionary(userDictionary.filter((word) => word !== term), `已从用户词典移除“${term}”。`) }, '×'),
              )),
            ),
            h('form', { className: 'cdv-dictionary-form', onSubmit: (event) => { event.preventDefault(); addDictionaryTerm(dictTerm); } },
              h('input', { className: 'cdv-input', 'data-testid': 'review-dictionary-input', 'aria-label': '要加入用户词典的词', placeholder: '例如：Ponytail、共驾台、某个项目名', value: dictTerm,
                maxLength: view.userDictionaryTermMax || 40, disabled: dictBusy, onChange: (event) => setDictTerm(event.target.value) }),
              h('button', { type: 'submit', className: 'cdv-btn cdv-btn-soft', 'data-testid': 'review-dictionary-add', disabled: dictBusy || !dictTerm.trim() }, dictBusy ? '正在保存…' : '加入词典'),
            ),
          ),
        ),
        !compact && h(
          'form',
          { className: 'cdv-card cdv-compose', noValidate: true, style: folds.compose ? { display: 'none' } : undefined, onSubmit: (e) => { e.preventDefault(); if (isMain) submit(); } },
          h('label', { className: 'cdv-compose-title', htmlFor: 'cdv-say-input' }, h(Icon, { name: 'send', size: 14 }), '用一句话告诉共驾台'),
          h('textarea', {
            id: 'cdv-say-input',
            className: 'cdv-textarea',
            value: text,
            maxLength: maxText,
            rows: 4,
            disabled: submitting || !isMain,
            'aria-label': '用一句话告诉共驾台',
            'data-testid': 'utterance-input',
            placeholder: '直接写下原话，例如：先别改登录，把设置页配色换掉；或者：刚才的方向需要调整，先做移动端……',
            onChange: (e) => setDraft(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } },
          }),
          h('div', { className: 'cdv-hint' }, '不用先分类。是补充、改方向、否决还是新想法都直接说：对应的会补充给原 Agent 或叫停它；新想法会新建 Agent。原文始终保留。'),
          h(
            'div',
            { className: 'cdv-compose-foot' },
            h('span', { className: 'cdv-counter', 'data-testid': 'utterance-count' }, `${text.length} / ${maxText}`),
            h(
              'div',
              { className: 'cdv-compose-actions' },
              h('span', { className: 'cdv-hint' }, 'Ctrl / ⌘ + Enter 解析 · Alt+Shift+P 暂停/恢复'),
              h('button', { type: 'submit', className: 'cdv-btn cdv-btn-primary', disabled: submitting || intakeBusy || !text.trim() || !isMain, 'data-testid': 'utterance-send' }, h(Icon, { name: 'send', size: 14 }), intakeBusy ? '正在解析…' : '解析原话（先预览）'),
            ),
          ),
        ),
        compact && isMain && openQuestions.length > 0 && h('section', { className: 'cdv-card cdv-flow-questions', 'data-testid': 'flow-question-list', 'aria-label': '等你回答' },
          h('div', { className: 'cdv-section-title' }, `等你回答（${openQuestions.length}）`),
          openQuestions.map((q) => h(QuestionCard, { key: `${q.id}-${q.createdAt}`, q, view, busy, mutate, setFlash, queueMeta: questionQueueById[q.id] })),
        ),
        !compact && intake && !folds.intake && h('section', { className: 'cdv-card cdv-intake', 'data-testid': 'intake-preview', 'aria-label': '可编辑请求解析草案' },
          h('div', { className: 'cdv-section-title' }, '请求解析草案 · 尚未发送，可修改'),
          h('div', { className: 'cdv-hint' }, intake.analysis),
          ((Array.isArray(intake.corrections) && intake.corrections.length > 0) || (intake.corrected && intake.corrected !== intake.raw)) && h('div', { className: 'cdv-review-diff', 'data-testid': 'intake-corrections', style: { margin: '7px 0' } },
            '模型校订：',
            (Array.isArray(intake.corrections) && intake.corrections.length > 0
              ? intake.corrections.slice(0, 8).map((c, i) => h('span', { key: i }, i > 0 ? '；' : '', h('del', null, c.from || '∅'), ' → ', h('ins', null, c.to || '∅')))
              : h(React.Fragment, null, h('del', null, intake.raw), ' → ', h('ins', null, intake.corrected))),
          ),
          intake.ambiguity && h('div', { className: 'cdv-review-line', style: { margin: '7px 0' } },
            h('b', null, intake.needsChoice ? '模型拿不准 · ' : '待你确认的理解 · '), intake.ambiguity.question,
            intake.ambiguity.detail && h('div', { style: { opacity: 0.82 } }, intake.ambiguity.detail),
            Array.isArray(intake.ambiguity.options) && intake.ambiguity.options.length > 0 && h('div', { style: { opacity: 0.9, marginTop: '3px' } },
              '可选读法：', intake.ambiguity.options.map((o, i) => `${intake.ambiguity.recommended === i ? '推荐『' : '『'}${o.label}』`).join(' / ')),
          ),
          (Array.isArray(intake.quotes) ? intake.quotes : []).length > 0 && h(
            'div',
            { className: 'cdv-intake-quotes', 'data-testid': 'intake-quotes', 'aria-label': '识别到的引用，仅供审阅' },
            h('div', { className: 'cdv-intake-quotes-title' }, `识别到 ${intake.quotes.length} 段引用 · 仅作背景，不参与目标、硬约束或任务`),
            intake.quotes.map((quote, index) => h('blockquote', { key: index, className: 'cdv-intake-quote' }, quote)),
          ),
          h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-intake-goal' }, '目标'),
          h('textarea', { id: 'cdv-intake-goal', className: 'cdv-settings-input', 'data-testid': 'intake-goal', rows: 2, value: intake.goal, onChange: (e) => setIntake({ ...intake, goal: e.target.value }) }),
          h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-intake-constraints' }, '硬约束 · 每行一条'),
          h('textarea', { id: 'cdv-intake-constraints', className: 'cdv-settings-input', 'data-testid': 'intake-constraints', rows: 3, value: intake.constraints.join('\n'), onChange: (e) => setIntake({ ...intake, constraints: e.target.value.split('\n') }) }),
          h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-intake-tasks' }, '任务 · 每行一条'),
          h('textarea', { id: 'cdv-intake-tasks', className: 'cdv-settings-input', 'data-testid': 'intake-tasks', rows: 3, value: intake.tasks.join('\n'), onChange: (e) => setIntake({ ...intake, tasks: e.target.value.split('\n') }) }),
          h('div', { className: 'cdv-compose-actions' },
            h('button', { type: 'button', className: 'cdv-btn', 'data-testid': 'intake-discard', onClick: () => { setIntake(null); setFlash({ tone: 'info', text: '已丢弃解析草案；原话仍保留在输入框，可继续修改。' }); } }, '丢弃草案'),
            h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', 'data-testid': 'intake-confirm', disabled: intakeBusy, onClick: confirmIntake }, intakeBusy ? '正在保存并内部送达…' : '确认并送入后台解析'),
          ),
        ),
        h(
          'section',
          { 'aria-label': compact ? '任务' : '任务协作', style: !compact && folds.tasks ? { display: 'none' } : undefined },
          h('div', { className: 'cdv-section-head' }, h('div', { className: 'cdv-section-title' }, compact ? `任务（${lanes.length}）` : `任务协作（${lanes.length}）`),
            h('button', { type: 'button', className: 'cdv-actionbtn', 'data-testid': 'codrive-compact-toggle', 'aria-pressed': compact ? 'true' : 'false', title: '快捷键 Alt+Shift+C；切换简洁任务台与完整记录，不改变任务与数据', onClick: () => onCompact(!compact) }, compact ? '完整详情' : '回到任务台'),
            !compact && h('span', { className: 'cdv-hint' }, lanes.length ? '主会话把需求拆成切片交给独立 Agent；子 Agent 完成只是自报，验收由主会话记录' : '还没有任务。主会话收到你的原话后，会先形成设计版本再拆分任务')),
          lanes.length === 0
            ? h('div', { className: 'cdv-empty' }, h('div', { className: 'cdv-empty-icon' }, h(Wheel, { size: 22 })), h('div', { className: 'cdv-empty-title' }, '把想法交出来，剩下的有人接着做'), h('div', { className: 'cdv-empty-desc' }, '只输入一两句就行。共驾台会安排 Agent 推进并在关键处回来找你；想看过程就点开任务，不想看就等结果。'))
            : h(React.Fragment, null,
              !compact && laneQueue.policy && h('div', { className: 'cdv-queue-guide', 'data-testid': 'lane-queue-policy' }, h('b', null, laneQueue.policy.title), h('span', null, laneQueue.policy.detail)),
              h('div', { className: 'cdv-lane-list', 'data-testid': 'lane-list' }, sortedLanes.map((lane) => {
                const status = lane.status || 'ready';
                const statusLabel = statuses[status] || status;
                const queueInfo = laneQueue.items?.[lane.id];
                const isNext = lane.id === laneQueue.nextReadyId;
                const working = typeof busy === 'string' && busy.startsWith('lane_');
                const laneBusy = (key) => busy === `${key}:${lane.id}`;
                const waitingFor = Array.isArray(lane.dependsOn) && lane.dependsOn.length ? lane.dependsOn.join('、') : '';
                const updates = Array.isArray(lane.updates) ? lane.updates : [];
                const assignmentHistory = Array.isArray(lane.assignmentHistory) ? lane.assignmentHistory : [];
                const lastReuse = lane.lastReuse && typeof lane.lastReuse === 'object' ? lane.lastReuse : null;
                const live = lane.live && status === 'running' ? lane.live : null;
                const livePhase = { starting: '正在启动', thinking: '正在思考', writing: '正在撰写进展', tool: '正在操作', 'tool-result': '正在整理结果', finishing: '正在收尾' }[live?.phase] || '正在处理';
                const liveSeconds = live ? Math.max(0, Math.floor((live.elapsedMs || 0) / 1000)) : 0;
                return h(
                  'article',
                  { key: lane.id, className: 'cdv-lane', 'data-status': status, 'data-next': isNext ? 'true' : undefined, 'data-verified': lane.verificationStatus === 'accepted' ? 'true' : undefined, 'data-testid': `lane-${lane.id}` },
                  h(
                    'div',
                    { className: 'cdv-lane-head' },
                    h('span', { className: 'cdv-id' }, lane.id),
                    h('span', { className: 'cdv-lane-title' }, lane.title),
                    h('span', { className: 'cdv-chip cdv-chip-neutral' }, `P${lane.priority}`),
                    h('span', { className: 'cdv-lane-status', 'data-status': status }, statusLabel),
                    lane.reuseCount > 0 && h('span', { className: 'cdv-chip cdv-chip-brand', 'data-testid': `lane-reused-${lane.id}`, title: '本次任务由原有员工在原会话继续承接，没有新建子智能体' }, `↻ 复用原员工 · 第${lane.reuseCount}次`),
                    lane.specVersion && h('span', { className: 'cdv-chip cdv-chip-neutral', title: `绑定设计基线；需求 ${(lane.requirementIds || []).join('、') || '未指定'}` }, `${lane.specVersion} · ${(lane.requirementIds || []).join('、') || '基线'}`),
                    lane.verificationStatus === 'accepted' && h('span', { className: 'cdv-chip cdv-chip-certain', 'data-testid': `lane-verified-${lane.id}` }, '✓ 主会话已验收'),
                    lane.verificationStatus === 'stale' && h('span', { className: 'cdv-chip cdv-chip-medium', 'data-testid': `lane-stale-${lane.id}` }, '设计已变更 · 待复核'),
                    lane.verificationStatus === 'rejected' && h('span', { className: 'cdv-chip cdv-chip-high' }, '验收退回'),
                    isNext && h('span', { className: 'cdv-chip cdv-chip-brand', 'data-testid': `lane-next-${lane.id}` }, '下一位'),
                  ),
                  (lane.text || lane.brief) && h('div', { className: 'cdv-lane-text', title: [lane.text, lane.brief].filter(Boolean).join('\n\n') }, excerpt(lane.brief || lane.text, 280)),
                  live && h('div', { className: 'cdv-live', 'data-testid': `lane-live-${lane.id}`, 'data-phase': live.phase || 'working', 'aria-label': `${lane.id} 实时进展：${livePhase}${live.tool ? `，工具 ${live.tool}` : ''}` },
                    h('span', { className: 'cdv-live-dot', 'aria-hidden': 'true' }),
                    h('b', null, livePhase),
                    live.tool && h('span', { className: 'cdv-live-tool' }, live.tool),
                    h('span', { className: 'cdv-live-elapsed' }, liveSeconds < 60 ? `${liveSeconds}s` : `${Math.floor(liveSeconds / 60)}m ${liveSeconds % 60}s`),
                    tokenUsageText(live.usage) && h('span', { className: 'cdv-live-usage', 'data-testid': `lane-live-usage-${lane.id}` }, tokenUsageText(live.usage)),
                    live.text && h('span', { className: 'cdv-live-text' }, live.text),
                  ),
                  lane.acceptance && h('div', { className: 'cdv-hint' }, `验收条件：${lane.acceptance}`),
                  renderAcceptance(lane),
                  queueInfo && h('div', { className: 'cdv-queue-reason', 'data-code': queueInfo.code, 'data-testid': `lane-why-${lane.id}` }, h('b', null, '为什么排在这里'), h('span', null, queueInfo.reason)),
                  lane.checkpoint && h('div', { className: 'cdv-checkpoint', 'data-testid': `lane-checkpoint-${lane.id}` },
                    h('b', null, `阶段交接点 v${lane.checkpoint.revision}`, lane.relayRequested ? ' · 正在换新执行者接力' : ''),
                    h('span', null, `进展：${lane.checkpoint.summary}`),
                    lane.checkpoint.verified && h('span', null, `已验证：${lane.checkpoint.verified}`),
                    lane.checkpoint.open && h('span', null, `遗留/风险：${lane.checkpoint.open}`),
                    lane.checkpoint.next && h('span', null, `下一步：${lane.checkpoint.next}`),
                  ),
                  lane.verification && h('div', { className: 'cdv-checkpoint cdv-verification', 'data-testid': `lane-verification-${lane.id}`, 'data-status': lane.verificationStatus || 'pending' },
                    h('b', null, verificationHeadline(lane)),
                    h('span', null, `结论：${lane.verification.summary}`),
                    lane.verification.evidence && h('span', null, `证据：${lane.verification.evidence}`),
                    lane.verification.specVersion && h('span', null, `对照基线：${lane.verification.specVersion}`),
                  ),
                  h(
                    'div',
                    { className: 'cdv-lane-meta' },
                    lane.ownerName && h('span', null, `执行者：${lane.ownerName}`),
                    lastReuse && h('span', { 'data-testid': `lane-reuse-owner-${lane.id}` }, `复用原员工：${lastReuse.ownerName}（${lastReuse.ownerSessionId}）· 未新建员工`),
                    waitingFor && h('span', null, status === 'parked' ? `等待 ${waitingFor} 完成后自动启动` : `依赖：${waitingFor}`),
                    status === 'parked' && lane.parkReason === 'manual' && h('span', null, '已暂停，保留上下文，可随时恢复'),
                    lane.runCount > 0 && h('span', null, `已推进 ${lane.runCount} 轮`),
                    tokenUsageText(lane.usage) && h('span', { 'data-testid': `lane-usage-${lane.id}` }, `本任务 ${tokenUsageText(lane.usage)}`),
                    lane.updatedAt && h('span', { title: fullTime(lane.updatedAt) }, `更新于 ${fmtTime(lane.updatedAt)}`),
                  ),
                  lane.parkNote && h('div', { className: 'cdv-lane-note' }, `挂起说明：${lane.parkNote}`),
                  lane.cancelReason && h('div', { className: 'cdv-lane-note' }, `否决原因：${lane.cancelReason}`),
                  lane.lastError && h('div', { className: 'cdv-banner cdv-banner-bad', role: 'alert' }, h(Icon, { name: 'alert', size: 13 }), h('span', { className: 'cdv-grow' }, lane.lastError)),
                  lane.lastOutput && h(
                    'div',
                    { className: 'cdv-lane-result' },
                    h('div', { className: 'cdv-section-title' }, status === 'done' ? (lane.verificationStatus === 'accepted' ? '已验收结果' : '自报结果（待主会话验收）') : '最近输出'),
                    h('div', { className: 'cdv-lane-output', tabIndex: 0, 'aria-label': `${lane.id} ${status === 'done' ? '结果' : '最近输出'}` }, lane.lastOutput),
                    h('button', { type: 'button', className: 'cdv-actionbtn cdv-translate-btn', 'data-testid': `translate-${lane.id}`, disabled: translatingId === lane.id, onClick: () => translateLane(lane) }, translatingId === lane.id ? '正在翻译…' : translations[lane.id] ? '隐藏翻译' : '翻译成中文（机器翻译）'),
                    translations[lane.id] && h('div', { className: 'cdv-translation', 'data-testid': `translation-${lane.id}` },
                      h('div', { className: 'cdv-translation-note' }, '机器翻译 · 可能不准确，仅供参考；原文完整保留在上方。'),
                      h('div', { className: 'cdv-translation-text' }, translations[lane.id]),
                    ),
                  ),
                  updates.length > 0 && h(
                    'div',
                    { className: 'cdv-lane-updates' },
                    updates.slice(-4).map((u) => h('div', { key: u.id, className: 'cdv-lane-update' }, h('span', { className: 'cdv-lane-update-mark' }, u.delivered ? '✓ 已送达 Agent' : '… 等待送达'), h('span', null, u.text))),
                  ),
                  assignmentHistory.length > 0 && h(
                    'details',
                    { className: 'cdv-reuse-history', 'data-testid': `lane-reuse-history-${lane.id}` },
                    h('summary', null, `已归档的此前任务（${assignmentHistory.length}）· 原员工复用保留历史，旧验收不替代本次`),
                    assignmentHistory.slice().reverse().map((old, index) => h(
                      'div',
                      { key: `${old.archivedAt || old.round}-${index}`, className: 'cdv-reuse-round', 'data-testid': `lane-reuse-round-${lane.id}-${old.round || index + 1}` },
                      h('b', null, `第 ${old.round || '?'} 轮 · ${old.title || '（无标题）'}`),
                      h('span', null, `原结果：${old.resultStatus || '未报告'} · 原验收：${old.verificationStatus || 'pending'}${old.archivedAt ? ` · 归档于 ${fullTime(old.archivedAt)}` : ''}`),
                      old.acceptance && h('span', null, `原验收说明：${old.acceptance}`),
                      old.verification?.summary && h('span', null, `原验收总结：${old.verification.summary}`),
                      old.verification?.evidence && h('span', null, `原验收证据：${old.verification.evidence}`),
                      old.lastOutput && h('span', null, `原结果摘要：${excerpt(old.lastOutput, 500)}`),
                      old.checkpoint && h('span', null, `原交接点 v${old.checkpoint.revision}：${old.checkpoint.summary}`),
                    )),
                  ),
                  h(
                    'div',
                    { className: 'cdv-lane-actions' },
                    status === 'running' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: working, 'data-testid': `pause-${lane.id}`, onClick: () => actOnLane('lane_pause', lane, `lane_pause:${lane.id}`, `${lane.id} 已暂停。这个 Agent 的当前轮已取消，其他任务继续运行；需要时点「继续」从原上下文恢复。`) }, laneBusy('lane_pause') ? '正在暂停…' : '暂停'),
                    status === 'parked' && lane.parkReason !== 'dependency' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: working, 'data-testid': `resume-${lane.id}`, onClick: () => actOnLane('lane_resume', lane, `lane_resume:${lane.id}`, `${lane.id} 已继续，正在唤醒原来的 Agent。`) }, laneBusy('lane_resume') ? '正在恢复…' : '继续'),
                    status === 'failed' && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: working, 'data-testid': `resume-${lane.id}`, onClick: () => actOnLane('lane_resume', lane, `lane_resume:${lane.id}`, `${lane.id} 正在重试，原来的 Agent 会被唤醒。`) }, laneBusy('lane_resume') ? '正在重试…' : '重试'),
                    ['running', 'ready', 'parked'].includes(status) && stopId !== lane.id && h('button', { type: 'button', className: 'cdv-actionbtn', disabled: working, 'data-danger': 'true', 'data-testid': `veto-${lane.id}`, onClick: () => setStopId(lane.id) }, '叫停'),
                    stopId === lane.id && h(
                      React.Fragment,
                      null,
                      h('span', { className: 'cdv-hint' }, `叫停会中断 ${lane.id} 的 Agent 并把任务标为已否决，其他任务不受影响。`),
                      h('button', { type: 'button', className: 'cdv-btn cdv-btn-danger-soft', disabled: working, 'data-testid': `confirm-veto-${lane.id}`, onClick: () => actOnLane('lane_veto', lane, `lane_veto:${lane.id}`, `已叫停 ${lane.id}，正在中断它的 Agent；其他任务继续。`) }, laneBusy('lane_veto') ? '正在叫停…' : '确认叫停'),
                      h('button', { type: 'button', className: 'cdv-linkbtn', onClick: () => setStopId('') }, '不叫停'),
                    ),
                  ),
                );
              }))),
        ),
        !compact && recentUtterances.length > 0 && h(
          'section',
          { 'aria-label': '最近交给共驾台的话', style: folds.utterances ? { display: 'none' } : undefined },
          h('div', { className: 'cdv-section-title' }, '最近说过的（原文）'),
          h(
            'div',
            { className: 'cdv-utterances' },
            recentUtterances.map((u) => h(
              'div',
              { key: u.id, className: 'cdv-utterance' },
              h(
                'div',
                { className: 'cdv-utterance-top' },
                h('span', { className: 'cdv-id' }, u.id),
                h('span', { className: 'cdv-chip ' + (u.status === 'failed' ? 'cdv-chip-high' : u.status === 'routed' || u.status === 'fallback' ? 'cdv-chip-low' : 'cdv-chip-brand') }, UTTERANCE_STATUS[u.status] || u.status),
                h('span', { className: 'cdv-meta', style: { marginLeft: 'auto' } }, fmtTime(u.at)),
              ),
              h('div', { className: 'cdv-utterance-text' }, u.text),
              Array.isArray(u.dispatches) && u.dispatches.length > 0 && h('ul', { className: 'cdv-utterance-dispatch' }, u.dispatches.map((d, i) => h('li', { key: i }, `${DISPATCH_LABELS[d.action] || d.action}${d.laneId ? ` → ${d.laneId}` : ''}${d.detail ? `：${d.detail}` : ''}`))),
              u.note && h('div', { className: 'cdv-hint', style: { marginTop: '4px' } }, u.note),
            )),
          ),
        ),
      );
    }

    // Full-height page rendered INSIDE DSH's native right sidebar. It is not a
    // dialog: no portal, no floating card, no close-on-Escape or focus trap.
    // The native tab strip owns opening/closing and keyboard focus movement.
    // Human-readable view of the single living design. Only the main session
    // writes new versions; the human can inspect every immutable version and
    // explicitly restore an earlier one (which itself becomes a new version).
    function DesignTab({ view, sessionId, busy, mutate, setFlash }) {
      const design = view.design || {};
      const spec = design.current;
      const versions = Array.isArray(design.versions) ? design.versions : [];
      const isMain = !view.identity || view.identity.role === 'main';
      const [folds, toggleFold] = useSectionFolds('design', sessionId, ['retired', 'versions']);
      if (!spec) {
        return h('div', { className: 'cdv-flow', 'data-testid': 'design-tab' },
          h('div', { className: 'cdv-empty' },
            h('div', { className: 'cdv-empty-icon' }, h(Wheel, { size: 22 })),
            h('div', { className: 'cdv-empty-title' }, '还没有活设计文档'),
            h('div', { className: 'cdv-empty-desc' }, '在协作台告诉主会话你的想法。主会话会保留全部原话，把理解写成第一版设计，再分派给执行 Agent。'),
          ));
      }
      const rows = Array.isArray(spec.requirements) ? spec.requirements : [];
      const active = rows.filter((r) => r.status === 'active');
      const retired = rows.filter((r) => r.status !== 'active');
      const hasQualifiers = (spec.assumptions || []).length > 0 || (spec.unknowns || []).length > 0;
      const foldItems = [['summary', '版本概览'], ['goals', '目标与约束'], ['requirements', '有效需求']];
      if (hasQualifiers) foldItems.push(['qualifiers', '假设与待确认']);
      if (retired.length > 0) foldItems.push(['retired', `已撤回需求（${retired.length}）`]);
      if (versions.length > 0) foldItems.push(['versions', `旧版本（${Math.max(0, versions.length - 1)}）`]);
      const restore = async (id) => {
        const data = await mutate('restore_spec', { version: id, reason: '用户从设计文档界面恢复此版本' }, `restore_spec:${id}`);
        if (data) setFlash({ tone: 'ok', text: `已把 ${id} 恢复为新的活设计版本 ${data.restored || ''}${data.stale && data.stale.length ? `；受影响的旧验收已失效：${data.stale.join('、')}` : ''}。旧版本全部保留。` });
      };
      const reqRow = (r, tombstone) => h('div', { key: r.id, className: 'cdv-history-item', 'data-testid': `design-req-${r.id}`, style: { opacity: tombstone ? 0.62 : 1 } },
        h('div', { className: 'cdv-history-q' },
          h('span', { className: 'cdv-id' }, r.id),
          h('span', { className: 'cdv-chip ' + (tombstone ? 'cdv-chip-neutral' : r.kind === 'constraint' ? 'cdv-chip-medium' : 'cdv-chip-brand') }, tombstone ? '已撤回 · 留墓碑' : r.kind === 'constraint' ? '约束' : r.kind === 'non_goal' ? '非目标' : '需求'),
          h('span', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, tombstone ? (r.tombstoneText || r.text) : r.text),
        ),
        !tombstone && r.acceptance && h('div', { className: 'cdv-hint', style: { margin: '4px 0 0 28px' } }, `验收：${r.acceptance}`),
        Array.isArray(r.sources) && r.sources.length > 0 && h('div', { className: 'cdv-hint', style: { margin: '4px 0 0 28px' } }, `来自原话：${r.sources.join('、')}`),
      );
      return h('div', { className: 'cdv-flow', 'data-testid': 'design-tab' },
        h(FoldControls, { namespace: 'design', items: foldItems, folds, toggle: toggleFold }),
        h(FoldBlock, { namespace: 'design', id: 'summary', folds },
          h('div', { className: 'cdv-policy', 'data-testid': 'design-current' },
            h('span', { className: 'cdv-policy-dot', 'aria-hidden': true }),
            h('div', { className: 'cdv-policy-copy' },
              h('div', { className: 'cdv-policy-title' }, `${spec.id} · ${spec.title}`),
              h('div', { className: 'cdv-policy-desc' }, `${spec.change?.kind || '修订'}：${spec.change?.summary || ''}`),
              h('div', { className: 'cdv-policy-note' }, `主会话理解后的活文档 · 基于 ${spec.parent || '起点'} · 原话 ${design.rawCount ?? view.journal?.rawCount ?? 0} 条永久保留 · 变更前请对照版本`),
            ),
          ),
        ),
        h(FoldBlock, { namespace: 'design', id: 'goals', folds },
          h('section', { className: 'cdv-card' },
            h('div', { className: 'cdv-section-title' }, '目标'),
            (spec.goals || []).length ? h('ul', { style: { margin: '0', paddingLeft: '20px', lineHeight: 1.7 } }, spec.goals.map((g, i) => h('li', { key: i }, g))) : h('div', { className: 'cdv-hint' }, '（尚未写明）'),
            (spec.constraints || []).length > 0 && h(React.Fragment, null, h('div', { className: 'cdv-section-title', style: { marginTop: '12px' } }, '全局约束'), h('ul', { style: { margin: '0', paddingLeft: '20px', lineHeight: 1.7 } }, spec.constraints.map((g, i) => h('li', { key: i }, typeof g === 'string' ? g : JSON.stringify(g))))),
          ),
        ),
        h(FoldBlock, { namespace: 'design', id: 'requirements', folds },
          h('section', null,
            h('div', { className: 'cdv-section-head' }, h('div', { className: 'cdv-section-title' }, `当前有效需求（${active.length}）`), h('span', { className: 'cdv-hint' }, '执行 Agent 只收到与自己任务绑定的切片')),
            active.length ? h('div', { className: 'cdv-lane-list' }, active.map((r) => reqRow(r, false))) : h('div', { className: 'cdv-hint' }, '当前版本没有有效需求条目。'),
          ),
        ),
        hasQualifiers && h(FoldBlock, { namespace: 'design', id: 'qualifiers', folds },
          h('section', { className: 'cdv-card' },
            (spec.assumptions || []).length > 0 && h(React.Fragment, null, h('div', { className: 'cdv-section-title' }, '主会话的暂定假设（不是用户确认的事实）'), h('ul', { style: { margin: '0 0 8px', paddingLeft: '20px', lineHeight: 1.7 } }, spec.assumptions.map((x, i) => h('li', { key: i }, x)))),
            (spec.unknowns || []).length > 0 && h(React.Fragment, null, h('div', { className: 'cdv-section-title' }, '还需要确认'), h('ul', { style: { margin: '0', paddingLeft: '20px', lineHeight: 1.7 } }, spec.unknowns.map((x, i) => h('li', { key: i }, x)))),
          ),
        ),
        retired.length > 0 && h(FoldBlock, { namespace: 'design', id: 'retired', folds },
          h('section', null,
            h('div', { className: 'cdv-section-title' }, `已撤回的需求（${retired.length}）· 只留墓碑，不再生效`),
            h('div', { className: 'cdv-lane-list' }, retired.map((r) => reqRow(r, true))),
          ),
        ),
        h(FoldBlock, { namespace: 'design', id: 'versions', folds },
          h('section', null,
            h('div', { className: 'cdv-section-title' }, `版本历史（${versions.length}）· 每一版都不可变，旧版永久可检索`),
            h('div', { className: 'cdv-lane-list', 'data-testid': 'design-versions' }, versions.slice().reverse().map((v) => h('div', { key: v.id, className: 'cdv-history-item' },
              h('div', { className: 'cdv-utterance-top' },
                h('span', { className: 'cdv-id' }, v.id),
                v.id === design.currentId && h('span', { className: 'cdv-chip cdv-chip-low' }, '当前'),
                h('span', { className: 'cdv-chip cdv-chip-neutral' }, v.change?.kind || '版本'),
                h('span', { className: 'cdv-meta', style: { marginLeft: 'auto' } }, fmtTime(v.at)),
              ),
              h('div', { className: 'cdv-utterance-text' }, `${v.title} — ${v.change?.summary || ''}`),
              isMain && v.id !== design.currentId && h('div', { style: { marginTop: '6px' } },
                h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: !!busy, 'data-testid': `restore-design-${v.id}`, onClick: () => restore(v.id) }, busy === `restore_spec:${v.id}` ? '正在恢复…' : '恢复为新的活版本…'),
              ),
            ))),
            h('div', { className: 'cdv-hint' }, '恢复不会删除更新的版本，也不会改写任何人的原话；它会生成一个新版本。已被新版改动的需求若影响旧验收，系统会把旧验收标为失效并要求重新验证。'),
          ),
        ),
      );
    }

    // Each content block has its own persistent switch. Folding never deletes
    // data or draft text; it only hides that block until expanded again.
    function useSectionFolds(namespace, sessionId, defaultFolded = []) {
      const key = `codrive.sections.v2:${sessionId}:${namespace}`;
      const [folds, setFolds] = useState(() => {
        let saved = {};
        try { saved = JSON.parse(window.localStorage.getItem(key) || '{}') || {}; } catch { /* private mode */ }
        // Only an explicit user choice overrides these defaults. Old data does
        // not grow the initial view just because nobody has confirmed it.
        const next = { ...saved };
        for (const id of defaultFolded) if (typeof next[id] !== 'boolean') next[id] = true;
        return next;
      });
      const toggle = (id) => setFolds((prev) => {
        const next = { ...prev, [id]: !prev[id] };
        try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* private mode */ }
        return next;
      });
      return [folds, toggle];
    }
    function FoldControls({ namespace, items, folds, toggle }) {
      return h('div', { className: 'cdv-fold-bar', 'data-testid': `${namespace}-folds`, 'aria-label': '按内容折叠' },
        items.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          className: 'cdv-actionbtn cdv-fold-chip',
          'data-testid': `${namespace}-fold-${id}`,
          'aria-expanded': folds[id] ? 'false' : 'true',
          'data-folded': folds[id] ? 'true' : 'false',
          onClick: () => toggle(id),
        }, `${folds[id] ? '展开' : '收起'}${label}`)));
    }
    function FoldBlock({ namespace, id, folds, children }) {
      return h('div', {
        className: 'cdv-fold-block',
        'data-testid': `${namespace}-section-${id}`,
        'data-folded': folds[id] ? 'true' : 'false',
      }, folds[id] ? null : children);
    }

    // Task progress is reported by the assistant, but "verified" is a human
    // act. This tab is the only surface that submits progress_review; a
    // read-only session sees the same facts without actionable buttons.
    function ProgressTab({ view, sessionId, busy, mutate, setFlash, readOnly }) {
      const progress = view?.progress || null;
      const statuses = view?.progressStatuses || {};
      const [notes, setNotes] = useState({});
      useEffect(() => { setNotes({}); }, [sessionId]);
      const steps = progress && Array.isArray(progress.steps) ? progress.steps : [];
      const counts = { pending: 0, in_progress: 0, needs_review: 0, verified: 0, blocked: 0 };
      for (const step of steps) if (Object.prototype.hasOwnProperty.call(counts, step.status)) counts[step.status] += 1;
      const labelOf = (status) => (statuses[status] && statuses[status].label) || status;
      const activePlan = Boolean(progress && progress.status === 'active');
      const allVerified = steps.length > 0 && counts.verified === steps.length;
      const cancelEvent = progress && progress.status === 'cancelled' && Array.isArray(progress.history)
        ? [...progress.history].reverse().find((item) => item && item.type === 'plan_cancelled')
        : null;
      const review = async (step, verdict) => {
        if (!activePlan || readOnly || busy) return;
        const done = await mutate('progress_review', { stepId: step.id, verdict, note: notes[step.id] || '' }, `progress:${step.id}:${verdict}`);
        if (!done) return;
        setNotes((prev) => ({ ...prev, [step.id]: '' }));
        const message = done.progressResult && done.progressResult.message;
        setFlash({ tone: 'ok', text: message || (verdict === 'verified' ? '已核对通过，步骤记为已验证。' : '已退回并重新打开。') });
      };
      return h(
        'div',
        { className: 'cdv-progress-card cdv-card', 'data-testid': 'progress-card', 'data-plan-status': progress ? progress.status : 'none' },
        h('div', { className: 'cdv-progress-head' },
          h(Icon, { name: 'check', size: 14 }),
          h('span', null, '任务进度'),
          progress && h('span', { className: 'cdv-progress-status', 'data-status': progress.status === 'cancelled' ? 'blocked' : (allVerified ? 'verified' : 'in_progress') },
            progress.status === 'cancelled' ? '已取消' : (allVerified ? '全部已验证' : '推进中')),
        ),
        !progress && h('div', { className: 'cdv-progress-meta', 'data-testid': 'progress-empty' },
          '还没有进度清单。关键任务可让助手先用 codrive_progress 建立步骤；助手只能报告推进或自报待核对，只有你能在这里核对通过。'),
        progress && h(React.Fragment, null,
          h('div', { className: 'cdv-progress-title' }, h('span', null, progress.title)),
          progress.note && h('div', { className: 'cdv-progress-meta' }, progress.note),
          progress.status === 'cancelled' && h('div', { className: 'cdv-progress-meta', 'data-testid': 'progress-cancelled-note' },
            `${cancelEvent && cancelEvent.text ? cancelEvent.text : '这份旧计划已关闭'}。旧清单仅留作记录，不再计入待处理，也不会要求你核对。`),
          progress.status !== 'cancelled' && h(React.Fragment, null,
          h('div', { className: 'cdv-progress-meta' },
            `共 ${steps.length} 步 · ${counts.verified} 步已由你核对`
            + (counts.needs_review ? ` · ${counts.needs_review} 步待你核对` : '')
            + (counts.blocked ? ` · ${counts.blocked} 步阻塞` : '')),
          h('div', { className: 'cdv-progress-counts' },
            ['verified', 'needs_review', 'in_progress', 'blocked', 'pending'].map((status) =>
              h('span', { key: status, className: 'cdv-progress-count', 'data-testid': `progress-count-${status}` }, `${labelOf(status)} ${counts[status]}`)),
          ),
          h('div', { className: 'cdv-progress-meta' }, '助手自报完成只会到「待核对」；核对通过才记为「已验证」。已验证的步骤只能由你退回重开。'),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } },
            steps.map((step, index) => {
              const mayReview = activePlan && !readOnly;
              return h('div', { key: step.id, className: 'cdv-progress-step', 'data-testid': `progress-step-${step.id}`, 'data-status': step.status },
                h('div', { className: 'cdv-progress-title' },
                  h('span', null, `${index + 1}. ${step.title}`),
                  h('span', { className: 'cdv-progress-status', 'data-status': step.status }, labelOf(step.status)),
                ),
                step.detail && h('div', { className: 'cdv-progress-meta' }, step.detail),
                step.evidence && h('div', { className: 'cdv-evidence', 'data-testid': `progress-evidence-${step.id}` },
                  h('b', null, step.status === 'verified' ? '核对所依据的助手证据：' : '助手自报证据：'), step.evidence),
                step.status === 'blocked' && step.blockedReason && h('div', { className: 'cdv-evidence', 'data-testid': `progress-blocked-${step.id}` },
                  h('b', null, '阻塞原因：'), step.blockedReason),
                step.updatedAt && h('div', { className: 'cdv-progress-meta', 'data-testid': `progress-updated-${step.id}` },
                  `最近更新：${fullTime(step.updatedAt)} · ${step.updatedBy && step.updatedBy.role === 'human' ? '用户' : '助手'}`),
                step.status === 'verified' && h('div', { className: 'cdv-progress-note', 'data-testid': `progress-verification-${step.id}` },
                  `用户核对通过：${fullTime(step.verifiedAt)}${step.verifiedBy && step.verifiedBy.name ? ` · ${step.verifiedBy.name}` : ''}${step.verificationNote ? ` · ${step.verificationNote}` : ''}`),
                step.status === 'needs_review' && !mayReview && h('div', { className: 'cdv-progress-note' }, activePlan ? '等待唯一主会话的用户核对。' : '进度计划已取消，不再接受核对或改动。'),
                mayReview && (step.status === 'needs_review' || step.status === 'verified') && h(React.Fragment, null,
                  h('label', { className: 'cdv-field' },
                    h('span', { className: 'cdv-field-label' }, step.status === 'needs_review' ? '核对说明（可选）' : '退回原因（可选）'),
                    h('textarea', {
                      className: 'cdv-textarea', value: notes[step.id] || '', maxLength: 800,
                      'data-testid': `progress-note-${step.id}`,
                      placeholder: step.status === 'needs_review' ? '例如：已实际运行测试并看到通过；不填也可以核对。' : '例如：发现回归，需要重新修复。',
                      onChange: (event) => setNotes((prev) => ({ ...prev, [step.id]: event.target.value })),
                    })),
                  h('div', { className: 'cdv-progress-actions' },
                    step.status === 'needs_review' && h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary cdv-review-small', disabled: !!busy, 'data-testid': `progress-verify-${step.id}`, onClick: () => review(step, 'verified') }, busy === `progress:${step.id}:verified` ? '核对中…' : '核对通过'),
                    h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost cdv-review-small', disabled: !!busy, 'data-testid': `progress-reopen-${step.id}`, onClick: () => review(step, 'reopen') }, busy === `progress:${step.id}:reopen` ? '退回中…' : '退回重开'),
                  ),
                ),
              );
            }),
          ),
          ),
        ),
      );
    }

    function CodrivePage(props) {
      const sessionId = props.sessionId;
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null;
      const visible = !info || !info.tab || info.tab.visible !== false;
      const { view, error, refresh, busy, mutate, flash, setFlash } = useCodriveData(sessionId, 1200);
      const updateNotice = useUpdateStatus();
      const [tab, setTab] = useState(() => readTab(sessionId));
      const [attentionFocus, setAttentionFocus] = useState(0);
      const [compact, setCompactState] = useState(() => readStoredFlag(COMPACT_KEY, true));
      const [showAdvancedTabs, setShowAdvancedTabs] = useState(() => ADVANCED_TABS.includes(readTab(sessionId)));
      const setCompact = (next) => {
        setCompactState(next);
        try { window.localStorage.setItem(COMPACT_KEY, next ? '1' : '0'); } catch { /* storage disabled */ }
        if (next) {
          // Returning to the quiet task desk also puts the advanced records
          // back behind 更多, so the shortcut never leaves a half-compact page.
          setShowAdvancedTabs(false);
          setTab('flow');
          rememberTab(sessionId, 'flow');
          setFlash(null);
        }
      };
      const [draft, setDraftState] = useState(() => getDraft(sessionId).sayText || '');
      const tabRefs = { flow: useRef(null), progress: useRef(null), design: useRef(null), brief: useRef(null), inbox: useRef(null) };
      useEffect(() => { setDraftState(getDraft(sessionId).sayText || ''); }, [sessionId]);
      useEffect(() => {
        const row = syncFor(sessionId);
        const listener = (text) => setDraftState(text);
        row.listeners.add(listener);
        return () => { row.listeners.delete(listener); };
      }, [sessionId]);
      useEffect(() => {
        if (sessionId) LAST_SESSION.id = sessionId;
      });
      useEffect(() => {
        const onKey = (event) => {
          if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && String(event.key).toLowerCase() === 'c') {
            if (event.target && event.target.closest && event.target.closest('input, textarea, [contenteditable="true"]')) return;
            event.preventDefault();
            setCompact(!readStoredFlag(COMPACT_KEY, true));
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [sessionId]);
      const setDraft = (value) => {
        const next = typeof value === 'function' ? value(getDraft(sessionId).sayText || '') : value;
        saveDraft(sessionId, { sayText: next });
        setDraftState(next);
        const row = syncFor(sessionId);
        if (row.enabled) toNative(sessionId, next);
      };
      const reactId = typeof React.useId === 'function' ? React.useId() : 'fixed';
      const idBase = `cdv-${String(reactId).replace(/[^a-zA-Z0-9_-]/g, '')}`;

      const switchTab = (next) => {
        setTab(next);
        rememberTab(sessionId, next);
        setFlash(null);
      };
      const toggleAdvancedTabs = () => {
        const next = !showAdvancedTabs;
        setShowAdvancedTabs(next);
        if (!next && ADVANCED_TABS.includes(tab)) switchTab('flow');
      };
      const onTabKeyDown = (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const order = showAdvancedTabs ? ['flow', ...ADVANCED_TABS] : ['flow'];
        let index = Math.max(0, order.indexOf(tab));
        if (e.key === 'ArrowRight') index = (index + 1) % order.length;
        if (e.key === 'ArrowLeft') index = (index - 1 + order.length) % order.length;
        if (e.key === 'Home') index = 0;
        if (e.key === 'End') index = order.length - 1;
        const next = order[index];
        switchTab(next);
        if (tabRefs[next].current) tabRefs[next].current.focus();
      };
      const label = view ? workspaceTrail(view.workspace) : '';
      const identity = view?.identity || { role: 'main', isPrimary: true };
      const isMain = identity.role === 'main';
      const attention = attentionOf(view, isMain);
      const openCount = attention.byKind.questions;
      const inputReviewCount = attention.byKind.inputReviews;
      const progressReviewCount = attention.byKind.progressSteps;
      const readOnlyText = identity.role === 'worker'
        ? '这是执行子会话：它只处理自己的任务切片，不能查看总需求、改设计文档或替用户拍板。请回到本工作区的唯一主会话继续。'
        : '这个工作区已有唯一主会话。本页只读展示当前版本，避免多个顶层对话同时替用户拍板；需要由你接管时，可在下方显式切换。';
      const claimPrimary = async () => {
        const data = await mutate('claim_primary', {}, 'claim_primary');
        if (data) setFlash({ tone: 'ok', text: '已由你在本页显式指定新的主会话；之前的原话、设计版本与任务记录全部保留。' });
      };
      const [quickBusy, setQuickBusy] = useState(false);
      const [retrying, setRetrying] = useState(false);
      const retryNow = async () => {
        if (retrying) return;
        setRetrying(true);
        try { await refresh(); } finally { setRetrying(false); }
      };
      const toggleSession = async (paused) => {
        if (quickBusy) return;
        setQuickBusy(true);
        try { await mutate('set_session_paused', { paused }, 'session_paused'); } finally { setQuickBusy(false); }
      };
      const toggleGlobal = async (next) => {
        if (!sessionId || quickBusy) return;
        setQuickBusy(true);
        try {
          const data = await call(sessionId, 'set_settings', { enabled: next });
          if (next) await call(sessionId, 'set_session_paused', { paused: false });
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          await refresh();
        } catch (e) {
          setFlash({ tone: 'bad', text: (e && e.message) || String(e) });
        } finally { setQuickBusy(false); }
      };
      const focusInputReviews = () => {
        switchTab('flow');
        setAttentionFocus((count) => count + 1);
      };
      useEffect(() => {
        const onFocusAttention = (event) => {
          const detail = event && event.detail;
          if (!sessionId || (detail && detail.sessionId && detail.sessionId !== sessionId)) return;
          if (detail && detail.tab === 'inbox') { setShowAdvancedTabs(true); switchTab('inbox'); }
          else if (detail && detail.tab === 'progress') { setShowAdvancedTabs(true); switchTab('progress'); }
          else focusInputReviews();
        };
        window.addEventListener('codrive:focus-attention', onFocusAttention);
        return () => window.removeEventListener('codrive:focus-attention', onFocusAttention);
      }, [sessionId]);
      useEffect(() => {
        if (!attentionFocus || !visible || tab !== 'flow' || typeof document === 'undefined') return;
        const panel = document.getElementById(`${idBase}-tabpanel`);
        const target = panel && panel.querySelector('[data-testid="input-review-list"]');
        if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
      }, [attentionFocus, visible, tab, idBase]);
      if (view && view.enabled === false) {
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('section', { className: 'cdv-page', 'data-visible': visible ? 'true' : 'false', 'data-enabled': 'false', 'aria-label': '共驾台' },
            h('header', { className: 'cdv-head' }, h('div', { className: 'cdv-logo' }, h(Wheel, { size: 20 })), h('div', { className: 'cdv-titles' }, h('div', { className: 'cdv-title' }, '共驾台'), h('div', { className: 'cdv-sub' }, '当前工作区 · 插件已停用')),
              h('button', { type: 'button', className: 'cdv-head-toggle', 'data-state': 'off', 'data-testid': 'sidebar-quick-toggle', disabled: quickBusy, onClick: () => toggleGlobal(true), title: '在全局重新启用共驾台' }, h(Icon, { name: 'retry', size: 12 }), quickBusy ? '正在启用…' : '开启共驾台')),
            h(UpdateNotice, { update: updateNotice.update, onCheck: updateNotice.checkUpdate, onDownload: updateNotice.downloadUpdate, busy: updateNotice.updateBusy, downloadBusy: updateNotice.downloadBusy }),
            h('div', { className: 'cdv-disabled', 'data-testid': 'plugin-disabled' },
              h('div', { className: 'cdv-disabled-icon' }, h(Icon, { name: 'pause', size: 22 })),
              h('div', { className: 'cdv-disabled-title' }, '共驾台当前未启用'),
              h('div', { className: 'cdv-disabled-desc' }, '当前会话的输入框、侧边页面与工具均不参与协作，也不会注入上下文。已有记录保留在本工作区。可通过右上角「开启共驾台」或「DSH 设置 → 共驾台」重新启用；建议先新建一个会话再启用，让共驾台从完整的第一句需求开始理解。'),
            ),
            h('footer', { className: 'cdv-foot' }, h(Icon, { name: 'lock', size: 12 }), h('span', null, '停用期间不读取、不同步、不调用共驾台')),
          ),
        );
      }
      if (view && view.paused) {
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('section', { className: 'cdv-page', 'data-visible': visible ? 'true' : 'false', 'data-paused': 'true', 'aria-label': '共驾台' },
            h('header', { className: 'cdv-head' }, h('div', { className: 'cdv-logo' }, h(Wheel, { size: 20 })), h('div', { className: 'cdv-titles' }, h('div', { className: 'cdv-title' }, '共驾台'), h('div', { className: 'cdv-sub' }, '当前会话 · 已暂时关闭')),
              h('button', { type: 'button', className: 'cdv-head-toggle', 'data-state': 'paused', 'data-testid': 'sidebar-quick-toggle', disabled: quickBusy, onClick: () => toggleSession(false), title: '恢复当前会话的共驾台，保留已有配置与历史' }, h(Icon, { name: 'retry', size: 12 }), quickBusy ? '正在恢复…' : '恢复共驾台')),
            h(UpdateNotice, { update: updateNotice.update, onCheck: updateNotice.checkUpdate, onDownload: updateNotice.downloadUpdate, busy: updateNotice.updateBusy, downloadBusy: updateNotice.downloadBusy }),
            h('div', { className: 'cdv-disabled', 'data-testid': 'session-paused' },
              h('div', { className: 'cdv-disabled-icon' }, h(Icon, { name: 'pause', size: 22 })),
              h('div', { className: 'cdv-disabled-title' }, '当前会话已暂时关闭共驾台'),
              h('div', { className: 'cdv-disabled-desc' }, '原生输入框与已有任务继续由 DSH 管理。暂停期间，本会话不再同步输入、不再注入共驾台简报，也不再派发新的任务；全局设置、已有简报、队列和历史都会保留。随时点击「恢复共驾台」即可继续。'),
              h('button', { type: 'button', className: 'cdv-resume-btn', 'data-testid': 'session-paused-resume', disabled: quickBusy, onClick: () => toggleSession(false) }, h(Icon, { name: 'retry', size: 13 }), '恢复共驾台'),
              h('div', { className: 'cdv-disabled-note' }, '此按钮只影响当前会话，不会更改设置页的全局启用开关。'),
            ),
            h('footer', { className: 'cdv-foot' }, h(Icon, { name: 'lock', size: 12 }), h('span', null, '暂时关闭 ≠ 取消 DSH 正在执行的模型或工具')),
          ),
        );
      }
      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h('section',
          { className: 'cdv-page', 'data-visible': visible ? 'true' : 'false', 'data-compact': compact ? 'true' : 'false', 'aria-label': '共驾台' },
        h(
          'header',
          { className: 'cdv-head' },
          h('div', { className: 'cdv-logo' }, h(Wheel, { size: 20 })),
          h(
            'div',
            { className: 'cdv-titles' },
            h('div', { className: 'cdv-title' }, '共驾台'),
            h('div', { className: 'cdv-sub', title: view ? view.workspace : '' }, view ? (compact ? '说需求，其余交给主会话 · 只在该你决定时提问' : `工作区 · ${label}`) : '人机共驾 · 共享共识与决策'),
          ),
          view && h('button', { type: 'button', className: 'cdv-head-toggle', 'data-state': 'on', 'data-testid': 'sidebar-quick-toggle', disabled: quickBusy || busy === 'session_paused', onClick: () => toggleSession(true), title: '暂时关闭当前会话的共驾台；不改全局设置，点击即可恢复' }, h(Icon, { name: 'pause', size: 12 }), quickBusy ? '正在暂停…' : '暂时关闭'),
        ),
        h(UpdateNotice, { update: updateNotice.update, onCheck: updateNotice.checkUpdate, onDownload: updateNotice.downloadUpdate, busy: updateNotice.updateBusy, downloadBusy: updateNotice.downloadBusy }),
        h(
          'div',
          { className: 'cdv-tabs', role: 'tablist', 'aria-label': '共驾台视图' },
          h('button', { ref: tabRefs.flow, id: `${idBase}-tab-flow`, type: 'button', role: 'tab', 'aria-selected': tab === 'flow', 'aria-controls': `${idBase}-tabpanel`, tabIndex: tab === 'flow' ? 0 : -1, className: 'cdv-tab', 'data-active': tab === 'flow' ? 'true' : undefined, 'data-testid': 'tab-flow', onClick: () => switchTab('flow'), onKeyDown: onTabKeyDown }, '任务台', inputReviewCount > 0 && h('span', { className: 'cdv-tab-count', 'data-testid': 'tab-flow-count', 'aria-label': `${inputReviewCount} 条消息与当前计划不符，需要确认` }, inputReviewCount > 99 ? '99+' : inputReviewCount)),
          showAdvancedTabs && h(React.Fragment, null,
          h('button', { ref: tabRefs.progress, id: `${idBase}-tab-progress`, type: 'button', role: 'tab', 'aria-selected': tab === 'progress', 'aria-controls': `${idBase}-tabpanel`, tabIndex: tab === 'progress' ? 0 : -1, className: 'cdv-tab', 'data-active': tab === 'progress' ? 'true' : undefined, 'data-testid': 'tab-progress', onClick: () => switchTab('progress'), onKeyDown: onTabKeyDown }, '任务进度', progressReviewCount > 0 && h('span', { className: 'cdv-tab-count', 'data-testid': 'tab-progress-count', 'aria-label': `${progressReviewCount} 步待用户核对` }, progressReviewCount > 99 ? '99+' : progressReviewCount)),
          h('button', { ref: tabRefs.design, id: `${idBase}-tab-design`, type: 'button', role: 'tab', 'aria-selected': tab === 'design', 'aria-controls': `${idBase}-tabpanel`, tabIndex: tab === 'design' ? 0 : -1, className: 'cdv-tab', 'data-active': tab === 'design' ? 'true' : undefined, 'data-testid': 'tab-design', onClick: () => switchTab('design'), onKeyDown: onTabKeyDown }, '活设计', view && view.design && view.design.currentId ? h('span', { className: 'cdv-hint', style: { marginLeft: '4px' } }, view.design.currentId.replace('spec-', '')) : null),
          h('button', { ref: tabRefs.brief, id: `${idBase}-tab-brief`, type: 'button', role: 'tab', 'aria-selected': tab === 'brief', 'aria-controls': `${idBase}-tabpanel`, tabIndex: tab === 'brief' ? 0 : -1, className: 'cdv-tab', 'data-active': tab === 'brief' ? 'true' : undefined, 'data-testid': 'tab-brief', onClick: () => switchTab('brief'), onKeyDown: onTabKeyDown }, '共享简报'),
          h(
            'button',
            { ref: tabRefs.inbox, id: `${idBase}-tab-inbox`, type: 'button', role: 'tab', 'aria-selected': tab === 'inbox', 'aria-controls': `${idBase}-tabpanel`, tabIndex: tab === 'inbox' ? 0 : -1, className: 'cdv-tab', 'data-active': tab === 'inbox' ? 'true' : undefined, 'data-testid': 'tab-inbox', onClick: () => switchTab('inbox'), onKeyDown: onTabKeyDown },
            '决策收件箱',
            openCount > 0 && h('span', { className: 'cdv-tab-count' }, openCount),
          ),
        ),
          h('button', { type: 'button', className: 'cdv-tab cdv-tab-more', 'data-testid': 'tabs-more-toggle', 'aria-expanded': showAdvancedTabs ? 'true' : 'false', title: showAdvancedTabs ? '收起技术记录页签，回到简洁任务台' : '展开进度、活设计、共享简报和决策收件箱', onClick: toggleAdvancedTabs }, showAdvancedTabs ? '收起高级' : '更多', !showAdvancedTabs && progressReviewCount > 0 && h('span', { className: 'cdv-tab-count', 'data-testid': 'tabs-more-count', 'aria-label': `${progressReviewCount} 步待你核对` }, progressReviewCount > 99 ? '99+' : progressReviewCount)),
        ),
        view && isMain && inputReviewCount > 0 && tab !== 'flow' && h('button', {
          type: 'button', className: 'cdv-review-jump', 'data-testid': 'input-review-jump', onClick: focusInputReviews,
          title: '有消息与当前计划不符；原话已发送，点击定位到确认卡',
        }, h(Icon, { name: 'alert', size: 13 }), h('span', null, `计划待确认 · ${inputReviewCount} 条消息`), h('span', { style: { marginLeft: 'auto' } }, '去确认 →')),
        view && !isMain && h(
          'div',
          { className: 'cdv-banner cdv-banner-warn', role: 'status', 'data-testid': 'primary-readonly', style: { margin: '10px 18px 0' } },
          h(Icon, { name: 'alert', size: 13 }),
          h('span', { className: 'cdv-grow' }, readOnlyText),
          identity.role === 'readonly' && h('button', { type: 'button', className: 'cdv-btn cdv-btn-ghost', disabled: busy === 'claim_primary', onClick: claimPrimary, 'data-testid': 'claim-primary' }, busy === 'claim_primary' ? '正在切换…' : '接管为主会话'),
        ),
        (error || (view && view.warning)) &&
          h(
            'div',
            { className: 'cdv-alerts' },
            error &&
              h(
                'div',
                { className: 'cdv-banner cdv-banner-bad', role: 'alert', 'data-auto-reconnect': 'true' },
                h(Icon, { name: 'alert', size: 13 }),
                h('span', { className: 'cdv-grow' }, view ? `刷新失败，正在自动重连：${error}` : error),
                h('button', { type: 'button', 'data-testid': 'sidebar-retry', 'data-retrying': retrying ? 'true' : 'false', disabled: retrying, onClick: retryNow }, retrying ? '正在重试…' : '立即重试'),
              ),
            view &&
              view.warning &&
              h('div', { className: 'cdv-banner cdv-banner-warn', role: 'alert' }, h(Icon, { name: 'alert', size: 13 }), h('span', { className: 'cdv-grow' }, view.warning)),
          ),
        view && !(view.design && view.design.currentId) && h('div', { className: 'cdv-banner cdv-banner-info', 'data-testid': 'new-session-advice', style: { margin: '10px 16px 0' } },
          h(Icon, { name: 'info', size: 13 }),
          h('span', { className: 'cdv-grow' }, '使用建议：最好为共驾台新开一个会话。已有会话中途启用时，旧对话中尚未纳入的历史需求不会被补读；从新会话开始可以更完整地理解目标。'),
        ),
        h(
          'div',
          { className: 'cdv-body', role: 'tabpanel', id: `${idBase}-tabpanel`, 'aria-labelledby': `${idBase}-tab-${tab}`, tabIndex: 0 },
          !view && !error && h('div', { className: 'cdv-empty' }, h('div', { className: 'cdv-empty-desc' }, '正在读取当前工作区的简报…')),
          !view && error && h('div', { className: 'cdv-empty', 'data-auto-reconnect': 'true' }, h('div', { className: 'cdv-empty-icon' }, h(Icon, { name: 'alert', size: 20 })), h('div', { className: 'cdv-empty-title' }, '正在自动重连共驾台'), h('div', { className: 'cdv-empty-desc' }, `服务可能正在重启或响应超时，插件会自动重试，也可以立即重试。已保存的内容不会丢失。${error ? `（${error}）` : ''}`), h('button', { type: 'button', className: 'cdv-btn cdv-btn-primary', disabled: retrying, 'data-testid': 'sidebar-retry-empty', onClick: retryNow }, retrying ? '正在重试…' : '立即重试')),
          view && (() => {
            const tabViews = [
              tab === 'flow' && h(FlowTab, { key: sessionId, view, sessionId, busy, mutate, flash, setFlash, draft, setDraft, refresh, compact, onCompact: setCompact, openSession: props.openSession }),
              tab === 'progress' && h(ProgressTab, { key: sessionId, view, sessionId, busy, mutate, setFlash, readOnly: !isMain }),
              tab === 'design' && h(DesignTab, { key: sessionId, view, sessionId, busy, mutate, setFlash }),
              tab === 'brief' && h(BriefTab, { key: sessionId, view, sessionId, busy, mutate, setFlash }),
              tab === 'inbox' && h(InboxTab, { key: sessionId, view, sessionId, busy, mutate, setFlash }),
            ];
            // Defense in depth: the host rejects non-primary writes, and a
            // read-only tab also never renders clickable edit/answer controls.
            return isMain ? tabViews : h('div', { className: 'cdv-readonly-content', 'data-testid': 'readonly-content' }, tabViews);
          })(),
        ),
        h(Flash, { flash, onDismiss: () => setFlash(null) }),
        h('footer', { className: 'cdv-foot' }, h(Icon, { name: 'lock', size: 12 }), h('span', null, '仅当前工作区可见 · 与其他工作区完全隔离'))),
      );
    }

    // Composer shortcut: a compact launcher + pending badge for the SAME native
    // right-sidebar page. It no longer mounts a floating panel of its own.
    function EntryButton({ sessionId, open, useInput, inputActions }) {
      const { view, error, busy, mutate, refresh } = useCodriveData(sessionId, 5000);
      const nativeDraft = typeof useInput === 'function' ? useInput((state) => (state && typeof state.draft === 'string' ? state.draft : '')) : '';
      const nativePhase = typeof useInput === 'function' ? useInput((state) => (state && typeof state.phase === 'string' ? state.phase : 'plain')) : 'plain';
      const nativeIdle = nativePhase === 'plain' || nativePhase === 'idle';
      const buttonRef = useRef(null);
      const [toggleBusy, setToggleBusy] = useState(false);
      const [entryRetrying, setEntryRetrying] = useState(false);
      const globalEnabled = Boolean(view && view.enabled === true);
      const paused = Boolean(view && view.paused);
      // Effective participation: global switch ON and this session not paused.
      // Pausing here is /not/ the same as writing settings.enabled=false.
      const enabled = globalEnabled && !paused;
      const isMain = Boolean(view && view.identity && view.identity.role === 'main');
      // 发送由 DSH 原生输入框负责。共驾台不再拦截 Enter、预审或改写原话；
      // 消息进入会话后，服务端再异步检查它是否改变了已有计划。
      useEffect(() => {
        if (!sessionId) return undefined;
        LAST_SESSION.id = sessionId;
        const row = syncFor(sessionId);
        row.enabled = enabled;
        if (!enabled) { row.lastSource = ''; return undefined; }
        row.actions = inputActions || row.actions;
        fromNative(sessionId, nativeDraft, inputActions);
        return undefined;
      }, [sessionId, nativeDraft, enabled, inputActions]);
      useEffect(() => {
        if (!sessionId || !globalEnabled || !isMain) return undefined;
        const onPauseKey = (event) => {
          if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || String(event.key).toLowerCase() !== 'p') return;
          event.preventDefault();
          event.stopImmediatePropagation();
          if (toggleBusy) return;
          mutate('set_session_paused', { paused: !paused }, 'session_paused');
        };
        window.addEventListener('keydown', onPauseKey, true);
        return () => window.removeEventListener('keydown', onPauseKey, true);
      }, [sessionId, globalEnabled, isMain, paused, toggleBusy, mutate]);
      const retryEntry = async () => {
        if (entryRetrying) return;
        setEntryRetrying(true);
        try { await refresh(); } finally { setEntryRetrying(false); }
      };
      if (!sessionId) return null;
      // A failed first state read used to unmount the launcher itself, leaving
      // the "retry" text in the page without any way to get back in. Keep an
      // actionable entry while the sidebar says it cannot connect.
      if (!view && error) {
        return h(React.Fragment, null, h('style', null, CSS), h('div', { className: 'cdv-entry-group', 'data-state': 'error', 'data-auto-reconnect': 'true', 'data-testid': 'codrive-entry-error' },
          h('button', {
            type: 'button', className: 'cdv-entry-btn', 'data-testid': 'codrive-entry-retry', 'data-retrying': entryRetrying ? 'true' : 'false',
            disabled: entryRetrying, title: `${error || '暂时无法连接共驾台'}；插件正在自动重连`, 'aria-label': `${error || '暂时无法连接共驾台'}；插件正在自动重连`, onClick: retryEntry,
          }, h(Icon, { name: 'retry', size: 12 }), h('span', null, entryRetrying ? '正在重试…' : '共驾台 · 自动重连中')),
        ));
      }
      if (!view) return null;
      // Only the primary session can act. Workers and read-only siblings get
      // a zeroed projection, so they never see a badge with no card to clear.
      const attention = attentionOf(view, isMain);
      const openCount = attention.byKind.questions;
      const inputReviewCount = attention.byKind.inputReviews;
      const progressReviewCount = attention.byKind.progressSteps;
      const attentionCount = attention.total;
      const toggle = async () => {
        if (toggleBusy) return;
        setToggleBusy(true);
        try {
          if (!globalEnabled) {
            await call(sessionId, 'set_settings', { enabled: true });
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('codrive:settings', { detail: { enabled: true, paused: false } }));
          }
          // Both resume and enable leave this one session unpaused. Active ->
          // pause touches only the host's in-memory per-session pause set.
          await mutate('set_session_paused', { paused: enabled }, 'session_paused');
        } catch (e) {
          await refresh();
        } finally {
          setToggleBusy(false);
        }
      };
      const quickLabel = !globalEnabled ? '开启共驾台' : (paused ? '恢复共驾台' : '暂时关闭');
      const quickTitle = !globalEnabled ? '共驾台已全局停用：点击重新启用' : (paused ? '恢复当前会话的共驾台；已有设置、任务与历史保留' : '暂时关闭当前会话的共驾台；全局设置不变，可随时恢复');
      const quick = h('button', {
        type: 'button', className: 'cdv-entry-btn cdv-quick-btn', 'data-state': !globalEnabled ? 'off' : (paused ? 'paused' : 'on'), 'data-testid': 'codrive-quick-toggle', disabled: toggleBusy || busy === 'session_paused', title: quickTitle, 'aria-label': quickTitle, 'aria-pressed': enabled, onClick: toggle,
      }, h(Icon, { name: enabled ? 'pause' : 'retry', size: 12 }), h('span', null, toggleBusy ? '请稍候…' : quickLabel));
      if (!enabled) {
        return h(React.Fragment, null, h('style', null, CSS), h('div', { className: 'cdv-entry-group', 'data-state': paused ? 'paused' : 'off' }, quick));
      }
      const attentionNeeds = [];
      if (openCount) attentionNeeds.push(`${openCount} 个问题`);
      if (inputReviewCount) attentionNeeds.push(`${inputReviewCount} 条消息与当前计划不符，需要确认`);
      if (progressReviewCount) attentionNeeds.push(`${progressReviewCount} 步任务进度`);
      const title = attentionCount > 0 ? `在右侧栏打开共驾台：${attentionNeeds.join('、')}需要你看一眼` : '在右侧栏打开共驾台：当前工作区的共享简报与决策收件箱';
      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h('div', { className: 'cdv-entry-group', 'data-state': 'on' },
          h(
            'button',
            { ref: buttonRef, type: 'button', className: 'cdv-entry-btn', title, 'aria-label': title, 'data-testid': 'codrive-entry', 'data-open-count': String(openCount), 'data-input-review-count': String(inputReviewCount), 'data-progress-review-count': String(progressReviewCount), onClick: () => {
              if (attentionCount > 0 && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('codrive:focus-attention', { detail: { sessionId, tab: inputReviewCount > 0 ? 'flow' : (progressReviewCount > 0 ? 'progress' : 'inbox') } }));
              }
              if (typeof open === 'function') open(sessionId);
            } },
            h(Wheel, { size: 13 }),
            h('span', null, '共驾台'),
            attentionCount > 0 && h('span', { className: 'cdv-badge', 'data-testid': 'codrive-attention-badge', 'aria-label': `${attentionCount} 项待处理` }, attentionCount > 99 ? '99+' : attentionCount),
          ),
          inputReviewCount > 0 && h('button', {
            type: 'button', className: 'cdv-entry-conflict', 'data-testid': 'codrive-entry-conflict',
            title: `${inputReviewCount} 条消息与当前计划不符；原话已发送，点击打开共驾台确认。`,
            onClick: () => {
              if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('codrive:focus-attention', { detail: { sessionId, tab: 'flow' } }));
              }
              if (typeof open === 'function') open(sessionId);
            },
          }, h(Icon, { name: 'alert', size: 12 }), h('span', null, `计划待确认 · ${inputReviewCount} 条消息`)),
          quick,
        ),
      );
    }

    // Dedicated native settings section. It deliberately only talks to the
    // co-drive RPC: enable/disable is global, while decision policy and the
    // optional folder override always target the most recently opened session.
    function SettingsSection() {
      const [sessionId, setSessionId] = useState(LAST_SESSION.id || '');
      const [settings, setSettings] = useState(null);
      const [error, setError] = useState('');
      const [flash, setFlash] = useState(null);
      const [busy, setBusy] = useState('');
      const [overrideText, setOverrideText] = useState('');
      const [dictionaryTerm, setDictionaryTerm] = useState('');
      const [workerRouteDraft, setWorkerRouteDraft] = useState({ provider: '', model: '', maxTokens: '', effort: '', budget: '' });
      const [reviewRouteDraft, setReviewRouteDraft] = useState({ provider: '', model: '', maxTokens: '', effort: '' });
      const [budgetDraft, setBudgetDraft] = useState({ briefChars: '', specChars: '', historyChars: '', historyItems: '', laneListChars: '', transcriptReadKB: '' });
      const [confirmAuto, setConfirmAuto] = useState(false);
      const dirty = useRef(false);
      const routeDirty = useRef(false);
      const reviewDirty = useRef(false);
      const budgetDirty = useRef(false);
      const { update, updateBusy, downloadBusy, checkUpdate, downloadUpdate } = useUpdateStatus();
      const workerDraftFrom = (s) => {
        const route = s && s.workerRoute;
        const defaults = s && s.workerDefaults;
        const maxTokens = defaults && defaults.maxTokens !== undefined ? defaults.maxTokens
          : route && route.maxTokens !== undefined ? route.maxTokens : '';
        const effort = (defaults && defaults.effort) || (route && route.effort) || '';
        return {
          provider: (route && route.provider) || '',
          model: (route && route.model) || '',
          maxTokens: maxTokens === '' ? '' : String(maxTokens),
          effort,
          budget: s && s.workerTokenBudget !== undefined ? String(s.workerTokenBudget) : '',
        };
      };
      const reviewDraftFrom = (s) => {
        const route = s && s.reviewRoute;
        return {
          provider: (route && route.provider) || '',
          model: (route && route.model) || '',
          maxTokens: route && route.maxTokens !== undefined ? String(route.maxTokens) : '',
          effort: (route && route.effort) || '',
        };
      };
      const budgetDraftFrom = (s) => {
        const b = s && s.contextBudget;
        if (!b) return { briefChars: '', specChars: '', historyChars: '', historyItems: '', laneListChars: '', transcriptReadKB: '' };
        return {
          briefChars: String(b.briefChars),
          specChars: String(b.specChars),
          historyChars: String(b.historyChars),
          historyItems: String(b.historyItems),
          laneListChars: String(b.laneListChars),
          transcriptReadKB: String(Math.round(b.transcriptReadBytes / 1024)),
        };
      };
      const refresh = useCallback(async () => {
        const id = LAST_SESSION.id || '';
        setSessionId(id);
        try {
          const data = await call(id, 'settings');
          setSettings((prev) => (prev && JSON.stringify(prev) === JSON.stringify(data.settings) ? prev : data.settings));
          setError('');
          const workspace = data.settings && data.settings.workspace;
          if (!dirty.current) setOverrideText((workspace && workspace.override) || '');
          if (!routeDirty.current) setWorkerRouteDraft(workerDraftFrom(data.settings));
          if (!reviewDirty.current) setReviewRouteDraft(reviewDraftFrom(data.settings));
          if (!budgetDirty.current) setBudgetDraft(budgetDraftFrom(data.settings));
        } catch (e) {
          setError((e && e.message) || String(e));
        }
      }, []);
      useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 4000);
        return () => clearInterval(timer);
      }, [refresh]);
      const toggleEnabled = async (next) => {
        setBusy('enabled');
        setFlash(null);
        try {
          const data = await call(LAST_SESSION.id || '', 'set_settings', { enabled: next });
          setSettings(data.settings);
          setFlash({ tone: next ? 'ok' : 'gray', text: next ? '已启用：输入框与侧边共驾台将实时同步；子 Agent 按任务切片参与协作。' : '已停用：输入框、侧边页面与工具均不再调用共驾台；历史记录仍然保留。' });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          }
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const choosePolicy = async (mode, confirmed) => {
        if (!sessionId) {
          setError('尚未定位到活动会话。请先在任意会话中打开共驾台，再回到此页调整决策偏好。');
          return;
        }
        setBusy('policy');
        setFlash(null);
        try {
          await call(sessionId, 'set_policy', { mode, confirm: confirmed === true });
          setConfirmAuto(false);
          setFlash({ tone: 'ok', text: mode === 'auto' ? '已启用自动处理：需要用户确认且附带推荐方案的请求将按推荐继续；无推荐或其他请求仍留在收件箱等待。' : '已恢复为先询问：只有需要用户决定的事项才进入收件箱等待确认。' });
          await refresh();
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const chooseEventLimit = async (value) => {
        const n = Number(value);
        if (![10, 20, 30, 50].includes(n) || (settings && settings.eventLimit === n)) return;
        setBusy('eventLimit');
        setFlash(null);
        try {
          const data = await call(sessionId, 'set_settings', { eventLimit: n });
          setSettings(data.settings);
          setFlash({ tone: 'ok', text: `最近动态将显示最新 ${n} 条：已立即生效，下次打开共驾台仍沿用；历史记录不会被删除，可在 ${settings && settings.eventLimits ? settings.eventLimits.join(' / ') : '10 / 20 / 30 / 50'} 档位间随时调整。` });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          }
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const chooseUpdateInterval = async (value) => {
        const n = Number(value);
        if (!settings || !Array.isArray(settings.updateCheckOptions) || !settings.updateCheckOptions.some((o) => Number(o.minutes) === n) || Number(settings.updateCheckMinutes) === n) return;
        setBusy('updateInterval');
        setFlash(null);
        try {
          const data = await call(LAST_SESSION.id || sessionId || '', 'set_settings', { updateCheckMinutes: n });
          setSettings(data.settings);
          const label = ((data.settings.updateCheckOptions || []).find((o) => Number(o.minutes) === n) || {}).label || `每 ${n} 分钟`;
          setFlash({ tone: 'ok', text: `自动检查更新已改为「${label}」：已立即生效，后台定时器按新间隔重新计时，下次打开仍沿用。` });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          }
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const saveStrategyPatch = async (patch, message) => {
        if (busy) return;
        setBusy('strategy');
        setFlash(null);
        try {
          const data = await call(LAST_SESSION.id || sessionId || '', 'set_settings', patch);
          setSettings(data.settings);
          routeDirty.current = false;
          reviewDirty.current = false;
          budgetDirty.current = false;
          setWorkerRouteDraft(workerDraftFrom(data.settings));
          setReviewRouteDraft(reviewDraftFrom(data.settings));
          setBudgetDraft(budgetDraftFrom(data.settings));
          setFlash({ tone: 'ok', text: message });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          }
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const submitWorkerRoute = async () => {
        const provider = workerRouteDraft.provider.trim();
        const model = workerRouteDraft.model.trim();
        const effort = workerRouteDraft.effort.trim();
        const rawMax = String(workerRouteDraft.maxTokens || '').trim();
        const rawBudget = String(workerRouteDraft.budget || '').trim();
        if ((provider && !model) || (!provider && model)) {
          setFlash({ tone: 'bad', text: 'provider 与 model 需同时填写，或同时留空以沿用主会话。' });
          return;
        }
        let maxTokens;
        if (rawMax) {
          const n = Number(rawMax);
          if (!Number.isInteger(n) || n < 1 || n > 2000000) {
            setFlash({ tone: 'bad', text: 'maxTokens 必须是 1–2000000 的整数，或留空。' });
            return;
          }
          maxTokens = n;
        }
        let budget = 0;
        if (rawBudget) {
          const n = Number(rawBudget);
          if (!Number.isInteger(n) || n < 0 || n > 50000000) {
            setFlash({ tone: 'bad', text: '单任务 Token 预算必须是 0–50000000 的整数（0 表示关闭）。' });
            return;
          }
          budget = n;
        }
        const defaults = { ...(maxTokens !== undefined ? { maxTokens } : {}), ...(effort ? { effort } : {}) };
        await saveStrategyPatch({
          workerRoute: { provider, model },
          workerDefaults: Object.keys(defaults).length ? defaults : null,
          workerTokenBudget: budget,
        }, '已保存员工路由与预算设置：新派发的员工生效；复用原员工沿用其原会话与路由。');
      };
      const submitReviewRoute = async () => {
        const provider = reviewRouteDraft.provider.trim();
        const model = reviewRouteDraft.model.trim();
        const effort = reviewRouteDraft.effort.trim();
        const rawMax = String(reviewRouteDraft.maxTokens || '').trim();
        if ((provider && !model) || (!provider && model)) {
          setFlash({ tone: 'bad', text: '复审 provider 与 model 需同时填写，或同时留空沿用当前对话模型。' });
          return;
        }
        let maxTokens;
        if (rawMax) {
          const n = Number(rawMax);
          if (!Number.isInteger(n) || n < 1 || n > 2000000) {
            setFlash({ tone: 'bad', text: '复审 maxTokens 必须是 1–2000000 的整数，或留空。' });
            return;
          }
          maxTokens = n;
        }
        const route = { provider, model, ...(effort ? { effort } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}) };
        const custom = Boolean(provider || effort || maxTokens !== undefined);
        await saveStrategyPatch({ reviewRoute: custom ? route : null }, custom
          ? '已保存计划复审路由：后台复审将单独使用该模型/参数。'
          : '已清除复审路由：后台复审重新沿用当前对话模型。');
      };
      const submitContextBudget = async () => {
        const defaults = { briefChars: 4500, specChars: 5000, historyChars: 5000, historyItems: 8, laneListChars: 4000, evidenceChars: 1200, workerPromptChars: 4000, transcriptReadBytes: 524288, reviewDedupWindowMs: 120000, reviewDebounceMs: 300, reviewFailureBackoffMs: 30000, integrationCooldownMs: 60000 };
        const base = (settings && settings.contextBudget) || defaults;
        const parse = (value, min, max, label, fallback) => {
          const text = String(value ?? '').trim();
          if (!text) return fallback;
          const n = Number(text);
          if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} 需为 ${min}–${max} 的整数`);
          return n;
        };
        try {
          const kb = parse(budgetDraft.transcriptReadKB, 4, 8192, '转录读取上限(KB)', Math.round((base.transcriptReadBytes || 524288) / 1024));
          const payload = {
            ...base,
            briefChars: parse(budgetDraft.briefChars, 500, 50000, '简报预算', base.briefChars),
            specChars: parse(budgetDraft.specChars, 500, 50000, '活设计预算', base.specChars),
            historyChars: parse(budgetDraft.historyChars, 500, 50000, '历史预算', base.historyChars),
            historyItems: parse(budgetDraft.historyItems, 1, 100, '历史条数', base.historyItems),
            laneListChars: parse(budgetDraft.laneListChars, 500, 50000, '任务列表预算', base.laneListChars),
            transcriptReadBytes: kb * 1024,
          };
          await saveStrategyPatch({ contextBudget: payload }, '已保存上下文预算：后续注入与工具输出即时按新窗口裁剪。');
        } catch (error) {
          setFlash({ tone: 'bad', text: (error && error.message) || String(error) });
        }
      };
      const applyOverride = async (folder) => {
        if (!sessionId) return;
        setBusy('workspace');
        setFlash(null);
        try {
          const data = await call(sessionId, 'set_workspace_override', { folder });
          setSettings(data.settings);
          dirty.current = false;
          setOverrideText((data.settings.workspace && data.settings.workspace.override) || '');
          setFlash({ tone: folder === null ? 'ok' : 'amber', text: folder === null ? '已恢复为自动跟随当前会话的文件夹。' : '已为此会话指定文件夹。通常不建议手动修改；若选错文件夹，不同项目可能共用同一份简报。' });
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const saveDictionary = async (next, message) => {
        if (busy) return;
        setBusy('dictionary');
        setFlash(null);
        try {
          const data = await call(LAST_SESSION.id || sessionId || '', 'set_settings', { userDictionary: next });
          setSettings(data.settings);
          setFlash({ tone: 'ok', text: message });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('codrive:settings', { detail: data.settings }));
          }
        } catch (e) {
          setError((e && e.message) || String(e));
        } finally {
          setBusy('');
        }
      };
      const addDictionaryWord = async (rawTerm) => {
        const word = String(rawTerm || '').trim();
        const words = settings && Array.isArray(settings.userDictionary) ? settings.userDictionary : [];
        const maxWords = (settings && settings.userDictionaryMax) || 100;
        const maxLength = (settings && settings.userDictionaryTermMax) || 40;
        if (!word) return;
        if (word.length > maxLength) { setFlash({ tone: 'bad', text: `词语太长：最多 ${maxLength} 个字符。` }); return; }
        if (words.some((item) => item.toLocaleLowerCase() === word.toLocaleLowerCase())) { setFlash({ tone: 'info', text: `“${word}” 已在用户词典中。` }); return; }
        if (words.length >= maxWords) { setFlash({ tone: 'bad', text: `用户词典最多 ${maxWords} 个词；请先移除不再需要的词。` }); return; }
        await saveDictionary([...words, word], `已把“${word}”加入用户词典：只影响后续模型预审的纠错建议，不会自动替换输入。`);
        setDictionaryTerm('');
      };
      if (!settings && !error) return h('div', { className: 'cdv-settings', 'data-testid': 'settings-loading' }, '正在读取共驾台设置…');
      const enabled = Boolean(settings && settings.enabled);
      const paused = Boolean(settings && settings.paused);
      const workspace = settings && settings.workspace;
      const mode = settings && settings.policy ? settings.policy.mode : null;
      const workerRoute = settings && settings.workerRoute ? settings.workerRoute : null;
      const reviewRoute = settings && settings.reviewRoute ? settings.reviewRoute : null;
      const workerDefaults = settings && settings.workerDefaults ? settings.workerDefaults : null;
      const economyMode = Boolean(settings && settings.economyMode);
      const planReviewMode = (settings && settings.planReviewMode) || 'changes';
      const routingPromptMode = (settings && settings.routingPromptMode) || 'compact';
      const workerBriefingMode = (settings && settings.workerBriefingMode) || 'compact';
      const integrationMode = (settings && settings.integrationMode) || 'on_demand';
      const workerTokenBudget = settings && settings.workerTokenBudget !== undefined ? settings.workerTokenBudget : 200000;
      const contextBudget = settings && settings.contextBudget ? settings.contextBudget : null;
      const updateStatus = (update && update.status) || 'checking';
      const currentVersion = (update && update.currentVersion) || '';
      const latestVersion = (update && update.latestVersion) || '';
      const updateDownload = update && update.download;
      const updateInstalled = Boolean(updateDownload && updateDownload.ok && updateDownload.installed);
      const updateTone = updateInstalled ? 'green' : (updateStatus === 'available' ? 'amber' : (updateStatus === 'unavailable' ? 'red' : 'green'));
      const updateBadge = updateInstalled ? '已安装，待重启' : ({ checking: '检查中', available: '发现新版本', current: '已是最新', ahead: '本地版本更新', unavailable: '暂时不可用' }[updateStatus] || '检查中');
      const updateText = updateStatus === 'available'
        ? updateInstalled
          ? `共驾台 v${updateDownload.version} 已下载并安装到本机。请重启 DSH 使新版本生效。`
          : updateDownload && updateDownload.ok
            ? `共驾台 v${updateDownload.version} 已下载，但未自动覆盖本地文件：${updateDownload.reason || '请手动处理。'}`
            : updateDownload && !updateDownload.ok
              ? `下载更新失败：${updateDownload.error || '请稍后重试。'}`
              : `发现新版本 v${latestVersion}（当前 v${currentVersion}）。点击「下载更新」即可直接下载；若本机有未提交改动，会保留下载包而不覆盖文件。`
        : updateStatus === 'current'
          ? `已是最新版本 v${currentVersion}。`
          : updateStatus === 'ahead'
            ? `当前运行 v${currentVersion}，高于仓库版本 v${latestVersion}（本地开发版或预发布版）。`
            : updateStatus === 'unavailable'
              ? `暂时无法检查更新${update && update.error ? `：${update.error}` : ''}${currentVersion ? `（当前 v${currentVersion}）` : ''}。`
              : '正在向 GitHub 仓库检查新版本…';
      const updateRepo = (update && update.repoUrl) || 'https://github.com/Read-More-Books/dsh-codrive';
      const updateRelease = (update && update.releaseUrl) || updateRepo;
      const updateOptions = (settings && settings.updateCheckOptions) || [];
      const updateInterval = (settings && settings.updateCheckMinutes) || 360;
      const updateIntervalLabel = (updateOptions.find((o) => Number(o.minutes) === Number(updateInterval)) || {}).label || `每 ${updateInterval} 分钟`;
      return h('div', { className: 'cdv-settings', 'data-testid': 'codrive-settings', 'data-enabled': enabled ? 'true' : 'false' },
        error ? h('div', { className: 'cdv-settings-warning', role: 'alert' }, error) : null,
        flash ? h('div', { className: 'cdv-settings-ok', role: 'status', 'data-tone': flash.tone }, flash.text) : null,
        updateStatus === 'available' && h('div', { className: 'cdv-settings-warning cdv-update-reminder', role: 'status', 'aria-live': 'polite', 'data-testid': 'settings-update-reminder' },
          h('div', null, h('b', null, updateInstalled ? `共驾台 v${latestVersion} 已安装` : `发现共驾台新版本 v${latestVersion}`), updateInstalled ? '，重启 DSH 后生效。' : `（当前 v${currentVersion}）。可直接下载更新。`),
          h('div', { className: 'cdv-settings-row' },
            !updateInstalled ? h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'green', 'data-testid': 'settings-update-reminder-download', disabled: updateBusy || downloadBusy, onClick: () => downloadUpdate() }, downloadBusy ? '正在下载并安装…' : updateDownload && !updateDownload.ok ? '重试下载' : '下载更新') : null,
            h('a', { className: 'cdv-settings-btn', 'data-tone': 'amber', 'data-testid': 'settings-update-reminder-release', href: updateRelease, target: '_blank', rel: 'noopener noreferrer' }, '查看新版'),
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-update-reminder-check', disabled: updateBusy || downloadBusy, onClick: () => checkUpdate(true) }, updateBusy ? '正在检查…' : '重新检查'),
          ),
        ),
        h('div', { className: 'cdv-settings-advice', 'data-testid': 'settings-new-session-advice' },
          h(Icon, { name: 'info', size: 15 }),
          h('div', null, h('b', null, '使用建议：先新建会话，再启用共驾台。'), h('span', null, '共驾台从当前会话的第一句原话开始建立活设计。已有很长历史的会话，其早期意图可能尚未纳入共驾台；中途启用只会从之后的新输入开始协作，不会补读旧对话。')),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': enabled ? 'green' : 'gray' },
          h('div', { className: 'cdv-settings-title' }, h(Icon, { name: enabled ? 'check' : 'pause', size: 15 }), '全局启用共驾台', h('span', { className: 'cdv-settings-badge', 'data-tone': enabled ? 'green' : 'gray' }, enabled ? '已启用' : '已停用'), paused ? h('span', { className: 'cdv-settings-badge', 'data-tone': 'amber' }, '当前会话暂时关闭') : null),
          h('div', { className: 'cdv-settings-desc' }, '全局启用时：输入框与侧边共驾台共用同一份草稿并实时同步；提交后由唯一主会话理解完整需求、维护活设计并协调执行子会话。全局停用时：原生输入保持不变，不显示主入口、不拦截提交、不注入上下文、不调用或派发共驾台任务；已有记录保留。各会话还可在输入框旁或侧栏页眉单独「暂时关闭」，不会改动此全局开关。'),
          h('div', { className: 'cdv-settings-row' },
            h('button', { type: 'button', className: 'cdv-switch', role: 'switch', 'aria-checked': enabled ? 'true' : 'false', 'aria-label': '启用共驾台', 'data-testid': 'settings-enabled', disabled: busy === 'enabled', onClick: () => toggleEnabled(!enabled) }),
            h('span', { className: 'cdv-settings-muted' }, busy === 'enabled' ? '正在保存…' : (enabled ? '已全局开启。可在此停用，或在任意会话的输入框旁／侧栏页眉单独暂时关闭该会话。' : '尚未参与任何会话。开启后建议先新建一个会话；不会更改 DSH 自身的完全权限、审批或沙箱设置。')),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': mode === 'auto' ? 'green' : 'blue' },
          h('div', { className: 'cdv-settings-title' }, '决策方式', mode ? h('span', { className: 'cdv-settings-badge', 'data-tone': mode === 'auto' ? 'green' : 'blue' }, mode === 'auto' ? '按推荐自动放行' : '先询问') : null),
          h('div', { className: 'cdv-settings-desc' }, '仅决定何时需要停下来询问用户。按推荐自动放行适用于已获用户明确授权、带清晰推荐且可继续推进的请求；无推荐、存在冲突或超出授权的请求仍需确认。DSH 自身的完全权限、审批与沙箱设置始终优先；共驾台不会额外阻止用户已经允许的操作。'),
          sessionId ? h(React.Fragment, null,
            h('div', { className: 'cdv-settings-row' },
              h('button', { type: 'button', className: 'cdv-settings-btn cdv-policy-choice', 'data-choice': 'ask', 'data-testid': 'settings-policy-ask', 'aria-pressed': mode !== 'auto' ? 'true' : 'false', disabled: busy === 'policy' || !enabled, onClick: () => choosePolicy('ask', false) }, mode !== 'auto' ? '✓ ' : '', '先询问（需要时再确认）'),
              h('button', { type: 'button', className: 'cdv-settings-btn cdv-policy-choice', 'data-choice': 'auto', 'data-testid': 'settings-policy-auto', 'aria-pressed': mode === 'auto' ? 'true' : 'false', disabled: busy === 'policy' || !enabled, onClick: () => { if (mode === 'auto') return; if (settings.policy && settings.policy.confirmedAt) choosePolicy('auto', false); else setConfirmAuto(true); } }, mode === 'auto' ? '✓ ' : '', '按推荐自动放行'),
            ),
            confirmAuto ? h('div', { className: 'cdv-settings-warning', 'data-testid': 'settings-confirm-auto' },
              h('div', null, '请确认：在本工作区启用后，需要用户决定且带有推荐项的问题将直接采用推荐并继续，不再逐条等待；没有推荐、存在冲突或超出授权的请求仍会保留。只在本工作区生效，随时可改回「先询问」。'),
              h('div', { className: 'cdv-settings-row' },
                h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'green', 'data-testid': 'settings-confirm-auto-yes', disabled: busy === 'policy', onClick: () => choosePolicy('auto', true) }, '确认，按推荐自动处理'),
                h('button', { type: 'button', className: 'cdv-settings-btn', onClick: () => setConfirmAuto(false) }, '暂不启用'),
              ),
            ) : null,
          ) : h('div', { className: 'cdv-settings-muted' }, '尚未定位到活动会话。先在任意会话中打开共驾台，再回到这里设置。'),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': economyMode ? 'green' : 'blue', 'data-testid': 'settings-strategy' },
          h('div', { className: 'cdv-settings-title' }, '成本与协作策略', h('span', { className: 'cdv-settings-badge', 'data-tone': economyMode ? 'green' : 'blue' }, economyMode ? '经济模式' : '自定义')),
          h('div', { className: 'cdv-settings-desc' }, '经济模式（默认）：计划复审仅在检测到计划变化类词语时调用模型；路由提示与员工汇报使用精简模板（缓存稳定前缀 + 活动任务摘要、去掉开始类汇报）；自动集成仅在验收失败或任务冲突时按需触发并复用已有证据；员工默认 maxTokens 8192、effort off，单任务 Token 达到预算上限会自动挂起保护。可随时切回完整协作模式或逐项调整，不会硬删协作能力。'),
          h('div', { className: 'cdv-settings-row' },
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'green', 'data-testid': 'settings-preset-economy', disabled: busy === 'strategy' || economyMode, onClick: () => saveStrategyPatch({ preset: 'economy' }, '已应用经济模式：复审/提示/按需集成与预算恢复为省成本默认。') }, economyMode ? '✓ 经济模式' : '应用经济模式'),
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-preset-full', disabled: busy === 'strategy', onClick: () => saveStrategyPatch({ preset: 'full' }, '已应用完整协作模式：每条原话计划复审、完整提示、自动集成，关闭默认输出上限与 Token 预算。') }, '应用完整协作模式'),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-plan-review-mode' }, '计划复审'),
            h('select', { id: 'cdv-plan-review-mode', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-plan-review-mode', 'aria-label': '计划复审策略', value: planReviewMode, disabled: busy === 'strategy', onChange: (event) => { const v = event.target.value; saveStrategyPatch({ planReviewMode: v }, v === 'off' ? '计划复审已关闭：不再为原话发起后台复审模型调用。' : v === 'changes' ? '计划复审已改为仅计划变化时：普通原话不再额外调用模型。' : '计划复审已改为每条原话：每条真实原话都会后台复审。'); } },
              h('option', { value: 'off' }, '关闭'),
              h('option', { value: 'changes' }, '仅计划变化时（省）'),
              h('option', { value: 'always' }, '每条原话'),
            ),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-review-provider', 'aria-label': '复审模型 provider', placeholder: '复审 provider（可选）', value: reviewRouteDraft.provider, disabled: busy === 'strategy', maxLength: 200, onChange: (event) => { reviewDirty.current = true; setReviewRouteDraft((prev) => ({ ...prev, provider: event.target.value })); } }),
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-review-model', 'aria-label': '复审模型 model', placeholder: '复审 model（可选，留空沿用当前）', value: reviewRouteDraft.model, disabled: busy === 'strategy', maxLength: 200, onChange: (event) => { reviewDirty.current = true; setReviewRouteDraft((prev) => ({ ...prev, model: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-review-max-tokens', 'aria-label': '复审单次输出 token 上限', placeholder: '复审 maxTokens（默认 1200）', min: 1, max: 2000000, step: 1, value: reviewRouteDraft.maxTokens, disabled: busy === 'strategy', onChange: (event) => { reviewDirty.current = true; setReviewRouteDraft((prev) => ({ ...prev, maxTokens: event.target.value })); } }),
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-review-effort', 'aria-label': '复审思考强度', placeholder: '复审 effort（可选，如 off）', value: reviewRouteDraft.effort, disabled: busy === 'strategy', maxLength: 32, onChange: (event) => { reviewDirty.current = true; setReviewRouteDraft((prev) => ({ ...prev, effort: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'violet', 'data-testid': 'settings-review-route-save', disabled: busy === 'strategy', onClick: submitReviewRoute }, busy === 'strategy' ? '正在保存…' : '保存复审路由'),
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-review-route-clear', disabled: busy === 'strategy' || !reviewRoute, onClick: () => saveStrategyPatch({ reviewRoute: null }, '已清除复审路由：后台复审重新沿用当前对话模型。') }, '清除复审路由'),
            reviewRoute && h('span', { className: 'cdv-settings-muted' }, `复审：${reviewRoute.provider ? `${reviewRoute.provider}/${reviewRoute.model}` : '当前模型'}${reviewRoute.maxTokens !== undefined ? ` · maxTokens ${reviewRoute.maxTokens}` : ''}${reviewRoute.effort ? ` · effort ${reviewRoute.effort}` : ''}`),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-routing-mode' }, '路由提示'),
            h('select', { id: 'cdv-routing-mode', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-routing-prompt-mode', 'aria-label': '路由提示模式', value: routingPromptMode, disabled: busy === 'strategy', onChange: (event) => { const v = event.target.value; saveStrategyPatch({ routingPromptMode: v }, v === 'compact' ? '路由提示已改为精简模板（缓存稳定前缀 + 活动任务摘要）。' : '路由提示已恢复完整模板。'); } },
              h('option', { value: 'compact' }, '精简（省）'),
              h('option', { value: 'full' }, '完整'),
            ),
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-worker-briefing-mode' }, '员工汇报'),
            h('select', { id: 'cdv-worker-briefing-mode', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-worker-briefing-mode', 'aria-label': '员工提示词模式', value: workerBriefingMode, disabled: busy === 'strategy', onChange: (event) => { const v = event.target.value; saveStrategyPatch({ workerBriefingMode: v }, v === 'compact' ? '员工提示词已精简：去掉开始类汇报，只保留阻塞/完成汇报。' : '员工提示词已恢复完整模板。'); } },
              h('option', { value: 'compact' }, '精简（省）'),
              h('option', { value: 'full' }, '完整'),
            ),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-integration-mode' }, '自动集成'),
            h('select', { id: 'cdv-integration-mode', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-integration-mode', 'aria-label': '自动集成模式', value: integrationMode, disabled: busy === 'strategy', onChange: (event) => { const v = event.target.value; saveStrategyPatch({ integrationMode: v }, v === 'on_demand' ? '自动集成已改为按需：仅验收失败或任务冲突时创建，复用已有证据。' : '自动集成已恢复为每个子任务验收后自动创建。'); } },
              h('option', { value: 'on_demand' }, '按需（省）'),
              h('option', { value: 'always' }, '每轮自动'),
            ),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': contextBudget ? 'green' : 'blue', 'data-testid': 'settings-context-budget' },
          h('div', { className: 'cdv-settings-title' }, '上下文与文件读取预算', h('span', { className: 'cdv-settings-badge', 'data-tone': contextBudget ? 'green' : 'blue' }, contextBudget ? '已启用窗口' : '不限制')),
          h('div', { className: 'cdv-settings-desc' }, '只限制插件注入/返回给模型的内容，不改磁盘上的原话账本、活设计或验收证据：超限会改为摘要或指针（完整内容用 codrive_history / codrive_brief read include_retired=true 按需取回）。固定主会话上下文保持稳定前缀；宿主自己的对话压缩、工具输出与文件读取由宿主决定，不在本插件控制内。'),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-brief', 'aria-label': '共享简报字符上限', placeholder: '简报字符上限（默认 4500）', min: 500, max: 50000, value: budgetDraft.briefChars, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, briefChars: event.target.value })); } }),
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-spec', 'aria-label': '活设计字符上限', placeholder: '活设计字符上限（默认 5000）', min: 500, max: 50000, value: budgetDraft.specChars, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, specChars: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-history-chars', 'aria-label': '历史检索字符上限', placeholder: '历史字符上限（默认 5000）', min: 500, max: 50000, value: budgetDraft.historyChars, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, historyChars: event.target.value })); } }),
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-history-items', 'aria-label': '历史检索默认条数', placeholder: '历史默认条数（默认 8）', min: 1, max: 100, value: budgetDraft.historyItems, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, historyItems: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-lane-list', 'aria-label': '任务列表字符上限', placeholder: '任务列表上限（默认 4000）', min: 500, max: 50000, value: budgetDraft.laneListChars, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, laneListChars: event.target.value })); } }),
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-budget-transcript-kb', 'aria-label': '转录分段读取上限 KB', placeholder: '转录读取上限 KB（默认 512）', min: 4, max: 8192, value: budgetDraft.transcriptReadKB, disabled: busy === 'strategy', onChange: (event) => { budgetDirty.current = true; setBudgetDraft((prev) => ({ ...prev, transcriptReadKB: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'violet', 'data-testid': 'settings-budget-save', disabled: busy === 'strategy', onClick: submitContextBudget }, busy === 'strategy' ? '正在保存…' : '保存上下文预算'),
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-budget-clear', disabled: busy === 'strategy' || !contextBudget, onClick: () => saveStrategyPatch({ contextBudget: null }, '已关闭上下文预算限制：恢复完整注入与工具输出。') }, '关闭预算限制'),
            h('span', { className: 'cdv-settings-muted' }, contextBudget ? `简报 ${contextBudget.briefChars} · 设计 ${contextBudget.specChars} · 历史 ${contextBudget.historyItems} 条/${contextBudget.historyChars} · 转录 ${Math.round(contextBudget.transcriptReadBytes / 1024)}KB` : '当前不限制（完整模式）'),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': workerRoute || workerDefaults ? 'green' : 'blue', 'data-testid': 'settings-worker-route' },
          h('div', { className: 'cdv-settings-title' }, '员工模型与预算', h('span', { className: 'cdv-settings-badge', 'data-tone': workerRoute || workerDefaults ? 'green' : 'blue' }, workerRoute ? '已覆盖模型' : workerDefaults ? '默认预算' : '沿用主会话')),
          h('div', { className: 'cdv-settings-desc' }, '默认情况下员工沿用主会话模型，并使用本卡的默认 maxTokens、effort 与单任务 Token 预算；可额外指定更省成本的员工模型（provider/model 同时填写，且在宿主「允许 Agent 为 Subagent 选择模型」授权清单内）。复用原员工沿用其既有会话与路由；Token 超限会自动挂起保护，预算填 0 表示关闭，maxTokens/effort 留空表示继承主会话。'),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-worker-provider', 'aria-label': '员工模型 provider', placeholder: 'provider（可选覆盖，如 deepseek-official）', value: workerRouteDraft.provider, disabled: busy === 'strategy', maxLength: 200, onChange: (event) => { routeDirty.current = true; setWorkerRouteDraft((prev) => ({ ...prev, provider: event.target.value })); } }),
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-worker-model', 'aria-label': '员工模型 model', placeholder: 'model（可选覆盖，如 deepseek-chat）', value: workerRouteDraft.model, disabled: busy === 'strategy', maxLength: 200, onChange: (event) => { routeDirty.current = true; setWorkerRouteDraft((prev) => ({ ...prev, model: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-worker-max-tokens', 'aria-label': '员工默认单次输出 token 上限', placeholder: '默认 maxTokens（如 8192，留空继承）', min: 1, max: 2000000, step: 1, value: workerRouteDraft.maxTokens, disabled: busy === 'strategy', onChange: (event) => { routeDirty.current = true; setWorkerRouteDraft((prev) => ({ ...prev, maxTokens: event.target.value })); } }),
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-worker-effort', 'aria-label': '员工默认思考强度', placeholder: '默认 effort（如 off / high / max，留空继承）', value: workerRouteDraft.effort, disabled: busy === 'strategy', maxLength: 32, onChange: (event) => { routeDirty.current = true; setWorkerRouteDraft((prev) => ({ ...prev, effort: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('input', { type: 'number', className: 'cdv-settings-input', 'data-testid': 'settings-worker-token-budget', 'aria-label': '单任务 Token 预算上限', placeholder: '单任务 Token 预算（0 关闭，默认 200000）', min: 0, max: 50000000, step: 1, value: workerRouteDraft.budget, disabled: busy === 'strategy', onChange: (event) => { routeDirty.current = true; setWorkerRouteDraft((prev) => ({ ...prev, budget: event.target.value })); } }),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'violet', 'data-testid': 'settings-worker-route-save', disabled: busy === 'strategy', onClick: submitWorkerRoute }, busy === 'strategy' ? '正在保存…' : '保存员工设置'),
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-worker-route-clear', disabled: busy === 'strategy' || !workerRoute, onClick: () => saveStrategyPatch({ workerRoute: null }, '已清除员工模型覆盖：新派发的员工重新沿用主会话模型（默认预算与 effort 仍按本卡设置）。') }, '清除模型覆盖'),
            h('span', { className: 'cdv-settings-muted' }, `当前：${workerRoute ? `${workerRoute.provider}/${workerRoute.model}` : '主会话模型'}${workerDefaults && workerDefaults.maxTokens !== undefined ? ` · maxTokens ${workerDefaults.maxTokens}` : ''}${workerDefaults && workerDefaults.effort ? ` · effort ${workerDefaults.effort}` : ''} · Token 预算 ${workerTokenBudget || '关闭'}`),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': 'violet' },
          h('div', { className: 'cdv-settings-title' }, '最近动态显示条数', h('span', { className: 'cdv-settings-badge', 'data-tone': 'blue' }, `当前 ${(settings && settings.eventLimit) || 10} 条`)),
          h('div', { className: 'cdv-settings-desc' }, '只影响共享简报底部「最近动态」显示多少条，不删除历史。为保证界面流畅，只能从固定档位中选择，不允许任意输入大数字。修改后立即在当前打开的侧栏生效，并在下次打开时沿用。'),
          h('div', { className: 'cdv-settings-row' },
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-event-limit' }, '每次显示最新'),
            h('select', { id: 'cdv-event-limit', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-event-limit-select', 'aria-label': '最近动态显示条数', value: (settings && settings.eventLimit) || 10, disabled: busy === 'eventLimit', onChange: (event) => chooseEventLimit(event.target.value) },
              [10, 20, 30, 50].map((n) => h('option', { key: n, value: n }, `${n} 条`)),
            ),
            busy === 'eventLimit' ? h('span', { className: 'cdv-settings-muted' }, '正在保存…') : null,
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': 'violet', 'data-testid': 'settings-dictionary' },
          h('div', { className: 'cdv-settings-title' }, '用户词典', h('span', { className: 'cdv-settings-badge', 'data-tone': 'blue' }, `已收录 ${Array.isArray(settings && settings.userDictionary) ? settings.userDictionary.length : 0} 个词`)),
          h('div', { className: 'cdv-settings-desc' }, '在这里（或右侧栏的输入校订审核卡）维护模型不应误改的词。只影响之后模型预审的纠错建议，不会自动改写原话，也不是共驾台的共享共识。最多 '
            + `${(settings && settings.userDictionaryMax) || 100} 个词，每个不超过 ${(settings && settings.userDictionaryTermMax) || 40} 个字符。`),
          Array.isArray(settings && settings.userDictionary) && settings.userDictionary.length > 0 && h('div', { className: 'cdv-dictionary-chips' },
            settings.userDictionary.map((word) => h('span', { key: word, className: 'cdv-dictionary-chip', 'data-testid': 'settings-dictionary-term' }, word,
              h('button', { type: 'button', className: 'cdv-dictionary-remove', 'aria-label': `从用户词典移除 ${word}`, disabled: busy === 'dictionary',
                onClick: () => saveDictionary(settings.userDictionary.filter((item) => item !== word), `已从用户词典移除“${word}”；之后的纠错不再把该词当作应保留的专词。`) }, '×'),
            )),
          ),
          h('form', { className: 'cdv-settings-row', onSubmit: (event) => { event.preventDefault(); addDictionaryWord(dictionaryTerm); } },
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-dictionary-input', 'aria-label': '要加入用户词典的词', placeholder: '例如：Ponytail、共驾台、某个项目名', value: dictionaryTerm,
              maxLength: (settings && settings.userDictionaryTermMax) || 40, disabled: busy === 'dictionary', onChange: (event) => setDictionaryTerm(event.target.value) }),
            h('button', { type: 'submit', className: 'cdv-settings-btn', 'data-tone': 'violet', 'data-testid': 'settings-dictionary-add', disabled: busy === 'dictionary' || !dictionaryTerm.trim() }, busy === 'dictionary' ? '正在保存…' : '加入词典'),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': updateInstalled ? 'green' : (updateStatus === 'available' ? 'amber' : 'blue'), 'data-testid': 'settings-update', 'data-status': updateStatus, 'data-installed': updateInstalled ? 'true' : 'false' },
          h('div', { className: 'cdv-settings-title' }, '插件更新', h('span', { className: 'cdv-settings-badge', 'data-tone': updateTone }, updateBadge)),
          h('div', { className: 'cdv-settings-desc' }, `插件启动后会按设定的间隔在后台自动向 GitHub 仓库检查更新；打开设置页或右侧共驾台也会立即读取最新状态。当前为「${updateIntervalLabel}」；成功结果最多缓存所设间隔。发现新版本后可直接「下载更新」：下载安装包、校验归档与版本、备份后覆盖本机插件，重启 DSH 后生效；检测到未提交改动时只保留下载包、不覆盖本地文件。更新过程不上传本地记录。`),
          h('div', { className: 'cdv-settings-row' },
            h('label', { className: 'cdv-settings-muted', htmlFor: 'cdv-update-interval' }, '自动检查更新'),
            h('select', { id: 'cdv-update-interval', className: 'cdv-settings-input cdv-settings-select', 'data-testid': 'settings-update-interval-select', 'aria-label': '自动检查更新间隔', value: updateInterval, disabled: busy === 'updateInterval', onChange: (event) => chooseUpdateInterval(event.target.value) },
              updateOptions.length ? updateOptions.map((o) => h('option', { key: o.minutes, value: o.minutes }, o.label)) : h('option', { value: updateInterval }, updateIntervalLabel),
            ),
            busy === 'updateInterval' ? h('span', { className: 'cdv-settings-muted' }, '正在保存…') : null,
            h('span', { className: 'cdv-settings-muted' }, '固定档位 · 修改后立即生效并持久保存'),
          ),
          h('div', { className: 'cdv-settings-row' },
            h('span', { className: 'cdv-settings-muted', 'data-testid': 'settings-update-status', role: 'status', 'aria-live': 'polite' }, updateText),
            update && update.checkedAt ? h('span', { className: 'cdv-settings-muted', title: fullTime(update.checkedAt) }, `上次检查：${fmtTime(update.checkedAt)}`) : null,
          ),
          updateDownload && updateDownload.archivePath ? h('div', { className: 'cdv-settings-muted cdv-update-path', 'data-testid': 'settings-update-download-path' }, '安装包：', h('code', null, updateDownload.archivePath), updateDownload.sha256 ? `（SHA-256 ${updateDownload.sha256}）` : '') : null,
          h('div', { className: 'cdv-settings-row' },
            updateStatus === 'available' && !updateInstalled ? h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'green', 'data-testid': 'settings-update-download', disabled: updateBusy || downloadBusy, onClick: () => downloadUpdate() }, downloadBusy ? '正在下载并安装…' : updateDownload && !updateDownload.ok ? '重试下载更新' : '下载更新') : null,
            h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'blue', 'data-testid': 'settings-update-check', disabled: updateBusy || downloadBusy, onClick: () => checkUpdate(true) }, updateBusy ? '正在检查…' : '立即检查更新'),
            updateStatus === 'available' ? h('a', { className: 'cdv-settings-btn', 'data-tone': 'green', 'data-testid': 'settings-update-release', href: updateRelease, target: '_blank', rel: 'noopener noreferrer' }, '查看新版') : null,
            h('a', { className: 'cdv-settings-btn', 'data-testid': 'settings-update-repo', href: updateRepo, target: '_blank', rel: 'noopener noreferrer' }, '打开 GitHub 仓库'),
          ),
        ),
        h('div', { className: 'cdv-settings-card', 'data-tone': 'violet' },
          h('div', { className: 'cdv-settings-title' }, '当前会话的工作区', workspace && workspace.overridden ? h('span', { className: 'cdv-settings-badge', 'data-tone': 'amber' }, '已手动修改') : null),
          workspace ? h(React.Fragment, null,
            h('div', { className: 'cdv-settings-desc' }, '工作区对应“用户创建当前会话时所在的文件夹”，不是 DSH 的数据目录，也不是名为 workspaces 的父目录。同一文件夹内的会话、子 Agent 与 worktree 共用一份简报。'),
            h('div', { className: 'cdv-settings-row' }, h('span', { className: 'cdv-settings-muted' }, '会话文件夹'), h('code', { className: 'cdv-workspace-path', 'data-testid': 'settings-detected-workspace' }, workspace.detected)),
            h('div', { className: 'cdv-settings-row' }, h('span', { className: 'cdv-settings-muted' }, '当前生效'), h('code', { className: 'cdv-workspace-path', 'data-testid': 'settings-effective-workspace' }, workspace.effective)),
            h('div', { className: 'cdv-settings-warning' }, '不建议手动修改：把会话指向另一个文件夹会让不同项目共用同一份简报，或让同一个项目出现两份记录。仅当自动识别的目录确实不代表项目时再覆盖。'),
            h('div', { className: 'cdv-settings-row' }, h('span', { className: 'cdv-settings-muted' }, '更改此会话的工作区文件夹（可选）')),
            h('input', { type: 'text', className: 'cdv-settings-input', 'data-testid': 'settings-workspace-override', 'aria-label': '会话工作区文件夹', placeholder: '填写项目文件夹的绝对路径，例如 D:\\Projects\\MyApp', value: overrideText, disabled: !enabled || busy === 'workspace', onChange: (event) => { dirty.current = true; setOverrideText(event.target.value); } }),
            h('div', { className: 'cdv-settings-row' },
              h('button', { type: 'button', className: 'cdv-settings-btn', 'data-tone': 'violet', 'data-testid': 'settings-apply-workspace', disabled: !enabled || busy === 'workspace' || !overrideText.trim(), onClick: () => applyOverride(overrideText.trim()) }, '应用到当前会话'),
              h('button', { type: 'button', className: 'cdv-settings-btn', 'data-testid': 'settings-reset-workspace', disabled: !enabled || busy === 'workspace' || !workspace.overridden, onClick: () => applyOverride(null) }, '恢复跟随会话'),
            ),
          ) : h('div', { className: 'cdv-settings-desc' }, '尚未定位到活动会话。工作区会自动取用户创建当前会话时所在的文件夹；先在任意会话中打开共驾台，这里就会出现对应目录。'),
        ),
        h('div', { className: 'cdv-settings-muted' }, '共驾台只在本机保存协作记录，不修改 DSH 的模型、工具权限或沙箱策略。'),
      );
    }
    const TAB_ID = 'dsh-codrive:codrive';
    const TAB_KIND = 'codrive';
    function openNativePage(ctx, sessionId) {
      const sidebar = typeof ctx.get === 'function' ? ctx.get('sidebarRight') : ctx.sidebarRight;
      if (!sidebar || typeof sidebar.openTabIn !== 'function') return false;
      try {
        sidebar.openTabIn(sessionId, TAB_KIND, { revealIfOpened: true });
        return true;
      } catch (error) {
        console.error('[codrive] 无法打开右侧栏页面', error);
        return false;
      }
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        // Stage one + two of a native right-sidebar tab type, through DSH's
        // public services. Waiting on both services makes hot enable/reload
        // register again as soon as the sidebar exists; the effect disposer
        // releases the type and body slot together when the plugin unloads.
        ctx.inject(['sidebarRightTabs', 'sidebarRight'], (injected) => {
          const tabs = typeof injected.get === 'function' ? injected.get('sidebarRightTabs') : injected.sidebarRightTabs;
          if (!tabs || typeof tabs.register !== 'function') return;
          const registerNative = () => {
            const disposers = [];
            const keep = (dispose) => { if (typeof dispose === 'function') disposers.push(dispose); };
            try {
              keep(tabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                keepMounted: true,
                priority: 'extension',
                title: () => '共驾台',
                guide: [{
                  id: TAB_ID,
                  order: 60,
                  title: () => '共驾台',
                  description: () => '任务台 · 只在该你决定时提问',
                  icon: Wheel,
                }],
              }));
              keep(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
                name: 'sidebar.right.pane.tab',
                key: TAB_ID,
                inject: (sessionId) => ({
                  sessionId,
                  openSession: (target) => {
                    try {
                      const ui = typeof injected.get === 'function' ? injected.get('uiWorkspace') : injected.uiWorkspace;
                      if (ui && typeof ui.openSession === 'function') return ui.openSession(target);
                    } catch (error) { console.error('[codrive] 无法跨项目打开会话', error); }
                    return false;
                  },
                }),
              }, CodrivePage)));
            } catch (error) {
              for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
              throw error;
            }
            return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch {} } };
          };
          if (typeof injected.effect === 'function') injected.effect(registerNative, 'codrive: native right-sidebar page');
          else registerNative();
        });
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register({ name: 'conversation.input.left', id: 'codrive:entry', order: 60 }, (props) => h(EntryButton, {
            sessionId: props && props.sessionId,
            open: (sessionId) => openNativePage(ctx, sessionId),
            useInput: props && props.useInput,
            inputActions: props && props.inputActions,
          })),
        );
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({
            name: 'settings.section',
            id: 'dsh-codrive',
            order: 80,
            label: () => '共驾台',
          }, SettingsSection),
        );
      },
    };
  },
});
