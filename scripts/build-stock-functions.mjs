import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: ["functions/src/index.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  absWorkingDir: root,
  outfile: "functions/index.cjs",
  packages: "external",
  alias: { "firebase/firestore": path.join(root, "functions/src/adminFirestore.ts") },
});
