import { test, expect, type Page } from "@playwright/test";
import { TOTP } from "otpauth";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const origin = "http://localhost:18964";
const setup = randomBytes(32).toString("hex");
const password = randomBytes(20).toString("hex");
let dir: string;
let root: string;
let server: ChildProcess;

async function start({initial = false, noAuth = false} = {}) {
  server = spawn(resolve("../backend/target/release/pkm"), [], {
    stdio: ["ignore","ignore","inherit"],
    env: {
      PATH:process.env.PATH, PKM_ROOT:root, PKM_ASSETS:resolve("dist"),
      PKM_LISTEN:"127.0.0.1:18964", PKM_ORIGIN:origin,
      ...(noAuth ? {PKM_AUTH_MODE:"none"} : {
        PKM_DATA:join(dir,"meta"), PKM_AUTH_KEY_FILE:join(dir,"key"),
        PKM_SETUP_TOKEN:initial ? setup : "",
      }),
    },
  });
  await expect.poll(async () => {
    if (server.exitCode !== null) throw new Error("Fixture backend exited");
    return fetch("http://127.0.0.1:18964/health").then(r=>r.ok).catch(()=>false);
  }).toBe(true);
}
async function stop() {
  if (server?.exitCode === null && server.signalCode === null) {
    const exit = once(server,"exit");
    server.kill("SIGTERM");
    await exit;
  }
}
test.beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"vault-e2e-"));
  root = join(dir,"checkout");
  mkdirSync(join(dir,"meta"));
  writeFileSync(join(dir,"key"),randomBytes(32).toString("hex"),{mode:0o600});
  execFileSync("git",["init","-q","-b","main",root]);
  execFileSync("git",["-C",root,"config","user.name","Test"]);
  execFileSync("git",["-C",root,"config","user.email","test@localhost"]);
  writeFileSync(join(root,"Existing.md"),"# Existing\n");
});
test.afterEach(async () => {
  await stop();
  if (dir) rmSync(dir,{recursive:true,force:true});
});

async function create(page: Page, path: string, type: string) {
  await page.getByRole("button",{name:"New",exact:true}).click();
  await page.locator(".pkm-type-options label").filter({hasText:type}).click();
  await page.getByPlaceholder("IT/Network/HTTP").fill(path);
  await page.getByRole("button",{name:"Create",exact:true}).click();
  await expect(page.locator(".vault-line>span")).toContainText(path);
}

async function expectAlignedDividers(page: Page) {
  const [sidebarHeader, mainHeader, sidebarTabs, documentToolbar] = await page.evaluate(() =>
    [".vault-brand",".vault-tabs",".vault-switch",".vault-line"]
      .map(selector => document.querySelector(selector)?.getBoundingClientRect().bottom)
  );
  expect(sidebarHeader).toBeDefined();
  expect(sidebarHeader).toBe(mainHeader);
  expect(sidebarTabs).toBeDefined();
  expect(sidebarTabs).toBe(documentToolbar);
}

test("Markdown enables prose input and red editing highlights without changing Mermaid", async ({page}) => {
  writeFileSync(join(root,"Flow.mmd"),"flowchart LR\nA --> B\n");
  await start({noAuth:true});
  await page.addInitScript(()=>localStorage.setItem("vault:dark","false"));
  await page.goto(origin);
  const tree = page.getByRole("tree",{name:"Workspace files"});
  await tree.getByTitle("Existing.md",{exact:true}).click();
  const markdown = page.getByRole("textbox",{name:"Markdown source"});
  await expect(markdown).toHaveAttribute("inputmode","text");
  await expect(markdown).toHaveAttribute("spellcheck","true");
  await expect(markdown).toHaveAttribute("autocorrect","on");
  await expect(markdown).toHaveAttribute("writingsuggestions","true");
  const highlight = page.locator(".cm-selectionBackground").first();
  const caret = page.locator(".cm-cursor-primary").first();
  const activeLine = page.locator(".cm-activeLine");
  await markdown.press("Home");
  await expect(caret).toHaveCSS("border-left-color","rgb(185, 28, 55)");
  await expect(activeLine).toHaveCSS("background-color","rgb(252, 232, 235)");
  await expect(page.locator(".cm-lineNumbers .cm-activeLineGutter")).toHaveCSS("background-color","rgb(252, 232, 235)");
  await markdown.press("Shift+ArrowRight");
  await expect.poll(()=>page.evaluate(()=>getSelection()?.toString())).toBe("#");
  await expect(highlight).toHaveCSS("background-color","rgb(245, 161, 170)");
  await expect(page.locator(".cm-activeLine")).toHaveCSS("background-color","rgba(0, 0, 0, 0)");
  await page.getByTitle("Toggle theme",{exact:true}).click();
  await expect(highlight).toHaveCSS("background-color","rgb(115, 43, 58)");
  await markdown.press("Home");
  await expect(caret).toHaveCSS("border-left-color","rgb(255, 130, 145)");
  await expect(activeLine).toHaveCSS("background-color","rgb(57, 35, 48)");
  await markdown.press("Shift+ArrowRight");
  await expect(highlight).toHaveCSS("background-color","rgb(115, 43, 58)");
  await expect(page.locator(".cm-activeLine")).toHaveCSS("background-color","rgba(0, 0, 0, 0)");

  await tree.getByTitle("Flow.mmd",{exact:true}).click();
  const mermaid = page.getByRole("textbox",{name:"Mermaid source"});
  await expect(mermaid).toHaveAttribute("spellcheck","false");
  await expect(mermaid).toHaveAttribute("autocorrect","off");
  await expect(mermaid).toHaveAttribute("writingsuggestions","false");
  await mermaid.press("Home");
  await expect(caret).not.toHaveCSS("border-left-color","rgb(255, 130, 145)");
  await expect(activeLine).not.toHaveCSS("background-color","rgb(57, 35, 48)");
  await mermaid.press("Control+a");
  await expect(highlight).not.toHaveCSS("background-color","rgb(115, 43, 58)");
});

test("the iPhone selection path uses the red native Markdown highlight", async ({page}) => {
  await start({noAuth:true});
  await page.addInitScript(()=>{
    // Exercise the iOS drawing path in Chromium without claiming to emulate the native keyboard.
    Object.defineProperty(navigator,"vendor",{value:"Apple Computer, Inc."});
    Object.defineProperty(navigator,"userAgent",{value:"Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"});
    localStorage.setItem("vault:dark","false");
  });
  await page.goto(origin);
  await page.getByRole("treeitem",{name:/Existing/}).click();
  const markdown = page.getByRole("textbox",{name:"Markdown source"});
  await markdown.press("Shift+ArrowRight");
  await expect.poll(()=>page.evaluate(()=>getSelection()?.toString())).toBe("#");
  const nativeHighlight = ()=>markdown.locator(".cm-line").first().evaluate(
    line=>getComputedStyle(line.querySelector("span") ?? line,"::selection").backgroundColor,
  );
  await expect(page.locator(".cm-selectionBackground")).toHaveCount(0);
  await expect.poll(nativeHighlight).toBe("rgb(245, 161, 170)");
  await page.getByTitle("Toggle theme",{exact:true}).click();
  await expect.poll(nativeHighlight).toBe("rgb(115, 43, 58)");
});

test("owner, nested notes, conflict recovery, separate diagram and restart",async ({page,context})=>{
  test.setTimeout(90000);
  await start({initial:true});
  const errors: string[] = [];
  page.on("pageerror", e=>errors.push(e.message));
  await page.goto(origin);
  expect((await page.request.get(origin+"/api/tree?path=")).status()).toBe(401);
  const status = await page.request.get(`${origin}/api/auth/status`);
  expect(await status.json()).toEqual({mode:"owner",configured:false,setupAvailable:true,username:null});
  await page.locator("[name=token]").fill(setup);
  await page.locator("[name=username]").fill("owner");
  await page.locator("[name=password]").fill(password);
  await page.getByText("Continue",{exact:true}).click();
  const key = await page.locator(".pkm-auth-enrollment code").textContent();
  const token = new TOTP({secret:key!});
  const enrollmentCode = token.generate();
  await page.locator("[name=code]").fill(enrollmentCode);
  await page.getByText("Continue",{exact:true}).click();
  await expect(page.getByRole("treeitem",{name:/Existing/})).toBeVisible();
  await expect(page.locator(".vault-brand strong")).toHaveText("PKM");
  const headers = {"X-PKM":"1", Origin:origin};
  for (const route of ["recover", "recover/confirm", "recovery-codes"]) {
    expect([404,405]).toContain((await page.request.post(`${origin}/api/auth/${route}`,{headers,data:{}})).status());
  }
  const login = await page.request.post(origin+"/api/auth/login",{headers,data:{username:"owner",password}});
  const {challenge} = await login.json();
  const replay = await page.request.post(origin+"/api/auth/login/confirm",{headers,data:{challenge,code:enrollmentCode}});
  expect(replay.ok()).toBe(false);
  const url = origin+"/api/file?path=Existing.md";
  expect((await page.request.put(url,{data:"no origin"})).status()).toBe(403);
  expect((await page.request.get(origin+"/api/file?path=.git/config")).ok()).toBe(false);
  await create(page,"IT/Network/HTTP","Markdown");
  await expectAlignedDividers(page);
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.insertText("# HTTP\nA short note");
  const file = join(root,"IT/Network/HTTP.md");
  await expect.poll(()=>readFileSync(file,"utf8")).toContain("A short note");
  await expect(page.locator(".vault-status")).toHaveText("Saved");
  await page.route("**/api/file?*",route=>route.request().method()==="PUT"?route.abort():route.continue());
  await page.keyboard.insertText(" with a retained edit");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".vault-status")).toHaveText("Save failed");
  await expect(editor).toContainText("retained edit");
  await page.unroute("**/api/file?*");
  await page.getByText("Retry save").click();
  await expect(page.locator(".vault-status")).toHaveText("Saved");
  expect(readFileSync(file,"utf8")).toContain("retained edit");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\nSee [[Existing]]\n\n```mermaid\nflowchart LR\n  Browser --> Server\n```\n");
  await page.keyboard.press("Control+s");
  await page.getByRole("button",{name:"Split",exact:true}).click();
  await expect(page.locator(".md-preview h1")).toHaveText("HTTP");
  await expect(page.locator(".md-mermaid-image")).toBeVisible();
  await page.screenshot({path:test.info().outputPath("workspace.png")});
  const result = await page.request.get(origin+"/api/search?mode=text&q=short");
  expect((await result.json())[0].path).toBe("IT/Network/HTTP.md");
  const saved = await page.request.get(origin+"/api/file?path=IT/Network/HTTP.md");
  const replacement = await page.request.put(saved.url(), {
    headers:{"X-PKM":"1", Origin:origin, "If-Match":saved.headers().etag},data:"Changed elsewhere",
  });
  expect(replacement.ok()).toBe(true);
  await editor.click();
  await page.keyboard.insertText(" local");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".vault-status")).toHaveText("Conflict");
  expect(readFileSync(file,"utf8")).toBe("Changed elsewhere");
  page.once("dialog", dialog=>dialog.accept("Copy.md"));
  await page.getByText("Save a copy").click();
  await expect(page.getByText(/Snapshot saved/)).toBeVisible();
  expect(readFileSync(join(root,"Copy.md"),"utf8")).toContain("local");
  page.once("dialog", dialog=>dialog.accept());
  await page.getByText("Discard and reload").click();
  await expect(editor).toContainText("Changed elsewhere");

  await expect(page.getByTitle("Open Git review")).toHaveCount(0);
  await page.locator(".vault-switch").getByText("Git").click();
  const gitReview = page.getByRole("region",{name:"Git review"});
  const actions = gitReview.getByRole("group",{name:"Git actions"});
  await expect(actions.getByRole("button",{name:"Pull"})).toBeDisabled();
  await expect(actions.getByRole("button",{name:"Push",exact:true})).toBeDisabled();
  await expect(gitReview.getByText("main",{exact:true})).toHaveCount(0);
  await expect(gitReview.getByRole("button",{name:/^(Fetch|Refresh)$/})).toHaveCount(0);
  const commit = actions.getByRole("button",{name:"Commit",exact:true});
  await expect(commit).toBeDisabled();
  const tree = page.getByRole("list",{name:"Changed files"});
  const folder = tree.locator("summary").filter({hasText:"Network"});
  const row = tree.getByTitle("IT/Network/HTTP.md",{exact:true});
  const include = tree.getByRole("checkbox",{name:"Include IT/Network/HTTP.md",exact:true});
  await expect(row).toBeVisible();
  await folder.click();
  await expect(row).toBeHidden();
  await folder.press("Enter");
  await expect(include).toBeEnabled();
  await row.click();
  const diff = page.getByRole("region",{name:/Diff for/});
  await expect(diff).toContainText("Changed elsewhere");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button",{name:"Close Diff: IT/Network/HTTP.md",exact:true}).click();
  await expect(diff).toBeHidden();
  await expect(include).not.toBeChecked();
  await include.check();
  await expect(page.getByLabel("Include Copy.md")).not.toBeChecked();
  await page.getByLabel("Commit message").fill("Test selective commit");
  await commit.click();
  await expect(page.getByText("Commit created.")).toBeVisible();
  expect(execFileSync("git",["-C",root,"ls-tree","-r","--name-only","HEAD"],{encoding:"utf8"})).toBe("IT/Network/HTTP.md\n");
  await page.locator(".vault-switch").getByText("Files").click();

  await create(page,"IT/Network/TCP","Excalidraw");
  await expect(page.locator(".drawing-canvas canvas").first()).toBeVisible();
  const popup = context.waitForEvent("page");
  await page.getByTitle("Open diagram in separate window").click();
  const window = await popup;
  window.on("pageerror",e=>errors.push(e.message));
  await expect(window.locator(".vault-side")).toHaveCount(0);
  const canvas = window.locator("canvas.interactive");
  await expect(canvas).toBeVisible();
  await page.close();
  await window.locator('label:has([data-testid="toolbar-rectangle"])').click({timeout:4000});
  await window.mouse.move(350,290);
  await window.mouse.down();
  await window.mouse.move(540,430,{steps:10});
  await window.mouse.up();
  await window.screenshot({path:test.info().outputPath("canvas.png")});
  expect(errors).toEqual([]);
  const scene = join(root,"IT/Network/TCP.excalidraw");
  await expect.poll(()=>JSON.parse(readFileSync(scene,"utf8")).elements.length).toBeGreaterThan(0);
  const bytes = readFileSync(scene,"utf8");
  const camera = () => window.evaluate(()=>localStorage.getItem("pkm:diagram-camera:IT/Network/TCP.excalidraw"));
  await expect.poll(camera).toBeTruthy();
  const initialCamera = await camera();
  await window.mouse.wheel(0,100);
  await expect.poll(camera).not.toBe(initialCamera);
  const before = await camera();
  await stop();
  await start();
  await window.reload();
  await expect(canvas).toBeVisible();
  await expect.poll(camera).toBe(before);
  await expect(window.locator(".vault-status")).toHaveText("Saved");
  expect(readFileSync(scene,"utf8")).toBe(bytes);
  expect(readFileSync(join(root,"Existing.md"),"utf8")).toBe("# Existing\n");
  const next = await context.newPage();
  await next.setViewportSize({width:390,height:844});
  await next.goto(origin);
  await expect(next.locator(".vault-line>span")).toHaveText("IT/Network/TCP.excalidraw");
  await next.locator(".vault-tabs").getByTitle("Account",{exact:true}).click();
  await next.getByText("Sign out",{exact:true}).click();
  await expect(next.locator("[name=password]")).toBeVisible();
  expect((await next.request.get(url)).status()).toBe(401);
  await next.locator("[name=username]").fill("owner");
  await next.locator("[name=password]").fill(password);
  await next.getByText("Continue",{exact:true}).click();
  await expect(next.locator("[name=code]")).toBeVisible();
  expect((await next.request.get(url)).status()).toBe(401);
  await next.locator("[name=code]").fill(token.generate({timestamp:Date.now()+30000}));
  await next.getByText("Continue",{exact:true}).click();
  await expect(next.locator(".vault-line>span")).toBeVisible();
  expect((await next.request.get(url)).status()).toBe(200);
  await next.keyboard.press("Control+k");
  await next.getByLabel("Search filenames").fill("Existing");
  await expect(next.getByRole("option")).toHaveCount(1);
  await next.keyboard.press("Enter");
  await expect(next.locator(".vault-line>span")).toHaveText("Existing.md");
  expect(errors).toEqual([]);
});

test("no-auth mode opens the workspace without credentials and keeps origin checks", async ({page}) => {
  await start({noAuth:true});
  await page.goto(origin);
  await expect(page.locator(".vault-brand strong")).toHaveText("PKM");
  await expect(page.getByTitle("Account",{exact:true})).toHaveCount(0);
  const status = await page.request.get(`${origin}/api/auth/status`);
  expect(await status.json()).toEqual({mode:"none",configured:false,setupAvailable:false,username:null});
  expect([404,405]).toContain((await page.request.post(`${origin}/api/auth/login`,{
    headers:{"X-PKM":"1",Origin:origin},data:{username:"owner",password},
  })).status());
  const file = `${origin}/api/file?path=Existing.md`;
  expect((await page.request.get(file)).status()).toBe(200);
  expect((await page.request.put(file,{data:"no origin"})).status()).toBe(403);
  await create(page,"Walkthrough","Markdown");
  await expect(page).toHaveTitle("Walkthrough.md · PKM");
  const handle = await page.locator(".vault-resize").evaluate(element => {
    const {x,y,width,height} = element.getBoundingClientRect();
    return {x:x+width/2,y:y+height/2};
  });
  await page.mouse.move(handle.x,handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x+160,handle.y);
  await page.mouse.up();
  const sidebar = await page.locator(".vault-side").evaluate(element => element.clientWidth);
  expect(sidebar).toBeGreaterThan(400);
  expect(await page.locator(".pkm-explorer").evaluate(element => element.clientWidth)).toBe(sidebar);
});

test("desktop explorer renames and drags files and folders without overwriting", async ({page}) => {
  mkdirSync(join(root,"Archive"));
  mkdirSync(join(root,"Project","Nested"),{recursive:true});
  writeFileSync(join(root,"Archive","Existing.md"),"# Different note\n");
  writeFileSync(join(root,"Project","Nested","Keep.md"),"# Keep\n");
  await start({noAuth:true});
  await page.goto(origin);

  const tree = page.getByRole("tree",{name:"Workspace files"});
  const row = (path: string) => tree.getByTitle(path,{exact:true});
  const center = (element: Element) => {
    const {x,y,width,height} = element.getBoundingClientRect();
    return {x:x+width/2,y:y+height/2};
  };
  const existing = await row("Existing.md").evaluate(center);
  const archive = await row("Archive").evaluate(center);
  await page.mouse.move(existing.x,existing.y);
  await page.mouse.down();
  await page.mouse.move(archive.x,archive.y,{steps:10});
  await expect(row("Archive/Existing.md")).toBeVisible();
  await page.mouse.up();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(readFileSync(join(root,"Archive","Existing.md"),"utf8")).toBe("# Different note\n");
  expect(readFileSync(join(root,"Existing.md"),"utf8")).toBe("# Existing\n");
  await row("Existing.md").click();
  await row("Existing.md").click({button:"right"});
  await page.getByRole("menuitem",{name:"Rename",exact:true}).click();
  const rename = page.getByRole("dialog",{name:"Rename",exact:true});
  await rename.locator("input").fill("Renamed.md");
  await rename.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(page.locator(".vault-line>span")).toHaveText("Renamed.md");
  await row("Renamed.md").dragTo(row("Archive"),{steps:10});
  await expect(page.locator(".vault-line>span")).toHaveText("Archive/Renamed.md");
  expect(readFileSync(join(root,"Archive","Renamed.md"),"utf8")).toBe("# Existing\n");

  await row("Project").click();
  await row("Project").dragTo(row("Project/Nested"),{steps:10});
  await expect(tree.locator("[data-dnd-dragging]")).toHaveCount(0);
  await expect(row("Project/Nested")).toBeVisible();
  await row("Project").dragTo(row("Archive"),{steps:10});
  await expect(row("Archive/Project")).toBeVisible();
  expect(existsSync(join(root,"Project"))).toBe(false);
  expect(readFileSync(join(root,"Archive","Project","Nested","Keep.md"),"utf8")).toBe("# Keep\n");
  await row("Archive/Project").press("Shift+F10");
  await page.getByRole("menuitem",{name:"Rename",exact:true}).click();
  await rename.locator("input").fill("Archive/Renamed Project");
  await rename.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(row("Archive/Renamed Project")).toBeVisible();

  const source = await row("Archive/Renamed Project").evaluate(center);
  await page.mouse.move(source.x,source.y);
  await page.mouse.down();
  await page.mouse.move(source.x+12,source.y,{steps:4});
  await expect(page.getByText("Workspace root",{exact:true})).toHaveCount(0);
  const target = await tree.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.bottom-65};
  });
  await page.mouse.move(target.x,target.y);
  await page.mouse.move(target.x+1,target.y);
  await page.mouse.up();
  await expect(row("Renamed Project")).toBeVisible();
  expect(readFileSync(join(root,"Renamed Project","Nested","Keep.md"),"utf8")).toBe("# Keep\n");
  await row("Archive/Existing.md").click({button:"right"});
  const deleteItem = page.getByRole("menuitem",{name:"Delete",exact:true});
  await page.getByRole("menuitem",{name:"Rename",exact:true}).press("ArrowDown");
  expect(await deleteItem.evaluate(element => element === document.activeElement)).toBe(true);
  await deleteItem.press("Enter");
  await page.getByRole("dialog",{name:"Delete item"}).getByRole("button",{name:"Delete",exact:true}).click();
  await expect(row("Archive/Existing.md")).toHaveCount(0);
  expect(existsSync(join(root,"Archive","Existing.md"))).toBe(false);
});

test("sidebar files drop at the chosen tab position without moving or duplicating files", async ({page}) => {
  mkdirSync(join(root,"Folder"));
  writeFileSync(join(root,"Second.md"),"# Second\n");
  await start({noAuth:true});
  await page.goto(origin);

  const tree = page.getByRole("tree",{name:"Workspace files"});
  const strip = page.locator(".vault-strip");
  const tabs = strip.locator(".vault-tab span");
  const row = (name:string) => tree.getByTitle(name,{exact:true});
  const drop = (name:string) => row(name).dragTo(strip,{steps:10});
  await drop("Existing.md");
  await expect(tabs).toHaveText(["Existing.md"]);
  const second = (await row("Second.md").boundingBox())!;
  const firstTab = (await strip.locator('[data-tab-path="Existing.md"]').boundingBox())!;
  await page.mouse.move(second.x+second.width/2,second.y+second.height/2);
  await page.mouse.down();
  await page.mouse.move(firstTab.x+5,firstTab.y+20,{steps:12});
  await expect(strip.locator('[data-tab-path="Existing.md"]')).toHaveAttribute("data-drop-side","before");
  await page.mouse.up();
  await expect(tabs).toHaveText(["Second.md","Existing.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Second.md");
  await row("Existing.md").dragTo(strip.locator('[data-tab-path="Second.md"]'),{
    targetPosition:{x:5,y:20},steps:10,
  });
  await expect(tabs).toHaveText(["Existing.md","Second.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Existing.md");
  await drop("Folder");
  await expect(tree.locator("[data-dnd-dragging]")).toHaveCount(0);
  await expect(tabs).toHaveText(["Existing.md","Second.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Existing.md");
  expect(readFileSync(join(root,"Second.md"),"utf8")).toBe("# Second\n");
});

test("open tabs can be reordered without changing the active document", async ({page}) => {
  for (const name of ["First","Second","Third"]) writeFileSync(join(root,`${name}.md`),`# ${name}\n`);
  await start({noAuth:true});
  await page.goto(origin);
  const tree = page.getByRole("tree",{name:"Workspace files"});
  const strip = page.locator(".vault-strip");
  const tabs = strip.locator(".vault-tab span");
  const tab = (name:string) => strip.getByTitle(`${name}.md`,{exact:true});
  const edge = (name:string) => strip.locator(`[data-tab-path="${name}.md"]`);
  for (const name of ["First","Second","Third"]) await tree.getByTitle(`${name}.md`,{exact:true}).click();

  await tab("Third").dragTo(edge("First"),{targetPosition:{x:5,y:20},steps:12});
  await expect(tabs).toHaveText(["Third.md","First.md","Second.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Third.md");
  await tab("First").dragTo(edge("Second"),{
    targetPosition:{x:(await edge("Second").boundingBox())!.width-5,y:20},steps:12,
  });
  await expect(tabs).toHaveText(["Third.md","Second.md","First.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Third.md");

  await tab("Third").dragTo(page.locator(".vault-line"),{steps:12});
  await expect(tabs).toHaveText(["Third.md","Second.md","First.md"]);
  await tab("First").press("Alt+Shift+ArrowLeft");
  await expect(tabs).toHaveText(["Third.md","First.md","Second.md"]);
  await page.reload();
  await expect(tabs).toHaveText(["Third.md","First.md","Second.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Third.md");
});

test("tab context actions use the clicked tab and keep drafts that fail to save", async ({page}) => {
  for (const name of ["Left","Middle","Right"]) writeFileSync(join(root,`${name}.md`),`# ${name}\n`);
  await start({noAuth:true});
  await page.goto(origin);
  const tree = page.getByRole("tree",{name:"Workspace files"});
  const strip = page.locator(".vault-strip");
  const tabs = strip.locator(".vault-tab span");
  const tab = (name:string) => strip.getByTitle(`${name}.md`,{exact:true});
  for (const name of ["Left","Middle","Right"]) await tree.getByTitle(`${name}.md`,{exact:true}).click();

  await tab("Middle").click({button:"right"});
  await page.getByRole("menuitem",{name:"Close Tabs to the Left"}).click();
  await expect(tabs).toHaveText(["Middle.md","Right.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Right.md");

  await tab("Middle").press("Shift+F10");
  await expect(page.getByRole("menuitem",{name:"Close Tabs to the Left"})).toBeDisabled();
  const right = page.getByRole("menuitem",{name:"Close Tabs to the Right"});
  await page.getByRole("menuitem",{name:"Close All",exact:true}).press("ArrowDown");
  await expect(right).toBeFocused();
  await right.press("Enter");
  await expect(tabs).toHaveText(["Middle.md"]);
  await expect(page.locator(".vault-line>span")).toHaveText("Middle.md");

  await page.route("**/api/file?*",route=>route.request().method()==="PUT"?route.abort():route.continue());
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.insertText("Unsaved draft");
  await tree.getByTitle("Right.md",{exact:true}).click();
  await tab("Right").click({button:"right"});
  await page.getByRole("menuitem",{name:"Close All",exact:true}).click();
  await expect(tabs).toHaveText(["Middle.md"]);
  await expect(editor).toContainText("Unsaved draft");
  await expect(page.getByText("One tab was left open because edits could not be saved.")).toBeVisible();
  expect(readFileSync(join(root,"Middle.md"),"utf8")).toBe("# Middle\n");

  await page.unroute("**/api/file?*");
  await tab("Middle").click({button:"right"});
  await page.getByRole("menuitem",{name:"Close All",exact:true}).click();
  await expect(tabs).toHaveCount(0);
  expect(readFileSync(join(root,"Middle.md"),"utf8")).toContain("Unsaved draft");
});

test("dragging at the explorer edge scrolls to an offscreen folder", async ({page}) => {
  mkdirSync(join(root,"00 Source"));
  writeFileSync(join(root,"00 Source","Keep.md"),"# Keep\n");
  for (let i=1;i<=38;i++) mkdirSync(join(root,`${String(i).padStart(2,"0")} Folder`));
  mkdirSync(join(root,"zz Destination"));
  await start({noAuth:true});
  await page.goto(origin);

  const tree = page.getByRole("tree",{name:"Workspace files"});
  const source = tree.getByTitle("00 Source",{exact:true});
  const destination = tree.getByTitle("zz Destination",{exact:true});
  await expect(source).toBeVisible();
  const point = await source.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};
  });
  const edge = await tree.evaluate(element => element.getBoundingClientRect().bottom-8);
  expect(await destination.evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(edge);
  await page.mouse.move(point.x,point.y);
  await page.mouse.down();
  await page.mouse.move(point.x+14,point.y,{steps:5});
  await page.mouse.move(point.x,edge,{steps:12});
  await expect.poll(() => tree.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await expect.poll(() => tree.evaluate(element => element.scrollHeight-element.clientHeight-element.scrollTop),{timeout:10000})
    .toBeLessThanOrEqual(2);
  const end = await destination.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};
  });
  await page.mouse.move(end.x,end.y,{steps:3});
  await page.mouse.up();
  await expect(tree.getByTitle("zz Destination/00 Source",{exact:true})).toBeVisible();
  expect(readFileSync(join(root,"zz Destination","00 Source","Keep.md"),"utf8")).toBe("# Keep\n");
});

test("small touch viewport supports search, editing, item actions, Git and drawings", async ({browser}) => {
  mkdirSync(join(root,"Inbox"));
  await start({noAuth:true});
  const phone = await browser.newContext({viewport:{width:320,height:680},hasTouch:true,isMobile:true});
  try {
    const page = await phone.newPage();
    await page.goto(origin);
    const top = page.locator(".vault-tabs");
    await expect(top.getByTitle("Toggle theme",{exact:true})).toBeVisible();
    await expect(top.getByRole("button",{name:/Search/})).toHaveCount(0);
    await page.getByTitle("Open sidebar",{exact:true}).tap();
    await page.locator(".vault-brand").getByRole("button",{name:"Search",exact:true}).tap();
    await page.getByLabel("Search filenames").fill("Existing");
    await page.getByRole("option",{name:/Existing/}).tap();
    await expect(page.locator(".vault-line>span")).toHaveText("Existing.md");
    await expect(page.getByTitle("Refresh from disk",{exact:true})).toHaveCount(0);
    await page.getByRole("button",{name:"Split",exact:true}).tap();
    await expect(page.locator(".md-preview h1")).toHaveText("Existing");
    await page.getByRole("button",{name:"Outline",exact:true}).tap();
    const outline = page.getByRole("complementary",{name:"Outline"});
    await outline.getByRole("button",{name:"Existing",exact:true}).tap();
    await expect(outline).toBeHidden();
    await page.locator(".cm-content").tap();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("\nEdited on a narrow screen.");
    await page.getByTitle("Save (Ctrl or Cmd + S)",{exact:true}).tap();
    await expect.poll(() => readFileSync(join(root,"Existing.md"),"utf8")).toContain("Edited on a narrow screen.");

    await page.getByTitle("Open sidebar",{exact:true}).tap();
    const item = page.getByRole("tree").getByTitle("Existing.md",{exact:true});
    await expectAlignedDividers(page);
    await item.evaluate(element => {
      const {x,y,width,height} = element.getBoundingClientRect();
      element.dispatchEvent(new PointerEvent("pointerdown",{
        bubbles:true,pointerType:"touch",clientX:x+width/2,clientY:y+height/2,
      }));
    });
    const renameItem = page.getByRole("menuitem",{name:"Rename",exact:true});
    await expect(renameItem).toBeVisible();
    await item.evaluate(element => element.dispatchEvent(new PointerEvent("pointerup",{bubbles:true,pointerType:"touch"})));
    await renameItem.tap();
    const move = page.getByRole("dialog",{name:"Rename",exact:true});
    await move.locator("input").fill("Inbox/Phone note.md");
    await move.getByRole("button",{name:"Rename",exact:true}).tap();
    await expect(page.getByRole("tree").getByTitle("Inbox/Phone note.md",{exact:true})).toBeVisible();
    expect(readFileSync(join(root,"Inbox","Phone note.md"),"utf8")).toContain("Edited on a narrow screen.");

    await page.getByRole("button",{name:"Git",exact:true}).tap();
    await expect(page.locator(".vault-brand").getByRole("button",{name:"New",exact:true})).toBeVisible();
    const actions = page.getByRole("group",{name:"Git actions"});
    await expect(actions.getByRole("button",{name:"Commit",exact:true})).toBeVisible();
    const changedFiles = page.getByRole("list",{name:"Changed files"});
    const inboxSelection = changedFiles.getByRole("checkbox",{name:"Include Inbox/Phone note.md"});
    await inboxSelection.tap();
    await expect(inboxSelection).toBeChecked();
    await page.getByRole("button",{name:"Files",exact:true}).tap();
    await create(page,"Sketch","Excalidraw");
    await expect(page.locator(".drawing-canvas canvas").first()).toBeVisible();
    await page.getByTitle("Fullscreen",{exact:true}).tap();
    await page.getByTitle("Exit fullscreen",{exact:true}).tap();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    const newWindow = phone.waitForEvent("page");
    await page.getByTitle("Open diagram in separate window",{exact:true}).tap();
    const drawing = await newWindow;
    await expect(drawing.getByRole("button",{name:"Pull changes",exact:true})).toBeEnabled();
    await expect(drawing.getByRole("button",{name:"Publish drawing",exact:true})).toBeEnabled();
    expect(await drawing.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  } finally {
    await phone.close();
  }
});

test("New switches between blank item types and files from the drop zone or picker", async ({page}) => {
  await start({noAuth:true});
  await page.goto(origin);
  const newItem = page.locator(".vault-brand").getByRole("button",{name:"New",exact:true});
  await newItem.click();
  const dialog = page.getByRole("dialog",{name:"Create item",exact:true});
  const drop = dialog.getByRole("button",{name:"Choose a file",exact:true});
  const type = dialog.getByRole("radio",{name:"Markdown",exact:true});
  const path = dialog.getByRole("textbox",{name:"Path",exact:true});
  const dropped = {name:"Dropped.md",mimeType:"text/markdown",buffer:Buffer.from("# Dropped\n")};
  await expect(dialog.getByRole("button",{name:"Create",exact:true})).toBeDisabled();
  await type.check();
  await drop.drop({files:dropped});
  await expect(type).not.toBeChecked();
  await expect(path).toHaveValue("Dropped.md");
  await type.check();
  await expect(drop).toHaveText("Drop a file or choose one");
  await expect(path).toHaveValue("");
  await drop.drop({files:dropped});
  await dialog.getByRole("button",{name:"Add",exact:true}).click();
  await expect(page.locator(".vault-line>span")).toHaveText("Dropped.md");
  expect(readFileSync(join(root,"Dropped.md"),"utf8")).toBe("# Dropped\n");

  await newItem.click();
  await dialog.getByRole("radio",{name:"Folder",exact:true}).check();
  const choose = page.waitForEvent("filechooser");
  await drop.click();
  await (await choose).setFiles({name:"Picked.md",mimeType:"text/markdown",buffer:Buffer.from("# Picked\n")});
  await expect(dialog.getByRole("radio",{name:"Folder",exact:true})).not.toBeChecked();
  await expect(path).toHaveValue("Picked.md");
  await dialog.getByRole("button",{name:"Add",exact:true}).click();
  await expect(page.locator(".vault-line>span")).toHaveText("Picked.md");
  expect(readFileSync(join(root,"Picked.md"),"utf8")).toBe("# Picked\n");
});

test("dropping OS files onto a nested folder imports editable documents without overwriting", async ({page}) => {
  const folder = join(root,"Projects","Inbox");
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,"Taken.md"),"# Keep existing\n");
  const scene = JSON.stringify({type:"excalidraw",version:2,elements:[],appState:{},files:{}});
  await start({noAuth:true});
  await page.goto(origin);
  const tree = page.getByRole("tree",{name:"Workspace files"});
  await tree.getByTitle("Projects",{exact:true}).click();
  await tree.getByTitle("Projects/Inbox",{exact:true}).drop({files:[
    {name:"Taken.md",mimeType:"text/markdown",buffer:Buffer.from("# Do not overwrite\n")},
    {name:"Note.md",mimeType:"text/markdown",buffer:Buffer.from("# Imported note\n")},
    {name:"Sketch.excalidraw",mimeType:"application/json",buffer:Buffer.from(scene)},
  ]});
  await expect(page.getByRole("alert")).toContainText("Taken.md");
  expect(readFileSync(join(folder,"Taken.md"),"utf8")).toBe("# Keep existing\n");
  expect(readFileSync(join(folder,"Note.md"),"utf8")).toBe("# Imported note\n");
  expect(readFileSync(join(folder,"Sketch.excalidraw"),"utf8")).toBe(scene);
  expect(existsSync(join(root,"Note.md"))).toBe(false);
  await tree.getByTitle("Projects/Inbox/Note.md",{exact:true}).click();
  await expect(page.locator(".cm-content")).toContainText("Imported note");
  await tree.getByTitle("Projects/Inbox/Sketch.excalidraw",{exact:true}).click();
  await expect(page.locator(".drawing-canvas canvas").first()).toBeVisible();
});

test("Git diff reviews a tracked change and restores only that file", async ({page}) => {
  const file = join(root,"Existing.md");
  execFileSync("git",["-C",root,"add","Existing.md"]);
  execFileSync("git",["-C",root,"commit","-qm","Initial"]);
  writeFileSync(file,"# Edited on disk\n");
  writeFileSync(join(root,"Keep.md"),"# Leave this untracked\n");
  await start({noAuth:true});
  await page.goto(origin);
  await page.getByRole("treeitem",{name:/Existing/}).click();
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Edited on disk");
  await page.route("**/api/file?*",route=>route.request().method()==="PUT"?route.abort():route.continue());
  await editor.click();
  await page.keyboard.insertText("Unsaved draft");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".vault-status")).toHaveText("Save failed");
  await page.getByRole("button",{name:"Git",exact:true}).click();
  const changes = page.getByRole("list",{name:"Changed files"});
  const row = changes.getByTitle("Existing.md",{exact:true});
  await row.click();
  const review = page.getByRole("region",{name:"Diff for Existing.md"});
  await expect(review).toContainText("# Existing");
  await expect(review).toContainText("# Edited on disk");
  const restore = review.getByRole("button",{name:"Discard Changes",exact:true});
  const confirmation = review.getByRole("group",{name:"Confirm file change"});
  const diffTab = page.locator(".vault-strip").getByTitle("Diff: Existing.md",{exact:true});
  await expect(diffTab).toHaveAttribute("aria-current","page");
  await expect(review.getByRole("button",{name:"Reload Diff"})).toHaveCount(0);
  await restore.click();
  await expect(review.getByRole("alert")).toContainText("unsaved edits");
  await expect(confirmation).toHaveCount(0);
  expect(readFileSync(file,"utf8")).toBe("# Edited on disk\n");
  await page.locator(".vault-strip").getByTitle("Existing.md",{exact:true}).click();
  await expect(editor).toContainText("Unsaved draft");
  page.once("dialog", dialog=>dialog.accept());
  await page.getByRole("button",{name:"Discard and reload",exact:true}).click();
  await expect(editor).not.toContainText("Unsaved draft");
  await row.click();
  await expect(diffTab).toHaveCount(1);
  await expect(diffTab).toHaveAttribute("aria-current","page");
  await restore.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await confirmation.getByRole("button",{name:"Cancel",exact:true}).click();
  expect(readFileSync(file,"utf8")).toBe("# Edited on disk\n");
  await restore.click();
  await confirmation.getByRole("button",{name:"Discard",exact:true}).click();
  await expect.poll(()=>readFileSync(file,"utf8")).toBe("# Existing\n");
  await expect(review.getByText("No Git changes remain for this file.")).toBeVisible();
  await page.getByRole("button",{name:"Close Diff: Existing.md",exact:true}).click();
  await expect(editor).toContainText("Existing");
  await expect(row).toHaveCount(0);
  expect(readFileSync(join(root,"Keep.md"),"utf8")).toBe("# Leave this untracked\n");
  expect(execFileSync("git",["-C",root,"diff","--cached","--name-only"],{encoding:"utf8"})).toBe("");
});

test("the Git row shortcut is visible on touch and restores inline", async ({browser}) => {
  const file = join(root,"Retrospective.md");
  writeFileSync(file,"# Retrospective\n");
  execFileSync("git",["-C",root,"add","Retrospective.md"]);
  execFileSync("git",["-C",root,"commit","-qm","Initial"]);
  rmSync(file);
  await start({noAuth:true});
  const phone = await browser.newContext({viewport:{width:390,height:720},hasTouch:true,isMobile:true});
  try {
    const page = await phone.newPage();
    await page.goto(origin);
    await page.getByTitle("Open sidebar",{exact:true}).tap();
    await page.getByRole("button",{name:"Git",exact:true}).tap();
    const restore = page.getByRole("button",{name:"Restore File Retrospective.md",exact:true});
    await expect(restore).toBeVisible();
    await expect(restore).toHaveCSS("opacity","1");
    await restore.tap();
    const confirm = page.getByRole("button",{name:"Confirm Restore Retrospective.md",exact:true});
    await expect(confirm).toBeVisible();
    expect(existsSync(file)).toBe(false);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await confirm.tap();
    await expect.poll(()=>existsSync(file)).toBe(true);
    expect(readFileSync(file,"utf8")).toBe("# Retrospective\n");
    await expect(page.getByTitle("Retrospective.md",{exact:true})).toHaveCount(0);
  } finally {
    await phone.close();
  }
});

test("Git deletes single untracked files inline without changing the index", async ({page}) => {
  const fromDiff = join(root,"Diff example.md");
  const fromRow = join(root,"Row example.md");
  writeFileSync(fromDiff,"# Diff example\n");
  writeFileSync(fromRow,"# Row example\n");
  await start({noAuth:true});
  await page.goto(origin);
  const fileTitle = (path:string) => page.locator(".vault-strip").getByTitle(path,{exact:true});
  await page.getByRole("treeitem",{name:/Diff example/}).click();
  await expect(fileTitle("Diff example.md")).toBeVisible();
  await page.getByRole("button",{name:"Git",exact:true}).click();
  const rows = page.getByRole("list",{name:"Changed files"});
  await rows.getByRole("checkbox",{name:"Include Diff example.md",exact:true}).check();
  await rows.getByTitle("Diff example.md",{exact:true}).click();
  const review = page.getByRole("region",{name:"Diff for Diff example.md"});
  const action = review.getByRole("button",{name:"Delete File",exact:true});
  const confirmation = review.getByRole("group",{name:"Confirm file change"});
  await action.click();
  await expect(confirmation).toContainText("Git cannot restore it.");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await confirmation.getByRole("button",{name:"Cancel",exact:true}).click();
  expect(existsSync(fromDiff)).toBe(true);
  await action.click();
  await confirmation.getByRole("button",{name:"Delete",exact:true}).click();
  await expect(review).toContainText("Untracked file deleted.");
  await expect(fileTitle("Diff example.md")).toHaveCount(0);
  await expect(fileTitle("Diff: Diff example.md")).toBeVisible();
  await expect(rows.getByRole("checkbox",{name:"Include Diff example.md",exact:true})).toHaveCount(0);
  expect(existsSync(fromDiff)).toBe(false);
  expect(existsSync(fromRow)).toBe(true);

  await rows.getByTitle("Row example.md",{exact:true}).hover();
  await rows.getByRole("button",{name:"Delete File Row example.md",exact:true}).click();
  const confirmRow = rows.getByRole("button",{name:"Confirm Delete Row example.md",exact:true});
  await expect(confirmRow).toBeVisible();
  expect(existsSync(fromRow)).toBe(true);
  await confirmRow.click();
  await expect(rows.getByTitle("Row example.md",{exact:true})).toHaveCount(0);
  expect(existsSync(fromRow)).toBe(false);
  expect(existsSync(join(root,"Existing.md"))).toBe(true);
  expect(execFileSync("git",["-C",root,"ls-files"],{encoding:"utf8"})).toBe("");
});

test("Git Commit & Push commits once, previews overlaps, and retries only push", async ({page}) => {
  const git = (...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8"}).trim();
  git("add","Existing.md");
  git("commit","-qm","Initial");
  const initial = git("rev-parse","HEAD");
  git("remote","add","origin","git@github.com:fixture/vault.git");
  git("config","branch.main.remote","origin");
  git("config","branch.main.merge","refs/heads/main");
  writeFileSync(join(root,"Existing.md"),"# Local edit\n");
  writeFileSync(join(root,"New.md"),"# New note\n");
  await start({noAuth:true});
  let previews = 0;
  let pushes = 0;
  const upstream = "f".repeat(40);
  await page.route("**/api/git/sync-preview",async route=>{
    expect(route.request().postDataJSON()).toEqual({direction:"push"});
    expect(git("rev-parse","HEAD")).not.toBe(initial);
    await route.fulfill({json:{
      head:git("rev-parse","HEAD"),upstream,
      overlaps:++previews === 1 ? [{path:"Existing.md",deleted:false}] : [],
    }});
  });
  await page.route(/\/api\/git\/push\?/,async route=>{
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("head")).toBe(git("rev-parse","HEAD"));
    expect(query.get("upstream")).toBe(upstream);
    if (++pushes === 1) await route.fulfill({status:409,json:{error:"Simulated push failure"}});
    else await route.fulfill({json:{}});
  });
  await page.goto(origin);
  await page.getByRole("button",{name:"Git",exact:true}).click();
  await expect(page.getByLabel("Commit message")).toHaveValue("Update vault");
  await page.getByRole("button",{name:"Select All",exact:true}).click();
  await expect(page.getByRole("checkbox",{name:"Include Existing.md"})).toBeChecked();
  await expect(page.getByRole("checkbox",{name:"Include New.md"})).toBeChecked();
  const commitAndPush = page.getByRole("button",{name:"Commit & Push",exact:true});
  await expect(commitAndPush).toBeEnabled();
  await commitAndPush.click();
  const review = page.getByRole("dialog");
  await expect(review).toContainText("Existing.md");
  expect(pushes).toBe(0);
  await review.getByRole("button",{name:"Confirm Push",exact:true}).click();
  const retry = page.getByRole("button",{name:"Retry Push",exact:true});
  await expect(retry).toBeVisible();
  const committed = git("rev-parse","HEAD");
  expect(committed).not.toBe(initial);
  expect(git("log","-1","--format=%s")).toBe("Update vault");
  expect(git("diff","--name-only",initial,committed)).toBe("Existing.md\nNew.md");
  await retry.click();
  await expect.poll(()=>pushes).toBe(2);
  expect(git("rev-parse","HEAD")).toBe(committed);
});

test("Git Pull is enabled with tracked edits and keeps unsaved browser drafts", async ({page}) => {
  const file = join(root,"Existing.md");
  execFileSync("git",["-C",root,"add","Existing.md"]);
  execFileSync("git",["-C",root,"commit","-qm","Initial"]);
  execFileSync("git",["-C",root,"remote","add","origin","git@github.com:fixture/vault.git"]);
  execFileSync("git",["-C",root,"config","branch.main.remote","origin"]);
  execFileSync("git",["-C",root,"config","branch.main.merge","refs/heads/main"]);
  writeFileSync(file,"Saved local edit");
  await start({noAuth:true});
  const tip = execFileSync("git",["-C",root,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
  await page.route("**/api/git/sync-preview",async route => {
    expect(route.request().postDataJSON()).toEqual({direction:"pull"});
    await route.fulfill({json:{head:tip,upstream:tip,overlaps:[]}});
  });
  await page.route(/\/api\/git\/pull\?/,async route => {
    expect(new URL(route.request().url()).searchParams.get("head")).toBe(tip);
    writeFileSync(file,"Remote version");
    await route.fulfill({json:{}});
  });
  await page.route("**/api/file?*",route=>route.request().method()==="PUT"?route.abort():route.continue());
  await page.goto(origin);
  await page.getByRole("treeitem",{name:/Existing/}).click();
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Saved local edit");
  await editor.click();
  await page.keyboard.insertText("Unsaved draft");
  await page.keyboard.press("Control+s");
  await expect(page.locator(".vault-status")).toHaveText("Save failed");
  await page.locator(".vault-switch").getByText("Git").click();
  const pull = page.getByRole("button",{name:"Pull",exact:true});
  await expect(pull).toBeEnabled();
  await pull.click();
  await expect(page.getByText("Pull complete.",{exact:true})).toBeVisible();
  await expect(page.locator(".vault-status")).toHaveText("Conflict");
  await expect(editor).toContainText("Unsaved draft");
  expect(readFileSync(file,"utf8")).toBe("Remote version");
});

test("the dedicated drawing window saves before publish, retries push and reloads after pull", async ({page}) => {
  const scene = JSON.stringify({type:"excalidraw",version:2,elements:[],appState:{},files:{}});
  const path = "Roundtrip.excalidraw";
  const url = `${origin}/api/file?path=${path}`;
  const file = join(root,path);
  writeFileSync(file,scene);
  await start({noAuth:true});
  await page.goto(`${origin}/diagram?path=${path}`);
  await expect(page.locator("canvas.interactive")).toBeVisible();
  await page.getByRole("button",{name:"Publish drawing",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText(/origin|upstream|history/i);

  let published = 0;
  let pulled = 0;
  await page.route("**/api/git/publish-drawing",async route => {
    const body = JSON.parse(route.request().postData() ?? "{}");
    const saved = await page.request.get(url);
    expect(body).toEqual({path,revision:saved.headers().etag});
    expect(JSON.parse(readFileSync(file,"utf8")).elements.length).toBeGreaterThan(0);
    await route.fulfill({json:++published === 1 ? {outcome:"push_pending",message:"Remote unavailable."}
      : {outcome:"published"}});
  });
  await page.route("**/api/git/pull",async route => {
    pulled++;
    const saved = await page.request.get(url);
    const updated = await page.request.put(url,{
      headers:{"X-PKM":"1",Origin:origin,"If-Match":saved.headers().etag},data:scene,
    });
    expect(updated.ok()).toBe(true);
    await route.fulfill({json:{}});
  });
  await page.locator('label:has([data-testid="toolbar-rectangle"])').click();
  await page.mouse.move(350,290);
  await page.mouse.down();
  await page.mouse.move(540,430,{steps:10});
  await page.mouse.up();

  await page.getByRole("button",{name:"Publish drawing",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("Committed locally; push not confirmed");
  await page.getByRole("button",{name:"Retry push",exact:true}).click();
  await expect(page.getByText("Drawing published.",{exact:true})).toBeVisible();
  expect(published).toBe(2);
  await page.getByRole("button",{name:"Pull changes",exact:true}).click();
  await expect(page.getByText("Drawing updated from the repository.",{exact:true})).toBeVisible();
  await expect(page.locator("canvas.interactive")).toBeVisible();
  expect(pulled).toBe(1);
  expect(readFileSync(file,"utf8")).toBe(scene);
  await expect(page.getByText("Drawing updated from the repository.",{exact:true})).toBeHidden({timeout:7000});
});

test("drawing upload and save accept files above the old 16 MiB limit", async ({page}) => {
  await start({noAuth:true});
  const drawing = Buffer.alloc(17 * 1024 * 1024, 0x20);
  drawing.write(JSON.stringify({type:"excalidraw",version:2,elements:[],appState:{},files:{}}));
  const headers = {"X-PKM":"1",Origin:origin};
  const upload = await page.request.post(`${origin}/api/upload?path=Large.excalidraw`,{headers,data:drawing});
  expect(upload.status()).toBe(204);
  const url = `${origin}/api/file?path=Large.excalidraw`;
  const opened = await page.request.get(url);
  expect(opened.status()).toBe(200);
  drawing[drawing.length-1] = 0x0a;
  const saved = await page.request.put(url,{
    headers:{...headers,"If-Match":opened.headers().etag},data:drawing,
  });
  expect(saved.ok()).toBe(true);
  expect(readFileSync(join(root,"Large.excalidraw")).equals(drawing)).toBe(true);
});

test("drawing images are shared on disk and embedded in the standalone download", async ({page}) => {
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const dataURL = `data:image/png;base64,${png.toString("base64")}`;
  const scene = (fileId: string) => ({
    type:"excalidraw",version:2,source:"https://excalidraw.com",appState:{},
    elements:[{
      type:"image",id:"image",fileId,status:"saved",scale:[1,1],crop:null,
      x:40,y:40,width:64,height:64,angle:0,opacity:100,seed:1,index:"a0",
      version:1,versionNonce:1,isDeleted:false,updated:1,locked:false,
      strokeColor:"transparent",backgroundColor:"transparent",strokeWidth:1,
      fillStyle:"solid",strokeStyle:"solid",roughness:0,
      groupIds:[],frameId:null,roundness:null,boundElements:null,link:null,
    }],
    files:{[fileId]:{id:fileId,mimeType:"image/png",created:1,dataURL}},
  });
  await start({noAuth:true});
  const headers = {"X-PKM":"1",Origin:origin};
  for (const [path,id] of [["First.excalidraw","asset-one"],["Second.excalidraw","asset-two"]]) {
    const upload = await page.request.post(`${origin}/api/upload?path=${path}`,{
      headers,data:JSON.stringify(scene(id)),
    });
    expect(upload.status()).toBe(204);
  }
  const scenePath = join(root,"First.excalidraw");
  const stored = JSON.parse(readFileSync(scenePath,"utf8"));
  const asset = stored.files["asset-one"].pkmAsset;
  expect(asset).toMatch(/^[a-f0-9]{64}$/);
  expect(stored.files["asset-one"].dataURL).toBeUndefined();
  expect(JSON.parse(readFileSync(join(root,"Second.excalidraw"),"utf8")).files["asset-two"].pkmAsset).toBe(asset);
  expect(readFileSync(join(root,".pkm-assets",asset)).equals(png)).toBe(true);
  const reserved = await page.request.post(`${origin}/api/upload?path=.pkm-assets/other.md`,{
    headers,data:"Do not write directly into managed assets.",
  });
  expect(reserved.ok()).toBe(false);
  expect(existsSync(join(root,".pkm-assets","other.md"))).toBe(false);

  const url = `${origin}/api/file?path=First.excalidraw`;
  const read = await page.request.get(url);
  const hydrated = JSON.parse(await read.text());
  expect(hydrated.files["asset-one"].dataURL).toBe(dataURL);
  expect(hydrated.files["asset-one"].pkmAsset).toBeUndefined();
  hydrated.elements[0].x = 80;
  const saved = await page.request.put(url,{
    headers:{...headers,"If-Match":read.headers().etag},data:JSON.stringify(hydrated),
  });
  expect(saved.ok()).toBe(true);
  expect(JSON.parse(readFileSync(scenePath,"utf8")).files["asset-one"].pkmAsset).toBe(asset);

  await page.goto(`${origin}/diagram?path=First.excalidraw`);
  await expect(page.locator("canvas.interactive")).toBeVisible();
  const pending = page.waitForEvent("download");
  await page.getByRole("button",{name:"Download standalone drawing"}).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("First.excalidraw");
  const portable = JSON.parse(readFileSync(await download.path(),"utf8"));
  expect(portable.elements[0].x).toBe(80);
  expect(portable.files["asset-one"].dataURL).toBe(dataURL);
  expect(portable.files["asset-one"].pkmAsset).toBeUndefined();
});
