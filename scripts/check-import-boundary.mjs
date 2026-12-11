import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';

/**
 * Static import-boundary gate.
 *
 * Paseo's real install build (plugins/compiler-build.js, the esbuild plugin
 * `paseo-plugin-<target>-runtime-boundary`) rejects imports of packages that are not declared in the
 * plugin's package.json — including `import type` from a transitive dependency such as
 * `@getpaseo/client`. A dev node_modules happens to contain that transitive package, so a plain
 * `tsc --noEmit` does not catch the violation; the real install does. There is no public CLI to run
 * that exact build on a worktree without installing (the build entry `compileDirectoryPlugin` is an
 * internal module of the installed app), so this gate statically scans every source file reachable
 * from the plugin entries and asserts each imported package name is declared in package.json
 * (dependencies / devDependencies / peerDependencies / optionalDependencies). `node:` builtins are
 * exempt. See REWORK-3.md §2.3.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

/** Remove // and /* *\/ comments without touching string/template contents. */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote = null;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function packageName(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function collectSpecifiers(src) {
  const clean = stripComments(src);
  const specs = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(clean))) specs.add(match[1]);
  }
  return [...specs];
}

function resolveRelative(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = extname(base)
    ? [base]
    : [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, 'index.ts'), join(base, 'index.tsx')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function checkImportBoundary(root = DEFAULT_ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const entries = ['index.server.ts', 'index.server.tsx', 'index.client.ts', 'index.client.tsx']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  const violations = [];
  const visited = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = resolve(queue.shift());
    if (visited.has(file)) continue;
    visited.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    let src;
    try {
      src = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const specifier of collectSpecifiers(src)) {
      if (specifier.startsWith('node:') || isBuiltin(specifier)) continue;
      if (specifier.startsWith('.') || specifier.startsWith('/')) {
        const dependency = resolveRelative(specifier, file);
        if (dependency) queue.push(dependency);
        continue;
      }
      const name = packageName(specifier);
      if (!declared.has(name)) violations.push({ file, specifier, package: name });
    }
  }
  return { declared: [...declared], entries, scanned: [...visited], violations };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = checkImportBoundary();
  if (result.violations.length) {
    console.error('Import boundary check FAILED: undeclared package imports reachable from plugin entries.');
    console.error('Every imported package (including `import type`) must be declared in package.json');
    console.error('(dependencies/devDependencies/peerDependencies); node: builtins are exempt.');
    for (const v of result.violations) {
      console.error(`  ${v.file}: imports "${v.specifier}" — package "${v.package}" is undeclared`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Import boundary check passed: ${result.scanned.length} source files reachable from entries; all package imports declared.`);
  }
}