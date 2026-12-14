// Typecheck extensions/auto-router.ts against the installed pi types.
// Locates the local pi installation, generates a temporary tsconfig, runs tsc.
// Run: npm run typecheck   (or: node scripts/check-types.mjs)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
if (!existsSync(releasesDir)) {
	console.error(`No pi installation found at ${releasesDir}; install pi first.`);
	process.exit(1);
}
const release = readdirSync(releasesDir).sort((a, b) => {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
	return 0;
}).at(-1);
const nodeModules = join(releasesDir, release, "node_modules");
const types = {
	"@earendil-works/pi-coding-agent": join(nodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.d.ts"),
	"@earendil-works/pi-ai": join(nodeModules, "@earendil-works", "pi-ai", "dist", "index.d.ts"),
};
for (const [name, path] of Object.entries(types)) {
	if (!existsSync(path)) {
		console.error(`Type definitions for ${name} not found at ${path}`);
		process.exit(1);
	}
}

const tmpDir = join(homedir(), ".pi", "auto-router-tsc");
mkdirSync(tmpDir, { recursive: true });
writeFileSync(join(tmpDir, "tsconfig.json"), JSON.stringify({
	compilerOptions: {
		strict: true, noEmit: true, target: "es2022",
		module: "nodenext", moduleResolution: "nodenext", skipLibCheck: true,
		paths: Object.fromEntries(Object.entries(types).map(([k, v]) => [k, [v]])),
	},
	files: [join(import.meta.dirname, "..", "extensions", "auto-router.ts"), join(import.meta.dirname, "..", "extensions", "risk-gate.ts"), join(import.meta.dirname, "..", "extensions", "classifier-provider.ts")],
}, null, "\t"));

try {
	execFileSync("npx", ["-y", "-p", "typescript@5", "tsc", "-p", join(tmpDir, "tsconfig.json")], { stdio: "inherit" });
	console.log(`tsc --strict clean (pi release ${release}, cache in ~/.pi/auto-router-tsc)`);
} catch {
	process.exit(1);
}
