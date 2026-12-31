import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import rsc, { getPluginApi } from "@vitejs/plugin-rsc";
import { type InlineConfig, mergeConfig, type Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { RscPluginManager } from "@vitejs/plugin-rsc/plugin";
import { exactRegex, prefixRegex } from "@rolldown/pluginutils";
import path from "node:path";
import xxhash from "xxhash-wasm";
import babel from "@rolldown/plugin-babel";
import { cloudflare } from "@cloudflare/vite-plugin";
import { fileURLToPath } from "node:url";

const xxhash64 = await xxhash();

const fileExtensions = ["ts", "tsx"];
const wildcardSuffixes = [".api", ".error", ".page", ".rewrite"];
const importGlob = [
  ...wildcardSuffixes.map((suffix) => `*${suffix}`),
  "layout",
].flatMap((glob) => fileExtensions.map((ext) => `${glob}.${ext}`));

function createVirtualPlugin(
  name: string,
  impl: {
    resolveId?: Plugin["resolveId"];
    load: Exclude<Plugin["load"], undefined>;
  },
): Plugin {
  const virtualId = `virtual:twofold/${name}`;
  const resolvedId = "\0" + virtualId;
  return {
    name: `twofold:${name}`,
    resolveId: {
      filter: { id: exactRegex(virtualId) },
      async handler(source, importer, options) {
        if (source === virtualId) {
          const resolveIdFunc =
            typeof impl.resolveId === "function"
              ? impl.resolveId
              : impl.resolveId?.handler;
          if (resolveIdFunc) {
            const resolvedIdOverride = await resolveIdFunc.bind(this)(
              source,
              importer,
              options,
            );
            if (resolvedIdOverride) {
              return resolvedIdOverride;
            }
          }
          return resolvedId;
        }
      },
    },
    load: {
      filter: { id: exactRegex(resolvedId) },
      async handler(id, options) {
        if (id === resolvedId) {
          const loadFunc =
            typeof impl.load === "function" ? impl.load : impl.load.handler;
          return await loadFunc.bind(this)(id, options);
        }
      },
    },
  };
}

function twofoldServerApplicationRouter(): Plugin {
  return createVirtualPlugin("server-application-router", {
    load() {
      return `
import { ApplicationRuntime } from '@twofold/framework/internal/router';
export default new ApplicationRuntime(
  import.meta.glob(
    "./**/{${importGlob.join(",")}}",
    { base: "./app/pages" }
  ));
`;
    },
  });
}

function twofoldGlobalMiddleware(baseDir: string): Plugin {
  return createVirtualPlugin("server-global-middleware", {
    async resolveId(_source, _importer, options) {
      const middlewarePath = `${baseDir}/app/middleware.ts`;
      const resolved = await this.resolve(middlewarePath, undefined, options);
      return resolved;
    },
    load() {
      return `
export default undefined
`;
    },
  });
}

function twofoldGlobalAuth(baseDir: string): Plugin {
  return createVirtualPlugin("server-global-auth", {
    async resolveId(_source, _importer, options) {
      const middlewarePath = `${baseDir}/app/auth.ts`;
      const resolved = await this.resolve(middlewarePath, undefined, options);
      return resolved;
    },
    load() {
      return "export default undefined";
    },
  });
}

function twofoldSsrErrorComponent(baseDir: string): Plugin {
  return createVirtualPlugin("ssr-error-page", {
    async resolveId(_source, _importer, options) {
      const ssrErrorPage = `${baseDir}/app/pages/ssr.error.tsx`;
      const resolved = await this.resolve(ssrErrorPage, undefined, options);
      return resolved;
    },
    load() {
      return "export default undefined";
    },
  });
}

function twofoldTelemetryClient(baseDir: string): Plugin {
  return createVirtualPlugin("telemetry-client", {
    async resolveId(_source, _importer, options) {
      const path = `${baseDir}/app/telemetry.client.ts`;
      const resolved = await this.resolve(path, undefined, options);
      return resolved;
    },
    load() {
      return `
export default undefined;
`;
    },
  });
}

function twofoldTelemetryServer(baseDir: string): Plugin {
  return createVirtualPlugin("telemetry-server", {
    async resolveId(_source, _importer, options) {
      const path = `${baseDir}/app/telemetry.server.ts`;
      const resolved = await this.resolve(path, undefined, options);
      return resolved;
    },
    load() {
      return `
export default undefined;
`;
    },
  });
}

function parseIdQuery(id: string): {
  filename: string;
  query: {
    [k: string]: string;
  };
} {
  if (!id.includes("?")) return { filename: id, query: {} };
  const [filename, rawQuery] = id.split(`?`, 2) as [string, string];
  const query = Object.fromEntries(new URLSearchParams(rawQuery));
  return { filename, query };
}

function normalizeRelativePathToRoute(appPath: string) {
  appPath = appPath.replaceAll("\\", "/");
  if (
    appPath.startsWith(".") ||
    !appPath.startsWith("app/pages") ||
    path.isAbsolute(appPath)
  ) {
    return;
  }
  appPath = appPath.slice("app/pages".length);
  appPath = appPath.replaceAll(/^(.+)\.tsx?$/g, "$1");
  if (appPath.endsWith("/layout")) {
    appPath = appPath.slice(0, -"/layout".length);
  }
  for (const suffix of wildcardSuffixes) {
    if (appPath.endsWith(suffix)) {
      appPath = appPath.slice(0, -suffix.length);
    }
  }
  if (appPath.endsWith("/index")) {
    appPath = appPath.slice(0, -"/index".length);
  }
  if (appPath === "") {
    appPath = "/";
  }
  return appPath;
}

function twofoldServerReferencesMetaMapDev(baseDir: string): Plugin {
  let manager: RscPluginManager;
  return {
    name: "twofold:server-references-meta-map-dev",
    apply: "serve",
    async configureServer(server) {
      manager = getPluginApi(server.config)!.manager;
    },
    load: {
      filter: {
        id: prefixRegex("\0virtual:twofold/server-references-meta-map-lookup?"),
      },
      handler(id, _options) {
        if (
          id.startsWith("\0virtual:twofold/server-references-meta-map-lookup?")
        ) {
          const parsed = parseIdQuery(id).query as any;
          const meta = Object.values(manager.serverReferenceMetaMap).find(
            (meta) => meta.referenceKey === parsed.id,
          );
          if (!meta) {
            throw new Error(
              `Missing reference to server action ${parsed.id} in serverReferenceMetaMap`,
            );
          }
          const appPath = normalizeRelativePathToRoute(
            path.relative(baseDir, meta.importId),
          );
          if (appPath === undefined) {
            throw new Error(
              `Server action in file ${meta.importId} is not located underneath '/app/pages', which is required for authentication on server actions to be enforced. Move your server action to a file underneath '/app/pages'.`,
            );
          }
          return `\
export default { 
  loadModule: () => import(${JSON.stringify(meta.importId)}),
  appPath: ${JSON.stringify(appPath)},
}`;
        }
      },
    },
  };
}

function twofoldServerReferencesMetaMapBuild(baseDir: string): Plugin {
  const virtualId = "virtual:twofold/server-references-meta-map";
  const resolvedId = "\0" + virtualId;
  let manager: RscPluginManager;
  return {
    name: "twofold:server-references-meta-map-build",
    async configResolved(config) {
      manager = getPluginApi(config)!.manager;
    },
    resolveId: {
      filter: { id: exactRegex(virtualId) },
      handler(source) {
        if (source === virtualId) {
          return resolvedId;
        }
      },
    },
    load: {
      filter: { id: exactRegex(resolvedId) },
      handler(id) {
        if (id === resolvedId) {
          if (this.environment.mode === "dev") {
            return `export default {}`;
          }
          let referencesToAppPaths: string[] = [];
          for (const key of Object.getOwnPropertyNames(
            manager.serverReferenceMetaMap,
          )) {
            const value = manager.serverReferenceMetaMap[key];
            if (value?.referenceKey === undefined) {
              continue;
            }
            let appPath = normalizeRelativePathToRoute(
              path.relative(baseDir, key),
            );
            if (appPath === undefined) {
              continue;
            }
            referencesToAppPaths.push(`\
  ${JSON.stringify(value.referenceKey)}: {
    loadModule: () => import(${JSON.stringify(value.importId)}),
    appPath: ${JSON.stringify(appPath)}
  }
`);
          }
          return `
export default {
  ${referencesToAppPaths.join(",\n")}
}
`;
        }
      },
    },
  };
}

function twofoldClientReferencesMetaMapBuild(baseDir: string): Plugin {
  const virtualId = "virtual:twofold/client-references-meta-map";
  const resolvedId = "\0" + virtualId;
  let manager: RscPluginManager;
  return {
    name: "twofold:client-references-meta-map-build",
    async configResolved(config) {
      manager = getPluginApi(config)!.manager;
    },
    resolveId: {
      filter: { id: exactRegex(virtualId) },
      handler(source) {
        if (source === virtualId) {
          return resolvedId;
        }
      },
    },
    load: {
      filter: { id: exactRegex(resolvedId) },
      handler(id) {
        if (id === resolvedId) {
          if (this.environment.mode === "dev") {
            return `export default {}`;
          }
          let referencesToAppPaths: string[] = [];
          for (const key of Object.getOwnPropertyNames(
            manager.clientReferenceMetaMap,
          )) {
            let appPath = normalizeRelativePathToRoute(
              path.relative(baseDir, key),
            );
            if (appPath === undefined) {
              continue;
            }
            const normalizedId = `p-${xxhash64.h64ToString(key)}`;
            referencesToAppPaths.push(`\
  ${JSON.stringify(normalizedId)}: {
    appPath: ${JSON.stringify(appPath)}
  }
`);
          }
          return `
export default {
  ${referencesToAppPaths.join(",\n")}
}
`;
        }
      },
    },
  };
}

export enum Target {
  Node,
  Cloudflare,
}

function getEnvironment(target: Target, isBuild: boolean) {
  switch (target) {
    case Target.Node:
      return {
        client: {
          build: {
            outDir: ".twofold/client",
            rolldownOptions: {
              input: {
                index:
                  "@twofold/framework/internal/entrypoint/entry.browser.tsx",
              },
            },
          },
        },
        ssr: {
          build: {
            outDir: ".twofold/ssr",
            rolldownOptions: {
              input: {
                index: "@twofold/framework/internal/entrypoint/entry.ssr.tsx",
              },
              platform: "node",
            },
          },
        },
        rsc: {
          build: {
            outDir: ".twofold",
            rolldownOptions: {
              input: {
                index: isBuild
                  ? "@twofold/framework/internal/production/server.node.ts"
                  : "@twofold/framework/internal/entrypoint/entry.server.ts",
              },
              platform: "node",
            },
          },
        },
      };
    case Target.Cloudflare:
      return {
        client: {
          build: {
            outDir: ".twofold/client",
            rolldownOptions: {
              input: {
                index:
                  "@twofold/framework/internal/entrypoint/entry.browser.tsx",
              },
            },
          },
        },
        ssr: {
          build: {
            outDir: ".twofold/ssr",
            rolldownOptions: {
              input: {
                index: "@twofold/framework/internal/entrypoint/entry.ssr.tsx",
              },
            },
          },
        },
        rsc: {
          build: {
            outDir: ".twofold",
            rolldownOptions: {
              input: {
                index: "@twofold/framework/internal/entrypoint/entry.server.ts",
              },
            },
          },
        },
      };
    default:
      throw new Error("Unsupported target");
  }
}

// see https://github.com/vitejs/vite-plugin-react/issues/1673#issuecomment-8018695543
function twofoldSplitServerAuthExportsForRscPlugin(): Plugin {
  return {
    name: "twofold:use-server-auth-export",
    enforce: "pre",
    transform(code) {
      if (!/^\s*['"]use server['"]/.test(code)) return;
      if (!/^export const auth\b/m.test(code)) return;
      return (
        code.replace(/^export const auth\b/m, "const auth") +
        "\nexport { auth };\n"
      );
    },
  };
}

export function withTwofold(
  config: InlineConfig,
  isBuild: boolean,
  target: Target,
): InlineConfig {
  const baseDir = process.cwd();
  return mergeConfig(
    {
      configFile: false,
      resolve: {
        noExternal: isBuild ? true : undefined,
        alias: [
          {
            find: "@",
            replacement: process.cwd(),
          },
        ],
      },
      optimizeDeps: {
        exclude: ["@twofold/framework"],
      },
      assetsInclude: ["**/*.html"],
      environments: getEnvironment(target, isBuild),
      plugins: [
        tailwindcss(),
        twofoldSplitServerAuthExportsForRscPlugin(),
        rsc({
          clientChunks(meta) {
            // use normalizedId to see if this sits underneath app/pages/
            if (
              meta.normalizedId.startsWith("app/pages/") &&
              !meta.normalizedId.endsWith(".error.tsx") &&
              !meta.normalizedId.endsWith(".error.ts")
            ) {
              // but hash on the unique id (absolute path)
              return `p-${xxhash64.h64ToString(meta.id)}`;
            }
          },
        }),
        react(),
        babel({
          presets: [reactCompilerPreset()],
        }),
        twofoldServerApplicationRouter(),
        twofoldGlobalMiddleware(baseDir),
        twofoldGlobalAuth(baseDir),
        twofoldSsrErrorComponent(baseDir),
        twofoldServerReferencesMetaMapDev(baseDir),
        twofoldServerReferencesMetaMapBuild(baseDir),
        twofoldClientReferencesMetaMapBuild(baseDir),
        twofoldTelemetryClient(baseDir),
        twofoldTelemetryServer(baseDir),
        target === Target.Cloudflare
          ? cloudflare({
              viteEnvironment: {
                name: "rsc",
                childEnvironments: ["ssr"],
              },
              config(config) {
                config.main = path.join(
                  path.dirname(fileURLToPath(import.meta.url)),
                  "../../../src/backend/vite/production/server.cloudflare.ts",
                );
                config.assets = {
                  directory: "client",
                  binding: "ASSETS",
                  // this is necessary to implement asset protection
                  not_found_handling: "none",
                  run_worker_first: true,
                };
              },
            })
          : [],
      ],
    },
    config ?? {},
  );
}
