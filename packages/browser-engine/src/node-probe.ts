/** Read-only availability and diagnostics for a local or remote browser node. */
import {
  BROWSER_MAX_FRAME_BYTES,
  isValidLoopbackPort,
  type BrowserBackendMode,
  type BrowserDiagnostic,
  type BrowserNodeProbeParams,
  type BrowserNodeProbeReply,
} from "@yuki/client-contracts/browser";
import { probeBrowserEnvironment, resolveAttachEndpoint } from "./runtime";

import {
  BrowserNodeRunnerError,
  parseEnvAttachPort,
  shouldRunHeadless,
  sanitizeVersionDisplay,
  type BrowserNodeRunner,
} from "./node-contract";
import { type NodePool } from "./node-pool";

const DEFAULT_ATTACH_PROBE_TIMEOUT_MS = 2000;

export function bindProbe(pool: NodePool): Pick<BrowserNodeRunner, "probe"> {
  const { options, env, maxTotalTabs, tabs } = pool;
  const probeEnv = options.probeEnvironment ?? probeBrowserEnvironment;
  const probeAttach =
    options.probeAttach ??
    (async (
      port: number,
      timeoutMs: number,
    ): Promise<{
      readonly wsUrl: string;
      readonly browserVersion?: string;
    }> => {
      const resolved = await resolveAttachEndpoint({
        target: port,
        connectTimeoutMs: timeoutMs,
      });
      return resolved;
    });

  return {
    async probe(
      params?: BrowserNodeProbeParams,
    ): Promise<BrowserNodeProbeReply> {
      if (
        params?.checkAttachPort !== undefined &&
        !isValidLoopbackPort(params.checkAttachPort)
      ) {
        throw new BrowserNodeRunnerError(
          "bad_request",
          `Invalid checkAttachPort: ${String(params.checkAttachPort)}`,
        );
      }

      const doctor = await probeEnv({
        dataDir: options.dataDir,
        env,
        ...(options.platform !== undefined
          ? { platform: options.platform }
          : {}),
        ...(options.managedLaunch?.executablePath !== undefined
          ? { executablePath: options.managedLaunch.executablePath }
          : {}),
      });

      const targetAttachPort =
        params?.checkAttachPort ?? parseEnvAttachPort(env);
      let attachReachable = false;
      let attachVersion: string | undefined = undefined;
      const diagnostics: BrowserDiagnostic[] = [];

      if (targetAttachPort !== undefined) {
        try {
          const attached = await probeAttach(
            targetAttachPort,
            DEFAULT_ATTACH_PROBE_TIMEOUT_MS,
          );
          attachReachable = true;
          attachVersion = sanitizeVersionDisplay(attached.browserVersion);
        } catch (error: unknown) {
          diagnostics.push({
            code: "attach_unreachable",
            severity: "warning",
            message:
              error instanceof Error
                ? error.message
                : `Loopback Chrome attach port ${String(targetAttachPort)} is unreachable.`,
          });
        }
      }

      const managedAvailable = doctor.executablePath !== null;
      for (const issue of doctor.issues) {
        switch (issue.code) {
          case "BROWSER_MISSING":
            diagnostics.push({
              code: "chromium_missing",
              severity: attachReachable ? "warning" : "error",
              message: issue.message,
            });
            break;
          case "MISSING_ZH_FONTS":
            diagnostics.push({
              code: "missing_cjk_fonts",
              severity: "warning",
              message: issue.message,
            });
            break;
          case "SANDBOX_HINT":
            diagnostics.push({
              code: "sandbox_restricted",
              severity: "warning",
              message: issue.message,
            });
            break;
          case "VERSION_CHECK_FAILED":
            diagnostics.push({
              code: "missing_shared_libs",
              severity: "warning",
              message: issue.message,
            });
            break;
          default: {
            const unreachable: never = issue.code;
            void unreachable;
          }
        }
      }

      const supportedModes: BrowserBackendMode[] = [];
      if (managedAvailable) {
        supportedModes.push("managed");
      }
      if (attachReachable || targetAttachPort === undefined) {
        supportedModes.push("attach");
      }
      const available = managedAvailable || attachReachable;
      const defaultMode: BrowserBackendMode = managedAvailable
        ? "managed"
        : (supportedModes[0] ?? "attach");
      const browserVersion =
        sanitizeVersionDisplay(doctor.version) ?? attachVersion;

      return {
        available,
        defaultMode,
        supportedModes,
        ...(browserVersion !== undefined ? { browserVersion } : {}),
        capabilities: {
          managed: managedAvailable,
          attach: true,
          headless: managedAvailable && shouldRunHeadless(env),
          persistentProfiles: managedAvailable,
          maxTabs: maxTotalTabs,
          maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
        },
        activeTabs: tabs.size,
        diagnostics,
      };
    },
  };
}
