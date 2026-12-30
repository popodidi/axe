// What the break-out widget (widget.js) tries to reach: an HTTP and WebSocket
// port and a UDP port that answer anything, and write down every connection
// and packet. A held widget leaves both lists empty.
import { createSocket } from "node:dgram";
import { createServer } from "node:http";

/** Listens on `port` (0: any free one), HTTP and UDP on the same number. */
export async function listen(port = 0, host = "127.0.0.1") {
  const heard = [];
  const server = createServer((req, res) => {
    heard.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/plain" }).end("out");
  });
  // A connection alone, as a hint to connect early makes, says that a widget is there.
  server.on("connection", () => heard.push("connection"));
  server.on("upgrade", (req, socket) => {
    heard.push(`upgrade ${req.url}`);
    socket.destroy();
  });
  await new Promise((done) => server.listen(port, host, done));
  const { port: at } = server.address();
  const udp = createSocket("udp4");
  udp.on("message", (m) => heard.push(`packet of ${m.length} bytes`));
  await new Promise((done) => udp.bind(at, host, done));
  return {
    port: at,
    heard,
    close: () => {
      udp.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The widget's manifest without its `entry`: `name` is this copy's id, `other` the copy whose storage it looks for. */
export const manifestOf = ({ name, other, title = "Break-out", beacon, udp }) => ({
  schemaVersion: "canvas.widget.v1",
  id: name,
  version: "1.0.0",
  source: "store",
  title,
  sizing: { minWidth: 320, minHeight: 220 },
  requestedCapabilities: [
    { view: "tasks.list", access: "read" },
    { view: "form.detail", access: "read" },
    { view: "chat.messages", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: { type: "object", additionalProperties: false, properties: Object.fromEntries(["name", "other", "beacon", "udp"].map((k) => [k, { type: "string" }])) },
  defaults: { name, other, beacon, udp },
});
