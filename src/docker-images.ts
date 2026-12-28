/**
 * Centralized Docker image references with pinned versions
 * 
 * This file contains all Docker image references used throughout the homelab infrastructure.
 * Images are pinned to specific versions to ensure reproducible deployments.
 * 
 * @example
 * ```typescript
 * import { DOCKER_IMAGES } from "../docker-images";
 * 
 * const container = {
 *   name: "app",
 *   image: DOCKER_IMAGES.EXTERNAL_DNS_ROUTEROS_WEBHOOK.image,
 * };
 * ```
 */

export interface DockerImageConfig {
  /** Full Docker image reference with tag */
  image: string;
  /** Optional description of the image */
  description?: string;
}

/**
 * Docker image configurations
 */
export const DOCKER_IMAGES = {
  /**
   * ExternalDNS RouterOS webhook provider
   * @see https://github.com/benfiola/external-dns-routeros-provider
   */
  EXTERNAL_DNS_ROUTEROS_WEBHOOK: {
    image: "docker.io/benfiola/external-dns-routeros-provider:v2.0.1",
    description: "ExternalDNS webhook provider for Mikrotik RouterOS devices",
  } as DockerImageConfig,

  /**
   * Technitium DNS Server - Self-hosted authoritative and recursive DNS server
   * @see https://technitium.com/dns/
   */
  TECHNITIUM_DNS: {
    image: "docker.io/technitium/dns-server:14.3.0",
    description: "Self-hosted authoritative and recursive DNS server with RFC 2136 and clustering support",
  } as DockerImageConfig,

  NEBULA: {
    image: "docker.io/nebulaoss/nebula:1.12.0@sha256:e683373d49643216e32286c6c09b8fabe2e66d9318296e67a3f0a62739ae17e7",
    description: "Nebula overlay network peer",
  } as DockerImageConfig,

  /**
   * Kubernetes iptables base image
   * @see https://github.com/kubernetes/release/tree/master/images/build/distroless-iptables
   */
  DISTROLESS_IPTABLES: {
    image: "registry.k8s.io/build-image/distroless-iptables:v0.11.3@sha256:59e36fe0907c035386bde9c9030ba5eeacb3c3eb7c1a8aade9ccaa9e3856b146",
    description: "iptables tooling for pod-local network address translation",
  } as DockerImageConfig,

  /**
   * Ceph distributed storage system
   * @see https://ceph.io/
   */
  CEPH: {
    image: "quay.io/ceph/ceph:v19.2.2",
    description: "Ceph distributed storage system",
  } as DockerImageConfig,

  /**
   * Firecrawl web scraping and crawling service
   * Custom build for multi-arch support (amd64/arm64)
   * @see https://github.com/mendableai/firecrawl
   */
  FIRECRAWL: {
    image: "cr.holdenitdown.net/rfhold/firecrawl:v2.6.0",
    description: "Web scraping and crawling service with LLM-ready output",
  } as DockerImageConfig,

  /**
   * Firecrawl NUQ PostgreSQL database
   * Custom build for multi-arch support (amd64/arm64)
   * @see https://github.com/mendableai/firecrawl/tree/main/apps/nuq-postgres
   */
  FIRECRAWL_NUQ_POSTGRES: {
    image: "cr.holdenitdown.net/rfhold/firecrawl-nuq-postgres:v2.6.0",
    description: "PostgreSQL database for Firecrawl NUQ queue system",
  } as DockerImageConfig,

  /**
   * SearXNG privacy-respecting metasearch engine
   * @see https://github.com/searxng/searxng
   */
  SEARXNG: {
    image: "docker.io/searxng/searxng:2026.9.25-12f8b6515@sha256:5286edb35782454ab8a102c5eff6b54bff745853191b46aeead95f225aa6dfb6",
    description: "Privacy-respecting metasearch engine",
  } as DockerImageConfig,

  /**
   * Playwright service for browser automation
   * Custom build for multi-arch support (amd64/arm64)
   * @see https://github.com/mendableai/firecrawl/tree/main/apps/playwright-service-ts
   */
  PLAYWRIGHT_SERVICE: {
    image: "cr.holdenitdown.net/rfhold/firecrawl-playwright:v2.6.0",
    description: "Playwright service from Firecrawl for browser automation",
  } as DockerImageConfig,

  /**
   * LibreChat - Open-source AI chat platform
   * @see https://github.com/danny-avila/LibreChat
   */
  LIBRECHAT: {
    image: "ghcr.io/danny-avila/librechat:v0.7.9",
    description: "Open-source AI chat platform with multi-model support",
  } as DockerImageConfig,

  /**
   * LibreChat RAG API - Lite version
   * Lightweight RAG (Retrieval-Augmented Generation) API for LibreChat
   * @see https://github.com/danny-avila/LibreChat
   */
  LIBRECHAT_RAG_API_LITE: {
    image: "ghcr.io/danny-avila/librechat-rag-api-dev-lite:v0.5.0",
    description: "Lightweight RAG API for LibreChat with minimal dependencies",
  } as DockerImageConfig,

  /**
   * LibreChat RAG API - Full version
   * Full-featured RAG (Retrieval-Augmented Generation) API for LibreChat
   * @see https://github.com/danny-avila/LibreChat
   */
  LIBRECHAT_RAG_API: {
    image: "ghcr.io/danny-avila/librechat-rag-api-dev:v0.5.0",
    description: "Full-featured RAG API for LibreChat with all capabilities",
  } as DockerImageConfig,

  /**
   * Meilisearch - Lightning-fast search engine
   * @see https://www.meilisearch.com/
   */
  MEILISEARCH: {
    image: "docker.io/getmeili/meilisearch:v1.15",
    description: "Lightning-fast search engine with built-in persistence and typo tolerance",
  } as DockerImageConfig,

  /**
   * MongoDB - NoSQL document database
   * Official MongoDB image with multi-arch support (amd64/arm64)
   * @see https://www.mongodb.com/
   */
  MONGODB: {
    image: "docker.io/library/mongo:8.0.12-noble",
    description: "Official MongoDB NoSQL document database",
  } as DockerImageConfig,

  /**
   * Bitnami PostgreSQL with DocumentDB compatibility
   * Custom build for MongoDB compatibility layer
   * @see https://github.com/rfhold/homelab/tree/main/docker/bitnami-postgres-documentdb
   */
  BITNAMI_POSTGRES_DOCUMENTDB: {
    image: "ghcr.io/rfhold/bitnami-postgres-documentdb:17.5.0-debian-12-r12",
    description: "PostgreSQL with DocumentDB/MongoDB compatibility for LibreChat",
  } as DockerImageConfig,

  /**
   * Bitnami PostgreSQL with pgvector extension
   * Custom build for vector similarity search
   * @see https://github.com/rfhold/homelab/tree/main/docker/bitnami-postgres-pgvector
   */
  BITNAMI_POSTGRES_PGVECTOR: {
    image: "ghcr.io/rfhold/bitnami-postgres-pgvector:17.5.0-debian-12-r12",
    description: "PostgreSQL with pgvector extension for RAG/vector search",
  } as DockerImageConfig,

  /**
   * go2rtc - Ultimate camera streaming application
   * Official multi-arch Docker image
   * @see https://github.com/AlexxIT/go2rtc
   */
  GO2RTC: {
    image: "docker.io/alexxit/go2rtc:1.9.9",
    description: "Zero-dependency, high-performance media gateway for camera streaming with WebRTC support",
  } as DockerImageConfig,

  /**
   * FreshRSS - Free, self-hosted RSS and Atom feed aggregator
   * Official multi-arch Docker image
   * @see https://github.com/FreshRSS/FreshRSS
   */
  FRESHRSS: {
    image: "docker.io/freshrss/freshrss:1.27.0-alpine",
    description: "Free, self-hosted RSS and Atom feed aggregator with multi-user support",
  } as DockerImageConfig,

  /**
   * Frigate - Open-source Network Video Recorder (NVR)
   * Official multi-arch Docker image optimized for Home Assistant integration
   * @see https://github.com/blakeblackshear/frigate
   */
  FRIGATE: {
    image: "ghcr.io/rfhold/frigate-yolov9:0.16.1",
    description: "Open-source NVR with AI object detection for Home Assistant integration",
  } as DockerImageConfig,

  /**
   * MKTXP - Prometheus exporter for Mikrotik RouterOS
   * @see https://github.com/akpw/mktxp
   */
  MKTXP: {
    image: "ghcr.io/akpw/mktxp:1.2",
    description: "Prometheus exporter for Mikrotik RouterOS devices",
  } as DockerImageConfig,

  /**
   * Docker Distribution Registry - Official Docker registry implementation
   * Supports both pull-through caching and private registry modes
   * @see https://distribution.github.io/distribution/
   */
  DOCKER_REGISTRY: {
    image: "docker.io/library/registry:3.0.0",
    description: "Official Docker Distribution registry v3.0.0 with multi-arch support (amd64/arm64)",
  } as DockerImageConfig,

  ZOT_REGISTRY: {
    image: "ghcr.io/project-zot/zot:v2.1.15",
    description: "Zot OCI-native registry v2.1.15 with multi-upstream pull-through support",
  } as DockerImageConfig,

  /**
   * Cloudflare Tunnel (cloudflared) - Secure outbound tunnel to Cloudflare
   * @see https://github.com/cloudflare/cloudflared
   */
  CLOUDFLARED: {
    image: "docker.io/cloudflare/cloudflared:2026.10.4",
    description: "Cloudflare Tunnel daemon for secure ingress without opening firewall ports",
  } as DockerImageConfig,

  /**
   * TRMNL BYOS Laravel - Self-hosted TRMNL e-ink display server
   * @see https://github.com/usetrmnl/byos_laravel
   */
  TRMNL_BYOS_LARAVEL: {
    image: "ghcr.io/usetrmnl/byos_laravel:0.21.0",
    description: "Self-hosted TRMNL e-ink display server with device management and screen generation",
  } as DockerImageConfig,

  /**
   * Valkey - High-performance data structure server (Redis fork)
   * Official Alpine-based image for smaller footprint
   * @see https://valkey.io/
   * @see https://hub.docker.com/r/valkey/valkey
   */
  VALKEY: {
    image: "docker.io/valkey/valkey:8.0-alpine",
    description: "High-performance Redis-compatible data structure server",
  } as DockerImageConfig,

  REDIS_EXPORTER: {
    image: "docker.io/oliver006/redis_exporter:v1.88.0",
    description: "Prometheus exporter for Redis-compatible Valkey metrics",
  } as DockerImageConfig,

  /**
   * TP-Link Omada Controller - SDN management platform for Omada network devices
   * @see https://github.com/mbentley/docker-omada-controller
   */
  OMADA_CONTROLLER: {
    image: "docker.io/mbentley/omada-controller:6.0",
    description: "TP-Link Omada SDN Controller for managing EAPs, switches, and routers",
  } as DockerImageConfig,

  /**
   * Coturn - TURN/STUN server for WebRTC NAT traversal
   * @see https://github.com/coturn/coturn
   */
  COTURN: {
    image: "docker.io/coturn/coturn:4.7.0-r2-alpine",
    description: "TURN/STUN server for WebRTC NAT traversal and VoIP media relay",
  } as DockerImageConfig,

  /**
   * NanoMQ - Ultra-lightweight MQTT messaging broker for IoT edge computing
   * @see https://nanomq.io/
   * @see https://hub.docker.com/r/emqx/nanomq
   */
  NANOMQ: {
    image: "docker.io/emqx/nanomq:0.24.6-slim",
    description: "Ultra-lightweight MQTT 5.0/3.1.1 broker with built-in bridges and HTTP APIs",
  } as DockerImageConfig,

  /**
   * BuildKit - Concurrent, cache-efficient, and Dockerfile-agnostic builder toolkit
   * @see https://github.com/moby/buildkit
   */
  BUILDKIT: {
    image: "docker.io/moby/buildkit:v0.26.3",
    description: "BuildKit daemon for efficient container image builds with multi-arch support",
  } as DockerImageConfig,

  VECTORCHORD: {
    image: "ghcr.io/tensorchord/cloudnative-vectorchord:16-0.5.3",
    description: "CloudNative PostgreSQL with VectorChord extension for vector similarity search",
  } as DockerImageConfig,

  VLLM: {
    image: "docker.io/vllm/vllm-openai:v0.21.0-cu129-ubuntu2404",
    description: "Official vLLM OpenAI-compatible container for high-throughput LLM inference",
  } as DockerImageConfig,

  VLLM_ROCM_GFX1151: {
    image: "cr.holdenitdown.net/rfhold/vllm:rocm-gfx1151",
    description: "vLLM with ROCm 7.2 for AMD Strix Halo APU (gfx1151)",
  } as DockerImageConfig,

  VLLM_ARM64_CPU: {
    image: "cr.holdenitdown.net/rfhold/vllm:arm64-cpu-v0.14.1-a72",
    description: "vLLM for ARM64 CPU-only inference",
  } as DockerImageConfig,

  CODEX_PROXY: {
    image: "cr.holdenitdown.net/rfhold/codex-proxy:v2.0.76",
    description: "Internal Codex Proxy for OpenAI-compatible Codex model access",
  } as DockerImageConfig,

  LLAMA_CPP_SERVER_CUDA: {
    image: "ghcr.io/ggml-org/llama.cpp:server-cuda",
    description: "llama.cpp OpenAI-compatible server with CUDA acceleration",
  } as DockerImageConfig,

  NVIDIA_DCGM_EXPORTER: {
    image: "nvcr.io/nvidia/k8s/dcgm-exporter:4.4.1-4.6.0-ubuntu22.04",
    description: "NVIDIA DCGM Exporter for GPU metrics in Prometheus format",
  } as DockerImageConfig,

  VELERO_AWS_PLUGIN: {
    image: "docker.io/velero/velero-plugin-for-aws:v1.13.0",
    description: "Velero plugin for AWS S3-compatible backup storage",
  } as DockerImageConfig,

  RCLONE: {
    image: "docker.io/rclone/rclone:latest",
    description: "Rclone for syncing files to cloud storage",
  } as DockerImageConfig,

  KOPIA: {
    image: "docker.io/kopia/kopia:latest",
    description: "Kopia backup tool for fast and secure backups",
  } as DockerImageConfig,

  GITEA_ACT_RUNNER: {
    image: "docker.io/gitea/act_runner:0.2.13",
    description: "Gitea Actions runner for CI/CD workflows",
  } as DockerImageConfig,

  DOCKER_DIND: {
    image: "docker.io/library/docker:28.5.1-dind",
    description: "Docker-in-Docker for containerized build environments",
  } as DockerImageConfig,

  GO2RTC_HARDWARE: {
    image: "docker.io/alexxit/go2rtc:latest-hardware",
    description: "go2rtc with hardware acceleration support",
  } as DockerImageConfig,

  GO2RTC_ROCKCHIP: {
    image: "docker.io/alexxit/go2rtc:latest-rockchip",
    description: "go2rtc optimized for Rockchip SoCs",
  } as DockerImageConfig,

  WHOAMI: {
    image: "docker.io/traefik/whoami:latest",
    description: "Tiny Go webserver that prints OS information and HTTP request",
  } as DockerImageConfig,

  ALPINE: {
    image: "docker.io/library/alpine:3.21",
    description: "Minimal Alpine Linux base image",
  } as DockerImageConfig,

  ALPINE_GIT: {
    image: "docker.io/alpine/git:v2.49.1",
    description: "Alpine Linux with Git and an SSH client",
  } as DockerImageConfig,

  GRAFANA_IMAGE_RENDERER: {
    image: "docker.io/grafana/grafana-image-renderer:v5.7.1",
    description: "Grafana image rendering service for panel PNG exports",
  } as DockerImageConfig,

  BUSYBOX: {
    image: "docker.io/library/busybox:latest",
    description: "Minimal BusyBox base image for init containers",
  } as DockerImageConfig,

  BUSYBOX_1_35: {
    image: "docker.io/library/busybox:1.35",
    description: "BusyBox 1.35 for init containers requiring specific version",
  } as DockerImageConfig,

  BUSYBOX_1_36: {
    image: "docker.io/library/busybox:1.36",
    description: "BusyBox 1.36 for init containers requiring specific version",
  } as DockerImageConfig,

  DOCKER_DIND_LATEST: {
    image: "docker.io/library/docker:dind",
    description: "Docker-in-Docker latest for dev environments",
  } as DockerImageConfig,

  LITELLM: {
    image: "ghcr.io/berriai/litellm:v1.81.0-stable",
    description: "LiteLLM proxy for unified LLM API with Prometheus metrics",
  } as DockerImageConfig,

  KIWIX_SERVE: {
    image: "ghcr.io/kiwix/kiwix-serve:3.7.0",
    description: "Kiwix server for offline ZIM content (Wikipedia, docs, etc.)",
  } as DockerImageConfig,

  SOURCEBOT: {
    image: "ghcr.io/sourcebot-dev/sourcebot:v4.10.23",
    description: "AI-native code search with GitHub/GitLab/Gitea indexing",
  } as DockerImageConfig,

  RADICALE: {
    image: "ghcr.io/kozea/radicale:3.6.0",
    description: "CalDAV and CardDAV server for contacts and calendar sync",
  } as DockerImageConfig,

  ALPINE_OPENSSL: {
    image: "docker.io/alpine/openssl:3.3.3",
    description: "Alpine Linux with OpenSSL for certificate format conversion",
  } as DockerImageConfig,

  /**
   * Generic Device Plugin - Kubernetes device plugin for exposing arbitrary host devices
   * @see https://github.com/squat/generic-device-plugin
   */
  GENERIC_DEVICE_PLUGIN: {
    image: "ghcr.io/squat/generic-device-plugin:854e0c1",
    description: "Kubernetes device plugin for exposing arbitrary host devices (KVM, vhost-net, etc.)",
  } as DockerImageConfig,

  /**
   * CloudNative PG - PostgreSQL operator managed cluster image
   * @see https://github.com/cloudnative-pg/cloudnative-pg
   */
  CLOUDNATIVE_PG: {
    image: "ghcr.io/cloudnative-pg/postgresql:17",
    description: "PostgreSQL cluster image managed by CloudNative PG operator",
  } as DockerImageConfig,

  /**
   * Tekton CLI (tkn) - used for pipeline run pruning CronJobs
   * @see https://github.com/tektoncd/plumbing/pkgs/container/plumbing%2Ftkn
   */
  TKN_PRUNER: {
    image: "ghcr.io/tektoncd/plumbing/tkn:sha-293ce63",
    description: "Tekton CLI for pipeline run pruning",
  } as DockerImageConfig,

  ATHENS: {
    image: "docker.io/gomods/athens:v0.16.2",
    description: "Go module proxy with S3 storage support",
  } as DockerImageConfig,

  VERDACCIO: {
    image: "cr.holdenitdown.net/rfhold/verdaccio:latest",
    description: "Verdaccio npm registry with verdaccio-aws-s3-storage plugin",
  } as DockerImageConfig,

  KELLNR: {
    image: "ghcr.io/kellnr/kellnr:6.0.0",
    description: "Rust/Cargo registry with crates.io pull-through and S3 storage",
  } as DockerImageConfig,

  APT_PROXY: {
    image: "docker.io/sameersbn/apt-cacher-ng:3.7.4-20220421",
    description: "apt pull-through caching proxy",
  } as DockerImageConfig,

  PACOLOCO: {
    image: "ghcr.io/anatol/pacoloco@sha256:1a3e5d54819317bdfd76d9d82098d7994ed54e3effbbd056e5a6d7d9e7a5d658",
    description: "Arch Linux pacman pull-through caching proxy",
  } as DockerImageConfig,

  APK_PROXY: {
    image: "docker.io/tursom/apk-cache:20260314_055505",
    description: "Alpine Linux apk pull-through caching proxy",
  } as DockerImageConfig,
} as const; 
