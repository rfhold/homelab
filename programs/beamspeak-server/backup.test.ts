import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { createBackup } from "./backup";

test("private backups clone each store and verify encrypted output before retention", async () => {
  const resources: pulumi.runtime.MockResourceArgs[] = [];
  await pulumi.runtime.setMocks({
    call: args => args.inputs,
    newResource: args => {
      resources.push(args);
      return { id: args.name, state: args.inputs };
    },
  }, "beamspeak-server", "pantheon", false);
  await pulumi.runtime.runInPulumiStack(async () => {
    for (const role of ["accounts", "server"] as const) {
      createBackup({
        role, namespace: "private", image: "test-image", storageClassName: "ceph",
        size: "2Gi", claimName: role, storeSecret: role, backupSecret: "backup", attachments: "persistent",
      });
    }
  });
  await pulumi.runtime.disconnect();
  for (const role of ["accounts", "server"]) {
    const name = `backup-${role}`;
    const get = (kind: string): pulumi.Inputs => {
      const item = resources.find(r => r.name === name && r.type.endsWith(`:${kind}`));
      assert.ok(item, `${kind}/${name}`);
      return item.inputs;
    };
    const cron = get("CronJob").spec;
    assert.match(cron.schedule, /^\d+ 3 \* \* \*$/);
    assert.equal(cron.concurrencyPolicy, "Forbid");
    const template = cron.jobTemplate.spec.template;
    assert.deepEqual(template.metadata.labels, get("NetworkPolicy").spec.podSelector.matchLabels);
    const pod = template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.ok(pod.volumes.every((v: pulumi.Inputs) => !v.persistentVolumeClaim));
    assert.deepEqual(pod.volumes[0].ephemeral.volumeClaimTemplate.spec.dataSource, {
      kind: "PersistentVolumeClaim", name: role,
    });
    assert.deepEqual(pod.volumes[3].secret.items, [{ key: "store.key", path: "store.key" }]);
    const container = pod.containers[0];
    assert.equal(container.volumeMounts[2].subPath, `beamspeak-pantheon/${role}`);
    assert.equal(container.env[2].value, role === "server" ? "persistent" : "disabled");
    const script = container.command[2];
    execFileSync("/bin/bash", ["-n", "-c", script]);
    const order = [
      "beamspeak-backup save", "archive | age -R", "age -d", "cmp expected actual",
      "beamspeak-backup restore", "beamspeak-backup check", "mv -T", "-mmin +43200 -delete",
    ];
    let previous = -1;
    for (const step of order) {
      const position = script.indexOf(step);
      assert.ok(position > previous, step);
      previous = position;
    }
  }
});
