# blood-web (codename)

A spike of a Cloudflare Workers framework in [Blood](https://blood-lang.org/), modelled on
cgull: compile-time HTML templates (`@derive(web.Template)` + `@web.html("""...""")`), typed
Request/Response, and Worker bindings as Blood services (`needs { web.Kv }`) with `.Live`
(host, via JSPI) and `.Memory` (tests) layers.

Read [DESIGN.md](DESIGN.md) for what works, the API, measurements and open problems.

```sh
export PATH=$HOME/.blood/bin:$HOME/.local/opt/llvm-20.1.8/bin:$HOME/.volta/bin:$PATH
blood test && sh web/refusals/check.sh
blood build notes_worker --target wasm32-unknown-unknown --emit cdylib -o build/notes.wasm
npm install && node js/dev.mjs build/notes.wasm 8411
```
