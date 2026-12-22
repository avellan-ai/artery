// The JavaScript side of a artery Worker. It runs a Blood module built with
// `--target wasm32-unknown-unknown --emit cdylib` that exports `artery_handle(req: [u8]) -> u32`
// and imports `env.artery_*` (artery_host/host.blood). Each request gets an instance to itself; the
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

const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const lbytes = (b) => concat([u32(b.length), b]);
const lstr = (s) => lbytes(enc.encode(s));
function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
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

function encodeValue(x) {
  if (x === null || x === undefined) return new Uint8Array([0]);
  if (typeof x === "number" || typeof x === "bigint") {
    const b = new Uint8Array(9);
    const v = new DataView(b.buffer);
    if (typeof x === "bigint" || Number.isInteger(x)) { b[0] = 1; v.setBigInt64(1, BigInt(x), true); }
    else { b[0] = 2; v.setFloat64(1, x, true); }
    return b;
  }
  if (typeof x === "string") return concat([new Uint8Array([3]), lstr(x)]);
  const bytes = x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length);
  return concat([new Uint8Array([4]), lbytes(bytes)]);
}

function encodeRows(columns, rows) {
  const parts = [u32(columns.length), ...columns.map(lstr), u32(rows.length)];
  for (const r of rows) for (const x of r) parts.push(encodeValue(x));
  return concat(parts);
}

function encodeRun(changes, last) {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  v.setBigUint64(0, BigInt(changes), true);
  v.setBigInt64(8, BigInt(last), true);
  return b;
}

// R2 object info (artery/r2.blood): key, etag, content type, size (u64), uploaded (u64 ms).
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
function encodeInfo(o) {
  return concat([lstr(o.key), lstr(o.etag ?? ""), lstr(o.httpMetadata?.contentType ?? "application/octet-stream"), u64(o.size ?? 0), u64(o.uploaded ? o.uploaded.getTime() : 0)]);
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
    const r2 = (name) => {
      const b = ctx.env?.[name];
      return b && typeof b.head === "function" && typeof b.put === "function" ? b : null;
    };
    const failR2 = (name, err) => { hold(err ? String(err) : `no R2 bucket bound as ${name}`); return -2; };
    const imports = { env: {
      artery_kv_get: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try {
          const v = await ns.get(text(kp, kn));
          return v === null ? -1 : hold(v);
        } catch (e) { return failKv(name, e); }
      }),
      artery_kv_put: new WebAssembly.Suspending(async (bp, bn, kp, kn, vp, vn, ttl, exp) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        const opts = {};
        if (ttl >>> 0) opts.expirationTtl = ttl >>> 0;
        if (exp >>> 0) opts.expiration = exp >>> 0;
        try { await ns.put(text(kp, kn), text(vp, vn), opts); return 0; } catch (e) { return failKv(name, e); }
      }),
      artery_kv_delete: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        try { await ns.delete(text(kp, kn)); return 0; } catch (e) { return failKv(name, e); }
      }),
      // A page: complete (u8), cursor, key count, keys.
      artery_kv_list: new WebAssembly.Suspending(async (bp, bn, pp, pn, cp, cn, limit) => {
        const name = text(bp, bn), ns = kv(name);
        if (!ns) return failKv(name);
        const opts = {};
        const prefix = text(pp, pn), cursor = text(cp, cn);
        if (prefix) opts.prefix = prefix;
        if (cursor) opts.cursor = cursor;
        if (limit >>> 0) opts.limit = limit >>> 0;
        try {
          const r = await ns.list(opts);
          return hold(concat([new Uint8Array([r.list_complete ? 1 : 0]), lstr(r.cursor ?? ""), u32(r.keys.length), ...r.keys.map((k) => lstr(k.name))]));
        } catch (e) { return failKv(name, e); }
      }),
      artery_var: (np, nn) => {
        const v = ctx.env?.[text(np, nn)];
        return typeof v === "string" ? hold(v) : -1;
      },
      artery_d1: new WebAssembly.Suspending(async (bp, bn, sp, sn, pp, pn, rows) => {
        const name = text(bp, bn), db = ctx.env?.[name];
        if (!db || typeof db.prepare !== "function") { hold(`no D1 database bound as ${name}`); return -2; }
        try {
          const stmt = db.prepare(text(sp, sn)).bind(...decodeValues(read(pp, pn)));
          if (rows) {
            const r = await stmt.raw({ columnNames: true });
            return hold(encodeRows(r[0] ?? [], r.slice(1)));
          }
          const r = await stmt.run();
          return hold(encodeRun(r.meta?.changes ?? 0, r.meta?.last_row_id ?? 0));
        } catch (e) { hold(String(e?.message ?? e)); return -2; }
      }),
      artery_fetch: new WebAssembly.Suspending(async (rp, rn) => {
        try {
          const r = decodeRequest(read(rp, rn));
          const res = await globalThis.fetch(r.url, { method: r.method, headers: r.headers, body: r.body.length ? r.body : undefined });
          const lines = [...res.headers].map(([k, v]) => `${k}: ${v}\n`).join("");
          return hold(concat([u32(res.status), lstr(lines), lbytes(new Uint8Array(await res.arrayBuffer()))]));
        } catch (e) { hold(String(e?.message ?? e)); return -2; }
      }),
      artery_r2_get: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.get(text(kp, kn));
          if (o === null) return -1;
          return hold(concat([encodeInfo(o), lbytes(new Uint8Array(await o.arrayBuffer()))]));
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_head: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.head(text(kp, kn));
          return o === null ? -1 : hold(encodeInfo(o));
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_put: new WebAssembly.Suspending(async (bp, bn, kp, kn, vp, vn, cp, cn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try {
          const o = await b.put(text(kp, kn), read(vp, vn), { httpMetadata: { contentType: text(cp, cn) } });
          return hold(encodeInfo(o));
        } catch (e) { return failR2(name, e); }
      }),
      artery_r2_delete: new WebAssembly.Suspending(async (bp, bn, kp, kn) => {
        const name = text(bp, bn), b = r2(name);
        if (!b) return failR2(name);
        try { await b.delete(text(kp, kn)); return 0; } catch (e) { return failR2(name, e); }
      }),
      // A page: truncated (u8), cursor, object count, infos, prefix count, prefixes.
      artery_r2_list: new WebAssembly.Suspending(async (bp, bn, pp, pn, cp, cn, dp, dn, limit) => {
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
          return hold(concat([new Uint8Array([r.truncated ? 1 : 0]), lstr(r.truncated ? r.cursor ?? "" : ""), u32(r.objects.length), ...r.objects.map(encodeInfo), u32(prefixes.length), ...prefixes.map(lstr)]));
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
      artery_respond: (status, hp, hn, bp, bn) => {
        const headers = new Headers();
        for (const line of text(hp, hn).split("\n")) {
          const i = line.indexOf(": ");
          if (i > 0) headers.append(line.slice(0, i), line.slice(i + 2));
        }
        ctx.out = { status, headers, body: read(bp, bn) };
      },
      artery_log: (level, p, n) => (level ? console.error : console.log)(text(p, n)),
    }};
    inst = new WebAssembly.Instance(module, imports);
    inst.exports.__wasm_call_ctors?.();
    return { inst, ctx, handle: WebAssembly.promising(inst.exports.artery_handle) };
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
    const it = pool.pop() ?? instantiate();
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
      console.error("artery: request trapped:", e?.message ?? e, trapMessage(it.inst));
    }
    const out = it.ctx.out;
    it.ctx.env = null;
    it.ctx.out = null;
    if (ok && reuse && pool.length < POOL_MAX && it.inst.exports.memory.buffer.byteLength <= MEMORY_MAX) pool.push(it);
    if (!ok) return new Response("Internal Server Error\n", { status: 500 });
    if (out.headers.has("x-artery-r2-bucket")) return serveR2(request, out, env);
    const noBody = request.method === "HEAD" || out.status === 204 || out.status === 304;
    return new Response(noBody ? null : out.body, { status: out.status, headers: out.headers });
  };
  fetch.stats = () => ({ pooled: pool.length, memory: pool.map((it) => it.inst.exports.memory.buffer.byteLength) });
  return fetch;
}
