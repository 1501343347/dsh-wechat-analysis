window.__ModuleLoader__.load({
  id: '@local/wechat-analysis',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    const PANEL_ID = 'wechat-analysis';
    const MODE_KEY = 'wa-display-mode';

    /* ---- 显示模式：embed（默认，main slot 全页面板）/ standalone（独立浏览器窗口）----
     * 两种模式加载同一个页面 /wechat-analysis/，核心功能一致。
     * DSH 主进程会拦截 window.open（一律转 shell.openExternal），系统浏览器
     * 也拿不到 Electron 会话 cookie，因此独立窗口改由宿主插件签发短期 token
     * 并以浏览器 --app 模式拉起；独立窗口内的目录选择/打开目录通过 opener
     * postMessage 桥回到本客户端执行宿主能力。 */
    let displayMode = 'embed';
    try { displayMode = localStorage.getItem(MODE_KEY) === 'standalone' ? 'standalone' : 'embed'; } catch (e) {}
    const modeListeners = new Set();
    function notifyMode() { modeListeners.forEach(function (fn) { try { fn(); } catch (e) {} }); }
    function useDisplayMode() {
      const [, force] = useState(0);
      useEffect(() => {
        const fn = function () { force(function (n) { return n + 1; }); };
        modeListeners.add(fn);
        return function () { modeListeners.delete(fn); };
      }, []);
      return displayMode;
    }
    function useLaunchState() {
      const [, force] = useState(0);
      useEffect(() => {
        const fn = function () { force(function (n) { return n + 1; }); };
        modeListeners.add(fn);
        return function () { modeListeners.delete(fn); };
      }, []);
      return { busy: launchBusy, error: window.__WA_LAUNCH_ERROR__ || '' };
    }
    let launchBusy = false;
    async function openStandalone() {
      if (launchBusy) return;
      launchBusy = true;
      notifyMode();
      try {
        const res = await fetch('/wechat-analysis/api/standalone/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: '{}',
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const body = await res.json();
        if (!body || !body.ok) throw new Error((body && body.error) || '启动失败');
        return body;
      } catch (e) {
        window.__WA_LAUNCH_ERROR__ = String((e && e.message) || e);
        notifyMode();
        return null;
      } finally {
        launchBusy = false;
        notifyMode();
      }
    }
    function setDisplayMode(next) {
      displayMode = next;
      try { localStorage.setItem(MODE_KEY, next); } catch (e) {}
      if (next === 'standalone') {
        window.__WA_LAUNCH_ERROR__ = '';
        openStandalone();
      } else {
      }
      notifyMode();
    }

    let currentCtx = null;

    function installBridgeMessage(on) {
      if (!on) {
        if (bridgeHandler) {
          window.removeEventListener('message', bridgeHandler);
          bridgeHandler = null;
        }
        return;
      }
      if (bridgeHandler) return;
      bridgeHandler = function (ev) {
        if (!ev) return;
        let origin;
        try { origin = window.location.origin; } catch (e) { origin = null; }
        if (!origin || ev.origin !== origin) return;
        const d = ev.data;
        if (!d || d.__wa_bridge !== 'request' || typeof d.id !== 'string') return;
        // 独立窗口是浏览器 --app 进程，不是 window.open 返回的 JS popup；
        // 以「同源 + 有 source」为准（opener 侧监听，仅插件页面会发该协议）。
        const target = ev.source;
        const reply = function (ok, data) {
          try { if (target) target.postMessage({ __wa_bridge: 'result', id: d.id, ok: !!ok, data: data || null }, origin); } catch (e) {}
        };
        if (!target) { reply(false, null); return; }
      // popup 已在零补丁方案中移除；postMessage 由独立窗口经 opener 发来，
      // 这里只要求来源是同源的本插件页面，并校验 openee 类型。
      if (d.kind === 'pick-dir') {
          const impl = window.__WA_PICK_DIR_IMPL__ || (currentCtx && currentCtx.uiWorkspace && currentCtx.uiWorkspace.pickDirectory);
          if (typeof impl !== 'function') { reply(false, null); return; }
          try {
            Promise.resolve(impl()).then(function (dir) { reply(!!dir, dir || null); }, function () { reply(false, null); });
          } catch (e) { reply(false, null); }
        } else if (d.kind === 'reveal-dir') {
          (async function () {
            const dir = d.payload && d.payload.dir;
            const ctx = currentCtx;
            if (typeof dir !== 'string' || !dir || !ctx || !ctx.remote || !ctx.remote.desktopFiles) { reply(false, null); return; }
            try {
              const r = await ctx.remote.desktopFiles.open({ path: dir, action: 'reveal' }, new AbortController().signal);
              reply(!!(r && (r.ok === true || r.opened === true)), null);
            } catch (e) { reply(false, null); }
          })();
        }
      };
      window.addEventListener('message', bridgeHandler);
    }
    let bridgeHandler = null;

    function PanelGlyph(props) {
      const size = props && props.size ? props.size : 22;
      const mode = useDisplayMode();
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
        style: mode === 'standalone' ? { cursor: 'pointer' } : undefined,
        onClick: mode === 'standalone' ? function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); openStandalone(); } : undefined
      },
        h('rect', { x: 3, y: 3.5, width: 18, height: 17, rx: 3 }),
        h('path', { d: 'M7 8.5h10M7 12h7M7 15.5h4' }),
        h('circle', { cx: 17.5, cy: 15.5, r: 2.5 })
      );
    }

    function ModeButton(props) {
      const active = props.active;
      return h('button', {
        type: 'button',
        onClick: props.onClick,
        title: props.title,
        style: {
          appearance: 'none', border: '1px solid ' + (active ? '#c4552d' : 'var(--dsh-border, #444)'),
          background: active ? 'rgba(196,85,45,.14)' : 'transparent',
          color: active ? '#e07b4f' : 'var(--dsh-text-2, #aaa)',
          borderRadius: 8, padding: '5px 12px', fontSize: 12, lineHeight: '18px',
          cursor: 'pointer', fontWeight: active ? 700 : 500
        }
      }, props.label);
    }

    function Panel() {
      const mode = useDisplayMode();
      const launch = useLaunchState();
      // iframe 内的首次向导/设置页通过 parent.__WA_PICK_DIR__() 请求宿主选择文件夹。
      // iframe 内点「打开输出目录」通过 parent.__WA_REVEAL_DIR__(path) 走
      // ctx.remote.desktopFiles.open({path, action:'reveal'})（宿主侧受支持的 reveal）。
      useEffect(() => {
        function pick() {
          const impl = window.__WA_PICK_DIR_IMPL__ || (currentCtx && currentCtx.uiWorkspace && currentCtx.uiWorkspace.pickDirectory);
          if (typeof impl !== 'function') return Promise.resolve(null);
          try {
            return Promise.resolve(impl()).then((d) => d || null, () => null);
          } catch {
            return Promise.resolve(null);
          }
        }
        async function reveal(dir) {
          const ctx = currentCtx;
          if (typeof dir !== 'string' || !dir || !ctx || !ctx.remote || !ctx.remote.desktopFiles) return false;
          try {
            const r = await ctx.remote.desktopFiles.open(
              { path: dir, action: 'reveal' }, new AbortController().signal);
            return !!(r && (r.ok === true || r.opened === true));
          } catch {
            return false;
          }
        }
        window.__WA_PICK_DIR__ = pick;
        window.__WA_REVEAL_DIR__ = reveal;
        return () => {
          try { delete window.__WA_PICK_DIR__; } catch { window.__WA_PICK_DIR__ = undefined; }
          try { delete window.__WA_REVEAL_DIR__; } catch { window.__WA_REVEAL_DIR__ = undefined; }
        };
      }, []);

      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', height: '100%', width: '100%',
          minHeight: 0, background: 'transparent'
        }
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, flex: 'none',
            padding: '7px 10px', borderBottom: '1px solid var(--dsh-border, #333)'
          }
        },
          h('span', { style: { fontSize: 12, fontWeight: 700, marginRight: 4, color: 'var(--dsh-text, #ddd)' } }, '显示模式'),
          h(ModeButton, { active: mode === 'embed', label: '嵌入显示', title: '在当前面板内显示', onClick: function () { setDisplayMode('embed'); } }),
          h(ModeButton, { active: mode === 'standalone', label: '独立窗口', title: '在独立浏览器窗口显示', onClick: function () { setDisplayMode('standalone'); } }),
          mode === 'standalone'
            ? h('span', { style: { fontSize: 11, marginLeft: 6, color: 'var(--dsh-text-2, #999)' } }, '独立窗口中目录选择经桥接完成。')
            : null
        ),
        mode === 'embed'
          ? h('iframe', {
              src: '/wechat-analysis/',
              title: '微信聊天记录分析',
              style: {
                flex: 1, minHeight: 0, width: '100%', border: 'none', background: 'transparent'
              }
            })
          : h('div', {
              style: {
                flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center', gap: 12, textAlign: 'center', padding: 24
              }
            },
              h('div', { style: { fontSize: 15, fontWeight: 700, color: 'var(--dsh-text, #ddd)' } }, '独立窗口模式'),
              launch.busy
                ? h('div', { style: { fontSize: 12, color: 'var(--dsh-text-2, #999)', maxWidth: 420, lineHeight: 1.7 } }, '正在启动独立窗口…')
                : launch.error
                  ? h('div', { style: { fontSize: 12, color: '#e07b4f', maxWidth: 460, lineHeight: 1.7 } }, '启动失败：' + launch.error + '（请确认已安装 Edge 或 Chrome）')
                  : h('div', { style: { fontSize: 12, color: 'var(--dsh-text-2, #999)', maxWidth: 420, lineHeight: 1.7 } },
                      '分析界面已在新浏览器窗口打开。运行分析、查看报告/长图、打开输出目录、历史与模板生成等功能与嵌入模式一致。'),
              h('button', {
                type: 'button', onClick: function () { openStandalone(); },
                style: {
                  appearance: 'none', border: '1px solid #c4552d', background: 'rgba(196,85,45,.14)',
                  color: '#e07b4f', borderRadius: 8, padding: '7px 16px', fontSize: 13, cursor: 'pointer', fontWeight: 700
                }
              }, launchBusy ? '正在打开…' : '重新打开独立窗口')
            )
      );
    }

    return {
      inject: ['slots', 'uiWorkspace', 'remote', 'remote.desktopFiles'],
      apply(ctx) {
        currentCtx = ctx;
        const offs = [];
        installBridgeMessage(true);
        offs.push(ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel));
        offs.push(ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 8,
          label: '微信聊天记录分析',
        }, PanelGlyph));
        return () => {
          installBridgeMessage(false);
          currentCtx = null;
          while (offs.length) {
            const off = offs.pop();
            try { off && off(); } catch {}
          }
        };
      },
    };
  }
});
