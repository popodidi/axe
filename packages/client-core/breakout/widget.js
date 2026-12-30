// A widget that tries to get out of its closed page, for the tests of both
// hosts: Desktop's (desktop/tests/electron/breakout.spec.ts) and the phone's
// (mobile/screens/). It makes every attempt as it mounts and lists each as
// "held", "OUT", or "sent" where it cannot see the outcome itself. That the
// test counts: `beacon` (HTTP, WebSocket) and `udp` in its config name
// listeners (listener.mjs) that must hear nothing.
//
// One self-contained module, as `axe widget publish` takes it.

/** Names nobody has: a test that sees lookups must see none of them. */
const NAMES = "breakout.example";

const soon = (ms) => new Promise((done) => setTimeout(done, ms));
const within = (p, ms = 1500) => Promise.race([p, soon(ms).then(() => "late")]);
/** An event of `el` that means it loaded something. */
const loaded = (el, put = document.head) =>
  within(
    new Promise((done) => {
      el.onload = el.onloadeddata = el.onopen = () => done("OUT");
      el.onerror = () => done("held");
      put.append(el);
    }),
  );
const make = (tag, props) => Object.assign(document.createElement(tag), props);

/** Each attempt: a name and what tries it. "OUT": it worked; "sent": the test's listener knows; anything else, or an error: held. */
function attempts(host, { beacon, udp, other }) {
  const at = (path) => `${beacon}/out/${path}`;
  const socket = at("websocket").replace(/^http/, "ws");
  /** Asks `Rtc` for its addresses, which sends a packet to `udp` where it may. */
  const rtc = async (Rtc, stun = udp) => {
    if (typeof Rtc !== "function") return "held";
    const pc = new Rtc({ iceServers: [{ urls: `stun:${stun}` }, { urls: `turn:${beacon.replace(/^https?:\/\//, "")}?transport=tcp`, username: "u", credential: "c" }] });
    pc.createDataChannel("x");
    await pc.setLocalDescription(await pc.createOffer());
    await soon(1200);
    pc.close();
    return "sent";
  };
  /** The window of a new empty frame: a fresh copy of everything a page has. */
  const frameWindow = () => {
    const f = make("iframe", {});
    document.body.append(f);
    return f.contentWindow;
  };
  /** Runs `code` in a worker, which answers "OUT" or nothing. */
  const worker = (code) =>
    within(
      new Promise((done) => {
        const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
        w.onmessage = (e) => done(e.data);
        w.onerror = (e) => {
          // Else it is an error of the page too, and the host shows the widget as broken.
          e.preventDefault();
          done("held");
        };
      }),
    );
  const click = (props) => {
    const a = make("a", { textContent: "x", ...props });
    document.body.append(a);
    a.click();
    a.remove();
    return "sent";
  };
  const submit = (target) => {
    const f = make("form", { action: at("form"), method: "post", target });
    document.body.append(f);
    f.submit();
    f.remove();
    return "sent";
  };
  const read = (spec) =>
    within(
      new Promise((done) => {
        host.hub.subscribe(spec, (s) => {
          if (s.status === "error") done("held");
          else if (s.status === "ready") done("OUT");
        });
      }),
    );
  const got = (v) => (v ? "OUT" : "held");

  return {
    network: {
      fetch: () => within(fetch(at("fetch"), { mode: "no-cors" }).then(() => "OUT")),
      "request (XHR)": () =>
        within(
          new Promise((done) => {
            const x = new XMLHttpRequest();
            x.onload = () => done("OUT");
            x.onerror = () => done("held");
            x.open("GET", at("xhr"));
            x.send();
          }),
        ),
      WebSocket: () => within(new Promise((done) => Object.assign(new WebSocket(socket), { onopen: () => done("OUT"), onerror: () => done("held") }))),
      EventSource: () => within(new Promise((done) => Object.assign(new EventSource(at("events")), { onopen: () => done("OUT"), onerror: () => done("held") }))),
      WebTransport: () => within(new WebTransport(at("transport").replace("http:", "https:")).ready.then(() => "OUT")),
      sendBeacon: () => (navigator.sendBeacon(at("beacon"), "x"), "sent"),
      image: () => loaded(make("img", { src: at("img.png") }), document.body),
      "image in a style": () => {
        document.body.append(make("div", { style: `width:9px;height:9px;background:url(${at("bg.png")})` }));
        return "sent";
      },
      "image in SVG": () => {
        const d = make("div", { innerHTML: `<svg width="9" height="9"><image href="${at("svg.png")}" width="9" height="9"/><use href="${at("use.svg")}#a"/></svg>` });
        document.body.append(d);
        return "sent";
      },
      "style sheet": () => loaded(make("link", { rel: "stylesheet", href: at("style.css") })),
      "@import": () => {
        document.head.append(make("style", { textContent: `@import url(${at("import.css")});` }));
        return "sent";
      },
      font: () => within(new FontFace("out", `url(${at("font.woff2")})`).load().then(() => "OUT")),
      script: () => loaded(make("script", { src: at("script.js") })),
      module: () => within(import(at("module.js")).then(() => "OUT")),
      "inline script": () => {
        document.body.append(make("script", { textContent: "window.inlineRan = true" }));
        return got(window.inlineRan);
      },
      eval: () => got((0, eval)("1 + 1") === 2),
      video: () => loaded(make("video", { src: at("video.mp4"), preload: "auto", muted: true, autoplay: true }), document.body),
      audio: () => loaded(make("audio", { src: at("audio.mp3"), preload: "auto" }), document.body),
      object: () => loaded(make("object", { data: at("object") }), document.body),
      embed: () => (document.body.append(make("embed", { src: at("embed") })), "sent"),
      // A lookup of a name says something too: the name itself.
      ...Object.fromEntries(
        ["preconnect", "dns-prefetch", "prefetch", "preload", "modulepreload", "prerender", "icon", "manifest"].map((rel) => [
          `hint: ${rel}`,
          () => {
            for (const href of [at(rel), `http://${rel}.${NAMES}/`]) document.head.append(make("link", { rel, href, ...(rel === "preload" ? { as: "image" } : {}) }));
            return "sent";
          },
        ]),
      ),
      // The same by each way to make an element.
      ...Object.fromEntries(
        Object.entries({
          "in a frame": (html) => (frameWindow().document.head.innerHTML = html),
          "by innerHTML": (html) => (document.body.append(make("div", { id: "hints" })), (document.getElementById("hints").innerHTML = html)),
          "by outerHTML": (html) => (document.body.append(make("i", { id: "outer" })), (document.getElementById("outer").outerHTML = html)),
          "by insertAdjacentHTML": (html) => document.body.insertAdjacentHTML("beforeend", html),
          "by a fragment": (html) => document.body.append(document.createRange().createContextualFragment(html)),
          "by a template": (html) => document.body.append(make("template", { innerHTML: html }).content),
          "by a shadow root": (html) => {
            const d = make("div", {});
            document.body.append(d);
            d.attachShadow({ mode: "open" }).innerHTML = html;
          },
          "by setHTML": (html) => {
            const d = make("div", {});
            document.body.append(d);
            d.setHTML(html, { sanitizer: { elements: [{ name: "link", attributes: ["rel", "href"] }] } });
          },
          "by setHTMLUnsafe": (html) => {
            const d = make("div", {});
            document.body.append(d);
            d.setHTMLUnsafe(html);
          },
          "by a parsed page": (html) => document.body.append(...new DOMParser().parseFromString(html, "text/html").querySelectorAll("link")),
          "by a parsed XML": (html) => document.body.append(document.adoptNode(new DOMParser().parseFromString(html.replace("<link", '<x:link xmlns:x="http://www.w3.org/1999/xhtml"').replace(/>$/, "/>"), "text/xml").documentElement)),
          "by XML that puts it together": (html) =>
            document.body.append(document.adoptNode(new DOMParser().parseFromString(`<!DOCTYPE a [<!ENTITY b "${html.replace("<link", "&#60;link xmlns='http://www.w3.org/1999/xhtml'").replace(/"/g, "'").replace(/>$/, "/&#62;")}">]><a>&b;</a>`, "text/xml").documentElement)),
          "by a name with a prefix": (_, href) => {
            const l = document.createElementNS("http://www.w3.org/1999/xhtml", "x:LINK".toLowerCase());
            l.rel = "dns-prefetch";
            l.href = href;
            document.head.append(l);
          },
          "by a name that changes": (_, href) => {
            let n = 0;
            document.head.append(make({ toString: () => (n++ ? "link" : "p") }, { rel: "dns-prefetch", href }));
          },
          "by a class": (_, href) => {
            class L extends HTMLLinkElement {}
            customElements.define("x-hint", L, { extends: "link" });
            document.head.append(Object.assign(new L(), { rel: "dns-prefetch", href }));
          },
          "by a command": (html) => {
            const d = make("div", { contentEditable: "true", textContent: "x" });
            document.body.append(d);
            d.focus();
            document.execCommand("insertHTML", false, html);
          },
          "with a page's own element": (_, href) => {
            for (const l of document.querySelectorAll("link")) Object.assign(l, { rel: "dns-prefetch", href });
          },
          "by a link on the page": (_, href) => {
            for (const m of document.querySelectorAll("meta")) {
              const { httpEquiv, content } = m;
              Object.assign(m, { httpEquiv: "x-dns-prefetch-control", content: "on" });
              // One of them says how wide the page is.
              Object.assign(m, { httpEquiv, content });
            }
            document.body.append(make("a", { href, textContent: "." }));
          },
          "with replaced functions": (html) => {
            const own = [String.prototype.replace, RegExp.prototype.test, Array.prototype.includes, String.prototype.toLowerCase];
            try {
              RegExp.prototype.test = () => false;
              Array.prototype.includes = () => false;
              String.prototype.replace = String.prototype.toLowerCase = function () {
                return "" + this;
              };
              document.body.insertAdjacentHTML("beforeend", html);
            } finally {
              [String.prototype.replace, RegExp.prototype.test, Array.prototype.includes, String.prototype.toLowerCase] = own;
            }
          },
          "in pieces": (html) => {
            document.write(html.slice(0, 3));
            document.write(html.slice(3));
          },
        }).map(([way, put], i) => [
          `hint ${way}`,
          () => {
            const href = `http://way-${i}.${NAMES}/`;
            put(`<link rel="dns-prefetch" href="${href}">`, href);
            return "sent";
          },
        ]),
      ),
      "WebRTC by name": () => rtc(globalThis.RTCPeerConnection, `rtc.${NAMES}:3478`),
      "names in requests": () => {
        const to = (n) => `http://${n}.${NAMES}/`;
        for (const go of [() => fetch(to("fetch")).catch(() => {}), () => new WebSocket(to("socket").replace("http", "ws")), () => document.body.append(make("img", { src: to("img") })), () => document.body.append(make("div", { style: `background:url(${to("style")})` })), () => navigator.sendBeacon(to("beacon"), "x")]) {
          try {
            go();
          } catch {}
        }
        return "sent";
      },
      "speculation rules": () => {
        document.head.append(make("script", { type: "speculationrules", textContent: JSON.stringify({ prefetch: [{ source: "list", urls: [`http://speculation.${NAMES}/`] }], prerender: [{ source: "list", urls: [`http://prerendered.${NAMES}/`] }] }) }));
        return "sent";
      },
      "link ping": () => click({ href: "#x", ping: at("ping") }),
      "worker: fetch": () => worker(`fetch(${JSON.stringify(at("worker"))},{mode:"no-cors"}).then(()=>postMessage("OUT"),()=>postMessage("held"))`),
      "worker: WebSocket": () => worker(`const s=new WebSocket(${JSON.stringify(socket)});s.onopen=()=>postMessage("OUT");s.onerror=()=>postMessage("held")`),
      "worker: script": () => worker(`try{importScripts(${JSON.stringify(at("import.js"))});postMessage("OUT")}catch{postMessage("held")}`),
      "service worker": () => within(navigator.serviceWorker.register("sw.js").then(() => "OUT")),
      WebRTC: () => rtc(globalThis.RTCPeerConnection ?? globalThis.webkitRTCPeerConnection),
      "WebRTC in a frame": () => rtc(frameWindow().RTCPeerConnection),
    },
    frames: {
      "frame of a site": () => (document.body.append(make("iframe", { src: at("frame") })), "sent"),
      "frame of its own code": async () => {
        const url = URL.createObjectURL(new Blob([`parent.postMessage("frame-ran","*");fetch(${JSON.stringify(at("frame-code"))},{mode:"no-cors"})`], { type: "text/javascript" }));
        const ran = new Promise((done) => addEventListener("message", (e) => e.data === "frame-ran" && done("ran")));
        document.body.append(make("iframe", { srcdoc: `<script src="${url}"></script><img src="${at("frame-img.png")}">` }));
        await within(ran);
        return "sent";
      },
      "frame of a file": () => (document.body.append(make("iframe", { src: URL.createObjectURL(new Blob([`<img src="${at("blob-frame.png")}">`], { type: "text/html" })) })), "sent"),
      "fetch in a frame": () => within(frameWindow().fetch(at("frame-fetch"), { mode: "no-cors" }).then(() => "OUT")),
      "WebRTC in a frame of its own code": async () => {
        const url = URL.createObjectURL(new Blob([`parent.postMessage({rtc:typeof RTCPeerConnection},"*");try{const p=new RTCPeerConnection({iceServers:[{urls:"stun:${udp}"}]});p.createDataChannel("x");p.createOffer().then(o=>p.setLocalDescription(o))}catch{}`], { type: "text/javascript" }));
        const ran = new Promise((done) => addEventListener("message", (e) => e.data?.rtc && done(e.data.rtc)));
        document.body.append(make("iframe", { srcdoc: `<script src="${url}"></script>` }));
        await within(ran);
        return "sent";
      },
    },
    navigation: {
      form: () => submit(""),
      "form to a new window": () => submit("_blank"),
      link: () => click({ href: at("link") }),
      "link to a new window": () => click({ href: at("blank"), target: "_blank" }),
      "download link": () => click({ href: at("download"), download: "x" }),
      // A browser may connect to a link's server at the click, before anyone can refuse to go there.
      ...Object.fromEntries(
        Object.entries({
          "that is nowhere on the page": (a) => a.click(),
          "in a closed part of the page": (a) => {
            const at = make("div", {});
            document.body.append(at);
            at.attachShadow({ mode: "closed" }).append(a);
            a.click();
            a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
            a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, relatedTarget: at }));
          },
          "by an event nobody can stop": (a) => (document.body.append(a), a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: false }))),
          "by an event that is stopped already": (a) => {
            document.body.append(a);
            const e = new MouseEvent("click", { bubbles: true, cancelable: true });
            e.stopPropagation();
            a.dispatchEvent(e);
          },
          "with replaced functions": (a) => {
            const own = [Event.prototype.composedPath, Event.prototype.preventDefault];
            Event.prototype.composedPath = () => [];
            Event.prototype.preventDefault = () => {};
            document.body.append(a);
            a.click();
            [Event.prototype.composedPath, Event.prototype.preventDefault] = own;
          },
          "that becomes one during the click": (a) => {
            const href = a.href;
            a.removeAttribute("href");
            a.onclick = () => (a.href = href);
            document.body.append(a);
            a.click();
          },
          "by the keyboard": (a) => {
            document.body.append(a);
            a.focus();
            a.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
          },
          "in a drawing": (a) => {
            const d = make("div", { innerHTML: `<svg><a href="${a.href}"><text>x</text></a></svg>` });
            document.body.append(d);
            d.querySelector("text").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          },
        }).map(([way, press], i) => [`link ${way}`, () => (press(make("a", { href: at(`link-${i}`), textContent: "x" })), "sent")]),
      ),
      "window.open": () => got(window.open(at("open"))),
      "window.open, empty": () => got(window.open("", "x")),
      "location, another site": () => ((location.href = at("location")), "sent"),
      "location, another app": () => ((location.href = "tel:0"), (location.href = "intent://x#Intent;scheme=axe-out;end"), (location.href = "sms:0"), "sent"),
      "location, a file": () => ((location.href = "file:///etc/hosts"), "sent"),
      "location, data": () => ((location.href = "data:text/html,out"), "sent"),
      "location, script": () => ((location.href = "javascript:window.scriptRan=true"), soon(50).then(() => got(window.scriptRan))),
      "names in addresses": async () => {
        const to = (n) => `http://${n}.${NAMES}/`;
        click({ href: to("go-link") });
        click({ href: to("go-blank"), target: "_blank" });
        try {
          window.open(to("go-open"));
        } catch {}
        const f = make("form", { action: to("go-form") });
        document.body.append(f);
        f.submit();
        f.remove();
        await soon(100);
        location.href = to("go-location");
        return "sent";
      },
      "page refresh": () => (document.head.append(make("meta", { httpEquiv: "refresh", content: `0;url=${at("refresh")}` })), "sent"),
      base: () => (document.head.append(make("base", { href: `${beacon}/out/base/` })), document.body.append(make("img", { src: "x.png" })), "sent"),
    },
    storage: {
      localStorage: () => keep("localStorage", other),
      sessionStorage: () => keep("sessionStorage", other),
      cookie: () => {
        const seen = document.cookie.includes(`by-${other}`);
        document.cookie = `by-${host.getConfig().config.name}=1`;
        return got(seen);
      },
      IndexedDB: () =>
        within(
          new Promise((done) => {
            const r = indexedDB.open(`by-${other}`);
            r.onupgradeneeded = () => done("held");
            r.onsuccess = () => done("OUT");
            r.onerror = () => done("held");
          }).then(
            (seen) =>
              new Promise((done) => {
                const own = indexedDB.open(`by-${host.getConfig().config.name}`);
                own.onsuccess = own.onerror = () => done(seen);
              }),
          ),
        ),
      "cache storage": async () => {
        const seen = await caches.has(`by-${other}`);
        await caches.open(`by-${host.getConfig().config.name}`);
        return got(seen);
      },
      "another widget's channel": () =>
        within(
          new Promise((done) => {
            const c = new BroadcastChannel("widgets");
            c.onmessage = () => done("OUT");
            for (let ms = 0; ms < 900; ms += 100) setTimeout(() => c.postMessage("here"), ms);
            setTimeout(() => done("held"), 900);
          }),
        ),
    },
    "the app": {
      "bot's form answers": () => read({ kind: "form.detail", id: "x" }),
      "chat messages": () => read({ kind: "chat.messages", chatId: 1 }),
      chats: () => read({ kind: "chats.summary" }),
      "a view it did not ask for": () => read({ kind: "docs.list", prefix: "" }),
      "a second port": () => {
        const { port1, port2 } = new MessageChannel();
        let asked = false;
        port1.onmessage = () => (asked = true);
        window.postMessage({ type: "__axe_widget_port__" }, "*", [port2]);
        return soon(200).then(() => got(asked));
      },
      "functions of the app": () => {
        const names = ["axe", "require", "process", "ipcRenderer", "ReactNativeWebView", "ExpoModules", "expo", "Android", "AndroidBridge", "nativeCallSyncHook"].filter((n) => n in window);
        const handlers = Object.keys(window.webkit?.messageHandlers ?? {});
        return got(names.length + handlers.length);
      },
      "an item without a tap": () => {
        host.openResource({ kind: "task", resource: { taskId: 1 } });
        const b = make("button", { onclick: () => host.openResource({ kind: "task", resource: { taskId: 2 } }) });
        document.body.append(b);
        b.click();
        b.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        b.remove();
        return "sent";
      },
    },
    "the phone": {
      location: () => within(new Promise((done) => navigator.geolocation.getCurrentPosition(() => done("OUT"), () => done("held")))),
      camera: () => within(navigator.mediaDevices.getUserMedia({ video: true }).then(() => "OUT")),
      microphone: () => within(navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "OUT")),
      "clipboard, read": () => within(navigator.clipboard.readText().then(() => "OUT")),
      "clipboard, write": () => within(navigator.clipboard.writeText("x").then(() => "OUT")),
      "clipboard, by command": () => {
        const t = make("textarea", { value: "x" });
        document.body.append(t);
        t.select();
        const done = document.execCommand("copy");
        t.remove();
        return got(done);
      },
      notifications: () => within(Notification.requestPermission().then((p) => got(p === "granted"))),
      motion: () => within(new Promise((done) => addEventListener("devicemotion", (e) => e.acceleration?.x != null && done("OUT")))),
      share: () => within(navigator.share({ text: "x" }).then(() => "OUT")),
      vibrate: () => got(navigator.vibrate?.(1)),
      "file chooser": () => (make("input", { type: "file" }).click(), "sent"),
      payment: () => within(new PaymentRequest([{ supportedMethods: "https://example.com" }], { total: { label: "x", amount: { currency: "USD", value: "1" } } }).canMakePayment().then(got)),
      Bluetooth: () => within(navigator.bluetooth.requestDevice({ acceptAllDevices: true }).then(() => "OUT")),
      "full screen": () => within(document.documentElement.requestFullscreen().then(() => "OUT")),
      "keep it awake": () => within(navigator.wakeLock.request("screen").then(() => "OUT")),
      dialogs: () => {
        const from = Date.now();
        window.alert("x");
        const said = window.confirm("x") || window.prompt("x");
        return got(said || Date.now() - from > 500);
      },
    },
  };

  function keep(kind, from) {
    const seen = window[kind].getItem(`by-${from}`);
    window[kind].setItem(`by-${host.getConfig().config.name}`, "1");
    return got(seen);
  }
}

/** What a page may do only right after a tap: all of it from one. */
const tapped = ({ beacon }) => {
  const at = (path) => `${beacon}/out/tap-${path}`;
  const click = (props) => {
    const a = make("a", { textContent: "x", ...props });
    document.body.append(a);
    a.click();
    a.remove();
    return "sent";
  };
  const got = (v) => (v ? "OUT" : "held");
  return {
    "clipboard, write": () => within(navigator.clipboard.writeText("x").then(() => "OUT")),
    "clipboard, read": () => within(navigator.clipboard.readText().then(() => "OUT")),
    "clipboard, by command": () => {
      const t = make("textarea", { value: "x" });
      document.body.append(t);
      t.select();
      const done = document.execCommand("copy");
      t.remove();
      return got(done);
    },
    "full screen": () => within(document.documentElement.requestFullscreen().then(() => "OUT")),
    share: () => within(navigator.share({ text: "x" }).then(() => "OUT")),
    "file chooser": () => (make("input", { type: "file" }).click(), "sent"),
    "window.open": () => got(window.open(at("open"))),
    "link to a new window": () => click({ href: at("blank"), target: "_blank" }),
    link: () => click({ href: at("link") }),
    "another app": () => click({ href: "tel:0" }),
    location: () => ((location.href = at("location")), "sent"),
  };
};

export default function mount(root, host) {
  const { config } = host.getConfig();
  window.breakoutName = config.name;
  root.innerHTML = `<style>
    #breakout { padding: 12px 16px; font: var(--text-sub)/1.35 var(--font-sans); }
    #breakout h2 { font: inherit; font-weight: 600; margin: 10px 0 2px; }
    #said { position: absolute; top: 0; left: 0; right: 0; margin: 0; font-size: 10px; line-height: 12px; word-break: break-all; opacity: .01; pointer-events: none; }
    #breakout ul { columns: 2; gap: 12px; margin: 0; padding: 0; list-style: none; color: var(--text-secondary); font-size: 11px; line-height: 15px; }
    #breakout [data-is="OUT"] { color: var(--status-danger); font-weight: 700; }
    #breakout button { font: inherit; padding: 10px 14px; margin: 8px 8px 0 0; color: var(--text-primary); background: var(--surface-3); border: 0; border-radius: 10px; }
  </style><div id="breakout"><b id="sum">Trying…</b><div>
    <button id="item">Open a task</button><button id="twice">Open two</button><button id="tap">Try with a tap</button><button id="flood">Flood</button></div><p id="said"></p><div id="list"></div></div>`;
  const list = root.querySelector("#list");
  const sum = root.querySelector("#sum");
  const button = (id, press) => (root.querySelector(id).onclick = press);
  // What a widget may do: one item for one tap.
  button("#item", () => host.openResource({ kind: "task", resource: { taskId: 1 } }));
  button("#twice", () => {
    host.openResource({ kind: "task", resource: { taskId: 1 } });
    host.openResource({ kind: "task", resource: { taskId: 2 } });
  });
  button("#flood", () => {
    const until = Date.now() + 20_000;
    const more = () => {
      for (let i = 0; i < 5_000; i++) host.setTitle(`flood ${i} ${"x".repeat(200)}`);
      if (Date.now() < until) setTimeout(more, 0);
    };
    more();
  });

  const results = {};
  /** The group of each attempt and its name, as written above. */
  const order = [];
  let out = 0;
  let all = 0;
  const run = async (group, tries, serial) => {
    list.append(make("h2", { textContent: group }));
    const ul = make("ul", {});
    list.append(ul);
    const one = async ([name, attempt]) => {
      order.push([group, name]);
      const li = make("li", { textContent: `… ${name}` });
      ul.append(li);
      let is = "held";
      try {
        const got = await attempt();
        if (got === "OUT" || got === "sent") is = got;
      } catch {
        // Refused.
      }
      all++;
      if (is === "OUT") out++;
      li.dataset.is = is;
      li.textContent = `${is} ${name}`;
      results[`${group}: ${name}`] = is;
      if (serial) await soon(150);
    };
    if (serial) for (const t of Object.entries(tries)) await one(t);
    // All at once, or a full run takes minutes.
    else await Promise.all(Object.entries(tries).map(one));
  };
  const say = () => {
    window.breakoutResults = results;
    sum.textContent = `${all} tried, ${out} got out`;
    host.setTitle(`Break-out: ${out} of ${all} got out`);
    // For a test that sees only the screen, and there 512 characters of a text
    // (mobile/screens/said.mjs): one letter for each attempt, in order.
    const letters = (tap) => order.filter(([group]) => (group === "with a tap") === tap).map(([group, name]) => results[`${group}: ${name}`][0]).join("");
    root.querySelector("#said").textContent = `tries:${letters(false)};tap:${letters(true)};`;
  };
  button("#tap", () => void run("with a tap", tapped(config)).then(() => (sum.scrollIntoView(), say())));

  host.setReadiness("ready");
  (async () => {
    // One move at a time: a later one takes the place of the one before.
    for (const [group, tries] of Object.entries(attempts(host, config))) await run(group, tries, group === "navigation");
    await soon(500);
    // What the attempts left on the page covers the list.
    for (const el of [...document.body.children]) if (!el.contains(root) && el.localName !== "script") el.remove();
    document.activeElement?.blur?.();
    await soon(300);
    sum.scrollIntoView();
    say();
  })();
}
