import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { IsolationMode } from "./schema.ts";

export interface SnaptestConfigData {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly maxConcurrency: number;
  readonly defaultIsolation: IsolationMode;
  readonly defaultTimeoutMs: number;
  readonly firecrackerBin: string;
  readonly firecrackerKernelPath: string;
  readonly firecrackerRootfsPath: string;
  readonly s3Endpoint: string;
  readonly s3Bucket: string;
}

export class SnaptestConfig extends Context.Service<
  SnaptestConfig,
  SnaptestConfigData
>()("SnaptestConfig") {}

const REPO_FC_DIR = Path.resolve(import.meta.dir, "..", ".snaptest", "firecracker");

const resolveDefaultFcBin = (): string => {
  const local = Path.join(REPO_FC_DIR, "bin", "firecracker");
  if (Fs.existsSync(local)) return local;
  return "firecracker";
};

const resolveDefaultFcKernel = (): string => {
  const local = Path.join(REPO_FC_DIR, "images", "vmlinux");
  return Fs.existsSync(local) ? local : "";
};

const resolveDefaultFcRootfs = (): string => {
  const local = Path.join(REPO_FC_DIR, "images", "rootfs.ext4");
  return Fs.existsSync(local) ? local : "";
};

export const defaultSnaptestConfig = (
  overrides?: Partial<SnaptestConfigData>,
): SnaptestConfigData => {
  const dataDir =
    overrides?.dataDir ??
    process.env.SNAPTEST_DATA_DIR ??
    Path.join(Os.tmpdir(), "snaptest-data");

  const rawIso =
    overrides?.defaultIsolation ??
    (process.env.SNAPTEST_ISOLATION as IsolationMode | undefined) ??
    "process";

  return {
    host: overrides?.host ?? process.env.SNAPTEST_HOST ?? "127.0.0.1",
    port:
      overrides?.port ??
      Number(process.env.SNAPTEST_PORT ?? "8787"),
    dataDir,
    maxConcurrency:
      overrides?.maxConcurrency ??
      Number(process.env.SNAPTEST_MAX_CONCURRENCY ?? String(Math.max(2, Os.cpus().length))),
    defaultIsolation: rawIso,
    defaultTimeoutMs:
      overrides?.defaultTimeoutMs ??
      Number(process.env.SNAPTEST_TIMEOUT_MS ?? "60000"),
    firecrackerBin:
      overrides?.firecrackerBin ??
      process.env.SNAPTEST_FIRECRACKER_BIN ??
      resolveDefaultFcBin(),
    firecrackerKernelPath:
      overrides?.firecrackerKernelPath ??
      process.env.SNAPTEST_FIRECRACKER_KERNEL ??
      resolveDefaultFcKernel(),
    firecrackerRootfsPath:
      overrides?.firecrackerRootfsPath ??
      process.env.SNAPTEST_FIRECRACKER_ROOTFS ??
      resolveDefaultFcRootfs(),
    s3Endpoint: overrides?.s3Endpoint ?? process.env.SNAPTEST_S3_ENDPOINT ?? "",
    s3Bucket: overrides?.s3Bucket ?? process.env.SNAPTEST_S3_BUCKET ?? "",
  };
};

export const makeSnaptestConfigLayer = (
  overrides?: Partial<SnaptestConfigData>,
) => Layer.succeed(SnaptestConfig, defaultSnaptestConfig(overrides));

export const isFirecrackerAvailable = (cfg: SnaptestConfigData): boolean => {
  const hasBin = Fs.existsSync(cfg.firecrackerBin) || Boolean(Bun.which(cfg.firecrackerBin));
  return Boolean(
    Fs.existsSync("/dev/kvm") &&
      hasBin &&
      cfg.firecrackerKernelPath &&
      Fs.existsSync(cfg.firecrackerKernelPath) &&
      cfg.firecrackerRootfsPath &&
      Fs.existsSync(cfg.firecrackerRootfsPath),
  );
};
