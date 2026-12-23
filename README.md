# Artery

Cloudflare Workers in [Blood](https://blood-lang.org/). An app is a Blood service whose
operations are routes (parameters from the path, query, form, headers, cookies or a JSON
body), a layer that implements them, and HTML templates checked when the
program compiles. KV, D1, R2, Durable Objects, outgoing fetch and variables are services too, with in-memory
layers so the whole app is tested natively.

```blood
@derive(artery.Template)
@artery.html("""
    <main><h1>Hello, {name}!</h1></main>
    """)
pub struct HelloPage { name: str }

/// The KV namespace bound as KV: list the operations you use; .Live and .Memory are derived.
@derive(artery.Kv) @artery.binding("KV")
pub service hello.Counts {
    fn get(key: str) -> Option<str> fails { artery.BindingError };
    fn put(key: str, value: str) fails { artery.BindingError };
}

@derive(artery.Routes)
pub service hello.App {
    @artery.get("/hello/{name}")
    fn hello(name: str) -> HelloPage

    @artery.get("/visits")
    fn visits() -> str fails { artery.BindingError }

    @artery.get("/search")
    fn search(@artery.from(query) q: str, @artery.from(query) page: Option<u64>) -> str
}

pub layer hello.App.Live: hello.App needs { hello.Counts } {
    fn hello(name: str) -> HelloPage { HelloPage { name: name.clone() } }
    fn visits() -> str fails { artery.BindingError } {
        let n: u64 = (std.num.parse_u64(hello.Counts.get("n")? ?? "0") ?? 0) + 1
        hello.Counts.put("n", "$n")?
        "visit $n\n"
    }
    fn search(q: str, page: Option<u64>) -> str { "$q, page ${page ?? 1}\n" }
}

test "visits count up" {
    provide { artery.Testing, hello.Counts.Memory, hello.App.Live } {
        assert hello.App.handle(artery.Request.of("GET", "/visits")).text_body() == "visit 1\n"
    }
}
```

## Quick start

Needs Blood 0.0.19 (`~/.blood`), Clang 16+, Node 24.

```sh
node ~/bot/artery/bin/artery.mjs new hello
cd hello
npm install
npx artery test      # native tests, every binding in memory
npx artery dev       # cf dev on local workerd; rebuilds when app/ changes
npx artery deploy    # build, then cf deploy
```

Durable Objects are services too: each operation takes the object it runs on first, the Worker
calls them through a typed stub, and inside the object `artery.Storage` (key-value, SQL, alarms)
and `artery.Sockets` (hibernatable WebSockets) reach its own state. See `examples/chat`.

```blood
@derive(artery.DurableObject) @artery.binding("ROOMS")
pub service chat.Room {
    fn post(room: artery.Durable, who: str, text: str) -> u64 fails { artery.BindingError };
    fn alarm(room: artery.Durable) fails { artery.BindingError };
}

// In a route: chat.Room.post(chat.Room.named("lobby"), "ada", "hi")?
```

A route can answer piece by piece, and read another server's answer while it arrives. When the
visitor leaves, the route's next write fails and the fetch stops. See `examples/flow`.

```blood
let answer: artery.Incoming = artery.Fetch.open(artery.Request { url })?
artery.stream(content_type: "text/plain") { out =>
    while answer.next()? is .Some(piece) { out.write(piece)? }
}?
```

`artery.events` does the same for server-sent events, and `answer.pass_on()?` hands the answer on
as it is.

A request's headers stay in JavaScript until Blood reads one: `req.header("content-type")`,
`req.cookie("sid")` and header or cookie parameters each fetch just that header. Code that calls
`req.header` names `artery.RequestData` in its `needs` (`artery.Testing` provides it for tests).

Bindings go in the app's `cloudflare.config.ts`; each is a service in `app/` named after it
(`@derive(artery.Kv) @artery.binding("KV") pub service Counts { .. }`), and `artery build` checks
the two agree.

## This repo

```sh
export PATH=$HOME/.blood/bin:$HOME/.local/opt/llvm-20.1.8/bin:$HOME/.volta/bin:$PATH
blood test                       # the framework's tests and examples/notes
sh tests/refusals/check.sh       # templates and routes that must not compile (parallel; JOBS=n)
```

`artery/` is the framework, `artery_host/` the Worker side, `js/shim.mjs` the JS host, `bin/` the
CLI, `template/` what `artery new` writes, `examples/` a notes app, chat rooms on Durable
Objects, and the Cloudflare bench, and `site/` the project site.
[DESIGN.md](DESIGN.md) has the details, measurements and open problems.

## The site

`site/` is Artery's own site, an Artery app: <https://artery.matthew-51c.workers.dev/> (the
Worker `artery`). `app/` has the layout, pages and routes; `samples/` holds the code the pages
show as real files, which `artery test` compiles and runs, and a site test checks every snippet in
`app/snippets.blood` is still verbatim in its sample file (copy changed lines over by hand).

```sh
cd site
npm install
npx artery test      # the site's tests and the samples'
npx artery dev       # http://localhost:8787
npx artery deploy    # cf deploy to the artery Worker (cf must be signed in: npx cf auth login)
```
