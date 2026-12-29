import { readFileSync } from "node:fs";
import { join } from "node:path";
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

const passkeyValidation = new authentikPkg.StageAuthenticatorValidate("site-passkey-validation", {
    name: "site-passkey-validation",
    deviceClasses: ["webauthn"],
    notConfiguredAction: "deny",
    webauthnUserVerification: "required",
});

const siteLogin = new authentikPkg.StageUserLogin("site-login", {
    name: "site-login",
});

const passkeyFlow = new authentikPkg.Flow("site-passkey", {
    name: "Passkey sign-in",
    slug: "site-passkey",
    title: "Sign in with a passkey",
    compatibilityMode: false,
    designation: "authentication",
    authentication: "none",
});

[passkeyValidation.id, siteLogin.id].forEach((stage, index) => {
    new authentikPkg.FlowStageBinding(`site-passkey-${index}`, {
        target: passkeyFlow.uuid,
        stage,
        order: index * 10,
    });
});

const siteIdentification = new authentikPkg.StageIdentification("site-identification", {
    name: "site-identification",
    userFields: ["email", "username"],
    passwordStage: authentikPkg.getStageOutput({ name: "default-authentication-password" }).id,
    passwordlessFlow: passkeyFlow.uuid,
    caseInsensitiveMatching: true,
    pretendUserExists: true,
    showMatchedUser: true,
});

const signInFlow = new authentikPkg.Flow("site-sign-in", {
    name: "Site sign-in",
    slug: "site-sign-in",
    title: "Sign in",
    compatibilityMode: false,
    designation: "authentication",
    authentication: "none",
});

[
    siteIdentification.id,
    authentikPkg.getStageOutput({ name: "default-authentication-mfa-validation" }).id,
    siteLogin.id,
].forEach((stage, index) => {
    new authentikPkg.FlowStageBinding(`site-sign-in-${index}`, {
        target: signInFlow.uuid,
        stage,
        order: index * 10,
    });
});

const themeDirectory = join(__dirname, "theme");

function fontFace(family: string, file: string, weight: number): string {
    const data = readFileSync(join(themeDirectory, "fonts", file)).toString("base64");
    return `@font-face { font-family: "${family}"; src: url("data:font/woff2;base64,${data}") format("woff2"); font-weight: ${weight}; }`;
}

const themeCss = [
    fontFace("Holden Dots", "Dots.woff2", 400),
    fontFace("Holden Sans", "NotoSans-Regular.woff2", 400),
    fontFace("Holden Sans", "NotoSans-Medium.woff2", 500),
    readFileSync(join(themeDirectory, "theme.css"), "utf8").trim(),
].join("\n");

const blankImage = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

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
    brandingCustomCss: themeCss,
    brandingDefaultFlowBackground: blankImage,
    flowAuthentication: signInFlow.uuid,
    flowDeviceCode: deviceCodeFlow.uuid,
});

export const siteBrandId = siteBrand.id;
export const deviceCodeFlowId = deviceCodeFlow.id;
