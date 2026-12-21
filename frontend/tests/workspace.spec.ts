import { test, expect, type Page } from "@playwright/test";
import { TOTP } from "otpauth";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const origin = "http://localhost:18964";
const setup = randomBytes(32).toString("hex");
const password = randomBytes(20).toString("hex");
let dir: string;
let root: string;
let server: ChildProcess;

async function start(initial = false) {
  server = spawn(resolve("../backend/target/release/pkm"), [], {
    stdio: ["ignore","ignore","inherit"],
    env: {
      PATH:process.env.PATH, PKM_DATA:join(dir,"meta"), PKM_ROOT:root,
      PKM_ASSETS:resolve("dist"), PKM_AUTH_KEY_FILE:join(dir,"key"),
      PKM_LISTEN:"127.0.0.1:18964", PKM_ORIGIN:origin,
      PKM_SETUP_TOKEN:initial ? setup : "",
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
test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(),"vault-e2e-"));
  root = join(dir,"checkout");
  mkdirSync(join(dir,"meta"));
  writeFileSync(join(dir,"key"),randomBytes(32).toString("hex"),{mode:0o600});
  execFileSync("git",["init","-q","-b","main",root]);
  execFileSync("git",["-C",root,"config","user.name","Test"]);
  execFileSync("git",["-C",root,"config","user.email","test@localhost"]);
  writeFileSync(join(root,"Existing.md"),"# Existing\n");
  await start(true);
});
test.afterAll(async () => {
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

test("owner, nested notes, conflict recovery, separate diagram and restart",async ({page,context})=>{
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", e=>errors.push(e.message));
  await page.goto(origin);
  expect((await page.request.get(origin+"/api/tree?path=")).status()).toBe(401);
  await page.locator("[name=token]").fill(setup);
  await page.locator("[name=username]").fill("owner");
  await page.locator("[name=password]").fill(password);
  await page.getByText("Continue",{exact:true}).click();
  const key = await page.locator(".pkm-auth-enrollment code").textContent();
  const token = new TOTP({secret:key!});
  const enrollmentCode = token.generate();
  await page.locator("[name=code]").fill(enrollmentCode);
  await page.getByText("Continue",{exact:true}).click();
  await page.getByText("I saved the codes").click();
  await expect(page.getByRole("treeitem",{name:/Existing/})).toBeVisible();
  const headers = {"X-PKM":"1", Origin:origin};
  const login = await page.request.post(origin+"/api/auth/login",{headers,data:{username:"owner",password}});
  const {challenge} = await login.json();
  const replay = await page.request.post(origin+"/api/auth/login/confirm",{headers,data:{challenge,code:enrollmentCode}});
  expect(replay.ok()).toBe(false);
  const url = origin+"/api/file?path=Existing.md";
  expect((await page.request.put(url,{data:"no origin"})).status()).toBe(403);
  expect((await page.request.get(origin+"/api/file?path=.git/config")).ok()).toBe(false);
  await create(page,"IT/Network/HTTP","Markdown");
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

  await page.locator(".vault-switch").getByText("Git").click();
  await page.getByTitle("Review IT/Network/HTTP.md").click();
  await page.getByLabel("Include IT/Network/HTTP.md").check();
  await page.getByLabel("Commit message").fill("Test selective commit");
  await page.getByRole("button",{name:"Commit selected (1)"}).click();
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
  await next.getByTitle("Open sidebar").click();
  await next.getByTitle("Account",{exact:true}).click();
  await next.getByText("Sign out",{exact:true}).click();
  await expect(next.locator("[name=password]")).toBeVisible();
  expect((await next.request.get(url)).status()).toBe(401);
  await next.locator("[name=username]").fill("owner");
  await next.locator("[name=password]").fill(password);
  await next.getByText("Continue",{exact:true}).click();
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
