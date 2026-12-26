export type TabDrop = {path:string | null; side:"before" | "after"};

export function tabDropAt(hit:Element | null,x:number):TabDrop | null {
  if (!hit?.closest("[data-open-file-drop]")) return null;
  const tab = hit.closest<HTMLElement>("[data-tab-path]");
  if (!tab?.dataset.tabPath) return {path:null,side:"after"};
  const {left,width} = tab.getBoundingClientRect();
  return {path:tab.dataset.tabPath,side:x < left+width/2 ? "before" : "after"};
}

export function placeTab(tabs:string[],path:string,drop:TabDrop) {
  if (path === drop.path) return tabs;
  const next = tabs.filter(t=>t!==path);
  const anchor = drop.path === null ? -1 : next.indexOf(drop.path);
  next.splice(anchor < 0 ? next.length : anchor+(drop.side === "after" ? 1 : 0),0,path);
  return next;
}
