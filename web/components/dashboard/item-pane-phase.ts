"use client";
import { createContext } from "react";
import type { PanePhase } from "@axe-os/ui";

// The phase of the item pane the dashboard shows (Routines, Services,
// Tunnels, Bots, Goals): ItemPane (side-pane.tsx) reads it, so each view's
// pane needs no motion prop of its own.
export const ItemPanePhase = createContext<PanePhase>(null);
