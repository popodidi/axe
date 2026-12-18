import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_IDX = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_IDX[B64.charCodeAt(i)] = i;

function decodeVlqSegment(str, state) {
  let result = 0;
  let shift = 0;
  let continuation = true;
  while (continuation && state.i < str.length) {
    const code = str.charCodeAt(state.i++);
    const digit = code < 128 ? B64_IDX[code] : -1;
    if (digit < 0) break;
    continuation = (digit & 32) !== 0;
    result += (digit & 31) << shift;
    shift += 5;
  }
  const neg = (result & 1) === 1;
  const val = result >> 1;
  return neg ? -val : val;
}

/**
 * Resolve a 1-based (line, column) in a built JS asset back to its original
 * source file and 1-based line number using a standard v3 `.js.map` file.
 */
export function resolvePosition(mapData, targetLine1, targetCol0 = 0) {
  if (!mapData || typeof mapData.mappings !== "string") return null;
  const lines = mapData.mappings.split(";");
  if (targetLine1 < 1 || targetLine1 > lines.length) return null;

  let srcIdx = 0;
  let srcLine = 0;
  let srcCol = 0;
  let best = null;

  for (let lineIdx = 0; lineIdx < targetLine1; lineIdx++) {
    const segs = lines[lineIdx];
    let genCol = 0;
    if (!segs) continue;
    const state = { i: 0 };
    while (state.i < segs.length) {
      if (segs[state.i] === ",") {
        state.i++;
        continue;
      }
      genCol += decodeVlqSegment(segs, state);
      if (state.i < segs.length && segs[state.i] !== ",") {
        srcIdx += decodeVlqSegment(segs, state);
        srcLine += decodeVlqSegment(segs, state);
        srcCol += decodeVlqSegment(segs, state);
        if (state.i < segs.length && segs[state.i] !== ",") {
          decodeVlqSegment(segs, state); // nameIdx
        }
        if (lineIdx === targetLine1 - 1 && genCol <= targetCol0) {
          best = {
            source: mapData.sources?.[srcIdx] ?? "",
            line: srcLine + 1,
            column: srcCol + 1,
          };
        }
      }
    }
  }
  return best;
}

/**
 * Normalize webpack/vite source-map paths into repo-relative paths.
 */
export function normalizeSourcePath(rawSource, prefix = "web") {
  if (!rawSource) return "";
  let s = rawSource
    .replace(/^webpack:\/\/[^/]*\//, "")
    .replace(/^\.\//, "")
    .replace(/^\.\.\//g, "");
  if (s.startsWith("node_modules/")) return s;
  if (s.startsWith(`${prefix}/`) || s.startsWith("packages/")) return s;
  if (s.startsWith("app/") || s.startsWith("components/") || s.startsWith("lib/") || s.startsWith("src/")) {
    return `${prefix}/${s}`;
  }
  return s;
}

/**
 * Load a `.map` file corresponding to a served JS URL inside `staticRoot`.
 */
export function createSourceMapResolver(staticRoot, repoPrefix = "web") {
  const cache = new Map();

  function loadMapForUrl(urlStr) {
    if (!urlStr) return null;
    if (cache.has(urlStr)) return cache.get(urlStr);
    let pathname = "";
    try {
      pathname = new URL(urlStr).pathname;
    } catch {
      pathname = urlStr;
    }
    const candidates = [
      resolve(staticRoot, "." + pathname + ".map"),
      join(staticRoot, "assets", basename(pathname) + ".map"),
    ];
    for (const c of candidates) {
      if (existsSync(c)) {
        try {
          const parsed = JSON.parse(readFileSync(c, "utf8"));
          cache.set(urlStr, parsed);
          return parsed;
        } catch {
          // Ignore malformed map.
        }
      }
    }
    cache.set(urlStr, null);
    return null;
  }

  return {
    resolveFrame(urlStr, line1, col0 = 0) {
      const map = loadMapForUrl(urlStr);
      if (!map) return null;
      const pos = resolvePosition(map, line1, col0);
      if (!pos || !pos.source) return null;
      return {
        path: normalizeSourcePath(pos.source, repoPrefix),
        line: pos.line,
        column: pos.column,
      };
    },
  };
}
