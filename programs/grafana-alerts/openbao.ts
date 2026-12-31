const age = ["pantheon", "romulus"].map(site => {
  const selector = `{cluster="pantheon",namespace="openbao",cronjob="openbao-readback-${site}"}`;
  return `(time() - (max(kube_cronjob_status_last_successful_time${selector}) or max(kube_cronjob_created${selector}) or vector(0)))`;
});
const jobs = '{cluster="pantheon",namespace="openbao",job_name=~"openbao-(snapshot|readback)-.*"}';
const failed = `(kube_job_failed${jobs.replace("}", ',condition="true"}')} > 0 and on(cluster,namespace,job_name) (time() - kube_job_status_start_time${jobs}) < 2700)`;
const lastRestore = Date.parse("2026-12-31T14:08:00Z") / 1000;

export const backupRules = [
  {
    uid: "openbao-backup-failed", title: "OpenBao backup or readback failed",
    query: `max(${failed}) > 0 or ${age[0]} > 2700 or ${age[1]} > 2700`,
    description: "Check Pantheon and Romulus snapshot jobs. Independent Pantheon readers require a verified object for each scheduled interval after 20 minutes of grace.",
  },
  {
    uid: "openbao-backup-stale", title: "OpenBao 12-hour snapshot freshness unverified",
    query: `${age[0]} > 18000 or ${age[1]} > 18000`,
    description: "Readback metrics are missing or a site has no successful readback for five hours. Each successful check bounds snapshot age at seven hours. Verify both sites and Dev.",
  },
  {
    uid: "openbao-restore-due", title: "OpenBao recovery drill overdue",
    query: `vector(time() - ${lastRestore}) > 2592000`,
    description: "Restore both snapshots from Dev in isolation. Verify the escrow keys and restart both sites before advancing the recorded recovery date.",
  },
].map(({ uid, title, query, description }) => ({
  metadata: { uid, folderUid: "kubernetes" },
  spec: {
    title, annotations: { summary: title, description }, labels: { severity: "critical" },
    notificationSettings: { simplifiedRouting: { contactPoint: "homelab-mcp-prod" } },
    execErrState: "Error", noDataState: "Ok", for: "5m0s", trigger: { interval: "1m" },
    expressions: {
      A: JSON.stringify({
        model: { datasource: { type: "prometheus", uid: "mimir" }, expr: query, instant: true,
          range: false, intervalMs: 60000, maxDataPoints: 43200, refId: "A" },
        datasource_uid: "mimir", query_type: "", relative_time_range: { from: "10m0s", to: "0s" },
      }),
      B: JSON.stringify({
        model: { datasource: { type: "__expr__", uid: "__expr__" }, expression: "A", intervalMs: 1000,
          maxDataPoints: 43200, refId: "B", reducer: "last", settings: { mode: "dropNN" }, type: "reduce" },
        source: true, datasource_uid: "__expr__", query_type: "",
      }),
    },
  },
}));
