---
title: "Development"
description: "Run the checks CI runs."
---

```sh
cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
cargo test --locked --features ts --test ts_bindings   # web/lib/api.ts is current
npm install --prefix /tmp/vite --no-save vite@8.4.1 &&   # tunnels through a real Vite
  AXE_E2E_VITE=/tmp/vite/node_modules/vite/bin/vite.js cargo test --locked --test tunnel_e2e -- --ignored
```

CI (`.github/workflows/ci.yml`) runs these on pull requests, plus the `web`
job when `scripts/ci_scope.py` says the dashboard is affected; the release
gate first builds the dashboard (`web/out`), so the same checks run on the
embedded dashboard. Dashboard checks: [web/README.md](../../../web/README.md).
