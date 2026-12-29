import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolveTarget } from './catalog';
import { manual } from './events';
import { head } from './git';

function request(): void {
    const [operation, target, revision, approval, ...args] = process.argv.slice(2);
    if ((operation !== 'preview' && operation !== 'up') || args.length) throw Error('Expected preview|up project/stack revision');
    const { project, stack, held } = resolveTarget(target);
    if (held) throw Error('Target on hold');
    const id = `delivery-${project}-${stack.replaceAll('.', '-')}`;
    const shared = process.env.DELIVERY_SHARED === 'true';
    const namespace = shared ? 'pipelines-as-code' : id;
    const requestId = randomUUID();
    const value = JSON.stringify({ operation, target, revision, requestId, approval });
    manual(value, target, operation, head());
    const kube = ['--context', 'pantheon', '--namespace', namespace, '--request-timeout=15s'];
    const input = JSON.parse(execFileSync('kubectl', [...kube, 'get', 'configmap', shared ? `${id}-${operation}` : operation, '-o', 'json'], { encoding: 'utf8' }));
    input.data = { request: value };
    execFileSync('kubectl', [...kube, 'replace', '-f', '-'], { input: JSON.stringify(input) });
    console.log(JSON.stringify({ operation, target, revision, requestId, namespace }));
}

request();
