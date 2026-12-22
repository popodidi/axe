// Rejects a timer that may read the API (rule R3,
// docs/user/guides/development.md). A client reads when the change feed says
// so; while the feed is down it reads through `poll()`.
//
// - `setInterval` is rejected unless its callback only updates the screen:
//   state setters given the time now, and nothing the rule cannot follow.
// - `setTimeout` is rejected when its callback starts the same timer again
//   and reaches a read on the way (both followed through the functions of
//   the file).
//
// Timers named in timer-allowlist.mjs stay.
import { timerAllowlist } from "./timer-allowlist.mjs";

const message =
  "This timer may read the API again and again. Read on a change topic instead (web: useLive; desktop: the data hub), " +
  "or through poll() of @axe-os/ui while the change feed is down. A timer that must stay is listed with its reason in " +
  "packages/ui/lint/timer-allowlist.mjs.";

const isFunction = (n) =>
  n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression" || n?.type === "FunctionDeclaration";

/** Strips TypeScript and optional-chaining wrappers. */
function bare(n) {
  while (n && ["ChainExpression", "TSNonNullExpression", "TSAsExpression", "AwaitExpression"].includes(n.type))
    n = n.expression ?? n.argument;
  return n;
}

/** The last name of a callee or reference: `f`, `a.b.f`, `f.current`. */
function nameOf(n) {
  n = bare(n);
  if (n?.type === "Identifier" || n?.type === "PrivateIdentifier") return n.name;
  if (n?.type !== "MemberExpression") return null;
  const name = n.computed ? null : nameOf(n.property);
  return name === "current" ? nameOf(n.object) : name;
}

/** Every name of a member chain: `this.transport.getRun` is transport, getRun. */
function chain(n) {
  n = bare(n);
  if (n?.type === "Identifier") return [n.name];
  if (n?.type === "MemberExpression") return [...chain(n.object), ...(n.computed ? [] : chain(n.property))];
  return [];
}

/** The name a function is known by in its file. */
function functionName(fn) {
  if (fn.id) return fn.id.name;
  let p = fn.parent;
  // `useCallback(() => ...)` and the like are known by their variable.
  if (p?.type === "CallExpression" && p.arguments[0] === fn) p = p.parent;
  if (p?.type === "VariableDeclarator" && p.id.type === "Identifier") return p.id.name;
  if (p?.type === "MethodDefinition" || p?.type === "Property" || p?.type === "PropertyDefinition")
    return nameOf(p.key);
  if (p?.type === "AssignmentExpression") return nameOf(p.left);
  return null;
}

function walk(node, keys, visit) {
  visit(node);
  for (const k of keys[node.type] ?? []) {
    const v = node[k];
    for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c.type === "string") walk(c, keys, visit);
  }
}

/** Reads of the API, by callee. */
const READS = /^(fetch|getJson|portalWrite|hubTouch|invalidateQueries|refetch|sendBeacon)$/;
const isRead = (callee) => READS.test(nameOf(callee) ?? "") || chain(callee).some((x) => /^(transport|api)$/.test(x));

/** The time now, which a clock on the screen shows. */
const isNow = (n) => ["Date.now", "performance.now"].includes(chain(bare(n)?.callee).join("."));

export function uiOnly(fn, keys) {
  let ok = true;
  walk(fn.body, keys, (n) => {
    if (n.type === "NewExpression") ok &&= nameOf(n.callee) === "Date";
    if (n.type !== "CallExpression") return;
    const name = nameOf(n.callee) ?? "";
    if (isNow(n) || chain(n.callee)[0] === "Math" || name === "clearInterval") return;
    let now = false;
    for (const a of n.arguments) walk(a, keys, (x) => void (now ||= isNow(x) || x.type === "NewExpression"));
    ok &&= /^set[A-Z]/.test(name) && now;
  });
  return ok;
}

export const noApiTimer = {
  meta: { type: "problem", docs: { description: "no timer that reads the API" }, schema: [], messages: { timer: message } },
  create(context) {
    const code = context.sourceCode;
    const keys = code.visitorKeys;
    const file = context.filename.replaceAll("\\", "/");
    const allowed = timerAllowlist.filter((a) => file.endsWith("/" + a.file));
    /** The file's methods by name (`this.x()` is followed to them). */
    const methods = new Map();
    const timers = [];

    /** The function a value is: itself, or the one `useCallback` and the like wrap. */
    const unwrap = (v) => {
      v = bare(v);
      if (isFunction(v)) return [v];
      return v?.type === "CallExpression" && isFunction(v.arguments[0]) ? [v.arguments[0]] : [];
    };
    /** What the variable `id` was declared as. */
    const declared = (id) => {
      for (let scope = code.getScope(id); scope; scope = scope.upper) {
        const v = scope.set.get(id.name);
        if (!v) continue;
        return v.defs.flatMap((d) => (d.type === "FunctionName" ? [d.node] : unwrap(d.node.init)));
      }
      return [];
    };
    /** The functions `callback` runs, as far as this file tells. */
    const targets = (callback) => {
      callback = bare(callback);
      if (isFunction(callback)) return [callback];
      if (callback?.type === "Identifier") return declared(callback);
      if (callback?.type === "MemberExpression" && callback.object.type === "ThisExpression")
        return methods.get(nameOf(callback)) ?? [];
      return [];
    };
    /** Whether `from` reaches the timer again, and an API read. */
    const reaches = (from, timer) => {
      const seen = new Set();
      const queue = [...from];
      const out = { again: false, read: false };
      while (queue.length) {
        const fn = queue.pop();
        if (seen.has(fn)) continue;
        seen.add(fn);
        walk(fn.body, keys, (n) => {
          if (n === timer) out.again = true;
          if (n.type !== "CallExpression") return;
          out.read ||= isRead(n.callee);
          queue.push(...targets(n.callee));
          // Functions handed on (`.then(load)`, `setTimeout(tick)`) run too.
          for (const a of n.arguments) if (bare(a)?.type !== "CallExpression") queue.push(...targets(a));
        });
      }
      return out;
    };
    const enclosing = (n) => {
      for (let p = n.parent; p; p = p.parent) {
        const name = isFunction(p) && functionName(p);
        if (name) return name;
      }
      return null;
    };
    /** What the callback is or calls, when it is one name. */
    const callee = (callback) => {
      callback = bare(callback);
      if (!isFunction(callback)) return nameOf(callback);
      let b = callback.body;
      if (b.type === "BlockStatement" && b.body.length === 1) b = b.body[0].expression;
      if (b?.type === "UnaryExpression") b = b.argument;
      return bare(b)?.type === "CallExpression" ? nameOf(bare(b).callee) : null;
    };

    return {
      "MethodDefinition, PropertyDefinition"(m) {
        const name = nameOf(m.key);
        if (name && isFunction(m.value)) methods.set(name, [...(methods.get(name) ?? []), m.value]);
      },
      CallExpression(n) {
        const name = nameOf(n.callee);
        if (name === "setInterval" || name === "setTimeout") timers.push({ n, name });
      },
      "Program:exit"() {
        for (const { n, name } of timers) {
          const callback = n.arguments[0];
          const fns = targets(callback);
          if (name === "setInterval") {
            if (fns.length && fns.every((f) => uiOnly(f, keys))) continue;
          } else {
            const r = reaches(fns, n);
            if (!r.again || !r.read) continue;
          }
          const names = [enclosing(n), callee(callback)];
          if (allowed.some((a) => names.includes(a.in))) continue;
          context.report({ node: n, messageId: "timer" });
        }
      },
    };
  },
};

/** The ESLint config block every client package adds. */
export const apiTimers = {
  files: ["**/*.{ts,tsx,js,mjs}"],
  ignores: ["**/*.test.{ts,tsx}", "**/tests/**", "**/testing/**", "**/test/**", "**/perf/**"],
  plugins: { axe: { rules: { "no-api-timer": noApiTimer } } },
  rules: { "axe/no-api-timer": "error" },
};
