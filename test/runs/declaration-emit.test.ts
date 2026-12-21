import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { expectEntryRename } from "../expect-entry-rename";

// Runs against the built package, not src: only the bundled index.d.ts makes a
// type left out of the exports impossible to name. Against src, TypeScript
// names it by a deep import and the check passes.
const repositoryRoot = resolve(__dirname, "../..");
const consumerPath = resolve(__dirname, "../fixtures/exports-terrain-values.ts");
const consumerText = `import { createContainer, createModule } from "terrain-di";
export const Infra = createModule("Infra", (m) =>
  m.single({ logger: () => 1 }).scopedAsync({ session: async () => 2 }).factory({ id: () => 3 }),
);
export const fakeInfra = Infra.override((o) => o.with({ logger: () => 10 }));
export const app = createContainer({ parts: [Infra, fakeInfra] });
export const requestScope = app.scope();
`;
const navigationPath = resolve(__dirname, "../fixtures/use-terrain-values.ts");
const navigationText = `import { createModule } from "terrain-di";
import { Infra, app, requestScope } from "./exports-terrain-values";
const Other = createModule("Other", { uses: [Infra] }, (m) =>
  m.single({ logger: (r) => r.Infra.logger() }),
);
const { logger: log } = app.Infra;
requestScope.scope().Infra.session();
Infra.override((o) => o.with({ logger: (r) => r.Infra.id() }));
`;

let builtPackageDirectory: string;
let languageService: ts.LanguageService;

beforeAll(() => {
  builtPackageDirectory = mkdtempSync(join(tmpdir(), "terrain-built-"));
  execFileSync(
    resolve(repositoryRoot, "node_modules/.bin/tsdown"),
    ["--out-dir", builtPackageDirectory, "--logLevel", "silent"],
    { cwd: repositoryRoot },
  );
  const sources = new Map([
    [consumerPath, consumerText],
    [navigationPath, navigationText],
  ]);
  const readFile = (fileName: string) => sources.get(fileName) ?? ts.sys.readFile(fileName);
  languageService = ts.createLanguageService({
    getScriptFileNames: () => [...sources.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) => {
      const source = readFile(fileName);
      return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
    },
    getCurrentDirectory: () => repositoryRoot,
    getCompilationSettings: () => ({
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      declaration: true,
      emitDeclarationOnly: true,
      types: [],
      paths: { "terrain-di": [join(builtPackageDirectory, "index.d.ts")] },
    }),
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: (fileName) => sources.has(fileName) || ts.sys.fileExists(fileName),
    readFile,
    readDirectory: ts.sys.readDirectory,
  });
});

afterAll(() => {
  languageService?.dispose();
  rmSync(builtPackageDirectory, { recursive: true, force: true });
});

describe("bundled declarations in a consumer project", () => {
  it("exported modules, overrides, containers and scopes emit declarations", () => {
    const program = languageService.getProgram()!;
    let emittedDeclarations = "";
    const emitDiagnostics = program.emit(program.getSourceFile(consumerPath), (_fileName, text) => {
      emittedDeclarations = text;
    }).diagnostics;
    const diagnosticMessages = [...ts.getPreEmitDiagnostics(program), ...emitDiagnostics].map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    );

    expect(diagnosticMessages).toEqual([]);
    expect(emittedDeclarations).toContain("export declare const app:");
  });

  it("renames across files and destructuring without touching another module's logger", () => {
    expectEntryRename(languageService, "logger", [
      [consumerPath, "single({ logger:"],
      [consumerPath, "with({ logger:"],
      [navigationPath, "r.Infra.logger()"],
      [navigationPath, "logger: log"],
      [navigationPath, "with({ logger:"],
    ]);
  });

  it("renames an async entry through a nested scope in another file", () => {
    expectEntryRename(languageService, "session", [
      [consumerPath, "scopedAsync({ session:"],
      [navigationPath, "requestScope.scope().Infra.session()"],
    ]);
  });

  it.each([
    ["r.Infra.logger()", "logger"],
    ["logger: log", "logger"],
    ["Infra.session()", "session"],
    ["logger: (r) => r.Infra.id()", "logger"],
    ["r.Infra.id()", "id"],
  ])("%s navigates to the original registration in another file", (usage, name) => {
    const position = navigationText.indexOf(usage) + usage.indexOf(name);
    const definitions = languageService.getDefinitionAtPosition(navigationPath, position) ?? [];
    expect(definitions.length).toBeGreaterThan(0);
    for (const definition of definitions) {
      expect(definition.fileName).toBe(consumerPath);
      expect(definition.textSpan.start).toBe(consumerText.indexOf(`${name}:`));
    }
  });
});
