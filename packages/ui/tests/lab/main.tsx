/**
 * The browser lab for tests/*.mbt.spec.ts: every floating primitive of
 * @axe-os/ui on one page, with a sticky header (z-order), triggers at the
 * viewport edge (collision flip) and test hooks on `window.lab` (pending
 * writes the test settles, toasts it pushes). Synthetic content only.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/brand-tokens.css";
import "../../src/styles/accent-tokens.css";
import "../../src/styles/app-tokens.css";
import {
  ActionMenu,
  AlertDialog,
  Button,
  CopyButton,
  Dialog,
  Input,
  InputBox,
  Search,
  StatusPill,
  Popover,
  PopoverRow,
  Select,
  ToastProvider,
  Tooltip,
  TooltipProvider,
  choices,
  useToast,
  type ToastKind,
} from "../../src";
import styles from "./lab.module.css";

type Lab = {
  settle?: (ok: boolean) => void;
  copyOk: boolean;
  toast?: (kind: ToastKind, title: string) => void;
  selected: string[];
};
declare global {
  interface Window {
    lab: Lab;
  }
}
window.lab = { copyOk: true, selected: [] };

function Cron() {
  return (
    <Popover title="Next runs" trigger={<Button>Cron</Button>}>
      <PopoverRow label="Mon" value="09:00" />
      <PopoverRow label="Tue" value="09:00" />
    </Popover>
  );
}

function Menu() {
  return (
    <ActionMenu
      label="Row actions"
      items={[
        { label: "Copy link", onSelect: () => window.lab.selected.push("Copy link") },
        { label: "Copy ID", onSelect: () => window.lab.selected.push("Copy ID") },
        "separator",
        { label: "Archive", danger: true, onSelect: () => window.lab.selected.push("Archive") },
      ]}
    />
  );
}

function App() {
  const toast = useToast();
  useEffect(() => {
    window.lab.toast = (kind, title) => void toast.show(kind, title);
  }, [toast]);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [owner, setOwner] = useState("");
  return (
    <div className={styles.page}>
      <header className={styles.sticky} data-testid="sticky">
        <b>Lab</b>
        <Button onClick={() => setOpen(true)}>Rename…</Button>
        <Button variant="danger" onClick={() => setConfirm(true)}>
          Revoke…
        </Button>
        <Tooltip content="Copy the task link">
          <Button aria-label="Copy link" icon>
            ⧉
          </Button>
        </Tooltip>
        <CopyButton text="https://axe.test/tasks/3" label="Copy task link" onCopy={() => window.lab.copyOk} />
      </header>
      <main className={styles.body}>
        <Cron />
        <Menu />
        <Select ariaLabel="Owner" value={owner} options={choices(["", "atlas", "orbit", "tundra-desk"])} onChange={setOwner} />
      </main>
      <section className={styles.fields} data-testid="fields">
        <Input aria-label="Plain" placeholder="Plain input" />
        <Search aria-label="Find" placeholder="Search tasks" />
        <InputBox data-testid="box">
          <input aria-label="Message" placeholder="Message atlas" />
          <Button size="sm" variant="primary">
            Send
          </Button>
        </InputBox>
        <StatusPill state="pending">pending</StatusPill>
      </section>
      <div className={styles.corner}>
        <ActionMenu label="Corner actions" items={[{ label: "Copy ID", onSelect: () => {} }, { label: "Open", onSelect: () => {} }]} />
      </div>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Rename bot"
        description="Synthetic fixture."
        footer={
          <>
            <Button size="md" onClick={() => toast.success("Saved", "bot renamed")}>
              Toast
            </Button>
            <Button size="md" variant="primary" onClick={() => setOpen(false)}>
              Done
            </Button>
          </>
        }
      >
        <Input aria-label="Name" defaultValue="atlas" />
        <Cron />
        <Menu />
      </Dialog>
      <AlertDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Revoke key?"
        description="Clients using it stop working."
        confirmLabel="Revoke"
        onConfirm={() =>
          new Promise<void>((resolve, reject) => {
            window.lab.settle = (ok) => (ok ? resolve() : reject(new Error("key is in use")));
          })
        }
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ToastProvider>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </ToastProvider>
  </StrictMode>,
);
