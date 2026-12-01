import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { workload } from "./workload.ts";

const packageRoot = fileURLToPath(
  new URL("../../packages/effect-query-builder/", import.meta.url)
);

const searchPath = [
  path.join(packageRoot, "node_modules", ".bin"),
  fileURLToPath(new URL("../../node_modules/.bin", import.meta.url)),
  process.env.PATH,
].join(path.delimiter);

const tsrs = Bun.which("tsrs", { PATH: searchPath });

if (tsrs === null) {
  throw new Error("Install the repository dependencies to run tsrs.");
}

const tsc = Bun.which("tsc", { PATH: searchPath });
const cache = path.join(packageRoot, ".cache");

await mkdir(cache, { recursive: true });

const project = await mkdtemp(path.join(cache, "type-performance-"));

const timeCompiler = (compiler: string, flags: string[]) => {
  const version = Bun.spawnSync([compiler, "--version"], { stderr: "inherit" });

  if (!version.success) {
    throw new Error(`Could not read the compiler version at ${compiler}.`);
  }

  const started = performance.now();

  const check = Bun.spawnSync(
    [
      compiler,
      "--project",
      path.join(project, "tsconfig.json"),
      "--noEmit",
      ...flags,
    ],
    { stderr: "inherit", stdout: "inherit" }
  );

  const elapsed = performance.now() - started;

  if (!check.success) {
    throw new Error(`${compiler} exited with code ${check.exitCode}.`);
  }

  process.stdout.write(
    `${version.stdout.toString().trim()}: ${elapsed.toFixed(0)} ms\n`
  );
};

try {
  await Promise.all([
    Bun.write(path.join(project, "workload.ts"), workload),
    Bun.write(
      path.join(project, "tsconfig.json"),
      JSON.stringify({
        extends: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
        files: ["workload.ts"],
        include: [],
      })
    ),
  ]);

  timeCompiler(tsrs, ["--fast"]);

  if (tsc === null) {
    process.stdout.write("tsc unavailable.\n");
  } else {
    timeCompiler(tsc, []);
  }
} finally {
  await rm(project, { force: true, recursive: true });
}
