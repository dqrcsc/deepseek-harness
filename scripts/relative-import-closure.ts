/**
 * AST-based relative import closure checker shared by `publint-all` and Reins release packaging.
 */

import { posix } from 'node:path'
import ts from 'typescript'
import { CLIENT_CHUNK_FILE } from '../packages/client/modules/src/chunks.ts'

interface RelativeImport {
  readonly specifier: string
  readonly line: number
  /** Whether the request is a synchronous `require` inside the factory of a `__ModuleLoader__.load` registration. */
  readonly factoryRequire: boolean
}

interface ScriptRequests {
  readonly imports: RelativeImport[]
  /** Whether the script registers a package entry: a `__ModuleLoader__.load` call without `chunk`. */
  registersEntry: boolean
  /** `chunk` file names the script registers through `__ModuleLoader__.load`. */
  readonly registeredChunks: string[]
}

/** One relative module specifier whose resolved target is missing from a package's published or staged file set. */
export interface RelativeImportViolation {
  /** Package-relative POSIX path of the importing JavaScript file. */
  readonly file: string
  /** 1-based line number of the import, re-export, or require expression. */
  readonly line: number
  /** Raw relative specifier written in the script (for example `./paths-HLGeYjvi.js`). */
  readonly specifier: string
  /** Normalized package-relative POSIX path expected for the specifier. */
  readonly resolved: string
}

/** Whether a relative request names a package-local chunk that an entry script in the requester's directory registers. */
function isEntryCarriedChunk(specifier: string, entryChunks: ReadonlySet<string> | undefined): boolean {
  const chunk = specifier.slice('./'.length)
  return specifier.startsWith('./') && CLIENT_CHUNK_FILE.test(chunk) && entryChunks?.has(chunk) === true
}

/** Paths a relative JavaScript module request can resolve to inside a package. */
function resolutionCandidates(target: string): string[] {
  const base = target.replace(/\/+$/u, '')
  return [
    target,
    ...['.js', '.mjs', '.cjs', '/index.js', '/index.mjs', '/index.cjs'].map(suffix => base + suffix),
  ]
}

/** Whether a registration member is its `factory`. */
function isFactoryProperty(property: ts.ObjectLiteralElementLike): boolean {
  return (ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property))
    && ts.isIdentifier(property.name) && property.name.text === 'factory'
}

/** Whether a callee is `__ModuleLoader__.load`, directly or as a `window` property. */
function isModuleLoaderLoad(callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'load') return false
  const loader = callee.expression
  if (ts.isIdentifier(loader)) return loader.text === '__ModuleLoader__'
  return ts.isPropertyAccessExpression(loader) && loader.name.text === '__ModuleLoader__'
    && ts.isIdentifier(loader.expression) && loader.expression.text === 'window'
}

/**
 * Extract relative static imports, re-exports, dynamic imports, and requires, and the Client module factories the
 * script registers through `__ModuleLoader__.load({ id, chunk?, factory })`.
 */
function scriptRequests(file: string, sourceText: string): ScriptRequests {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const requests: ScriptRequests = { imports: [], registersEntry: false, registeredChunks: [] }
  const record = (node: ts.Node, literal: ts.Expression | undefined, factoryRequire: boolean): void => {
    if (literal === undefined || !ts.isStringLiteralLike(literal) || !literal.text.startsWith('.')) return
    requests.imports.push({
      specifier: literal.text,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      factoryRequire,
    })
  }
  const register = (registration: ts.ObjectLiteralExpression): void => {
    const chunk = registration.properties.find((property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'chunk')
    if (chunk === undefined) requests.registersEntry = true
    else if (ts.isStringLiteralLike(chunk.initializer)) requests.registeredChunks.push(chunk.initializer.text)
  }
  /** @param inFactory - Whether the node lies inside the `factory` of a `__ModuleLoader__.load` registration. */
  const visit = (node: ts.Node, inFactory: boolean): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node, node.moduleSpecifier, false)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      record(node, node.arguments[0], false)
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      record(node, node.arguments[0], inFactory)
    } else if (ts.isCallExpression(node) && isModuleLoaderLoad(node.expression)) {
      const registration = node.arguments[0]
      if (registration !== undefined && ts.isObjectLiteralExpression(registration)) {
        register(registration)
        for (const property of registration.properties) visit(property, inFactory || isFactoryProperty(property))
        return
      }
    }
    ts.forEachChild(node, (child) => { visit(child, inFactory) })
  }
  visit(source, false)
  return requests
}

/**
 * Inspect JavaScript files in one package and return every relative module request whose target is absent from
 * `existingPaths`. A synchronous `require("./client.<name>.js")` inside a registered module factory is satisfied
 * when a script in the same directory registers the package entry and that chunk, because the Client build moves
 * entry-required chunks into the entry file.
 * @param scriptsByPath - Map from package-relative POSIX path to JavaScript source text.
 * @param existingPaths - Complete set of package-relative POSIX paths present in the published or staged package.
 * @returns Missing relative import violations in input iteration order.
 */
export function findRelativeImportViolations(
  scriptsByPath: ReadonlyMap<string, string>,
  existingPaths: ReadonlySet<string>,
): RelativeImportViolation[] {
  const scripts = new Map<string, ScriptRequests>()
  for (const [name, source] of scriptsByPath) {
    scripts.set(name, scriptRequests(name, source))
  }
  /** Chunks registered by entry scripts, by directory. */
  const entryChunks = new Map<string, Set<string>>()
  for (const [name, script] of scripts) {
    if (!script.registersEntry) continue
    const directory = posix.dirname(name)
    const chunks = entryChunks.get(directory) ?? new Set<string>()
    for (const chunk of script.registeredChunks) chunks.add(chunk)
    entryChunks.set(directory, chunks)
  }
  const violations: RelativeImportViolation[] = []
  for (const [name, script] of scripts) {
    const directory = posix.dirname(name)
    for (const imported of script.imports) {
      const resolved = posix.normalize(posix.join(directory, imported.specifier))
      if (resolutionCandidates(resolved).some(candidate => existingPaths.has(candidate))) continue
      if (imported.factoryRequire && isEntryCarriedChunk(imported.specifier, entryChunks.get(directory))) continue
      violations.push({
        file: name,
        line: imported.line,
        specifier: imported.specifier,
        resolved,
      })
    }
  }
  return violations
}
