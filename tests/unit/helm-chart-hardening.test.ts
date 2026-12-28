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
// end runs `helm template` and is skipped where Helm is not installed (GitHub's
// ubuntu runners have it).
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
    expect(egress.public.except).toEqual(["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]);
    expect(egress.public.ports).toEqual([443, 8443, 465, 587]);
    expect(egress.rules).toEqual([]);
    expect(migrationEgress).toEqual({ ports: [5432], rules: [] });
    const text = read("values.yaml");
    expect(text).toMatch(/kubernetes\.io\/metadata\.name: ingress-nginx/);
    expect(text).toMatch(/kubernetes\.io\/metadata\.name: traefik/);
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
    expect(both.stderr).toMatch(/both set/);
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
      { ipBlock: { cidr: "0.0.0.0/0", except: ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"] } },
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
