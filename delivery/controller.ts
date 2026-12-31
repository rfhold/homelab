import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:https';
import { publicBaseline, resolveTarget, type Pins, type Route } from './catalog';
import { fingerprint, latest, manual, type Publication } from './events';
import { head, remote } from './git';

const service = existsSync('/var/run/secrets/delivery-api/token') ? '/var/run/secrets/delivery-api' : '/var/run/secrets/kubernetes.io/serviceaccount';
const read = (file: string): string => readFileSync(`${service}/${file}`, 'utf8').trim();

async function api(path: string, method = 'GET', body?: object): Promise<any> {
    return new Promise((resolve, reject) => {
        const req = request({ hostname: 'kubernetes.default.svc', ca: read('ca.crt'), path, method,
            headers: { Authorization: `Bearer ${read('token')}`, 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(30000) }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', data => {
                text += data;
                if (text.length > 32 * 1024 * 1024) req.destroy(Error('Oversized Kubernetes response'));
            });
            res.on('error', reject);
            res.on('end', () => {
                if ((res.statusCode ?? 500) >= 300) return reject(Error(`Kubernetes ${method} failed: ${res.statusCode}`));
                try { resolve(JSON.parse(text)); } catch { reject(Error('Malformed Kubernetes response')); }
            });
        });
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
    });
}

export interface Job {
    target: string;
    operation: 'preview' | 'up' | 'release';
    revision: string;
    id: string;
    pins?: Pins;
    approval?: string;
}

export async function promotionReady(pins: Pins, get = api): Promise<boolean> {
    const { data } = await get('/api/v1/namespaces/pipelines-as-code/configmaps/delivery-beamspeak-server-pantheon-delivery-state');
    if (data?.owner !== '' || data.release !== fingerprint(pins) || data['release-attempt']) return false;
    for (const role of ['accounts', 'server']) {
        const { metadata, spec, status } = await get(`/apis/apps/v1/namespaces/beamspeak-server/deployments/${role}`);
        const containers = spec?.template?.spec?.containers;
        if (metadata.deletionTimestamp || !metadata.generation || status?.observedGeneration !== metadata.generation ||
            spec.replicas !== 1 || status.replicas !== 1 || status.updatedReplicas !== 1 ||
            status.readyReplicas !== 1 || status.availableReplicas !== 1 ||
            containers?.length !== 1 || containers[0].name !== role || containers[0].image !== pins.images.image ||
            containers[0].readinessProbe?.httpGet?.path !== '/') return false;
    }
    return true;
}

export async function candidate(route: Route): Promise<Pins | undefined> {
    const label = [`repository=pac-rfhold-${route.repo}`, `original-prname=${route.pipeline}`, 'event-type=push']
        .map(item => `pipelinesascode.tekton.dev/${item}`).join(',');
    const refs = remote(route.repo);
    const runs: Publication[] = [];
    let cursor = '';
    for (let page = 0; page < 20; page++) {
        const result = await api(`/apis/tekton.dev/v1/namespaces/pipelines-as-code/pipelineruns?limit=25&labelSelector=${encodeURIComponent(label)}&continue=${encodeURIComponent(cursor)}`);
        for (const run of result.items) {
            const { labels, annotations } = run.metadata;
            if (refs.get(annotations?.['pipelinesascode.tekton.dev/source-branch']) === labels?.['pipelinesascode.tekton.dev/sha']) {
                runs.push({ metadata: { labels, annotations }, status: { conditions: run.status?.conditions, results: run.status?.results } });
            }
        }
        cursor = result.metadata.continue;
        if (!cursor) {
            const pins = latest(route, runs, refs);
            if (pins && route.upstream && !await promotionReady(pins)) return;
            return pins;
        }
    }
    throw Error('Publication history exceeded 500 runs');
}

export function eligible(data: Record<string, string>, job: Pick<Job, 'operation' | 'id'>): boolean {
    return data[job.operation] !== job.id && (data[`${job.operation}-attempt`] !== job.id ||
        (job.operation === 'release' && Number(data.failures) < 3));
}

const prefix = process.env.DELIVERY_PREFIX ?? '';
const config = (name: string): string => `/api/v1/namespaces/${read('namespace')}/configmaps/${prefix}${name}`;

export async function locked(job: Job, action: () => Promise<void>, stage: 'single' | 'verify' | 'resume' = 'single'): Promise<void> {
    const path = config('delivery-state');
    const state = await api(path);
    const owner = process.env.RUN_UID;
    if (!owner || (stage !== 'single' && (job.operation !== 'release' || job.target !== 'beamspeak/prod'))) throw Error('Invalid lock owner');
    const attempt = `${job.operation}-attempt`;
    if (stage === 'resume') {
        if (state.data.owner !== owner || state.data[attempt] !== job.id) throw Error('Release lock lost');
    } else {
        if (state.data.owner) throw Error('Stack locked');
        if (!eligible(state.data, job)) return;
    }
    if (job.operation !== 'release') {
        const value = (await api(config(job.operation))).data?.request;
        if (manual(value, job.target, job.operation, job.revision).approval !== job.approval) throw Error('Wrong approval');
        if (fingerprint(value) !== job.id) throw Error('Superseded request');
    }
    state.data.owner = owner;
    if (job.operation === 'release' && stage !== 'resume') state.data.failures = String(state.data[attempt] === job.id ? Number(state.data.failures) + 1 : 1);
    state.data[attempt] = job.id;
    const claimed = stage === 'resume' ? state : await api(path, 'PUT', state);
    let handoff = false;
    try {
        await action();
        if (stage === 'verify') {
            handoff = true;
            return;
        }
        claimed.data[job.operation] = job.id;
        claimed.data[attempt] = '';
    } finally {
        if (!handoff) {
            claimed.data.owner = '';
            await api(path, 'PUT', claimed);
        }
    }
}

export function runnerAccount(target: string, prefix: string, provider?: string): string {
    const nats = /^(artifacts|re-search)\//.test(target);
    if (provider !== undefined) {
        if (!nats || provider !== 'hashivault://pulumi' || prefix !== `delivery-${target.replace('/', '-')}-`) {
            throw Error('Invalid NATS dispatcher profile');
        }
        return `${prefix}runner`;
    }
    if (target === 'homelab-mcp/preview') return 'openbao-pulumi-admin-v1';
    return prefix && nats ? 'default' : `${prefix}runner`;
}

async function submit(job: Job): Promise<void> {
    const namespace = read('namespace');
    await api(`/apis/tekton.dev/v1/namespaces/${namespace}/taskruns`, 'POST', {
        apiVersion: 'tekton.dev/v1', kind: 'TaskRun', metadata: { generateName: `${prefix}${job.operation}-`, namespace,
            labels: { 'delivery.holdenitdown.net/request': job.id.slice(0, 48) } },
        spec: { serviceAccountName: runnerAccount(job.target, prefix, process.env.DELIVERY_SECRETS_PROVIDER),
            taskRef: { name: prefix + job.operation }, timeout: '45m',
            params: [{ name: 'job', value: JSON.stringify(job) }] },
    });
}

async function dispatch(): Promise<void> {
    const target = process.env.TARGET!;
    const { route, held } = resolveTarget(target);
    if (held) throw Error('Ownership review required');
    const state = (await api(config('delivery-state'))).data;
    if (state.owner) return;
    const revision = head();
    for (const operation of ['preview', 'up'] as const) {
        if (operation === 'up' && process.env.ALLOW_UP !== 'true') continue;
        const value = (await api(config(operation))).data?.request;
        if (!value || state[operation] === fingerprint(value) || state[`${operation}-attempt`] === fingerprint(value)) continue;
        let approval: string | undefined;
        try { approval = manual(value, target, operation, revision).approval; } catch {
            console.error(`Rejected ${operation} request for ${target}`);
            continue;
        }
        return submit({ target, operation, revision, id: fingerprint(value), approval });
    }
    if (route && process.env.AUTOMATIC === 'true') {
        const pins = await candidate(route);
        if (!pins || !eligible(state, { operation: 'release', id: fingerprint(pins) })) return;
        const prior = { ...pins, ref: 'refs/tags/v0.1.0' };
        if (publicBaseline(route, prior) && state.release === fingerprint(prior)) return;
        return submit({ target, operation: 'release', revision, id: fingerprint(pins), pins });
    }
}

if (process.argv[1]?.endsWith('/controller.ts')) dispatch().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
