# blood-web: design spike

A web framework for Cloudflare Workers written in [Blood](https://blood-lang.org/)
(pre-alpha, toolchain v0.0.19), modelled on cgull. "blood-web" is a codename. This spike
tested the two risky parts: **compile-time HTML templates via a package-defined derive**,
and **running Blood as a Worker** (wasm + JS shim + JSPI) with proper Blood types.

Both work. Everything below was built and run on homelab2 on 2026-12-22. Nothing was deployed.

## What was proven

| Claim | Status | Evidence |
|---|---|---|
| A package can define `@derive(web.Template)` that reads a template string from a struct attribute | ✅ | `web/template.blood` |
| The agreed spelling `@web.html("""...""")` works | ✅ | via an attribute-owner trait (below) |
| The template is parsed at compile time; unknown fields and unsafe holes are compile errors with useful messages | ✅ | `web/refusals/` (10 fixtures, `check.sh`) |
| Context-aware escaping: text vs attribute vs URL (whole / part), event handlers and `style` refused | ✅ | `web/template_scan_tests.blood`, `web/template_tests.blood` |
| Loops, conditionals with `{:else}`, dotted paths, nested template components, `SafeHtml` | ✅ | `web/template_tests.blood` (exact output bytes) |
| Escaping builder with trailing-closure nesting, `h.article(class: "note") { h => ... }` | ✅ | `web/html.blood`, `web/html_tests.blood` |
| Blood → `wasm32-unknown-unknown` cdylib with host imports, called from JS | ✅ | `web_host/`, `examples/notes/worker/` |
| JSPI suspends across Blood frames (Node 24, and workerd) | ✅ | 20 recursive Blood frames in a scratch test; KV calls in workerd |
| Typed Request / Response / Headers / URL / params / vars / KV | ✅ | `web/http.blood`, `web/bindings.blood` |
| Handlers unit-testable natively with `provide { web.Kv.Memory, web.Vars.Memory }` | ✅ | `examples/notes/notes_tests.blood` |
| Worker runs under local workerd: GET / (template + KV read/write), GET /hello/{name}, POST, 404, HEAD, trap → 500 | ✅ | `js/dev.mjs` (Miniflare 5) |
| D1, R2, outgoing fetch | ❌ not attempted | same pattern as KV; see next steps |
| Production numbers | ❌ | not deployed, as asked |

## Setup

```sh
# toolchain: ~/.blood (installed with tools/install/install.sh); Clang 16+ needed,
# homelab2 uses ~/.local/opt/llvm-20.1.8 (no sudo)
export PATH=$HOME/.blood/bin:$HOME/.local/opt/llvm-20.1.8/bin:$HOME/.volta/bin:$PATH

blood test                                   # 21 tests, native (3.5 s clean)
sh web/refusals/check.sh                     # compile-fail tests (~24 s)
blood build notes_worker --target wasm32-unknown-unknown --emit cdylib -o build/notes.wasm
npm install                                  # miniflare (local workerd)
node js/dev.mjs build/notes.wasm 8411        # serve it; --js serves the JS twin instead
node js/bench.mjs http://127.0.0.1:8411 300  # sequential latency
node js/cpu.mjs build/notes.wasm             # in-process CPU per request
```

Layout:

```
web/                 the framework (pure Blood, native-testable)
  html.blood         Html builder, SafeHtml, escaping, URL checks
  template_scan.blood  template language + HTML context scanner (runs at compile time AND in tests)
  template.blood     trait web.Template, the @web.html attribute, the deriver
  http.blood         Headers, Request, Response, Params, routing
  bindings.blood     services web.Kv, web.Vars (+ .Memory layers for tests)
  wire.blood         the request byte format the shim writes
  refusals/          compile-fail fixtures + check.sh
web_host/            the Worker side: extern service (env.bw_* imports) + .Live layers
examples/notes/      an app: handler + native tests
examples/notes/worker/  the wasm entry (@export), its own package (see open problems)
js/shim.mjs          JS host: instance pool, imports, JSPI, request/response marshalling
js/dev.mjs, bench.mjs, cpu.mjs, twin.mjs   local workerd runner, benches, JS twin
```

## Templates

### What it looks like

```blood
@derive(web.Template)
@web.html("""
    <article class="note"><h1>{title}</h1>{#each tags as t}<span class="tag">{t}</span>{/each}{#if draft}<em>draft</em>{/if}</article>
    """)
pub struct NotePage {
    title: str
    tags: Vec<str>
    draft: bool
}

web.render(NotePage { title: "Fish & <chips>", tags: ["a"], draft: true }).into_str()
// <article class="note"><h1>Fish &amp; &lt;chips&gt;</h1><span class="tag">a</span><em>draft</em></article>
```

That is the spec'd example, unchanged, and the test asserts the exact bytes.

Language:

| Syntax | Meaning |
|---|---|
| `{path}` | a value: a field, an `#each` name, or `a.b.c` through struct fields |
| `{#each path as name} … {/each}` | over a `Vec<T>`, slice or array |
| `{#if path} … {:else} … {/if}`, `{#if !path}` | `path` must be `bool` |
| `{{` / `}}` | literal braces |

What a hole may hold, decided from the field's type at compile time:

| Type | In text | In an attribute |
|---|---|---|
| `str` | escaped `& < > " '` | escaped |
| `u64`, `i64` | decimal | decimal |
| `web.SafeHtml` | written as is | refused |
| a struct that derives `web.Template` | its `render` | refused |
| `bool` | refused ("use {#if}") | refused |
| anything else (incl. `u32`, `Option`, floats) | refused, with the type named | refused |

Where a hole sits, from an HTML scanner run over the template:

| Position | Result |
|---|---|
| element text | HTML-escaped |
| quoted attribute value | HTML-escaped |
| whole URL attribute, `href="{url}"` (`href src action formaction poster cite data`) | scheme checked at runtime (http/https/mailto/relative, else `about:invalid#blocked`), then escaped |
| URL after a fixed prefix, `href="/tags/{slug}?from={who}"` | percent-encoded |
| URL with an unfixed prefix, `href="java{x}"` | compile error |
| `on*` attributes, `style`, `srcdoc`, `srcset` | compile error |
| tag or attribute names, unquoted values | compile error |
| inside `<script>`, `<style>`, comments | braces are plain text (no holes) |

The scanner also requires elements to be closed in order (void elements excepted), and a
block to start and end in the same element and context, so `{#if x}<div>{/if}</div>` is
refused. Blocks may sit in attribute values: `class="by {#if staff}staff{:else}guest{/if}"`.

Nested components:

```blood
@derive(web.Template)
@web.html(r#"<a class="tag" href="/tags/{slug}">{label}</a>"#)
pub struct TagLink { slug: str, label: str }

@derive(web.Template)
@web.html("""
    {header}<main>{#each links as l}{l}{/each}{body}</main>
    """)
pub struct Page { header: Header, links: Vec<TagLink>, body: web.SafeHtml }
```

A compile error reads like this (from `blood check`):

```
[expand] rejected derive_attr: @web.html template, line 1, col 5: `titel` is not a field of BadField (its fields: title, tags) (Template_for_BadField) (in web/unknown_field.blood:4:1)
  hint: from `@derive` on `web.refusals.BadField`
```

### How it works

- `trait web.Template { fn render(v: Self, mut h: web.Html) }` has
  `@deriver(web.derive_template, attr_owner: web.html, uses: [web.Html.static_markup, web.Html.text, ...])`.
- `@web.html(...)` is possible because `attr_owner` lets a trait read the attributes of
  another trait. `web.html` is a marker trait, `@deriver(web.derive_html_attr, attrs: web.HtmlAttrs) pub trait html {}`;
  an owner trait must have a deriver function, so this one refuses if anyone derives it. The
  leading unlabeled argument lands in the attrs struct's first field (`src`).
- The deriver (`@budget(max_steps: 5000000)`) calls `web.scan_template`, the same function the
  runtime tests call, then walks the steps with a frame stack, resolving each path against the
  schema's types, and emits one `render` body: `static_markup` calls for template text, one
  escaping call per hole, `ExprNode.For` for `#each`, `if_expr` for `#if`, and a trait call for
  nested templates. No std or pkg deriver emitted a `for` before; building `ExprNode.For` by
  hand worked first time.
- Static runs are string literals in the binary; rendering is appends into one buffer.

### Limits found

- **Number types:** `quote { $x.to_u64() }` is refused (a quoted method call needs a `Def`
  receiver), so only `u64`/`i64` holes for now. Fix: helper functions in `uses` per width.
- **No `Option` holes yet** (`{#with opt as v}` or similar is the obvious next block).
- **Generic structs** aren't handled (paths read non-generic struct shapes).
- **Error location:** the line/col is inside the template; the file location Blood prints is
  the `@derive` line. A deriver can't see the attribute's source span.
- **One-line templates:** `"""` needs a newline after it; use `r#"..."#` for one-liners.
  Multi-line templates keep their newlines and inner indentation in the output.
- Attribute strings are capped at 64 KiB (`std.meta.MAX_ATTR_TEXT_BYTES`).
- `web.Html.static_markup` must be `pub` for derived code to call it, so it's a soft seal
  (documented as "for derived code"), like pkg/http's `raw`. `SafeHtml` itself is sealed:
  only `Html.finish` and the explicit `SafeHtml.trusted` make one.

### The builder (layer a)

```blood
let h = web.Html.new()
h.article(class: "note") { h =>
    h.h1 { h => h.text(n.title) }
    h.ul(.{}) { h =>
        for t in n.tags { h.li(class: "tag") { h => h.text(t) } }
    }
    h.a(href: user_url) { h => h.text("profile") }   // javascript: URLs become about:invalid#blocked
}
let page: web.SafeHtml = h.finish()
```

Labeled arguments are sugar for an options struct (`web.Attrs`, all fields defaulted), so
`h.article(class: "note")` is `h.article(.{ class: "note" })`; elements without attributes
take none (`h.h1 { h => ... }`). Closures are second-class in Blood (call arguments only),
which is exactly what a nesting builder needs. Escaping mirrors pkg/http's `HtmlBuf` (copied,
not depended on: pkg/http brings net/tls capabilities and wasm support is unknown).

## Talking to the Worker

### Shape

Like cgull, a Worker is a wasm module plus a JS shim, but the contract isn't CGI: the module
exports one function and imports a handful of host calls.

```
JS shim                                   Blood module (cdylib, wasm32-unknown-unknown)
-------                                   ----------------------------------------------
encode Request -> bytes  --blood_alloc-->
promising(bw_handle)(ptr, len)  -------->  bw_handle(req: [u8]) -> u32
                                             provide { web.host.Sys, web.Kv.Live, web.Vars.Live }
env.bw_kv_get   (Suspending) <-----------      web.Kv.get("NOTES", key)   // stack suspended
env.bw_take                  <-----------      copies the value out
env.bw_respond(status, headers, body) <--      web.host.respond(res)
new Response(...)
```

Imports (`web_host/host.blood`): `bw_kv_get/put/delete` (JSPI-suspending), `bw_var`,
`bw_take`, `bw_pending`, `bw_respond`, `bw_log`. A call that produces bytes returns their
length (-1 none, -2 error with the message pending) and `bw_take` copies them into a Blood
buffer. The request crosses as length-prefixed fields (`web/wire.blood`).

### The API as it looks now

```blood
namespace notes

pub fn notes.handle(req: web.Request) -> web.Response needs { web.Kv, web.Vars } {
    try { route(req)? } catch {
        web.BindingError { binding, reason } => web.Response.text(500, "KV $binding: $reason\n"),
    }
}

priv fn route(req: web.Request) -> web.Response needs { web.Kv, web.Vars } fails { web.BindingError } {
    if req.route("GET", "/") is .Some(_) { return home()? }
    if req.route("GET", "/hello/{name}") is .Some(p) {
        return page("Hello", web.render(HelloPage { name: p.get("name") }))
    }
    if req.route("POST", "/notes") is .Some(_) { return add_note(req)? }
    web.Response.not_found()
}

priv fn home() -> web.Response needs { web.Kv, web.Vars } fails { web.BindingError } {
    let visits: u64 = (std.num.parse_u64(web.Kv.get("NOTES", "visits")? ?? "0") ?? 0) + 1
    web.Kv.put("NOTES", "visits", "$visits")?
    let greeting: str = web.Vars.get("GREETING") ?? "Notes"
    ...
}
```

Types: `web.Request` (`method`, `url`, `headers`, `body`; `.path()`, `.query(name)`,
`.form(name)`, `.header(name)`, `.text()`, `.route(method, pattern) -> Option<web.Params>`),
`web.Params.get(name)` (decoded), `web.Headers` (case-insensitive, refuses CR/LF),
`web.Response` (`.html(status, SafeHtml)`, `.text`, `.json`, `.redirect`, `.not_found`).
Patterns: literal segments, `{name}`, trailing `*`; HEAD matches GET.

Bindings are Blood services: `web.Kv` (`get/put/delete`, `fails { web.BindingError }`) and
`web.Vars` (`get`). `.Live` layers live in `web_host` and need the extern service; `.Memory`
layers in `web` keep state in `Shared<Mutex<Map>>`. Tests:

```blood
test "home counts visits in KV and renders the page" {
    provide { web.Kv.Memory, web.Vars.Memory } {
        web.VarsControl.set("GREETING", "Hi there")
        let first = notes.handle(web.Request.of("GET", "/"))
        assert first.status == 200 && first.text_body().contains("visitor number 1.")
    }
}
```

The wasm entry, per app (its own package, `examples/notes/worker/`):

```blood
@export("bw_handle")
pub fn bw_handle(req: [u8]) -> u32 {
    provide { web.host.Sys, web.Kv.Live, web.Vars.Live } {
        web.host.respond(notes.handle(web.host.request(req)))
    }
    0
}
```

### Findings

- **JSPI works with Blood's wasm.** A suspending import called 20 recursive Blood frames
  deep resumed correctly (Node 24, no flags), and every KV call in workerd goes through it.
  cgull's notes already confirmed JSPI on production Workers (2026-11-29).
- **Instances can be reused without a memory reset.** Blood frees what it allocates: after
  50,000 pooled requests the instance's memory was still 1,114,112 bytes (17 pages). cgull
  needed a snapshot reset because C never frees; here the shim just pools (16 idle max, drop
  on trap or >16 MB).
- **Traps:** a trap is a wasm `unreachable`; the shim answers 500, logs Blood's trap record
  (`__blood_last_trap_ptr()` → `{kind, expr, fn, fn_len}`, a function id in release builds),
  and drops the instance. The next request is fine.

### Sizes and latency

| | |
|---|---|
| `notes.wasm` (templates, router, KV, vars, release build) | **114,327 bytes, 41.7 KB gzipped** |
| minimal Blood export with 3 imports (scratch) | 16.6 KB |
| hello-world `main` (no imports) | 3.2 KB |
| clean `blood test` (21 tests) / clean wasm build | 3.5 s / 2.8 s |

In-process (Node 24, through the real shim, in-memory KV):

| | |
|---|---|
| `new WebAssembly.Instance` | 114 µs |
| pooled request, GET /hello/x or GET / | ~120 µs |
| unpooled request | ~310–340 µs |

Over HTTP under local workerd (Miniflare 5.20261217.1), 300 sequential requests, p50,
against `js/twin.mjs`, a plain-JS Worker doing the same work (the /hello pages are byte-identical):

| Route | Blood | JS twin |
|---|---|---|
| GET /hello/bench | 3.0 ms | 3.3–4.1 ms |
| GET / (3 KV ops) | 17.4–18.0 ms | 16.7–17.8 ms |
| 404 | 2.7 ms | 2.7 ms |

Equal within noise; local KV and the loopback dominate. Workerd freezes `performance.now()`
during synchronous work, so the shim's `server-timing` header is meaningless locally; real CPU
numbers need a deploy (cgull's GraphQL CPU bench would carry over).

## Open problems

1. **Per-app export boilerplate.** The `@export` + `provide { ... }` wrapper has to be written
   by the app: a deriver can emit functions (`std.meta.Item.Fn`) but not `@export` ones (no
   export name field), and an export must be non-generic with no `needs`. Options: ask
   upstream for `export_name` on `Item.Fn`; or generate the 8-line file from the tool; or keep
   it as a documented idiom.
2. **`--allow-undefined` has to live in its own package.** `common: Link { ld_flags: [...] }`
   applies to native links too, so `blood test` failed to link (`clang: unknown argument`)
   when the handler's package carried it. Hence `examples/notes/worker/`. A wasm-only `Link`
   field upstream would remove the split.
3. **Routing.** Function-pointer types can't carry `needs` (`fn(str) -> str needs { S }` is
   a syntax error), and closures can't be stored, so a runtime route table of effectful
   handlers isn't possible. Closures with effects can be passed as arguments (tested). Today
   routing is `if req.route(...) is .Some(p)`. The Blood-native answer is probably a derive
   on a service, like pkg/http's `@derive(http.Api)` (`@http.get(path: "/x/{id}")` on ops,
   typed params). Worth doing next.
4. **Compiler rough edges seen:** a layer implementing two services that share an op name
   (`get`) gave `internal_error: direct seal encode` instead of a clean error; `(r.1)(path)`
   gave `not_built_yet: construct: malformed`. Pre-alpha; worth reporting upstream.
5. **Bindings beyond KV.** D1 (prepare/bind/rows), R2, outgoing `fetch`, cron, Durable
   Objects are not done. They follow the KV pattern: one suspending import per call, bytes
   back through `bw_take`; D1 rows want a typed binary format like cgull's, and a
   `@derive(web.Row)` (or reuse of `pkg/sql`'s Row derive) would map them to structs.
6. **Data copies.** Every value crosses as bytes and is copied into a fresh Blood buffer;
   fine for pages and KV values, worth revisiting for large bodies (streaming, R2).
7. **Template gaps:** `Option` blocks, other integer widths, generic structs, partial
   attributes (`{#if}` around a whole attribute), `{@html}`-style raw holes for `SafeHtml`
   are all small additions. Whitespace control (trimming template indentation) is a choice.
8. **Pre-alpha churn.** The repo's docs at HEAD are already ahead of the 0.0.19 toolchain,
   and the language has no back-compat promise before 1.0.

## Recommended next steps

1. Routing: a `@derive(web.Routes)` on a service, modelled on `pkg/http/app/route.blood`
   (typed path params, method attrs, a generated dispatcher), replacing the `if` chain.
2. Tooling like cgull's: `blood-web new/build/dev/deploy` (or a `cf`/Vite plugin) that builds
   the wasm, writes the Worker entry and the `@export` file, and runs `cf dev`.
3. D1 and `fetch`, then R2, following the KV pattern; a typed row format.
4. Deploy a throwaway Worker to measure real CPU time against the JS twin (needs your OK).
5. Template additions from the list above; then a Book-style doc site, as for cgull.
6. Report the two compiler errors upstream (with minimal repros) if you want to.

## Decisions for Matthew

- **A name** (and whether the repo goes public).
- **Template attribute spelling:** keep `@web.html("""...""")` (needs the marker trait
  `web.html`), or use the trait's own attribute, `@web.Template("""...""")`, which needs no
  marker. Both work.
- **Strict templates:** end tags must be explicit and in order (no implicit `</p>`/`</li>`).
  Good for catching mistakes; stricter than browsers.
- **Routing style:** a derive on a service (typed, like `http.Api`) vs the current
  `req.route(...)` chain.
- **Tooling:** standalone CLI like cgull, or lean on `cf` + a Vite plugin from the start.
- **Depend on pkg/http** (for `HtmlBuf`, headers, cookies) or stay self-contained as now.
