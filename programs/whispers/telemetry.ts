import * as k8s from "@pulumi/kubernetes";

export const collectorEndpoint = "https://telemetry.holdenitdown.net:4318";

export function telemetryEnvironment(serviceName: string, stack: string): k8s.types.input.core.v1.EnvVar[] {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(stack) || /\s/.test(stack)) {
    throw new Error("deployment environment stack must be a safe lowercase name of at most 64 characters");
  }
  return [
    { name: "OTEL_SERVICE_NAME", value: serviceName },
    { name: "WHISPERS_DEPLOYMENT_ENVIRONMENT", value: stack },
    { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: collectorEndpoint },
    { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
    ...Object.entries({ K8S_NAMESPACE: "metadata.namespace", K8S_POD_NAME: "metadata.name", K8S_POD_UID: "metadata.uid" })
      .map(([name, fieldPath]) => ({ name, valueFrom: { fieldRef: { fieldPath } } })),
  ];
}

export const telemetryEgress: k8s.types.input.networking.v1.NetworkPolicyEgressRule = {
  ports: [{ port: 4318, protocol: "TCP" }],
};

export const dnsEgress: k8s.types.input.networking.v1.NetworkPolicyEgressRule = {
  to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
  ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
};
