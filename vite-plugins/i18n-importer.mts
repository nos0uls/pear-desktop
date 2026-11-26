import { readFileSync } from 'node:fs';
import { basename, resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { globSync } from 'glob';
import { Project } from 'ts-morph';

const __dirname = dirname(fileURLToPath(import.meta.url));
const globalProject = new Project({
  tsConfigFilePath: resolve(__dirname, '..', 'tsconfig.json'),
  skipAddingFilesFromTsConfig: true,
  skipLoadingLibFiles: true,
  skipFileDependencyResolution: true,
});

export const i18nImporter = () => {
  const srcPath = resolve(__dirname, '..', 'src');
  const plugins = globSync(['src/i18n/resources/*.json']).map((path) => {
    const nameWithExt = basename(path);
    const name = nameWithExt.replace(extname(nameWithExt), '');

    return { name, path };
  });

  // Extract display names at build time so the menu doesn't need to load
  // every locale's full translation file
  const languageNames: Record<string, { name?: string; localName?: string }> =
    {};
  for (const { name, path } of plugins) {
    try {
      const json = JSON.parse(
        readFileSync(resolve(srcPath, '..', path), 'utf-8'),
      ) as { language?: { 'name'?: string; 'local-name'?: string } };
      languageNames[name] = {
        name: json.language?.name,
        localName: json.language?.['local-name'],
      };
    } catch {
      languageNames[name] = {};
    }
  }

  const src = globalProject.createSourceFile(
    'vm:i18n',
    (writer) => {
      // NOTE: the virtual module is parsed as plain JS — no TS syntax here
      writer.writeLine(
        `export const languageCodes = ${JSON.stringify(plugins.map(({ name }) => name))};`,
      );
      writer.writeLine(
        `export const languageNames = ${JSON.stringify(languageNames)};`,
      );
      writer.blankLine();

      writer.writeLine('const languageLoaders = {');
      for (const { name, path } of plugins) {
        const absolutePath = resolve(srcPath, '..', path).replace(
          /\\/g,
          '/',
        );

        writer.writeLine(`  "${name}": () => import('${absolutePath}'),`);
      }
      writer.writeLine('};');
      writer.blankLine();

      // Loads only 'en' + the requested language instead of all locales
      writer.writeLine('export const loadLanguageResources = async (lng) => {');
      writer.writeLine(
        "  const codes = [...new Set(['en', lng])].filter((c) => c in languageLoaders);",
      );
      writer.writeLine('  const entries = await Promise.all(');
      writer.writeLine(
        '    codes.map(async (code) => ({ [code]: { translation: (await languageLoaders[code]()).default } })),',
      );
      writer.writeLine('  );');
      writer.writeLine('  return Object.assign({}, ...entries);');
      writer.writeLine('};');
      writer.blankLine();
    },
    { overwrite: true },
  );

  return src.getText();
};
