import * as pulumi from "@pulumi/pulumi";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const nebulaVersion = "1.12.0";

const certDigests: Record<string, string> = {
  "darwin-arm64": "f4687e46fa5215a69be40089a26e9f2c33ddcee544e580a49d7585143a1d5b72",
  "darwin-x64": "f4687e46fa5215a69be40089a26e9f2c33ddcee544e580a49d7585143a1d5b72",
  "linux-x64": "1def0b8f637e0012bba6bb4478e857cb65ae060c04de7ea4247670a8ed17cdd6",
};

interface SigningInputs {
  binary: string;
  certName: string;
  network: string;
  duration: string;
}

export interface CaInputs extends SigningInputs {}

export interface LeafInputs extends SigningInputs {
  group: string;
  renewal: number;
  unsafeNetworks?: string;
  publicKey?: string;
  caCertificate: string;
  caPrivateKey: string;
}

interface IdentityOutputs {
  certificate: string;
  privateKey: string;
  fingerprint: string;
}

type Inputs<T> = { [K in keyof T]: pulumi.Input<T[K]> };

function issue(inputs: CaInputs | LeafInputs): IdentityOutputs {
  const dir = mkdtempSync(join(tmpdir(), "nebula-cert-"));
  try {
    const binary = realpathSync(inputs.binary);
    const copy = join(dir, "nebula-cert");
    const bytes = readFileSync(binary);
    if (createHash("sha256").update(bytes).digest("hex") !== certDigests[`${process.platform}-${process.arch}`]) {
      throw new Error(`Expected a checksum-verified nebula-cert ${nebulaVersion} for this platform`);
    }
    writeFileSync(copy, bytes, { mode: 0o700 });
    const run = (args: string[]): string => {
      try {
        return execFileSync(copy, args, { cwd: dir, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        throw new Error(`nebula-cert ${args[0]} failed`);
      }
    };
    const args = [
      "-name", inputs.certName, "-networks", inputs.network, "-duration", inputs.duration,
      "-version", "2", "-out-crt", "identity.crt",
    ];
    const publicKey = "publicKey" in inputs ? inputs.publicKey : undefined;
    if (publicKey) {
      writeFileSync(join(dir, "identity.pub"), publicKey, { mode: 0o600 });
      args.push("-in-pub", "identity.pub");
    } else {
      args.push("-out-key", "identity.key");
    }
    if ("caCertificate" in inputs) {
      writeFileSync(join(dir, "ca.crt"), inputs.caCertificate, { mode: 0o600 });
      writeFileSync(join(dir, "ca.key"), inputs.caPrivateKey, { mode: 0o600 });
      run(["sign", ...args, "-groups", inputs.group,
        ...(inputs.unsafeNetworks ? ["-unsafe-networks", inputs.unsafeNetworks] : [])]);
      run(["verify", "-ca", "ca.crt", "-crt", "identity.crt"]);
    } else {
      run(["ca", ...args]);
    }
    const [{ fingerprint }] = JSON.parse(run(["print", "-json", "-path", "identity.crt"])) as [{ fingerprint?: string }];
    if (!fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error("Invalid Nebula certificate fingerprint");
    return {
      certificate: readFileSync(join(dir, "identity.crt"), "utf8"),
      privateKey: publicKey ? "" : readFileSync(join(dir, "identity.key"), "utf8"),
      fingerprint,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export class NebulaIdentityProvider<T extends CaInputs | LeafInputs> implements pulumi.dynamic.ResourceProvider {
  async create(inputs: T): Promise<pulumi.dynamic.CreateResult<T & IdentityOutputs>> {
    const identity = issue(inputs);
    return { id: identity.fingerprint, outs: { ...inputs, ...identity } };
  }

  async diff(_id: string, previous: T, next: T): Promise<pulumi.dynamic.DiffResult> {
    const keys = ["certName", "network", "duration", "group", "renewal", "unsafeNetworks", "publicKey", "caCertificate", "caPrivateKey"];
    const replaces = keys.filter(key => {
      return next[key as keyof T] !== previous[key as keyof T];
    });
    return { changes: previous.binary !== next.binary || replaces.length > 0, replaces };
  }

  async update(_id: string, previous: T & IdentityOutputs, next: T): Promise<pulumi.dynamic.UpdateResult<T & IdentityOutputs>> {
    return { outs: Object.assign({}, previous, { binary: next.binary }) };
  }

  async read(id: string, props: T & IdentityOutputs): Promise<pulumi.dynamic.ReadResult<T & IdentityOutputs>> {
    return { id, props };
  }
}

export class NebulaCa extends pulumi.dynamic.Resource {
  public readonly certificate!: pulumi.Output<string>;
  public readonly privateKey!: pulumi.Output<string>;
  public readonly fingerprint!: pulumi.Output<string>;

  constructor(name: string, args: Inputs<CaInputs>, opts?: pulumi.CustomResourceOptions) {
    super(new NebulaIdentityProvider<CaInputs>(), name, {
      ...args, certificate: undefined, privateKey: undefined, fingerprint: undefined,
    }, { ...opts, protect: true, additionalSecretOutputs: ["privateKey"] }, "nebula", "Ca");
  }
}

export class NebulaLeaf extends pulumi.dynamic.Resource {
  public readonly certificate!: pulumi.Output<string>;
  public readonly privateKey!: pulumi.Output<string>;
  public readonly fingerprint!: pulumi.Output<string>;

  constructor(name: string, args: Inputs<LeafInputs>, opts?: pulumi.CustomResourceOptions) {
    super(new NebulaIdentityProvider<LeafInputs>(), name, {
      ...args, caPrivateKey: pulumi.secret(args.caPrivateKey),
      certificate: undefined, privateKey: undefined, fingerprint: undefined,
    }, { ...opts, additionalSecretOutputs: ["caPrivateKey", "privateKey"] }, "nebula", "Leaf");
  }
}
