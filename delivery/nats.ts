import { readFileSync, writeFileSync } from 'node:fs';
import { resolveTarget } from './catalog';

async function provision(): Promise<void> {
    const { project, stack, route } = resolveTarget(process.env.TARGET!);
    if (!route || !['re-search', 'artifacts'].includes(project)) throw Error();
    const shared = Boolean(process.env.DELIVERY_PREFIX);
    const source = JSON.parse(readFileSync(shared ? '/profile/config.json' : '/profile/nats.json', 'utf8'));
    const binding = source.repositories?.[`rfhold/${project}`]?.[stack];
    const config = shared ? { ...source, role: binding?.role, policy: binding?.role, path: binding?.path } : source;
    const path = `ci/nats/rfhold/${project}/${stack}`;
    if (config.path !== path || (!shared && config.role !== `delivery-${project}-${stack}`) || !/^nats-[a-f0-9]{40}$/.test(config.policy) ||
        ![config.authMount, config.mount].every(s => typeof s === 'string' && /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(s))) throw Error();
    const base = new URL(config.address);
    if (base.protocol !== 'https:' || base.href !== `${base.origin}/`) throw Error();
    const call = async (endpoint: string, token?: string): Promise<any> => {
        const response = await fetch(new URL(endpoint, base), {
            method: token ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
            headers: token ? { 'X-Vault-Token': token } : { 'Content-Type': 'application/json' },
            body: token ? undefined : JSON.stringify({ role: config.role, jwt: readFileSync('/identity/token', 'utf8').trim() }),
        });
        if (!response.ok || !response.body) throw Error(`OpenBao ${endpoint}: HTTP ${response.status}`);
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if ((size += value.byteLength) > 65536) throw Error();
                chunks.push(value);
            }
        } finally { await reader.cancel(); }
        return JSON.parse(Buffer.concat(chunks).toString());
    };
    const { auth } = await call(`/v1/auth/${config.authMount}/login`);
    if (auth.policies?.length !== 1 || auth.policies[0] !== config.policy || !(auth.lease_duration > 0 && auth.lease_duration <= 600) ||
        typeof auth.client_token !== 'string' || !/^\S{1,4096}$/.test(auth.client_token)) throw Error();
    const record = (await call(`/v1/${config.mount}/data/${path}`, auth.client_token)).data.data;
    if (record.revoked !== false || typeof record.credentials !== 'string' || record.credentials.length > 16384 || record.credentials.includes('\0')) throw Error();
    writeFileSync(`/session/${project}-${stack}.creds`, record.credentials, { flag: 'wx', mode: 0o400 });
}

provision().catch(error => { console.error(error.message?.startsWith('OpenBao ') ? error.message : 'NATS session failed'); process.exitCode = 1; });
