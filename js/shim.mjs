// The JavaScript side of an Artery Worker. It runs a Blood module built with
// `--target wasm32-unknown-unknown --emit cdylib` that exports `artery_handle(req: [u8]) -> u32`
// (and, from the CLI's glue, `artery_route`) and imports `env.artery_*` (artery_host/host.blood).
// Each request gets an instance to itself; the instance goes back to a small pool afterwards.
// Imports that wait on the Worker (KV, D1, R2, fetch) are JSPI-suspending, so a route that may
// wait runs the export through WebAssembly.promising; one known not to wait calls it directly.
// Costs measured on Cloudflare and workerd are in DESIGN.md ("The Worker side").

const enc = new TextEncoder();
const dec = new TextDecoder();
const POOL_MAX = 16;
const MEMORY_MAX = 16 * 1024 * 1024;
const WARM_TIMES = 1;
const SYNC_AFTER = 2;
const NEVER_SYNC = -1;
const NEEDS_JSPI = new Error("artery: this request waits on the Worker; running it again under JSPI");
const RETRY = Symbol("retry under JSPI");
const EMPTY = new Uint8Array(0);
const NO_HEADERS = [];
const WARM_HEADERS = [["accept", "*/*"], ["accept-encoding", "gzip, br"], ["cf-connecting-ip", "192.0.2.1"], ["cf-ray", "0000000000000000"], ["host", "artery.invalid"], ["user-agent", "artery-warm-up"]];

// The request, in artery/wire.blood's format, written straight into the instance's memory: one
// allocation sized for the worst case (3 UTF-8 bytes per UTF-16 unit), every string encoded in
// place. Answers [pointer, allocated size, used size]. This runs on every request, mostly in
// isolates whose JavaScript isn't optimized yet, so it avoids small allocations.
function writeRequest(exports, method, url, headers, body) {
  const hs = [];
  let size = 16 + 3 * (method.length + url.length) + body.length;
  for (const [k, v] of headers) { hs.push(k, v); size += 8 + 3 * (k.length + v.length); }
  const p = exports.blood_alloc(size, 16) >>> 0;
  if (!p) throw new Error("blood_alloc failed");
  const buf = exports.memory.buffer;
  const bytes = new Uint8Array(buf, p, size);
  const view = new DataView(buf, p, size);
  let at = 0;
  const str = (s) => {
    const n = s.length ? enc.encodeInto(s, bytes.subarray(at + 4)).written : 0;
    view.setUint32(at, n, true);
    at += 4 + n;
  };
  str(method);
  str(url);
  view.setUint32(at, hs.length / 2, true); at += 4;
  for (let i = 0; i < hs.length; i++) str(hs[i]);
  view.setUint32(at, body.length, true); at += 4;
  if (body.length) { bytes.set(body, at); at += body.length; }
  return [p, size, at];
}

// A growing little-endian byte writer for what imports hand back to the module: one buffer
// instead of a small array per field.
class Out {
  constructor(n = 256) { this.b = new Uint8Array(n); this.v = new DataView(this.b.buffer); this.n = 0; }
  room(k) {
    if (this.n + k <= this.b.length) return;
    const b = new Uint8Array(Math.max(this.b.length * 2, this.n + k));
    b.set(this.b.subarray(0, this.n));
    this.b = b;
    this.v = new DataView(b.buffer);
  }
  u8(x) { this.room(1); this.b[this.n++] = x; return this; }
  u32(x) { this.room(4); this.v.setUint32(this.n, x, true); this.n += 4; return this; }
  i64(x) { this.room(8); this.v.setBigInt64(this.n, BigInt(x), true); this.n += 8; return this; }
  u64(x) { this.room(8); this.v.setBigUint64(this.n, BigInt(x), true); this.n += 8; return this; }
  f64(x) { this.room(8); this.v.setFloat64(this.n, x, true); this.n += 8; return this; }
  // Length-prefixed bytes or text.
  bytes(x) { this.u32(x.length); this.room(x.length); this.b.set(x, this.n); this.n += x.length; return this; }
  str(s) {
    this.room(4 + 3 * s.length);
    const w = s.length ? enc.encodeInto(s, this.b.subarray(this.n + 4)).written : 0;
    this.v.setUint32(this.n, w, true);
    this.n += 4 + w;
    return this;
  }
  done() { return this.b.subarray(0, this.n); }
}

// D1 values (artery/d1.blood): tag byte, then 1 i64 / 2 f64 / 3 text / 4 blob payloads.
function decodeValues(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 0;
  const n = v.getUint32(at, true); at += 4;
  const out = [];
  for (let i = 0; i < n; i++) {
    const tag = b[at++];
    if (tag === 0) out.push(null);
    else if (tag === 1) { out.push(Number(v.getBigInt64(at, true))); at += 8; }
    else if (tag === 2) { out.push(v.getFloat64(at, true)); at += 8; }
    else {
      const len = v.getUint32(at, true); at += 4;
      const bytes = b.slice(at, at + len); at += len;
      out.push(tag === 3 ? dec.decode(bytes) : bytes);
    }
  }
  return out;
}

function encodeValue(o, x) {
  if (x === null || x === undefined) o.u8(0);
  else if (typeof x === "bigint" || (typeof x === "number" && Number.isInteger(x))) o.u8(1).i64(x);
  else if (typeof x === "number") o.u8(2).f64(x);
  else if (typeof x === "string") o.u8(3).str(x);
  else o.u8(4).bytes(x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length));
}

function encodeRows(columns, rows) {
  const o = new Out();
  o.u32(columns.length);
  for (const c of columns) o.str(c);
  o.u32(rows.length);
  for (const r of rows) for (const x of r) encodeValue(o, x);
  return o.done();
}

const encodeRun = (changes, last) => new Out(16).u64(changes).i64(last).done();

// R2 object info (artery/r2.blood): key, etag, content type, size (u64), uploaded (u64 ms).
function encodeInfo(o, x) {
  return o.str(x.key).str(x.etag ?? "").str(x.httpMetadata?.contentType ?? "application/octet-stream").u64(x.size ?? 0).u64(x.uploaded ? x.uploaded.getTime() : 0);
}

// R2 serve (artery.r2_serve_marker): the module answered with a marker instead of a body; the
// object streams from R2 into the response without passing through the module. R2 handles
// If-None-Match etc. (onlyIf) and Range from the request's own headers, as cgull's shim does.
async function serveR2(request, out, env) {
  const headers = new Headers(out.headers);
  const bucket = headers.get("x-artery-r2-bucket"), key = decodeURIComponent(headers.get("x-artery-r2-key") ?? "");
  headers.delete("x-artery-r2-bucket");
  headers.delete("x-artery-r2-key");
  const b = env?.[bucket];
  if (!b || typeof b.head !== "function") {
    console.error(`artery: no R2 bucket bound as ${bucket}`);
    return new Response("Internal Server Error\n", { status: 500 });
  }
  let obj;
  try {
    obj = await b.get(key, { onlyIf: request.headers, range: request.headers });
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/range/i.test(msg)) {
      const h = await b.head(key).catch(() => null);
      return new Response(null, { status: 416, headers: h ? { "Content-Range": `bytes */${h.size}` } : {} });
    }
    console.error(`artery: R2 ${bucket} get ${key}: ${msg}`);
    return new Response("Internal Server Error\n", { status: 500 });
  }
  if (!obj) return new Response("Not Found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers });
  let status = 200;
  // A range that starts past the end is 416 (Miniflare clamps it instead of refusing).
  const asked = /^\s*bytes=\s*(\d+)\s*-/.exec(request.headers.get("range") ?? "");
  if (asked && Number(asked[1]) >= obj.size) {
    obj.body.cancel?.();
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${obj.size}` } });
  }
  if (obj.range && request.headers.has("range")) {
    const offset = obj.range.offset ?? (obj.range.suffix != null ? Math.max(0, obj.size - obj.range.suffix) : 0);
    const length = obj.range.length ?? (obj.range.suffix != null ? Math.min(obj.range.suffix, obj.size) : obj.size - offset);
    status = 206;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
  } else {
    headers.set("Content-Length", String(obj.size));
  }
  if (request.method === "HEAD") { obj.body.cancel?.(); return new Response(null, { status, headers }); }
  return new Response(obj.body, { status, headers });
}

// The request format of artery/wire.blood, for outgoing fetches.
function decodeRequest(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 0;
  const bytes = () => { const n = v.getUint32(at, true); at += 4; const s = b.slice(at, at + n); at += n; return s; };
  const str = () => dec.decode(bytes());
  const method = str(), url = str();
  const n = v.getUint32(at, true); at += 4;
  const headers = [];
  for (let i = 0; i < n; i++) headers.push([str(), str()]);
  return { method, url, headers, body: bytes() };
}

export function blood(module, options = {}) {
  const pool = [];
  const reuse = options.pool !== false;

  function instantiate() {
    const ctx = { env: null, pending: null, out: null, warming: false, sync: false, io: 0, given: "" };
    let inst;
    // An import that waits on the Worker. Under a sync run (no JSPI) it refuses before doing
    // anything, so the request can be run again under JSPI without having started any I/O.
    const io = (fn) => new WebAssembly.Suspending((...args) => {
      if (ctx.sync) throw NEEDS_JSPI;
      ctx.io++;
      return fn(...args);
    });
    const mem = () => new Uint8Array(inst.exports.memory.buffer);
    const read = (p, n) => mem().slice(p >>> 0, (p >>> 0) + (n >>> 0));
    const view = (p, n) => new Uint8Array(inst.exports.memory.buffer, p >>> 0, n >>> 0);
    const text = (p, n) => (n >>> 0 ? dec.decode(view(p, n)) : "");
    const hold = (s) => { ctx.pending = typeof s === "string" ? enc.encode(s) : s; return ctx.pending.length; };
    const kv = (name) => {
      const ns = ctx.env?.[name];
      return ns && typeof ns.get === "function" && typeof ns.put === "function" ? ns : null;
    };
    const failKv = (name, err) => { hold(err ? String(err) : `no KV namespace bound as ${name}`); return -2; };
    const r2 = (name) => {
      const b = ctx.env?.[name];
      return b && typeof b.head === "function" && typeof b.put === "function" ? b : null;
    };
    const failR2 = (name, err) => { hold(err ? String(err) : `no R2 bucket bound as ${name}`); return -2; };
    const imports = { env: {
      artery_kv_get: io(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try {
          const v = await ns.get(text(kp, kn));
          return v === null ? -1 : hold(v);
        } catch (e) { return failKv(name, e); }
      }),
      artery_kv_put: io(async (bp, bn, kp, kn, vp, vn, ttl, exp) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        const opts = {};
        if (ttl >>> 0) opts.expirationTtl = ttl >>> 0;
        if (exp >>> 0) opts.expiration = exp >>> 0;
        try { await ns.put(text(kp, kn), text(vp, vn), opts); return 0; } catch (e) { return failKv(name, e); }
      }),
      artery_kv_delete: io(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try { await ns.delete(text(kp, kn)); return 0; } catch (e) { return failKv(name, e); }
      }),
      // A page: complete (u8), cursor, key count, keys.
      artery_kv_list: io(async (bp, bn, pp, pn, cp, cn, limit) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        const opts = {};
        const prefix = text(pp, pn), cursor = text(cp, cn);
        if (prefix) opts.prefix = prefix;
        if (cursor) opts.cursor = cursor;
        if (limit >>> 0) opts.limit = limit >>> 0;
        try {
          const r = await ns.list(opts);
          const o = new Out().u8(r.list_complete ? 1 : 0).str(r.cursor ?? "").u32(r.keys.length);
          for (const k of r.keys) o.str(k.name);
          return hold(o.done());
        } catch (e) { return failKv(name, e); }
      }),
      artery_var: (np, nn) => {
        const v = ctx.env?.[text(np, nn)];
        return typeof v === "string" ? hold(v) : -1;
      },
      artery_d1: io(async (bp, bn, sp, sn, pp, pn, rows) => {
        const name = text(bp, bn), db = ctx.env?.[name];
        if (!db || typeof db.prepare !== "function") { hold(`no D1 database bound as ${name}`); return -2; }
        try {
          const stmt = db.prepare(text(sp, sn)).bind(...decodeValues(view(pp, pn)));
          if (rows) {
            const r = await stmt.raw({ columnNames: true });
            return hold(encodeRows(r[0] ?? [], r.slice(1)));
          }
          const r = await stmt.run();
          return hold(encodeRun(r.meta?.changes ?? 0, r.meta?.last_row_id ?? 0));
        } catch (e) { hold(String(e?.message ?? e)); return -2; }
      }),
      artery_fetch: io(async (rp, rn) => {
        try {
          const r = decodeRequest(read(rp, rn));
          const res = await globalThis.fetch(r.url, { method: r.method, headers: r.headers, body: r.body.length ? r.body : undefined });
          const lines = [...res.headers].map(([k, v]) => `${k}: ${v}\n`).join("");
          return hold(new Out().u32(res.status).str(lines).bytes(new Uint8Array(await res.arrayBuffer())).done());
        } catch (e) { hold(String(e?.message ?? e)); return -2; }
      }),
      artery_r2_get: io(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.get(text(kp, kn));
          if (o === null) return -1;
          return hold(encodeInfo(new Out(), o).bytes(new Uint8Array(await o.arrayBuffer())).done());
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_head: io(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.head(text(kp, kn));
          return o === null ? -1 : hold(encodeInfo(new Out(), o).done());
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_put: io(async (bp, bn, kp, kn, vp, vn, cp, cn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.put(text(kp, kn), read(vp, vn), { httpMetadata: { contentType: text(cp, cn) } });
          return hold(encodeInfo(new Out(), o).done());
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_delete: io(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try { await b.delete(text(kp, kn)); return 0; } catch (e) { return failR2(name, e); }
      }),
      // A page: truncated (u8), cursor, object count, infos, prefix count, prefixes.
      artery_r2_list: io(async (bp, bn, pp, pn, cp, cn, dp, dn, limit) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        const opts = { include: ["httpMetadata"] };
        const prefix = text(pp, pn), cursor = text(cp, cn), delimiter = text(dp, dn);
        if (prefix) opts.prefix = prefix;
        if (cursor) opts.cursor = cursor;
        if (delimiter) opts.delimiter = delimiter;
        if (limit >>> 0) opts.limit = limit >>> 0;
        try {
          const r = await b.list(opts);
          const prefixes = r.delimitedPrefixes ?? [];
          const o = new Out().u8(r.truncated ? 1 : 0).str(r.truncated ? r.cursor ?? "" : "").u32(r.objects.length);
          for (const x of r.objects) encodeInfo(o, x);
          o.u32(prefixes.length);
          for (const x of prefixes) o.str(x);
          return hold(o.done());
        } catch (e) { return failR2(name, e); }
      }),
      artery_pending: () => (ctx.pending ? ctx.pending.length : 0),
      artery_take: (p, n) => {
        if (!ctx.pending) return 0;
        const len = Math.min(n >>> 0, ctx.pending.length);
        mem().set(ctx.pending.subarray(0, len), p >>> 0);
        ctx.pending = null;
        return len;
      },
      // Headers as [name, value] pairs, straight into the Response; the body is copied out,
      // since the instance's memory is reused.
      artery_respond: (status, hp, hn, bp, bn) => {
        const buf = inst.exports.memory.buffer;
        const lines = hn ? dec.decode(new Uint8Array(buf, hp >>> 0, hn >>> 0)) : "";
        const headers = [];
        let r2 = false;
        let at = 0;
        while (at < lines.length) {
          let end = lines.indexOf("\n", at);
          if (end < 0) end = lines.length;
          const i = lines.indexOf(": ", at);
          if (i > at && i < end) {
            const name = lines.slice(at, i);
            if (name.length === 18 && name.toLowerCase() === "x-artery-r2-bucket") r2 = true;
            headers.push([name, lines.slice(i + 2, end)]);
          }
          at = end + 1;
        }
        const n = bn >>> 0;
        ctx.out = { status, headers, r2, body: n ? new Uint8Array(buf).slice(bp >>> 0, (bp >>> 0) + n) : null };
      },
      artery_log: (level, p, n) => { if (!ctx.warming) (level ? console.error : console.log)(text(p, n)); },
      artery_give: (p, n) => { ctx.given = text(p, n); },
    }};
    inst = new WebAssembly.Instance(module, imports);
    inst.exports.__wasm_call_ctors?.();
    const ex = inst.exports;
    if (needs === null) needs = readNeeds(ex, ctx);
    return { inst, ctx, handle: WebAssembly.promising(ex.artery_handle), sync: ex.artery_handle, route: ex.artery_route ?? null };
  }

  // What each route reads beyond method and URL when it doesn't take the whole request, from
  // the module's artery_needs (the Routes derive's route_needs): route number -> { headers:
  // names, body: bool }. Read once, from the first instance.
  let needs = null;
  function readNeeds(ex, ctx) {
    const out = new Map();
    if (typeof ex.artery_needs !== "function") return out;
    ctx.given = "";
    ex.artery_needs();
    for (const line of ctx.given.split("\n")) {
      const [n, body, names] = line.split(" ");
      if (!n) continue;
      out.set(Number(n), { body: body === "b", headers: names ? names.split(",") : NO_HEADERS });
    }
    ctx.given = "";
    return out;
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

  // What each route has shown, by the number artery_route gives it: how many JSPI runs it has
  // made without waiting on the Worker, or NEVER_SYNC once it has waited. A route that has run
  // SYNC_AFTER times without waiting runs without JSPI from then on (saves ~20 µs a request);
  // if it then does wait, the sync run stops at that call and the request runs again under JSPI.
  // Route 0 (no route: a 404 or 405) never waits.
  const seen = new Map();

  // Runs `request` on `it`. Answers the Response, or RETRY when a sync run needed JSPI after all
  // (`it` is dropped then: the run was cut short inside the module).
  async function serve(it, request, env, state, forceJspi) {
    const ex = it.inst.exports;
    const ctx = it.ctx;
    const method = request.method, url = request.url;
    let route = -1, wants = true;
    let p = 0, size = 0, used = 0;
    if (it.route) {
      let info;
      try {
        [p, size, used] = writeRequest(ex, method, url, NO_HEADERS, EMPTY);
        info = it.route(p, used) >>> 0;
      } catch (e) {
        console.error("artery: request trapped:", e?.message ?? e, trapMessage(it.inst));
        return new Response("Internal Server Error\n", { status: 500 });
      }
      route = info >>> 1;
      wants = (info & 1) === 1;
      const need = wants ? null : needs.get(route);
      if (wants || need) {
        ex.blood_free(p, size);
        let headers = request.headers, body = EMPTY;
        if (need) {
          // Only the headers the route's parameters name (a Cloudflare request has ~18).
          headers = [];
          for (const name of need.headers) {
            const v = request.headers.get(name);
            if (v !== null) headers.push([name, v]);
          }
        }
        if (wants || need.body) {
          if (state.body === null) state.body = request.body === null ? EMPTY : new Uint8Array(await request.arrayBuffer());
          body = state.body;
        }
        [p, size, used] = writeRequest(ex, method, url, headers, body);
      }
      wants = false;
    }
    if (wants) {
      if (state.body === null) state.body = request.body === null ? EMPTY : new Uint8Array(await request.arrayBuffer());
      [p, size, used] = writeRequest(ex, method, url, request.headers, state.body);
    }
    const runs = route > 0 ? seen.get(route) ?? 0 : 0;
    const sync = !forceJspi && route >= 0 && (route === 0 || runs >= SYNC_AFTER);
    ctx.env = env;
    ctx.out = null;
    ctx.pending = null;
    ctx.io = 0;
    ctx.sync = sync;
    let ok = false;
    try {
      if (sync) it.sync(p, used);
      else await it.handle(p, used);
      ex.blood_free(p, size);
      ok = ctx.out !== null;
    } catch (e) {
      ctx.sync = false;
      ctx.env = null;
      // Newer V8s refuse the call themselves (SuspendError) before the import runs.
      if (sync && (e === NEEDS_JSPI || (WebAssembly.SuspendError && e instanceof WebAssembly.SuspendError))) {
        seen.set(route, NEVER_SYNC);
        return RETRY;
      }
      console.error("artery: request trapped:", e?.message ?? e, trapMessage(it.inst));
    }
    ctx.sync = false;
    if (ok && !sync && route > 0 && runs !== NEVER_SYNC) seen.set(route, ctx.io ? NEVER_SYNC : runs + 1);
    const out = ctx.out;
    ctx.env = null;
    ctx.out = null;
    if (ok && reuse && pool.length < POOL_MAX && ex.memory.buffer.byteLength <= MEMORY_MAX) pool.push(it);
    if (!ok) return new Response("Internal Server Error\n", { status: 500 });
    if (out.r2) return serveR2(request, out, env);
    const noBody = method === "HEAD" || out.status === 204 || out.status === 304;
    return new Response(noBody || out.body === null ? null : out.body, { status: out.status, headers: out.headers });
  }

  async function fetch(request, env) {
    const state = { body: null };
    const res = await serve(pool.pop() ?? instantiate(), request, env, state, false);
    return res === RETRY ? serve(pool.pop() ?? instantiate(), request, env, state, true) : res;
  }

  // A warm-up at load time, in the isolate's startup rather than in its first request: make the
  // first instance and send it a request for a path no app has. That does the lazy compilation
  // of the module's request path and the wrappers ahead of time (on workerd the first request
  // went from ~8 ms of CPU to ~2 ms, a JavaScript Worker's). Logs are muted; if anything throws
  // the instance is dropped.
  function warmUp(times) {
    if (!(times > 0)) return;
    const it = instantiate();
    const ex = it.inst.exports;
    it.ctx.warming = true;
    it.ctx.sync = true;
    try {
      for (let i = 0; i < times; i++) {
        const [p, size, used] = writeRequest(ex, "GET", "https://artery.invalid/.artery/warm-up", WARM_HEADERS, EMPTY);
        if (it.route) it.route(p, used);
        it.sync(p, used);
        ex.blood_free(p, size);
        const out = it.ctx.out;
        it.ctx.out = null;
        it.ctx.pending = null;
        if (!out) return;
        new Response(out.body, { status: out.status, headers: out.headers });
      }
      it.ctx.warming = false;
      it.ctx.sync = false;
      pool.push(it);
    } catch {}
  }
  warmUp(options.warm ?? WARM_TIMES);
  fetch.stats = () => ({ pooled: pool.length, memory: pool.map((it) => it.inst.exports.memory.buffer.byteLength) });
  return fetch;
}
