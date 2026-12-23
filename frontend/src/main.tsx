import { Component, lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDown, ArrowUp, Check, CircleUserRound, Download, ExternalLink, Files, GitBranch, Layers, Maximize, Minimize,
  Moon, PanelLeft, Search, Sun, X,
} from "lucide-react";
import { Account, AuthGate } from "./Auth";
import { Explorer, FileIcon, QuickSearch } from "./Explorer";
import { GitPanel } from "./GitPanel";
import { useDrawingSync } from "./drawingSync";
import { changed, DocumentBuffer, editable, fileUrl, isDrawing, problem, readPref, remember } from "./documents";
import "./shell.css";

Object.assign(window, { EXCALIDRAW_ASSET_PATH: "/" });

const Markdown = lazy(async () => ({default:(await import("./Markdown")).Markdown}));
const Drawing = lazy(async () => ({default:(await import("./Drawing")).Drawing}));
const dedicated = location.pathname === "/diagram";
const diagram = new URLSearchParams(location.search).get("path") || "";
const mobile = matchMedia("(max-width: 760px)");
const leaf = (path: string) => path.split("/").at(-1)!;
const buffers = new Map<string, DocumentBuffer>();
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
function Tab({path,selected,open,close}:{
  path:string;selected:boolean;open:()=>void;close:()=>void;
}) {
  const doc = buffer(path);
  useSyncExternalStore(doc.subscribe, doc.snapshot);
  return <div className="vault-tab" data-active={selected}>
    <button title={path} aria-current={selected ? "page" : undefined} onClick={open}>
      <FileIcon path={path}/><span>{leaf(path)}</span>{doc.dirty && <b>•</b>}
    </button>
    <button aria-label={`Close ${path}`} onClick={close}><X size={14}/></button>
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
  const [tabs,setTabs] = useState<string[]>(()=>dedicated ? [] : readPref("tabs",[]));
  const [path,setPath] = useState(()=>dedicated ? diagram : readPref("active",""));
  const [dark,setDark] = useState(()=>readPref("dark",matchMedia("(prefers-color-scheme: dark)").matches));
  const [width,setWidth] = useState(()=>readPref("width",290));
  const [sidebar,setSidebar] = useState(()=>!mobile.matches && readPref("sidebar",true));
  const [git,setGit] = useState(false);
  const [search,setSearch] = useState(false);
  const [account,setAccount] = useState(false);
  const [full,setFull] = useState(false);
  const [epoch,setEpoch] = useState(0);
  const [notice,setNotice] = useState("");
  const doc = buffer(path);
  useSyncExternalStore(doc.subscribe,doc.snapshot);
  const drawing = isDrawing(path);
  const sync = useDrawingSync(doc);
  const drawingWindow = drawing && dedicated;
  const minimal = full || dedicated;
  const refresh = useCallback(()=>{
    setEpoch(n=>n+1);
    if (editable(doc.path)) void doc.refresh();
    changed();
  },[doc]);
  const open = useCallback((target:string)=>{
    if (dedicated) return;
    setTabs(old => old.includes(target) ? old : [...old,target]);
    setPath(target);
    setSearch(false);
    if (mobile.matches) setSidebar(false);
  },[]);
  useEffect(()=>{
    if (!dedicated) { remember("tabs",tabs); remember("active",path); }
    document.title = path ? `${leaf(path)} · PKM` : "PKM";
    document.querySelector(".vault-tab[data-active=true]")?.scrollIntoView({block:"nearest",inline:"nearest"});
  },[tabs,path]);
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
  async function close(target:string) {
    try { await buffer(target).flush(); }
    catch { open(target); return; }
    const next = tabs.filter(t=>t!==target);
    if (target===path) setPath(next.at(-1) || "");
    setTabs(next);
    buffers.delete(target);
  }
  function move(from:string,to:string|null) {
    const replace = (p:string) => {
      if (p!==from && !p.startsWith(from+"/")) return p;
      if (buffers.get(p)?.dirty) return p;
      buffers.delete(p);
      return to ? to + p.slice(from.length) : "";
    };
    const next = [...new Set(tabs.map(replace).filter(Boolean))];
    setTabs(next); setPath(replace(path) || next.at(-1) || "");
  }
  const Editor = drawing ? Drawing : Markdown;
  return <div className="vault-shell">
    {!minimal && sidebar && <>
      <button className="vault-scrim" aria-label="Close sidebar" onClick={()=>setSidebar(false)}/>
      <aside className="vault-side" style={{width}}>
        <Explorer active={path} onOpen={open} beforeAction={flushAll} onMove={move} refresh={epoch}
          alternatePanel={git ? <GitPanel beforeAction={flushAll} onChange={refresh}/> : undefined}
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
        <div className="vault-strip">{tabs.map(t=><Tab key={t} path={t} selected={t===path} open={()=>open(t)} close={()=>void close(t)}/>)}</div>
         {ownerAccess && <button title="Account" onClick={()=>setAccount(true)}><CircleUserRound/></button>}
         <button title="Toggle theme" onClick={()=>setDark(!dark)}>{dark ? <Sun/> : <Moon/>}</button>
      </div>}
      {path && <div className="vault-line">
        <FileIcon path={path}/><span title={path}>{path}</span>
        {editable(path) && <button className="vault-status" onClick={doc.autosave} title="Save (Ctrl or Cmd + S)">
          {doc.status==="Saved" && <Check size={14}/>} {doc.status}
        </button>}
        {drawingWindow && <>
          <button type="button" className="vault-sync-action" aria-label="Pull changes" title="Replace the entire local vault with GitHub, discarding local tracked edits and unpublished commits"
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
      </div> : dedicated && !drawing ? <p>Expected a diagram path.</p> :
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
