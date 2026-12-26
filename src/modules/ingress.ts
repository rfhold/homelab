import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { MetalLb, IPAddressPool, L2Advertisement, IPAddressPoolConfig, L2AdvertisementConfig } from "../components/metal-lb";
import { Traefik } from "../components/traefik";
import { ExternalDns } from "../components/external-dns";
import { CertManager } from "../components/cert-manager";
import { ClusterIssuer, Dns01SolverConfig } from "../components/cluster-issuer";
import { Certificate } from "../components/certificate";
import { Whoami } from "../components/whoami";
import { ExternalDnsRouterosWebhook } from "../components/external-dns-routeros-webhook";
import { Kgateway } from "../components/kgateway";
import { CloudflareTunnel, CloudflareTunnelRoute } from "../components/cloudflare-tunnel";
import { WorkloadLabelArgs, withWorkloadLabels } from "../types";

export type { CloudflareTunnelRoute };

/**
 * Available load balancer implementations
 */
export enum LoadBalancerImplementation {
  METAL_LB = "metal-lb",
}

/**
 * Available ingress controller implementations
 */
export enum IngressControllerImplementation {
  TRAEFIK = "traefik",
}

/**
 * Available Gateway API implementations
 */
export enum GatewayImplementation {
  KGATEWAY = "kgateway",
}

/**
 * Available DNS provider implementations
 */
export enum DnsProviderImplementation {
  ROUTEROS = "routeros",
  RFC2136 = "rfc2136",
}

/**
 * Available cluster issuer implementations
 */
export enum ClusterIssuerImplementation {
  LETSENCRYPT_PROD = "letsencrypt-prod",
  LETSENCRYPT_STAGING = "letsencrypt-staging",
}

/**
 * Configuration for a cluster issuer
 */
export interface ClusterIssuerConfig {
  /** The name of the cluster issuer */
  name: pulumi.Input<string>;
  /** The implementation type */
  implementation: ClusterIssuerImplementation;
  /** Email address for ACME registration */
  email: pulumi.Input<string>;
  /** DNS01 solver configuration */
  dns01: Dns01SolverConfig;
}

/**
 * Configuration for a default certificate
 */
export interface DefaultCertificateConfig {
  /** Name of the certificate */
  name: pulumi.Input<string>;
  /** Secret name where the certificate will be stored */
  secretName: pulumi.Input<string>;
  /** List of DNS names for the certificate */
  dnsNames: pulumi.Input<pulumi.Input<string>[]>;
  /** Name of the ClusterIssuer to use for issuing the certificate */
  issuerRef: pulumi.Input<string>;
  /** Duration of the certificate (optional, defaults to 2160h = 90 days) */
  duration?: pulumi.Input<string>;
  /** Renew before expiry (optional, defaults to 360h = 15 days) */
  renewBefore?: pulumi.Input<string>;
}

/**
 * Configuration for the whoami server
 */
export interface WhoamiServerConfig {
  /** Whether to enable the whoami server */
  enabled: pulumi.Input<boolean>;
  /** Name of the whoami deployment */
  name?: pulumi.Input<string>;
  /** Docker image to use for the whoami server */
  image?: pulumi.Input<string>;
  /** Number of replicas */
  replicas?: pulumi.Input<number>;
  /** Ingress configuration */
  ingress?: {
    /** Whether to create an ingress */
    enabled: pulumi.Input<boolean>;
    /** Hostname for the ingress */
    hostname: pulumi.Input<string>;
    /** TLS secret name (optional) */
    tlsSecretName?: pulumi.Input<string>;
    /** Ingress class name (optional) */
    ingressClassName?: pulumi.Input<string>;
    /** Additional annotations */
    annotations?: pulumi.Input<{ [key: string]: pulumi.Input<string> }>;
  };
}

/**
 * Configuration for a DNS provider
 */
export interface DnsProviderConfig {
  /** DNS provider implementation to use */
  provider: DnsProviderImplementation;
  /** Domain filters that this provider should handle */
  domainFilters: pulumi.Input<string[]>;
  /** RouterOS configuration (when provider is ROUTEROS) */
  routeros?: {
    /** RouterOS device address (host:port) */
    address: pulumi.Input<string>;
    /** RouterOS username */
    username: pulumi.Input<string>;
    /** RouterOS password */
    password: pulumi.Input<string>;
    /** Domain filters to include (optional) */
    filterInclude?: pulumi.Input<string[]>;
    /** Domain filters to exclude (optional) */
    filterExclude?: pulumi.Input<string[]>;
    /** Log level (error, warning, info, debug) */
    logLevel?: pulumi.Input<string>;
  };
  rfc2136?: {
    host: pulumi.Input<string>;
    tsigKeyname: pulumi.Input<string>;
    zones?: pulumi.Input<string[]>;
    tsigSecretRef: {
      secretName: pulumi.Input<string>;
      secretKey: string;
    };
  };
}

/**
 * Configuration for the Ingress module
 */
export interface IngressModuleArgs extends WorkloadLabelArgs {
  /** Kubernetes namespace to deploy ingress components into */
  namespace: pulumi.Input<string>;

  /** Load balancer implementation to use */
  loadBalancer: LoadBalancerImplementation;

  /** Ingress controller implementation to use */
  ingressController: IngressControllerImplementation;

  /** IP address pools for load balancer (MetalLB) */
  ipAddressPools?: IPAddressPoolConfig[];

  /** L2 advertisement configurations for VLAN support */
  l2Advertisements?: L2AdvertisementConfig[];

  metalLbSpeakerTolerations?: pulumi.Input<k8s.types.input.core.v1.Toleration[]>;

  /** Traefik ingress controller configuration */
  traefik?: {
    /** Service type for Traefik (LoadBalancer, NodePort, ClusterIP) */
    serviceType?: pulumi.Input<string>;
    /** Load balancer IP address (when serviceType is LoadBalancer) */
    loadBalancerIP?: pulumi.Input<string>;
    /** Additional service annotations */
    serviceAnnotations?: Record<string, pulumi.Input<string>>;
    /** Enable Traefik dashboard */
    enableDashboard?: pulumi.Input<boolean>;
    /** Ingress class configuration */
    ingressClass?: {
      /** Name of the ingress class (defaults to release name) */
      name?: pulumi.Input<string>;
      /** Whether to create the ingress class (defaults to true) */
      enabled?: pulumi.Input<boolean>;
      /** Whether this ingress class should be the default (defaults to false) */
      isDefaultClass?: pulumi.Input<boolean>;
    };
  };

  /** External DNS configuration */
  dns?: {
    /** DNS provider configurations - allows multiple providers for different domains */
    providers: DnsProviderConfig[];
    /** Unique identifier for TXT records ownership */
    txtOwnerId?: pulumi.Input<string>;
  };

  /** Certificate manager configuration */
  certManager?: {
    /** Whether to install Custom Resource Definitions (CRDs) */
    installCRDs?: pulumi.Input<boolean>;
  };

  /** Cluster issuer configuration */
  clusterIssuers?: ClusterIssuerConfig[];

  /** Default certificate configuration */
  defaultCertificate?: DefaultCertificateConfig;
  certificates?: Record<string, Omit<DefaultCertificateConfig, "name">>;

  /** Whoami server configuration */
  whoami?: WhoamiServerConfig;

  /** Gateway API implementation configuration (optional - runs alongside ingress controller) */
  gateway?: {
    /** Gateway implementation to deploy (optional - runs alongside ingress controller) */
    implementation: GatewayImplementation;
    /** kgateway configuration (when implementation is KGATEWAY) */
    kgateway?: {
      /** Gateway API CRDs configuration */
      gatewayCrds?: {
        enabled?: pulumi.Input<boolean>;
        version?: pulumi.Input<string>;
        experimentalChannel?: pulumi.Input<boolean>;
      };
      /** GatewayClass auto-creation */
      gatewayClass?: {
        create?: pulumi.Input<boolean>;
        name?: pulumi.Input<string>;
      };
      /** Gateway API Inference Extension configuration */
      inferenceExtension?: {
        enabled?: pulumi.Input<boolean>;
        version?: pulumi.Input<string>;
      };
    };
    /** Default Gateway configuration */
    defaultGateway?: {
      /** Enable creation of a default Gateway (defaults to false) */
      enabled?: pulumi.Input<boolean>;
      /** Gateway name (defaults to "default-gateway") */
      name?: pulumi.Input<string>;
      /** Hostnames to serve (e.g., ["*.example.com"]) */
      hostnames?: pulumi.Input<pulumi.Input<string>[]>;
      httpsListeners?: Array<{
        name: pulumi.Input<string>;
        hostname: pulumi.Input<string>;
        certificate: string;
      }>;
      /** Certificate reference */
      certificate?: {
        /** Certificate name */
        name?: pulumi.Input<string>;
        /** Certificate Secret name */
        secretName?: pulumi.Input<string>;
      };
      /** Service type for Gateway (LoadBalancer or ClusterIP) */
      serviceType?: pulumi.Input<string>;
      /** Load balancer IP address (when serviceType is LoadBalancer) */
      loadBalancerIP?: pulumi.Input<string>;
      /** Service annotations */
      serviceAnnotations?: Record<string, pulumi.Input<string>>;
      /** TCP listeners to add to the Gateway */
      tcpListeners?: Array<{
        /** Listener name (used as sectionName in TCPRoutes) */
        name: pulumi.Input<string>;
        /** Port to listen on */
        port: pulumi.Input<number>;
      }>;
      /** HTTP (plain) listeners to add to the Gateway */
      httpListeners?: Array<{
        /** Listener name */
        name: pulumi.Input<string>;
        /** Hostname pattern (e.g. "*.holdenitdown.net") */
        hostname: pulumi.Input<string>;
        /** Port to listen on (defaults to 80) */
        port?: pulumi.Input<number>;
      }>;
    };
  };

  /** Cloudflare Tunnel configuration (optional) */
  cloudflareTunnel?: {
    /** Whether to enable Cloudflare Tunnel */
    enabled: pulumi.Input<boolean>;
    /** Cloudflare account ID */
    cloudflareAccountId: pulumi.Input<string>;
    /** Tunnel name */
    tunnelName: pulumi.Input<string>;
    /** Routes configuration - map hostnames to Kubernetes services */
    routes: CloudflareTunnelRoute[];
    /** Zone IDs mapped by domain (e.g., {"example.com": "zone-id"}) */
    zoneIds: Record<string, pulumi.Input<string>>;
    /** Number of replicas (ignored if useDaemonSet is true) */
    replicas?: pulumi.Input<number>;
    /** Container image (defaults to cloudflare/cloudflared:2024.8.2) */
    image?: pulumi.Input<string>;
    /** Resource limits and requests */
    resources?: {
      requests?: {
        cpu?: pulumi.Input<string>;
        memory?: pulumi.Input<string>;
      };
      limits?: {
        cpu?: pulumi.Input<string>;
        memory?: pulumi.Input<string>;
      };
    };
    /** Enable metrics endpoint on port 2000 */
    enableMetrics?: pulumi.Input<boolean>;
    /** Use DaemonSet instead of Deployment for automatic HA */
    useDaemonSet?: pulumi.Input<boolean>;
  };
}

/**
 * Ingress module - provides a complete ingress solution with load balancing, ingress control, DNS management, and certificate automation
 * 
 * @example
 * ```typescript
 * import { IngressModule, LoadBalancerImplementation, IngressControllerImplementation, DnsProviderImplementation, ClusterIssuerImplementation } from "../modules/ingress";
 * 
 * const ingress = new IngressModule("cluster-ingress", {
 *   namespace: "ingress-system",
 *   loadBalancer: LoadBalancerImplementation.METAL_LB,
 *   ingressController: IngressControllerImplementation.TRAEFIK,
 *   ipAddressPools: [
 *     {
 *       name: "vlan100-pool",
 *       addresses: ["192.168.100.10-192.168.100.20"],
 *     },
 *     {
 *       name: "vlan200-pool",
 *       addresses: ["192.168.200.10-192.168.200.20"],
 *     },
 *   ],
 *   l2Advertisements: [
 *     {
 *       name: "vlan100-adv",
 *       ipAddressPools: ["vlan100-pool"],
 *       interfaces: ["eth0.100"],
 *     },
 *     {
 *       name: "vlan200-adv",
 *       ipAddressPools: ["vlan200-pool"],
 *       interfaces: ["eth0.200"],
 *     },
 *   ],
 *   traefik: {
 *     serviceType: "LoadBalancer",
 *     enableDashboard: true,
 *   },
 *   dns: {
 *     txtOwnerId: "my-cluster",
 *     providers: [
 *       {
 *         provider: DnsProviderImplementation.RFC2136,
 *         domainFilters: ["example.com", "*.example.com"],
 *         rfc2136: {
 *           host: "dns.example.com",
 *           tsigKeynameConfig: "external-dns",
 *           tsigSecretConfig: "hmac-sha256",
 *         },
 *       },
 *     ],
 *   },
 *   certManager: {
 *     installCRDs: true,
 *   },
 *   clusterIssuers: [
 *     {
 *       name: "letsencrypt-prod",
 *       implementation: ClusterIssuerImplementation.LETSENCRYPT_PROD,
 *       email: "admin@example.com",
 *       dns01: {
 *         cloudflare: {
 *           apiToken: "your-cloudflare-api-token",
 *         },
 *       },
 *     },
 *   ],
 *   defaultCertificate: {
 *     name: "default-certificate",
 *     secretName: "default-tls-secret",
 *     dnsNames: ["*.example.com", "example.com"],
 *     issuerRef: "letsencrypt-prod",
 *   },
 *   whoami: {
 *     enabled: true,
 *     name: "whoami",
 *     ingress: {
 *       enabled: true,
 *       hostname: "whoami.example.com",
 *       tlsSecretName: "default-tls-secret",
 *       ingressClassName: "traefik",
 *     },
 *   },
  *   gateway: {
 *     implementation: GatewayImplementation.KGATEWAY,
 *     kgateway: {},
 *   },
 * });
 * 
 * // Access individual components if needed
 * const traefikChart = ingress.traefik.chart;
 * const certManagerChart = ingress.certManager.chart;
 * const dnsProviders = ingress.dnsProviders;
 * const ipPools = ingress.ipAddressPools; // Array of IPAddressPool components
 * const l2Advs = ingress.l2Advertisements; // Array of L2Advertisement components
 * const defaultCert = ingress.defaultCertificate; // Certificate component
 * const whoamiServer = ingress.whoami; // Whoami component
 * const kgatewayComponent = ingress.kgateway; // Kgateway component
 * ```
 */
export class IngressModule extends pulumi.ComponentResource {
  /** MetalLB load balancer instance */
  public readonly metalLb: MetalLb;

  /** IP address pool components */
  public readonly ipAddressPools: IPAddressPool[];

  /** L2 advertisement components */
  public readonly l2Advertisements: L2Advertisement[];

  /** Traefik ingress controller instance */
  public readonly traefik: Traefik;

  /** ExternalDNS instances - one per DNS provider */
  public readonly dnsProviders: ExternalDns[];

  /** RouterOS webhook providers */
  public readonly routerosWebhooks: ExternalDnsRouterosWebhook[];

  /** CertManager instance */
  public readonly certManager: CertManager;

  /** ClusterIssuer instance */
  public readonly clusterIssuers?: ClusterIssuer[];

  /** Default certificate instance */
  public readonly defaultCertificate?: Certificate;

  /** Whoami server instance */
  public readonly whoami?: Whoami;

  /** kgateway Gateway API implementation (optional) */
  public readonly kgateway?: Kgateway;

  /** Default Gateway resource */
  public readonly defaultGateway?: k8s.apiextensions.CustomResource;

  /** Cloudflare Tunnel instance (optional) */
  public readonly cloudflareTunnel?: CloudflareTunnel;

  constructor(name: string, args: IngressModuleArgs, opts?: pulumi.ComponentResourceOptions) {
    super("homelab:modules:Ingress", name, args, withWorkloadLabels(opts, args.workloadLabels));

    // Deploy Load Balancer (switchable)
    switch (args.loadBalancer) {
      case LoadBalancerImplementation.METAL_LB:
        // Deploy MetalLB Helm chart
        this.metalLb = new MetalLb(`${name}-lb`, {
          namespace: args.namespace,
          speakerTolerations: args.metalLbSpeakerTolerations,
        }, { parent: this });

        // Create IP address pools
        this.ipAddressPools = [];
        if (args.ipAddressPools && args.ipAddressPools.length > 0) {
          args.ipAddressPools.forEach((poolConfig) => {
            const ipPool = new IPAddressPool(`${name}-pool-${poolConfig.name}`, {
              namespace: args.namespace,
              poolConfig: poolConfig,
            }, { parent: this, dependsOn: [this.metalLb.chart] });
            this.ipAddressPools.push(ipPool);
          });
        }

        // Create L2 advertisements
        this.l2Advertisements = [];
        if (args.l2Advertisements && args.l2Advertisements.length > 0) {
          args.l2Advertisements.forEach((advConfig) => {
            const l2Adv = new L2Advertisement(`${name}-l2adv-${advConfig.name}`, {
              namespace: args.namespace,
              advertisementConfig: advConfig,
            }, { parent: this, dependsOn: this.ipAddressPools });
            this.l2Advertisements.push(l2Adv);
          });
        } else if (args.ipAddressPools && args.ipAddressPools.length > 0) {
          // Create default L2Advertisement for all pools if no custom advertisements specified
          const defaultL2Adv = new L2Advertisement(`${name}-l2adv-default`, {
            namespace: args.namespace,
            advertisementConfig: {
              name: "default-advertisement",
              ipAddressPools: args.ipAddressPools.map(pool => pool.name),
            },
          }, { parent: this, dependsOn: this.ipAddressPools });
          this.l2Advertisements.push(defaultL2Adv);
        }
        break;
      default:
        throw new Error(`Unknown LoadBalancer implementation: ${args.loadBalancer}`);
    }

    // Deploy CertManager (always included) - must be before certificates
    this.certManager = new CertManager(`${name}-certs`, {
      namespace: args.namespace,
      installCRDs: args.certManager?.installCRDs,
    }, { parent: this });

    // Deploy ClusterIssuers (if configured) - must be before certificates
    if (args.clusterIssuers && args.clusterIssuers.length > 0) {
      this.clusterIssuers = args.clusterIssuers.map((issuerConfig, index) => {
        // Determine ACME server URL based on implementation
        let acmeServer: string;
        switch (issuerConfig.implementation) {
          case ClusterIssuerImplementation.LETSENCRYPT_PROD:
            acmeServer = "https://acme-v02.api.letsencrypt.org/directory";
            break;
          case ClusterIssuerImplementation.LETSENCRYPT_STAGING:
            acmeServer = "https://acme-staging-v02.api.letsencrypt.org/directory";
            break;
          default:
            throw new Error(`Unknown ClusterIssuer implementation: ${issuerConfig.implementation}`);
        }

        // Create individual ClusterIssuer component
        return new ClusterIssuer(`${name}-cluster-issuer-${index}`, {
          namespace: args.namespace,
          name: issuerConfig.name,
          acmeServer: acmeServer,
          email: issuerConfig.email,
          dns01: issuerConfig.dns01,
        }, { parent: this, dependsOn: [this.certManager] });
      });
    }

    // Deploy Default Certificate (if configured) - must be before Traefik to ensure cert is available
    const certOptions = { parent: this, dependsOn: [this.certManager, ...(this.clusterIssuers ?? [])] };
    if (args.defaultCertificate) {
      this.defaultCertificate = new Certificate(`${name}-default-cert`, {
        ...args.defaultCertificate,
        namespace: args.namespace,
      }, certOptions);
    }

    const certificates = new Map(Object.entries(args.certificates ?? {}).map(([certificateName, config]) => [
      certificateName,
      new Certificate(`${name}-certificate-${certificateName}`, {
        ...config,
        name: certificateName,
        namespace: args.namespace,
      }, certOptions),
    ]));

    // Deploy Ingress Controller (switchable)
    switch (args.ingressController) {
      case IngressControllerImplementation.TRAEFIK:
        this.traefik = new Traefik(`${name}-ingress`, {
          namespace: args.namespace,
          serviceType: args.traefik?.serviceType || "LoadBalancer",
          loadBalancerIP: args.traefik?.loadBalancerIP,
          serviceAnnotations: args.traefik?.serviceAnnotations,
          enableDashboard: args.traefik?.enableDashboard,
          defaultCertificate: args.defaultCertificate ? {
            secretName: args.defaultCertificate.secretName,
          } : undefined,
          ingressClass: args.traefik?.ingressClass,
        }, { 
          parent: this,
          dependsOn: this.defaultCertificate ? [this.defaultCertificate] : undefined,
        });
        break;
      default:
        throw new Error(`Unknown IngressController implementation: ${args.ingressController}`);
    }

    // Deploy Gateway API implementation (optional - can run alongside ingress controller)
    if (args.gateway) {
      const kgatewayConfig = args.gateway.kgateway;

      switch (args.gateway.implementation) {
        case GatewayImplementation.KGATEWAY:
          this.kgateway = new Kgateway(`${name}-gateway`, {
            namespace: args.namespace,
            installGatewayApiCRDs: kgatewayConfig?.gatewayCrds?.enabled,
            gatewayApiVersion: kgatewayConfig?.gatewayCrds?.version,
            useExperimentalGatewayApi: kgatewayConfig?.gatewayCrds?.experimentalChannel,
            gatewayClass: kgatewayConfig?.gatewayClass,
            inferenceExtension: kgatewayConfig?.inferenceExtension,
          }, {
            parent: this,
          });
          break;
        default:
          throw new Error(`Unknown Gateway implementation: ${args.gateway.implementation}`);
      }

      // Deploy default Gateway (if configured)
      if (args.gateway.defaultGateway?.enabled && this.kgateway) {
        const defaultGatewayConfig = args.gateway.defaultGateway;
        const gatewayName = defaultGatewayConfig.name || "default-gateway";
        const gatewayClassName = kgatewayConfig?.gatewayClass?.name || "default";

        const certificateSecretName = defaultGatewayConfig.certificate?.secretName || "default-tls-secret";

        const gatewayDeps: pulumi.Resource[] = [this.kgateway];
        if (this.defaultCertificate) {
          gatewayDeps.push(this.defaultCertificate);
        }

        const namedHttpsListeners = (defaultGatewayConfig.httpsListeners ?? []).map(listener => {
          const certificate = certificates.get(listener.certificate);
          if (!certificate) {
            throw new Error(`Unknown Gateway listener certificate: ${listener.certificate}`);
          }
          gatewayDeps.push(certificate);
          return { name: listener.name, hostname: listener.hostname, secretName: certificate.getSecretName() };
        });
        const httpsListeners = pulumi.output(defaultGatewayConfig.hostnames ?? []).apply(hosts =>
          [
            ...hosts.map((hostname, index) => ({ name: `https-${index}`, hostname, secretName: certificateSecretName })),
            ...namedHttpsListeners,
          ].map(({ name, hostname, secretName }) => ({
            name,
            protocol: "HTTPS",
            port: 443,
            hostname,
            allowedRoutes: {
              namespaces: {
                from: "All",
              },
            },
            tls: {
              mode: "Terminate",
              certificateRefs: [{
                kind: "Secret",
                name: secretName,
              }],
            },
          }))
        );

        const tcpListeners = pulumi.output(defaultGatewayConfig.tcpListeners || []).apply(listeners =>
          listeners.map(l => ({
            name: l.name,
            protocol: "TCP",
            port: l.port,
            allowedRoutes: {
              kinds: [{ kind: "TCPRoute", group: "gateway.networking.k8s.io" }],
              namespaces: {
                from: "All",
              },
            },
          }))
        );

        const httpListeners = pulumi.output(defaultGatewayConfig.httpListeners || []).apply(listeners =>
          listeners.map(l => ({
            name: l.name,
            protocol: "HTTP",
            port: l.port ?? 80,
            hostname: l.hostname,
            allowedRoutes: {
              namespaces: {
                from: "All",
              },
            },
          }))
        );

        const listeners = pulumi.all([httpsListeners, tcpListeners, httpListeners]).apply(
          ([https, tcp, http]) => [...https, ...tcp, ...http]
        );

        const defaultGatewayInfrastructureAnnotations = {
          "k8s.grafana.com/scrape": "true",
          "k8s.grafana.com/job": "kgateway-proxy",
          "k8s.grafana.com/instance": gatewayName,
          "k8s.grafana.com/metrics.path": "/metrics",
          "k8s.grafana.com/metrics.portNumber": "9091",
          "k8s.grafana.com/metrics.scheme": "http",
          "k8s.grafana.com/metrics.scrapeInterval": "30s",
        };

        this.defaultGateway = new k8s.apiextensions.CustomResource(
          `${name}-default-gateway`,
          {
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "Gateway",
            metadata: {
              name: gatewayName,
              namespace: args.namespace,
            },
            spec: {
              gatewayClassName: gatewayClassName,
              infrastructure: {
                annotations: defaultGatewayInfrastructureAnnotations,
              },
              listeners: listeners,
            },
          },
          { parent: this, dependsOn: gatewayDeps }
        );
      }
    }

    // Create webhook provider components first
    this.routerosWebhooks = [];

    const routerosProviders = (args.dns?.providers || []).filter(
      provider => provider.provider === DnsProviderImplementation.ROUTEROS
    );

    const rfc2136Providers = (args.dns?.providers || []).filter(
      provider => provider.provider === DnsProviderImplementation.RFC2136
    );

    routerosProviders.forEach((providerConfig, index) => {
      if (!providerConfig.routeros) {
        throw new Error("RouterOS configuration is required for ROUTEROS provider");
      }

      this.routerosWebhooks.push(
        new ExternalDnsRouterosWebhook(`${name}-routeros-webhook-${index}`, {
          namespace: args.namespace,
          routerosAddress: providerConfig.routeros.address,
          routerosUsername: providerConfig.routeros.username,
          routerosPassword: providerConfig.routeros.password,
          filterInclude: providerConfig.routeros.filterInclude,
          filterExclude: providerConfig.routeros.filterExclude,
          logLevel: providerConfig.routeros.logLevel,
        }, { parent: this })
      );
    });

    // Deploy ExternalDNS providers (always included)
    this.dnsProviders = (args.dns?.providers || []).map((providerConfig, index) => {
      const providerName = `${name}-dns-${index}`;

      switch (providerConfig.provider) {
        case DnsProviderImplementation.ROUTEROS:
          const routerosIndex = routerosProviders.findIndex(p => p === providerConfig);
          return new ExternalDns(providerName, {
            namespace: args.namespace,
            provider: "webhook",
            domainFilters: providerConfig.domainFilters,
            txtOwnerId: args.dns?.txtOwnerId,
            webhookProvider: this.routerosWebhooks[routerosIndex].getWebhookProviderConfig(),
          }, { parent: this });

        case DnsProviderImplementation.RFC2136:
          if (!providerConfig.rfc2136) {
            throw new Error("RFC 2136 configuration is required for RFC2136 provider");
          }
          return new ExternalDns(providerName, {
            namespace: args.namespace,
            provider: "rfc2136",
            domainFilters: providerConfig.domainFilters,
            txtOwnerId: args.dns?.txtOwnerId,
            rfc2136: {
              host: providerConfig.rfc2136.host,
              port: 53,
              zones: providerConfig.rfc2136.zones,
              tsigKeyname: providerConfig.rfc2136.tsigKeyname,
              tsigSecretAlgorithm: "hmac-sha256",
              tsigAxfr: false,
              tsigSecretRef: {
                secretName: providerConfig.rfc2136.tsigSecretRef.secretName,
                secretKey: providerConfig.rfc2136.tsigSecretRef.secretKey,
              },
            },
          }, { parent: this });

        default:
          throw new Error(`Unknown DNS provider implementation: ${providerConfig.provider}`);
      }
    });



    // Deploy Whoami Server (if configured)
    if (args.whoami?.enabled) {
      // Use the configured ingress class name from traefik, or default to the whoami config
      const whoamiIngress = args.whoami.ingress ? {
        ...args.whoami.ingress,
        ingressClassName: args.whoami.ingress.ingressClassName || this.traefik.ingressClassName,
      } : undefined;

      this.whoami = new Whoami(`${name}-whoami`, {
        namespace: args.namespace,
        name: args.whoami.name,
        image: args.whoami.image,
        replicas: args.whoami.replicas,
        ingress: whoamiIngress,
      }, { parent: this });
    }

    // Deploy Cloudflare Tunnel (if configured)
    if (args.cloudflareTunnel?.enabled) {
      this.cloudflareTunnel = new CloudflareTunnel(`${name}-cloudflare-tunnel`, {
        namespace: args.namespace,
        cloudflareAccountId: args.cloudflareTunnel.cloudflareAccountId,
        tunnelName: args.cloudflareTunnel.tunnelName,
        routes: args.cloudflareTunnel.routes,
        zoneIds: args.cloudflareTunnel.zoneIds,
        replicas: args.cloudflareTunnel.replicas,
        image: args.cloudflareTunnel.image,
        resources: args.cloudflareTunnel.resources,
        enableMetrics: args.cloudflareTunnel.enableMetrics,
        useDaemonSet: args.cloudflareTunnel.useDaemonSet,
      }, { parent: this });
    }

    this.registerOutputs({
      metalLb: this.metalLb,
      ipAddressPools: this.ipAddressPools,
      l2Advertisements: this.l2Advertisements,
      traefik: this.traefik,
      dnsProviders: this.dnsProviders,
      routerosWebhooks: this.routerosWebhooks,
      certManager: this.certManager,
      clusterIssuers: this.clusterIssuers,
      defaultCertificate: this.defaultCertificate,
      whoami: this.whoami,
      kgateway: this.kgateway,
      defaultGateway: this.defaultGateway,
      cloudflareTunnel: this.cloudflareTunnel,
    });
  }
}
