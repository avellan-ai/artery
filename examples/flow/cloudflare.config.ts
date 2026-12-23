import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "artery-flow",
		compatibilityDate: "2026-12-17",
		entrypoint: "./build/worker.js",
		env: {
			MODEL: bindings.text(process.env.MODEL_URL ?? "http://127.0.0.1:8792"),
		},
		exports: {
			Wire: exports.durableObject({ storage: "sqlite" }),
			Echo: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
