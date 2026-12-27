#!/usr/bin/env node
/**
 * Build, push, and register `paperclip-foundry-runner` (:8088 Hosted Agent) in
 * an Azure Container Registry (ACR) and Microsoft Foundry Project.
 *
 * Usage:
 *   node packages/plugins/sandbox-providers/azure-foundry/scripts/deploy-foundry-runner.mjs \
 *     --acr <registry>.azurecr.io \
 *     --project-endpoint https://<account>.services.ai.azure.com/api/projects/<project> \
 *     [--agent-name paperclip-foundry-runner] \
 *     [--image-tag latest] \
 *     [--build-mode acr|docker] \
 *     [--cpu 2] \
 *     [--memory 4Gi] \
 *     [--launcher-secret <secret> | --launcher-secret-out <file>] \
 *     [--trust-foundry-headers false|true] \
 *     [--dry-run]
 *
 * Works identically for Serverless Foundry Managed MicroVMs AND customer
 * BYO AKS (KataVmIsolation) projects because the deployed container exposes the
 * universal :8088 Invocations protocol (`GET /readiness`, `POST /invocations`,
 * `WS /invocations_ws`).
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTAINER_DIR = path.resolve(__dirname, "..", "container");

export function parseDeployArgs(argv) {
  const args = {
    acr: process.env.AZURE_ACR_LOGIN_SERVER ?? "",
    projectEndpoint: process.env.AZURE_FOUNDRY_PROJECT_ENDPOINT ?? "",
    agentName: process.env.AZURE_FOUNDRY_HOSTED_AGENT_NAME ?? "paperclip-foundry-runner",
    imageTag: process.env.PAPERCLIP_FOUNDRY_IMAGE_TAG ?? "latest",
    buildMode: process.env.PAPERCLIP_FOUNDRY_BUILD_MODE ?? "acr",
    cpu: process.env.PAPERCLIP_FOUNDRY_CPU ?? "2",
    memory: process.env.PAPERCLIP_FOUNDRY_MEMORY ?? "4Gi",
    launcherSecret: process.env.PAPERCLIP_LAUNCHER_SECRET ?? "",
    launcherSecretOut: "",
    generatedLauncherSecret: false,
    trustFoundryHeaders: process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS ?? "false",
    installAgentClis: process.env.INSTALL_AGENT_CLIS ?? "1",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--acr":
        args.acr = next ?? "";
        i += 1;
        break;
      case "--project-endpoint":
        args.projectEndpoint = next ?? "";
        i += 1;
        break;
      case "--agent-name":
        args.agentName = next ?? args.agentName;
        i += 1;
        break;
      case "--image-tag":
        args.imageTag = next ?? args.imageTag;
        i += 1;
        break;
      case "--build-mode":
        args.buildMode = next ?? args.buildMode;
        i += 1;
        break;
      case "--cpu":
        args.cpu = next ?? args.cpu;
        i += 1;
        break;
      case "--memory":
        args.memory = next ?? args.memory;
        i += 1;
        break;
      case "--launcher-secret":
        args.launcherSecret = next ?? "";
        i += 1;
        break;
      case "--launcher-secret-out":
        args.launcherSecretOut = next ?? "";
        i += 1;
        break;
      case "--trust-foundry-headers":
        args.trustFoundryHeaders = next ?? "false";
        i += 1;
        break;
      case "--install-agent-clis":
        args.installAgentClis = next ?? "1";
        i += 1;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
      default:
        if (flag?.startsWith("--")) {
          throw new Error(`Unknown flag: ${flag}`);
        }
    }
  }

  if (!args.acr) throw new Error("Missing --acr <registry>.azurecr.io (or AZURE_ACR_LOGIN_SERVER).");
  if (!args.projectEndpoint) {
    throw new Error("Missing --project-endpoint https://<account>.services.ai.azure.com/api/projects/<project>.");
  }
  if (args.buildMode !== "acr" && args.buildMode !== "docker") {
    throw new Error(`Invalid --build-mode "${args.buildMode}"; expected "acr" or "docker".`);
  }

  // Ensure the deployed Hosted Agent and Paperclip environment always share a
  // known launcher secret instead of generating an unrecoverable throwaway secret.
  if (!args.launcherSecret.trim()) {
    if (args.dryRun) {
      args.launcherSecret = "<REQUIRED_AT_DEPLOY>";
    } else if (args.launcherSecretOut.trim()) {
      const secret = randomBytes(32).toString("hex");
      const outPath = path.resolve(args.launcherSecretOut.trim());
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${secret}\n`, { mode: 0o600, flag: "w" });
      fs.chmodSync(outPath, 0o600);
      args.launcherSecret = secret;
      args.launcherSecretOut = outPath;
      args.generatedLauncherSecret = true;
    } else {
      throw new Error(
        "Missing launcher secret: pass --launcher-secret <secret> (or PAPERCLIP_LAUNCHER_SECRET), or pass --launcher-secret-out <file> to generate a 256-bit secret and save it for Paperclip's launcherSecret setting.",
      );
    }
  }

  return args;
}

const RESERVED_FOUNDRY_ENV_PREFIXES = ["FOUNDRY_", "AGENT_"];
const SENSITIVE_ENV_KEY_PATTERN = /(?:SECRET|TOKEN|KEY|PASSWORD|SAS)/i;

export function assertNoReservedFoundryEnvPrefixes(envVars) {
  for (const key of Object.keys(envVars)) {
    const upper = key.toUpperCase();
    if (RESERVED_FOUNDRY_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      throw new Error(
        `Refusing reserved Foundry environment variable "${key}": Azure Foundry rejects keys starting with FOUNDRY_ or AGENT_. Prefix with PAPERCLIP_ or PC_ instead.`,
      );
    }
  }
}

export function buildHostedAgentVersionPayload(opts) {
  const imageRef = `${opts.acr.replace(/\/+$/, "")}/${opts.agentName}:${opts.imageTag}`;
  const trustFoundry = String(opts.trustFoundryHeaders ?? "false");
  const envVars = {
    PAPERCLIP_LAUNCHER_ADDR: "0.0.0.0:8088",
    PAPERCLIP_TRUST_FOUNDRY_HEADERS: trustFoundry,
  };
  if (opts.launcherSecret) {
    envVars.PAPERCLIP_LAUNCHER_SECRET = opts.launcherSecret;
  }
  assertNoReservedFoundryEnvPrefixes(envVars);

  return {
    imageRef,
    definition: {
      kind: "hosted",
      image: imageRef,
      cpu: String(opts.cpu),
      memory: String(opts.memory),
      container_protocol_versions: [
        { protocol: "invocations", version: "1.0.0" },
      ],
      environment_variables: envVars,
    },
  };
}

/**
 * Redacts sensitive environment variable values (such as PAPERCLIP_LAUNCHER_SECRET)
 * before printing a Hosted Agent registration payload during `--dry-run`.
 */
export function redactHostedAgentPayloadForDisplay(requestBody) {
  const envVars = requestBody?.definition?.environment_variables ?? {};
  const redactedEnv = {};
  for (const [key, value] of Object.entries(envVars)) {
    redactedEnv[key] = SENSITIVE_ENV_KEY_PATTERN.test(key) && value ? "[REDACTED]" : value;
  }
  return {
    ...requestBody,
    definition: {
      ...requestBody.definition,
      environment_variables: redactedEnv,
    },
  };
}

function runCmd(bin, cmdArgs, opts = {}) {
  const display = `${bin} ${cmdArgs.join(" ")}`;
  if (opts.dryRun) {
    console.log(`[dry-run] ${display}`);
    return "";
  }
  console.log(`> ${display}`);
  return execFileSync(bin, cmdArgs, {
    stdio: opts.capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
}

function printUsage() {
  console.log(`Deploy paperclip-foundry-runner (:8088) to Azure ACR + Microsoft Foundry Project

Options:
  --acr <registry>.azurecr.io          Azure Container Registry login server
  --project-endpoint <url>             Foundry Project endpoint (https://<acct>.services.ai.azure.com/api/projects/<proj>)
  --agent-name <name>                  Hosted Agent name (default: paperclip-foundry-runner)
  --image-tag <tag>                    Container image tag (default: latest)
  --build-mode acr|docker              Use 'az acr build' (remote linux/amd64, default) or local 'docker buildx'
  --cpu <cores>                        CPU allocation (default: 2)
  --memory <mem>                       Memory allocation (default: 4Gi)
  --launcher-secret <secret>           PAPERCLIP_LAUNCHER_SECRET for /invocations verification
  --launcher-secret-out <file>         Generate a 256-bit launcher secret and write it (mode 0600) to <file>
  --trust-foundry-headers true|false   Explicit opt-in for Foundry ingress header trust when no secret is used (default: false)
  --install-agent-clis 1|0             Bake Codex/Claude/ACPX/OpenCode CLIs into image (default: 1)
  --dry-run                            Print exact commands and redacted Foundry registration payload without executing`);
}

async function main() {
  const args = parseDeployArgs(process.argv.slice(2));
  const acrName = args.acr.replace(/\.azurecr\.io$/i, "");
  const { imageRef, definition } = buildHostedAgentVersionPayload(args);

  if (args.generatedLauncherSecret && args.launcherSecretOut && !args.dryRun) {
    console.log(
      `[notice] Generated a 256-bit PAPERCLIP_LAUNCHER_SECRET and saved it (mode 0600) to ${args.launcherSecretOut}. Paste its contents into Paperclip's Launcher Control Secret (launcherSecret) setting.`,
    );
  }

  console.log(`\n[1/2] Building linux/amd64 image ${imageRef} from ${CONTAINER_DIR}`);
  if (args.buildMode === "acr") {
    runCmd(
      "az",
      [
        "acr",
        "build",
        "--registry",
        acrName,
        "--platform",
        "linux/amd64",
        "--image",
        `${args.agentName}:${args.imageTag}`,
        "--build-arg",
        `INSTALL_AGENT_CLIS=${args.installAgentClis}`,
        CONTAINER_DIR,
      ],
      { dryRun: args.dryRun },
    );
  } else {
    runCmd("az", ["acr", "login", "--name", acrName], { dryRun: args.dryRun });
    runCmd(
      "docker",
      [
        "buildx",
        "build",
        "--platform",
        "linux/amd64",
        "--build-arg",
        `INSTALL_AGENT_CLIS=${args.installAgentClis}`,
        "-t",
        imageRef,
        "--push",
        CONTAINER_DIR,
      ],
      { dryRun: args.dryRun },
    );
  }

  const baseEndpoint = args.projectEndpoint.replace(/\/+$/, "");
  const encodedAgent = encodeURIComponent(args.agentName);
  const registerUrl = `${baseEndpoint}/agents/${encodedAgent}/versions?api-version=v1`;
  const patchAgentUrl = `${baseEndpoint}/agents/${encodedAgent}?api-version=v1`;
  const requestBody = {
    description: "Paperclip Layer-1 Runner execution host (:8088 Invocations, persistent /home/session, async Blob snapshots)",
    definition,
  };

  console.log(`\n[2/3] Registering Hosted Agent version at ${registerUrl}`);
  if (args.dryRun) {
    console.log("[dry-run] POST", registerUrl);
    console.log(JSON.stringify(redactHostedAgentPayloadForDisplay(requestBody), null, 2));
    console.log("[dry-run] Poll GET", `${baseEndpoint}/agents/${encodedAgent}/versions/<version>?api-version=v1 until status === "active"`);
    console.log("[dry-run] PATCH", patchAgentUrl, JSON.stringify({ agent_endpoint: { protocols: ["invocations"] } }));
    return;
  }

  const token = runCmd(
    "az",
    ["account", "get-access-token", "--resource", "https://ai.azure.com", "--query", "accessToken", "-o", "tsv"],
    { capture: true },
  ).trim();

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  const response = await fetch(registerUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(requestBody),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Foundry Hosted Agent registration failed (HTTP ${response.status}): ${text}`);
  }

  const created = JSON.parse(text);
  const version = created?.version ?? created?.id;
  console.log(`Created Hosted Agent version: ${version}`);

  if (version) {
    console.log(`\n[3/3] Waiting for Hosted Agent version ${version} to become active and enabling invocations endpoint...`);
    const versionUrl = `${baseEndpoint}/agents/${encodedAgent}/versions/${encodeURIComponent(String(version))}?api-version=v1`;
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const pollResp = await fetch(versionUrl, { headers: authHeaders });
      if (pollResp.ok) {
        const pollJson = await pollResp.json();
        const status = String(pollJson?.status ?? "").toLowerCase();
        if (status === "active" || status === "ready") {
          console.log(`Hosted Agent version ${version} is active.`);
          break;
        }
        if (status === "failed" || status === "error") {
          throw new Error(`Hosted Agent version ${version} failed activation: ${JSON.stringify(pollJson)}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  const patchResp = await fetch(patchAgentUrl, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({
      agent_endpoint: {
        protocols: ["invocations"],
      },
    }),
  });
  if (!patchResp.ok) {
    const patchText = await patchResp.text().catch(() => "");
    console.warn(`Warning: PATCH agent_endpoint returned HTTP ${patchResp.status}: ${patchText}`);
  } else {
    console.log("Enabled invocations protocol on agent_endpoint successfully.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
