// Outlines over the page: a coloured box and a name tag on each element the extension learned, so the user can
// see whether it learned the right ones. Clicks go through to the page; the boxes follow scrolling and redraws.

import { SHADOW_MODE } from "../shared/dom.ts";
import { roleName } from "../shared/i18n.ts";
import { problemOnce } from "../shared/report.ts";
import type { Role } from "./layout.ts";
import { timed } from "./perf.ts";

export const ROLE_COLOR: Record<Role, string> = {
  input: "#1a73e8",
  send: "#188038",
  busy: "#e37400",
  list: "#9334e6",
  mine: "#007b83",
  reply: "#d93025",
  code: "#b06000",
  newChat: "#5f6368",
};

/** The name tag of a box: above it, below it at the top edge of the window (the outlines' and the picker's). */
export const TAG_CSS = `
.tag { position: absolute; left: -2px; top: -20px; padding: 1px 6px; border-radius: 4px 4px 4px 0; background: var(--c); color: #fff;
  font: 600 11px/16px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans KR", sans-serif; white-space: nowrap; }
.box.low .tag { top: auto; bottom: -20px; border-radius: 0 4px 4px 4px; }
`;

const SHEET = new CSSStyleSheet();
SHEET.replaceSync(`${TAG_CSS}
:host { all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147482999; }
.box { position: fixed; box-sizing: border-box; border: 2px solid var(--c); border-radius: 4px; }
.box.list { border-style: dashed; }
.box.inside .tag { top: auto; bottom: 0; left: 0; border-radius: 0 4px 0 0; }
`);

/** Out of the window. */
export function offScreen(r: DOMRect): boolean {
  return r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth;
}

/** A box with its name tag, for drawBox. */
export function newBox(): HTMLElement {
  const box = document.createElement("div");
  const tag = document.createElement("span");
  tag.className = "tag";
  box.append(tag);
  return box;
}

/** `box` (from newBox) over `r` in the color of `role`, of the class `cls`, its tag saying `label`: written only when one of them changed. */
export function drawBox(box: HTMLElement, r: DOMRect, role: Role, label: string, cls: string): void {
  const css = `--c:${ROLE_COLOR[role]};left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
  const key = `${cls}|${css}|${label}`;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.className = cls;
  box.style.cssText = css;
  if (box.firstElementChild) box.firstElementChild.textContent = label;
}

interface Outline {
  role: Role;
  el: Element;
}

export class Overlay {
  private host: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private source: (() => Outline[]) | null = null;
  private items: Outline[] = [];
  private frame = 0;

  /** Shows the outlines `source` gives, asking again now and then (the page may draw its elements anew). */
  show(source: () => Outline[]): void {
    this.source = source;
    if (!this.host) {
      this.host = document.createElement("gmb-overlay");
      this.root = this.host.attachShadow({ mode: SHADOW_MODE });
      this.root.adoptedStyleSheets = [SHEET];
    }
    if (!this.host.isConnected) document.documentElement.append(this.host);
    this.refresh();
    if (!this.timer) {
      this.timer = setInterval(timed("outline.refresh", () => this.refresh()), 1000);
      window.addEventListener("scroll", this.onMove, true);
      window.addEventListener("resize", this.onMove);
    }
  }

  hide(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    cancelAnimationFrame(this.frame);
    window.removeEventListener("scroll", this.onMove, true);
    window.removeEventListener("resize", this.onMove);
    this.host?.remove();
    this.source = null;
    this.items = [];
  }

  private readonly drawFrame = timed("outline.draw", () => this.draw());

  private readonly onMove = () => {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(this.drawFrame);
  };

  private refresh(): void {
    if (!this.source) return;
    try {
      this.items = this.source();
    } catch (e) {
      problemOnce("Could not find the parts to outline on the page.", e);
      this.items = [];
    }
    this.draw();
  }

  /** At each refresh and scroll frame: the boxes there are stay, and get written only where they changed. */
  private draw(): void {
    const root = this.root;
    if (!root) return;
    // every rectangle first, then the boxes: a rectangle read after a box was written would lay the page out again
    const shown: { it: Outline; r: DOMRect }[] = [];
    for (const it of this.items) {
      if (!it.el.isConnected) continue;
      const r = it.el.getBoundingClientRect();
      if ((r.width === 0 && r.height === 0) || offScreen(r)) continue;
      shown.push({ it, r });
    }
    shown.forEach(({ it, r }, i) => {
      // a box that fills the screen (the list) gets its tag inside at the bottom; one at the top edge, below it
      const place = r.top >= 22 ? "" : r.height > innerHeight * 0.6 ? " inside" : " low";
      const box = (root.children[i] as HTMLElement | undefined) ?? root.appendChild(newBox());
      drawBox(box, r, it.role, roleName(it.role), `box ${it.role}${place}`);
      box.dataset.role = it.role;
    });
    while (root.children.length > shown.length) root.lastElementChild?.remove();
  }
}
