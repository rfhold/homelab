import * as k8s from '@pulumi/kubernetes';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { fingerprint } from '../../delivery/events';
import { resolveTarget } from '../../delivery/catalog';

export interface Profile {
    target: string;
    image: string;
    backend?: string;
    shared?: boolean;
    secretsProvider?: 'hashivault://pulumi';
    cluster: string;
    server?: string;
    operations: ('preview' | 'up' | 'release')[];
}

const read = (path: string): string => readFileSync(join(__dirname, '../..', path), 'utf8');
const rbac = 'rbac.authorization.k8s.io';
export function requireIsolation(profiles: Profile[], disabled: boolean): void {
    if (profiles.some(p => p.shared ? disabled : !disabled)) throw Error('Delivery profile does not match deployer access');
}
const jwt = (audience: string) => ({ projected: { sources: [{ serviceAccountToken: { audience, expirationSeconds: 600, path: 'token' } }] } });

export function transitRole(profile: Profile): { roleName: string; runner: string } | undefined {
    if (profile.secretsProvider === undefined) return;
    const { route, held } = resolveTarget(profile.target);
    if (profile.secretsProvider !== 'hashivault://pulumi' || profile.shared !== true ||
        profile.cluster !== (profile.target === 'beamspeak/prod' ? 'none' : 'pantheon') || held || !route) {
        throw Error(`Transit requires a shared runner with the registered cluster: ${profile.target}`);
    }
    if (profile.target === 'homelab-mcp/preview') return;
    const id = `delivery-${profile.target.replace('/', '-')}`;
    return { roleName: `${id}-transit`, runner: `${id}-runner` };
}

export function resources(profile: Profile): object[] {
    const { target, operations, image, cluster, server, backend } = profile;
    const { held, route, project, stack } = resolveTarget(target);
    const automatic = operations.includes('release');
    const admin = target === 'homelab-mcp/preview';
    const role = transitRole(profile);
    const transit = profile.secretsProvider !== undefined;
    const usesNats = ['artifacts', 're-search'].includes(project);
    const retainedNats = transit && usesNats;
    const nats = !transit && usesNats;
    const id = `delivery-${project}-${stack.replaceAll('.', '-')}`;
    const shared = profile.shared === true;
    const hetzner = target === 'beamspeak/prod';
    const namespace = shared ? 'pipelines-as-code' : id;
    const nameFor = (name: string) => shared ? `${id}-${name}` : name;
    const existing = shared && (admin || nats);
    const projectApiToken = shared && (admin || usesNats);
    const runner = admin ? 'openbao-pulumi-admin-v1' : existing ? 'default' : nameFor('runner');
    const login = role?.roleName ?? (shared ? 'openbao-pulumi-admin-v1' : namespace);
    if (held || !operations.includes('preview') || new Set(operations).size !== operations.length ||
        operations.some(o => !['preview', 'up', 'release'].includes(o)) || (automatic && (!route || !operations.includes('up'))) ||
        !/^cr\.holdenitdown\.net\/rfhold\/general-ci@sha256:[0-9a-f]{64}$/.test(image) ||
        (hetzner && !shared) ||
        (shared ? cluster !== (hetzner ? 'none' : 'pantheon') : !/^s3:\/\/[a-z0-9.-]+(?:[/?][^\s@]*)?$/.test(backend ?? '') || !cluster || (cluster !== 'none' && !server?.startsWith('https://'))) ||
        (route && cluster !== (project === 'beamspeak' ? 'none' : 'pantheon')) ||
        (['pantheon', 'romulus'].includes(stack) && stack !== cluster)) throw Error(`Invalid profile for ${target}`);
    const metadata = (name: string) => ({ name: nameFor(name), namespace });
    const binding = (name: string, subjects: object[], rules: object[], ns = namespace) => [
        { apiVersion: `${rbac}/v1`, kind: 'Role', metadata: { name: nameFor(name), namespace: ns }, rules },
        { apiVersion: `${rbac}/v1`, kind: 'RoleBinding', metadata: { name: nameFor(name), namespace: ns }, subjects,
            roleRef: { apiGroup: rbac, kind: 'Role', name: nameFor(name) } },
    ];
    const account = (name: string) => ({ kind: 'ServiceAccount', name: name === 'dispatcher' ? nameFor(name) : name, namespace });
    const configRule = (resourceNames: string[], verbs: string[]) => ({ apiGroups: [''], resources: ['configmaps'], resourceNames: resourceNames.map(nameFor), verbs });
    const manual = operations.filter(o => o !== 'release');
    const inputs = ['delivery-state', ...manual];
    const env = [{ name: 'TARGET', value: target }, { name: 'DELIVERY_PREFIX', value: nameFor('') }];
    const data = Object.fromEntries(['catalog', 'git', 'events', 'controller', 'nats', 'prepare'].map(name => [`${name}.ts`, read(`delivery/${name}.ts`)]));
    const result: object[] = [
        ...shared ? [] : [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } }],
        ...['dispatcher', ...existing ? [] : [runner]].map(name => ({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: account(name).name, namespace },
            ...(retainedNats && name === runner ? { automountServiceAccountToken: false } : {}) })),
        ...binding('dispatcher', [account('dispatcher')], [configRule(inputs, ['get']), { apiGroups: ['tekton.dev'], resources: ['taskruns'], verbs: ['create'] }]),
        ...binding('runner', [account(runner)], [configRule(inputs, ['get']), configRule(['delivery-state'], ['update'])]),
        ...(automatic && hetzner ? [
            ...binding('private-state', [account('dispatcher'), account(runner)], [
                { apiGroups: [''], resources: ['configmaps'], resourceNames: ['delivery-beamspeak-server-pantheon-delivery-state'], verbs: ['get'] },
            ]),
            ...binding('private-health', [account('dispatcher'), account(runner)], [
                { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['accounts', 'server'], verbs: ['get'] },
            ], 'beamspeak-server'),
        ] : []),
        ...(automatic ? binding(shared ? 'publications' : namespace, [account('dispatcher'), account(runner)], [
            { apiGroups: ['tekton.dev'], resources: ['pipelineruns'], verbs: ['list'] },
        ], 'pipelines-as-code') : []),
        ...manual.flatMap(name => binding(name, [{ apiGroup: rbac, kind: 'Group', name: `${id}-${name}` }], [configRule([name], ['get', 'update'])])),
        ...inputs.map(name => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata(name), data: name === 'delivery-state' ? { owner: '' } : { request: '' } })),
        { apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata('controller'), data },
        { apiVersion: 'batch/v1', kind: 'CronJob', metadata: metadata('dispatcher'), spec: {
            schedule: '*/2 * * * *', concurrencyPolicy: 'Forbid', successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 3,
            jobTemplate: { spec: { backoffLimit: 0, activeDeadlineSeconds: 115, template: { spec: {
                serviceAccountName: nameFor('dispatcher'), restartPolicy: 'Never', volumes: [{ name: 'code', configMap: { name: nameFor('controller') } }],
                containers: [{ name: 'dispatch', image, command: ['bun', '/code/controller.ts'],
                    volumeMounts: [{ name: 'code', mountPath: '/code', readOnly: true }],
                    env: [...env, { name: 'AUTOMATIC', value: String(automatic) }, { name: 'ALLOW_UP', value: String(operations.includes('up')) },
                        ...(retainedNats ? [{ name: 'DELIVERY_SECRETS_PROVIDER', value: profile.secretsProvider }] : [])] }],
            } } } },
        } },
    ];
    if (admin && !shared) {
        const action = parse(read('src/components/tekton-tasks/openbao-kubernetes-login.yaml'));
        action.metadata.namespace = namespace;
        action.spec.image = image;
        result.push(action);
    }
    for (const operation of operations) {
        const release = operation === 'release';
        const session = { name: 'session', mountPath: '/session' };
        const volumes = [
            ...(projectApiToken ? [{ name: 'api', projected: { sources: [
                { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
                { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
                { downwardAPI: { items: [{ path: 'namespace', fieldRef: { fieldPath: 'metadata.namespace' } }] } },
            ] } }] : []),
            { name: 'checkout', emptyDir: {} }, { name: 'code', configMap: { name: nameFor('controller') } },
            ...(hetzner ? [] : [{ name: 'profile', secret: { secretName: shared ? 'tekton-cluster-kubeconfig' : 'profile' } }]),
            { name: 'session', emptyDir: { medium: 'Memory' } },
            ...(hetzner && release ? [{ name: 'signers', secret: { secretName: 'release-trusted-signers' } },
                { name: 'ghcr', secret: { secretName: 'delivery-beamspeak-prod-ghcr', defaultMode: 0o400 } }] : []),
            ...(release ? [{ name: 'writer', secret: { secretName: shared ? 'git-pac-token' : 'pin-writer', defaultMode: 0o400 } }] : []),
            ...(admin || transit ? [{ name: 'openbao-ci-jwt', ...jwt(login) }, { name: 'openbao-ci-session', emptyDir: { medium: 'Memory' } }] : []),
            ...(nats ? [{ name: 'identity', ...jwt(shared ? 'openbao-nats-v1' : namespace) },
                { name: 'nats', configMap: { name: 'nats-pipeline' } }] : []),
        ];
        const checkout = { name: 'checkout', mountPath: '/work' };
        const steps: object[] = [{ name: 'prepare', image, env: [...env, { name: 'JOB', value: '$(params.job)' }],
            volumeMounts: [checkout, { name: 'code', mountPath: '/code', readOnly: true }],
            script: `#!/bin/sh
set -eu
umask 077
git clone --single-branch --branch main https://git.holdenitdown.net/rfhold/homelab.git /work/source
cd /work/source
exec bun /code/prepare.ts
` }];
        if (admin || transit) steps.push({ name: 'login', ref: { name: 'openbao-kubernetes-login' }, params: [
            { name: 'role', value: login }, { name: 'expected-policy', value: role ? 'pulumi-transit' : 'openbao-pulumi-admin' },
            { name: 'max-lease-seconds', value: role ? '2700' : '1800' },
        ] });
        if (nats) steps.push({ name: 'nats', image, command: ['bun', '/code/nats.ts'], env, volumeMounts: [session,
            { name: 'identity', mountPath: '/identity', readOnly: true }, { name: 'code', mountPath: '/code', readOnly: true },
            { name: 'nats', mountPath: '/profile', readOnly: true }] });
        if (hetzner && release) steps.push({
            name: 'verify-release', image, env: [...env, { name: 'JOB', value: '$(params.job)' },
                { name: 'RUN_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } }],
            workingDir: '/work/source', command: ['bun', 'delivery/beamspeak.ts'],
            volumeMounts: [checkout, { name: 'signers', mountPath: '/signers', readOnly: true }],
        }, {
            name: 'publish-ghcr', onError: 'continue', image: 'quay.io/skopeo/stable@sha256:47853bb9fb24202af9110531ebd6e43c5f97701254ca290596640290d17942f4',
            volumeMounts: [checkout, { name: 'ghcr', mountPath: '/ghcr', readOnly: true }],
            script: `#!/bin/sh
set -eu
umask 077
revision=$(cat /work/revision)
digest=$(cat /work/digest)
auth=$(mktemp -d)
trap 'rm -rf "$auth"' EXIT
skopeo login --authfile "$auth/config.json" --username rfhold --password-stdin ghcr.io </ghcr/GHCR_TOKEN
repo=ghcr.io/rfhold/beamspeak-server
if skopeo inspect --authfile "$auth/config.json" --raw "docker://$repo:$revision" > "$auth/current" 2>"$auth/error"; then
  test "sha256:$(sha256sum "$auth/current" | cut -d' ' -f1)" = "$digest" || { echo "GHCR SHA conflict" >&2; exit 1; }
else
  grep -qi 'manifest unknown' "$auth/error" || { cat "$auth/error" >&2; exit 1; }
  skopeo copy --all --preserve-digests --dest-authfile "$auth/config.json" --src-no-creds "docker://cr.holdenitdown.net/rfhold/beamspeak-server@$digest" "docker://$repo:$revision"
fi
skopeo inspect --no-creds --raw "docker://$repo:$revision" > "$auth/index"
test "sha256:$(sha256sum "$auth/index" | cut -d' ' -f1)" = "$digest"
skopeo copy --src-no-creds --all --preserve-digests "docker://$repo@$digest" "oci:$auth/check:verified"
printf %s "$digest" >/work/promoted
`,
        });
        const secrets = hetzner ? ['pulumi-credentials', 'delivery-beamspeak-prod-cloudflare', 'delivery-beamspeak-prod-hcloud']
            : shared ? ['pulumi-credentials', 'authentik-credentials', ...project === 'homelab-mcp' && !transit ? ['grafana-credentials'] : []] : ['credentials'];
        const sources = secrets.filter(name => !transit || name !== 'pulumi-credentials');
        steps.push({ name: 'execute', image, envFrom: sources.map(name => ({ secretRef: { name } })), env: [
            ...(transit ? [{ name: 'DELIVERY_SECRETS_PROVIDER', value: profile.secretsProvider },
                ...['PULUMI_BACKEND_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].map(name => ({
                    name, valueFrom: { secretKeyRef: { name: 'pulumi-credentials', key: name } },
                }))] : []),
            ...env, { name: 'OPERATION', value: operation }, { name: 'JOB', value: '$(params.job)' },
            { name: 'DELIVERY_TARGET', value: target }, { name: 'DELIVERY_CLUSTER', value: cluster },
            { name: 'DELIVERY_PROFILE_ID', value: fingerprint(profile) },
            { name: 'DELIVERY_CLUSTER_SERVER', value: server ?? (transit ? undefined : '') }, { name: 'DELIVERY_BACKEND_URL', value: backend },
            { name: 'RUN_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
            { name: 'SERVICE_ACCOUNT', valueFrom: { fieldRef: { fieldPath: 'spec.serviceAccountName' } } },
        ], volumeMounts: [checkout, session, ...(hetzner ? [] : [{ name: 'profile', mountPath: '/profile', readOnly: true }]),
            ...(projectApiToken ? [{ name: 'api', mountPath: '/var/run/secrets/delivery-api', readOnly: true }] : []),
            ...(release ? [{ name: 'writer', mountPath: '/writer', readOnly: true }] : []),
            ...(admin || transit ? [{ name: 'openbao-ci-session', mountPath: '/var/run/secrets/openbao-ci/session' }] : [])],
        script: `#!/bin/sh
set -eu
umask 077
cd /work/source
exec bun delivery/run.ts
` });
        result.push({ apiVersion: 'tekton.dev/v1', kind: 'Task', metadata: metadata(operation), spec: { params: [{ name: 'job', type: 'string' }], volumes, steps } });
    }
    return result;
}

export function installDelivery(profile: Profile): k8s.yaml.ConfigGroup {
    return new k8s.yaml.ConfigGroup(`delivery-${profile.target.replace('/', '-')}`, {
            yaml: resources(profile).map(o => JSON.stringify(o)),
            transformations: [(obj, options) => {
                if (obj.kind === 'ConfigMap' && !obj.metadata.name.endsWith('controller')) options.ignoreChanges = ['data'];
                if (obj.kind === 'Namespace') options.protect = true;
            }],
    });
}
