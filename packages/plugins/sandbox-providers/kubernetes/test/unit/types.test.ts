import { describe, it, expect } from "vitest";
import { kubernetesProviderConfigSchema, parseKubernetesProviderConfig } from "../../src/types.js";

describe("kubernetesProviderConfigSchema", () => {
  it("accepts inCluster=true with no kubeconfig", () => {
    const parsed = parseKubernetesProviderConfig({ inCluster: true });
    expect(parsed.inCluster).toBe(true);
    expect(parsed.namespacePrefix).toBe("paperclip-");
    expect(parsed.imageAllowList).toEqual([]);
    expect(parsed.egressMode).toBe("standard");
    expect(parsed.jobTtlSecondsAfterFinished).toBe(900);
  });

  it("accepts inline kubeconfig", () => {
    const parsed = parseKubernetesProviderConfig({
      inCluster: false,
      kubeconfig: "apiVersion: v1\nkind: Config\n",
    });
    expect(parsed.kubeconfig).toContain("apiVersion");
  });

  it("rejects when neither inCluster nor any kubeconfig source is set", () => {
    expect(() => parseKubernetesProviderConfig({ inCluster: false })).toThrow(
      /requires one of `inCluster` or `kubeconfig`/,
    );
  });

  it("rejects invalid companySlug", () => {
    expect(() =>
      parseKubernetesProviderConfig({ inCluster: true, companySlug: "INVALID UPPER" }),
    ).toThrow();
  });

  it("rejects egressAllowCidrs entries that are not valid CIDR", () => {
    expect(() =>
      parseKubernetesProviderConfig({ inCluster: true, egressAllowCidrs: ["not-a-cidr"] }),
    ).toThrow(/CIDR/i);
  });
});

describe("kubernetesProviderConfigSchema blank optional strings and imageRegistry", () => {
  it("treats blank namespacePrefix and companySlug as unset", () => {
    const parsed = parseKubernetesProviderConfig({ inCluster: true, namespacePrefix: "", companySlug: "  " });
    expect(parsed.namespacePrefix).toBe("paperclip-");
    expect(parsed.companySlug).toBeUndefined();
  });

  it("names the field when namespacePrefix or companySlug is invalid", () => {
    expect(() => parseKubernetesProviderConfig({ inCluster: true, namespacePrefix: "Bad_Prefix" })).toThrow(/namespacePrefix must match/);
    expect(() => parseKubernetesProviderConfig({ inCluster: true, companySlug: "Bad Slug" })).toThrow(/companySlug must match/);
  });

  it.each(["ghcr.io/org", "ghcr.io:443/org", "registry.example.com:5000/team/sub", "localhost:5000", "ghcr.io/my_org/x-y.z"])(
    "accepts registry path %s",
    (imageRegistry) => {
      expect(parseKubernetesProviderConfig({ inCluster: true, imageRegistry }).imageRegistry).toBe(imageRegistry);
    },
  );

  it("treats blank imageRegistry as unset", () => {
    expect(parseKubernetesProviderConfig({ inCluster: true, imageRegistry: "" }).imageRegistry).toBeUndefined();
  });

  it.each(["https://ghcr.io/org", "ghcr.io/org/", "ghcr.io//org", "ghcr.io/org name", "/org", "ghcr.io/MyOrg", "ghcr.io/a..b", "ghcr.io/a._b"])(
    "rejects %s with a field-named message",
    (imageRegistry) => {
      expect(() => parseKubernetesProviderConfig({ inCluster: true, imageRegistry })).toThrow(/imageRegistry must be a registry path/);
    },
  );
});
