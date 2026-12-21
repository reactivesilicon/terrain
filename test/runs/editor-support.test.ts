import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectEntryRename } from "../expect-entry-rename";

const fixturePath = resolve(__dirname, "../fixtures/go-to-definition.ts");
const fixtureText = readFileSync(fixturePath, "utf8");

// Served from memory: completions are asked inside an empty `{ }`, which is
// a type error, so this cannot live in the typechecked fixtures.
const completionsPath = resolve(__dirname, "../fixtures/override-completions.ts");
const completionsText = `import { createModule } from "../../src";
const M = createModule("M", (m) =>
  m.single({ cfg: () => 1 })
    .single({ logger: () => ({ info: () => 2 }) })
    .singleAsync({ database: async () => ({ read: () => 3 }) }),
);
M.override((o) => o.with({ /*with*/ }));
M.override((o) => o.withAsync({ /*withAsync*/ }));
M.override((o) => o.with({ logger: () => ({ /*logger*/ }) }));
M.override((o) => o.withAsync({ database: async () => ({ /*database*/ }) }));
`;

const languageService = ts.createLanguageService({
  getScriptFileNames: () => [fixturePath, completionsPath],
  getScriptVersion: () => "1",
  getScriptSnapshot: (fileName) => {
    const text = fileName === completionsPath ? completionsText : ts.sys.readFile(fileName);
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getCurrentDirectory: () => process.cwd(),
  getCompilationSettings: () => ({
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  }),
  getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  fileExists: (fileName) => fileName === completionsPath || ts.sys.fileExists(fileName),
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
});

const markedLines = fixtureText
  .split("\n")
  .map((line) => line.match(/^(.*\.(\w+)\(.*)\/\/ definition: (\w+)$/))
  .filter((match): match is RegExpMatchArray => match !== null);

const overrideLines = [...fixtureText.matchAll(/^.*\/\/ override key: (\w+)$/gm)];

function expectRegistration(position: number, entryName: string) {
  const registration = fixtureText.indexOf(`{ ${entryName}:`);
  expect(registration).toBeGreaterThanOrEqual(0);
  const definitions = languageService.getDefinitionAtPosition(fixturePath, position) ?? [];
  expect(definitions).toHaveLength(1);
  expect(definitions[0]!.fileName).toBe(fixturePath);
  expect(definitions[0]!.textSpan.start).toBe(registration + 2);
}

describe("go-to-definition on accessors", () => {
  it("the fixture has marked accessors and no type errors", () => {
    expect(markedLines.length).toBe(9);
    expect(overrideLines).toHaveLength(2);
    expect(languageService.getSemanticDiagnostics(fixturePath)).toEqual([]);
  });

  it.each(markedLines.map((match) => [match[2]!, match[3]!, match[0]!] as const))(
    "%s() lands on the registration of %s",
    (accessorName, registeredEntry, markedLine) => {
      const position = fixtureText.indexOf(markedLine) + markedLine.lastIndexOf(`.${accessorName}(`) + 1;
      expectRegistration(position, registeredEntry);
    },
  );

  it.each(overrideLines.map((match) => [match[1]!, match[0]!] as const))(
    "the override key %s lands on the entry it replaces",
    (entryName, overrideLine) => {
      const position = fixtureText.indexOf(overrideLine) + overrideLine.indexOf(`{ ${entryName}:`) + 2;
      expectRegistration(position, entryName);
    },
  );
});

describe("entry rename", () => {
  it("links the registration, imported accessor, view and override without renaming a returned property", () => {
    expectEntryRename(languageService, "logger", [
      [fixturePath, "single({ logger:"],
      [fixturePath, "r.Infra.logger()"],
      [fixturePath, "app.Infra.logger()"],
      [fixturePath, "with({ logger:"],
    ]);
  });

  it("links an async registration, imported accessor and override", () => {
    expectEntryRename(languageService, "database", [
      [fixturePath, "singleAsync({ database:"],
      [fixturePath, "r.Infra.database()"],
      [fixturePath, "withAsync({ database:"],
    ]);
  });

  it("links a scoped registration to its own module's accessor and the scope view", () => {
    expectEntryRename(languageService, "repository", [
      [fixturePath, "scoped({ repository:"],
      [fixturePath, "r.Data.repository()"],
      [fixturePath, "app.scope().Data.repository()"],
    ]);
  });
});

describe("override completions", () => {
  it.each([
    ["with", ["cfg", "logger"]],
    ["withAsync", ["database"]],
  ])("%s offers the module's entries of its mode", (method, entryNames) => {
    const position = completionsText.indexOf(`/*${method}*/`);
    const completions = languageService.getCompletionsAtPosition(completionsPath, position, {});
    const offered = (completions?.entries ?? [])
      .filter((entry) => entry.kind === ts.ScriptElementKind.memberVariableElement)
      .map((entry) => entry.name);
    expect(offered.sort()).toEqual(entryNames);
  });

  it.each([
    ["logger", "info"],
    ["database", "read"],
  ])("offers only the resolved value's properties inside the %s provider", (entry, property) => {
    const position = completionsText.indexOf(`/*${entry}*/`);
    const completions = languageService.getCompletionsAtPosition(completionsPath, position, {});
    expect(completions?.entries.map((item) => item.name)).toEqual([property]);
  });
});
