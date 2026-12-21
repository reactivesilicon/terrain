import type ts from "typescript";
import { expect } from "vitest";

export function expectEntryRename(
  languageService: ts.LanguageService,
  entryName: string,
  references: [fileName: string, snippet: string][],
) {
  const program = languageService.getProgram()!;
  const expectedEdits = references.map(([fileName, snippet]) => {
    const source = program.getSourceFile(fileName)!.text;
    const snippetStart = source.indexOf(snippet);
    expect(snippetStart, snippet).toBeGreaterThanOrEqual(0);
    expect(source.lastIndexOf(snippet), snippet).toBe(snippetStart);
    expect(snippet).toContain(entryName);
    const start = snippetStart + snippet.indexOf(entryName);
    return { fileName, textSpan: { start, length: entryName.length } };
  });

  for (const { fileName, textSpan } of expectedEdits) {
    const renameInfo = languageService.getRenameInfo(fileName, textSpan.start, {});
    expect(renameInfo).toMatchObject({ canRename: true, triggerSpan: textSpan });
    const locations = languageService.findRenameLocations(fileName, textSpan.start, false, false, {});
    const actualEdits = locations?.map(({ fileName, textSpan }) => ({ fileName, textSpan }));
    expect(actualEdits).toHaveLength(expectedEdits.length);
    expect(actualEdits).toEqual(expect.arrayContaining(expectedEdits));
  }
}
