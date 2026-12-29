/**
 * The stylesheet of the SDK's own components (`Sheet`, `Avatar`, `AccountButton`, `AccountSheet`, `MiniappHeader`,
 * `MiniappTabs`), added to the page
 * once, the first time one of them is drawn: they look the same in every miniapp. Its colours are its own, light, and
 * dark under `<html class="dark">` (which `MentraProvider` keeps in step with the Mentra App); text keeps the page's
 * font.
 */
import {useInsertionEffect} from "react"

const STYLE_ID = "mentra-miniapp-ui"

export const MINIAPP_UI_CSS = `
.mentra-sheet-backdrop, .mentra-account-button, .mentra-avatar, .mentra-tabs, .mentra-header {
  --mentra-ui-surface: #ffffff;
  --mentra-ui-surface-strong: #f1f1f3;
  --mentra-ui-text: #1a1a1a;
  --mentra-ui-text-soft: #55555a;
  --mentra-ui-text-muted: #68686f;
  --mentra-ui-text-faint: #76767d;
  --mentra-ui-border-strong: #d4d4d8;
  --mentra-ui-accent: #7187ff;
  --mentra-ui-accent-soft: #eef0ff;
  --mentra-ui-accent-text: #5269ed;
  --mentra-ui-danger: #ef4444;
  --mentra-ui-danger-soft: #feecec;
  --mentra-ui-overlay: rgba(9, 9, 11, 0.48);
  --mentra-ui-shadow: 0 12px 36px rgba(9, 9, 11, 0.12);
}
.dark .mentra-sheet-backdrop, .dark .mentra-account-button, .dark .mentra-avatar, .dark .mentra-tabs,
.dark .mentra-header {
  --mentra-ui-surface: #202024;
  --mentra-ui-surface-strong: #27272a;
  --mentra-ui-text: #ffffff;
  --mentra-ui-text-soft: #e4e4e7;
  --mentra-ui-text-muted: #a1a1aa;
  --mentra-ui-text-faint: #8b8b95;
  --mentra-ui-border-strong: #3f3f46;
  --mentra-ui-accent-soft: rgba(113, 135, 255, 0.13);
  --mentra-ui-accent-text: #d5beff;
  --mentra-ui-danger-soft: rgba(239, 68, 68, 0.14);
  --mentra-ui-overlay: rgba(0, 0, 0, 0.72);
  --mentra-ui-shadow: 0 14px 44px rgba(0, 0, 0, 0.46);
}
.mentra-sheet-backdrop button { font: inherit; border: 0; cursor: pointer; }
.mentra-sheet-backdrop svg { display: block; }

.mentra-sheet-backdrop {
  position: fixed; z-index: 50; inset: 0; display: flex; justify-content: center;
  /* The sheet keeps out of a status column at the side of the screen, where the Mentra App draws its capsule menu;
     the dimming behind it runs under the column. */
  padding-left: var(--mentra-safe-left, 0px); padding-right: var(--mentra-safe-right, 0px);
  /* A sheet sliding up from below must not make the screen scrollable; clip can't be scrolled even by focus. */
  overflow: hidden; overflow: clip; align-items: flex-end; color: var(--mentra-ui-text);
}
.mentra-sheet-backdrop::before {
  content: ""; position: absolute; inset: 0; background: var(--mentra-ui-overlay); pointer-events: none;
  will-change: opacity; animation: mentra-backdrop-in 340ms ease-out both;
}
.mentra-sheet {
  position: relative; box-sizing: border-box; width: 100%; max-height: 70%; padding: 10px 28px 30px; overflow-y: auto;
  border-radius: 22px 22px 0 0; background: var(--mentra-ui-surface); box-shadow: var(--mentra-ui-shadow);
  animation: mentra-sheet-in 340ms cubic-bezier(0.32, 0.72, 0, 1);
}
.mentra-sheet.leaving { animation: mentra-sheet-out 240ms cubic-bezier(0.4, 0, 1, 1) forwards; pointer-events: none; }
.mentra-sheet-backdrop.leaving::before { animation: mentra-backdrop-out 240ms ease-in forwards; }
@keyframes mentra-sheet-in { from { transform: translateY(100%); } to { transform: translateY(0); } }
@keyframes mentra-sheet-out { from { transform: translateY(0); } to { transform: translateY(100%); } }
/* On a wide window (a foldable open, a tablet) the sheet floats at a readable width, as the Mentra App's own do. */
@media (min-width: 600px) {
  .mentra-sheet-backdrop .mentra-sheet {
    width: 520px; max-width: 100%; margin-bottom: max(16px, var(--mentra-safe-bottom, 0px)); border-radius: 24px;
    animation-name: mentra-sheet-float-in;
  }
  .mentra-sheet-backdrop .mentra-sheet.leaving { animation-name: mentra-sheet-float-out; }
}
@keyframes mentra-sheet-float-in { from { transform: translateY(calc(100% + 60px)); } to { transform: translateY(0); } }
@keyframes mentra-sheet-float-out { from { transform: translateY(0); } to { transform: translateY(calc(100% + 60px)); } }
@media (prefers-reduced-motion: reduce) {
  .mentra-sheet-backdrop .mentra-sheet, .mentra-sheet-backdrop .mentra-sheet.leaving,
  .mentra-sheet-backdrop::before, .mentra-sheet-backdrop.leaving::before { animation: none; }
  .mentra-sheet-backdrop.leaving { opacity: 0; }
}
@keyframes mentra-backdrop-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes mentra-backdrop-out { from { opacity: 1; } to { opacity: 0; } }
.mentra-sheet-handle { display: block; width: 36px; height: 4px; margin: 0 auto 4px; border-radius: 99px; background: var(--mentra-ui-border-strong); }
.mentra-sheet-title { display: flex; align-items: center; justify-content: space-between; }
.mentra-sheet-title h2 { margin: 14px 0 10px; font-size: 16px; }
.mentra-sheet-close {
  display: grid; width: 32px; height: 32px; flex: 0 0 32px; place-items: center; padding: 0; border-radius: 50%;
  background: var(--mentra-ui-surface-strong); color: var(--mentra-ui-text-soft);
}
.mentra-sheet-close svg { width: 16px; height: 16px; stroke-width: 2.4; }

.mentra-avatar {
  display: inline-grid; flex: 0 0 auto; box-sizing: border-box; place-items: center; border-radius: 50%;
  background: var(--mentra-ui-accent-soft); color: var(--mentra-ui-accent-text); font-weight: 650; letter-spacing: 0.2px;
}
.mentra-avatar.muted { background: var(--mentra-ui-surface-strong); color: var(--mentra-ui-text-soft); }
.mentra-account-button {
  display: flex; min-width: 0; align-items: center; gap: 10px; padding: 0 10px 0 0; border: 0; border-radius: 999px;
  background: transparent; color: var(--mentra-ui-text); font: inherit; cursor: pointer;
}
.mentra-account-button strong { font-size: 17px; font-weight: 650; letter-spacing: -0.2px; }
.mentra-account-button .mentra-avatar { border: 2px solid var(--mentra-ui-accent); }

.mentra-account-sheet { display: flex; flex-direction: column; gap: 14px; padding-bottom: max(28px, var(--safe-bottom, 0px)); border-radius: 28px 28px 0 0; }
.mentra-account-sheet .mentra-sheet-title { position: relative; flex-direction: column; gap: 4px; padding-top: 18px; text-align: center; }
.mentra-account-sheet .mentra-sheet-title .mentra-avatar { margin-bottom: 8px; }
.mentra-account-sheet .mentra-sheet-title h2 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -0.4px; }
.mentra-account-sheet .mentra-sheet-title .mentra-sheet-close { position: absolute; top: 0; right: -6px; }
.mentra-account-detail { margin: -10px 0 0; color: var(--mentra-ui-text-muted); font-size: 15px; text-align: center; }
.mentra-account-chip {
  align-self: center; margin: -4px 0 0; padding: 6px 12px; border-radius: 999px; background: var(--mentra-ui-surface-strong);
  color: var(--mentra-ui-text-soft); font-size: 13px; font-weight: 600;
}
.mentra-plan-card { display: flex; align-items: center; gap: 16px; padding: 18px; border-radius: 20px; background: var(--mentra-ui-surface-strong); }
.mentra-plan-card > div { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 4px; }
.mentra-plan-card strong { font-size: 17px; font-weight: 600; line-height: 22px; }
.mentra-plan-card span.mentra-plan-detail { color: var(--mentra-ui-text-muted); font-size: 14px; line-height: 19px; }
.mentra-plan-card .mentra-plan-dots { margin-top: 8px; }
.mentra-plan-icon {
  display: grid; width: 56px; height: 56px; flex: 0 0 56px; place-items: center; border-radius: 50%;
  background: var(--mentra-ui-accent); color: #ffffff;
}
.mentra-plan-icon svg { width: 30px; height: 30px; stroke-width: 2.4; }
.mentra-plan-card.out {
  border: 1px solid color-mix(in srgb, var(--mentra-ui-danger) 18%, transparent); background: var(--mentra-ui-danger-soft);
}
/* Out: the warning drawn on its own, no circle around it. */
.mentra-plan-card.out .mentra-plan-icon {
  width: auto; height: auto; flex: none; background: transparent; color: color-mix(in srgb, var(--mentra-ui-danger) 82%, var(--mentra-ui-text));
}
.mentra-plan-card.out .mentra-plan-icon svg { width: 26px; height: 26px; }
.mentra-plan-card.out strong { color: color-mix(in srgb, var(--mentra-ui-danger) 82%, var(--mentra-ui-text)); }
.mentra-plan-dots { display: inline-flex; gap: 8px; }
.mentra-plan-dots i { width: 14px; height: 14px; border-radius: 50%; background: color-mix(in srgb, var(--mentra-ui-text) 14%, transparent); }
.mentra-plan-dots i.left { background: var(--mentra-ui-accent); }
.mentra-account-settings {
  display: flex; width: 100%; min-height: 56px; align-items: center; gap: 14px; padding: 0 16px; border-radius: 16px;
  background: var(--mentra-ui-surface-strong); color: var(--mentra-ui-text); font-size: 16px; font-weight: 550;
}
.mentra-account-settings span { flex: 1; text-align: left; }
.mentra-account-settings svg { width: 20px; height: 20px; color: var(--mentra-ui-text-soft); }
.mentra-account-settings svg:last-child { width: 18px; color: var(--mentra-ui-text-faint); }

.mentra-header-icon { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; }
/* Sizes in pixels: a percentage of the icon's box lets a large image set the box's size instead. */
.mentra-header-icon > * { width: auto; min-width: 20px; height: 20px; }
.mentra-header-icon.tile { border-radius: 8px; }
.mentra-header-icon.tile > * { width: 15px; min-width: 0; height: 15px; object-fit: contain; }
.mentra-header-action {
  display: inline-grid; width: 32px; height: 32px; flex: 0 0 32px; place-items: center; padding: 0; border: 0; border-radius: 50%;
  background: transparent; color: inherit; font: inherit; cursor: pointer;
}
.mentra-header-action svg { width: 20px; height: 20px; }
.mentra-header-action .mentra-avatar { border: 2px solid var(--mentra-ui-accent); }

.mentra-tabs {
  position: relative; isolation: isolate; display: flex; flex-shrink: 0; justify-content: center; height: 64px;
  box-sizing: border-box;
}
.mentra-tabs-surface {
  position: absolute; z-index: -1; top: 0;
  border-top: 1px solid color-mix(in srgb, var(--mentra-ui-text) 10%, transparent);
  background: color-mix(in srgb, var(--mentra-ui-surface) 85%, transparent);
  -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px);
}
.mentra-tabs-row { display: flex; width: 100%; align-items: stretch; }
.mentra-tab {
  display: flex; min-width: 0; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  padding: 0; border: 0; background: transparent; color: var(--mentra-ui-text-muted); font: inherit; font-size: 11px;
  font-weight: 500; cursor: pointer;
}
.mentra-tab-icon { display: inline-grid; width: 48px; height: 32px; place-items: center; border-radius: 24px; transition: background-color 150ms; }
.mentra-tab-icon svg { width: 24px; height: 24px; }
.mentra-tab[aria-selected="true"] { color: var(--mentra-tabs-tint, var(--mentra-ui-accent-text)); }
.mentra-tab[aria-selected="true"] .mentra-tab-icon { background: var(--mentra-tabs-tint, var(--mentra-ui-accent)); color: #ffffff; }
`

/** Adds the SDK components' stylesheet to the page, once. */
export function useMiniappUiStyles(): void {
  useInsertionEffect(() => {
    if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return
    const style = document.createElement("style")
    style.id = STYLE_ID
    style.textContent = MINIAPP_UI_CSS
    document.head.appendChild(style)
  }, [])
}
