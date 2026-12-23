import { existsSync, readFileSync } from "node:fs";
import { load } from "js-yaml";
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
  networkPolicy: { enabled: boolean };
  database: { caSecret: { name: string; key: string } };
};
const values = load(read("values.yaml")) as Values;

// The chart is rendered by Helm, which CI does not run; these checks read the
// templates and the defaults. `helm lint` and `helm template` were run by hand.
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

  it("ships an optional NetworkPolicy template and image digest support", () => {
    expect(existsSync("charts/yuyu/templates/networkpolicy.yaml")).toBe(true);
    expect(values.networkPolicy.enabled).toBe(false);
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
});
