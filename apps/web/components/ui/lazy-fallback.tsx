/**
 * Placeholders for components loaded with next/dynamic. Overlays (modals, editors, the ⌘K panel) render
 * nothing while their code loads, so nothing on the page moves. Tab bodies hold the panel's height with an
 * empty busy region, so the toolbar and the page below do not jump when the tab's code arrives.
 */
export const OverlayFallback = () => null;

export function PanelFallback() {
  return <div className="lazy-panel-fallback" aria-busy="true" style={{ minHeight: '60vh' }} />;
}
