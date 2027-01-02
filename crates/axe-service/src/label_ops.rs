//! Label rename (`label.rename`).
use axe_core::iam;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::Who;
use crate::{Class, Op, OpKind, Reply, Route};

/// Request body for `label.rename`.
#[derive(Debug, Clone, Serialize)]
pub struct Rename {
    pub to: String,
    pub why: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_ref: Option<String>,
    pub dry_run: bool,
}

#[derive(Deserialize)]
struct RenameBody {
    to: String,
    why: String,
    owner_ref: Option<String>,
    #[serde(default)]
    dry_run: bool,
    #[serde(flatten)]
    who: Who,
}

pub static RENAME: Op = Op {
    id: "label.rename",
    kind: OpKind::Write,
    summary: "Rename a label across tasks, bots, goals, services, routines, rules and docs",
    http: Route {
        method: "POST",
        path: "/api/labels/{name}/rename",
    },
    legacy: &[],
    cli: Some(["label", "rename"]),
    perm: "label.rename",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = call.req.param("name");
        let b: RenameBody = call.req.json()?;
        crate::doc_ops::may_rename_label(call, name, &b.to)?;
        let actor = call.caller.actor(b.who.actor, b.who.session);
        // Rules move, IAM bindings stay on their names. A bot must not
        // transfer access to the new name or take it from another holder.
        let mut conn = call.host.conn(false);
        if let Some(ctx) = call
            .caller
            .bot
            .as_ref()
            .filter(|_| call.caller.owned_work_gated())
        {
            for label in [name.trim(), b.to.trim()] {
                let resource = format!("label:{label}");
                if iam::granted_on(&conn, iam::LABEL_RUNTIME, &resource)? {
                    drop(conn);
                    let why = format!(
                        "{} may not rename label {name} to {}: label.runtime is granted on \
                         {resource} and does not move. Ask the owner to rename it",
                        ctx.principal, b.to
                    );
                    return Err(crate::host::security_denial(
                        call.host,
                        call.caller,
                        ctx,
                        call.req,
                        &why,
                        &resource,
                    ));
                }
            }
        }
        let renamed = axe_core::label::rename(
            &mut conn,
            &actor,
            &axe_core::label::Request {
                from: name,
                to: &b.to,
                why: &b.why,
                owner_ref: b.owner_ref.as_deref(),
                dry_run: b.dry_run,
            },
            Some(call.host.docs()),
        )?;
        drop(conn);
        let warnings = call.host.label_rename_warnings(name, &renamed.to);
        Reply::ok(json!({"renamed": renamed, "warnings": warnings}))
    },
};
