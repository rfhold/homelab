import { expect, test } from "bun:test";
import { schedules } from "./schedule";

test("snapshots have isolated credentials and a separate Pantheon readback", () => {
  const image = `cr.holdenitdown.net/rfhold/openbao-backup@sha256:${"b".repeat(64)}`;
  const jobs = [...schedules("pantheon", image), ...schedules("romulus", image)];
  expect(jobs.map(job => job.schedule)).toEqual(["0 */6 * * *", "10,25,40,55 * * * *", "10,25,40,55 * * * *", "15 */6 * * *"]);
  const pods = JSON.parse(JSON.stringify(jobs)).map((job: any) => job.jobTemplate.spec.template.spec);
  expect(pods.map((pod: any) => pod.containers[0].args[0])).toEqual(["pantheon", "verify-pantheon", "verify-romulus", "romulus"]);
  expect(pods.map((pod: any) => pod.volumes[0].secret.secretName)).toEqual([
    "openbao-snapshot", "openbao-readback", "openbao-readback", "openbao-snapshot",
  ]);
  for (const pod of pods) expect(pod.automountServiceAccountToken).toBe(false);
  expect(() => schedules("other", image)).toThrow();
  expect(() => schedules("romulus", "backup:latest")).toThrow();
});
