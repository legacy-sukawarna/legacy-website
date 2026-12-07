import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const waitUntil = async (predicate, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error("Application condition did not become true");
};

export const createAppFixture = async (t, { browserContext = false } = {}) => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = await mkdtemp(join(tmpdir(), "next-observability-"));
  const outputs = join(root, "test-results", "observability");
  await mkdir(outputs, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true });
  const directories = new Set(["src", "public", "app", "components", "lib", "hooks", "providers", "store", "types", "config", "utils", "styles", "prisma"]);
  for (const entry of entries) {
    if ((entry.isDirectory() && directories.has(entry.name)) || (entry.isFile() && /^(package(?:-lock)?\.json|pnpm-(?:lock|workspace)\.yaml|tsconfig\.json|next-env\.d\.ts|next\.config\.|postcss\.config\.|tailwind\.config\.|middleware\.ts|proxy\.ts|mdx-components\.tsx|instrumentation(?:-client)?\.ts)/.test(entry.name))) {
      await cp(join(root, entry.name), join(fixture, entry.name), { recursive: true, filter: (path) => !/[/\\]\.env(?:[./\\]|$)/.test(path) });
    }
  }
  execFileSync("cp", process.platform === "darwin" ? ["-cR", join(root, "node_modules"), join(fixture, "node_modules")] : ["-a", "--reflink=auto", join(root, "node_modules"), join(fixture, "node_modules")]);
  const app = entries.some((entry) => entry.name === "src") ? join(fixture, "src", "app") : join(fixture, "app");
  await rename(join(app, "page.tsx"), join(app, "observability-original-page.tsx"));
  await writeFile(join(app, "page.tsx"), `import Original from "./observability-original-page";
import ClientProbe from "./observability-client-probe";
export const dynamic = "force-dynamic";
export default async function Page({searchParams}: {searchParams:Promise<Record<string,string|undefined>>}) {
 const mode=(await searchParams).obsfail;
 if(mode==="server") throw new Error("PRIVATE_OBSERVABILITY_SERVER_FAILURE");
 return <><Original/><ClientProbe initiallyFailing={mode==="client"}/></>;
}
`);
  await writeFile(join(app, "observability-client-probe.tsx"), `"use client";
import {useState,useEffect} from "react";
declare global {interface Window {__obsPoison?:()=>Promise<void>}}
export default function Probe({initiallyFailing}:{initiallyFailing:boolean}) {
 const[failed,setFailed]=useState(initiallyFailing);
 useEffect(()=>{document.documentElement.dataset.observabilityReady="true";
 ${browserContext ? `window.__obsPoison=async()=>{const Sentry=await import("@sentry/browser");Sentry.setUser({email:"PRIVATE_USER"});Sentry.setContext("private",{body:"PRIVATE_CONTEXT"});Sentry.setTag("private","PRIVATE_TAG");Sentry.addBreadcrumb({message:"PRIVATE_BREADCRUMB"});};` : ""}
 },[]);
 if(failed && typeof window!=="undefined") throw new Error("PRIVATE_OBSERVABILITY_CLIENT_FAILURE");
 return <button data-observability-probe="true" onClick={()=>setFailed(true)}>Synthetic client failure</button>;
}
`);
  for (const name of ["next.config.ts", "next.config.js"]) {
    const path = join(fixture, name);
    try {
      const source = await readFile(path, "utf8");
      await writeFile(path, source.replace("const nextConfig: NextConfig = {", "const nextConfig: NextConfig = {\n  experimental: { cpus: 1 },").replace("const nextConfig = {", "const nextConfig = {\n  experimental: { cpus: 1 },"));
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const guard = join(fixture, "network-guard.cjs");
  await writeFile(guard, `const allowed=new Set(['localhost','127.0.0.1','::1','[::1]']);
function check(input){let host;if(typeof input==='string'||input instanceof URL)host=new URL(input).hostname;else host=input?.hostname||input?.host||'localhost';if(process.argv.includes('build')&&['fonts.googleapis.com','fonts.gstatic.com'].includes(host))return;if(!allowed.has(host))throw Error('External network disabled in observability lab');}
const fetch=globalThis.fetch;globalThis.fetch=(input,...args)=>{try{check(input instanceof Request?input.url:input);return fetch(input,...args);}catch{return Promise.reject(Error('External network disabled in observability lab'));}};
for(const name of ['http','https']){const m=require(name);for(const method of ['request','get']){const original=m[method];m[method]=function(...args){check(args[0]);return original.apply(this,args);};}}
if(process.argv.includes('start'))process.stdin.on('data',chunk=>{const command=chunk.toString().trim();if(command==='throw')setImmediate(()=>{throw Error('PRIVATE_PROCESS_THROW');});if(command==='reject')void Promise.reject(Error('PRIVATE_PROCESS_REJECTION'));});
`);
  const envelopes = [];
  const transportHeaders = [];
  const collector = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Headers", "*");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    if (request.method === "POST" && /^\/api\/[12]\/envelope\//.test(request.url)) {
      let body = "";
      for await (const chunk of request) body += chunk.toString();
      envelopes.push(body); transportHeaders.push(request.headers);
      response.end("{}"); return;
    }
    response.setHeader("Content-Type", "application/json");
    if (!request.url.startsWith("/api/public/content/")) { response.writeHead(401).end('{"message":"Not authenticated"}'); return; }
    response.end('{"data":[],"meta":{"page":1,"limit":10,"total":0},"results":[],"pagination":{"page":1,"limit":10,"total":0,"totalPages":0}}');
  });
  await new Promise((done) => collector.listen(0, "127.0.0.1", done));
  const collectorPort = collector.address().port;
  const reservation = createServer();
  await new Promise((done) => reservation.listen(0, "127.0.0.1", done));
  const port = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, NODE_ENV: "production", TZ: "UTC", NEXT_TELEMETRY_DISABLED: "1",
    NODE_OPTIONS: `--require ${guard}`,
    NEXT_PUBLIC_PUBLIC_SITE_ONLY: "true", NEXT_PUBLIC_CONTENT_API_URL: `http://127.0.0.1:${collectorPort}`,
    NEXT_PUBLIC_SITE_URL: base, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${collectorPort}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "synthetic-anon-key", HI_DATABASE_PATH: join(fixture, "synthetic-hi.sqlite"),
  };
  const cli = join(fixture, "node_modules", "next", "dist", "bin", "next");
  let child;
  let output = "";
  t.after(async () => {
    if (child && child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
    collector.closeAllConnections();
    await new Promise((done) => collector.close(done));
    console.log(`Local application fixture retained: ${fixture}`);
  });
  const events = () => envelopes.flatMap((body) => body.split("\n").flatMap((line) => {
    try { const event = JSON.parse(line); return event.exception ? [{ body, event }] : []; } catch { return []; }
  }));
  const stop = async () => { if (child && child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); } child = undefined; };
  return {
    root, fixture, outputs, base, envelopes, transportHeaders, events, clear: () => { envelopes.length = 0; transportHeaders.length = 0; },
    output: () => output,
    async build(enabled) {
      await stop();
      await new Promise((done, fail) => {
        const build = spawn(process.execPath, [cli, "build"], { cwd: fixture, env: { ...env, SENTRY_DSN: "", NEXT_PUBLIC_SENTRY_DSN: enabled ? `http://synthetic@127.0.0.1:${collectorPort}/2` : "" }, stdio: ["ignore", "pipe", "pipe"] });
        let log = ""; build.stdout.on("data", (chunk) => { log += chunk; }); build.stderr.on("data", (chunk) => { log += chunk; });
        build.on("error", fail); build.on("exit", async (code) => { await writeFile(join(outputs, `build-${enabled ? "enabled" : "disabled"}.log`), log); if (code === 0) done(); else fail(new Error(`Next application build failed: ${log.slice(-1600)}`)); });
      });
    },
    async start(serverReporting = false) {
      output = "";
      child = spawn(process.execPath, [cli, "start", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: fixture, env: { ...env, SENTRY_DSN: serverReporting ? `http://synthetic@127.0.0.1:${collectorPort}/1` : "" }, stdio: ["pipe", "pipe", "pipe"] });
      child.stdout.on("data", (chunk) => { output += chunk; }); child.stderr.on("data", (chunk) => { output += chunk; });
      await waitUntil(async () => { if (child.exitCode !== null) throw new Error("Application exited before readiness"); return fetch(base).then((response) => response.text().then(() => response.status === 200)).catch(() => false); }, 20000);
    },
    trigger: (command) => child.stdin.write(command + "\n"), alive: () => child?.exitCode === null, stop,
    async sdkPaths() {
      const found = [];
      const directory = join(fixture, ".next", "static", "chunks");
      const walk = async (dir) => { for (const entry of await readdir(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) await walk(path); else if (entry.name.endsWith(".js") && (await readFile(path, "utf8")).includes("global_handlers.onerror")) found.push("/_next/static/chunks/" + path.slice(directory.length + 1)); } };
      await walk(directory); return found;
    },
  };
};
