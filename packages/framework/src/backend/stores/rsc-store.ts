import { AsyncLocalStorage } from "node:async_hooks";
import { type SerializeOptions } from "cookie";

type JSONValue =
  | string
  | number
  | boolean
  | { [x: string]: JSONValue }
  | Array<JSONValue>;

export type Store = {
  reqId: number;
  build: "development" | "production";
  canReload: boolean;
  responseStarted: boolean;
  cookies: {
    all: () => Record<string, string | undefined>;
    get: (key: string) => string | undefined;
    set(key: string, value: string, options?: SerializeOptions): void;
    destroy(key: string, options?: SerializeOptions): void;
    outgoingCookies(): {
      name: string;
      value: string;
      options?: SerializeOptions;
    }[];
  };
  encryption: {
    encrypt(value: any): Promise<string>;
    decrypt(value: string): Promise<any>;
    encryptBinary(value: Uint8Array<ArrayBufferLike>): Promise<string>;
    decryptBinary(value: string): Promise<Uint8Array<ArrayBufferLike>>;
  };
  flash: {
    add(message: JSONValue): void;
  };
  request: Request;
  context: {
    type: "page";
    request: Request;
    assets: string[];
  } | null;
  assets: string[];
  authCache: Map<string, unknown>;
  /**
   * We need to prevent telemetry from recursing into noAuthChecks_runPageForInstance infinitely if the error handling also fails.
   */
  errorHandlingDepth: number;
};

let asyncLocalStorage = new AsyncLocalStorage<Store>();

export function runStore<T>(store: Store, fn: () => Promise<T>) {
  return asyncLocalStorage.run(store, fn);
}

export function getStore() {
  let store = asyncLocalStorage.getStore();

  if (!store) {
    throw new Error("store used outside of render");
  }

  return store;
}
