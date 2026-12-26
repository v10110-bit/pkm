import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDown, ArrowUp, Check, CircleUserRound, Download, ExternalLink, Files, GitBranch, Layers, Maximize, Minimize,
  Moon, PanelLeft, Search, Sun, X,
} from "lucide-react";
import { Account, AuthGate } from "./Auth";
import { Explorer, FileIcon, QuickSearch } from "./Explorer";
import { GitPanel } from "./GitPanel";
import { GitDiffReview } from "./GitDiffReview";
import { useDrawingSync } from "./drawingSync";
import { changed, DocumentBuffer, editable, fileUrl, isDrawing, problem, readPref, remember } from "./documents";
import { placeTab, tabDropAt, type TabDrop } from "./tabPlacement";
import "./shell.css";

Object.assign(window, { EXCALIDRAW_ASSET_PATH: "/" });

const Markdown = lazy(async () => ({default:(await import("./Markdown")).Markdown}));
const Drawing = lazy(async () => ({default:(await import("./Drawing")).Drawing}));
const dedicated = location.pathname === "/diagram";
const diagram = new URLSearchParams(location.search).get("path") || "";
const mobile = matchMedia("(max-width: 760px)");
const leaf = (path: string) => path.split("/").at(-1)!;
// Vault paths are relative; this prefix reserves a tab identity, not a file path.
const diffPrefix = "/diff/";
const diffFile = (tab:string) => tab.startsWith(diffPrefix) ? tab.slice(diffPrefix.length) : "";
const tabTitle = (tab:string) => diffFile(tab) ? `Diff: ${diffFile(tab)}` : tab;
const buffers = new Map<string, DocumentBuffer>();
const hasUnsavedChanges = (path:string) => buffers.get(path)?.dirty ?? false;
function buffer(path: string) {
  let doc = buffers.get(path);
  if (!doc) { doc = new DocumentBuffer(path); buffers.set(path, doc); }
  return doc;
}
async function flushAll() {
  await Promise.all([...buffers.values()].map(doc => doc.flush()));
}

class EditorBoundary extends Component<{children:ReactNode;doc:DocumentBuffer}> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="vault-error" role="alert">
      <span>This document could not be rendered. Its source is still available.</span>
      <button onClick={()=>this.setState({failed:false})}>Retry editor</button>
      <button onClick={()=>downloadDocument(this.props.doc)}>Download source</button>
    </div>;
  }
}

function downloadDocument(doc:DocumentBuffer) {
  const url = URL.createObjectURL(new Blob([doc.value],{type:isDrawing(doc.path)?"application/json":"text/plain"}));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = leaf(doc.path);
  anchor.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),60000);
}

function Attachment({path}:{path:string}) {
  const [url,setUrl] = useState("");
  const [error,setError] = useState("");
  useEffect(()=>{
    const request = new AbortController();
    let objectUrl = "";
    void fetch(fileUrl(path),{signal:request.signal}).then(async response=>{
      if (!response.ok) throw await problem(response);
      const data = await response.blob();
      if (request.signal.aborted) return;
      if (!["image/png","image/jpeg","image/gif","image/webp","application/pdf"].includes(data.type)) {
        throw new Error("No preview available for this file type.");
      }
      objectUrl = URL.createObjectURL(data);
      setUrl(objectUrl);
    }).catch(e=>{if(!request.signal.aborted)setError(String(e));});
    return ()=>{request.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl);};
  },[path]);
  if (error) return <div className="vault-error" role="alert">{error}</div>;
  if (!url) return <div className="vault-empty">Loading preview…</div>;
  return /\.pdf$/i.test(path) ? <iframe className="vault-pdf" title={path} src={url}/> :
    <div className="vault-image"><img alt={path} src={url}/></div>;
}
type TabMenu = {path:string; opener:HTMLButtonElement; x:number; y:number};
type CloseScope = "all" | "left" | "right";
const tabDragType = "application/x-pkm-tab";

function Tab({path,selected,open,close,onMenu,dropSide,onShift}:{
  path:string;selected:boolean;open:()=>void;close:()=>void;onMenu:(menu:TabMenu)=>void;
  dropSide?:TabDrop["side"];onShift:(after:boolean)=>void;
}) {
  const diff = diffFile(path);
  const doc = buffer(diff ? "" : path);
  useSyncExternalStore(doc.subscribe, doc.snapshot);
  function keyboardMenu(opener:HTMLButtonElement) {
    const {left,bottom} = opener.getBoundingClientRect();
    onMenu({path,opener,x:left,y:bottom});
  }
  return <div className="vault-tab" data-active={selected} data-tab-path={path} data-drop-side={dropSide}
    onContextMenu={event=>{
      event.preventDefault();
      const opener = event.currentTarget.querySelector("button");
      if (!opener) return;
      if (event.clientX || event.clientY) onMenu({path,opener,x:event.clientX,y:event.clientY});
      else keyboardMenu(opener);
    }}>
    <button title={tabTitle(path)} draggable aria-current={selected ? "page" : undefined} aria-haspopup="menu" onClick={open}
      aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight"
      onKeyDown={event=>{
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          keyboardMenu(event.currentTarget);
        } else if (event.altKey && event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.preventDefault();
          onShift(event.key === "ArrowRight");
        }
      }}>
      <FileIcon path={diff || path}/><span>{diff ? `Diff: ${leaf(diff)}` : leaf(path)}</span>{doc.dirty && <b>•</b>}
    </button>
    <button aria-label={`Close ${tabTitle(path)}`} onClick={close}><X size={14}/></button>
  </div>;
}

function TabStrip({tabs,active,open,close,onMenu,reorder,sidebarHint}:{
  tabs:string[];active:string;open:(path:string)=>void;close:(path:string)=>void;
  onMenu:(menu:TabMenu)=>void;reorder:(source:string,target:TabDrop)=>void;sidebarHint:TabDrop | null;
}) {
  const source = useRef<string | null>(null);
  const [hint,setHint] = useState<TabDrop | null>(null);
  const marker = hint ?? sidebarHint;
  const markerPath = marker ? marker.path ?? tabs.at(-1) : undefined;
  function end() {
    source.current = null;
    setHint(null);
  }
  return <div className="vault-strip" data-open-file-drop
    onDragStart={event=>{
      if (!(event.target instanceof Element)) return;
      const path = event.target.closest<HTMLElement>("button[draggable=true]")?.closest<HTMLElement>("[data-tab-path]")?.dataset.tabPath;
      if (!path) return;
      event.dataTransfer.setData(tabDragType,"");
      event.dataTransfer.effectAllowed = "move";
      source.current = path;
    }}
    onDragOver={event=>{
      if (!source.current || !event.dataTransfer.types.includes(tabDragType)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const drop = tabDropAt(event.target instanceof Element ? event.target : null,event.clientX);
      const next = drop?.path === source.current ? null : drop;
      setHint(current=>current?.path === next?.path && current?.side === next?.side ? current : next);
    }}
    onDragLeave={event=>{
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setHint(null);
    }}
    onDrop={event=>{
      if (!source.current || !event.dataTransfer.types.includes(tabDragType)) return;
      event.preventDefault();
      const drop = tabDropAt(event.target instanceof Element ? event.target : null,event.clientX);
      if (drop) reorder(source.current,drop);
      end();
    }}
    onDragEnd={end}>
    {tabs.map((tab,index)=><Tab key={tab} path={tab} selected={tab===active}
      open={()=>open(tab)} close={()=>close(tab)} onMenu={onMenu} dropSide={markerPath === tab ? marker?.side : undefined}
      onShift={after=>{
        const path = tabs[index+(after ? 1 : -1)];
        if (path) reorder(tab,{path,side:after ? "after" : "before"});
      }}/>)}
  </div>;
}

function TabActions({menu,hasLeft,hasRight,dismiss,run}:{
  menu:TabMenu;hasLeft:boolean;hasRight:boolean;dismiss:()=>void;run:(scope:CloseScope)=>void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const panel = ref.current;
    if (!panel) return;
    const {width,height} = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(4,Math.min(menu.x,innerWidth-width-4))}px`;
    panel.style.top = `${Math.max(4,Math.min(menu.y,innerHeight-height-4))}px`;
    panel.querySelector("button")?.focus({preventScroll:true});
    const outside = (event:PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown",outside,true);
    return ()=>document.removeEventListener("pointerdown",outside,true);
  },[menu,dismiss]);
  return <div className="pkm-tree-menu" ref={ref} role="menu" aria-label={`Tab actions for ${tabTitle(menu.path)}`}
    onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) dismiss();}}
    onKeyDown={event=>{
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        menu.opener.focus({preventScroll:true});
        dismiss();
      } else if (["ArrowDown","ArrowUp","Home","End"].includes(event.key)) {
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length-1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    }}>
    <button type="button" role="menuitem" tabIndex={-1} onClick={()=>run("all")}>Close All</button>
    <button type="button" role="menuitem" tabIndex={-1} disabled={!hasLeft} onClick={()=>run("left")}>Close Tabs to the Left</button>
    <button type="button" role="menuitem" tabIndex={-1} disabled={!hasRight} onClick={()=>run("right")}>Close Tabs to the Right</button>
  </div>;
}

function Errors({doc,reload}:{doc:DocumentBuffer;reload:()=>void}) {
  const [message,setMessage] = useState("");
  async function copy() {
    const path = prompt("Save your version to a new path",doc.path.replace(/(\.[^.]+)$/, " (copy)$1"));
    if (!path) return;
    if (path.split(".").pop()?.toLowerCase() !== doc.path.split(".").pop()?.toLowerCase()) {
      setMessage("Keep the original file extension.");
      return;
    }
    try {
      const value = doc.value;
      const response = await fetch(`/api/upload?path=${encodeURIComponent(path)}`,{
        method:"POST", headers:{"X-PKM":"1"}, body:value,
      });
      if (!response.ok) throw await problem(response);
      setMessage(`Snapshot saved as ${path}. Reload to return to the server version.`);
      changed(); reload();
    } catch (e) { setMessage(String(e)); }
  }
  return <div className="vault-error" role="alert">
    <span>{doc.error} {message}</span>
    {doc.dirty && <button onClick={copy}>Save a copy</button>}
    {doc.dirty && <button onClick={()=>downloadDocument(doc)}>Download draft</button>}
    {!doc.conflict && doc.dirty && <button onClick={doc.autosave}>Retry save</button>}
    <button onClick={()=>{
      if (!doc.dirty || confirm("Discard unsaved edits and load the server version?")) void doc.refresh(true);
    }}>{doc.dirty ? "Discard and reload" : "Reload"}</button>
  </div>;
}

function Workspace({ ownerAccess }: { ownerAccess: boolean }) {
  const [{tabs,path:activeTab},setTabState] = useState(()=>({
    tabs:dedicated ? [] : readPref<string[]>("tabs",[]),
    path:dedicated ? diagram : readPref("active",""),
  }));
  const [tabMenu,setTabMenu] = useState<TabMenu | null>(null);
  const [sidebarHint,setSidebarHint] = useState<TabDrop | null>(null);
  const dismissTabMenu = useCallback(()=>setTabMenu(null),[]);
  const [dark,setDark] = useState(()=>readPref("dark",matchMedia("(prefers-color-scheme: dark)").matches));
  const [width,setWidth] = useState(()=>readPref("width",290));
  const [sidebar,setSidebar] = useState(()=>!mobile.matches && readPref("sidebar",true));
  const [git,setGit] = useState(false);
  const [search,setSearch] = useState(false);
  const [account,setAccount] = useState(false);
  const [full,setFull] = useState(false);
  const [epoch,setEpoch] = useState(0);
  const [notice,setNotice] = useState("");
  const reviewPath = dedicated ? "" : diffFile(activeTab);
  const path = reviewPath || activeTab;
  const doc = buffer(reviewPath ? "" : path);
  useSyncExternalStore(doc.subscribe,doc.snapshot);
  const drawing = !reviewPath && isDrawing(path);
  const sync = useDrawingSync(doc);
  const drawingWindow = drawing && dedicated;
  const minimal = full || dedicated;
  const refresh = useCallback(()=>{
    setEpoch(n=>n+1);
    if (editable(doc.path)) void doc.refresh();
    changed();
  },[doc]);
  const open = useCallback((target:string,drop?:TabDrop)=>{
    if (dedicated) return;
    setTabState(old=>({
      tabs:drop ? placeTab(old.tabs,target,drop) : old.tabs.includes(target) ? old.tabs : [...old.tabs,target],
      path:target,
    }));
    setSearch(false);
    if (mobile.matches) setSidebar(false);
  },[]);
  useEffect(()=>{
    if (!dedicated) { remember("tabs",tabs); remember("active",activeTab); }
    document.title = path ? `${reviewPath ? "Diff: " : ""}${leaf(path)} · PKM` : "PKM";
    document.querySelector(".vault-tab[data-active=true]")?.scrollIntoView({block:"nearest",inline:"nearest"});
  },[tabs,activeTab,path,reviewPath]);
  useEffect(()=>{
    remember("dark",dark); remember("width",width);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    if (!mobile.matches && !dedicated) remember("sidebar",sidebar);
  },[dark,width,sidebar]);
  useEffect(()=>{
    if (editable(doc.path)) void doc.refresh();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFull(false);
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === "k" && !minimal) {
        event.preventDefault(); setSearch(true);
      }
      if (event.key.toLowerCase() === "s") {
        event.preventDefault(); event.stopPropagation(); doc.autosave();
      }
    };
    const warn = (event:BeforeUnloadEvent) => {
      if ([...buffers.values()].some(d=>d.dirty)) {
        event.preventDefault(); event.returnValue = true;
      }
    };
    const visibility = () => document.hidden ? doc.autosave() : refresh();
    window.addEventListener("keydown",key,true);
    window.addEventListener("focus",refresh);
    window.addEventListener("beforeunload",warn);
    document.addEventListener("visibilitychange",visibility);
    return ()=>{
      doc.autosave();
      window.removeEventListener("keydown",key,true);
      window.removeEventListener("focus",refresh);
      window.removeEventListener("beforeunload",warn);
      document.removeEventListener("visibilitychange",visibility);
    };
  },[doc,refresh,minimal]);
  async function close(targets:string[], anchor?:string) {
    const results = await Promise.all(targets.filter(target=>!diffFile(target)).map(async target=>{
      const doc = buffer(target);
      return {target,doc,saved:await doc.flush().then(()=>true,()=>false)};
    }));
    const closed = new Set(targets.filter(diffFile));
    const blocked:string[] = [];
    for (const {target,doc,saved} of results) {
      if (buffers.get(target) !== doc) continue;
      if (!saved || doc.dirty) blocked.push(target);
      else {
        closed.add(target);
        buffers.delete(target);
      }
    }
    if (blocked.length) setNotice(`${blocked.length === 1 ? "One tab was" : `${blocked.length} tabs were`} left open because edits could not be saved.`);
    setTabState(current=>{
      const next = current.tabs.filter(t=>!closed.has(t));
      const fallback = blocked.find(t=>next.includes(t))
        ?? (anchor && next.includes(anchor) ? anchor : next.at(-1)) ?? "";
      return {tabs:next,path:closed.has(current.path) ? fallback : current.path};
    });
  }
  function reorder(source:string,target:TabDrop) {
    if (source === target.path) return;
    setTabState(current=>{
      if (!current.tabs.includes(source)) return current;
      return {...current,tabs:placeTab(current.tabs,source,target)};
    });
  }
  function move(from:string,to:string|null) {
    const replace = (p:string) => {
      if (p!==from && !p.startsWith(from+"/")) return p;
      if (buffers.get(p)?.dirty) return p;
      buffers.delete(p);
      return to ? to + p.slice(from.length) : "";
    };
    const next = [...new Set(tabs.map(replace).filter(Boolean))];
    setTabState({tabs:next,path:replace(activeTab) || next.at(-1) || ""});
  }
  function gitChange(deletedPath?:string) {
    if (deletedPath && !hasUnsavedChanges(deletedPath)) {
      buffers.delete(deletedPath);
      setTabState(current=>{
        const tabs = current.tabs.filter(tab=>tab!==deletedPath);
        return {tabs,path:current.path===deletedPath ? tabs.at(-1) || "" : current.path};
      });
    }
    refresh();
  }
  const menuIndex = tabMenu ? tabs.indexOf(tabMenu.path) : -1;
  const Editor = drawing ? Drawing : Markdown;
  return <div className="vault-shell">
    {!minimal && <>
      {sidebar && <button className="vault-scrim" aria-label="Close sidebar" onClick={()=>setSidebar(false)}/>}
      <aside className="vault-side" style={{width}} hidden={!sidebar}>
        <Explorer active={path} onOpen={open} onTabDrop={open} onTabHover={next=>{
          setSidebarHint(current=>current?.path === next?.path && current?.side === next?.side ? current : next);
        }} beforeAction={flushAll} onMove={move} refresh={epoch}
          alternatePanel={git ? <GitPanel beforeAction={flushAll} onChange={gitChange}
            hasUnsavedChanges={hasUnsavedChanges} onReview={target=>open(diffPrefix+target)}/> : undefined}
          header={newButton => <div className="vault-brand"><Layers size={19}/><strong>PKM</strong>
            {newButton}
            <button type="button" aria-label="Search" title="Search (Ctrl or Cmd + K)" onClick={()=>setSearch(true)}><Search/></button>
            <button title="Collapse sidebar" onClick={()=>setSidebar(false)}><PanelLeft/></button>
          </div>}
          navigation={<nav className="vault-switch">
            <button aria-pressed={!git} onClick={()=>setGit(false)}><Files/> Files</button>
            <button aria-pressed={git} onClick={()=>setGit(true)}><GitBranch/> Git</button>
          </nav>}/>
        <div className="vault-resize" onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))setWidth(Math.min(520,Math.max(230,e.clientX)));}}/>
      </aside>
    </>}
    <main className="vault-main">
      {!minimal && <div className="vault-tabs">
        {!sidebar && <button title="Open sidebar" onClick={()=>setSidebar(true)}><PanelLeft/></button>}
        <TabStrip tabs={tabs} active={activeTab} open={open} close={t=>void close([t])}
          onMenu={setTabMenu} reorder={reorder} sidebarHint={sidebarHint}/>
         {ownerAccess && <button title="Account" onClick={()=>setAccount(true)}><CircleUserRound/></button>}
         <button title="Toggle theme" onClick={()=>setDark(!dark)}>{dark ? <Sun/> : <Moon/>}</button>
      </div>}
      {!minimal && tabMenu && menuIndex >= 0 && <TabActions menu={tabMenu}
        hasLeft={menuIndex > 0} hasRight={menuIndex < tabs.length-1} dismiss={dismissTabMenu} run={scope=>{
          tabMenu.opener.focus({preventScroll:true});
          dismissTabMenu();
          void close(scope === "left" ? tabs.slice(0,menuIndex)
            : scope === "right" ? tabs.slice(menuIndex+1) : tabs,tabMenu.path);
        }}/>}
      {path && !reviewPath && <div className="vault-line">
        <FileIcon path={path}/><span title={path}>{path}</span>
        {editable(path) && <button className="vault-status" onClick={doc.autosave} title="Save (Ctrl or Cmd + S)">
          {doc.status==="Saved" && <Check size={14}/>} {doc.status}
        </button>}
        {drawingWindow && <>
          <button type="button" className="vault-sync-action" aria-label="Pull changes" title="Bring in vault-wide GitHub changes. GitHub wins where both sides changed a file."
            disabled={!doc.revision || !!sync.busy} onClick={()=>void sync.run("pull")}>
            <ArrowDown aria-hidden="true"/><span>Pull</span>
          </button>
          <button type="button" className="vault-sync-action"
            aria-label={sync.pushPending ? "Retry push" : "Publish drawing"}
            title={sync.pushPending ? "Retry pushing the existing drawing commit" : "Commit this drawing and its new image assets, then push"}
            disabled={!doc.revision || !!sync.busy} onClick={()=>void sync.run("publish")}>
            <ArrowUp aria-hidden="true"/><span>{sync.pushPending ? "Retry push" : "Publish"}</span>
          </button>
        </>}
        {drawing && <button type="button" aria-label="Download standalone drawing" title="Download standalone drawing with images"
          disabled={!doc.revision} onClick={()=>downloadDocument(doc)}><Download aria-hidden="true"/></button>}
        {drawing && !dedicated && <>
          <button title={full?"Exit fullscreen":"Fullscreen"} onClick={()=>setFull(!full)}>{full?<Minimize/>:<Maximize/>}</button>
          <button title="Open diagram in separate window" onClick={()=>{
            const target = "/diagram?path="+encodeURIComponent(path);
            if (!doc.dirty) window.open(target,"_blank","noopener");
            else void doc.flush().then(()=>window.open(target,"_blank","noopener")).catch(e=>setNotice(String(e)));
          }}><ExternalLink/></button>
        </>}
      </div>}
      {drawingWindow && (sync.busy || sync.feedback) && <div className="vault-sync-toast"
        data-warning={sync.feedback?.warning || undefined}>
        <span role={sync.feedback?.warning ? "alert" : "status"}>
          {sync.busy ? (sync.busy === "pull" ? "Pulling changes…" : "Publishing drawing…") : sync.feedback?.text}
        </span>
        {sync.feedback && <button type="button" aria-label="Dismiss notification" onClick={sync.dismiss}>
          <X size={15} aria-hidden="true"/>
        </button>}
      </div>}
      {notice && <div className="vault-error">{notice}<button onClick={()=>setNotice("")}>Dismiss</button></div>}
      {doc.error && <Errors key={path} doc={doc} reload={()=>setEpoch(n=>n+1)}/>}
      {!path ? <div className="vault-empty">
        <Layers size={34}/><h1>{dedicated?"Missing diagram path":"Open a document"}</h1>
        {!dedicated && <><p>Choose a file from the sidebar or search your vault.</p>
        <button onClick={()=>setSearch(true)}><Search/> Find a file <kbd>Ctrl K</kbd></button></>}
      </div> : reviewPath ? <GitDiffReview key={reviewPath} path={reviewPath} hasUnsavedChanges={hasUnsavedChanges} onChange={gitChange}/> :
      dedicated && !drawing ? <p>Expected a diagram path.</p> :
      editable(path) ? doc.revision && <EditorBoundary key={`${path}:${doc.loadId}`} doc={doc}>
        <Suspense fallback={<p>Loading editor…</p>}>
          <Editor path={path} value={doc.value} onChange={doc.edit} onOpen={open} dark={dark}/>
        </Suspense>
      </EditorBoundary> : <Attachment key={`${path}:${epoch}`} path={path}/>}
    </main>
    {search && <QuickSearch onOpen={open} onClose={()=>setSearch(false)}/>}
    {ownerAccess && account && <Account onClose={()=>setAccount(false)}/>}
  </div>;
}

createRoot(document.getElementById("root")!).render(
  <AuthGate>{mode => <Workspace ownerAccess={mode === "owner"}/>}</AuthGate>
);
