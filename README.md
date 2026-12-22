# Artery

Cloudflare Workers in [Blood](https://blood-lang.org/). An app is a Blood service whose
operations are routes, a layer that implements them, and HTML templates checked when the
program compiles. KV, D1, R2, outgoing fetch and variables are services too, with in-memory
layers so the whole app is tested natively.

```blood
@derive(web.Template)
@web.html("""
    <main><h1>Hello, {name}!</h1></main>
    """)
pub struct HelloPage { name: str }

@derive(web.Routes)
pub service hello.App {
    @web.get("/hello/{name}")
    fn hello(name: str) -> HelloPage

    @web.get("/visits")
    fn visits() -> str fails { web.BindingError }
}

pub layer hello.App.Live: hello.App needs { web.Kv } {
    fn hello(name: str) -> HelloPage { HelloPage { name: name.clone() } }
    fn visits() -> str fails { web.BindingError } {
        let n: u64 = (std.num.parse_u64(web.Kv.get("KV", "n")? ?? "0") ?? 0) + 1
        web.Kv.put("KV", "n", "$n")?
        "visit $n\n"
    }
}

test "visits count up" {
    provide { web.Testing, hello.App.Live } {
        assert hello.App.handle(web.Request.of("GET", "/visits")).text_body() == "visit 1\n"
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

Bindings go in the app's `cloudflare.config.ts` and are read by name from Blood
(`web.Kv.get("KV", key)`, `web.D1.query("DB", sql, params)`, `web.R2.get("FILES", key)`).

## This repo

```sh
export PATH=$HOME/.blood/bin:$HOME/.local/opt/llvm-20.1.8/bin:$HOME/.volta/bin:$PATH
blood test                       # the framework's tests and examples/notes
sh tests/refusals/check.sh       # templates and routes that must not compile
```

`web/` is the framework, `web_host/` the Worker side, `js/shim.mjs` the JS host, `bin/` the
CLI, `template/` what `artery new` writes, `examples/` a notes app and the Cloudflare bench.
[DESIGN.md](DESIGN.md) has the details, measurements and open problems.
