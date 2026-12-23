import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "artery-stream",
		compatibilityDate: "2026-12-17",
		entrypoint: "./build/worker.js",
		env: {
			MODEL: bindings.text(process.env.MODEL_URL ?? "http://127.0.0.1:8792"),
		},
	},
});
