import { expect, test } from "bun:test";
import drives from "./drives.json";

test("portable bucket limits producers to their datasets and hosts to reads", async () => {
  const yaml = await Bun.file(`${import.meta.dir}/../programs/object-storage/Pulumi.pantheon.yaml`).text();
  const store = Bun.YAML.parse(yaml).config["object-storage:object-stores"].find(
    (s: { name: string }) => s.name === "default");
  const bucket = store.buckets.find((b: { name: string }) => b.name === "portable-backups");
  expect(bucket.protect).toBe(true);
  const statements = JSON.parse(bucket.additionalConfig.bucketPolicy).Statement;
  const resources = [];
  const users = [];
  for (const statement of statements) {
    expect(statement.Effect).toBe("Allow");
    expect(statement.Principal.AWS).toHaveLength(1);
    const user = statement.Principal.AWS[0].replace(/^arn:aws:iam:::user\//, "");
    expect(store.users.map((item: { name: string }) => item.name)).toContain(user);
    users.push(user);
    if (user === "portable-reader") {
      expect(statement.Action).toEqual(["s3:ListBucket", "s3:GetObject"]);
      expect(statement.Resource).toEqual(["arn:aws:s3:::portable-backups", "arn:aws:s3:::portable-backups/*"]);
      continue;
    }
    expect(statement.Action).toEqual(["s3:PutObject", "s3:GetObject"]);
    for (const resource of statement.Resource) {
      const dataset = resource.match(/^arn:aws:s3:::portable-backups\/([a-z-]+)\/\*$/)[1];
      expect(user).toBe(`backup-${dataset.startsWith("vaultwarden-") ? "vaultwarden" : dataset.split("-")[1]}`);
      resources.push(dataset);
    }
  }
  expect(users).toContain("portable-reader");
  expect(users.sort()).toEqual([...bucket.policyUsers].sort());
  expect(resources.sort()).toEqual([...drives.profiles.critical].sort());
});
