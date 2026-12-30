import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createServer as createTlsServer } from "node:tls";

export type { ChildProcess } from "node:child_process";

export interface SpawnedProc {
  readonly child: ChildProcess;
  readonly exited: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  readonly output: () => string;
}

export function spawnBloodProcess(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnedProc {
  const child = spawn(bin, [...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let combined = "";
  child.stdout.on("data", (chunk: Buffer) => {
    combined += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    combined += chunk.toString("utf8");
  });
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, exited, output: () => combined };
}

export interface LoopbackTlsProxy {
  readonly port: number;
  readonly caCrt: string;
  readonly wrongCaCrt: string;
  close(): Promise<void>;
}

/**
 * Generates an ephemeral CA + untrusted CA + localhost server certificate via `openssl`
 * and opens a TLS 1.2+ loopback proxy forwarding into `upstreamPort`.
 * Returns `null` when the `openssl` CLI is unavailable on the host.
 */
export async function startLoopbackTlsProxy(
  tlsDir: string,
  upstreamPort: number,
): Promise<LoopbackTlsProxy | null> {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    return null;
  }
  const caKey = `${tlsDir}/ca.key`;
  const caCrt = `${tlsDir}/ca.crt`;
  const wrongCaKey = `${tlsDir}/wrong-ca.key`;
  const wrongCaCrt = `${tlsDir}/wrong-ca.crt`;
  const srvKey = `${tlsDir}/srv.key`;
  const srvCsr = `${tlsDir}/srv.csr`;
  const srvCrt = `${tlsDir}/srv.crt`;
  const extPath = `${tlsDir}/srv.ext`;
  writeFileSync(
    extPath,
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caCrt,
      "-days",
      "1",
      "-subj",
      "/CN=Yuki W12 Test CA",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      wrongCaKey,
      "-out",
      wrongCaCrt,
      "-days",
      "1",
      "-subj",
      "/CN=Yuki W12 Untrusted CA",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      srvKey,
      "-out",
      srvCsr,
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      srvCsr,
      "-CA",
      caCrt,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      srvCrt,
      "-days",
      "1",
      "-extfile",
      extPath,
    ],
    { stdio: "ignore" },
  );

  const tlsProxy = createTlsServer(
    {
      key: readFileSync(srvKey),
      cert: readFileSync(srvCrt),
      minVersion: "TLSv1.2",
    },
    (tlsSock) => {
      const upstream = createConnection({
        host: "127.0.0.1",
        port: upstreamPort,
      });
      tlsSock.pipe(upstream);
      upstream.pipe(tlsSock);
      tlsSock.on("error", () => {
        upstream.destroy();
      });
      upstream.on("error", () => {
        tlsSock.destroy();
      });
    },
  );
  tlsProxy.on("tlsClientError", () => undefined);
  const port = await new Promise<number>((resolve, reject) => {
    tlsProxy.once("error", reject);
    tlsProxy.listen(0, "127.0.0.1", () => {
      const addr = tlsProxy.address();
      if (addr !== null && typeof addr === "object") {
        resolve(addr.port);
      } else {
        reject(new Error("failed to bind loopback TLS proxy"));
      }
    });
  });

  return {
    port,
    caCrt,
    wrongCaCrt,
    async close() {
      await new Promise<void>((resolve) => {
        tlsProxy.close(() => {
          resolve();
        });
      });
    },
  };
}
