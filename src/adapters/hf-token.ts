import * as pulumi from "@pulumi/pulumi";

export function requireHfToken(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Expected a nonblank HF_TOKEN or a nonblank hf-token Stash output");
  }
  return value;
}

export function stashHfToken(token: string | undefined): pulumi.Output<string> {
  const options: pulumi.CustomResourceOptions = { ignoreChanges: ["input"] };
  if (!token?.trim()) {
    options.hooks = {
      beforeCreate: [
        new pulumi.ResourceHook("require-hf-token", () => {
          requireHfToken(token);
        }, { onDryRun: true }),
      ],
    };
  }
  const stash = new pulumi.Stash("hf-token", {
    input: pulumi.secret(token ?? ""),
  }, options);
  return pulumi.secret(stash.output.apply(requireHfToken));
}
