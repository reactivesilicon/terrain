import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { expectEntryRename } from "../expect-entry-rename";
import { compilerPath, LanguageServer } from "../language-server";

// Runs against the built package, not src: only the bundled index.d.ts makes a
// type left out of the exports impossible to name. Against src, TypeScript
// names it by a deep import and the check passes.
const repositoryRoot = resolve(__dirname, "../..");
const consumerText = `import { createContainer, createModule } from "terrain-di";
export const Infra = createModule("Infra", (m) =>
  m.single({ logger: () => 1 }).scopedAsync({ session: async () => 2 }).factory({ id: () => 3 }),
);
export const fakeInfra = Infra.override((o) => o.with({ logger: () => 10 }));
export const app = createContainer({ parts: [Infra, fakeInfra] });
export const requestScope = app.scope();
`;
const navigationText = `import { createModule } from "terrain-di";
import { Infra, app, requestScope } from "./exports-terrain-values";
const Other = createModule("Other", { uses: [Infra] }, (m) =>
  m.single({ logger: (r) => r.Infra.logger() }),
);
const { logger: log } = app.Infra;
requestScope.scope().Infra.session();
Infra.override((o) => o.with({ logger: (r) => r.Infra.id() }));
`;

let consumerProjectDirectory: string;
let consumerPath: string;
let navigationPath: string;
let languageServer: LanguageServer;

beforeAll(async () => {
  // The language server reports real paths; the macOS temp directory is a symlink.
  consumerProjectDirectory = realpathSync(mkdtempSync(join(tmpdir(), "terrain-consumer-")));
  consumerPath = join(consumerProjectDirectory, "exports-terrain-values.ts");
  navigationPath = join(consumerProjectDirectory, "use-terrain-values.ts");
  execFileSync(
    resolve(repositoryRoot, "node_modules/.bin/tsdown"),
    ["--out-dir", join(consumerProjectDirectory, "terrain-di"), "--logLevel", "silent"],
    { cwd: repositoryRoot },
  );
  writeFileSync(consumerPath, consumerText);
  writeFileSync(navigationPath, navigationText);
  writeFileSync(
    join(consumerProjectDirectory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        declaration: true,
        emitDeclarationOnly: true,
        outDir: "declarations",
        types: [],
        paths: { "terrain-di": ["./terrain-di/index.d.ts"] },
      },
      files: ["exports-terrain-values.ts", "use-terrain-values.ts"],
    }),
  );
  languageServer = await LanguageServer.start(consumerProjectDirectory);
  languageServer.open(consumerPath, consumerText);
  languageServer.open(navigationPath, navigationText);
});

afterAll(async () => {
  await languageServer?.stop();
  rmSync(consumerProjectDirectory, { recursive: true, force: true });
});

describe("bundled declarations in a consumer project", () => {
  it("exported modules, overrides, containers and scopes emit declarations", () => {
    const { status, stdout } = spawnSync(compilerPath, ["-p", consumerProjectDirectory], { encoding: "utf8" });
    expect({ status, stdout }).toEqual({ status: 0, stdout: "" });

    const emittedDeclarations = readFileSync(
      join(consumerProjectDirectory, "declarations/exports-terrain-values.d.ts"),
      "utf8",
    );
    expect(emittedDeclarations).toContain("export declare const app:");
  });

  it("renames across files and destructuring without touching another module's logger", async () => {
    await expectEntryRename(languageServer, "logger", [
      [consumerPath, consumerText, "single({ logger:"],
      [consumerPath, consumerText, "with({ logger:"],
      [navigationPath, navigationText, "r.Infra.logger()"],
      [navigationPath, navigationText, "logger: log"],
      [navigationPath, navigationText, "with({ logger:"],
    ]);
  });

  it("renames an async entry through a nested scope in another file", async () => {
    await expectEntryRename(languageServer, "session", [
      [consumerPath, consumerText, "scopedAsync({ session:"],
      [navigationPath, navigationText, "requestScope.scope().Infra.session()"],
    ]);
  });

  it.each([
    ["r.Infra.logger()", "logger"],
    ["logger: log", "logger"],
    ["Infra.session()", "session"],
    ["logger: (r) => r.Infra.id()", "logger"],
    ["r.Infra.id()", "id"],
  ])("%s navigates to the original registration in another file", async (usage, name) => {
    const position = navigationText.indexOf(usage) + usage.indexOf(name);
    const definitions = await languageServer.definitions(navigationPath, position);
    expect(definitions.length).toBeGreaterThan(0);
    for (const definition of definitions) {
      expect(definition.fileName).toBe(consumerPath);
      expect(definition.start).toBe(consumerText.indexOf(`${name}:`));
    }
  });
});
