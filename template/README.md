# {{NAME}}

An Artery app: a Cloudflare Worker written in Blood.

```sh
npm install
npx artery test      # the app's tests, natively, with test layers for every binding
npx artery dev       # local Worker (cf dev), rebuilt when app/ changes
npx artery deploy    # build and cf deploy
```

- `app/app.blood`: the bindings as services (`Notes`, a KV namespace, and `Files`, an R2
  bucket), routes (`@derive(artery.Routes)` on `{{PKG}}.App`), the layer that implements them
  (`{{PKG}}.App.Live`), and templates (`@derive(artery.Template)`).
- `app/app_tests.blood`: tests,
  `provide { artery.Testing, Notes.Memory, Files.Memory, {{PKG}}.App.Live } { .. }`.
- `cloudflare.config.ts`: the Worker's name, variables and bindings. `artery build` checks
  that every `@artery.binding("NAME")` is there, as the right kind.
