import { bindings, defineConfig } from "cf/config";

// A throwaway Worker for measuring Artery on Cloudflare. Under cf dev every binding is
// simulated locally, so the placeholder ids are fine; a deploy sets BENCH_KV_ID and BENCH_D1_ID.
export default defineConfig({
	worker: {
		name: "artery-bench",
		compatibilityDate: "2026-12-22",
		entrypoint: "./build/worker.js",
		observability: { enabled: true },
		env: {
			KV: bindings.kv({ id: process.env.BENCH_KV_ID ?? "00000000000000000000000000000000" }),
			DB: bindings.d1({ name: "artery-bench", id: process.env.BENCH_D1_ID ?? "00000000-0000-4000-8000-000000000000" }),
			FILES: bindings.r2({ name: "artery-bench" }),
		},
	},
});
