# Artery: design

Artery is a web framework for Cloudflare Workers written in [Blood](https://blood-lang.org/)
(pre-alpha, toolchain v0.0.19), modelled on cgull. An app is a Blood service whose
operations are routes, a layer that implements them, and compile-time HTML templates.
What a Worker reaches (KV, D1, R2, outgoing fetch, variables) is a Blood service too, with a
host-backed `.Live` layer on the Worker and an in-memory layer for native tests.

Status (2026-12-22): private GitHub repo `matthewp/artery`. Everything below was built
and run on homelab2, and a throwaway copy was measured on Cloudflare and then deleted.

## What works

| | Status | Where |
|---|---|---|
| `@derive(artery.Template)` + `@artery.html("""...""")`: compile-time templates, context escaping, compile errors | ✅ | `artery/template.blood`, `artery/template_scan.blood` |
| Escaping HTML builder with trailing closures | ✅ | `artery/html.blood` |
| `@derive(artery.Routes)` on a service: typed path params, 404/405 + `Allow`, HEAD, `artery.Fail` errors | ✅ | `artery/routes.blood`, `artery/router.blood` |
| Query, form (urlencoded + multipart), header, cookie and JSON parameters by `@artery.from(..)`, 400s | ✅ | `artery/inputs.blood` |
| Lazy request headers: `req.header` / `req.cookie` / header and cookie parameters ask the shim for one header when read (`artery.RequestData`) | ✅ | `artery/http.blood`, `artery_host/host.blood` |
| Bindings as services: `artery.Kv`, `artery.D1`, `artery.R2`, `artery.Fetch`, `artery.Vars` | ✅ | `artery/bindings.blood`, `artery/d1.blood`, `artery/r2.blood`, `artery/fetch.blood` |
| Test layers for every binding, bundled as `artery.Testing` | ✅ | same files |
| Durable Objects: `@derive(artery.DurableObject)` services, typed stubs, storage (KV, SQL), alarms, hibernatable WebSockets (text and binary), test layers | ✅ | `artery/objects.blood`, `examples/chat` |
| Streaming: `artery.stream`, `artery.events` (server-sent events), a fetched body read in pieces or passed on | ✅ locally, not yet on Cloudflare | `artery/stream.blood`, `artery/fetch.blood`, `examples/flow` |
| Worker host: wasm32 cdylib + JS shim, JSPI for every binding call | ✅ | `artery_host/host.blood`, `js/shim.mjs` |
| CLI: `artery new / build / test / dev / deploy` | ✅ | `bin/artery.mjs`, `template/` |
| Runs under `cf dev` (local workerd) with KV, D1, R2 simulated and real outgoing fetch | ✅ | `examples/bench` |
| Deployed and measured on Cloudflare, against a plain-JS twin | ✅ | below, "Measured on Cloudflare" |
| 66 native tests, 48 compile-fail fixtures (run in parallel) | ✅ | `blood test`, `sh tests/refusals/check.sh` |

## An app

`artery new hello` writes this (`app/app.blood`, trimmed):

```blood
namespace hello

@derive(artery.Template)
@artery.html("""
    <main><h1>Hello, {name}!</h1><p><a href="/">Back</a></p></main>
    """)
pub struct HelloPage {
    name: str
}

@derive(artery.Routes)
pub service hello.App {
    @artery.get("/")
    fn home() -> artery.Response

    @artery.get("/hello/{name}")
    fn hello(name: str) -> artery.Response

    @artery.get("/api/add/{a}/{b}")
    fn add(a: i64, b: i64) -> artery.Response
}

pub layer hello.App.Live: hello.App needs { artery.Vars } {
    fn home() -> artery.Response { .. artery.Vars.get("GREETING") .. }
    fn hello(name: str) -> artery.Response {
        page("Hello", artery.render(HelloPage { name: name.clone() }))
    }
    fn add(a: i64, b: i64) -> artery.Response {
        artery.Response.json(200, "{\"sum\":${a + b}}")
    }
}
```

and its tests (`app/app_tests.blood`) route the real app natively, with every binding in memory:

```blood
test "typed parameters, 404 and 405" {
    provide { artery.Testing, hello.App.Live } {
        assert get("/api/add/2/-5").text_body() == "{\"sum\":-3}"
        assert get("/api/add/2/x").status == 404     // b is an i64
        assert get("/nope").status == 404
        assert hello.App.handle(artery.Request.of("POST", "/")).status == 405
    }
}
```

## Routing

`@derive(artery.Routes)` on a service writes
`fn {T}.handle(req: artery.Request) -> artery.Response needs { {T} }` (plus `artery.RequestData`
when a route has query, form, header, cookie or JSON parameters), and
`fn {T}.route_info(req) -> u64` (which route would answer, and whether it reads the body; the
Worker's shim asks it first, see "The Worker side"). Because the routes are a
service's operations, a route's implementation can `needs { .. }` anything (on its layer), which
a table of function pointers could not (`fn(..) needs { S }` is not a type in Blood).

- **Attributes:** `@artery.get`, `@artery.post`, `@artery.put`, `@artery.patch`, `@artery.delete`, each with
  the path: `@artery.get("/notes/{id}")` or `@artery.get(path: "/notes/{id}")`. They are plain
  marker traits (`pub trait get {}`); the deriver reads them from each operation's attributes.
- **Paths:** literal segments, `{name}` for one segment (percent-decoded), and a final
  `{*name}` for the rest of the path.
- **Path parameters, by type:** `str`, `u64`, `i64` come from the path segment of the same name;
  `artery.Request` is the request. A typed segment that doesn't parse (`/notes/abc` for
  `id: u64`) doesn't match, so it falls through to later routes and then 404.
- **Other sources, by attribute** (`artery/inputs.blood`, see "Route parameters" below):
  `@artery.from(query)`, `form`, `header`, `cookie` and `json`.
- **Results:** `artery.Response` as is; `artery.SafeHtml` or any template (a `artery.Template` type) as a
  200 HTML page; `str` as 200 text.
- **Failures:** an operation may declare one failure type that implements `artery.Fail`
  (`fn response(e: Self) -> artery.Response`); the dispatcher catches it and answers with that.
  `artery.BindingError` (what every binding fails with) is a 500 whose reason goes to the Worker
  log (`artery.Response.log`, written with `console.error`), not to the client.
- **Order and misses:** routes are tried in declaration order: method (HEAD runs GET routes; the
  shim drops the body), path, typed guards. No match is a 404, or a 405 with `Allow` when the
  path exists under other methods (`artery.unmatched`, from a `METHOD /pattern` table the derive
  writes as a string).
- **Compile errors** (fixtures in `tests/refusals/route_*.blood`), for example:
  - `` `note`'s path "/notes/{id}" has {id}, but `note` has no parameter `id` ``
  - `` `hello`'s parameter `who` is not in its path "/hello/{name}" (write {who} in the path, or take artery.Request) ``
  - `` `home` needs a route attribute: @artery.get("/path"), @artery.post, @artery.put, @artery.patch or @artery.delete ``
  - `` `page`'s parameter `n` is a type routes cannot fill: use str, u64 or i64 for a path segment, or artery.Request ``
  - `` `files`'s path "/f/{*rest}/x": {*rest} (the rest of the path) goes last ``

### Route parameters

```blood
@derive(std.Json)
pub struct NoteIn { title: str, stars: u64 }

@derive(artery.Routes)
pub service notes.App {
    @artery.get("/search")
    fn search(@artery.from(query) q: str, @artery.from(query) page: Option<u64>,
              @artery.from(header) accept_language: Option<str>) -> SearchPage

    @artery.get("/tags")
    fn tags(@artery.from(query) tag: Vec<str>, @artery.from(query) draft: bool) -> str

    @artery.post("/notes")
    fn add(@artery.from(form) title: str, @artery.from(form) body: Option<str>) -> artery.Response

    @artery.post("/api/notes")
    fn add_json(@artery.from(json) note: NoteIn, @artery.from("x-tenant", header) tenant: str) -> str

    @artery.get("/me")
    fn me(@artery.from(cookie) sid: str) -> str
}
```

- **The spelling.** Blood gives a deriver only *one* attribute block per parameter: the one
  owned by its trait's `attr_owner` (the compiler skips the rest). So `@artery.query` and
  `@artery.header` can't both reach the Routes derive; one trait, `artery.from`, takes the source
  as a bare flag (`@artery.from(query)` is `query: true`) and an optional name, written first
  (`@artery.from("x-tenant", header)`) or as `name:`. A header's default name is the parameter's
  with `_` as `-`, lower case (`accept_language` is `accept-language`).
- **Types:** `str`, `u64`, `i64`, `bool`; `Option<T>` when it may be absent; `Vec<T>` for every
  value of a repeated query key or form field (headers and cookies have one). A `bool` reads
  `true/false`, `1/0`, `on/off`, `yes/no`, and an empty value (`?draft`, a ticked checkbox) as true;
  a missing plain `bool` is false. `@artery.from(json)` decodes the body into a `std.Json` type.
- **Bodies:** form fields from `application/x-www-form-urlencoded` (or no content type) and
  `multipart/form-data`, whose parts are read as text (a file part's value is its contents,
  invalid UTF-8 replaced; no streaming, no file names yet). JSON accepts `application/json`,
  `*+json` or no content type. A route reads its body one way: form fields or one JSON value.
- **Bad input is a 400** (`artery.BadInput`, an `artery.Fail`): `Bad Request: missing query
  parameter "q"`, `query parameter "page" must be a whole number, not "two"`, `missing form field
  "title"`, `invalid JSON body: ..`; a body of the wrong content type is a 415. This happens after
  the path matched, so a malformed query value never falls through to another route.
- **Compile errors** (`tests/refusals/from_*.blood`): two sources on one parameter, no source,
  an unknown one (Blood's own `unknown attribute key querry`), a type it can't fill, a `Vec`
  header, two parameters reading the same value, a body read twice, `@artery.from` on the
  `artery.Request`, a header name that isn't a token, a JSON type without `std.Json`.
- **Generated code:** per route, a spec string (one line per parameter: source, kind, count,
  name) and one call `artery.inputs(req, spec)` that reads every value once (the query string and
  form body are split once) and checks it; then infallible getters by index
  (`artery.Inputs.opt_u64(route_in, 1)`). JSON is `let route_j: T = try { artery.json_body<T>(req)? }
  catch { e => return artery.fail_response(e) }`.
- **What crosses to the module:** method, URL and, for a route that reads it (form or JSON
  parameters, or the whole `artery.Request`), the body. Header and cookie parameters are looked
  up one at a time through `artery.RequestData`, the same as `req.header`; see "Lazy request
  headers". (Before that, the derive wrote `{T}.route_needs()`, a table of the header names each
  route read, for the shim to copy just those in; it is gone.)

What the derive writes is deliberately small: per route, `if artery.route_hit(req, M, P) { let
route_p = artery.route_params(req, P); if <typed guards> { return <op call, converted> } }`, then
`artery.unmatched(req, table)`. The matching, parsing and 404/405 logic are ordinary functions in
`artery/router.blood`, tested directly.

Limits: one failure type per operation (catching several needs a destructuring arm per type,
as pkg/http does; not written yet); the 400 text isn't configurable per app yet; no enum
parameters; no route prefixes or mounting; no reverse URL builders.

## Templates

### What it looks like

```blood
@derive(artery.Template)
@artery.html("""
    <article class="note"><h1>{title}</h1>{#each tags as t}<span class="tag">{t}</span>{/each}{#if draft}<em>draft</em>{/if}</article>
    """)
pub struct NotePage {
    title: str
    tags: Vec<str>
    draft: bool
}

artery.render(NotePage { title: "Fish & <chips>", tags: ["a"], draft: true }).into_str()
// <article class="note"><h1>Fish &amp; &lt;chips&gt;</h1><span class="tag">a</span><em>draft</em></article>
```

The test (`artery/template_tests.blood`) asserts the exact bytes.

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
| `artery.SafeHtml` | written as is | refused |
| a struct that derives `artery.Template` | its `render` | refused |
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
@derive(artery.Template)
@artery.html(r#"<a class="tag" href="/tags/{slug}">{label}</a>"#)
pub struct TagLink { slug: str, label: str }

@derive(artery.Template)
@artery.html("""
    {header}<main>{#each links as l}{l}{/each}{body}</main>
    """)
pub struct Page { header: Header, links: Vec<TagLink>, body: artery.SafeHtml }
```

A compile error reads like this (from `blood check`; fixtures in `tests/refusals/`):

```
[expand] rejected derive_attr: @artery.html template, line 1, col 5: `titel` is not a field of BadField (its fields: title, tags) (Template_for_BadField) (in tests/refusals/unknown_field.blood:4:1)
  hint: from `@derive` on `artery.refusals.BadField`
```

### How it works

- `trait artery.Template { fn render(v: Self, mut h: artery.Html) }` has
  `@deriver(artery.derive_template, attr_owner: artery.html, uses: [artery.Html.static_markup, artery.Html.text, ...])`.
- `@artery.html(...)` is possible because `attr_owner` lets a trait read the attributes of
  another trait. `artery.html` is a marker trait, `@deriver(artery.derive_html_attr, attrs: artery.HtmlAttrs) pub trait html {}`;
  an owner trait must have a deriver function, so this one refuses if anyone derives it. The
  leading unlabeled argument lands in the attrs struct's first field (`src`).
- The deriver (`@budget(max_steps: 5000000)`) calls `artery.scan_template`, the same function the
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
- Templates may hold any UTF-8 (text, attribute values, raw text); the scanner steps whole
  characters (it used to slice single bytes, which refused `·` or `→` with `utf8_boundary`).
- `artery.Html.static_markup` must be `pub` for derived code to call it, so it's a soft seal
  (documented as "for derived code"), like pkg/http's `raw`. `SafeHtml` itself is sealed:
  only `Html.finish` and the explicit `SafeHtml.trusted` make one.

### The builder (layer a)

```blood
let h = artery.Html.new()
h.article(class: "note") { h =>
    h.h1 { h => h.text(n.title) }
    h.ul(.{}) { h =>
        for t in n.tags { h.li(class: "tag") { h => h.text(t) } }
    }
    h.a(href: user_url) { h => h.text("profile") }   // javascript: URLs become about:invalid#blocked
}
let page: artery.SafeHtml = h.finish()
```

Labeled arguments are sugar for an options struct (`artery.Attrs`, all fields defaulted), so
`h.article(class: "note")` is `h.article(.{ class: "note" })`; elements without attributes
take none (`h.h1 { h => ... }`). Closures are second-class in Blood (call arguments only),
which is exactly what a nesting builder needs. Escaping mirrors pkg/http's `HtmlBuf` (copied,
not depended on: pkg/http brings net/tls capabilities and wasm support is unknown).

## Bindings

Each KV namespace, R2 bucket or D1 database is a service of the app's own, declared with the
Worker binding it stands for and the operations it uses; the derive writes a `.Live` layer (over
`artery.KvHost` / `R2Host` / `D1Host`, which `artery_host` implements with the shim's JSPI
imports) and a `.Memory` layer (over the test stores in `artery.Testing`):

```blood
@derive(artery.D1) @artery.binding("DB")
pub service Db {
    fn query(sql: str, params: Vec<artery.Value>) -> Vec<artery.Row> fails { artery.BindingError };
    fn run(sql: str, params: Vec<artery.Value>) -> artery.D1Run fails { artery.BindingError };
}

fn item(id: i64) -> artery.Response needs { Db } fails { artery.BindingError } {
    let rows = Db.query("SELECT id, name, price FROM items WHERE id = ?", [artery.Value.Int { value: id }])?
    if rows.len() == 0 { return artery.Response.not_found() }
    artery.Response.json(200, "{\"name\":\"${rows[0].text("name")}\"}")
}
```

| Kind | Operations a service may declare | Test layer |
|---|---|---|
| `@derive(artery.Kv)` | `get(key) -> Option<str>`, `put`, `put_with(key, value, artery.KvPut)`, `delete`, `list(artery.KvList) -> artery.KvPage` | `X.Memory` (`artery.KvMemory.Store`) |
| `@derive(artery.R2)` | `get(key) -> Option<artery.Object>`, `put(key, body: [u8], content_type) -> artery.ObjectInfo`, `head`, `delete`, `list`, `serve(req, key)` | `X.Memory` |
| `@derive(artery.D1)` | `query(sql, params: Vec<artery.Value>) -> Vec<artery.Row>`, `run(..) -> artery.D1Run { changes, last_row_id }` | `X.Memory` (`artery.D1Memory.Fake` + `artery.D1Control.answer(sql, rows)` / `.log()`) |

Outgoing fetch and variables stay single services:

| Service | Operations | Test layer |
|---|---|---|
| `artery.Fetch` | `send(artery.Request) -> artery.Response` (and `artery.fetch_url(url)`); piece by piece, see "Streaming" | `artery.Fetch.Fake` + `artery.FetchControl.reply(url, res)` / `.sent()` |
| `artery.Vars` | `get(name) -> Option<str>` | `artery.Vars.Memory` + `artery.VarsControl.set` |

All fail with `artery.BindingError { binding, reason }`. `artery.Value` is `Null | Int | Real | Text |
Blob`; `artery.Row` has `.get(col)`, `.text(col)`, `.int(col)`, `.is_null(col)`.

`artery.D1Memory.Fake` is not a SQL engine: a test sets the rows a given statement answers and checks
the log of what ran (`SELECT ... WHERE id = ? [3]`). Real SQL runs under `artery dev`.

Bundles: `artery.Testing` (every test layer) for tests, `artery.host.Worker` (`artery.host.Sys` and
every `.Live` layer) for the module entry. A `provide` may list layers the body doesn't use.

Wire formats (all little-endian, `artery/wire.blood`, `artery/d1.blood`, `artery/fetch.blood`,
`artery/r2.blood`, mirrored in `js/shim.mjs`): the request as length-prefixed fields; D1 values
as a tag byte and payload, rows as columns then values; a fetch response as status, header
lines, body; an R2 object as content type then body. A call that produces bytes returns their
length (-1 none, -2 error with the message pending) and `artery_take` copies them in.

## Durable Objects

A Durable Object class is a service, derived like a binding. Every operation takes the object it
runs on first, as an `artery.Durable` (binding, name or id):

```blood
@derive(artery.DurableObject) @artery.binding("ROOMS")
pub service chat.Room {
    fn post(room: artery.Durable, who: str, text: str) -> u64 fails { artery.BindingError };
    fn visit(room: artery.Durable, last: u64) -> chat.Summary fails { artery.BindingError };
    fn remind(room: artery.Durable, text: str, seconds: u64) fails { artery.BindingError };
    fn alarm(room: artery.Durable) fails { artery.BindingError };
    fn on_message(room: artery.Durable, socket: artery.Socket, text: str) fails { artery.BindingError };
}

pub layer chat.Room.Live: chat.Room needs { artery.Storage, artery.Sockets } {
    fn post(room: artery.Durable, who: str, text: str) -> u64 fails { artery.BindingError } {
        let r = room.exec("INSERT INTO messages (who, text) VALUES (?, ?)", [
            artery.Value.Text { value: who.clone() }, artery.Value.Text { value: text.clone() },
        ])?
        room.broadcast("$who: $text")?
        r.last_row_id.to_u64()
    }
    // ..
}

// A route, in a layer that needs { chat.Room }:
let n = chat.Room.post(chat.Room.named(name), "ada", "hi")?
```

What the derive makes, beside checking each operation (first parameter `artery.Durable`, no `mut`
parameters, `fails { artery.BindingError }` exactly, the shapes of the reserved operations below,
no `named`/`id`/`dispatch`/`dispatch_bytes`):

- `chat.Room.named(name)` and `chat.Room.id(hex)`: the `artery.Durable` for an object.
- `chat.Room.Stub`, a layer for `chat.Room` that sends each call to the object: arguments as
  `std.Json` texts, one per line, the result as JSON back. So every argument and result type must
  derive `std.Json` (unit results are none).
- `chat.Room.dispatch(obj, op, args)`, which the object's entry calls: decodes, calls the
  service (the app's own layer, provided there), encodes. `chat.Room.dispatch_bytes(obj, socket,
  data)` does the same for a binary WebSocket message, whose bytes cross as they are; it answers
  `false` for a class without `on_bytes`.

The CLI does the rest. For each class it finds (`@derive(artery.DurableObject)` in `app/`) the
generated entry provides `chat.Room.Stub` to the routes, and the `artery_object` export provides
`chat.Room.Live` (or the layer named in package.json's `"artery": { "objects": { "chat.Room":
"chat.Room.Live" } }`) with the host layers and the other classes' stubs. `build/worker.js`
exports the class: `export class Room extends handle.objectClass(DurableObject, "ROOMS") {}`
(the class is the service's last name). `cloudflare.config.ts` declares it, which is also its
migration (cf deploy creates the namespace the first time):

```ts
exports: { Room: exports.durableObject({ storage: "sqlite" }) },
// optional; without it the shim uses ctx.exports.Room:
env: { ROOMS: bindings.durableObject({ worker: "artery-chat", exportName: "Room" }) },
```

`artery build` refuses a class that isn't declared, isn't SQLite-backed, or whose `env` binding
points at another export.

Inside the object:

| Service | Operations (all take the object first) | Test layer |
|---|---|---|
| `artery.Storage` | `get(key) -> Option<str>`, `put`, `delete -> bool`, `list(artery.StorageList { prefix, start, limit }) -> Vec<artery.Stored>`, `sql(query, params) -> Vec<artery.Row>`, `exec(..) -> artery.D1Run`, `set_alarm(at_ms)`, `set_alarm_in(delay_ms)`, `alarm_at() -> Option<u64>`, `cancel_alarm()` | `artery.Storage.Memory` + `artery.StorageControl.answer_sql / sql_log / alarm_of` |
| `artery.Sockets` | `send(socket, text)`, `send_bytes(socket, data)`, `sockets() -> Vec<artery.Socket>`, `close(socket, code, reason)`; `room.broadcast(text)`, `room.broadcast_bytes(data)` | `artery.Sockets.Memory` + `artery.SocketsControl.open(obj) / sent(socket) / sent_bytes(socket) / is_open` |

Each is also a method on `artery.Durable` (`room.get("k")?`, `room.sql(..)?`, `room.send(s, "hi")?`).
Both test layers are in `artery.Testing`. The memory storage keeps key-value pairs per object and
fakes SQL like `artery.D1.Fake` (canned answers, a log); the clock is 0, so `set_alarm_in(30000)`
reads back as 30000.

Reserved operations, run by the runtime rather than through the stub (the stub refuses them):
`alarm(obj)` when an alarm fires (a failure throws, so Cloudflare retries it), and for WebSockets
`on_connect(obj, socket)`, `on_message(obj, socket, text: str)`, `on_bytes(obj, socket, data: [u8])`,
`on_close(obj, socket, code: u64, reason: str)`. A class declares only the ones it wants.

WebSockets: a Worker route answers `artery.websocket(chat.Room.named(name))`, a marker response;
the shim checks the request is an upgrade (else 426) and hands it to the object's `fetch()`,
which accepts the socket with Cloudflare's hibernation API (`ctx.acceptWebSocket(server, [id])`,
the object's name in the socket's attachment) and answers 101. Messages and closes come back as
`webSocketMessage` / `webSocketClose` and run the operations. A binary message runs
`on_bytes`; for a class without one it is read as UTF-8 and runs `on_message` (the shim learns
which from the class's first answer).

How it maps onto the runtime:

- **Instances:** a call runs on a pooled wasm instance like a request, and the instance is back in
  the pool when the call ends. Nothing in Blood memory outlives a call: an object's state is its
  storage. That keeps an idle object cheap (no instance pinned per object) and fits hibernation,
  which evicts objects anyway. The alternative, a wasm instance per live object with Blood state
  between calls, would need per-object memory caps and an actor loop; not done.
- **Storage is synchronous.** Objects are SQLite-backed, so `ctx.storage.kv` and
  `ctx.storage.sql` answer without a promise and the imports need no JSPI. Calls still run under
  JSPI (`promising`), since alarms, other objects, fetch and the Worker's bindings wait.
- **Gates:** Cloudflare's input gate holds other events while storage runs, and synchronous KV/SQL
  are inside it, so a call's reads and writes are atomic unless it waits on something outside
  (another object, fetch): then other calls can interleave, as in JavaScript.
- **Who can touch storage:** the shim knows which object a call runs in and refuses storage and
  socket calls for any other `artery.Durable`, and every one from a Worker route ("a Durable
  Object's storage and sockets are only reachable inside it").
- **Names:** an object made by name gets it with every call; for alarms and socket events it
  comes from `ctx.id.name`, the socket's attachment, or a one-row `artery_meta` table the first
  call writes.

Checked on Cloudflare (2026-12-23, a throwaway deploy of `examples/chat`, deleted after):
cf created the namespace from the `exports` entry; RPC, KV, SQL, a 3-second alarm, per-room
isolation, 400s, and WebSockets (broadcast, close, 426, a socket idle for 40 s and then used)
all worked as under `artery dev`.

Limits now: no `newUniqueId` (only `named` and `id(hex)`); no in-memory state between calls; an
operation calling another object of its own class reaches its own layer, not the stub: wrap the
call in `provide { chat.Room.Stub } { .. }` and add `artery.ObjectHost` to the layer's `needs`
(checked under `artery dev`); other classes' stubs are provided already; one failure type per operation;
`list` and SQL results are read whole; no WebSocket auto-response; no
`blockConcurrencyWhile`, `getByName` or location hints; the storage fake has no SQL engine.

## Streaming

A route can answer piece by piece, pass on a fetched answer while it is still arriving, and a
Durable Object can exchange raw bytes over its WebSockets. `examples/flow` does all three.

```blood
// Pieces. The answer starts at once; each write waits until the visitor has taken the last.
fn ticks() -> artery.Response fails { artery.BindingError } {
    artery.stream(content_type: "text/plain") { out =>
        for i in 0..10u64 {
            out.write("tick $i\n")?
            out.pause(200)?
        }
    }?
}

// Server-sent events: whole events only, so nothing else can get between them.
artery.events(.{}) { out => out.send(name: "token", data: word)? }?

// A fetched body, read as it arrives..
let answer: artery.Incoming = artery.Fetch.open(req)?    // status and headers are in, the body isn't
while answer.next()? is .Some(piece) { out.write(piece)? }
// ..or handed on: the shim joins the two bodies and the module is done.
answer.pass_on()?
```

| Service | Operations | Test layer |
|---|---|---|
| `artery.Streams` | `open(status, headers, beat_ms) -> u64`, `write(stream, piece)`, `pause(stream, ms)`, `end(stream) -> Vec<u8>`; called through `artery.stream` and `artery.events` | `artery.Streams.Memory` + `artery.StreamsControl.pieces() / leave_after(n)` |
| `artery.Fetch` | also `open(req) -> artery.Incoming`, `next(id) -> Option<Vec<u8>>`, `stop(id)`, `rest(id) -> Vec<u8>`; the last three called through `artery.Incoming` | `artery.Fetch.Fake` + `artery.FetchControl.reply_in_pieces(url, res, pieces)` / `.unread()` |

Everything fails with `artery.BindingError`, because a route may declare one failure type. In a
test a streamed route's Response holds the whole body, so `text_body()` reads it as ever.

Refused when the program compiles: streaming from a layer that doesn't need `artery.Streams`;
keeping or copying the writer beyond its block; a bare `write` into an event stream; reading an
`artery.Incoming` after `pass_on`. Not refused: a route that streams and then answers with some
other Response (Blood lets a result be dropped). The visitor has the stream by then, so the shim
logs it.

**Why the route pushes.** The alternative was a route that answers with a state, and a shim that
asks for `next(state)` on whichever instance is free. Nothing would be held between pieces, but
every loop becomes a state machine whose state goes to JSON and back for each piece, and an open
fetch, which only JavaScript can hold, becomes a number in that state. Pushing is what the shim
already does for every wait: the write suspends the Blood stack through JSPI, as a KV call does.
Its cost is the held instance, and `pass_on` lets go of that before the first piece, as `serve`
does for R2.

What to know:

- **An open stream holds one instance**, out of the pool until the route ends. Other requests take
  another from the pool or make one; nothing waits in a queue. An instance starts with 1.1 MB of
  memory, so by arithmetic an isolate's 128 MB is room for about 100 open streams, less with
  large data in them. There is no cap in the shim. To forward an answer unchanged use `pass_on`, which holds no
  instance.
- **The visitor leaves.** The shim stops every fetch the route has open and wakes whatever it waits
  on (`write`, `pause`, `next`), which fails with `artery.BindingError`; `?` ends the route and the
  instance goes back. A route that catches that and carries on fails each time, and is cut off
  after 1000 tries. workerd reports a closed connection only when something is written to it, so
  while a route waits on a silent server an event stream sends a comment every 15 seconds
  (`beat_ms`): that long at most until the fetch stops. A plain stream and `pass_on` find out at
  their next piece, so if the other server never speaks again its connection stays open until it
  closes it, and a plain stream holds its instance as long. Use `artery.events` for a model's
  answer. Under `artery dev` it takes one piece or comment more than in bare workerd. A browser's `EventSource`
  connects again by itself after a stream ends, unless the page closes it.
- **A slow reader.** `write` returns when the visitor's side has asked for the piece, so one piece
  waits at a time, and `next` isn't called meanwhile, so the fetched body waits in its socket.
- **Statuses without a body** (204, 205, 304), like HEAD, don't run the block: the visitor gets the
  status and headers. Relaying such an answer needs no special case.
- **What `pass_on` leaves out:** the headers for the other server's own connection (`Connection`,
  those it names, `Proxy-Authorization` and the like), and `Content-Length` once `next` has read a
  part. The body then is what was left.
- **The longest `pause` and `beat_ms`** is a JavaScript timer's, some 24 days; more is cut to that.
- **A failure after the first piece.** The status has gone. The visitor gets the pieces so far and
  then a broken connection, never a clean end; the reason goes to the Worker's log. An event
  stream that wants to say more catches the failure and sends an event.
- **Lazy headers** still hold: the current request is a number kept per instance, and an open
  stream keeps its instance to itself, so each reads its own request until its run ends. The shim
  clears it then, not when the Response is returned.

Checked under `artery dev` (2026-12-23, `node check.mjs` in `examples/flow`), with a stand-in for
the other server that notes what it sent and when its connections closed:

- Ten pieces 200 ms apart arrived at 8, 210, 412, 613, 815, 1016, 1217, 1418, 1619 and 1840 ms.
- Ten such streams at once took 1.9 s each, every piece with its own request's header; `/hello`
  meanwhile had a p50 of 24 ms, 22 alone (nearly all of it the dev server's).
- Relayed, sent as events or passed on, each piece reached the visitor 0 to 4 ms after the other
  server sent it.
- A visitor who left during a relay or a `pass_on`: the other server's connection closed 0.3 s
  later, with 5 of 50 pieces sent. With a silent server and a comment a second: 1.7 s later. In
  bare workerd both stopped at the first piece or comment after the visitor left. With a silent
  server and no comments (a plain stream, `pass_on`) the connection was still open 8 s later.
- 100 MB to a reader taking 12.8 MB/s: the runtime's memory rose by 1 to 37 MB. With the reader
  stopped, the other server had sent 13 to 14 MB (socket buffers) and stopped there.
- Bytes 0 to 255 came back over a WebSocket as they were sent, and so did 1 MiB, an empty message
  and 200 small ones in order.

In local workerd without the dev server, 400 open streams added about 50 MB, `/hello` stayed at
0.1 to 0.2 ms, and a 960-byte binary message went there and back in 0.08 ms. Ordinary routes, the
bench app before and after in alternating rounds: `/hello` 6.8 and 6.9 µs of CPU in Node (6.9 when
the old one was measured twice), `/page` 11.7 and 11.4 (11.4), `/kv` 9.0 and 9.6 (9.0): a route that
waits costs about half a microsecond more. Its wasm grew from 157,579 to 158,354 bytes, and the
shim, which every app gets, from 38,470 to 48,394 (10.8 to 13.7 KB gzipped).

**Not measured on Cloudflare:** when it reports that a visitor left, how it counts the memory of
suspended instances, and `pass_on` through its proxies. Request bodies are still read whole.

## Tooling

`bin/artery.mjs`, a small Node CLI like cgull's:

| Command | Does |
|---|---|
| `artery new <dir>` | copies `template/`: `app/` (package, routes + layer + templates, tests), `workspace.blood`, `cloudflare.config.ts`, `package.json` |
| `artery build [--debug]` (`--debug` keeps function names for profiles) | `build/app.wasm`, `build/shim.mjs`, `build/worker.js` (the config's entrypoint) |
| `artery test [args]` | `blood test <app package>`, natively |
| `artery dev [args]` | build, then `cf dev` (local workerd with every binding simulated); rebuilds when `app/**/*.blood` changes, and on a compile error prints it and keeps serving the last good build |
| `artery deploy [args]` | build, then `cf deploy` |

How an app is put together:

- `package.json` has `"artery": { "package": "hello", "app": "hello.App", "layer": "hello.App.Live" }`
  and dev dependencies on `artery` (`file:` this checkout for now), `cf`, and `wrangler` (cf dev
  needs a dev server installed in the project).
- `.artery/artery` and `.artery/artery_host` are **copies** of the framework's packages, synced on
  every command. Blood refuses symlinked package folders ("a package path is a real directory
  inside the checkout") and a `.Path` dependency must be a workspace member, so a copy it is.
- `.artery/worker` is generated: the `@export("artery_handle")` entry with
  `provide { artery.host.Worker, <layer> } { artery.host.respond(<app>.handle(artery.host.request(req))) }`,
  in its own package because `--allow-undefined` (so the shim fills the imports) breaks native
  test links when it sits in the app's package. So the per-app boilerplate is gone from the
  app; the tool writes it.
- Bindings and variables live in `cloudflare.config.ts`, read by cf for both dev and deploy.

Clean timings for a new app: `artery test` 5.5 s, `artery build` 4 s, a rebuild under dev ~3 s.

## The Worker side

```
JS shim (js/shim.mjs)                     Blood module (wasm32-unknown-unknown cdylib)
---------------------                     ----------------------------------------------
method + url + handle -> bytes --blood_alloc-->
artery_route(ptr, len) ----------------->  app.App.route_info(req): route number, reads body?
[+ body, if it does]
artery_handle(ptr, len) ---------------->  artery_handle(req: [u8]) -> u32
  (through promising() unless the route     provide { artery.host.Worker, *.Live, app.App.Live }
   is known not to wait)
env.artery_req_header(handle, name) <--      req.header("content-type") (sync, no JSPI)
env.artery_kv_get / _d1 / _fetch /  <----      Notes.get(..), Db.query(..), ..
  _r2_* (WebAssembly.Suspending)               (the Blood stack is suspended meanwhile)
env.artery_stream_open / _write     <----    artery.stream(..) { out => out.write(..)? }
  (open answers the visitor; the run goes on under ctx.waitUntil)
env.artery_take                   <-----       copies the answer in
env.artery_respond(status, headers, body) <-- artery.host.respond(res)
new Response(...)
```

- **JSPI works with Blood's wasm**, locally (Node 24, workerd) and on Cloudflare, for every
  binding call.
- **Headers stay in JavaScript.** The shim sends method, URL and a request handle to
  `artery_route` (the Routes derive's `route_info`, exported by the CLI's glue), and the body too
  only when the matched operation reads it. A header crosses when Blood reads it: a Cloudflare
  request carries ~18 headers, and turning them all into JS strings and bytes was the largest
  part of the gap to a JS Worker. See "Lazy request headers".
- **JSPI only when a route waits.** A `promising` call costs ~20 µs on workerd. The shim learns,
  per route and isolate: after two JSPI runs with no binding call, the route runs through the
  plain export. If such a run reaches a binding after all, the shim refuses the call before it
  starts (V8 raises `SuspendError` itself on workerd; on Node's V8 the import runs first, so the
  shim's own guard throws before any I/O), drops the instance, runs the request again under JSPI
  and marks the route as waiting. Unmatched requests (404/405) never wait.
- **Warm-up at load:** `blood(module)` makes the first instance and sends it one request for a
  path no app has, through the plain export with logs muted. That moves the instance and the
  lazy compilation of the request path into the isolate's startup (Cloudflare's reported startup
  went from 1-2 ms to ~10 ms) and out of the first request (on workerd: 8.4 ms of CPU down to
  ~1.9 ms, a JS Worker's 2.0). `blood(module, { warm: 0 })` turns it off.
- **Marshalling writes in place:** the request goes straight into the instance's memory (one
  allocation, `TextEncoder.encodeInto` per field); imports answer through one growing buffer
  (`Out`) rather than a small array per field.
- **Instances are pooled with no memory reset**: Blood frees what it allocates (memory flat
  over 50,000 requests in the spike). 16 idle per isolate; an instance is dropped after a trap or
  past 16 MB.
- **Traps** (wasm `unreachable`): the shim answers 500, logs Blood's trap record
  (`__blood_last_trap_ptr()`), and drops the instance. The next request is fine.

## Toolchain

Blood 0.0.19 in `~/.blood`, Clang 16+ (homelab2: `~/.local/opt/llvm-20.1.8`, found by the CLI),
Node 24 via Volta. `export PATH=$HOME/.blood/bin:$HOME/.local/opt/llvm-20.1.8/bin:$HOME/.volta/bin:$PATH`.

## Repo layout

```
artery/         the framework (pure Blood, native-testable): html, templates, routes, router,
                http types, wire formats, bindings + test layers
artery_host/    the Worker side: extern service (env.artery_* imports), .Live layers, bundle
js/shim.mjs     the JS host: instance pool, JSPI imports, marshalling (copied into each app's build/)
bin/artery.mjs  the CLI; template/ is what `artery new` copies
tests/refusals/ compile-fail fixtures + check.sh
examples/notes/ a KV app with tests (its worker/ entry is hand-written; run with js/dev.mjs)
examples/chat/  chat rooms as Durable Objects (SQL, KV, alarms, WebSockets)
examples/flow/  streamed answers, a fetched answer relayed or passed on, binary WebSockets; check.mjs
examples/bench/ the deployed bench app, its JS twin, load.mjs and cpu.mjs
site/           the project site, an Artery app (Worker `artery`); samples/ is the code it shows
```

## Measured on Cloudflare

`examples/bench` (Blood) and `examples/bench/twin` (the same routes in plain JavaScript) were
deployed to workers.dev on 2026-12-22 as `artery-bench` and `artery-bench-js`, with one KV
namespace, D1 database and R2 bucket, then all deleted. `load.mjs` (from homelab2, Cloudflare's
CMH colo) sent each route as its own phase, 8 requests in flight to each Worker at once;
`cpu.mjs` read CPU and wall time for each phase's window from Workers analytics (GraphQL). Two
runs; outputs checked identical (the page differs only by two trailing newlines).

Upload: **133 KiB, 48.8 KiB gzipped** (JS twin: 2 KiB). Cloudflare's reported startup time: 1 ms.

CPU per request, ms (p50 / p90 / p99), run 1 then run 2:

| Route | Blood | JS twin |
|---|---|---|
| `/hello/{name}` (text) | 0.44 / 0.69 / 5.9, then 0.34 / 0.66 / 4.0 | 0.15 / 0.29 / 1.0, then 0.14 / 0.20 / 0.5 |
| `/page` (20-row template page) | 0.37 / 0.61 / 3.8, then 0.34 / 0.73 / 5.0 | 0.19 / 0.29 / 2.8, then 0.17 / 0.26 / 0.3 |
| `/kv` (KV get + put) | 0.82 / 1.53 / 18, then 0.95 / 1.30 / 15 | 0.39 / 0.51 / 0.8, then 0.36 / 0.48 / 0.9 |
| `/d1/{id}` (one D1 query) | 1.34 / 1.66 / 6.5, then 0.77 / 1.13 / 4.8 | 0.52 / 0.73 / 1.1, then 0.52 / 0.76 / 1.4 |

Latency the client saw (time to first byte, ms p50 / p90, run 1): `/hello` 42 / 68 vs 40 / 66;
`/page` 43 / 55 vs 43 / 58; `/kv` 241 / 351 vs 239 / 320; `/d1` 69 / 87 vs 66 / 93. Wall time in
the Worker, p50: `/hello` 0.84 vs 0.33 ms, `/kv` 199 vs 194 ms, `/d1` 28 vs 26 ms. Zero errors.

Reading it: Blood costs about 0.2 ms more CPU than JS at the median for pure routes, and 0.3-0.8
ms more when it awaits bindings; the tail (p99) is several ms worse. Users can't see it: latency
is network and binding round trips, and is the same within noise. The module's own work is not
the cost: in Node, a pooled Blood `/hello` takes 48 µs against 22 µs for a bare JS
Request/Response, a `/page` 60 µs, and a `promising` call 1.5 µs. Likely causes, not yet pinned
down: per-isolate cold work (lazy wasm compilation, new instances on pool misses, spread over
many isolates at this traffic), and JSPI stack switching on real I/O (the KV/D1 gap). Both
are far under the free plan's 10 ms CPU limit.

### After the CPU work (2026-12-22, second session)

Where the time went, found locally first (workerd with a raw capnp config, CPU from
`/proc/<pid>/task/*/schedstat`, 20,000 requests, and V8 profiles through workerd's inspector), then
checked on Cloudflare:

- **Not cold isolates.** A probe Worker returning a per-isolate id showed 600 requests at 8 in
  flight landing on 2-3 isolates (530 / 70; 848 / 350): the bench runs warm.
- **Headers.** Cloudflare adds ~18 headers (cf-*, x-forwarded-*, sec-*, a long user-agent); local
  tests had sent 3. With 18 realistic headers, local workerd reproduced the whole Cloudflare gap:
  `/hello` 330-350 µs for Blood against 150 µs for JS. Iterating `request.headers` (C++ to JS
  strings) cost ~30 µs, encoding and Blood's decoding ~12 µs, and the old per-field encoder
  (`u32()` made a Uint8Array and DataView for every length) most of the rest.
- **JSPI:** ~18 µs a request for `promising` on workerd, even when nothing suspends.
- **The first request** in an isolate: 8.4 ms of CPU (instantiate 3.7 ms, lazy compilation).
- Smaller: the router split pattern and path into vectors for every route it tried (now a
  no-allocation prefix check first), D1/R2/KV answers built from many small arrays.

Same session, same load, CPU p50 ms (`old` = the shim before these changes), two runs:

| Route | Blood now | Blood before | JS twin |
|---|---|---|---|
| `/hello/{name}` | 0.25, 0.23 | 0.31, 0.28 | 0.14, 0.14 |
| `/page` | 0.26, 0.24 | 0.30, 0.29 | 0.17, 0.17 |
| `/kv` (takes the request: headers cross) | 0.61, 0.53 | 0.63, 0.58 | 0.35, 0.34 |
| `/d1/{id}` | 0.70, 0.71 | 0.78, 0.80 | 0.51, 0.50 |

p99 for `/hello` went from 3.6-3.8 ms to 1.3 ms. TTFB stayed the same as JS's within noise. What's
left: `/hello`'s ~0.1 ms is the extra JS↔wasm crossings, the Response built from header pairs,
and Blood's own routing and text work; `/kv` still pays for every header because its operation
takes `artery.Request` (for one header). Header and query parameters by attribute would let the
shim send only the headers a route names.

### After the parameters (2026-12-22, third session)

The bench's `/kv` took the whole `artery.Request` to read one header, so all ~18 crossed. It now
reads `@artery.from(header) cf_ray: Option<str>`. Measured locally (raw workerd, 18 realistic
headers, 20,000 keep-alive requests at 8 in flight, CPU from schedstat, three runs) on three
otherwise identical routes:

| Route | CPU per request |
|---|---|
| takes `artery.Request`, reads `cf-ray` | 286-296 µs |
| `@artery.from(header) cf_ray` | 238-241 µs |
| reads nothing | 220-224 µs |

So about 50 µs a request saved, which is most of what `/kv` paid over `/hello` for headers on
Cloudflare; ~19 µs remain (the request written a second time with the named headers, and
`artery.inputs`). Not re-measured on Cloudflare.

### Lazy request headers (2026-12-23)

Matthew's idea: rather than the shim copying headers in (all of them for a route that took
`artery.Request`, the named ones for header parameters), the request keeps a handle to the
JavaScript Request and Blood asks for a header when it reads one.

- **The handle.** `artery.Request.handle` is an `artery.RequestHandle` (opaque: only the shim's
  bytes, decoded in `artery/wire.blood`, make a non-empty one). The shim gives every request it
  serves a fresh number, sets it as the instance's current request just for the run, and clears
  it on every way out. The imports answer only for the current number, so a Request value that
  outlives its request (the instances are pooled and serve many) finds nothing.
- **The service.** Blood's effects are explicit: a struct method can't call a host import without
  `needs`. So `req.header(name)`, `req.cookie(name)` and `req.all_headers()` need
  `artery.RequestData` (`header(handle, name)`, `headers(handle)`). `artery.RequestData.Live` is
  in `artery.host.Worker` and calls `env.artery_req_header` / `artery_req_headers`, plain
  synchronous imports (no JSPI, nothing waits). `artery.RequestData.Memory` is in
  `artery.Testing`: a test's request carries its headers in `req.headers`, which `req.header`
  reads first, so the memory layer has nothing to add.
- **What apps write.** A layer whose operations call `req.header(..)` adds `artery.RequestData` to
  its `needs` (the template's `upload`), and so does a test helper that calls `{T}.handle` when
  the app has query, form, header, cookie or JSON parameters. Tests themselves don't change,
  since `artery.Testing` provides it.
- **The body** still crosses up front, but only for routes that read it: `route_info`'s low bit
  now means "reads the body" (takes `artery.Request`, or has form or JSON parameters). Reading it
  lazily would need a suspending import for `arrayBuffer()`, so JSPI on every such route.
- **The query** is parsed from the URL, which the module has anyway.
- **Passing the request on** (`artery.Fetch.send(req)`): `Fetch.Live` copies its headers out
  first (`req.all_headers()`), so they go with it.
- `{T}.route_needs`, the `artery_needs` export and `artery_give` are gone. Not measured (no
  benchmark runs this time): a route that takes `artery.Request` and reads one header now pays
  for one header instead of ~18, and header parameters no longer write the request twice.

Right after a deploy, about half the requests got Cloudflare's `error code: 1042`/`1104` for
roughly 30 seconds, then none; benchmarks should wait a minute after deploying.

## Open problems

1. **CPU overhead vs JS** (above): now ~0.1 ms at the median for pure routes and ~0.2 ms for
   binding routes (less for routes that used to take the request for a header, and since lazy
   headers, unmeasured, for any route that reads few). Next: one decode for probe and handle,
   and the JSPI cost of each binding call.
2. **Templates:** `Option` blocks, other integer widths, generic structs, partial attributes;
   whitespace control (the trailing newline of a template is dropped, inner indentation kept).
3. **Routing:** several failure types per route; enum parameters; file uploads as bytes with
   their names; mounting sub-services; reverse URLs.
4. **D1 fake** has no SQL engine; a real SQLite for native tests would need FFI (pkg/sql?).
5. **Framework distribution:** apps get copies of `artery`/`artery_host` from a `file:` npm
   dependency. A Git source (`Dep { source: .Git { url, tag, path } }`) would be the Blood way
   once there's a repo.
6. **Compiler rough edges seen** (pre-alpha): a layer implementing two services that share an op
   name gives `internal_error: direct seal encode`; `(r.1)(path)` gives `not_built_yet`;
   `.clone()` of a `get_view` result stays a view. Worth reporting upstream.
7. **Data copies:** every value crosses as bytes into a fresh Blood buffer; fine for pages and
   rows, worth revisiting for large bodies (R2; `pass_on` already keeps them out).
8. **Not done:** cron triggers, queues, streamed request bodies, sessions; for Durable Objects see
   "Limits now" in their section.

## Decisions for Matthew

- **GitHub repo:** private `matthewp/artery` (decided 2026-12-22); public needs his OK.
- **Namespace:** `artery` (renamed from `web` 2026-12-22): `@derive(artery.Template)`,
  `@artery.html`, `artery.Routes`, `artery.Kv`.
- **Distribution:** npm `file:`/Git for the CLI, and a Blood Git dependency for the packages,
  once there is a repo.
- **Durable Objects:** stateless calls on pooled instances (state lives in storage) rather than
  an instance per object; operations take the object first; SQLite-backed classes only.
- **Next priorities:** cron triggers and queues, Durable Object unique ids and per-object state,
  or a Book-style docs site like cgull's.
