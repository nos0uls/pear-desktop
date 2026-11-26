import { readFileSync } from 'node:fs';
import { basename, resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { globSync } from 'glob';
import {
  Node,
  Project,
  SyntaxKind,
  type ObjectLiteralExpression,
} from 'ts-morph';

// HACK: DO NOT USE @ ALIAS IN THIS FILE, IT WILL CAUSE PROBLEMS
import { Platform } from '../src/types/plugins';

const kebabToCamel = (text: string) =>
  text.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

// Extracts the `config.enabled` boolean literal from a plugin's default
// export at build time, so the renderer can decide whether to lazy-load a
// plugin without evaluating its module. Returns null when the value is
// absent or not a boolean literal — callers must fall back to loading the
// module to find out.
const extractDefaultEnabled = (path: string): boolean | null => {
  let src: ReturnType<typeof globalProject.createSourceFile>;
  try {
    src = globalProject.createSourceFile(
      '_pe' + basename(path),
      readFileSync(path, 'utf8'),
      { overwrite: true },
    );
  } catch {
    return null;
  }

  // Locate the plugin definition: `export default createPlugin({...})`
  // or a bare `export default {...}`
  let objExpr: ObjectLiteralExpression | undefined;
  const exportAssignment = src.getExportAssignment(
    (ea) => !ea.isExportEquals(),
  );
  const expression = exportAssignment?.getExpression();
  if (expression) {
    if (expression.getKind() === SyntaxKind.ObjectLiteralExpression) {
      objExpr = expression.asKindOrThrow(SyntaxKind.ObjectLiteralExpression);
    } else if (expression.getKind() === SyntaxKind.CallExpression) {
      const callExpr = expression.asKindOrThrow(SyntaxKind.CallExpression);
      const arg = callExpr.getArguments()[0];
      if (
        callExpr.getArguments().length === 1 &&
        arg?.getKind() === SyntaxKind.ObjectLiteralExpression
      ) {
        objExpr = arg.asKindOrThrow(SyntaxKind.ObjectLiteralExpression);
      }
    }
  }
  // No exportable plugin object → can't tell without loading
  if (!objExpr) return null;

  const unwrap = (expr: import('ts-morph').Expression | undefined) => {
    let current = expr;
    while (
      current &&
      (Node.isAsExpression(current) ||
        Node.isSatisfiesExpression(current) ||
        Node.isParenthesizedExpression(current))
    ) {
      current = current.getExpression() as typeof current;
    }
    return current;
  };

  for (const prop of objExpr.getProperties()) {
    if (prop.getKind() !== SyntaxKind.PropertyAssignment) continue;
    const assignment = prop.asKindOrThrow(SyntaxKind.PropertyAssignment);
    if (assignment.getName() !== 'config') continue;

    let configInit = unwrap(assignment.getInitializer());
    // `config: defaultConfig` — resolve a same-file variable reference
    if (configInit && Node.isIdentifier(configInit)) {
      const decl = src.getVariableDeclaration(configInit.getText());
      configInit = decl ? unwrap(decl.getInitializer()) : undefined;
    }
    const configObj =
      configInit?.getKind() === SyntaxKind.ObjectLiteralExpression
        ? configInit.asKindOrThrow(SyntaxKind.ObjectLiteralExpression)
        : undefined;
    // A non-literal config can't be analyzed statically
    if (!configObj) return null;

    for (const configProp of configObj.getProperties()) {
      if (configProp.getKind() !== SyntaxKind.PropertyAssignment) continue;
      const configAssignment = configProp.asKindOrThrow(
        SyntaxKind.PropertyAssignment,
      );
      if (configAssignment.getName() !== 'enabled') continue;

      const init = configAssignment.getInitializer()?.getText();
      if (init === 'true') return true;
      if (init === 'false') return false;
      // enabled present but not a boolean literal — must load to decide
      return null;
    }

    // config without an `enabled` key is a typing violation; treat as
    // disabled, matching the `{ enabled: false }` fallbacks everywhere
    return false;
  }

  // No config at all → the deepmerge fallbacks make it disabled by default
  return false;
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const globalProject = new Project({
  tsConfigFilePath: resolve(__dirname, '..', 'tsconfig.json'),
  skipAddingFilesFromTsConfig: true,
  skipLoadingLibFiles: true,
  skipFileDependencyResolution: true,
});

export const pluginVirtualModuleGenerator = (
  mode: 'main' | 'preload' | 'renderer',
) => {
  const srcPath = resolve(__dirname, '..', 'src');
  const plugins = globSync([
    'src/plugins/*/index.{js,ts,jsx,tsx}',
    'src/plugins/*.{js,ts,jsx,tsx}',
    '!src/plugins/utils/**/*',
    '!src/plugins/utils/*',
  ]).map((path) => {
    let name = basename(path);
    if (
      name === 'index.ts' ||
      name === 'index.js' ||
      name === 'index.jsx' ||
      name === 'index.tsx'
    ) {
      name = basename(resolve(path, '..'));
    }

    name = name.replace(extname(name), '');

    return { name, path };
  });

  const src = globalProject.createSourceFile(
    'vm:pluginIndexes',
    (writer) => {
      for (const { name, path } of plugins) {
        const absolutePath = resolve(srcPath, '..', path).replace(/\\/g, '/');
        if (mode === 'main') {
          // dynamic import (for main)
          writer.writeLine(
            `const ${kebabToCamel(name)}PluginImport = () => import('${absolutePath}');`,
          );
          writer.writeLine(
            `const ${kebabToCamel(name)}Plugin = async () => (await ${kebabToCamel(name)}PluginImport()).default;`,
          );
          writer.writeLine(
            `const ${kebabToCamel(name)}PluginStub = async () => (await ${kebabToCamel(name)}PluginImport()).pluginStub;`,
          );
        } else {
          // static import (preload does not support dynamic import)
          writer.writeLine(
            `import ${kebabToCamel(name)}PluginImport, { pluginStub as ${kebabToCamel(name)}PluginStubImport } from "${absolutePath}";`,
          );
          writer.writeLine(
            `const ${kebabToCamel(name)}Plugin = () => Promise.resolve(${kebabToCamel(name)}PluginImport);`,
          );
          writer.writeLine(
            `const ${kebabToCamel(name)}PluginStub = () => Promise.resolve(${kebabToCamel(name)}PluginStubImport);`,
          );
        }
      }

      writer.blankLine();
      if (mode === 'main' || mode === 'preload') {
        writer.writeLine("import is from 'electron-is';");
        writer.writeLine('globalThis.electronIs = is;');
      }
      writer.write(supportsPlatform.toString());
      writer.blankLine();

      // Context-specific exports
      writer.writeLine(`let ${mode}PluginsCache = null;`);
      writer.writeLine(`export const ${mode}Plugins = async () => {`);
      writer.writeLine(
        `  if (${mode}PluginsCache) return await ${mode}PluginsCache;`,
      );
      writer.writeLine(
        '  const { promise, resolve } = Promise.withResolvers();',
      );
      writer.writeLine('  ' + `${mode}PluginsCache = promise;`);
      writer.writeLine('  const pluginEntries = await Promise.all([');
      for (const { name } of plugins) {
        const checkMode = mode === 'main' ? 'backend' : mode;
        // HACK: To avoid situation like importing renderer plugins in main
        writer.writeLine(
          `    ${kebabToCamel(name)}Plugin().then((plg) => plg['${checkMode}'] ? ["${name}", plg] : null),`,
        );
      }
      writer.writeLine('  ]);');
      writer.writeLine(
        '  resolve(pluginEntries.filter((entry) => entry && supportsPlatform(entry[1])).reduce((acc, [name, plg]) => { acc[name] = plg; return acc; }, {}));',
      );
      writer.writeLine(`  return await ${mode}PluginsCache;`);
      writer.writeLine('};');
      writer.blankLine();

      // All plugins export (stub only) // Omit<Plugin, 'backend' | 'preload' | 'renderer'>
      writer.writeLine('let allPluginsCache = null;');
      writer.writeLine('export const allPlugins = async () => {');
      writer.writeLine('  if (allPluginsCache) return await allPluginsCache;');
      writer.writeLine(
        '  const { promise, resolve } = Promise.withResolvers();',
      );
      writer.writeLine('  allPluginsCache = promise;');
      writer.writeLine('  const stubEntries = await Promise.all([');
      for (const { name } of plugins) {
        writer.writeLine(
          `    ${kebabToCamel(name)}PluginStub().then((stub) => ["${name}", stub]),`,
        );
      }
      writer.writeLine('  ]);');
      writer.writeLine(
        '  resolve(stubEntries.filter(entry => entry && supportsPlatform(entry[1])).reduce((acc, [name, plg]) => { acc[name] = plg; return acc; }, {}));',
      );
      writer.writeLine('  return await promise;');
      writer.writeLine('};');
      writer.blankLine();

      if (mode === 'renderer') {
        // Per-plugin lazy loaders: import only the requested plugin's
        // chunk. Null is returned for plugins without a renderer
        // implementation or for the wrong platform, mirroring the
        // filtering that rendererPlugins() applies.
        writer.writeLine('export const rendererPluginLoaders = {');
        for (const { name } of plugins) {
          const camel = kebabToCamel(name);
          writer.writeLine(
            `  '${name}': async () => { const plg = await ${camel}Plugin(); return plg['renderer'] && supportsPlatform(plg) ? plg : null; },`,
          );
        }
        writer.writeLine('};');
        writer.blankLine();

        // Build-time extracted `config.enabled` defaults. Plugins missing
        // here must be loaded to determine their real default.
        writer.writeLine('export const rendererPluginDefaultEnabled = {');
        for (const { name, path } of plugins) {
          const absolutePath = resolve(srcPath, '..', path).replace(/\\/g, '/');
          const enabled = extractDefaultEnabled(absolutePath);
          if (enabled !== null) {
            writer.writeLine(`  '${name}': ${enabled},`);
          }
        }
        writer.writeLine('};');
        writer.blankLine();
      }
    },
    { overwrite: true },
  );

  return src.getText();
};

function supportsPlatform({ platform }: { platform: string }) {
  if (typeof platform !== 'number') return true;

  const is = (
    globalThis as typeof globalThis & {
      electronIs: typeof import('electron-is');
    }
  ).electronIs;

  if (is.windows()) return (platform & Platform.Windows) !== 0;
  if (is.macOS()) return (platform & Platform.macOS) !== 0;
  if (is.linux()) return (platform & Platform.Linux) !== 0;
  if (is.freebsd()) return (platform & Platform.Freebsd) !== 0;

  // unknown platform
  return false;
}
