//! Runtime lifecycle operations (`runtimes.*`).
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::Who;
use crate::{Class, Op, OpKind, Reply, Route};

/// Request body for `runtimes.add`.
#[derive(Debug, Clone, Serialize)]
pub struct Add {
    pub harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
}

/// Request body for `runtimes.login`.
#[derive(Debug, Clone, Serialize)]
pub struct Login {
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
}

/// Request body for `runtimes.upgrade`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Upgrade {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

#[derive(Deserialize)]
struct AddBody {
    harness: String,
    bot: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct LoginBody {
    method: String,
    provider: Option<String>,
    via: Option<String>,
    bot: Option<String>,
}

pub static LIST: Op = Op {
    id: "runtimes.list",
    kind: OpKind::Read,
    summary: "List node runtimes, health, quotas and installed CLIs",
    http: Route {
        method: "GET",
        path: "/api/runtimes",
    },
    legacy: &[],
    cli: Some(["runtimes", "list"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.runtimes_view()),
};

pub static ADD: Op = Op {
    id: "runtimes.add",
    kind: OpKind::Write,
    summary: "Add a runtime of a harness on the node",
    http: Route {
        method: "POST",
        path: "/api/runtimes",
    },
    legacy: &[],
    cli: Some(["runtimes", "add"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: AddBody = call.req.json()?;
        let actor = call.caller.writer(b.who.actor, b.who.session);
        let added = call
            .host
            .runtime_add(&actor, &b.harness, b.bot.as_deref())?;
        Reply::with(201, added)
    },
};

pub static LOGIN: Op = Op {
    id: "runtimes.login",
    kind: OpKind::Write,
    summary: "Start login for a runtime",
    http: Route {
        method: "POST",
        path: "/api/runtimes/{name}/login",
    },
    legacy: &[],
    cli: Some(["runtimes", "login"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = call.req.param("name");
        let b: LoginBody = call.req.json()?;
        let out = call.host.runtime_login(
            name,
            &b.method,
            b.provider.as_deref(),
            b.via.as_deref(),
            b.bot.as_deref(),
        )?;
        Reply::ok(out)
    },
};

pub static CHECK: Op = Op {
    id: "runtimes.check",
    kind: OpKind::Write,
    summary: "Probe a runtime's login status now",
    http: Route {
        method: "POST",
        path: "/api/runtimes/{name}/check",
    },
    legacy: &[],
    cli: None,
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = call.req.param("name");
        call.host
            .runtime_job(json!({"kind": "runtime_check", "runtime": name}))?;
        Reply::ok(json!({"runtime": name, "checking": true}))
    },
};

pub static NAME: Op = Op {
    id: "runtimes.name",
    kind: OpKind::Write,
    summary: "Set a runtime's display name on this node, or clear it with an empty string",
    http: Route {
        method: "POST",
        path: "/api/runtimes/{name}/name",
    },
    legacy: &[],
    cli: Some(["runtimes", "name"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        #[derive(Deserialize)]
        struct Body {
            display_name: String,
        }
        let Body { display_name } = call.req.json()?;
        let name = call.req.param("name");
        axe_core::runtime::display_name(&display_name)
            .map_err(|e| crate::ServiceError::bad_request(e.to_string()))?;
        let v = call.host.runtime_job(
            json!({"kind":"runtime_name", "runtime":name, "display_name":display_name}),
        )?;
        // Old nodes can acknowledge an unknown job with just {"ok":true}.
        if v["runtime"] != name || v.get("display_name").is_none() {
            return Err(crate::ServiceError::bad_request(
                "node did not confirm the display name",
            ));
        }
        Reply::ok(v)
    },
};

pub static RETRY: Op = Op {
    id: "runtimes.retry",
    kind: OpKind::Write,
    summary: "Clear a limited or degraded runtime and wake held tasks",
    http: Route {
        method: "POST",
        path: "/api/runtimes/{name}/retry",
    },
    legacy: &[],
    cli: Some(["runtimes", "retry"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = call.req.param("name");
        let (note, woken) = call.host.runtime_retry(name)?;
        Reply::ok(json!({"runtime": name, "note": note, "woken": woken}))
    },
};

pub static INSTALL: Op = Op {
    id: "runtimes.install",
    kind: OpKind::Write,
    summary: "Install a runtime or harness CLI on the node",
    http: Route {
        method: "POST",
        path: "/api/runtimes/{name}/install",
    },
    legacy: &[],
    cli: Some(["runtimes", "install"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let target = call.req.param("name");
        Reply::ok(call.host.runtime_install(target)?)
    },
};

pub static UPGRADE: Op = Op {
    id: "runtimes.upgrade",
    kind: OpKind::Write,
    summary: "Upgrade one or all runtime CLIs within their pinned line",
    http: Route {
        method: "POST",
        path: "/api/runtimes/upgrade",
    },
    legacy: &[],
    cli: Some(["runtimes", "upgrade"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let runtime = call.req.body.get("runtime").and_then(|v| v.as_str());
        Reply::ok(
            call.host
                .runtime_job(json!({"kind": "runtime_upgrade", "runtime": runtime}))?,
        )
    },
};

pub static RM: Op = Op {
    id: "runtimes.rm",
    kind: OpKind::Destructive,
    summary: "Remove a runtime from the node",
    http: Route {
        method: "DELETE",
        path: "/api/runtimes/{name}",
    },
    legacy: &[],
    cli: Some(["runtimes", "rm"]),
    perm: "runtime.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = call.req.param("name");
        let note = call
            .host
            .runtime_remove(name, call.req.query("pending").is_some())?;
        Reply::ok(json!({"runtime": name, "note": note}))
    },
};
