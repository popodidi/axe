// The made-up widgets of the pictures: a few numbers, a bar chart that takes
// the width it has, and rows. One bundle; the manifest's `defaults` say what is in it.
export default function mount(root, host) {
  const { later } = host.getConfig().config;
  if (!later) return show(root, host);
  // As one that waits for its data: an empty container, filled when a screen reader has looked already.
  const inside = root.appendChild(document.createElement("div"));
  let off;
  const t = setTimeout(() => (off = show(inside, host)), later);
  return () => (clearTimeout(t), off?.());
}
function show(root, host) {
  const { stats, bars, top, unit = "", note, rows = [], heading } = host.getConfig().config;
  const label = (n) => unit + n.toLocaleString("en-US");
  const most = Math.max(...bars.map((b) => b[1]));
  root.innerHTML = `<style>
    .w { padding: 6px 20px 24px; color: var(--text-primary); }
    .note { color: var(--text-secondary); font-size: calc(var(--text-body) * 1.1); margin-bottom: 8px; }
    .stats { display: flex; flex-wrap: wrap; gap: 10px 30px; margin-bottom: 26px; }
    .stats b { display: block; font-size: var(--text-h1); line-height: var(--lh-h1); font-weight: 600; }
    .stats span, .axis { color: var(--text-tertiary); font-size: var(--text-control); }
    .chart { display: block; width: 100%; overflow: visible; }
    .chart text { fill: var(--text-tertiary); font-size: var(--text-label); font-family: inherit; }
    .chart .top { fill: var(--text-primary); font-weight: 600; }
    .chart line { stroke: var(--border-color); }
    .chart rect { fill: var(--accent-blue); }
    h2 { font-size: var(--text-h3); line-height: var(--lh-h3); margin: 26px 0 6px; font-weight: 600; }
    .row { display: flex; width: 100%; justify-content: space-between; gap: 16px; padding: 11px 0; border: 0; background: none; color: inherit; font: inherit; font-size: var(--text-body); text-align: left; }
  </style>
  <div class="w">${note ? `<div class="note">${note}</div>` : ""}
    <div class="stats">${stats.map(([n, of]) => `<div><b>${n}</b><span>${of}</span></div>`).join("")}</div>
    <svg class="chart" role="img" aria-label="${bars.map(([of, n]) => `${of} ${label(n)}`).join(", ")}"></svg>
    ${heading ? `<h2>${heading}</h2>` : ""}
    ${rows.map(([name, n], i) => `<button class="row" data-row="${i}"><span>${name}</span><span>${n}</span></button>`).join("")}
  </div>`;
  const svg = root.querySelector("svg");
  const draw = () => {
    const width = svg.parentElement.clientWidth - 40;
    // A phone on its side is low.
    const height = innerWidth > 500 ? Math.max(150, innerHeight - 100) : 215;
    // Room for the words as large as the phone's text makes them.
    const size = parseFloat(getComputedStyle(root).getPropertyValue("--text-label")) || 12;
    const left = size * 3.7;
    const foot = size * 2;
    const y = (n) => height - foot - ((height - foot - 16) * n) / top;
    const step = (width - left) / bars.length;
    const every = Math.ceil((size * 2.9) / step);
    const lines = [0, 1, 2, 3].map((i) => (top / 3) * i).filter((n) => n % 50 === 0);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.style.height = `${height}px`;
    svg.innerHTML =
      (lines.length > 2 ? lines : [0, top / 2, top]).map((n) => `<line x1="${left}" x2="${width}" y1="${y(n)}" y2="${y(n)}"/><text x="0" y="${y(n) + 4}">${n}</text>`).join("") +
      bars
        .map(([of, n], i) => {
          const x = left + step * i;
          return `<rect x="${x + step * 0.1}" width="${step * 0.8}" y="${y(n)}" height="${y(0) - y(n)}" rx="4"/><text x="${x + step / 2}" y="${height - 4}" text-anchor="middle">${i % every ? "" : of}</text>${n === most ? `<text class="top" x="${x + step / 2}" y="${y(n) - 7}" text-anchor="middle">${label(n)}</text>` : ""}`;
        })
        .join("");
  };
  draw();
  const off = host.onResize(draw);
  for (const row of root.querySelectorAll(".row")) row.onclick = () => host.openResource({ kind: "task", resource: { taskId: 418 } });
  host.hub.subscribe({ kind: "tasks.list" }, () => {});
  host.setReadiness("ready");
  return off;
}
