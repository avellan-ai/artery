import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "{{NAME}}",
		compatibilityDate: "{{DATE}}",
		// Written by `artery build`: the JS shim plus build/app.wasm.
		entrypoint: "./build/worker.js",
		env: {
			// Read in Blood with artery.Vars.get("GREETING").
			GREETING: bindings.text("Hello from {{NAME}}"),
			// Each is a service in app/app.blood: @derive(artery.Kv) @artery.binding("NOTES") pub service Notes.
			// artery build checks the names match. Under artery dev both are simulated locally;
			// before a deploy, put in a real namespace id (cf kv namespaces create) and bucket.
			NOTES: bindings.kv({ id: process.env.NOTES_KV_ID ?? "00000000000000000000000000000000" }),
			FILES: bindings.r2({ name: "{{NAME}}-files" }),
			// A D1 database: DB: bindings.d1({ name: "<db>", id: "<database id>" }), with
			// @derive(artery.D1) @artery.binding("DB") pub service Db { fn query(..); fn run(..); }
		},
	},
});
