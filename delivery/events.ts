import { createHash } from 'node:crypto';
import { compareTags, routeFor, sha, validatePins, type Pins, type Route } from './catalog';

export interface Publication {
    metadata: { labels: Record<string, string>; annotations: Record<string, string> };
    status?: { conditions?: { type: string; status: string }[]; results?: { name: string; value: string }[] };
}

export function publication(route: Route, run: Publication): Pins | undefined {
    const prefix = 'pipelinesascode.tekton.dev/';
    const labels = run.metadata.labels;
    const annotations = run.metadata.annotations;
    if (labels?.[`${prefix}repository`] !== `pac-rfhold-${route.repo}` ||
        labels[`${prefix}original-prname`] !== route.pipeline || labels[`${prefix}event-type`] !== 'push' ||
        labels['app.kubernetes.io/managed-by'] !== 'pipelinesascode.tekton.dev' ||
        !run.status?.conditions?.some(c => c.type === 'Succeeded' && c.status === 'True')) return;
    const ref = annotations?.[`${prefix}source-branch`];
    if (routeFor(route.repo, ref)?.target !== (route.upstream ?? route.target)) return;
    const url = `https://git.holdenitdown.net/rfhold/${route.repo}`;
    const revision = labels[`${prefix}sha`];
    if (annotations[`${prefix}repo-url`] !== url || annotations[`${prefix}source-repo-url`] !== url ||
        annotations[`${prefix}sha`] !== revision) throw Error('Producer mismatch');
    const results = run.status.results?.filter(r => r.name === 'published-images');
    if (!results?.length) return;
    if (results.length !== 1 || typeof results[0].value !== 'string' || results[0].value.length > 4096) throw Error('Bad publication');
    const images = JSON.parse(results[0].value);
    if (JSON.stringify(images) !== results[0].value) throw Error('Expected compact JSON with unique keys');
    const pins = { revision, ref, images };
    validatePins(route, pins);
    return { revision, ref, images: Object.fromEntries(Object.keys(route.artifacts).map(k => [k, images[k]])) };
}

export function latest(route: Route, runs: Publication[], refs: Map<string, string>): Pins | undefined {
    const ref = route.event === 'main' ? 'refs/heads/main' : [...refs.keys()]
        .filter(r => routeFor(route.repo, r)?.event === 'tag').sort(compareTags).pop();
    if (!ref) return;
    const matches = runs.map(run => publication(route, run)).filter((p): p is Pins => !!p && p.ref === ref && refs.get(ref) === p.revision);
    if (new Set(matches.map(p => JSON.stringify(p))).size > 1) throw Error('Conflicting publications');
    return matches[0];
}

export function manual(value: string, target: string, operation: 'preview' | 'up', head: string): { requestId: string; approval?: string } {
    const request = JSON.parse(value);
    const keys = operation === 'up' ? 'approval,operation,requestId,revision,target' : 'operation,requestId,revision,target';
    if (operation === 'up' && (typeof request.approval !== 'string' || !/^[a-f0-9]{64}$/.test(request.approval))) throw Error('Missing preview approval');
    if (Object.keys(request).sort().join() !== keys || request.target !== target ||
        request.operation !== operation || request.revision !== head || !sha.test(head) ||
        typeof request.requestId !== 'string' || !/^[a-z0-9-]{8,64}$/.test(request.requestId)) throw Error('Invalid or stale request');
    return request;
}

export function fingerprint(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
