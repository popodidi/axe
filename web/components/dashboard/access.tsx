"use client";
import { useEffect } from "react";
import { sortBindings, kindOf, type Binding } from "../../lib/iam";
import { useLive } from "../../lib/live-load";
import { localDateTime } from "../../lib/local-time";
import { getJson } from "../../lib/store";
import { Alert, EmptyState, Panel, Skeleton, Table, Td, Th } from "../ui";
import { ApiKeys } from "./api-keys";
import { PageHeader } from "./page-header";
import stats from "./stats.module.css";
import styles from "./bot-settings.module.css";

/**
 * Access (task 3354, owner #9348): who may do what on this axe, read only
 * (`GET /api/iam/bindings`, one row per binding), and the owner's API keys
 * and browser sessions (moved from Settings). `section` (`?section=iam` or
 * `keys`) scrolls to one section and focuses its heading.
 */
export function Access({ base, revision, section }: { base: string; revision: number; section: string | null }) {
  useEffect(() => {
    if (!section) return;
    const h = document.getElementById(`access-${section}`);
    h?.scrollIntoView({ block: "start" });
    h?.focus({ preventScroll: true });
  }, [section]);
  const live = useLive<Binding[]>(
    async (signal) => {
      const v = await getJson<{ bindings?: Binding[] }>(`${base}/api/iam/bindings`, { signal });
      return sortBindings(Array.isArray(v.bindings) ? v.bindings : []);
    },
    base,
    revision,
  );
  const rows = live.value ?? [];
  const principals = new Set(rows.map((b) => b.principal)).size;
  return (
    <div className={stats.desk}>
      <PageHeader
        title="Access"
        lede={<>Who can do what on this axe, and the API keys and browser sessions that sign in to it.</>}
      />
      <Panel aria-label="Permissions" className={styles.card}>
        <div>
          <h2 id="access-iam" tabIndex={-1}>
            Permissions
          </h2>
          <p className={stats.lede}>
            {rows.length
              ? `${rows.length} ${rows.length === 1 ? "binding" : "bindings"} across ${principals} ${principals === 1 ? "principal" : "principals"}. A role or permission applies to the resource beside it; * is everything.`
              : "Each principal's roles and permissions, and the resource each applies to."}
          </p>
        </div>
        {live.error && !live.value ? (
          <Alert>Could not load permissions: {live.error}</Alert>
        ) : !live.value ? (
          <Skeleton label="Loading permissions…" lines={3} />
        ) : rows.length === 0 ? (
          <EmptyState>No bindings yet.</EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Principal</Th>
                <Th>Kind</Th>
                <Th>Grant</Th>
                <Th>Type</Th>
                <Th>Resource</Th>
                <Th>Granted by</Th>
                <Th>Granted</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id} data-binding={b.id} data-principal={b.principal}>
                  <Td primary mono>
                    {b.principal}
                  </Td>
                  <Td>{kindOf(b.principal)}</Td>
                  <Td mono>{b.grant}</Td>
                  <Td>{b.grant_kind === "role" ? "role" : "permission"}</Td>
                  <Td mono>{b.resource}</Td>
                  <Td>{b.created_by}</Td>
                  <Td>{localDateTime(Date.parse(b.created_at))}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      <ApiKeys base={base} revision={revision} bindings={live.value} />
    </div>
  );
}
