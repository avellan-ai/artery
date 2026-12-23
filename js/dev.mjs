// Serves a artery Worker under local workerd (Miniflare 5), with a KV namespace NOTES kept in
// .mf/ and a GREETING variable. Usage: node js/dev.mjs [wasm] [port] [--no-pool] [--js]
// (--js serves js/twin.mjs, the plain-JavaScript twin, for comparison)
import fs from "node:fs";
import { Miniflare } from "miniflare";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const wasm = args[0] ?? "build/notes.wasm";
const port = Number(args[1] ?? 8411);
const pool = !process.argv.includes("--no-pool");
const twin = process.argv.includes("--js");
const entry = `import { blood } from "./shim.mjs";
import app from "./app.wasm";
const handle = blood(app, { pool: ${pool} });
export default { fetch: (request, env, ctx) => handle(request, env, ctx) };
`;
const mf = new Miniflare({
  host: "127.0.0.1",
  port,
  resourcePersistencePath: ".mf",
  workers: [{
    config: {
      name: "artery-notes",
      compatibilityDate: "2026-12-01",
      env: {
        GREETING: { type: "text", value: "Hello from Blood" },
        NOTES: { type: "kv" },
      },
      manifest: {
        mainModule: "index.js",
        modules: twin ? {
          "index.js": { type: "esm", contents: fs.readFileSync("js/twin.mjs", "utf8") },
        } : {
          "index.js": { type: "esm", contents: entry },
          "shim.mjs": { type: "esm", contents: fs.readFileSync("js/shim.mjs", "utf8") },
          "app.wasm": { type: "wasm", contents: fs.readFileSync(wasm) },
        },
      },
    },
  }],
});
const url = await mf.ready;
console.log(`artery on ${url} (${twin ? "JS twin" : `pool ${pool ? "on" : "off"}`})`);
