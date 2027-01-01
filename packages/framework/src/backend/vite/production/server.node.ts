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
import { readFileSync, statSync } from "node:fs";
import { extractClientCertificate } from "client-certificate-auth/extractor";
import { env } from "node:process";
import { SecureVersion } from "node:tls";
import { ClientCertRequest } from "client-certificate-auth";

type FileWithTimestamp = {
  path: string;
  lastWrite: number;
};

export class HttpsConfig {
  private ca: FileWithTimestamp;
  private cert: FileWithTimestamp;
  private key: FileWithTimestamp;
  private httpsOptions: https.ServerOptions;
  private allowedClientCertificateHostnames: string[] | undefined;

  private static getPathWithLastWrite(path: string): FileWithTimestamp {
    return {
      path: path,
      lastWrite: statSync(path).mtimeMs,
    };
  }

  public constructor(
    caPath: string,
    certPath: string,
    keyPath: string,
    enableClientCertificates: boolean,
    allowedClientCertificateHostnames: string | undefined,
    tlsMinVersion: string | undefined,
    tlsCiphers: string | undefined,
    tlsEcdhCurve: string | undefined,
  ) {
    this.ca = HttpsConfig.getPathWithLastWrite(caPath);
    this.cert = HttpsConfig.getPathWithLastWrite(certPath);
    this.key = HttpsConfig.getPathWithLastWrite(keyPath);
    this.allowedClientCertificateHostnames =
      allowedClientCertificateHostnames === undefined
        ? undefined
        : allowedClientCertificateHostnames.split(",");
    this.httpsOptions = {
      ca: readFileSync(this.ca.path),
      cert: readFileSync(this.cert.path),
      key: readFileSync(this.key.path),
      requestCert: enableClientCertificates,
      rejectUnauthorized: enableClientCertificates,
      minVersion: tlsMinVersion as SecureVersion | undefined,
      ciphers: tlsCiphers,
      ecdhCurve: tlsEcdhCurve,
    };
  }

  public getOptions() {
    return this.httpsOptions;
  }

  public listenForCertificateChanges(httpsServer: https.Server) {
    setInterval(() => {
      let latestCa = HttpsConfig.getPathWithLastWrite(this.ca.path);
      let latestCert = HttpsConfig.getPathWithLastWrite(this.cert.path);
      let latestKey = HttpsConfig.getPathWithLastWrite(this.key.path);
      if (
        latestCa.lastWrite > this.ca.lastWrite ||
        latestCert.lastWrite > this.cert.lastWrite ||
        latestKey.lastWrite > this.key.lastWrite
      ) {
        console.log(
          "Mutual TLS: Detected server certificates changed on disk; reloading certificates...",
        );
        this.httpsOptions.ca = readFileSync(this.ca.path);
        this.httpsOptions.cert = readFileSync(this.cert.path);
        this.httpsOptions.key = readFileSync(this.key.path);
        httpsServer.addContext("*", this.httpsOptions);
        this.ca = latestCa;
        this.cert = latestCert;
        this.key = latestKey;
      }
    }, 60000);
  }

  public isClientCertificateAuthorized(request: ClientCertRequest) {
    const clientCertificate = extractClientCertificate(request);
    if (!clientCertificate.success) {
      console.error(
        `Mutual TLS: Missing client certificate on incoming request.`,
      );
      return false;
    }

    // 'rejectUnauthorized' already ensures that client certificates have to be signed by our specific CA, so we only need to check against the authorized hostname.
    if (
      this.allowedClientCertificateHostnames === undefined ||
      this.allowedClientCertificateHostnames.length === 0
    ) {
      console.error(
        `Mutual TLS: Missing list of allowed client certificate hostnames.`,
      );
      return false;
    }

    const x509 = new X509Certificate(clientCertificate.certificate.raw);
    for (const hostname of this.allowedClientCertificateHostnames) {
      const matchedSubject = x509.checkHost(hostname, {
        subject: "never",
      });
      if (matchedSubject !== undefined) {
        console.error(
          `Mutual TLS: Client certificate matched authorized hostname '${matchedSubject}'`,
        );
        return true;
      }
    }

    console.error(
      `Mutual TLS: Client certificate did not match any authorized hostname.`,
    );
    return false;
  }
}

let program = new Command();

program
  .name("twofold-server")
  .description("Built Twofold app")
  .option("-p, --port <number>", "Port to run the server on", "3000")
  .action(async (options) => {
    process.env.NODE_ENV = "production";
    const port = parseInt(options.port, 10) || 3000;

    const applicationRouter = (await import("../entrypoint/entry.server"))
      .default;

    const router = createRouter<NodePlatformInfo>();

    const httpsConfig =
      env.TWOFOLD_TLS_ENABLED === "true"
        ? new HttpsConfig(
            env.TWOFOLD_TLS_CA_PATH!,
            env.TWOFOLD_TLS_CERT_PATH!,
            env.TWOFOLD_TLS_KEY_PATH!,
            env.TWOFOLD_TLS_CLIENT_CERT_HOSTNAMES !== undefined,
            env.TWOFOLD_TLS_CLIENT_CERT_HOSTNAMES,
            env.TWOFOLD_TLS_MIN_VERSION,
            env.TWOFOLD_TLS_CIPHERS,
            env.TWOFOLD_TLS_ECDH_CURVE,
          )
        : undefined;
    if (httpsConfig !== undefined) {
      router.use(async (ctx) => {
        if (!httpsConfig.isClientCertificateAuthorized(ctx.platform.request)) {
          console.error(
            `Mutual TLS: Missing or unauthorized client certificate on incoming request.`,
          );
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
    if (httpsConfig !== undefined) {
      const httpsServer = https.createServer(
        httpsConfig.getOptions(),
        middleware,
      );
      httpsConfig.listenForCertificateChanges(httpsServer);
      server = httpsServer;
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
