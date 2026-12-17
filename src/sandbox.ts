import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import wasmModule from "../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";

/**
 * Runs code written by the model. This module is the only place that knows
 * the code runs in QuickJS: the rest of the server sees runInSandbox alone,
 * so another engine (a Dynamic Worker on the Workers Paid plan) replaces
 * this one file.
 */

/** A failure caused by the code itself. Its message is shown to the model. */
export class SandboxError extends Error {}

/** A host function the code can await. Takes one JSON value, returns JSON text. */
export type HostFunction = (argument: unknown) => Promise<string>;

export interface SandboxOptions {
  /** Global variables, given as JSON text and parsed inside the sandbox. */
  globals?: Record<string, string>;
  /** Host functions by dotted global path, e.g. "youtube.request". */
  functions?: Record<string, HostFunction>;
}

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 512 * 1024;
/**
 * QuickJS calls the interrupt handler every 10,000 operations or so. Clocks
 * do not advance while a Worker computes, so the budget counts calls.
 */
const MAX_INTERRUPT_CHECKS = 5_000;

const variant = newVariant(baseVariant, { wasmModule });
let quickJs: Promise<QuickJSWASMModule> | undefined;

function describe(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const { name, message } = error as { name?: unknown; message: unknown };
    return name ? `${String(name)}: ${String(message)}` : String(message);
  }
  return String(error);
}

function setByPath(vm: QuickJSContext, path: string, value: QuickJSHandle): void {
  const names = path.split(".");
  const last = names.pop()!;
  let owner = vm.global;
  const owned: QuickJSHandle[] = [];
  for (const name of names) {
    let next = vm.getProp(owner, name);
    if (vm.typeof(next) !== "object") {
      next.dispose();
      next = vm.newObject();
      vm.setProp(owner, name, next);
    }
    owned.push(next);
    owner = next;
  }
  vm.setProp(owner, last, value);
  for (const handle of owned) handle.dispose();
}

/**
 * Calls `code`, the source of a function, and returns what it returns as
 * JSON text, or undefined when it returns nothing. The code has no network,
 * no clock-independent way out, and only the globals and functions given.
 */
export async function runInSandbox(
  code: string,
  options: SandboxOptions = {},
): Promise<string | undefined> {
  const module = await (quickJs ??= newQuickJSWASMModuleFromVariant(variant));
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(STACK_LIMIT_BYTES);
  let checks = 0;
  let interrupted = false;
  runtime.setInterruptHandler(() => (interrupted = ++checks > MAX_INTERRUPT_CHECKS));
  const vm = runtime.newContext();
  const inFlight = new Set<Promise<void>>();

  const unwrap = (result: ReturnType<QuickJSContext["evalCode"]>): QuickJSHandle => {
    if (!result.error) return result.value;
    const message = describe(vm.dump(result.error));
    result.error.dispose();
    throw new SandboxError(
      interrupted ? "The code ran too long and was stopped. Do less work in one call." : message,
    );
  };

  const jsonParse = unwrap(vm.evalCode("JSON.parse"));
  const jsonStringify = unwrap(vm.evalCode("JSON.stringify"));
  const parseInside = (text: string): QuickJSHandle => {
    const source = vm.newString(text);
    try {
      return unwrap(vm.callFunction(jsonParse, vm.undefined, source));
    } finally {
      source.dispose();
    }
  };

  try {
    for (const [name, text] of Object.entries(options.globals ?? {})) {
      const value = parseInside(text);
      setByPath(vm, name, value);
      value.dispose();
    }
    for (const [path, hostFunction] of Object.entries(options.functions ?? {})) {
      const handle = vm.newFunction(path, (argumentHandle) => {
        const argument = argumentHandle ? vm.dump(argumentHandle) : undefined;
        const deferred = vm.newPromise();
        const reject = (error: unknown) => {
          const value = vm.newError(error instanceof Error ? error.message : String(error));
          deferred.reject(value);
          value.dispose();
        };
        const work: Promise<void> = hostFunction(argument)
          .then((text) => {
            let value: QuickJSHandle;
            try {
              value = parseInside(text);
            } catch (error) {
              return reject(error);
            }
            deferred.resolve(value);
            value.dispose();
          }, reject)
          .finally(() => {
            deferred.dispose();
            inFlight.delete(work);
          });
        inFlight.add(work);
        return deferred.handle;
      });
      setByPath(vm, path, handle);
      handle.dispose();
    }

    const returned = unwrap(vm.evalCode(`(${code}\n)()`));
    try {
      for (;;) {
        const jobs = runtime.executePendingJobs();
        if (jobs.error) unwrap(jobs as ReturnType<QuickJSContext["evalCode"]>);
        const state = vm.getPromiseState(returned);
        if (state.type === "fulfilled") {
          const text = unwrap(vm.callFunction(jsonStringify, vm.undefined, state.value));
          if (!state.notAPromise) state.value.dispose();
          try {
            return vm.typeof(text) === "string" ? vm.getString(text) : undefined;
          } finally {
            text.dispose();
          }
        }
        if (state.type === "rejected") {
          const message = describe(vm.dump(state.error));
          state.error.dispose();
          throw new SandboxError(message);
        }
        if (inFlight.size === 0) {
          throw new SandboxError("The code awaits a promise that never settles.");
        }
        await Promise.race(inFlight);
      }
    } finally {
      returned.dispose();
    }
  } finally {
    // Late completions would touch a freed context, so they finish first.
    await Promise.allSettled([...inFlight]);
    jsonParse.dispose();
    jsonStringify.dispose();
    vm.dispose();
    runtime.dispose();
  }
}
