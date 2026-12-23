import { defineConfig, exports } from "cf/config";

// Chat rooms as Durable Objects: each room is one chat.Room object (app/chat.blood).
export default defineConfig({
	worker: {
		name: "artery-chat",
		compatibilityDate: "2026-12-22",
		entrypoint: "./build/worker.js",
		observability: { enabled: true },
		// The class artery build exports for @derive(artery.DurableObject) chat.Room. Declaring it
		// with SQLite storage is its migration: cf deploy creates the namespace the first time.
		exports: {
			Room: exports.durableObject({ storage: "sqlite" }),
		},
		// @artery.binding("ROOMS") needs no binding here: the Worker reaches its own class through
		// ctx.exports.Room. Bind it when you want env.ROOMS (another Worker's class, say):
		//   env: { ROOMS: bindings.durableObject({ worker: "artery-chat", exportName: "Room" }) },
	},
});
