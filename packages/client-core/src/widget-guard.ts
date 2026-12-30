/**
 * Runs in a widget's page before the widget (it begins `bootstrap.js`): some
 * elements can no longer be made there.
 *
 * `<link rel="dns-prefetch">` and `rel="preconnect"` look up a name and connect
 * to it, and neither a CSP nor the app hears of it: a name can carry what the
 * widget read. A frame is a new page, with a fresh copy of everything taken
 * away here. So none of these elements comes to be, by any way there is to make
 * one: by name, by a class, or out of text. Text is changed as it goes in:
 * `<link` becomes `<x-link`, which is nothing. Where the browser has Trusted
 * Types it sends every text for a parser through the same check, also from a
 * way in that is not named here.
 *
 * The widget runs in the same page and may replace any function of it later:
 * what the checks use is taken now, and they use nothing that can be replaced.
 */
export const SANDBOX_GUARD_JS = `(() => {
  "use strict";
  const { apply, getOwnPropertyDescriptor: descriptor, defineProperty: define, ownKeys } = Reflect;
  const LOW = ["link", "iframe", "frame", "frameset", "fencedframe", "portal", "object", "embed", "applet", "meta", "base"];
  const HIGH = LOW.map((n) => n.toUpperCase());

  // Only comparisons and indexes from here: no method the widget could have replaced.
  const refused = (name) => {
    let from = 0;
    for (let i = 0; i < name.length; i++) if (name[i] === ":") from = i + 1;
    const length = name.length - from;
    for (let n = 0; n < 11; n++) {
      const low = LOW[n], high = HIGH[n];
      if (low.length !== length) continue;
      let same = true;
      for (let i = 0; i < length; i++) if (name[from + i] !== low[i] && name[from + i] !== high[i]) { same = false; break; }
      if (same) return true;
    }
    return false;
  };
  const ends = (c) => c === undefined || c === ">" || c === "/" || c === "<" || c === " " || c === "\\n" || c === "\\t" || c === "\\r" || c === "\\f";
  const clean = (value) => {
    const text = "" + value;
    let out = "", kept = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "<") continue;
      const at = text[i + 1] === "/" ? i + 2 : i + 1;
      let end = at, name = "";
      // The longest refused name has 11 letters; a prefix before it may have any number.
      while (!ends(text[end])) { name = text[end] === ":" ? "" : name.length > 11 ? name : name + text[end]; end++; }
      if (!refused(name)) continue;
      for (; kept < at; kept++) out += text[kept];
      out += "x-";
    }
    if (kept === 0) return text;
    for (; kept < text.length; kept++) out += text[kept];
    return out;
  };

  const fixed = (of, name, value) => { if (of) define(of, name, { value, writable: false, configurable: false }); };
  /** \`of[name]\` with its argument number \`at\` cleaned. */
  const cleaned = (of, name, at) => {
    const own = of && of[name];
    if (typeof own !== "function") return;
    fixed(of, name, function (a, b, c) { return apply(own, this, at === 0 ? [clean(a), b, c] : [a, clean(b), c]); });
  };
  const cleanedSetter = (of, name) => {
    const own = of && descriptor(of, name);
    if (!own || !own.set) return;
    const { get, set } = own;
    define(of, name, { get, set(v) { apply(set, this, [v === null ? "" : clean(v)]); }, enumerable: true, configurable: false });
  };

  const D = Document.prototype, E = Element.prototype, S = globalThis.ShadowRoot && ShadowRoot.prototype;

  // By name.
  const { createElement, createElementNS } = D;
  fixed(D, "createElement", function (name, options) {
    const n = "" + name;
    return apply(createElement, this, [refused(n) ? "x-" + n : n, options]);
  });
  fixed(D, "createElementNS", function (ns, name, options) {
    const n = "" + name;
    return apply(createElementNS, this, [ns, refused(n) ? "x-refused" : n, options]);
  });
  // By a class of its own on top of one of theirs.
  const registry = globalThis.CustomElementRegistry && CustomElementRegistry.prototype;
  if (registry) {
    const own = registry.define;
    fixed(registry, "define", function (name, make, options) {
      const base = options && options.extends;
      const known = base === undefined || base === null ? undefined : "" + base;
      if (known !== undefined && refused(known)) throw new TypeError("A widget cannot extend <" + known + ">");
      return apply(own, this, known === undefined ? [name, make] : [name, make, { extends: known }]);
    });
  }

  // Out of text.
  for (const of of [E, S]) {
    cleanedSetter(of, "innerHTML");
    cleanedSetter(of, "outerHTML");
    cleaned(of, "setHTMLUnsafe", 0);
  }
  cleaned(E, "insertAdjacentHTML", 1);
  cleaned(Range.prototype, "createContextualFragment", 0);
  cleaned(Document, "parseHTMLUnsafe", 0);
  const parse = DOMParser.prototype.parseFromString;
  fixed(DOMParser.prototype, "parseFromString", function (text, type) {
    const t = "" + type, source = clean(text);
    // XML can name parts of its text and put them together: that is not what was checked.
    if (t !== "text/html") for (let i = 0; i < source.length; i++) if (source[i] === "<" && source[i + 1] === "!" && source[i + 2] !== "-" && source[i + 2] !== "[") throw new TypeError("A widget cannot parse XML with a DOCTYPE");
    return apply(parse, this, [source, t]);
  });
  const { execCommand } = D;
  if (execCommand) fixed(D, "execCommand", function (name, ui, value) {
    return apply(execCommand, this, ["" + name, ui, clean(value)]);
  });
  // In pieces, or by a rule of its own.
  for (const name of ["write", "writeln", "open"]) fixed(D, name, undefined);
  fixed(globalThis, "XSLTProcessor", undefined);
  // Ways in that came after this was written.
  const known = ["innerHTML", "outerHTML", "insertAdjacentHTML", "setHTMLUnsafe", "parseHTMLUnsafe", "getHTML"];
  for (const of of [E, S, D, Document, Range.prototype, globalThis.HTMLElement && HTMLElement.prototype]) {
    if (!of) continue;
    for (const key of ownKeys(of)) if (typeof key === "string" && /html/i.test(key) && !known.includes(key)) fixed(of, key, undefined);
  }

  // The browser asks this policy about each text for a parser. The widget cannot make another.
  const types = globalThis.trustedTypes;
  if (types) {
    types.createPolicy("default", { createHTML: (v) => clean(v), createScript: (v) => v, createScriptURL: (v) => v });
    fixed(globalThis, "trustedTypes", undefined);
  }
})();
`;
