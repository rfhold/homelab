import * as k8s from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { installDelivery, requireIsolation, type Profile } from '../tekton/delivery';

const config = new pulumi.Config();
const repo = config.require('repository');
const profile = config.requireObject<Profile>('profile');
if (pulumi.getStack() !== 'pantheon' || new pulumi.Config('kubernetes').require('context') !== 'pantheon'
    || repo !== 'rfhold/recall' || profile.target !== 'recall/prod' || !profile.shared) {
    throw new Error('Recall delivery requires the shared Pantheon profile');
}
requireIsolation([profile], false);
const namespace = 'pipelines-as-code';
const apiVersion = 'pipelinesascode.tekton.dev/v1alpha1';
const kind = 'Repository';
const params = config.requireObject<Record<string,string>>('params');
new k8s.apiextensions.CustomResource('pac-rfhold-recall', {
    apiVersion, kind,
    metadata: { name: 'pac-rfhold-recall', namespace },
    spec: {
        url: `https://git.holdenitdown.net/${repo}`,
        git_provider: {
            type: 'gitea',
            url: 'https://git.holdenitdown.net',
            secret: { name: 'git-pac-token', key: 'token' },
            webhook_secret: { name: 'git-pac-webhook', key: 'secret' },
        },
        params: Object.entries(params).map(([name, value]) => ({ name, value })),
        incoming: [{
            targets: ['main'],
            secret: { name: 'pac-incoming-secret', key: 'secret' },
            type: 'webhook-url',
        }],
    },
});
installDelivery(profile);
