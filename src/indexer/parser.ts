import path from "node:path";

// web-tree-sitter@0.22 exports the Parser class as CJS default
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Parser = require("web-tree-sitter");

export interface ImportSymbol {
  source: string;
  names: string[];
  kind: "esm" | "cjs";
  uncertain?: boolean;
}

export interface ExportSymbol {
  name: string;
  kind: "named" | "default" | "cjs";
}

export interface FunctionSymbol {
  name: string;
  start: number;
  end: number;
}

export interface CallSymbol {
  name: string;
  line: number;
  argsCount: number;
  uncertain?: boolean;
}

export interface FileSymbolIndex {
  imports: ImportSymbol[];
  exports: ExportSymbol[];
  functions: FunctionSymbol[];
  calls: CallSymbol[];
}

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx"]);
const TS_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx"]);

let initPromise: Promise<void> | null = null;
let jsLanguage: any = null;
let tsLanguage: any = null;

export function isSupportedJsTsFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return JS_EXTENSIONS.has(ext) || TS_EXTENSIONS.has(ext);
}

async function ensureLanguagesLoaded(): Promise<void> {
  if (jsLanguage && tsLanguage) {
    return;
  }
  if (!initPromise) {
    initPromise = (async () => {
      await Parser.init();
      const wasmDir = path.dirname(require.resolve("tree-sitter-wasms/package.json"));
      const jsWasm = path.join(wasmDir, "out", "tree-sitter-javascript.wasm");
      const tsWasm = path.join(wasmDir, "out", "tree-sitter-typescript.wasm");
      jsLanguage = await Parser.Language.load(jsWasm);
      tsLanguage = await Parser.Language.load(tsWasm);
    })();
  }
  await initPromise;
}

/**
 * Parses JS/TS source code in memory using tree-sitter WASM.
 */
export async function parseSourceAst(
  filePath: string,
  source: string
): Promise<{ hasError: boolean; rootNode: any; deleteTree: () => void }> {
  await ensureLanguagesLoaded();
  const parser = new Parser();
  const ext = path.extname(filePath).toLowerCase();
  parser.setLanguage(TS_EXTENSIONS.has(ext) ? tsLanguage : jsLanguage);

  const tree = parser.parse(source);
  const rootNode = tree.rootNode;
  return {
    hasError: Boolean(rootNode.hasError),
    rootNode,
    deleteTree: () => {
      try {
        tree.delete();
        parser.delete();
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}

function stripQuotes(text: string): string {
  return text.replace(/^['"`]|['"`]$/g, "");
}

function collectPatternIdentifiers(node: any, out: string[]): void {
  if (!node) return;
  if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") {
    out.push(node.text);
    return;
  }
  if (node.type === "pair_pattern") {
    collectPatternIdentifiers(node.childForFieldName("value"), out);
    return;
  }
  for (const child of node.namedChildren || []) {
    collectPatternIdentifiers(child, out);
  }
}

function walkAst(node: any, visitor: (n: any) => void): void {
  visitor(node);
  for (const child of node.namedChildren || []) {
    walkAst(child, visitor);
  }
}

function extractCalleeName(fnNode: any): { name: string; uncertain: boolean } {
  if (!fnNode) return { name: "uncertain", uncertain: true };
  if (fnNode.type === "identifier" || fnNode.type === "property_identifier") {
    return { name: fnNode.text, uncertain: false };
  }
  if (fnNode.type === "member_expression") {
    const obj = fnNode.childForFieldName("object");
    const prop = fnNode.childForFieldName("property");
    if (obj && prop) {
      const objRes = extractCalleeName(obj);
      if (objRes.uncertain) {
        return { name: "uncertain", uncertain: true };
      }
      return { name: `${objRes.name}.${prop.text}`, uncertain: false };
    }
    return { name: "uncertain", uncertain: true };
  }
  if (fnNode.type === "subscript_expression") {
    return { name: "uncertain", uncertain: true };
  }
  return { name: "uncertain", uncertain: true };
}

/**
 * Extracts lightweight symbol metadata (imports, exports, functions, calls) from a JS/TS file.
 * Dynamic requires and computed calls are explicitly marked as "uncertain".
 */
export async function indexFileSymbols(
  filePath: string,
  source: string
): Promise<FileSymbolIndex> {
  if (!isSupportedJsTsFile(filePath)) {
    return { imports: [], exports: [], functions: [], calls: [] };
  }

  const { rootNode, deleteTree } = await parseSourceAst(filePath, source);
  const imports: ImportSymbol[] = [];
  const exportsList: ExportSymbol[] = [];
  const functions: FunctionSymbol[] = [];
  const calls: CallSymbol[] = [];

  try {
    walkAst(rootNode, (node) => {
      // 1. ESM imports: import x, { a, b } from "mod"
      if (node.type === "import_statement") {
        const sourceNode = node.childForFieldName("source");
        const modSource = sourceNode ? stripQuotes(sourceNode.text) : "uncertain";
        const names: string[] = [];

        const clause = node.namedChildren?.find((c: any) => c.type === "import_clause");
        if (clause) {
          for (const child of clause.namedChildren || []) {
            if (child.type === "identifier") {
              names.push(child.text);
            } else if (child.type === "namespace_import") {
              const id = child.namedChildren?.find((n: any) => n.type === "identifier");
              names.push(id ? `* as ${id.text}` : "*");
            } else if (child.type === "named_imports") {
              for (const spec of child.namedChildren || []) {
                if (spec.type === "import_specifier") {
                  const alias = spec.childForFieldName("alias");
                  const name = spec.childForFieldName("name");
                  names.push((alias || name)?.text || "");
                }
              }
            }
          }
        }

        imports.push({
          source: modSource,
          names: names.filter(Boolean),
          kind: "esm",
        });
        return;
      }

      // 2. CommonJS require(...) & dynamic import(...)
      if (node.type === "call_expression") {
        const fnNode = node.childForFieldName("function");
        const argsNode = node.childForFieldName("arguments");
        const argNodes = (argsNode?.namedChildren || []) as any[];
        const fnText = fnNode?.text;

        if (fnText === "require" || fnNode?.type === "import") {
          const firstArg = argNodes[0];
          const isStaticString =
            firstArg && (firstArg.type === "string" || (firstArg.type === "template_string" && !firstArg.text.includes("${")));
          const modSource = isStaticString ? stripQuotes(firstArg.text) : "uncertain";
          const boundNames: string[] = [];

          if (node.parent?.type === "variable_declarator") {
            collectPatternIdentifiers(node.parent.childForFieldName("name"), boundNames);
          }

          imports.push({
            source: modSource,
            names: boundNames,
            kind: fnText === "require" ? "cjs" : "esm",
            uncertain: !isStaticString,
          });
        }

        const callee = extractCalleeName(fnNode);
        calls.push({
          name: callee.name,
          line: node.startPosition.row + 1,
          argsCount: argNodes.length,
          ...(callee.uncertain ? { uncertain: true } : {}),
        });
        return;
      }

      // 3. Function declarations, arrow/function expressions assigned to variables, methods
      if (node.type === "function_declaration") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          functions.push({
            name: nameNode.text,
            start: node.startPosition.row + 1,
            end: node.endPosition.row + 1,
          });
        }
        return;
      }

      if (
        (node.type === "arrow_function" || node.type === "function_expression") &&
        node.parent?.type === "variable_declarator"
      ) {
        const varName = node.parent.childForFieldName("name")?.text;
        if (varName) {
          functions.push({
            name: varName,
            start: node.startPosition.row + 1,
            end: node.endPosition.row + 1,
          });
        }
        return;
      }

      if (node.type === "method_definition") {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          functions.push({
            name: nameNode.text,
            start: node.startPosition.row + 1,
            end: node.endPosition.row + 1,
          });
        }
        return;
      }

      // 4. ESM exports
      if (node.type === "export_statement") {
        const isDefault = node.text.startsWith("export default");
        if (isDefault) {
          exportsList.push({ name: "default", kind: "default" });
          return;
        }
        const decl = node.childForFieldName("declaration");
        if (decl) {
          if (decl.type === "function_declaration" || decl.type === "class_declaration") {
            const id = decl.childForFieldName("name");
            if (id) exportsList.push({ name: id.text, kind: "named" });
          } else if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
            for (const d of decl.namedChildren || []) {
              if (d.type === "variable_declarator") {
                const names: string[] = [];
                collectPatternIdentifiers(d.childForFieldName("name"), names);
                for (const n of names) {
                  exportsList.push({ name: n, kind: "named" });
                }
              }
            }
          }
        }
        const exportClause = node.namedChildren?.find((c: any) => c.type === "export_clause");
        if (exportClause) {
          for (const spec of exportClause.namedChildren || []) {
            if (spec.type === "export_specifier") {
              const alias = spec.childForFieldName("alias");
              const name = spec.childForFieldName("name");
              const exported = (alias || name)?.text;
              if (exported) exportsList.push({ name: exported, kind: "named" });
            }
          }
        }
        return;
      }

      // 5. CommonJS exports: module.exports = ... or exports.foo = ...
      if (node.type === "assignment_expression") {
        const left = node.childForFieldName("left");
        const right = node.childForFieldName("right");
        if (left?.type === "member_expression") {
          const leftText = left.text;
          if (leftText === "module.exports") {
            if (right?.type === "object") {
              for (const prop of right.namedChildren || []) {
                if (prop.type === "shorthand_property_identifier") {
                  exportsList.push({ name: prop.text, kind: "cjs" });
                } else if (prop.type === "pair") {
                  const key = prop.childForFieldName("key")?.text;
                  if (key) exportsList.push({ name: stripQuotes(key), kind: "cjs" });
                }
              }
            } else {
              exportsList.push({ name: right?.type === "identifier" ? right.text : "default", kind: "cjs" });
            }
          } else if (leftText.startsWith("exports.") || leftText.startsWith("module.exports.")) {
            const propName = left.childForFieldName("property")?.text;
            if (propName) {
              exportsList.push({ name: propName, kind: "cjs" });
            }
          }
        }
      }
    });
  } finally {
    deleteTree();
  }

  return { imports, exports: exportsList, functions, calls };
}

/**
 * Collects all top-level and local identifier bindings (variables, functions, params, imports)
 * in a source file for Stage 2 identifier-existence validation.
 */
export async function collectLocalBindings(
  filePath: string,
  source: string
): Promise<Set<string>> {
  const bindings = new Set<string>();
  const symbols = await indexFileSymbols(filePath, source);
  for (const imp of symbols.imports) {
    for (const n of imp.names) {
      bindings.add(n.replace(/^\* as /, ""));
    }
  }
  for (const fn of symbols.functions) {
    bindings.add(fn.name);
  }

  const { rootNode, deleteTree } = await parseSourceAst(filePath, source);
  try {
    walkAst(rootNode, (node) => {
      if (node.type === "variable_declarator") {
        const names: string[] = [];
        collectPatternIdentifiers(node.childForFieldName("name"), names);
        for (const n of names) bindings.add(n);
      } else if (node.type === "formal_parameters") {
        const names: string[] = [];
        collectPatternIdentifiers(node, names);
        for (const n of names) bindings.add(n);
      } else if (node.type === "catch_clause") {
        const param = node.childForFieldName("parameter");
        if (param?.type === "identifier") bindings.add(param.text);
      }
    });
  } finally {
    deleteTree();
  }

  return bindings;
}
