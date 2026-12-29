import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { load, loadAll } from "js-yaml";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(`charts/yuyu/${file}`, "utf8");
const deployment = read("templates/deployment.yaml");
const job = read("templates/migration-job.yaml");
const ingress = read("templates/ingress.yaml");

type Values = {
  automountServiceAccountToken: boolean;
  serviceAccount: { create: boolean };
  readOnlyRootFilesystem: { enabled: boolean; writablePaths: Array<{ mountPath: string }> };
  ingress: { hosts: Array<{ host: string }>; tls: unknown[]; tlsTerminatedUpstream: boolean };
  uvThreadpoolSize: string;
  image: { digest: string };
  migration: {
    secretKeys: string[];
    envFromSecret: boolean;
    ttlSecondsAfterFinished: number | null;
    resources: { limits: Record<string, string> };
    podSecurityContext: { runAsNonRoot: boolean; runAsUser: number };
    readOnlyRootFilesystem: { enabled: boolean; writablePaths: Array<{ mountPath: string }> };
    serviceAccount: { create: boolean; name: string };
  };
  networkPolicy: {
    enabled: boolean;
    ingress: { from: unknown[]; allowAllSources: boolean };
    egress: {
      allowDns: boolean;
      dnsTo: unknown[];
      backingServices: { to: unknown[]; allowAnyDestination: boolean; ports: number[] };
      public: { enabled: boolean; cidr: string; except: string[]; ports: number[] };
      rules: unknown[];
    };
    migrationEgress: { ports: number[]; rules: unknown[] };
  };
  database: { caSecret: { name: string; key: string } };
};
const values = load(read("values.yaml")) as Values;

// Most checks read the templates and the defaults. The "rendered" block at the
// end runs `helm template`. Without Helm it is skipped on a developer machine
// and fails in CI (GitHub's ubuntu runners have Helm).
describe("Helm chart hardening", () => {
  it("mounts no Kubernetes API token in application or migration pods", () => {
    expect(values.automountServiceAccountToken).toBe(false);
    expect(deployment).toMatch(/automountServiceAccountToken: \{\{ \.Values\.automountServiceAccountToken \}\}/);
    expect(job).toMatch(/automountServiceAccountToken: \{\{ \.Values\.automountServiceAccountToken \}\}/);
    expect(values.serviceAccount.create).toBe(true);
  });

  it("runs the application with a read-only root filesystem and writable emptyDir paths", () => {
    expect(values.readOnlyRootFilesystem.enabled).toBe(true);
    expect(values.readOnlyRootFilesystem.writablePaths.map((entry) => entry.mountPath).sort()).toEqual(["/app/.next/cache", "/tmp"]);
    expect(deployment).toMatch(/readOnlyRootFilesystem" \.Values\.readOnlyRootFilesystem\.enabled/);
    expect(deployment).toMatch(/emptyDir/);
  });

  it("gives the migration Job its own labels, only the keys it needs, limits and a TTL", () => {
    expect(job).not.toMatch(/include "yuyu\.selectorLabels"/);
    expect(job).toMatch(/include "yuyu\.migrationSelectorLabels"/);
    expect(values.migration.secretKeys).toEqual(["DATABASE_URL"]);
    expect(values.migration.envFromSecret).toBe(false);
    expect(values.migration.ttlSecondsAfterFinished).toBeGreaterThan(0);
    expect(values.migration.resources.limits.memory).toBeTruthy();
    expect(values.migration.podSecurityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
  });

  it("runs the migration Job read-only under its own ServiceAccount", () => {
    expect(values.migration.readOnlyRootFilesystem.enabled).toBe(true);
    expect(values.migration.readOnlyRootFilesystem.writablePaths.map((entry) => entry.mountPath).sort()).toEqual(["/home/node", "/tmp"]);
    expect(job).toMatch(/"readOnlyRootFilesystem" \(eq \$readOnly\.enabled true\)/);
    expect(values.migration.serviceAccount).toEqual({ create: true, name: "" });
    expect(job).toMatch(/serviceAccountName: \{\{ include "yuyu\.migrationServiceAccountName" \. \}\}/);
    const account = read("templates/migration-serviceaccount.yaml");
    expect(account).toMatch(/"helm\.sh\/hook": pre-install,pre-upgrade/);
    expect(account).toMatch(/automountServiceAccountToken: false/);
  });

  it("ships a NetworkPolicy that is on by default, and image digest support", () => {
    expect(existsSync("charts/yuyu/templates/networkpolicy.yaml")).toBe(true);
    expect(values.networkPolicy.enabled).toBe(true);
    expect(values.image.digest).toBe("");
    expect(read("templates/_helpers.tpl")).toMatch(/sha256:\[a-f0-9\]\{64\}/);
  });

  it("refuses an Ingress without TLS unless TLS ends upstream, and uses a placeholder host", () => {
    expect(ingress).toMatch(/if and \(not \.Values\.ingress\.tls\) \(not \.Values\.ingress\.tlsTerminatedUpstream\)/);
    expect(ingress).toMatch(/\{\{- fail /);
    expect(values.ingress.tlsTerminatedUpstream).toBe(false);
    expect(values.ingress.hosts.map((entry) => entry.host)).toEqual(["events.example.com"]);
  });

  it("sets the libuv thread pool and documents the client-address header and the database pool", () => {
    expect(values.uvThreadpoolSize).toBe("16");
    expect(deployment).toMatch(/name: UV_THREADPOOL_SIZE/);
    const text = read("values.yaml");
    expect(text).toMatch(/TRUSTED_PROXY_IP_HEADER/);
    expect(text).toMatch(/connection_limit/);
  });

  it("can mount a database CA bundle into the application pods and the migration Job", () => {
    expect(values.database.caSecret).toEqual({ name: "", key: "ca.pem" });
    for (const template of [deployment, job]) {
      expect(template).toMatch(/include "yuyu\.databaseCaMount"/);
      expect(template).toMatch(/include "yuyu\.databaseCaVolume"/);
    }
    expect(read("templates/_helpers.tpl")).toMatch(/mountPath: \/etc\/yuyu\/db-ca/);
  });

  it("makes the operator state the ingress sources and the backing services", () => {
    const policy = read("templates/networkpolicy.yaml");
    const { ingress, egress, migrationEgress } = values.networkPolicy;
    // Nothing is open by default: no sources, no opt-out, and a render failure for each.
    expect(ingress).toEqual({ from: [], allowAllSources: false });
    expect(egress.backingServices).toEqual({ to: [], allowAnyDestination: false, ports: [5432, 6379] });
    expect(policy).toMatch(/if and \(not \$ingress\.from\) \(not \$ingress\.allowAllSources\) \}\}\n\{\{- fail /);
    expect(policy).toMatch(/if and \(not \$backing\.to\) \(not \$backing\.allowAnyDestination\) \}\}\n\{\{- fail /);
    // Public egress leaves out private, carrier-grade NAT and link-local (metadata) ranges.
    expect(egress.public.enabled).toBe(true);
    expect(egress.public.cidr).toBe("0.0.0.0/0");
    expect(egress.public.except).toEqual(["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "240.0.0.0/4"]);
    expect(egress.public.ports).toEqual([443, 8443, 465, 587]);
    expect(egress.rules).toEqual([]);
    expect(migrationEgress).toEqual({ ports: [5432], rules: [] });
    const text = read("values.yaml");
    expect(text).toMatch(/kubernetes\.io\/metadata\.name: ingress-nginx/);
    expect(text).toMatch(/kubernetes\.io\/metadata\.name: traefik/);
    expect(text).toMatch(/k3s/);
    // Every switch and peer list goes through the type checks, enabled or not.
    expect(policy.startsWith('{{- include "yuyu.networkPolicyValidate" . }}')).toBe(true);
  });
});

type Peer = Record<string, unknown>;
type Port = { protocol: string; port: number | string };
type Policy = {
  kind: string;
  metadata: { name: string };
  spec: {
    policyTypes: string[];
    ingress?: Array<{ from?: Peer[]; ports: Port[] }>;
    egress?: Array<{ to?: Peer[]; ports: Port[] }>;
  };
};

const helmAvailable = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;

function helmTemplate(...args: string[]) {
  const result = spawnSync("helm", ["template", "yuyu", "charts/yuyu", ...args], { encoding: "utf8" });
  const documents = result.status === 0 ? (loadAll(result.stdout).filter(Boolean) as Policy[]) : [];
  return {
    status: result.status,
    stderr: result.stderr,
    documents,
    policies: documents.filter((document) => document.kind === "NetworkPolicy"),
  };
}

const ciValues = (name: string) => ["--values", `charts/yuyu/ci/${name}-values.yaml`];
const tcp = (ports: Port[]) => ports.filter((port) => port.protocol === "TCP").map((port) => port.port);

const inCi = Boolean(process.env.CI);

describe.runIf(!helmAvailable && inCi)("Helm chart network policy (Helm missing in CI)", () => {
  it("has Helm available, so the rendered checks are not skipped silently", () => {
    expect.fail("helm is not installed on this CI runner; install it so the chart can be rendered");
  });
});

describe.skipIf(!helmAvailable)("Helm chart network policy (rendered)", () => {
  it("does not render with the defaults alone", () => {
    const rendered = helmTemplate();
    expect(rendered.status).not.toBe(0);
    expect(rendered.stderr).toMatch(/networkPolicy\.ingress\.from is empty/);
    expect(rendered.stderr).toMatch(/allowAllSources=true/);
  });

  it("needs the backing services too, and refuses a list together with its opt-out", () => {
    const ingressOnly = helmTemplate("--set", "networkPolicy.ingress.allowAllSources=true");
    expect(ingressOnly.status).not.toBe(0);
    expect(ingressOnly.stderr).toMatch(/networkPolicy\.egress\.backingServices\.to is empty/);

    const both = helmTemplate(...ciValues("network-policy"), "--set", "networkPolicy.ingress.allowAllSources=true");
    expect(both.status).not.toBe(0);
    expect(both.stderr).toMatch(/networkPolicy\.ingress\.from and networkPolicy\.ingress\.allowAllSources=true are both set/);

    const backingBoth = helmTemplate(...ciValues("network-policy"), "--set", "networkPolicy.egress.backingServices.allowAnyDestination=true");
    expect(backingBoth.status).not.toBe(0);
    expect(backingBoth.stderr).toMatch(/backingServices\.to and networkPolicy\.egress\.backingServices\.allowAnyDestination=true are both set/);
  });

  it("refuses a switch that is not a real boolean, so a quoted false never opens a rule", () => {
    const switches = [
      "networkPolicy.enabled",
      "networkPolicy.ingress.allowAllSources",
      "networkPolicy.egress.allowDns",
      "networkPolicy.egress.backingServices.allowAnyDestination",
      "networkPolicy.egress.public.enabled",
    ];
    for (const name of switches) {
      for (const text of ["false", "no", "true"]) {
        const rendered = helmTemplate(...ciValues("network-policy"), "--set-string", `${name}=${text}`);
        expect(rendered.status, `${name}="${text}"`).not.toBe(0);
        expect(rendered.stderr).toContain(`${name} must be true or false`);
      }
    }
    // Also with the policy switched off, and with nothing else stated.
    const quotedOptOut = helmTemplate("--set-string", "networkPolicy.ingress.allowAllSources=false");
    expect(quotedOptOut.status).not.toBe(0);
    expect(quotedOptOut.stderr).toMatch(/allowAllSources must be true or false/);
    const disabled = helmTemplate("--set", "networkPolicy.enabled=false", "--set-string", "networkPolicy.egress.backingServices.allowAnyDestination=no");
    expect(disabled.status).not.toBe(0);
  });

  it("refuses peer lists that are missing, not lists, or hold entries that are not peers", () => {
    const backing = ["--set", "networkPolicy.egress.backingServices.allowAnyDestination=true"];
    const from = (json: string) => helmTemplate(...backing, "--set-json", `networkPolicy.ingress.from=${json}`);

    for (const json of ["null", "[]"]) {
      const rendered = from(json);
      expect(rendered.status, json).not.toBe(0);
      expect(rendered.stderr).toMatch(/networkPolicy\.ingress\.from is empty/);
    }
    const noIngress = helmTemplate(...backing, "--set-json", "networkPolicy.ingress=null");
    expect(noIngress.status).not.toBe(0);
    expect(noIngress.stderr).toMatch(/networkPolicy\.ingress\.from is empty/);

    for (const json of ["[{}]", '[{"podSelector":null}]', '[{"ports":[]}]']) {
      const rendered = from(json);
      expect(rendered.status, json).not.toBe(0);
      expect(rendered.stderr).toMatch(/networkPolicy\.ingress\.from\[0\] sets none of podSelector, namespaceSelector or ipBlock/);
    }
    const nullEntry = from("[null]");
    expect(nullEntry.status).not.toBe(0);
    expect(nullEntry.stderr).toMatch(/networkPolicy\.ingress\.from\[0\] must be a NetworkPolicyPeer/);
    for (const json of ['"x"', '{"podSelector":{}}']) {
      const rendered = from(json);
      expect(rendered.status, json).not.toBe(0);
      expect(rendered.stderr).toMatch(/networkPolicy\.ingress\.from must be a list/);
    }
    // A second entry is checked too, and an empty selector is a real peer.
    const second = from('[{"podSelector":{}},{}]');
    expect(second.status).not.toBe(0);
    expect(second.stderr).toMatch(/from\[1\] sets none/);
    expect(from('[{"podSelector":{}}]').status).toBe(0);

    // The same check guards the other two peer lists.
    for (const name of ["networkPolicy.egress.backingServices.to", "networkPolicy.egress.dnsTo"]) {
      const rendered = helmTemplate(...ciValues("network-policy"), "--set-json", `${name}=[{}]`);
      expect(rendered.status, name).not.toBe(0);
      expect(rendered.stderr).toContain(`${name}[0] sets none of podSelector, namespaceSelector or ipBlock`);
    }
  });

  it("limits ingress to the stated sources and egress to DNS, the stated peers and public addresses", () => {
    const rendered = helmTemplate(...ciValues("network-policy"));
    expect(rendered.status).toBe(0);
    const app = rendered.policies.find((policy) => policy.metadata.name === "yuyu-yuyu");
    const migrate = rendered.policies.find((policy) => policy.metadata.name === "yuyu-yuyu-migrate");
    expect(app?.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(app?.spec.ingress).toHaveLength(1);
    expect(app?.spec.ingress?.[0].ports).toEqual([{ protocol: "TCP", port: "http" }]);
    expect(app?.spec.ingress?.[0].from).toEqual([
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } },
        podSelector: { matchLabels: { "app.kubernetes.io/name": "ingress-nginx", "app.kubernetes.io/component": "controller" } },
      },
    ]);

    const [dns, backing, open, ...rest] = app?.spec.egress ?? [];
    expect(rest).toEqual([]);
    expect(dns.ports.map((port) => port.port)).toEqual([53, 53]);
    expect(tcp(backing.ports)).toEqual([5432, 6379]);
    expect(backing.to).toEqual([{ ipBlock: { cidr: "10.20.0.0/24" } }]);
    expect(tcp(open.ports)).toEqual([443, 8443, 465, 587]);
    expect(open.to).toEqual([
      { ipBlock: { cidr: "0.0.0.0/0", except: ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "240.0.0.0/4"] } },
    ]);
    // Every egress rule except DNS names its destinations.
    for (const rule of [backing, open]) expect(rule.to?.length).toBeGreaterThan(0);

    // The migration Job: no ingress, DNS and the database only.
    expect(migrate?.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(migrate?.spec.ingress).toBeUndefined();
    expect(migrate?.spec.egress).toHaveLength(2);
    expect(tcp(migrate?.spec.egress?.[1].ports ?? [])).toEqual([5432]);
    expect(migrate?.spec.egress?.[1].to).toEqual([{ ipBlock: { cidr: "10.20.0.0/24" } }]);
  });

  it("renders the explicit opt-outs without peers", () => {
    const rendered = helmTemplate(...ciValues("network-policy-opt-out"));
    expect(rendered.status).toBe(0);
    const app = rendered.policies.find((policy) => policy.metadata.name === "yuyu-yuyu");
    expect(app?.spec.ingress).toEqual([{ ports: [{ protocol: "TCP", port: "http" }] }]);
    expect(app?.spec.egress?.[1].to).toBeUndefined();
    // The public rule keeps its exclusions.
    expect(app?.spec.egress?.[2].to?.[0]).toMatchObject({ ipBlock: { except: expect.arrayContaining(["169.254.0.0/16"]) } });
  });

  it("renders the migration Job read-only under a hook ServiceAccount created before it", () => {
    const rendered = helmTemplate(...ciValues("network-policy"));
    expect(rendered.status, rendered.stderr).toBe(0);
    type Hooked = { kind: string; metadata: { name: string; annotations?: Record<string, string> }; automountServiceAccountToken?: boolean; spec?: { template: { spec: { serviceAccountName: string; automountServiceAccountToken: boolean; containers: Array<{ securityContext: Record<string, unknown>; volumeMounts: Array<{ mountPath: string }> }>; volumes: Array<{ emptyDir?: unknown }> } } } };
    const documents = rendered.documents as unknown as Hooked[];
    const account = documents.find((document) => document.kind === "ServiceAccount" && document.metadata.name === "yuyu-yuyu-migrate");
    const migration = documents.find((document) => document.kind === "Job");
    expect(account?.automountServiceAccountToken).toBe(false);
    expect(Number(account?.metadata.annotations?.["helm.sh/hook-weight"])).toBeLessThan(Number(migration?.metadata.annotations?.["helm.sh/hook-weight"]));
    expect(account?.metadata.annotations?.["helm.sh/hook"]).toBe(migration?.metadata.annotations?.["helm.sh/hook"]);
    const pod = migration?.spec?.template.spec;
    expect(pod?.serviceAccountName).toBe("yuyu-yuyu-migrate");
    expect(pod?.automountServiceAccountToken).toBe(false);
    expect(pod?.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
    expect(pod?.containers[0].volumeMounts.map((mount) => mount.mountPath).sort()).toEqual(["/home/node", "/tmp"]);
    expect(pod?.volumes.every((volume) => volume.emptyDir)).toBe(true);

    // The opt-outs: the namespace's default account, and a writable root.
    const optOut = helmTemplate(...ciValues("network-policy"), "--set", "migration.serviceAccount.create=false", "--set", "migration.readOnlyRootFilesystem.enabled=false");
    expect(optOut.status, optOut.stderr).toBe(0);
    const optOutDocuments = optOut.documents as unknown as Hooked[];
    expect(optOutDocuments.some((document) => document.kind === "ServiceAccount" && document.metadata.name === "yuyu-yuyu-migrate")).toBe(false);
    const optOutPod = optOutDocuments.find((document) => document.kind === "Job")?.spec?.template.spec;
    expect(optOutPod?.serviceAccountName).toBe("default");
    expect(optOutPod?.containers[0].securityContext.readOnlyRootFilesystem).toBe(false);
  });

  it("creates no policy when disabled, and adds extra rules and DNS peers when given", () => {
    const disabled = helmTemplate(...ciValues("network-policy-disabled"));
    expect(disabled.status).toBe(0);
    expect(disabled.policies).toEqual([]);
    expect(disabled.documents.some((document) => document.kind === "Deployment")).toBe(true);

    const extended = helmTemplate(
      ...ciValues("network-policy"),
      "--set-json",
      'networkPolicy.egress.rules=[{"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"minio"}}}],"ports":[{"protocol":"TCP","port":9000}]}]',
      "--set-json",
      'networkPolicy.egress.dnsTo=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"kube-system"}}}]',
      "--set",
      "networkPolicy.egress.public.enabled=false",
    );
    expect(extended.status).toBe(0);
    const egress = extended.policies.find((policy) => policy.metadata.name === "yuyu-yuyu")?.spec.egress ?? [];
    expect(egress).toHaveLength(3);
    expect(egress[0].to).toEqual([{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }]);
    expect(tcp(egress[2].ports)).toEqual([9000]);
    expect(egress.some((rule) => rule.to?.some((peer) => "ipBlock" in peer && (peer.ipBlock as { cidr: string }).cidr === "0.0.0.0/0"))).toBe(false);
  });
});
