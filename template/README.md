# {{NAME}}

An Artery app: a Cloudflare Worker written in Blood.

```sh
npm install
npx artery test      # the app's tests, natively, with test layers for every binding
npx artery dev       # local Worker (cf dev), rebuilt when app/ changes
npx artery deploy    # build and cf deploy
```

- `app/app.blood`: routes (`@derive(web.Routes)` on `{{PKG}}.App`), the layer that
  implements them (`{{PKG}}.App.Live`), and templates (`@derive(web.Template)`).
- `app/app_tests.blood`: tests, `provide { web.Testing, {{PKG}}.App.Live } { .. }`.
- `cloudflare.config.ts`: the Worker's name, variables and bindings.
