import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "artery-bench-js",
		compatibilityDate: "2026-12-22",
		entrypoint: "./worker.js",
		observability: { enabled: true },
		env: {
			KV: bindings.kv({ id: process.env.BENCH_KV_ID ?? "00000000000000000000000000000000" }),
			DB: bindings.d1({ name: "artery-bench", id: process.env.BENCH_D1_ID ?? "00000000-0000-4000-8000-000000000000" }),
		},
	},
});
