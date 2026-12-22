import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "{{NAME}}",
		compatibilityDate: "{{DATE}}",
		// Written by `artery build`: the JS shim plus build/app.wasm.
		entrypoint: "./build/worker.js",
		env: {
			// Read in Blood with web.Vars.get("GREETING").
			GREETING: bindings.text("Hello from {{NAME}}"),
			// More bindings, each read by name from Blood:
			//   NOTES: bindings.kv({ id: "<namespace id>" }),          web.Kv.get("NOTES", key)
			//   DB: bindings.d1({ name: "<db>", id: "<database id>" }),  web.D1.query("DB", sql, params)
			//   FILES: bindings.r2({ bucketName: "<bucket>" }),        web.R2.get("FILES", key)
		},
	},
});
