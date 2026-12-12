import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as authentikPkg from "@pulumi/authentik";
import { AuthentikModule } from "../../src/modules/authentik";

interface ResourceConfig {
  requests?: {
    memory?: string;
    cpu?: string;
  };
  limits?: {
    memory?: string;
    cpu?: string;
  };
}

interface DatabaseConfig {
  storageSize?: string;
  storageClass?: string;
  resources?: ResourceConfig;
}

interface AppConfig {
  resources?: {
    server?: ResourceConfig;
    worker?: ResourceConfig;
  };
  ingress?: {
    enabled?: boolean;
    className?: string;
    annotations?: Record<string, string>;
    host?: string;
    tls?: {
      enabled?: boolean;
      secretName?: string;
    };
  };
}

const config = new pulumi.Config("authentik-infra");

export const namespaceName = config.get("namespace") ?? "authentik";

const namespace = new k8s.core.v1.Namespace(namespaceName, {
  metadata: {
    name: namespaceName,
  },
});

const databaseConfig = config.getObject<DatabaseConfig>("database");
const appConfig = config.getObject<AppConfig>("app");
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};
const authentikHostname = appConfig?.ingress?.host ?? "auth.holdenitdown.net";

const authentik = new AuthentikModule("authentik", {
  namespace: namespace.metadata.name,
  workloadLabels: workloadLabels["authentik"],
  database: {
    storage: {
      size: databaseConfig?.storageSize || "10Gi",
      storageClass: databaseConfig?.storageClass,
    },
    resources: databaseConfig?.resources,
  },
  app: {
    resources: appConfig?.resources,
    ingress: appConfig?.ingress,
  },
}, {
  dependsOn: [namespace],
});

export const databaseConnectionConfig = authentik.getDatabase().getConnectionConfig();
export const serviceUrl = authentik.getServiceUrl();
export const bootstrapToken = pulumi.secret(authentik.getBootstrapToken());
export const bootstrapPassword = pulumi.secret(authentik.getBootstrapPassword());

// Shared CLI device code flow (used by both axol prod and preview)
const deviceCodeUserLogin = new authentikPkg.StageUserLogin("device-code-user-login", {
    name: "device-code-user-login",
});

const deviceCodeFlow = new authentikPkg.Flow("device-code-flow", {
    name: "CLI Device Authorization",
    slug: "device-code-flow",
    title: "CLI Device Authorization",
    designation: "stage_configuration",
    authentication: "require_authenticated",
});

new authentikPkg.FlowStageBinding("device-code-flow-binding", {
    target: deviceCodeFlow.uuid,
    stage: deviceCodeUserLogin.id,
    order: 0,
    evaluateOnPlan: true,
    reEvaluatePolicies: false,
});

// Site brand for auth.holdenitdown.net
const siteBrand = new authentikPkg.Brand("site-brand", {
    domain: authentikHostname,
    default: false,
    brandingTitle: "Holden It Down",
    brandingFavicon: `data:image/svg+xml,${encodeURIComponent(`
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
            <rect width="32" height="32" rx="7" fill="#171717"/>
            <path d="M16 3.5 26 8v7c0 6-3.7 10.7-10 13.5C9.7 25.7 6 21 6 15V8z" fill="#d4d4d4"/>
            <path d="M15.4 16.6 11 21m1.6-1.6 1.7 1.7" fill="none" stroke="#171717" stroke-width="2.5" stroke-linecap="round"/>
            <circle cx="18" cy="14" r="3.5" fill="none" stroke="#171717" stroke-width="2.5"/>
        </svg>
    `.trim())}`,
    brandingCustomCss: `
        :host(ak-flow-executor) {
            color-scheme: only dark;
            --holden-auth-theme: dark;
            --holden-auth-text: #f5f5f5;
            --holden-auth-muted: #d4d4d4;
            --holden-auth-surface: #242424;
            --holden-auth-input: #202020;
            --holden-auth-input-border: #737373;
            --holden-auth-accent: #82ded0;
            --holden-auth-accent-hover: #a3eee3;
            --pf-global--Color--100: var(--holden-auth-text) !important;
            --pf-global--Color--200: var(--holden-auth-muted);
            --pf-global--link--Color: var(--holden-auth-accent);
            --pf-global--link--Color--hover: var(--holden-auth-accent-hover);
            --pf-global--primary-color--100: var(--holden-auth-accent);
            --pf-global--primary-color--200: var(--holden-auth-accent-hover);
        }

        :host(ak-flow-executor) [part="background-image"]::before {
            background: #171717 !important;
        }

        :host(ak-flow-executor) [part="flow-main"] {
            --pf-c-login__main--BackgroundColor: var(--holden-auth-surface);
            color: var(--holden-auth-text);
        }

        :host(ak-flow-executor) .ak-brand {
            padding: 1.75rem 1.5rem 0;
        }

        :host(ak-flow-executor) .ak-brand img {
            display: none;
        }

        :host(ak-flow-executor) .ak-brand::before {
            content: "Holden It Down";
            font-size: 1.375rem;
            font-weight: 700;
            letter-spacing: -0.035em;
        }

        :host(ak-flow-executor) [data-layout="stacked"] [part="flow-main"] {
            border: 1px solid rgb(127 127 127 / 30%);
            border-radius: 1.25rem;
            box-shadow: 0 1.25rem 3rem rgb(0 0 0 / 28%);
        }

        :host(ak-flow-executor) [part="brand-links"] {
            color: var(--holden-auth-muted);
        }

        @container style(--holden-auth-theme: dark) {
            .pf-c-title {
                text-align: center;
            }

            .pf-c-title,
            .pf-c-login__main-header,
            .pf-c-login__main-body,
            .pf-c-form__label-text,
            .pf-c-check__label {
                color: var(--holden-auth-text);
            }

            .pf-c-form-control {
                --pf-c-form-control--BackgroundColor: var(--holden-auth-input) !important;
                --pf-c-form-control--Color: var(--holden-auth-text) !important;
                --pf-c-form-control--placeholder--Color: var(--holden-auth-muted);
            }

            input.pf-c-form-control:is([type="text"], [type="email"], [type="password"], [type="tel"], [type="number"]) {
                min-block-size: 2.75rem;
                padding-block: 0.625rem;
                padding-inline-start: 0.75rem;
                border: 1px solid var(--holden-auth-input-border);
                border-radius: 0.625rem;

                &[aria-invalid="true"] {
                    border-color: var(--pf-global--danger-color--100);
                }

                &:focus {
                    outline: 2px solid var(--holden-auth-accent);
                    outline-offset: 2px;
                    z-index: 1;
                }

                &:has(+ .pf-m-control) {
                    border-start-end-radius: 0;
                    border-end-end-radius: 0;
                }
            }

            .pf-c-input-group > input.pf-c-form-control + .pf-m-control {
                background-color: var(--holden-auth-input);
                color: var(--holden-auth-muted);
                border: 1px solid var(--holden-auth-input-border);
                border-inline-start: 0;
                border-start-end-radius: 0.625rem;
                border-end-end-radius: 0.625rem;

                &::after {
                    border: 0;
                }

                &:focus-visible {
                    outline: 2px solid var(--holden-auth-accent);
                    outline-offset: 2px;
                    z-index: 1;
                }
            }

            .pf-c-button.pf-m-primary {
                --pf-c-button--m-primary--Color: #171717;
                --pf-c-button--m-primary--hover--Color: #171717;
                --pf-c-button--m-primary--focus--Color: #171717;
                --pf-c-button--m-primary--active--Color: #171717;
            }
        }
    `.trim(),
    flowDeviceCode: deviceCodeFlow.uuid,
});

export const siteBrandId = siteBrand.id;
export const deviceCodeFlowId = deviceCodeFlow.id;
