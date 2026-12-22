// CPU cost of the module itself, outside workerd: instantiate, then run requests through the
// same shim with an in-memory KV. node js/cpu.mjs [wasm] [n]
import fs from "node:fs";
import { blood } from "./shim.mjs";
const file = process.argv[2] ?? "build/notes.wasm";
const n = Number(process.argv[3] ?? 2000);
const mod = new WebAssembly.Module(fs.readFileSync(file));
const store = new Map();
const env = {
  GREETING: "Hello from Blood",
  NOTES: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } },
};
store.set("notes", "first note\nsecond <note>\nthird & last");
let t0 = performance.now();
for (let i = 0; i < 200; i++) new WebAssembly.Instance(mod, { env: new Proxy({}, { get: () => () => 0 }) });
console.log(`new Instance: ${((performance.now() - t0) / 200 * 1000).toFixed(0)} µs`);
for (const pool of [true, false]) {
  const handle = blood(mod, { pool });
  for (const path of ["/hello/bench", "/"]) {
    for (let i = 0; i < 100; i++) await handle(new Request("http://x" + path), env);
    t0 = performance.now();
    for (let i = 0; i < n; i++) await (await handle(new Request("http://x" + path), env)).arrayBuffer();
    console.log(`pool ${pool ? "on " : "off"} GET ${path.padEnd(13)} ${((performance.now() - t0) / n * 1000).toFixed(0)} µs/request`);
  }
}
