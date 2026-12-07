import { describe, it, expect } from "vitest";
import {
  indexFileSymbols,
  parseSourceAst,
  collectLocalBindings,
  isSupportedJsTsFile,
} from "../src/indexer/parser.js";

describe("Tree-sitter JS/TS Symbol Indexer", () => {
  it("recognizes supported JS/TS extensions and rejects non-JS/TS files", () => {
    expect(isSupportedJsTsFile("src/app.ts")).toBe(true);
    expect(isSupportedJsTsFile("routes/orders.js")).toBe(true);
    expect(isSupportedJsTsFile("components/Form.tsx")).toBe(true);
    expect(isSupportedJsTsFile("README.md")).toBe(false);
    expect(isSupportedJsTsFile("schema.sql")).toBe(false);
  });

  it("extracts CommonJS imports, exports, functions, and calls", async () => {
    const code = `
const express = require("express");
const { exec } = require("node:child_process");

function runPing(host) {
  return exec("ping -c 2 " + host);
}

module.exports = { runPing };
`;
    const symbols = await indexFileSymbols("routes/ping.js", code);

    expect(symbols.imports).toEqual([
      { source: "express", names: ["express"], kind: "cjs", uncertain: false },
      { source: "node:child_process", names: ["exec"], kind: "cjs", uncertain: false },
    ]);
    expect(symbols.functions).toEqual([{ name: "runPing", start: 5, end: 7 }]);
    expect(symbols.calls).toContainEqual({ name: "exec", line: 6, argsCount: 1 });
    expect(symbols.exports).toContainEqual({ name: "runPing", kind: "cjs" });
  });

  it("extracts ESM imports, exports, and TypeScript functions", async () => {
    const code = `
import { query } from "../db/client.js";
import * as crypto from "node:crypto";

export async function fetchOrders(email: string): Promise<any[]> {
  const res = await query("SELECT * FROM orders WHERE email = $1", [email]);
  return res.rows;
}
`;
    const symbols = await indexFileSymbols("src/orders.ts", code);

    expect(symbols.imports).toEqual([
      { source: "../db/client.js", names: ["query"], kind: "esm" },
      { source: "node:crypto", names: ["* as crypto"], kind: "esm" },
    ]);
    expect(symbols.functions).toEqual([{ name: "fetchOrders", start: 5, end: 8 }]);
    expect(symbols.calls).toContainEqual({ name: "query", line: 6, argsCount: 2 });
    expect(symbols.exports).toContainEqual({ name: "fetchOrders", kind: "named" });
  });

  it("marks dynamic requires and computed calls as uncertain", async () => {
    const code = `
const modName = getPluginName();
const plugin = require(modName);
handlers[actionName](payload);
`;
    const symbols = await indexFileSymbols("src/dynamic.js", code);

    const dynImport = symbols.imports.find((i) => i.names.includes("plugin"));
    expect(dynImport).toEqual({
      source: "uncertain",
      names: ["plugin"],
      kind: "cjs",
      uncertain: true,
    });

    const computedCall = symbols.calls.find((c) => c.uncertain === true);
    expect(computedCall).toBeDefined();
    expect(computedCall?.name).toBe("uncertain");
  });

  it("detects syntax errors in malformed patches and collects local bindings", async () => {
    const broken = await parseSourceAst("broken.js", "const x = (;");
    expect(broken.hasError).toBe(true);
    broken.deleteTree();

    const valid = await parseSourceAst("ok.js", "const x = 1;");
    expect(valid.hasError).toBe(false);
    valid.deleteTree();

    const bindings = await collectLocalBindings(
      "test.js",
      `const { Pool } = require("pg"); function escapeHtml(v) { return v; }`
    );
    expect(bindings.has("Pool")).toBe(true);
    expect(bindings.has("escapeHtml")).toBe(true);
  });
});
