import { defineConfig } from "cf/config";

// The Artery site: an Artery app with no bindings, at https://artery.matthew-51c.workers.dev/.
export default defineConfig({
	worker: {
		name: "artery",
		compatibilityDate: "2026-12-22",
		// Written by `artery build`: the JS shim plus build/app.wasm.
		entrypoint: "./build/worker.js",
		observability: { enabled: true },
	},
});
