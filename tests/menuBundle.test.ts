import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");

function resolveImport(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/") ? join(ROOT, specifier.slice(2)) : specifier.startsWith(".") ? join(dirname(from), specifier) : null;
  if (!base) return null; // a package
  return ["", ".ts", ".tsx", "/index.ts"].map((ending) => base + ending).find((path) => existsSync(path) && statSync(path).isFile()) ?? null;
}

/** Everything `entry` pulls in before anyone asks for it: static imports only, types not counted. Maps each to who imports it. */
function staticImports(entry: string): Map<string, string> {
  const importedBy = new Map<string, string>([[join(ROOT, entry), ""]]);
  for (const file of importedBy.keys()) {
    if (!/\.tsx?$/.test(file)) continue;
    const transpiler = new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" });
    for (const { path, kind } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (kind !== "import-statement") continue;
      const target = resolveImport(file, path) ?? path;
      if (!importedBy.has(target)) importedBy.set(target, relative(ROOT, file));
    }
  }
  return importedBy;
}

// One careless import is all it takes to put the whole game back in front of
// the menu, and nothing else would notice: everything still works, just slower.
test("the menu doesn't download the game", () => {
  const imports = staticImports("components/GameShell.tsx");
  expect(imports.size).toBeGreaterThan(30); // the walk really walks
  const heavy = [
    "three",
    ...["lib/world/index.ts", "lib/game/engine/GameEngine.ts", "lib/net/NetworkSession.ts", "components/MinecraftGame.tsx"].map((path) => join(ROOT, path))
  ];
  expect(heavy.filter((module) => imports.has(module)).map((module) => `${relative(ROOT, module)} via ${imports.get(module)}`)).toEqual([]);
});
