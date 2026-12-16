import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
const root = resolve(process.env.STATIC_DIR || "out");
// The dashboard's view paths (lib/route.ts), and former views old links
// still open: `runtimes` (now a Settings section), `cost`, `attention` and
// `node` (now Stats tabs).
const views = ["tasks", "nodes", "routines", "services", "tunnels", "bots", "goals", "store", "stats", "access", "settings", "runtimes", "cost", "attention", "node"];
const mime = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};
createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  if (!["GET", "HEAD"].includes(req.method)) {
    res.writeHead(405);
    res.end();
    return;
  }
  if (path === "/healthz" || path === "/api/version") {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        path === "/healthz"
          ? { ok: true }
          : { commit: process.env.GIT_COMMIT || "development" },
      ),
    );
    return;
  }
  // An old doc link, `/doc?path=P&...`, is `/d/P?...` (as `axe server`).
  if (path === "/doc") {
    const p = url.searchParams.get("path") || "";
    url.searchParams.delete("path");
    const segs = p.split("/").filter(Boolean).map(encodeURIComponent);
    const q = url.searchParams.toString();
    res.writeHead(308, { Location: `/d${segs.map((s) => "/" + s).join("")}${q ? "?" + q : ""}` });
    res.end();
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(path === "/" ? "/index.html" : path);
  } catch {
    res.writeHead(400);
    res.end("Malformed URL");
    return;
  }
  const file = resolve(root, "." + decoded);
  if (!file.startsWith(root + "/")) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    // A route is the static export's `<route>.html`, each view path
    // (`/tasks`, `/bots/cos`) the dashboard's `index.html` and a doc's page
    // (`/d/<doc path>`) `d.html`, as `axe server` resolves them.
    const doc = decoded.split("/")[1] === "d";
    const data = await (doc ? readFile(resolve(root, "d.html")) : readFile(file))
      .catch((e) =>
        extname(file) ? Promise.reject(e) : readFile(file + ".html"),
      )
      .catch((e) =>
        views.includes(decoded.split("/")[1])
          ? readFile(resolve(root, "index.html"))
          : Promise.reject(e),
      );
    res.setHeader(
      "Content-Type",
      mime[doc ? ".html" : extname(file) || ".html"] || "application/octet-stream",
    );
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}).listen(Number(process.env.PORT || 8080), "0.0.0.0");
