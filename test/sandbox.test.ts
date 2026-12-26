import { describe, expect, it } from "vitest";
import { runInSandbox, SandboxError } from "../src/sandbox.ts";

describe("sandbox", () => {
  it("returns what the function returns, as JSON text", async () => {
    expect(await runInSandbox("() => ({ sum: 1 + 2 })")).toBe('{"sum":3}');
  });

  it("returns what an async function resolves to", async () => {
    expect(await runInSandbox("async () => [1, 2].map((n) => n * 2)")).toBe("[2,4]");
  });

  it("returns undefined when the function returns nothing", async () => {
    expect(await runInSandbox("() => {}")).toBeUndefined();
  });

  it("gives the code its globals", async () => {
    const result = await runInSandbox("() => spec.items.length", {
      globals: { spec: JSON.stringify({ items: [1, 2, 3] }) },
    });
    expect(result).toBe("3");
  });

  it("lets the code await host functions", async () => {
    const calls: unknown[] = [];
    const result = await runInSandbox(
      `async () => {
        const first = await api.double({ n: 2 });
        const second = await api.double({ n: first.value });
        return second.value;
      }`,
      {
        functions: {
          "api.double": async (argument) => {
            calls.push(argument);
            return JSON.stringify({ value: (argument as { n: number }).n * 2 });
          },
        },
      },
    );
    expect(result).toBe("8");
    expect(calls).toEqual([{ n: 2 }, { n: 4 }]);
  });

  it("lets the code catch a host function failure", async () => {
    const result = await runInSandbox(
      `async () => {
        try { await api.fail(); } catch (error) { return error.message; }
      }`,
      { functions: { "api.fail": () => Promise.reject(new Error("no such video")) } },
    );
    expect(result).toBe('"no such video"');
  });

  it("lets the code catch a host function result that is not JSON", async () => {
    const result = await runInSandbox(
      `async () => {
        try { await api.broken(); } catch (error) { return "caught"; }
      }`,
      { functions: { "api.broken": async () => "<html>" } },
    );
    expect(result).toBe('"caught"');
  });

  it("reports an exception thrown by the code", async () => {
    await expect(runInSandbox("() => { throw new TypeError('bad input'); }")).rejects.toThrow(
      new SandboxError("TypeError: bad input"),
    );
  });

  it("reports a rejected promise", async () => {
    await expect(runInSandbox("async () => { missing.call(); }")).rejects.toThrow(
      /ReferenceError.*missing/,
    );
  });

  it("reports code that is not a function", async () => {
    await expect(runInSandbox("1 +")).rejects.toThrow(SandboxError);
  });

  it("stops code that never finishes", async () => {
    await expect(runInSandbox("() => { for (;;) {} }")).rejects.toThrow(/ran too long/);
  });

  it("stops code that awaits a promise nobody settles", async () => {
    await expect(runInSandbox("() => new Promise(() => {})")).rejects.toThrow(/never settles/);
  });

  it("has no network and no host objects", async () => {
    const result = await runInSandbox(
      "() => [typeof fetch, typeof process, typeof require, typeof WebSocket]",
    );
    expect(result).toBe('["undefined","undefined","undefined","undefined"]');
  });

  it("keeps runs apart", async () => {
    await runInSandbox("() => { globalThis.leak = 1; }");
    expect(await runInSandbox("() => typeof leak")).toBe('"undefined"');
  });
});
