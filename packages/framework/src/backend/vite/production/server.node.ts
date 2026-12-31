import {
  createMiddleware,
  type NodePlatformInfo,
} from "@hattip/adapter-node/native-fetch";
import { Command } from "commander";
import { Socket } from "node:net";
import { createRouter } from "@hattip/router";
import { walk } from "@hattip/walk";
import { createStaticMiddleware } from "@hattip/static";
import { createFileReader } from "@hattip/static/fs";
import https from "node:https";
import http from "node:http";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { extractClientCertificate } from "client-certificate-auth/extractor";
import { basename, join } from "node:path";
import { env } from "node:process";
import { SecureVersion } from "node:tls";

let program = new Command();

program
  .name("twofold-server")
  .description("Built Twofold app")
  .option("-p, --port <number>", "Port to run the server on", "3000")
  .option("--https-key-path <path>", "The path to the server private key.")
  .option("--https-cert-path <path>", "The path to the server certificate.")
  .option("--https-ca-path <path>", "The path to the certificate authority.")
  .option(
    "--https-trusted-client-certs-path <path>",
    "The path which will be searched for 'tls.crt' files representing client certificates that should be allowed to connect to this server for mutual TLS.",
  )
  .action(async (options) => {
    process.env.NODE_ENV = "production";
    const port = parseInt(options.port, 10) || 3000;
    const httpsKeyPath: string | undefined = options.httpsKeyPath;
    const httpsCertPath: string | undefined = options.httpsCertPath;
    const httpsCaPath: string | undefined = options.httpsCaPath;
    const httpsTrustedClientCertsPath: string | undefined =
      options.httpsTrustedClientCertsPath;

    const applicationRouter = (await import("../entrypoint/entry.server"))
      .default;

    const router = createRouter<NodePlatformInfo>();

    // If client certificates are enabled, scan for certificates and then add middleware to enforce.
    if (
      httpsCaPath !== undefined &&
      httpsCertPath !== undefined &&
      httpsKeyPath !== undefined &&
      httpsTrustedClientCertsPath !== undefined
    ) {
      const allowedFingerprints = new Set<string>();
      const files = walk(httpsTrustedClientCertsPath);
      for (const relativePath of files.keys()) {
        const path = join(httpsTrustedClientCertsPath, relativePath);
        console.log(path);
        if (basename(path) === "tls.crt") {
          const fingerprint = new X509Certificate(readFileSync(path))
            .fingerprint;
          console.log(
            `Mutual TLS: Discovered allowed client certificate at '${path}' with fingerprint '${fingerprint}'.`,
          );
          allowedFingerprints.add(fingerprint);
        }
      }
      router.use(async (ctx) => {
        let allowed = false;
        const clientCertificate = extractClientCertificate(
          ctx.platform.request as any,
        );
        if (!clientCertificate.success) {
          console.error(
            `Mutual TLS: Missing client certificate on incoming request.`,
          );
        } else if (
          !allowedFingerprints.has(clientCertificate.certificate.fingerprint)
        ) {
          console.error(
            `Mutual TLS: Fingerprint of incoming client certificate '${clientCertificate.certificate.fingerprint}' does not match any allowed fingerprint.`,
          );
        } else {
          allowed = true;
        }
        if (!allowed) {
          return new Response("Incorrect or missing client certificate", {
            status: 403,
          });
        }
      });
    }

    // Register early middleware to guard static files.
    applicationRouter.registerMiddlewareToRouter(router);

    // Serve static files.
    const staticRoot = new URL("./client", import.meta.url);
    const staticFiles = walk(staticRoot, { prune: [] });
    router.use(
      createStaticMiddleware(staticFiles, createFileReader(staticRoot), {
        gzip: true,
      }),
    );

    // Handle all other requests via compiled server.
    router.use(async (context) => {
      return await applicationRouter.fetchFromContext(context);
    });

    const handler = router.buildHandler();
    const middleware = createMiddleware(handler, {});

    // Create the HTTP or HTTPS server.
    let server: https.Server | http.Server;
    let serverIsHttps = false;
    if (
      httpsCaPath !== undefined &&
      httpsCertPath !== undefined &&
      httpsKeyPath !== undefined
    ) {
      const httpsOptions: https.ServerOptions = {
        ca: readFileSync(httpsCaPath),
        cert: readFileSync(httpsCertPath),
        key: readFileSync(httpsKeyPath),
        requestCert: httpsTrustedClientCertsPath !== undefined,
        rejectUnauthorized: httpsTrustedClientCertsPath !== undefined,
      };
      if (env.TWOFOLD_HTTPS_TLS_MIN_VERSION !== undefined) {
        httpsOptions.minVersion =
          env.TWOFOLD_HTTPS_TLS_MIN_VERSION as SecureVersion;
      }
      if (env.TWOFOLD_HTTPS_TLS_CIPHERS !== undefined) {
        httpsOptions.ciphers = env.TWOFOLD_HTTPS_TLS_CIPHERS;
      }
      if (env.TWOFOLD_HTTPS_TLS_ECDH_CURVE !== undefined) {
        httpsOptions.ecdhCurve = env.TWOFOLD_HTTPS_TLS_ECDH_CURVE;
      }
      server = https.createServer(httpsOptions, middleware);
      serverIsHttps = true;
    } else {
      server = http.createServer({}, middleware);
    }

    // Track sockets for graceful shutdown.
    const activeSockets = new Map<Socket, number>();
    server
      .on("connection", (socket) => {
        activeSockets.set(socket, 0);
        socket.on("close", () => activeSockets.delete(socket));
      })
      .on("request", (req, res) => {
        let socket = req.socket;
        activeSockets.set(socket, (activeSockets.get(socket) || 0) + 1);
        res.once("close", () => {
          const n = activeSockets.get(socket) || 0;
          if (n > 1) {
            activeSockets.set(socket, n - 1);
          } else {
            activeSockets.delete(socket);
          }
        });
      });

    // Start the server.
    await new Promise<void>((resolve) => {
      server.listen(port, "0.0.0.0", () => {
        resolve();
      });
    });
    console.log(
      `Production server started on 0.0.0.0:${port}${serverIsHttps ? " (HTTPS)" : ""}.`,
    );

    // Wait for Ctrl-C.
    await new Promise<void>((resolve) => {
      process.on("SIGTERM", () => {
        resolve();
      });
    });

    // Hard timeout.
    const timeoutId = setTimeout(() => {
      console.error("Force shutdown since server did not stop within 9s");
      process.exit(1);
    }, 9_000);

    // Wait for sockets to shutdown.
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        // Max timeout so poll function can't run forever.
        let continuePolling = true;
        const timeout = setTimeout(() => {
          continuePolling = false;
        }, 60_000);

        let poll = () => {
          if (!continuePolling) {
            reject(new Error("Shutdown error: Timed out."));
          } else if (server && !server.listening && activeSockets.size === 0) {
            clearTimeout(timeout);
            server.removeAllListeners();
            resolve();
          } else if (server && !server.listening) {
            for (let [socket, count] of activeSockets) {
              if (count === 0) {
                socket.destroy();
              }
            }
            setImmediate(poll);
          } else {
            setTimeout(poll, 30);
          }
        };

        server.close((err) => {
          if (err) {
            reject(err);
          }
        });

        poll();
      });
    }

    // Graceful shutdown complete.
    clearTimeout(timeoutId);
    process.exit(0);
  })
  .parse();
