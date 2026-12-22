// The JavaScript side of a blood-web Worker. It runs a Blood module built with
// `--target wasm32-unknown-unknown --emit cdylib` that exports `bw_handle(req: [u8]) -> u32`
// and imports `env.bw_*` (web_host/host.blood). Each request gets an instance to itself; the
// instance goes back to a small pool afterwards. Imports that wait on the Worker (KV) are
// JSPI-suspending, so the export runs through WebAssembly.promising.

const enc = new TextEncoder();
const dec = new TextDecoder();
const POOL_MAX = 16;
const MEMORY_MAX = 16 * 1024 * 1024;

function encodeRequest(method, url, headers, body) {
  const parts = [];
  let size = 0;
  const str = (s) => { const b = enc.encode(s); parts.push(u32(b.length), b); size += 4 + b.length; };
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  str(method);
  str(url);
  const hs = [...headers];
  parts.push(u32(hs.length)); size += 4;
  for (const [k, v] of hs) { str(k); str(v); }
  parts.push(u32(body.length), body); size += 4 + body.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function blood(module, options = {}) {
  const pool = [];
  const reuse = options.pool !== false;

  function instantiate() {
    const ctx = { env: null, pending: null, out: null };
    let inst;
    const mem = () => new Uint8Array(inst.exports.memory.buffer);
    const read = (p, n) => mem().slice(p >>> 0, (p >>> 0) + (n >>> 0));
    const text = (p, n) => dec.decode(read(p, n));
    const hold = (s) => { ctx.pending = typeof s === "string" ? enc.encode(s) : s; return ctx.pending.length; };
    const kv = (name) => {
      const ns = ctx.env?.[name];
      return ns && typeof ns.get === "function" && typeof ns.put === "function" ? ns : null;
    };
    const failKv = (name, err) => { hold(err ? String(err) : `no KV namespace bound as ${name}`); return -2; };
    const imports = { env: {
      bw_kv_get: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try {
          const v = await ns.get(text(kp, kn));
          return v === null ? -1 : hold(v);
        } catch (e) { return failKv(name, e); }
      }),
      bw_kv_put: new WebAssembly.Suspending(async (bp, bn, kp, kn, vp, vn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try { await ns.put(text(kp, kn), text(vp, vn)); return 0; } catch (e) { return failKv(name, e); }
      }),
      bw_kv_delete: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try { await ns.delete(text(kp, kn)); return 0; } catch (e) { return failKv(name, e); }
      }),
      bw_var: (np, nn) => {
        const v = ctx.env?.[text(np, nn)];
        return typeof v === "string" ? hold(v) : -1;
      },
      bw_pending: () => (ctx.pending ? ctx.pending.length : 0),
      bw_take: (p, n) => {
        if (!ctx.pending) return 0;
        const len = Math.min(n >>> 0, ctx.pending.length);
        mem().set(ctx.pending.subarray(0, len), p >>> 0);
        ctx.pending = null;
        return len;
      },
      bw_respond: (status, hp, hn, bp, bn) => {
        const headers = new Headers();
        for (const line of text(hp, hn).split("\n")) {
          const i = line.indexOf(": ");
          if (i > 0) headers.append(line.slice(0, i), line.slice(i + 2));
        }
        ctx.out = { status, headers, body: read(bp, bn) };
      },
      bw_log: (p, n) => console.log(text(p, n)),
    }};
    inst = new WebAssembly.Instance(module, imports);
    inst.exports.__wasm_call_ctors?.();
    return { inst, ctx, handle: WebAssembly.promising(inst.exports.bw_handle) };
  }

  // Blood leaves its last trap at __blood_last_trap_ptr():
  // { i32 kind, i32 expr_id, ptr fn_name_or_id, i32 fn_len } (pkg/ui/web/js/trap.js).
  function trapMessage(inst) {
    try {
      const p = inst.exports.__blood_last_trap_ptr?.() >>> 0;
      const buf = inst.exports.memory.buffer;
      if (!p || p + 16 > buf.byteLength) return "";
      const v = new DataView(buf, p, 16);
      const kind = v.getUint32(0, true), expr = v.getUint32(4, true);
      const fnPtr = v.getUint32(8, true), fnLen = v.getUint32(12, true);
      const fn = fnLen > 0 && fnPtr + fnLen <= buf.byteLength ? dec.decode(new Uint8Array(buf, fnPtr, fnLen)) : `#${fnPtr}`;
      return `(Blood trap kind ${kind}, expr ${expr}, in ${fn})`;
    } catch { return ""; }
  }

  async function fetch(request, env) {
    const body = new Uint8Array(await request.arrayBuffer());
    const t0 = performance.now();
    const fresh = pool.length === 0;
    const it = pool.pop() ?? instantiate();
    const t1 = performance.now();
    it.ctx.env = env;
    it.ctx.out = null;
    it.ctx.pending = null;
    const bytes = encodeRequest(request.method, request.url, request.headers, body);
    let ok = false;
    try {
      const p = it.inst.exports.blood_alloc(bytes.length, 16) >>> 0;
      if (!p) throw new Error("blood_alloc failed");
      new Uint8Array(it.inst.exports.memory.buffer).set(bytes, p);
      await it.handle(p, bytes.length);
      it.inst.exports.blood_free(p, bytes.length);
      ok = it.ctx.out !== null;
    } catch (e) {
      console.error("blood-web: request trapped:", e?.message ?? e, trapMessage(it.inst));
    }
    const out = it.ctx.out;
    it.ctx.env = null;
    it.ctx.out = null;
    if (ok && reuse && pool.length < POOL_MAX && it.inst.exports.memory.buffer.byteLength <= MEMORY_MAX) pool.push(it);
    if (!ok) return new Response("Internal Server Error\n", { status: 500 });
    const t2 = performance.now();
    out.headers.set("server-timing", `inst;dur=${(t1 - t0).toFixed(3)};desc="${fresh ? "new" : "pooled"}", blood;dur=${(t2 - t1).toFixed(3)}`);
    const noBody = request.method === "HEAD" || out.status === 204 || out.status === 304;
    return new Response(noBody ? null : out.body, { status: out.status, headers: out.headers });
  };
  fetch.stats = () => ({ pooled: pool.length, memory: pool.map((it) => it.inst.exports.memory.buffer.byteLength) });
  return fetch;
}
