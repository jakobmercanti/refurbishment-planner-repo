"use client";

import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export const CFD_WINDOWS = [
  { id: "studies", name: "Simulations", tab: "Simulations", icon: "M3 4h18v6H3z M3 14h18v6H3z M7 7h1 M7 17h1" },
  { id: "boundaries", name: "Boundaries", tab: "Bounds", icon: "M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10" },
  { id: "mesh", name: "Mesh", tab: "Mesh", icon: "M3 3h18v18H3z M9 3v18 M15 3v18 M3 9h18 M3 15h18" },
  { id: "physics", name: "Physics", tab: "Physics", icon: "M2 6h11a2 2 0 1 0-2-2 M2 12h17a3 3 0 1 0-3-3 M2 18h11a2 2 0 1 1-2 2" },
  { id: "solver", name: "Solver", tab: "Solver", icon: "M3 7h3m6 0h9 M3 17h9m6 0h3 M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M18 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0" },
  { id: "results", name: "Imported results", tab: "Results", icon: "M3 3v18h18 M8 16v-5 M13 16V5 M18 16V8" },
] as const;
export type CFDWindowId = (typeof CFD_WINDOWS)[number]["id"] | "domain" | "equipment" | "adjoint" | "view" | "thermal" | "convergence" | "review";

/** The same menu content serves the application Toolbar and viewer context menu. */
export function ClimoptixWindowMenu({
  target,
  context,
  onDismiss,
  selected,
  setupOpen,
  available,
  onToggle,
  onHideAll,
}: {
  target: HTMLElement | null;
  context: { x: number; y: number } | null;
  onDismiss: () => void;
  selected: CFDWindowId;
  setupOpen: boolean;
  available: (id: CFDWindowId) => boolean;
  onToggle: (id: CFDWindowId) => void;
  onHideAll: () => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const shown = open || !!context;
  const dismiss = () => {
    setOpen(false);
    onDismiss();
  };
  useEffect(() => {
    if (!shown) return;
    const outside = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !button.current?.contains(event.target as Node)
      )
        dismiss();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  });
  useLayoutEffect(() => {
    if (!shown || !menu.current) return;
    const node = menu.current;
    if (context) {
      const bounds = node.getBoundingClientRect();
      node.style.left = `${Math.max(8, Math.min(context.x, window.innerWidth - bounds.width - 8))}px`;
      node.style.top = `${Math.max(8, Math.min(context.y, window.innerHeight - bounds.height - 8))}px`;
    }
    node.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [shown, context]);
  const contents = shown && (
    <div
      ref={menu}
      className={`software-dropdown toolbar-menu cfx-window-menu${context ? " cfx-context-menu" : ""}`}
      role="menu"
      aria-label="Climoptix windows"
      style={
        context
          ? { position: "fixed", left: context.x, top: context.y }
          : undefined
      }
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
          button.current?.focus();
          return;
        }
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled)",
          ),
        );
        const index = items.indexOf(event.target as HTMLButtonElement);
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
          return;
        event.preventDefault();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) %
                items.length;
        items[next]?.focus();
      }}
    >
      <div className="toolbar-menu-actions">
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            if (setupOpen) onHideAll();
            else onToggle(selected);
            dismiss();
            button.current?.focus();
          }}
        >
          {setupOpen ? "Hide setup window" : "Show setup window"}
        </button>
      </div>
      {context && CFD_WINDOWS.map(phase => <button key={phase.id} type="button" role="menuitem"
        disabled={!available(phase.id)} aria-current={setupOpen && selected === phase.id ? "page" : undefined}
        onClick={() => { onToggle(phase.id); dismiss(); }}>{phase.name}</button>)}
    </div>
  );
  return (
    <>
      {target &&
        createPortal(
          <div className="software-menu-item">
            <button
              ref={button}
              type="button"
              aria-haspopup="menu"
              aria-expanded={shown}
              className={shown ? "active" : ""}
              onClick={() => {
                onDismiss();
                setOpen(!open);
              }}
            >
              Toolbar
            </button>
            {!context && contents}
          </div>,
          target,
        )}
      {context && createPortal(contents, document.body)}
    </>
  );
}
