import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "artery-stream",
		compatibilityDate: "2026-12-17",
		entrypoint: "./build/worker.js",
	},
});
