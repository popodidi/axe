/**
 * The page a bot-made widget runs in, on Desktop and on the phone: an empty
 * document under `WIDGET_SANDBOX_CSP`, and the script that gives the widget
 * its read-only host. The app serves both from an address of its own, with the
 * CSP and `X-DNS-Prefetch-Control: off` as headers too. The page has no `link`
 * element: a widget could give it another address (widget-guard.ts).
 */
import { SANDBOX_GUARD_JS } from "./widget-guard";
import { WIDGET_SANDBOX_CSP } from "./widget-sandbox";

export const SANDBOX_HTML = `<!doctype html>
<html data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${WIDGET_SANDBOX_CSP}">
<style>@import "tokens.css";</style>
</head>
<body data-theme="dark">
<div id="root"></div>
<script src="bootstrap.js"></script>
</body>
</html>`;

/**
 * Bootstrap script, `bootstrap.js` beside the page ('self').
 * Wires the transferred `MessagePort` into a read-only `CanvasBoxHost` SDK
 * and dynamically imports the verified immutable widget bundle via a `blob:` URL.
 */
export const SANDBOX_BOOTSTRAP_JS = `${SANDBOX_GUARD_JS}(() => {
  "use strict";
  let port = null;
  // A phone's port carries text only.
  let asText = false;
  let cleanupFn = null;
  let subSeq = 1;
  const subHandlers = new Map();
  const configListeners = new Set();
  const visListeners = new Set();
  const focusListeners = new Set();
  const resizeListeners = new Set();

  const env = {
    paneId: "",
    windowId: "main",
    theme: "dark",
    reducedMotion: false,
    focused: false,
    visible: true,
    configRev: 1,
    config: {},
    bindings: {},
    uiState: undefined,
  };

  // The modifiers of the click or key press being handled, so openResource can follow the click rule.
  let held = null;
  for (const type of ["click", "keydown"]) {
    addEventListener(type, (e) => {
      if (!e.isTrusted) return;
      held = { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey };
      setTimeout(() => { held = null; }, 0);
    }, true);
  }

  function post(msg) {
    if (port) port.postMessage(asText ? JSON.stringify(msg) : msg);
  }

  function applyTheme(t) {
    env.theme = t === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", env.theme);
    document.body.setAttribute("data-theme", env.theme);
  }

  const root = document.getElementById("root");
  if (root && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0] && entries[0].contentRect;
      if (!rect) return;
      const payload = { width: Math.round(rect.width), height: Math.round(rect.height) };
      for (const cb of resizeListeners) {
        try { cb(payload); } catch {}
      }
    });
    ro.observe(root);
  }

  function makeHost() {
    return Object.freeze({
      get paneId() { return env.paneId; },
      get windowId() { return env.windowId; },
      get theme() { return env.theme; },
      get reducedMotion() { return env.reducedMotion; },
      get focused() { return env.focused; },
      get visible() { return env.visible; },
      hub: Object.freeze({
        subscribe(spec, onSnapshot) {
          const subId = "s_" + (subSeq++);
          subHandlers.set(subId, onSnapshot);
          post({ type: "hub_subscribe", subId, spec });
          return () => {
            if (!subHandlers.delete(subId)) return;
            post({ type: "hub_unsubscribe", subId });
          };
        },
        touch(scope, opts) {
          post({ type: "hub_touch", scope, force: !!(opts && opts.force) });
        },
      }),
      setReadiness(state, detail) {
        post({ type: "set_readiness", state, ...(detail ? { detail: String(detail) } : {}) });
      },
      setTitle(title, badge) {
        post({ type: "set_title", title: String(title), ...(badge ? { badge } : {}) });
      },
      onResize(cb) {
        resizeListeners.add(cb);
        return () => void resizeListeners.delete(cb);
      },
      onVisibilityChange(cb) {
        visListeners.add(cb);
        return () => void visListeners.delete(cb);
      },
      onFocusChange(cb) {
        focusListeners.add(cb);
        return () => void focusListeners.delete(cb);
      },
      openResource(ref) {
        post({ type: "open_resource", ref, ...(held ? { modifiers: held } : {}) });
      },
      getConfig() {
        return { configRev: env.configRev, config: env.config, bindings: env.bindings };
      },
      onConfigChange(cb) {
        configListeners.add(cb);
        return () => void configListeners.delete(cb);
      },
      getState() {
        return env.uiState;
      },
      setState(next) {
        env.uiState = next;
        if (next && typeof next === "object" && !Array.isArray(next)) {
          post({ type: "set_state", next });
        }
      },
    });
  }

  async function mountBundle(bundleCode) {
    if (typeof cleanupFn === "function") {
      try { cleanupFn(); } catch {}
      cleanupFn = null;
    }
    root.innerHTML = "";
    const blob = new Blob([bundleCode], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      const mod = await import(url);
      const fn = mod && (typeof mod.default === "function" ? mod.default : typeof mod.mount === "function" ? mod.mount : null);
      if (!fn) throw new Error("Widget bundle must export a default mount(root, host) function");
      const ret = await fn(root, makeHost());
      if (typeof ret === "function") cleanupFn = ret;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      post({ type: "runtime_error", message });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  window.addEventListener("error", (e) => {
    post({ type: "runtime_error", message: e.message || "Uncaught error" });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    post({ type: "runtime_error", message: r instanceof Error ? r.message : String(r) });
  });

  window.addEventListener("message", (event) => {
    // The host's port comes first, before the widget runs; a later one is the widget's own.
    // From Android itself a message has no source.
    if (port || (event.source !== window && event.source !== null)) return;
    const data = event.data;
    const text = data === "__axe_widget_port__";
    if (!data || !(text || data.type === "__axe_widget_port__") || !event.ports || !event.ports[0]) return;
    port = event.ports[0];
    asText = text;
    port.onmessage = (ev) => {
      const msg = asText ? JSON.parse(ev.data) : ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "init") {
        env.paneId = msg.paneId;
        env.windowId = msg.windowId || "main";
        env.reducedMotion = !!msg.reducedMotion;
        env.focused = !!msg.focused;
        env.visible = !!msg.visible;
        env.configRev = msg.configRev;
        env.config = msg.config || {};
        env.bindings = msg.bindings || {};
        env.uiState = msg.uiState;
        applyTheme(msg.theme);
        void mountBundle(msg.bundleCode);
        return;
      }
      if (msg.type === "config") {
        env.configRev = msg.configRev;
        env.config = msg.config || {};
        env.bindings = msg.bindings || {};
        const snap = { configRev: env.configRev, config: env.config, bindings: env.bindings };
        for (const cb of configListeners) {
          try { cb(snap); } catch (err) {
            post({ type: "runtime_error", message: err instanceof Error ? err.message : String(err) });
          }
        }
        return;
      }
      if (msg.type === "env") {
        if (msg.theme !== undefined) applyTheme(msg.theme);
        if (msg.reducedMotion !== undefined) env.reducedMotion = !!msg.reducedMotion;
        if (msg.visible !== undefined && msg.visible !== env.visible) {
          env.visible = !!msg.visible;
          for (const cb of visListeners) {
            try { cb(env.visible); } catch {}
          }
        }
        if (msg.focused !== undefined && msg.focused !== env.focused) {
          env.focused = !!msg.focused;
          for (const cb of focusListeners) {
            try { cb(env.focused); } catch {}
          }
        }
        return;
      }
      if (msg.type === "hub_snapshot") {
        const fn = subHandlers.get(msg.subId);
        if (fn) {
          try { fn(msg.snapshot, msg.rev); } catch (err) {
            post({ type: "runtime_error", message: err instanceof Error ? err.message : String(err) });
          }
        }
        return;
      }
      if (msg.type === "hub_denied") {
        const fn = subHandlers.get(msg.subId);
        if (fn) {
          try { fn({ kind: "error", status: "error", error: msg.message || "rc_denied" }, 0); } catch {}
        }
      }
    };
    port.start();
    post({ type: "ready_port" });
  });

  window.postMessage({ type: "__axe_sandbox_ready__" }, "*");
})();`;

