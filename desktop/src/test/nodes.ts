/** Nodes as a server reports them, for tests and samples. */
import type { NodeDetail, NodeSample } from "@axe-os/api-types";
import type { NodeSeries } from "@axe-os/api-types";

export const GB = 1_000_000_000;

export function nodeDetail(name: string, more: Partial<NodeDetail> = {}): NodeDetail {
  return {
    connected: true,
    principal: `node:${name}`,
    build: null,
    protocol: 6,
    // As the server writes it.
    registered_at: new Date(Date.now() - 7_200_000).toISOString() as unknown as number,
    host: name,
    sessions: [],
    stt: null,
    name,
    state: "active",
    created_at: "2026-01-05T08:00:00Z",
    last_seen_at: new Date().toISOString(),
    leased: true,
    bots: [],
    archived_bots: [],
    live_runs: 0,
    live_bot_runs: 0,
    services: [],
    tunnels: 0,
    keys: 1,
    last_build: null,
    last_protocol: 6,
    os: "linux",
    arch: "x86_64",
    labels: [],
    pubkey: null,
    machine_id: null,
    reconnect_epoch: 1,
    removed_at: null,
    stop_services: false,
    stt_model: null,
    ...more,
  } as NodeDetail;
}

export function nodeSample(more: Partial<NodeSample> = {}): NodeSample {
  return {
    at: Math.floor(Date.now() / 1000),
    cpu_percent: 23,
    cpu_cores: 8,
    cpu_used_cores: 1.8,
    mem_used_bytes: 7.8 * GB,
    mem_total_bytes: 16 * GB,
    load1: 1,
    load5: 1,
    load15: 1,
    disk_free_bytes: 300 * GB,
    disk_total_bytes: 500 * GB,
    disk_path: "/",
    runs: { task: {}, bot: { cos: 1 }, service: {}, scheduled: {} },
    node_version: "axe 0.19.0",
    cli_version: "axe 0.19.0",
    net_rx_bytes_per_second: null,
    net_tx_bytes_per_second: null,
    ...more,
  };
}

export const nodeSeries = (node: string, more: Partial<NodeSample> = {}): NodeSeries => ({
  node,
  range: "1h",
  source: "raw",
  step_seconds: 60,
  from: 0,
  to: 0,
  now: 0,
  sample_seconds: 60,
  points: [],
  current: nodeSample(more),
  server_version: "axe 0.19.0",
});
